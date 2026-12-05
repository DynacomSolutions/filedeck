import type { DiskHistoryStore } from "./disk-history.ts";
import { readCapacities } from "./disk-history.ts";
import type { DiskOverviewSources } from "./disk-overview-sources.ts";
import { DISK_ACCESS_HEADER, type DiskHistoryConfig } from "./disk-history-types.ts";
import { isDataMount } from "./mounts.ts";
import { cleanVirtual } from "./paths.ts";
import { mountInGrants, type Grant } from "./grant-guard.ts";

export interface DiskConsumer {
  path: string;
  bytes: number;
  scannedAt: number;
  mtime: number;
  owner: { uid: number; name: string | null } | null;
  stale: boolean;
}

export interface DiskConsumers {
  state: "stored" | "not stored yet" | "unavailable";
  children: DiskConsumer[];
  largestChildChildren: DiskConsumer[];
  truncated: boolean;
}

type Mount = ReturnType<typeof readCapacities>[number];
type History = ReturnType<DiskHistoryStore["overviewHistory"]>;
type AgentCall = (node: string, rest: string, init: RequestInit) => Promise<Response>;

export const DISK_OVERVIEW_BYTES = 2 * 1024 * 1024;
const MAX_MOUNTS = 64;
const MAX_AGENT_CALLS = 8;
const CONSUMER_BYTES = 128 * 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type DiskAccess = "system" | ((node: string) => Grant[]);
const accessUnavailable = "access check not available";

export function canonicalDiskPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return "/" + cleanVirtual(value).join("/") === value;
  } catch {
    return false;
  }
}

// Fetch can complete at the headers. Keep the deadline active until parsing finishes.
async function agentRequest<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function boundedJSON(res: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("empty agent response");
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("agent response too large");
      chunks.push(Buffer.from(value));
    }
    signal.throwIfAborted();
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function cancelBody(res: Response) {
  void res.body?.cancel().catch(() => undefined);
}

const emptyHistory: History = {
  day: { points: [], changeBytes: null },
  week: { points: [], changeBytes: null },
  alert: null,
};
const unavailable: DiskConsumers = { state: "unavailable", children: [], largestChildChildren: [], truncated: false };

export function diskState(percent: number | null, hasHistory: boolean, cfg: DiskHistoryConfig) {
  if (percent === null || !hasHistory) return "no data";
  if (percent >= cfg.highPercent) return "red";
  if (percent >= cfg.clearPercent) return "amber";
  return "green";
}

function consumerRows(rows: unknown[], parent: string, allowed: (path: string) => boolean): DiskConsumer[] {
  const prefix = parent === "/" ? "/" : parent + "/";
  const out: DiskConsumer[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const { path, bytes, scannedAt, mtime, stale, owner } = row as DiskConsumer;
    if (!canonicalDiskPath(path) || !path.startsWith(prefix) || path === parent ||
        path.slice(prefix.length).includes("/") || !allowed(path) ||
        !Number.isFinite(bytes) || !Number.isFinite(scannedAt) || !Number.isFinite(mtime) || typeof stale !== "boolean") continue;
    out.push({
      path, bytes, scannedAt, mtime, stale,
      owner: owner && Number.isSafeInteger(owner.uid) ? {
        uid: owner.uid, name: typeof owner.name === "string" ? owner.name : null,
      } : null,
    });
  }
  return out;
}

