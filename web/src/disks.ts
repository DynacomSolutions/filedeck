export const DISKS_ROUTE = "/disks";

export type DiskFilter = "red" | "amber";
export type DiskState = DiskFilter | "green" | "no data";
export type DisksRoute = { node: string | null; state: DiskFilter | null };

export interface DiskOverview {
  at: number;
  nodes: DiskNode[];
  omittedNodes?: number;
}

export interface DiskNode {
  node: string;
  state: "ok" | "no data";
  error?: string;
  mounts: DiskMount[];
  omittedMounts?: number;
  mac?: unknown;
}

export interface RecentCleanup {
  node: string;
  windowStartMs: number;
  events: { ts: string; source: string; what: string; bytesFreed: number | null }[];
  sources: { name: string; available: boolean; oldestTs: string | null; note: string | null }[];
  truncated: boolean;
  skipped: number;
}

export interface DiskMount {
  path: string;
  device: string;
  size: number | null;
  used: number | null;
  free: number | null;
  percent: number | null;
  state: DiskState;
  day: DiskTrend;
  week: DiskTrend;
  consumers: {
    state: "stored" | "not stored yet" | "unavailable";
    children: DiskFolder[];
    truncated: boolean;
  };
}

export interface DiskTrend {
  points: { time: number; used: number }[];
  changeBytes: number | null;
}

interface DiskFolder {
  path: string;
  bytes: number;
  scannedAt: number;
  owner: { uid: number; name: string | null } | null;
  stale: boolean;
}

export function parseDisksRoute(path: string, search: string): DisksRoute | null {
  if (path !== DISKS_ROUTE) return null;
  const params = new URLSearchParams(search);
  const state = params.get("state");
  return { node: params.get("node") || null, state: state === "red" || state === "amber" ? state : null };
}

export function disksUrl(base: string, { node, state }: DisksRoute): string {
  const params = new URLSearchParams();
  if (node) params.set("node", node);
  if (state) params.set("state", state);
  return base + DISKS_ROUTE + (params.size ? "?" + params : "");
}

export function diskCounts(nodes: readonly DiskNode[]): Record<DiskFilter, number> {
  const counts = { red: 0, amber: 0 };
  for (const node of nodes) {
    for (const mount of node.mounts) {
      const state = diskCapacity(mount.percent);
      if (state === "red" || state === "amber") counts[state]++;
    }
  }
  return counts;
}

export function filterDisks(nodes: readonly DiskNode[], { node, state }: DisksRoute): DiskNode[] {
  const selected = node ? nodes.filter((item) => item.node === node) : nodes;
  if (!state) return [...selected];
  return selected.flatMap((item) => {
    const mounts = item.mounts.filter((mount) => diskCapacity(mount.percent) === state);
    return mounts.length || item.error || item.omittedMounts || !item.mounts.length ? [{ ...item, mounts }] : [];
  });
}

const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1, roundingMode: "trunc" });

export function diskCapacity(percent: number | null): DiskState {
  if (percent === null || !Number.isFinite(percent) || percent < 0) return "no data";
  if (percent >= 85) return "red";
  if (percent >= 80) return "amber";
  return "green";
}

export function diskPercent(percent: number | null): { label: string; width: number } | null {
  if (percent === null || diskCapacity(percent) === "no data") return null;
  // Keep the label below a threshold until the reported value reaches it.
  return { label: percentFormat.format(percent / 100), width: Math.min(percent, 100) };
}
