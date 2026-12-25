import type { HubDiskHistoryStore } from "./hub-store/disk-history.ts";
import { readCapacities } from "./disk-history.ts";
import { DISK_ACCESS_HEADER, type DiskHistoryConfig } from "./disk-history-types.ts";
import { isDataMount } from "./mounts.ts";
import { cleanVirtual } from "./paths.ts";
import type { DiskOverviewSources } from "./disk-overview-sources.ts";
import { AGENT_UPGRADE_PENDING } from "./node-access.ts";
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

type CleanupEvent = NonNullable<Awaited<ReturnType<DiskOverviewSources["cleanupEvents"]>>["events"]>[number];
type Mount = ReturnType<typeof readCapacities>[number];
type HistoryStore = Pick<HubDiskHistoryStore, "overviewHistories">;
type History = Awaited<ReturnType<HistoryStore["overviewHistories"]>>[number];
type AgentCall = (node: string, rest: string, init: RequestInit) => Promise<Response>;

export const DISK_OVERVIEW_BYTES = 2 * 1024 * 1024;
const MAX_MOUNTS = 64;
const MAX_HISTORY_MOUNTS = 512;
const MAX_AGENT_CALLS = 8;
const NODE_TIMEOUT_MS = 8_000;
const QUEUE_TIMEOUT_MS = 16_000;
const CONSUMER_BYTES = 128 * 1024;
// Each node reserves room for its cleanup events and Mac metrics inside DISK_OVERVIEW_BYTES.
const CLEANUP_BYTES = 32 * 1024;
const MAC_BYTES = 128 * 1024;
const MAC_NODE = "macbook-m3-max";
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

type DiskRead = "mounts" | "stat" | "du" | "consumers" | "groups";

export function diskAccess(systemNeedsCheck = false, grants?: Grant[], restrictGroups = false) {
  const allowsPath = (path: unknown): path is string => canonicalDiskPath(path) && (!grants || mountInGrants(path, grants));
  const folderOnly = grants !== undefined && !allowsPath("/");
  const checkGroupView = systemNeedsCheck || folderOnly || restrictGroups;
  return {
    allowsPath,
    folderOnly,
    // Cleanup events and Mac metrics cover the whole node: only a caller who may read all of it sees them.
    canReadWholeNode: !systemNeedsCheck && !folderOnly,
    checkHistoryPath: systemNeedsCheck,
    checkGroupView,
    accepts(read: DiskRead, response: Response): boolean {
      const needsHeader = systemNeedsCheck || ((read === "stat" || read === "du") && folderOnly)
        || (read === "consumers" && grants !== undefined) || (read === "groups" && checkGroupView);
      return !needsHeader || response.headers.get(DISK_ACCESS_HEADER) === "1";
    },
  };
}

type DiskAccess = ReturnType<typeof diskAccess>;
export const DISK_ACCESS_PENDING = AGENT_UPGRADE_PENDING;
const consumersUnavailable = "consumers not available for this account";

export function canonicalDiskPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return "/" + cleanVirtual(value).join("/") === value;
  } catch {
    return false;
  }
}

/** The most bytes the hub buffers from one agent reply that it must filter (folder size rows, mounts). */
export const AGENT_REPLY_LIMIT_BYTES = 8 * 1024 * 1024;

export class AgentReplyTooLarge extends Error {
  constructor(readonly limit: number) {
    super(`agent reply is larger than ${limit} bytes`);
  }
}

/** Read a JSON reply, never holding more than `limit` bytes. Past the limit the upstream body is cancelled. */
export async function readLimitedJson(res: Response, limit = AGENT_REPLY_LIMIT_BYTES): Promise<unknown> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    void res.body?.cancel().catch(() => undefined);
    throw new AgentReplyTooLarge(limit);
  }
  const reader = res.body?.getReader();
  if (!reader) return JSON.parse("");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        throw new AgentReplyTooLarge(limit);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** Keep only rows in the folder grant, and omit mount names outside the grant. */
