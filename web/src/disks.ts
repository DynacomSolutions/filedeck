import { t, type MessageKey } from "./i18n/index.ts";

export const DISKS_ROUTE = "/disks";

export type DiskFilter = "red" | "amber";
export type DiskState = DiskFilter | "green" | "no data";
export type DisksRoute = { node: string | null; state: DiskFilter | null };

const DISK_STATE_KEYS: Record<DiskState, MessageKey> = {
  green: "disks.state.green",
  amber: "disks.state.amber",
  red: "disks.state.red",
  "no data": "disks.state.noData",
};

/** Approved disk state labels (D2): shared by Disks, Disk pressure and the sidebar. */
export const DISK_STATE_LABELS: Record<DiskState, string> = {
  get green() { return t(DISK_STATE_KEYS.green); },
  get amber() { return t(DISK_STATE_KEYS.amber); },
  get red() { return t(DISK_STATE_KEYS.red); },
  get "no data"() { return t(DISK_STATE_KEYS["no data"]); },
};

export function diskStateLabel(state: DiskState): string {
  return t(DISK_STATE_KEYS[state]);
}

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
  /** Always an array from the server: empty when the caller may not read the whole node or the sources are off. Optional for older servers. */
  cleanup?: CleanupEvent[];
  /** A fixed server string, shown as plain text. */
  cleanupError?: string;
  /** Absent for other nodes and for callers without whole-node access. `null` when the source is off. */
  mac?: MacMetrics | { error: string } | null;
}

export interface CleanupEvent {
  ts: string;
  source: string;
  what: string;
  bytesFreed: number | null;
}

interface MacPoint { time: number; value: number }
export interface MacMetrics {
  current: { metric: string; pod?: string; time: number; value: number }[];
  day: { metric: string; pod?: string; points: MacPoint[] }[];
  week: { metric: string; pod?: string; points: MacPoint[] }[];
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
      const state = mountState(mount);
      if (state === "red" || state === "amber") counts[state]++;
    }
  }
  return counts;
}

export function filterDisks(nodes: readonly DiskNode[], { node, state }: DisksRoute): DiskNode[] {
  const selected = node ? nodes.filter((item) => item.node === node) : nodes;
  if (!state) return [...selected];
  return selected.flatMap((item) => {
    const mounts = item.mounts.filter((mount) => mountState(mount) === state);
    return mounts.length || item.error || item.omittedMounts || !item.mounts.length ? [{ ...item, mounts }] : [];
  });
}

const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1, roundingMode: "trunc" });

const states: readonly DiskState[] = ["green", "amber", "red", "no data"];

/** The server decides the state. An unknown value counts as no data, never as red. */
export function mountState(mount: Pick<DiskMount, "state">): DiskState {
  return states.includes(mount.state) ? mount.state : "no data";
}

export function diskPercent(percent: number | null): { label: string; width: number } | null {
  if (percent === null || !Number.isFinite(percent) || percent < 0) return null;
  // Truncate, so a value below a threshold never shows as the threshold.
  return { label: percentFormat.format(percent / 100), width: Math.min(percent, 100) };
}

/** A fixed message for a failed overview request. Server text and paths never reach the page. */
export function diskErrorMessage(error: unknown): string {
  const status = typeof error === "object" && error !== null && "status" in error ? (error as { status: unknown }).status : null;
  if (status === 403) return t("disks.err.forbidden");
  if (status === 503 || status === 413 || status === 502 || status === 504 || status === 429) return t("disks.err.notReady");
  return t("disks.err.unavailable");
}

export function retryDiskRequest(error: unknown): boolean {
  return !(typeof error === "object" && error !== null && "status" in error && (error as { status: unknown }).status === 403);
}

export type MacValue = "bytes" | "count" | "flag" | "number";
export interface MacRow { label: string; kind: MacValue; value: number }
export interface MacRange { label: string; window: "24 h" | "7 d"; kind: MacValue; min: number; max: number; latest: number }
export type MacSummary = { error: string } | { current: MacRow[]; ranges: MacRange[] };

function macKind(metric: string): MacValue {
  if (metric.endsWith("_bytes")) return "bytes";
  if (metric.endsWith("_total") || metric.endsWith("_waiting")) return "count";
  if (metric.endsWith("_enabled")) return "flag";
  return "number";
}

function macLabel(metric: string, pod?: string): string {
  const words = metric.replace(/^mac_node_/, "").replace(/_(bytes|total)$/, "").replaceAll("_", " ").replace(/\bvm\b/g, "VM");
  return (words.charAt(0).toUpperCase() + words.slice(1)) + (pod ? ` (${pod})` : "");
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Reads the documented `{ current, day, week }` shape. Returns null when there is nothing to show. */
export function summariseMac(mac: unknown): MacSummary | null {
  if (!isRecord(mac)) return null;
  if (typeof mac.error === "string") return { error: mac.error };
  const current: MacRow[] = [];
  for (const row of Array.isArray(mac.current) ? mac.current : []) {
    if (!isRecord(row) || typeof row.metric !== "string" || !isNum(row.value)) continue;
    current.push({ label: macLabel(row.metric, typeof row.pod === "string" ? row.pod : undefined), kind: macKind(row.metric), value: row.value });
  }
  const ranges: MacRange[] = [];
  for (const [key, window] of [["day", "24 h"], ["week", "7 d"]] as const) {
    for (const row of Array.isArray(mac[key]) ? mac[key] : []) {
      if (!isRecord(row) || typeof row.metric !== "string" || !Array.isArray(row.points)) continue;
      const values = row.points.flatMap((point: unknown) => isRecord(point) && isNum(point.value) ? [point.value] : []);
      const latest = values.at(-1);
      if (latest === undefined) continue;
      let min = values[0] as number;
      let max = min;
      for (const value of values) { min = Math.min(min, value); max = Math.max(max, value); }
      ranges.push({ label: macLabel(row.metric, typeof row.pod === "string" ? row.pod : undefined), window, kind: macKind(row.metric), min, max, latest });
    }
  }
  return current.length || ranges.length ? { current, ranges } : null;
}
