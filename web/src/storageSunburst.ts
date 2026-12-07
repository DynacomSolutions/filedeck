import type { GroupsResult, IOPressure, StorageDrive, StorageGroup, StorageNode } from "../../server/src/group-types";
import { nodeColour, nodeTone, pressureColour, type Mode } from "./storagePalette";

export const storageModes = ["size", "read", "write"] as const;
export type StorageMode = typeof storageModes[number];

export interface StorageView {
  mode: StorageMode;
  node: string | null;
  selected: string | null;
}

export function storageView(params: URLSearchParams): StorageView {
  const mode = params.get("storageMode");
  return {
    mode: mode === "read" || mode === "write" ? mode : "size",
    node: params.get("node") || null,
    selected: params.get("slice") || null,
  };
}

export interface Slice {
  id: string;
  label: string;
  description: string;
  level: "node" | "drive" | "group";
  /** the node the slice belongs to */
  node: string;
  /** the place of the slice's node (its tone), of its drive among the sorted drive keys of every node (its hue), and of the slice among its siblings (its shade) */
  nodeIndex: number;
  colourIndex: number;
  sibling: number;
  start: number;
  end: number;
  bytes: number;
  parent?: string;
  drive?: StorageDrive;
  group?: StorageGroup;
  io?: IOPressure;
  throughput?: Record<Exclude<StorageMode, "size">, { mean: number | null; partial: boolean }>;
}

export function driveLabel(drive: StorageDrive): string {
  if (drive.restricted) return "No access";
  return drive.devices.map((device) => device.name).join(" + ") || drive.mounts.join(", ") || "Unknown drive";
}

const driveBytes = (drive: StorageDrive) => drive.groups.reduce((sum, group) => sum + group.bytes, 0);
const nodeBytes = (node: StorageNode) => node.drives.reduce((sum, drive) => sum + driveBytes(drive), 0);

function sumThroughput(drives: StorageDrive[], mode: "read" | "write") {
  const means = drives.flatMap((drive) => {
    const stats = drive.io?.[mode];
    return stats ? [stats.mean] : [];
  });
  return {
    mean: means.length ? means.reduce((sum, mean) => sum + mean, 0) : null,
    partial: means.length > 0 && means.length < drives.length,
  };
}

export function storageSlices(nodes: StorageNode[]): { total: number; slices: Slice[] } {
  const total = nodes.reduce((sum, node) => sum + nodeBytes(node), 0);
  const slices: Slice[] = [];
  // the hues follow the key, as the dashboard's: sorted over every node, so a drive has the same hue on every node and a refresh never repaints it
  const keys = [...new Set(nodes.flatMap((node) => node.drives.map(driveLabel)))].sort();
  const hueOf = (drive: StorageDrive) => Math.max(0, keys.indexOf(driveLabel(drive)));
  const span = (bytes: number) => total ? bytes / total * Math.PI * 2 : 0;
  let angle = -Math.PI / 2;
  for (const [nodeIndex, node] of nodes.entries()) {
    const nodeId = JSON.stringify([node.node]);
    const nodeStart = angle;
    const size = nodeBytes(node);
    slices.push({
      id: nodeId, label: node.node, description: node.node, level: "node", node: node.node, nodeIndex, colourIndex: 0, sibling: nodeIndex,
      start: nodeStart, end: nodeStart + span(size), bytes: size,
      throughput: { read: sumThroughput(node.drives, "read"), write: sumThroughput(node.drives, "write") },
    });
    for (const [driveIndex, drive] of node.drives.entries()) {
      const driveId = JSON.stringify([node.node, drive.id]);
      const driveStart = angle;
      const bytes = driveBytes(drive);
      const label = driveLabel(drive);
      slices.push({ id: driveId, label, description: `${node.node} / ${label}`, level: "drive", node: node.node, nodeIndex, colourIndex: hueOf(drive), sibling: driveIndex, parent: nodeId,
        start: driveStart, end: driveStart + span(bytes), bytes, drive, io: drive.io });
      for (const [groupIndex, group] of drive.groups.entries()) {
        // (the part an account may not open has its own id, so a group of that name could never clash with it)
        const id = JSON.stringify(group.restricted ? [node.node, drive.id, group.name, !!group.unattributed, true] : [node.node, drive.id, group.name, !!group.unattributed]);
        const end = angle + span(group.bytes);
        slices.push({ id, label: group.name, description: `${node.node} / ${label} / ${group.name}`, level: "group", node: node.node, nodeIndex, colourIndex: hueOf(drive), sibling: groupIndex, parent: driveId,
          start: angle, end, bytes: group.bytes, group, io: group.io });
        angle = end;
      }
    }
  }
  return { total, slices };
}