export function restrictDuRows(body: unknown, ranked: boolean, access: DiskAccess) {
  const data = body as {
    path?: unknown;
    entries?: { path: string; mount?: string }[];
    children?: DiskConsumer[];
    largestChildChildren?: DiskConsumer[];
    error?: unknown;
  } | null;
  if (ranked) {
    if (!Array.isArray(data?.children) || !Array.isArray(data.largestChildChildren)) return;
    const children = data.children.filter((row) => access.allowsPath(row?.path));
    return {
      ...data, children,
      largestChildChildren: children.length && children[0] === data.children[0]
        ? data.largestChildChildren.filter((row) => access.allowsPath(row?.path)) : [],
    };
  }
  if (!access.allowsPath(data?.path) || !Array.isArray(data?.entries)) return;
  const entries = data.entries.filter((row) => access.allowsPath(row?.path)).map((row) => {
    if (row.mount === undefined || access.allowsPath(row.mount)) return row;
    const { mount: _mount, ...entry } = row;
    return entry;
  });
  return { ...data, entries, ...(data.error === undefined ? {} : { error: "stored sizes unavailable" }) };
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
  call: AgentCall, node: string, mount: Mount, signal: AbortSignal, access: DiskAccess,
): Promise<{ consumers: DiskConsumers; error?: string }> {
  try {
    const query = new URLSearchParams({ path: mount.mountpoint, depth: "0", cachedOnly: "1", topConsumers: "1" });
    return await agentRequest(signal, async () => {
      const res = await call(node, "/api/du?" + query, { signal });
      if (!access.accepts("consumers", res)) {
        cancelBody(res);
        return { consumers: unavailable, error: access.checkHistoryPath ? DISK_ACCESS_PENDING : consumersUnavailable };
      }
      if (!res.ok || res.status === 204) {
        cancelBody(res);
        return { consumers: unavailable, ...(res.status >= 500 ? { error: "stored sizes unavailable for one or more mounts" } : {}) };
      }
      const body = await boundedJSON(res, CONSUMER_BYTES, signal) as DiskConsumers;
      if (body?.state === "unavailable") return { consumers: unavailable, error: "stored sizes unavailable for one or more mounts" };
      if (!body || (body.state !== "stored" && body.state !== "not stored yet") ||
          !Array.isArray(body.children) || body.children.length > 15 ||
          !Array.isArray(body.largestChildChildren) || body.largestChildChildren.length > 15 ||
          typeof body.truncated !== "boolean") throw new Error("invalid stored sizes answer");
      if (body.state === "not stored yet") return { consumers: { ...unavailable, state: body.state } };
      const children = consumerRows(body.children, mount.mountpoint, access.allowsPath);
      const largest = children[0];
      return { consumers: {
        state: body.state, children, truncated: body.truncated,
        largestChildChildren: largest && largest.path === body.children[0]?.path
          ? consumerRows(body.largestChildChildren, largest.path, access.allowsPath) : [],
      } };
    });
  } catch {
    return { consumers: unavailable, error: signal.aborted ? "agent request timed out" : "stored sizes unavailable for one or more mounts" };
  }
}

async function readNode(
  node: string, at: number, cfg: DiskHistoryConfig, store: HistoryStore, call: AgentCall, signal: AbortSignal,
  access: DiskAccess, rowBudget: number, historyBudget: { remaining: number }, sources?: DiskOverviewSources,
) {
  // Only a whole-node caller gets sources. Others get no events and no mac field, with no error.
  // The mac field is null only when the metrics source is off. It is absent when the caller has no sources.
  // The source reads start now and run beside the agent reads.
  const whole = access.canReadWholeNode;
  const isMac = node === MAC_NODE;
  const extras = Promise.all([
    whole && isMac ? sources?.macMetrics(at, signal) : undefined,
    whole ? sources?.cleanupEvents(node, at, signal, call) : undefined,
  ]);
  const storage = await readStorage(node, at, cfg, store, call, signal, access, rowBudget, historyBudget);
  const [mac, cleanup] = await extras;
  // Keep the newest events that fit the node's allowance, so the response stays inside DISK_OVERVIEW_BYTES.
  const events: CleanupEvent[] = [];
  let used = 2;
  for (const entry of cleanup?.events ?? []) {
    used += jsonBytes(entry) + 1;
    if (used > CLEANUP_BYTES) break;
    events.push(entry);
  }
  const macField = mac && jsonBytes(mac) > MAC_BYTES ? { error: "metrics too large" } : mac ?? null;
  return {
    node, cleanup: events, ...(cleanup?.error ? { cleanupError: cleanup.error } : {}),
    ...(whole && isMac && sources ? { mac: macField } : {}), ...storage,
  };
}

