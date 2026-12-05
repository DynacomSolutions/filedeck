import { constants as C } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { openDir } from "./pinwalk.ts";

export const CLEANUP_RECENT_PATH = "/api/cleanup/recent";
const EVENT_LOG = "/var/lib/agent-cleanup/events.jsonl";
const EVENT_LOGS = [EVENT_LOG, ...[1, 2, 3].map((n) => EVENT_LOG + "." + n)];
const MAC_LOG = "/Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const TAIL_BYTES = 4 * 1024 * 1024;
const MAX_LINE_BYTES = 8192;
const CLOCK_SKEW_MS = 5 * 60_000;
const SLICE_MS = 5;
const PARSE_BUDGET_MS = 500;
const MAX_PARSED_LINES = 50_000;
const DAY_MS = 86_400_000;
const MAX_LIMIT = 500;
const SOURCES = new Set(["sweep", "podsweep", "exit-cleanup", "gentle-rm", "journal", "image-gc"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Event = { ts: string; source: string; what: string; bytesFreed: number | null };
type TimedEvent = { at: number; order: number; event: Event };
type Source = { name: string; available: boolean; oldestTs: string | null; note: string | null };
type Report = {
  node: string;
  windowStartMs: number;
  events: Event[];
  sources: Source[];
  truncated: boolean;
  skipped: number;
};

function timestamp(ts: string): number {
  if (ts.length > 35 || ts.trimEnd() !== ts || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]00:00)$/i.test(ts)) return NaN;
  const at = Date.parse(ts);
  // Date.parse can normalise an invalid day or accept 24:00.
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 19) === ts.slice(0, 19).toUpperCase() ? at : NaN;
}

// Consume escaped backslashes and complete pairs before testing for an unpaired surrogate.
const jsonEscapes = /\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|(\\u[dD][89a-fA-F][\da-fA-F]{2})|\\./g;

function jsonEvent(line: string): Event | undefined {
  if (line.includes("\\u")) {
    for (const match of line.matchAll(jsonEscapes)) {
      if (match[1]) return;
    }
  }
  try {
    const value = JSON.parse(line);
    if (!value || typeof value.node !== "string" || typeof value.ts !== "string" ||
        !SOURCES.has(value.source) || typeof value.what !== "string" ||
        (value.bytesFreed !== null && (!Number.isSafeInteger(value.bytesFreed) || value.bytesFreed < 0))) return;
    const { ts, source, what, bytesFreed } = value as Event;
    return { ts, source, what, bytesFreed };
  } catch {
    return;
  }
}

const SIZE_UNITS = new Map([
  ["B", 1], ["KiB", 1024], ["MiB", 1024 ** 2], ["GiB", 1024 ** 3], ["TiB", 1024 ** 4],
  ["KB", 1000], ["MB", 1000 ** 2], ["GB", 1000 ** 3], ["TB", 1000 ** 4],
]);

function sizeBytes(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?) (\S+)$/.exec(text);
  if (!match) return null;
  const bytes = Math.round(Number(match[1]) * (SIZE_UNITS.get(match[2]!) ?? NaN));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function macParser() {
  let run: Pick<TimedEvent, "at"> & { ts: string } | undefined;
  return {
    clear() { run = undefined; },
    parse(line: string): Omit<TimedEvent, "order"> | undefined | null {
      if (line.startsWith("==")) {
        run = undefined;
        const ts = /^== image-cache gc (?:apply|auto) (\S+) ==$/.exec(line)?.[1];
        const at = ts === undefined ? NaN : timestamp(ts);
        if (!Number.isFinite(at)) return;
        run = { ts: new Date(at).toISOString(), at };
        return null;
      }
      if (line.startsWith("freed ")) run = undefined;
      if (!line.startsWith("deleted ")) return null;
      if (!run) return;
      const match = /^deleted ([\s\S]+) \(([^()]*)\)$/.exec(line);
      if (!match) return;
      const bytesFreed = sizeBytes(match[2]!);
      if (bytesFreed === null) return;
      return { at: run.at, event: { ts: run.ts, source: "mac-cache-gc", what: match[1]!, bytesFreed } };
    },
  };
}