/** The radius of the drawing, and the rings of the dashboard's node-first sunburst (geometry.ts: CENTRE 0.5, NODE_RING_END 0.66, CATEGORY_RING_END 0.83, RING_GAP 2 of 96), scaled to this viewBox. */
export const RADIUS = 190;
const SCALE = RADIUS / 96;
export const RING_GAP = 2 * SCALE;
export const storageRings = {
  node: [RADIUS * 0.5, RADIUS * 0.66 - RING_GAP / 2],
  drive: [RADIUS * 0.66 + RING_GAP / 2, RADIUS * 0.83 - RING_GAP / 2],
  group: [RADIUS * 0.83 + RING_GAP / 2, RADIUS],
} as const;
/** the sizes of the dashboard's drawing (NodeRing.tsx: NODE_FONT 6.2, centre text 9.5, 22 and 8, stroke 0.75, hatch 3.4 and 0.4), in this viewBox */
export const ringScale = SCALE;
const point = (r: number, a: number) => [r * Math.cos(a), r * Math.sin(a)];

export function slicePath(slice: Pick<Slice, "start" | "end" | "level">): string {
  const [inner, outer] = storageRings[slice.level];
  const { start, end } = slice;
  const width = end - start;
  if (width <= 0) return "";
  // (no angular gap: the stroke in the colour of the page separates the arcs, as on the dashboard)
  const gap = 0;
  const a = start + gap;
  // SVG cannot describe a complete circle with one arc.
  const b = Math.min(end - gap, a + 2 * Math.PI - 1e-6);
  const long = b - a > Math.PI ? 1 : 0;
  return `M ${point(outer, a)} A ${outer} ${outer} 0 ${long} 1 ${point(outer, b)} L ${point(inner, b)} A ${inner} ${inner} 0 ${long} 0 ${point(inner, a)} Z`;
}

/**
 * The ring label of a slice, or null when none fits. A label that is too long loses whole words from its end ("Photo archive" becomes
 * "Photo"), never letters, and a single word that does not fit hides the label: the title and the detail card give the full name.
 * `narrow`: the chart is drawn small, so the text is larger in chart units (it stays readable) and fewer letters fit.
 */
/**
 * The ring label of a slice, or null. As on the dashboard, only a node is named on the ring, whole or not at all (`ringLabel` in NodeRing.tsx);
 * the drives and the groups are named by the legend, the title and the detail card.
 */
export function sliceLabel(slice: Slice): { text: string; x: number; y: number; angle: number; size: number } | null {
  if (slice.level !== "node") return null;
  const [inner, outer] = storageRings.node;
  const r = (inner + outer) / 2;
  const span = slice.end - slice.start;
  const size = 6.2 * SCALE;
  const room = Math.min(2 * r * Math.sin(Math.min(span, Math.PI) / 2) - 3 * SCALE, 56 * SCALE);
  if (Math.floor(room / (size * 0.58)) < slice.label.length) return null;
  const a = (slice.start + slice.end) / 2;
  const [x = 0, y = 0] = point(r, a);
  const rot = a * 180 / Math.PI + 90;
  const angle = rot > 90 && rot < 270 ? rot - 180 : rot;
  return { text: slice.label, x, y, angle, size };
}

export function sliceValue(slice: Slice, mode: StorageMode): number | null {
  if (mode === "size") return slice.bytes;
  return slice.throughput?.[mode].mean ?? slice.io?.[mode]?.mean ?? null;
}

/** How a slice is painted: a tone of the text colour (a node), a colour, the crosshatch of what is not attributed, or the stripes of what the account has no access to. */
export type Paint = { kind: "tone"; opacity: number } | { kind: "fill"; fill: string } | { kind: "hatch" } | { kind: "stripes" };

