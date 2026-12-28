import { cachedLabelsJson, type LabelEntry } from "./labels.ts";

/**
 * The change events of one agent: what the native watcher sees, in the form the bus, the journal and every transport share.
 * An event is encoded to one JSON line once (see `encodeEvent`); every subscriber gets the same bytes.
 */

export const KINDS = ["create", "delete", "modify", "close_write", "attrib", "move", "overflow", "reset", "ready", "pressure"] as const;
export type EventKind = (typeof KINDS)[number];

/** Kinds that say something about the stream and not about one entry: every subscriber gets them, whatever its filter says. */
export const CONTROL_KINDS: ReadonlySet<string> = new Set(["overflow", "reset", "ready"]);

export interface EventWindow {
  /** ms since the epoch: events from this time on may be missing */
  from: number;
  /** ms since the epoch: the watcher is seeing events again from here (absent while it is still away) */
  to?: number;
}

/** What the publisher gives the bus. The bus adds the cursor. */
export interface NewEvent {
  /** ms since the epoch (default: now) */
  time?: number;
  kind: EventKind;
  /** the entry is a folder */
  dir?: boolean;
  /** agent virtual path of the entry (a move: where it is now); absent on a control event for the whole node */
  path?: string;
  /** a move: where the entry was */
  from?: string;
  /** a control event: `node` (every filesystem) or `filesystem` (the one that holds `path`) */
  scope?: "node" | "filesystem";
  /** a control event: the time window in which events may have been missed */
  window?: EventWindow;
  /** a control event: why */
  reason?: string;
  /** `ready`: mounts that no event covers (virtual paths) */
  unwatched?: string[];
  /** `pressure`: the level of the filesystem that is mounted at `path`, its free and total bytes, and the bytes lost in the last hour and six hours */
  level?: "ok" | "reserve" | "critical";
  availBytes?: number;
  sizeBytes?: number;
  loss1h?: number;
  loss6h?: number;
}

export interface ChangeEvent extends NewEvent {
  cursor: string;
  time: number;
  node: string;
  dir: boolean;
  labels?: Record<string, string>;
  fromLabels?: Record<string, string>;
}

/** The fields a filter looks at. */
export interface Matchable {
  kind: EventKind;
  dir: boolean;
  path?: string;
  from?: string;
  labels?: Record<string, string>;
  /** a move: the labels of the place the entry came from (absent when they are the labels of `path`) */
  fromLabels?: Record<string, string>;
}

/** An event as the bus holds it: the fields a filter needs and the finished line (JSON and a line feed). */
export interface Encoded extends Matchable {
  seq: number;
  time: number;
  line: Buffer;
}

/**
 * The line sent when a subscriber's own buffer filled: the stream ends, and the client reconnects with `since` = `cursor`
 * (the last event it was sent, or the `since` it asked for) and reads what it missed from the journal.
 */
export function laggedLine(node: string, cursor: string | undefined): Buffer {
  return Buffer.from(JSON.stringify({ kind: "lagged", node, ...(cursor ? { cursor } : {}), reason: "the subscriber was too slow", time: Date.now() }) + "\n");
}

export function pingLine(node: string): Buffer {
  return Buffer.from(JSON.stringify({ kind: "ping", node, time: Date.now() }) + "\n");
}

export function encodeEvent(ev: ChangeEvent): Buffer {
  return encodeLine(ev, ev.cursor, ev.node);
}

export function isPlainAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

/** Write a non-negative integer as ASCII decimal digits directly into `dst` at `off`, returning the new offset. */
export function writeUintAscii(dst: Buffer, off: number, n: number): number {
  if (n < 0x80000000) {
    let v = n | 0;
    if (v < 10) {
      dst[off] = 48 + v;
      return off + 1;
    }
    let tmp = v;
    let len = 1;
    while (tmp >= 10) {
      tmp = (tmp / 10) | 0;
      len++;
    }
    const end = off + len;
    for (let i = end - 1; i >= off; i--) {
      const q = (v / 10) | 0;
      dst[i] = 48 + (v - q * 10);
      v = q;
    }
    return end;
  }
  const s = String(n);
  dst.write(s, off, s.length, "latin1");
  return off + s.length;
}

const SLAB_SIZE = 64 * 1024;
const SLAB_MAX_ITEM = 8 * 1024;
let slab: Buffer | null = null;
let slabOff = 0;

