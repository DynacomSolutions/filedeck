import type { DiskHistoryStore } from "./disk-history.ts";
import { readCapacities } from "./disk-history.ts";
import type { DiskOverviewSources } from "./disk-overview-sources.ts";
import type { DiskHistoryConfig } from "./disk-history-types.ts";
import { isDataMount } from "./mounts.ts";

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

async function readConsumers(call: AgentCall, node: string, mount: Mount, signal: AbortSignal) {
  const empty = { consumers: unavailable, readable: false, error: false };
  try {
    const query = new URLSearchParams({ path: mount.mountpoint, depth: "0", cachedOnly: "1", topConsumers: "1" });
    const res = await call(node, "/api/du?" + query, { signal });
    if (!res.ok || res.status === 204) {
      await res.body?.cancel();
      return { ...empty, error: res.status >= 500 };
    }
    const body = await res.json() as DiskConsumers;
    if ((body.state !== "stored" && body.state !== "not stored yet") ||
        !Array.isArray(body.children) || body.children.length > 15 ||
        !Array.isArray(body.largestChildChildren) || body.largestChildChildren.length > 15 ||
        typeof body.truncated !== "boolean") return { ...empty, error: true };
    return { consumers: body, readable: true, error: false };
  } catch {
    return { ...empty, error: true };
  }
}

async function readStorage(
  node: string, at: number, cfg: DiskHistoryConfig, store: DiskHistoryStore, call: AgentCall, signal: AbortSignal, checkMountRead: boolean,
) {
  const missing = { state: "no data" as const, mounts: [] };
  let mounts: Mount[];
  try {
    const res = await call(node, "/api/mounts?all=1", { headers: { "accept-encoding": "identity" }, signal });
    if (!res.ok) {
      await res.body?.cancel();
      return { ...missing, error: res.status >= 500 ? "agent unavailable" : "mounts unavailable" };
    }
    mounts = readCapacities(await res.json()).filter(isDataMount);
  } catch {
    return { ...missing, error: "agent unreachable" };
  }
  let consumerError = false;
  const overview = [];
  for (let i = 0; i < mounts.length; i += 4) {
    overview.push(...await Promise.all(mounts.slice(i, i + 4).map(async (mount) => {
      const hasCapacity = !mount.unreachable && mount.total > 0;
      const percent = hasCapacity ? mount.used / mount.total * 100 : null;
      const result = hasCapacity ? await readConsumers(call, node, mount, signal) : undefined;
      consumerError ||= result?.error === true;
      // The du path check supplies the same read check as the disk history route.
      const { alert, day, week } = hasCapacity && (!checkMountRead || result?.readable)
        ? store.overviewHistory(node, mount, at) : emptyHistory;
      return {
        path: mount.mountpoint, device: mount.device, percent,
        size: hasCapacity ? mount.total : null,
        used: hasCapacity ? mount.used : null,
        free: hasCapacity ? mount.free : null,
        state: diskState(percent, week.points.length > 0, cfg),
        alert: week.points.length ? alert : null, day, week, consumers: result?.consumers ?? unavailable,
      };
    })));
  }
  return {
    mounts: overview,
    state: overview.some((m) => m.state !== "no data") ? "ok" as const : "no data" as const,
    ...(consumerError ? { error: "stored sizes unavailable for one or more mounts" } : {}),
  };
}

export async function diskOverview(
  nodes: readonly string[], at: number, cfg: DiskHistoryConfig, store: DiskHistoryStore, call: AgentCall, signal: AbortSignal, checkMountRead = false,
  sources?: DiskOverviewSources, includeCleanup = true,
) {
  return {
    at,
    nodes: await Promise.all(nodes.map(async (node) => {
      const isMac = node === "macbook-m3-max";
      const macResult = isMac ? sources?.macMetrics(at, signal) : undefined;
      const cleanupResult = includeCleanup ? sources?.cleanupEvents(node, at, signal, call) : undefined;
      const storageResult = readStorage(node, at, cfg, store, call, signal, checkMountRead);
      const [mac, cleanup, storage] = await Promise.all([macResult, cleanupResult, storageResult]);
      return { node, cleanup: cleanup ?? [], ...(isMac ? { mac: mac ?? null } : {}), ...storage };
    })),
  };
}