/**
 * The paint of a slice, as the dashboard's node-first sunburst paints it. A node is the text colour at a faint tone (two in turn). A drive has the
 * hue of its sorted key and a group a shade of it (the size view); in the pressure views the same hue in four bands, paler for less
 * throughput. What is not attributed (or has no IO sample in a pressure view) is a crosshatch, and what the account has no access to is stripes.
 */
export function slicePaint(slice: Slice, mode: StorageMode, maximums: RingMaximums, theme: Mode): Paint {
  if (slice.level === "node") return { kind: "tone", opacity: nodeTone(slice.nodeIndex, theme) };
  if (slice.group?.restricted || slice.drive?.restricted) return { kind: "stripes" };
  if (slice.group?.unattributed) return { kind: "hatch" };
  if (mode === "size") return { kind: "fill", fill: nodeColour(slice.colourIndex, theme, slice.level === "group" ? slice.sibling : 0) };
  const band = colourBand(slice, mode, maximums);
  return band === null ? { kind: "hatch" } : { kind: "fill", fill: pressureColour(nodeColour(slice.colourIndex, theme), band, theme) };
}

export function sliceHasPartialIO(slice: Slice, mode: StorageMode): boolean {
  return mode !== "size" && slice.throughput?.[mode].partial === true;
}

type RingMaximums = Record<Slice["level"], number | null>;

export function ringMaximums(slices: Slice[], mode: StorageMode): RingMaximums {
  const maximums: RingMaximums = { node: null, drive: null, group: null };
  for (const slice of slices) {
    if (!slice.bytes || slice.group?.unattributed) continue;
    const value = sliceValue(slice, mode);
    if (value !== null) maximums[slice.level] = Math.max(maximums[slice.level] ?? 0, value);
  }
  return maximums;
}

export function colourBand(slice: Slice, mode: StorageMode, maximums: RingMaximums): number | null {
  const value = sliceValue(slice, mode);
  if (value === null || slice.group?.unattributed) return null;
  const maximum = maximums[slice.level];
  return maximum ? Math.min(3, Math.floor(value / maximum * 4)) : 0;
}

/** How often the panel asks again: slowly, and quickly while a group's folders are being sized for the first time (so its progress shows). */
export function storageRefreshMs(result: GroupsResult | null | undefined): number {
  const scanning = result?.nodes.some((node) => node.drives.some((drive) => drive.groups.some((group) => group.scanning)));
  return scanning ? 10_000 : 60_000;
}

/** "Scanning" or "Queued" for a group whose first size scan is in progress, else null. */
export function scanningWord(group: Pick<StorageGroup, "scanning"> | undefined): "Scanning" | "Queued" | null {
  return group?.scanning ? (group.scanning.state === "queued" ? "Queued" : "Scanning") : null;
}

/**
 * The state of a group that has no stored size yet: "Scanning" with its progress while its folders are being sized (it then reads as in progress, not as "Not stored"),
 * "Queued" while the first scan waits for its turn (the fill runs at the lowest priority). Null when no scan runs.
 */
export function scanningLabel(group: Pick<StorageGroup, "scanning"> | undefined, size: (bytes: number) => string): string | null {
  const scan = group?.scanning;
  if (!scan) return null;
  const parts = [scan.state === "queued" ? "Queued" : "Scanning"];
  if (scan.folders > 1) parts.push(`${scan.done} of ${scan.folders} folders`);
  if (scan.state === "scanning" && scan.entries > 0) parts.push(`${scan.entries.toLocaleString("en-GB")} entries`, size(scan.bytes));
  return parts.join(" · ");
}

/** The slice that takes keyboard focus when `id` leaves a refreshed list: the nearest one that remains (the next, else the one before). */
export function nearestRemaining(before: string[], id: string, remaining: string[]): string | null {
  const keep = new Set(remaining);
  const at = before.indexOf(id);
  if (at < 0) return remaining[0] ?? null;
  for (let step = 1; step < before.length; step++) {
    for (const index of [at + step, at - step]) {
      const near = before[index];
      if (near !== undefined && keep.has(near)) return near;
    }
  }
  return null;
}