function parseJson(line: string): Omit<TimedEvent, "order"> | undefined {
  const event = jsonEvent(line);
  if (!event) return;
  const at = timestamp(event.ts);
  if (Number.isFinite(at)) return { at, event };
}

const regularOnly = (file: { isFile(): boolean }) => {
  if (!file.isFile()) throw new Error("not a regular cleanup file");
};

// Check the metadata again after opening the file for reading.
export async function openCheckedCleanupFile(absolute: string): Promise<FileHandle> {
  // Darwin O_NOFOLLOW_ANY rejects symlinks in every component of this single open.
  const noFollowAny = process.platform === "darwin" ? 0x20000000 : 0;
  const expected = await fs.lstat(absolute, { bigint: true });
  regularOnly(expected);
  const fh = await fs.open(absolute, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW | C.O_NOCTTY | noFollowAny);
  try {
    const opened = await fh.stat({ bigint: true });
    regularOnly(opened);
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.uid !== expected.uid ||
        opened.gid !== expected.gid || opened.mode !== expected.mode) {
      throw new Error("cleanup file changed during open");
    }
    return fh;
  } catch (error) {
    await fh.close();
    throw error;
  }
}

// Only the cleanup reader passes paths to this function. Start at the filesystem root.
export async function openCleanupFile(root: string, log: string): Promise<FileHandle> {
  const absolute = path.join(path.resolve(root), log);
  if (process.platform === "darwin") return openCheckedCleanupFile(absolute);
  if (process.platform !== "linux") throw new Error("cleanup file access is unavailable");
  const parts = absolute.split("/").filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error("missing cleanup file name");
  let dir = await openDir("/");
  try {
    for (const part of parts) {
      const parent = dir;
      dir = await openDir(`/proc/self/fd/${parent.fd}/${part}`);
      await parent.close();
    }
    // Linux O_PATH pins the entry without opening a device or FIFO for I/O.
    const entry = await fs.open(`/proc/self/fd/${dir.fd}/${name}`, 0o10000000 | C.O_NOFOLLOW);
    try {
      regularOnly(await entry.stat());
      return await fs.open(`/proc/self/fd/${entry.fd}`, C.O_RDONLY | C.O_NONBLOCK);
    } finally {
      await entry.close();
    }
  } finally {
    await dir.close();
  }
}

async function readTail(root: string, path: string): Promise<{ bytes: Buffer; clipped: boolean }> {
  const fh = await openCleanupFile(root, path);
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const previous = Buffer.alloc(1);
    const partial = start > 0 && ((await fh.read(previous, 0, 1, start - 1)).bytesRead !== 1 || previous[0] !== 10);
    const bytes = Buffer.allocUnsafe(size - start);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await fh.read(bytes, used, bytes.length - used, start + used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    const tail = bytes.subarray(0, used);
    const newline = partial ? tail.indexOf(10) : -1;
    const firstLine = !partial ? 0 : newline < 0 ? tail.length : newline + 1;
    return { bytes: tail.subarray(firstLine), clipped: start > 0 || used < bytes.length };
  } finally {
    await fh.close();
  }
}

function compare(a: TimedEvent, b: TimedEvent): number {
  return a.at - b.at || a.order - b.order;
}

class RecentEvents {
  private readonly heap: TimedEvent[] = [];

  constructor(private readonly limit: number) {}

  // Keep the oldest retained event at the root and return true when an event is omitted.
  add(item: TimedEvent): boolean {
    const heap = this.heap;
    if (heap.length < this.limit) {
      let i = heap.length;
      while (i > 0) {
        const parent = Math.floor((i - 1) / 2);
        if (compare(heap[parent]!, item) <= 0) break;
        heap[i] = heap[parent]!;
        i = parent;
      }
      heap[i] = item;
      return false;
    }
    if (compare(item, heap[0]!) <= 0) return true;
    let i = 0;
    for (let child = 1; child < heap.length; child = 2 * i + 1) {
      if (child + 1 < heap.length && compare(heap[child + 1]!, heap[child]!) < 0) child++;
      if (compare(item, heap[child]!) <= 0) break;
      heap[i] = heap[child]!;
      i = child;
    }
    heap[i] = item;
    return true;
  }