async function readConsumers(
  call: AgentCall, node: string, mount: Mount, signal: AbortSignal, checkAgent: boolean, allowed: (path: string) => boolean,
): Promise<{ consumers: DiskConsumers; error?: string }> {
  try {
    const query = new URLSearchParams({ path: mount.mountpoint, depth: "0", cachedOnly: "1", topConsumers: "1" });
    return await agentRequest(signal, async () => {
      const res = await call(node, "/api/du?" + query, { signal });
      if (!res.ok || res.status === 204) {
        cancelBody(res);
        return { consumers: unavailable, ...(res.status >= 500 ? { error: "stored sizes unavailable for one or more mounts" } : {}) };
      }
      if (checkAgent && res.headers.get(DISK_ACCESS_HEADER) !== "1") {
        cancelBody(res);
        return { consumers: unavailable, error: accessUnavailable };
      }
      const body = await boundedJSON(res, CONSUMER_BYTES, signal) as DiskConsumers;
      if (body?.state === "unavailable") return { consumers: unavailable, error: "stored sizes unavailable for one or more mounts" };
      if (!body || (body.state !== "stored" && body.state !== "not stored yet") ||
          !Array.isArray(body.children) || body.children.length > 15 ||
          !Array.isArray(body.largestChildChildren) || body.largestChildChildren.length > 15 ||
          typeof body.truncated !== "boolean") throw new Error("invalid stored sizes answer");
      if (body.state === "not stored yet") return { consumers: { ...unavailable, state: body.state } };
      const children = consumerRows(body.children, mount.mountpoint, allowed);
      const largest = children[0];
      return { consumers: {
        state: body.state, children, truncated: body.truncated,
        largestChildChildren: largest && largest.path === body.children[0]?.path
          ? consumerRows(body.largestChildChildren, largest.path, allowed) : [],
      } };
    });
  } catch {
    return { consumers: unavailable, error: signal.aborted ? "agent request timed out" : "stored sizes unavailable for one or more mounts" };
  }
}

async function readNode(
  node: string, at: number, cfg: DiskHistoryConfig, store: DiskHistoryStore, call: AgentCall, signal: AbortSignal,
  access: DiskAccess | undefined, rowBudget: number,
) {
  const missing = { node, state: "no data" as const, mounts: [] };
  const grants = typeof access === "function" ? access(node) : undefined;
  const allowed = (path: string) => !grants || mountInGrants(path, grants);
  const checkAgent = access === "system";
  let mounts: Mount[];
  try {
    const result = await agentRequest(signal, async () => {
      const res = await call(node, "/api/mounts?all=1", { headers: { "accept-encoding": "identity" }, signal });
      if (!res.ok || (checkAgent && res.headers.get(DISK_ACCESS_HEADER) !== "1")) {
        cancelBody(res);
        return { error: res.ok ? accessUnavailable : res.status >= 500 ? "agent unavailable" : "mounts unavailable" };
      }
      const rows = readCapacities(await boundedJSON(res, DISK_OVERVIEW_BYTES, signal));
      return { mounts: rows.filter((m) => isDataMount(m) && canonicalDiskPath(m.mountpoint) && allowed(m.mountpoint)) };
    });
    if (!result.mounts) return { ...missing, error: result.error };
    mounts = result.mounts;
  } catch {
    return { ...missing, error: signal.aborted ? "agent request timed out" : "agent unreachable" };
  }
  const distinct = new Map<string, Mount>();
  for (const mount of mounts) if (!distinct.has(mount.mountpoint)) distinct.set(mount.mountpoint, mount);
  const overview = [];
  const errors = new Set<string>();
  let omittedMounts = 0;
  let considered = 0;
  for (const mount of distinct.values()) {
    if (signal.aborted) {
      errors.add("agent request timed out");
      omittedMounts += distinct.size - considered;
      break;
    }
    if (considered++ >= MAX_MOUNTS) {
      omittedMounts += distinct.size - considered + 1;
      break;
    }
    if (checkAgent) {
      try {
        const res = await agentRequest(signal, () => call(node, "/api/fs/stat?" + new URLSearchParams({ path: mount.mountpoint }), { signal }));
        cancelBody(res);
        if (!res.ok) {
          if (res.status >= 500) errors.add("mount access unavailable");
          continue;
        }
        if (res.headers.get(DISK_ACCESS_HEADER) !== "1") return { ...missing, error: accessUnavailable };
      } catch {
        errors.add(signal.aborted ? "agent request timed out" : "mount access unavailable");
        continue;
      }
    }
    const hasCapacity = !mount.unreachable && mount.total > 0;
    const percent = hasCapacity ? mount.used / mount.total * 100 : null;
    let history = emptyHistory;
    if (hasCapacity) {
      try {
        history = store.overviewHistory(node, mount, at);
      } catch {
        errors.add("disk history unavailable for one or more mounts");
      }
    }
    const result = hasCapacity ? await readConsumers(call, node, mount, signal, checkAgent, allowed) : undefined;
    if (result?.error === accessUnavailable) return { ...missing, error: accessUnavailable };
    if (result?.error) errors.add(result.error);
    const { alert, day, week } = history;
    const row = {
      path: mount.mountpoint, device: mount.device, percent,
      size: hasCapacity ? mount.total : null,
      used: hasCapacity ? mount.used : null,
      free: hasCapacity ? mount.free : null,
      state: diskState(percent, week.points.length > 0, cfg),
      alert: week.points.length ? alert : null, day, week, consumers: result?.consumers ?? unavailable,
    };
    const bytes = jsonBytes(row) + 1;
    if (bytes > rowBudget) {
      omittedMounts++;
      continue;
    }
    overview.push(row);
    rowBudget -= bytes;
  }
  return {
    node, mounts: overview,
    state: overview.some((m) => m.state !== "no data") ? "ok" as const : "no data" as const,
    ...(errors.size ? { error: [...errors].join(", ") } : {}),
    ...(omittedMounts ? { omittedMounts } : {}),
  };
}

