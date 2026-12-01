// Pure helpers of the disk pressure view (StatusDisk.tsx). The shapes are those of server/src/pressure/types.ts.

import type { Consumer, DiskSnapshot, Snapshot } from "../../server/src/pressure/types.ts";

export type { Consumer, DiskSnapshot, Snapshot };

export type FsLevel = "ok" | "reserve" | "critical";
export interface Filesystem {
  path: string;
  level: FsLevel;
  availBytes: number;
  sizeBytes: number;
  freePercent: number;
  loss1h: number;
  loss6h: number;
  growthBreach: boolean;
  /** the filesystems that the account has no access to, as one (status-view.ts) */
  restricted?: true;
}
export interface Filesystems {
  node: string;
  at: number;
  filesystems: Filesystem[];
}

/** One point of the live graph. */
export interface Point {
  at: number;
  util: number;
  psi: number;
}

/** Points kept for each disk: two minutes at the default one second interval. */
export const HISTORY_POINTS = 120;

export const URL_DISK_STREAM = (node: string, disk: string | undefined, top: number) =>
  `/api/nodes/${encodeURIComponent(node)}/api/v1/disk-pressure/stream?` + new URLSearchParams({ ...(disk ? { disk } : {}), top: String(top) });
export const URL_FILESYSTEMS = (node: string) => `/api/nodes/${encodeURIComponent(node)}/api/v1/pressure`;
export const URL_PRESSURE_EVENTS = (node: string) => "/api/v1/changes?" + new URLSearchParams({ node, kind: "pressure" });
export const URL_SUMMARY = "/api/v1/disk-pressure/nodes";

export function pushPoint(history: Record<string, Point[]>, snapshot: Snapshot): Record<string, Point[]> {
  const next: Record<string, Point[]> = {};
  for (const disk of snapshot.disks) {
    next[disk.name] = [...(history[disk.name] ?? []), { at: snapshot.at, util: disk.util, psi: snapshot.psi.full.avg10 }].slice(-HISTORY_POINTS);
  }
  return next;
}

export function consumersOf(disk: DiskSnapshot, kind: Consumer["kind"] | undefined): Consumer[] {
  // (the part the account has no access to stays, whatever kind is asked for: it keeps the load true)
  return disk.consumers.filter((c) => c.restricted || !kind || c.kind === kind);
}

/** Level of the fullest filesystem, for a heading: critical beats reserve beats ok. */
export function worstLevel(list: Filesystem[]): FsLevel {
  return list.some((f) => f.level === "critical") ? "critical" : list.some((f) => f.level === "reserve") ? "reserve" : "ok";
}

/** The filesystems whose mount point is on a disk: a mount of the disk, or the same path. */
export function filesystemsOf(disk: DiskSnapshot, list: Filesystem[]): Filesystem[] {
  return list.filter((f) => disk.mounts.includes(f.path));
}

/** Points of the polyline of a graph from 0 to 1, in a box of width and height. */
export function polyline(points: number[], width: number, height: number, max = 1): string {
  if (points.length === 0) return "";
  const step = points.length > 1 ? width / (HISTORY_POINTS - 1) : 0;
  const offset = width - step * (points.length - 1);
  return points.map((v, i) => `${(offset + i * step).toFixed(1)},${(height - Math.min(1, Math.max(0, v / max)) * height).toFixed(1)}`).join(" ");
}

export function fmtRate(n: number): string {
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}

/** A link that opens a folder in the file browser (the app's `?s=` state). */
export function browserUrl(node: string, path: string): string {
  return "/?" + new URLSearchParams({ s: JSON.stringify({ t: { i: "p1", n: node, p: path }, a: "p1" }) });
}

/** The folder a consumer row names, when it has one. */
export function consumerFolder(c: Consumer): string | null {
  return c.kind === "path" && c.path ? c.path : null;
}