async function readStorage(
  node: string, at: number, cfg: DiskHistoryConfig, store: HistoryStore, call: AgentCall, signal: AbortSignal,
  access: DiskAccess, rowBudget: number, historyBudget: { remaining: number },
) {
  const missing = { state: "no data" as const, mounts: [] };
  let mounts: Mount[];
  try {
    const result = await agentRequest(signal, async () => {
      const res = await call(node, "/api/mounts?all=1", { headers: { "accept-encoding": "identity" }, signal });
      if (!access.accepts("mounts", res)) {
        cancelBody(res);
        return { error: DISK_ACCESS_PENDING };
      }
      if (!res.ok) {
        cancelBody(res);
        return { error: res.status >= 500 ? "agent unavailable" : "mounts unavailable" };
      }
      const rows = readCapacities(await boundedJSON(res, DISK_OVERVIEW_BYTES, signal));
      return { mounts: rows.filter((m) => isDataMount(m) && access.allowsPath(m.mountpoint)) };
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
  const limited = [...distinct.values()].slice(0, MAX_MOUNTS);
  const withCapacity = limited.filter((mount) => !mount.unreachable && mount.total > 0);
  // Reserve only the mounts this node can query. No await separates the read and update.
  const historyMounts = withCapacity.slice(0, historyBudget.remaining);
  historyBudget.remaining -= historyMounts.length;
  const histories = new Map<string, History>();
  try {
    const values = await store.overviewHistories(node, historyMounts, at);
    historyMounts.forEach((mount, i) => histories.set(mount.mountpoint, values[i]!));
    if (historyMounts.length < withCapacity.length) errors.add("disk history limit reached");
  } catch {
    errors.add("disk history unavailable for one or more mounts");
  }
  let omittedMounts = distinct.size - limited.length;
  for (const [index, mount] of limited.entries()) {
    if (signal.aborted) {
      errors.add("agent request timed out");
      omittedMounts += limited.length - index;
      break;
    }
    if (access.checkHistoryPath) {
      try {
        const res = await agentRequest(signal, () => call(node, "/api/fs/stat?" + new URLSearchParams({ path: mount.mountpoint }), { signal }));
        cancelBody(res);
        if (!access.accepts("stat", res)) return { ...missing, error: DISK_ACCESS_PENDING };
        if (!res.ok) {
          if (res.status >= 500) errors.add("mount access unavailable");
          continue;
        }
      } catch {
        errors.add(signal.aborted ? "agent request timed out" : "mount access unavailable");
        continue;
      }
    }
    const hasCapacity = !mount.unreachable && mount.total > 0;
    const percent = hasCapacity ? mount.used / mount.total * 100 : null;
    const history = histories.get(mount.mountpoint) ?? emptyHistory;
    const result = hasCapacity ? await readConsumers(call, node, mount, signal, access) : undefined;
    if (result?.error === DISK_ACCESS_PENDING) return { ...missing, error: DISK_ACCESS_PENDING };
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
    mounts: overview,
    state: overview.some((m) => m.state !== "no data") ? "ok" as const : "no data" as const,
    ...(errors.size ? { error: [...errors].join(", ") } : {}),
    ...(omittedMounts ? { omittedMounts } : {}),
  };
}

export async function diskOverview(
  nodes: readonly string[], at: number, cfg: DiskHistoryConfig, store: HistoryStore, call: AgentCall, signal: AbortSignal, accessOf: (node: string) => DiskAccess = () => diskAccess(), sources?: DiskOverviewSources,
) {
  // Reserve space for the envelope and each node's status, errors and omission count.
  // Add the allowance for cleanup events and Mac metrics for a node that may get them.
  const selected: string[] = [];
  let budget = DISK_OVERVIEW_BYTES - 128;
  for (const node of nodes) {
    // Reserve room only for what this node can return: events need an enabled event source.
    const extras = sources && accessOf(node).canReadWholeNode
      ? (sources.eventsEnabled ? CLEANUP_BYTES : 0) + (node === MAC_NODE ? MAC_BYTES : 0) : 0;
    const bytes = jsonBytes(node) + 512 + extras;
    if (bytes > budget) break;
    selected.push(node);
    budget -= bytes;
  }
  const rowBudget = Math.floor(budget / Math.max(1, selected.length));
  const historyBudget = { remaining: MAX_HISTORY_MOUNTS };
  const results: Awaited<ReturnType<typeof readNode>>[] = [];
  let next = 0;
  // Stop starting nodes at the queue deadline. Each started node gets its full allowance.
  let queueExpired = false;
  const queueTimer = setTimeout(() => { queueExpired = true; }, QUEUE_TIMEOUT_MS);
  try {
    await Promise.all(Array.from({ length: Math.min(MAX_AGENT_CALLS, selected.length) }, async () => {
      while (!queueExpired && !signal.aborted && next < selected.length) {
        const i = next++;
        const timeout = new AbortController();
        const timer = setTimeout(() => timeout.abort(), NODE_TIMEOUT_MS);
        try {
          results[i] = await readNode(selected[i]!, at, cfg, store, call,
            AbortSignal.any([signal, timeout.signal]), accessOf(selected[i]!), rowBudget, historyBudget, sources);
        } finally {
          clearTimeout(timer);
        }
      }
    }));
  } finally {
    clearTimeout(queueTimer);
  }
  const omittedNodes = nodes.length - next;
  return { at, nodes: results, ...(omittedNodes ? { omittedNodes } : {}) };
}
