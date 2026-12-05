import { openFile } from "./fsops.ts";

export const CLEANUP_RECENT_PATH = "/api/cleanup/recent";
const EVENT_LOG = "/var/lib/agent-cleanup/events.jsonl";
const EVENT_LOGS = [EVENT_LOG, ...[1, 2, 3].map((n) => EVENT_LOG + "." + n)];
const MAC_LOG = "/Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const TAIL_BYTES = 4 * 1024 * 1024;
const DAY_MS = 86_400_000;
const MAX_LIMIT = 500;
const SOURCES = new Set(["sweep", "podsweep", "exit-cleanup", "gentle-rm", "journal", "image-gc"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Event = { ts: string; source: string; what: string; bytesFreed: number | null };
type TimedEvent = { at: number; event: Event };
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
  if (ts.trimEnd() !== ts || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]00:00)$/i.test(ts)) return NaN;
  const at = Date.parse(ts);
  // Date.parse can normalise an invalid day or accept 24:00.
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 19) === ts.slice(0, 19).toUpperCase() ? at : NaN;
}

function jsonEvent(line: string): Event | undefined {
  try {
    const value = JSON.parse(line);
    if (!value || typeof value.node !== "string" || typeof value.ts !== "string" ||
        !SOURCES.has(value.source) || typeof value.what !== "string" || /\p{Cs}/u.test(value.what) ||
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

function macParser(): (line: string) => Event | undefined | null {
  let ts: string | undefined;
  return (line) => {
    if (line.startsWith("== image-cache gc ")) {
      ts = /^== image-cache gc (?:apply|auto) (\S+) ==$/.exec(line)?.[1];
      if (ts === undefined || !Number.isFinite(timestamp(ts))) {
        ts = undefined;
        return;
      }
      return null;
    }
    if (line.startsWith("freed ")) ts = undefined;
    if (!line.startsWith("deleted ")) return null;
    if (!ts) return;
    const match = /^deleted (.+) \(([^()]*)\)$/.exec(line);
    if (match) return { ts, source: "mac-cache-gc", what: match[1]!, bytesFreed: sizeBytes(match[2]!) };
  };
}

async function readTail(root: string, path: string): Promise<{ bytes: Buffer; clipped: boolean }> {
  const { fh, size } = await openFile(root, path);
  try {
    const start = Math.max(0, size - TAIL_BYTES);
    const bytes = Buffer.allocUnsafe(size - start);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await fh.read(bytes, used, bytes.length - used, start + used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    const tail = bytes.subarray(0, used);
    // Discard the first line when the tail starts inside the file.
    const newline = tail.indexOf(10);
    const firstLine = start === 0 ? 0 : newline < 0 ? tail.length : newline + 1;
    return { bytes: tail.subarray(firstLine), clipped: start > 0 || used < bytes.length };
  } finally {
    await fh.close();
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
  const recent: TimedEvent[] = [];
  let skipped = 0;
  let truncated = false;
  for (const path of mac ? [...EVENT_LOGS, MAC_LOG] : EVENT_LOGS) {
    const isMac = path === MAC_LOG;
    const parser = isMac ? macParser() : jsonEvent;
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
    const inWindow: TimedEvent[] = [];
    let oldest: { at: number; ts: string } | undefined;
    for (let start = 0; start < tail.bytes.length;) {
      const newline = tail.bytes.indexOf(10, start);
      const end = newline < 0 ? tail.bytes.length : newline;
      const line = tail.bytes.subarray(start, end > start && tail.bytes[end - 1] === 13 ? end - 1 : end);
      start = end + 1;
      let event: Event | undefined | null;
      try { event = parser(utf8.decode(line)); } catch { /* Invalid UTF-8 is a malformed line. */ }
      if (event === null) continue;
      const at = event === undefined ? NaN : timestamp(event.ts);
      if (event === undefined || !Number.isFinite(at)) {
        skipped++;
        continue;
      }
      if (!oldest || at < oldest.at) oldest = { at, ts: event.ts };
      if (at >= windowStartMs) {
        event.what = sanitise(event.what);
        inWindow.push({ at, event });
      }
    }
    sources.push({ name, available: true, oldestTs: oldest?.ts ?? null, note: isMac ? "sizes are estimates" : null });
    // Later lines come first when several events have the same timestamp.
    for (let i = inWindow.length - 1; i >= 0; i--) recent.push(inWindow[i]!);
    recent.sort((a, b) => b.at - a.at);
    if (recent.length > limit) {
      truncated = true;
      recent.length = limit;
    }
  }
  return { node, windowStartMs, events: recent.map(({ event }) => event), sources, truncated, skipped };
}
