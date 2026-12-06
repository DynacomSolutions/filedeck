import { DAY } from "./disk-history-types.ts";
import { Semaphore } from "./walk.ts";

const macNode = "macbook-m3-max";
const historyNames = ["mac_node_vm_admission_free_bytes", "mac_node_image_cache_total_bytes"] as const;
const macNames = [
  ...historyNames,
  "mac_node_vm_disk_grown_bytes",
  "mac_node_vm_admission_admitted_total",
  "mac_node_vm_admission_enabled",
  "mac_node_vm_admission_min_free_bytes",
  "mac_node_vm_admission_refused_total",
  "mac_node_vm_admission_reserve_per_vm_bytes",
  "mac_node_vm_admission_reserved_bytes",
  "mac_node_vm_admission_waiting",
] as const;
type Metric = typeof macNames[number];
type LabelledMetric = { metric: Metric; pod?: string };
type Point = { time: number; value: number };
type MacMetrics = {
  current: (LabelledMetric & Point)[];
  day: (LabelledMetric & { points: Point[] })[];
  week: (LabelledMetric & { points: Point[] })[];
};
type CleanupEvent = { ts: string; source: string; what: string; bytesFreed: number | null };
type CleanupRead = { events: CleanupEvent[]; failed: boolean; unreadable?: boolean };
type AgentCall = (node: string, rest: string, init: RequestInit) => Promise<Response>;

const timeoutMs = 5_000;
const maxBytes = 1024 * 1024;
const eventLimit = 200;
export const cleanupError = "cleanup events unavailable";
export const cleanupUnreadable = "cleanup events unreadable";
const agentSources = new Set(["sweep", "podsweep", "exit-cleanup", "gentle-rm", "journal", "image-gc", "mac-cache-gc"]);
const journalMessage = "Vacuuming done, freed";
const kubeletMessages = [
  "Disk usage on image filesystem is over the high threshold",
  "Removing image to free bytes",
  "Image garbage collection failed multiple times in a row",
];

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(): never {
  throw new SourceError("invalid response");
}

class SourceError extends Error {}

async function readText(response: Response): Promise<string> {
  if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new SourceError(response.ok ? "response too large" : "query failed");
  }
  const reader = response.body?.getReader();
  if (!reader) return invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  // A decoder failure ends the read now: the upstream body is cancelled at once.
  const decode = (chunk?: Uint8Array): string => {
    try {
      return chunk ? decoder.decode(chunk, { stream: true }) : decoder.decode();
    } catch {
      void reader.cancel().catch(() => {});
      return invalid();
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new SourceError("response too large");
      }
      text += decode(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return invalid();
  }
}

function endpoint(base: string, path: string, params: Record<string, string>): URL {
  const url = new URL(path, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return invalid();
  url.search = new URLSearchParams(params).toString();
  return url;
}

function selector(names: readonly Metric[]): string {
  return `{__name__=~"${names.join("|")}",node="${macNode}"}`;
}

function point(raw: unknown): Point {
  if (!Array.isArray(raw) || raw.length !== 2 || typeof raw[0] !== "number" ||
      typeof raw[1] !== "string" || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw[1])) return invalid();
  const time = Math.round(raw[0] * 1000);
  const value = Number(raw[1]);
  if (!Number.isSafeInteger(time) || !Number.isFinite(value)) return invalid();
  return { time, value };
}

function series(text: string, kind: "vector" | "matrix", allowed: readonly Metric[]) {
  const body = json(text);
  if (!record(body) || body.status !== "success" || !record(body.data) ||
      body.data.resultType !== kind || !Array.isArray(body.data.result)) return invalid();
  return (body.data.result as unknown[]).map((row): LabelledMetric & { values: unknown } => {
    if (!record(row) || !record(row.metric) || row.metric.node !== macNode ||
        !allowed.includes(row.metric.__name__ as Metric) ||
        Object.values(row.metric).some((value) => typeof value !== "string")) return invalid();
    const metric = row.metric.__name__ as Metric;
    const pod = row.metric.pod as string | undefined;
    return { metric, ...(pod === undefined ? {} : { pod }), values: kind === "vector" ? row.value : row.values };
  });
}

function journalBytes(message: string): number | null {
  const match = /Vacuuming done, freed (\d+(?:\.\d+)?)\s*([KMGTPE]?)(?:i?B)? of archived journals\b/.exec(message);
  if (!match) return null;
  const bytes = Math.round(Number(match[1]) * 1024 ** " KMGTPE".indexOf(match[2] || " "));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function event(at: number, source: string, what: string, bytesFreed: number | null): CleanupEvent {
  let text = what.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 512);
  // Never end on half of a surrogate pair.
  if (/[\ud800-\udbff]$/.test(text)) text = text.slice(0, -1);
  return { ts: new Date(at).toISOString(), source, what: text, bytesFreed };
}

function logEvent(row: unknown, node: string, since: number, at: number): CleanupEvent | undefined {
  if (!record(row) || typeof row._time !== "string" || typeof row._msg !== "string" ||
      typeof row.node !== "string" || typeof row.unit !== "string") return invalid();
  const time = Date.parse(row._time);
  if (!Number.isFinite(time)) return invalid();
  if (row.node !== node || time < since || time > at) return;
  if (row.unit === "systemd-journald" && row._msg.includes(journalMessage)) {
    return event(time, "journal", row._msg, journalBytes(row._msg));
  }
  const message = row._msg;
  if (["kubelet", "k3s", "k3s-agent"].includes(row.unit) && kubeletMessages.some((prefix) => message.includes(prefix))) {
    // Kubelet logs the size of the image before it tries to remove it.
    return event(time, "image-gc", row._msg, null);
  }
}