  newest(): Event[] {
    return this.heap.sort((a, b) => compare(b, a)).map(({ event }) => event);
  }
}

function whole(value: string): number {
  if (!value || /[^0-9]/.test(value)) return NaN;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : NaN;
}

function sanitise(what: string): string {
  const chars: string[] = [];
  for (const char of what) {
    if (/\p{Cc}/u.test(char)) continue;
    chars.push(char);
    if (chars.length === 512) break;
  }
  return chars.join("");
}

export async function cleanupRecent(
  root: string, node: string, query: URLSearchParams, now = Date.now(), mac = process.platform === "darwin",
): Promise<Report | { error: string }> {
  const since = query.get("sinceMs");
  const windowStartMs = since === null ? now - DAY_MS : whole(since);
  const askedLimit = whole(query.get("limit") ?? String(MAX_LIMIT));
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(askedLimit) || askedLimit === 0) {
    return { error: "sinceMs must be a non-negative integer and limit must be a positive integer" };
  }
  const limit = Math.min(askedLimit, MAX_LIMIT);
  const sources: Source[] = [];
  const recent = new RecentEvents(limit);
  let skipped = 0;
  let truncated = false;
  let lines = 0;
  const deadline = performance.now() + PARSE_BUDGET_MS;
  const logs = mac ? [...EVENT_LOGS.map((log) => "/private" + log), MAC_LOG] : EVENT_LOGS;
  for (const [fileIndex, path] of logs.entries()) {
    const isMac = path === MAC_LOG;
    const parser = isMac ? macParser() : undefined;
    const name = path.slice(path.lastIndexOf("/") + 1);
    let tail: Awaited<ReturnType<typeof readTail>>;
    try {
      tail = await readTail(root, path);
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      sources.push({ name, available: false, oldestTs: null, note: missing ? "no cleanup record" : "cleanup record unavailable" });
      if (!missing) truncated = true;
      continue;
    }
    truncated ||= tail.clipped;
    let yieldAt = performance.now() + SLICE_MS;
    let oldest: { at: number; ts: string } | undefined;
    for (let start = 0; start < tail.bytes.length;) {
      const current = performance.now();
      if (current >= deadline || lines >= MAX_PARSED_LINES) {
        truncated = true;
        break;
      }
      if (current >= yieldAt) {
        await setImmediate();
        yieldAt = performance.now() + SLICE_MS;
        continue;
      }
      lines++;
      const newline = tail.bytes.indexOf(10, start);
      const end = newline < 0 ? tail.bytes.length : newline;
      const line = tail.bytes.subarray(start, end > start && tail.bytes[end - 1] === 13 ? end - 1 : end);
      start = end + 1;
      let parsed: Omit<TimedEvent, "order"> | undefined | null;
      if (line.length > 0 && line.length <= MAX_LINE_BYTES) {
        try {
          const text = utf8.decode(line);
          parsed = parser ? parser.parse(text) : parseJson(text);
        } catch { /* Invalid UTF-8 is a malformed line. */ }
      }
      if (parsed === undefined && parser && line[0] === 61 && line[1] === 61) {
        parser.clear();
      }
      if (parsed === null) continue;
      if (parsed === undefined || parsed.at > now + CLOCK_SKEW_MS) {
        skipped++;
        continue;
      }
      const { at, event } = parsed;
      if (!oldest || at < oldest.at) oldest = { at, ts: event.ts };
      if (at >= windowStartMs) {
        event.what = sanitise(event.what);
        if (recent.add({ at, order: start - fileIndex * (TAIL_BYTES + 2), event })) truncated = true;
      }
    }
    sources.push({ name, available: true, oldestTs: oldest?.ts ?? null, note: isMac ? "sizes are estimates" : null });
  }
  return { node, windowStartMs, events: recent.newest(), sources, truncated, skipped };
}