/** Write an already-verified pure-ASCII JSON line into a shared 64 KiB slab to avoid per-event ArrayBuffer allocations. */
function allocAsciiLine(str: string): Buffer {
  const len = str.length;
  if (len > SLAB_MAX_ITEM) {
    const b = Buffer.allocUnsafe(len);
    b.write(str, 0, len, "latin1");
    return b;
  }
  if (!slab || slabOff + len > SLAB_SIZE) {
    slab = Buffer.allocUnsafe(SLAB_SIZE);
    slabOff = 0;
  }
  const start = slabOff;
  slab.write(str, start, len, "latin1");
  slabOff = start + len;
  return slab.subarray(start, slabOff);
}

/** Fast-path encoder for ordinary entry events (including labeled events and moves) when node and cursor prefix are already known to be plain ASCII. */
export function encodeEntryFast(
  cursorPrefix: string,
  seq: number,
  time: number,
  nodePart: string,
  kind: EventKind,
  dir: boolean,
  path: string,
  from: string | undefined,
  labelEntry: LabelEntry | undefined,
  fromLabelEntry: LabelEntry | undefined,
): Buffer | null {
  if (!Number.isFinite(time) || !isPlainAscii(path)) return null;
  if (from !== undefined && !isPlainAscii(from)) return null;
  if (labelEntry && !labelEntry.ascii) return null;
  if (fromLabelEntry && !fromLabelEntry.ascii) return null;
  let line = `{"cursor":"${cursorPrefix}${seq}","time":${time}${nodePart}${kind}","dir":${dir ? "true" : "false"},"path":"${path}"`;
  if (from !== undefined) line += `,"from":"${from}"`;
  if (labelEntry) line += `,"labels":${labelEntry.json}`;
  if (fromLabelEntry) line += `,"fromLabels":${fromLabelEntry.json}`;
  line += "}\n";
  return allocAsciiLine(line);
}

/** Encode a newly stamped event without first copying all its fields to add the cursor. */
export function encodeLine(ev: NewEvent & { time: number; labels?: Matchable["labels"]; fromLabels?: Matchable["fromLabels"] }, cursor: string, node: string): Buffer {
  // fixed field order, the cursor first: the journal finds a line's cursor without parsing it (see journal.ts)
  // Ordinary native paths need no JSON escaping. Fall back for control
  // characters, quotes, backslashes and non-ASCII (including lone surrogates).
  if (ev.path !== undefined && !ev.scope && !ev.window && !ev.reason && !ev.unwatched && ev.kind !== "pressure" &&
      Number.isFinite(ev.time) && isPlainAscii(ev.path) && (ev.from === undefined || isPlainAscii(ev.from)) &&
      isPlainAscii(cursor) && isPlainAscii(node) && isPlainAscii(ev.kind)) {
    const lj = ev.labels ? cachedLabelsJson(ev.labels) : undefined;
    const flj = ev.fromLabels ? cachedLabelsJson(ev.fromLabels) : undefined;
    if ((!ev.labels || lj?.ascii) && (!ev.fromLabels || flj?.ascii)) {
      let line = `{"cursor":"${cursor}","time":${ev.time},"node":"${node}","kind":"${ev.kind}","dir":${ev.dir ? "true" : "false"},"path":"${ev.path}"`;
      if (ev.from !== undefined) line += `,"from":"${ev.from}"`;
      if (lj) line += `,"labels":${lj.json}`;
      if (flj) line += `,"fromLabels":${flj.json}`;
      line += "}\n";
      return allocAsciiLine(line);
    }
  }
  const o: Record<string, unknown> = { cursor, time: ev.time, node, kind: ev.kind, dir: !!ev.dir };
  if (ev.path !== undefined) o.path = ev.path;
  if (ev.from !== undefined) o.from = ev.from;
  if (ev.labels) o.labels = ev.labels;
  if (ev.fromLabels) o.fromLabels = ev.fromLabels;
  if (ev.scope) o.scope = ev.scope;
  if (ev.window) o.window = ev.window;
  if (ev.reason) o.reason = ev.reason;
  if (ev.unwatched) o.unwatched = ev.unwatched;
  if (ev.kind === "pressure") Object.assign(o, { level: ev.level, availBytes: ev.availBytes, sizeBytes: ev.sizeBytes, loss1h: ev.loss1h, loss6h: ev.loss6h });
  return Buffer.from(JSON.stringify(o) + "\n");
}