async function agentEvents(call: AgentCall, node: string, since: number, at: number, signal: AbortSignal): Promise<CleanupRead> {
  try {
    const params = new URLSearchParams({ sinceMs: String(since), limit: String(eventLimit) });
    const answer = json(await readText(await call(node, "/api/cleanup/recent?" + params, { signal })));
    if (!record(answer) || answer.node !== node || !Array.isArray(answer.events) || answer.events.length > eventLimit) {
      return { events: [], failed: true };
    }
    const events = (answer.events as unknown[]).flatMap((row) => {
      if (!record(row) || typeof row.ts !== "string" || typeof row.source !== "string" ||
          !agentSources.has(row.source) || typeof row.what !== "string" ||
          (row.bytesFreed !== null && (typeof row.bytesFreed !== "number" ||
            !Number.isSafeInteger(row.bytesFreed) || row.bytesFreed < 0))) return [];
      const time = Date.parse(row.ts);
      return time >= since && time <= at ? [event(time, row.source, row.what, row.bytesFreed)] : [];
    });
    return { events, failed: false };
  } catch {
    return { events: [], failed: true };
  }
}

export class DiskOverviewSources {
  private readonly queries = new Semaphore(4);

  constructor(
    private readonly cfg: { vmQueryUrl?: string; vlogsQueryUrl?: string; diskAgentCleanup?: boolean },
    private readonly knownNodes: ReadonlySet<string>,
    private readonly fetchQuery: typeof fetch = fetch,
  ) {}

  /** True when at least one cleanup event source is on. */
  get eventsEnabled(): boolean {
    return Boolean(this.cfg.vlogsQueryUrl || this.cfg.diskAgentCleanup);
  }

  private async query(url: URL, signal: AbortSignal) {
    signal.throwIfAborted();
    return this.queries.run(async () => readText(await this.fetchQuery(url, { signal, redirect: "error" })), signal);
  }

  async macMetrics(at: number, parent: AbortSignal): Promise<MacMetrics | { error: string } | null> {
    const base = this.cfg.vmQueryUrl;
    if (!base) return null;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([parent, timeout]);
    const end = String(at / 1000);
    const readRange = async (window: number, step: number) => {
      const text = await this.query(endpoint(base, "/api/v1/query_range", {
        query: selector(historyNames), start: String((at - window) / 1000), end, step: String(step),
      }), signal);
      return series(text, "matrix", historyNames).map(({ values, ...labels }) => {
        if (!Array.isArray(values) || values.length > window / (step * 1000) + 1) return invalid();
        return { ...labels, points: values.map(point) };
      });
    };
    try {
      const [current, day, week] = await Promise.all([
        this.query(endpoint(base, "/api/v1/query", { query: selector(macNames), time: end }), signal)
          .then((text) => series(text, "vector", macNames).map(({ values, ...labels }) => ({ ...labels, ...point(values) }))),
        readRange(DAY, 300),
        readRange(7 * DAY, 1800),
      ]);
      return { current, day, week };
    } catch (error) {
      return { error: timeout.aborted ? "metrics query timed out" :
        error instanceof SourceError ? error.message : "metrics unavailable" };
    }
  }

  private async logEvents(node: string, since: number, at: number, signal: AbortSignal): Promise<CleanupRead> {
    const base = this.cfg.vlogsQueryUrl;
    // The node must come from the hub inventory and satisfy the LogsQL literal grammar.
    if (!base || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(node)) return { events: [], failed: false };
    const images = kubeletMessages.map((message) => `_msg:"${message}"`).join(" OR ");
    const query = `node:="${node}" ((unit:="systemd-journald" _msg:"${journalMessage}") OR ` +
      `(unit:in("kubelet","k3s","k3s-agent") (${images}))) | sort by (_time desc) | limit ${eventLimit} | fields _time,node,unit,_msg`;
    try {
      const text = await this.query(endpoint(base, "/select/logsql/query", {
        query, start: new Date(since).toISOString(), end: new Date(at).toISOString(), limit: String(eventLimit),
      }), signal);
      const lines = text.trim().split("\n");
      if (lines.length > eventLimit) return { events: [], failed: true };
      // One bad line is skipped. The other lines still count.
      let lineCount = 0;
      let readable = 0;
      const events = lines.flatMap((line) => {
        if (!line.trim()) return [];
        lineCount++;
        try {
          const entry = logEvent(json(line), node, since, at);
          readable++;
          return entry ? [entry] : [];
        } catch {
          return [];
        }
      });
      // Lines came back but none could be read: the shipper may have changed a field name.
      return { events, failed: false, ...(lineCount > 0 && readable === 0 ? { unreadable: true } : {}) };
    } catch {
      return { events: [], failed: true };
    }
  }

  /** `error` is a fixed text. It never holds path data from a source. */
  async cleanupEvents(node: string, at: number, parent: AbortSignal, call?: AgentCall): Promise<{ events: CleanupEvent[]; error?: string }> {
    if (!this.knownNodes.has(node) || (!this.cfg.vlogsQueryUrl && !(call && this.cfg.diskAgentCleanup))) return { events: [] };
    const since = at - DAY;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
    const none: CleanupRead = { events: [], failed: false };
    const [logs, agent] = await Promise.all([
      this.logEvents(node, since, at, signal),
      call && this.cfg.diskAgentCleanup ? agentEvents(call, node, since, at, signal) : none,
    ]);
    const seen = new Set<string>();
    const events = [...logs.events, ...agent.events].sort((a, b) => b.ts.localeCompare(a.ts)).filter((entry) => {
      const key = JSON.stringify([entry.ts, entry.source, entry.what, entry.bytesFreed]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, eventLimit);
    return { events, ...(logs.failed || agent.failed ? { error: cleanupError } : logs.unreadable ? { error: cleanupUnreadable } : {}) };
  }
}