async function addSources(
  storage: ReturnType<typeof readNode>, node: string, at: number, rowBudget: number,
  signal: AbortSignal, sources?: DiskOverviewSources, cleanupCall?: AgentCall,
) {
  const isMac = node === "macbook-m3-max";
  const [data, mac, events] = await Promise.all([
    storage,
    isMac ? sources?.macMetrics(at, signal) : undefined,
    cleanupCall ? sources?.cleanupEvents(node, at, signal, cleanupCall) : undefined,
  ]);

  // The node envelope reserves space for empty fields and short error messages.
  let remaining = rowBudget - data.mounts.reduce((bytes, mount) => bytes + jsonBytes(mount) + 1, 0);
  const metrics = mac && jsonBytes(mac) > remaining ? { error: "metrics exceed the overview limit" } : mac;
  if (metrics && !("error" in metrics)) remaining -= jsonBytes(metrics);
  const cleanup = [];
  for (const entry of events ?? []) {
    remaining -= jsonBytes(entry) + 1;
    if (remaining < 0) break;
    cleanup.push(entry);
  }
  return { ...data, cleanup, ...(isMac ? { mac: metrics ?? null } : {}) };
}

export async function diskOverview(
  nodes: readonly string[], at: number, cfg: DiskHistoryConfig, store: DiskHistoryStore, call: AgentCall, signal: AbortSignal, access?: DiskAccess,
  sources?: DiskOverviewSources, includeCleanup = true,
) {
  // Reserve space for the envelope and each node's status, errors and omission count.
  const selected: string[] = [];
  let budget = DISK_OVERVIEW_BYTES - 128;
  for (const node of nodes) {
    const bytes = jsonBytes(node) + 512;
    if (bytes > budget) break;
    selected.push(node);
    budget -= bytes;
  }
  const rowBudget = Math.floor(budget / Math.max(1, selected.length));
  const results: Awaited<ReturnType<typeof addSources>>[] = [];
  let next = 0;
  // Each node can make a cleanup call while its mount request runs.
  const workerLimit = includeCleanup && sources?.agentCleanupEnabled ? MAX_AGENT_CALLS / 2 : MAX_AGENT_CALLS;
  await Promise.all(Array.from({ length: Math.min(workerLimit, selected.length) }, async () => {
    while (next < selected.length) {
      const i = next++;
      const node = selected[i]!;
      const storage = readNode(node, at, cfg, store, call, signal, access, rowBudget);
      results[i] = await addSources(storage, node, at, rowBudget, signal, sources, includeCleanup ? call : undefined);
    }
  }));
  const omittedNodes = nodes.length - selected.length;
  return { at, nodes: results, ...(omittedNodes ? { omittedNodes } : {}) };
}
