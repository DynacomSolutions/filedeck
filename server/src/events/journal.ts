import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline, Transform } from "node:stream";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { constants, createGunzip, gzip, gunzip } from "node:zlib";
import { randomBytes } from "node:crypto";
import { formatCursor } from "./cursor.ts";
import { isPlainAscii } from "./types.ts";

/**
 * The event journal of one agent: a bounded, append-only record of the encoded event lines, so a subscriber that was away can read what it
 * missed. Lines are kept as they were sent (JSON, one per line, the cursor first), in plain, gzip or zstd segment files `seg-<first seq>.jsonl[.gz|.zst]` next to a `meta.json` that
 * holds the epoch. Whole segments are removed from the old end when the journal is older than `maxAgeMs` or larger than `maxBytes`.
 * The last events are also kept in memory (the ring), so a client that is close behind reads no file.
 *
 * Only the process that holds the agent's writer lease appends (the Bus asks, see bus.ts). The cursor is `<node>:<epoch>:<seq>`; a new epoch starts
 * when the journal is lost or started over (no segment left, an unreadable `meta.json`), and whenever the last writer did not stop cleanly: `meta.json` says
 * `clean` only after `close()` wrote every event, and `open()` clears it. A crash, a failed write or a lost lease leaves it cleared, so a restart never
 * continues an epoch from a disk that is behind what readers were told (sequence numbers would then mean other events).
 * Without a directory (`dir` null) the journal lives in memory only, with a new epoch at every start.
 */

export interface JournalOptions {
  /** where the segments live; null = memory only */
  dir: string | null;
  node: string;
  /** keep at most this many bytes on disk (default 256 MiB; the agent cuts it to a quarter of the memory limit, see `journalLimit`) */
  maxBytes?: number;
  /** drop segments whose last event is older than this (default 24 h) */
  maxAgeMs?: number;
  /** a segment is closed once it holds this many bytes (default: a quarter of the limit, at most 64 MiB) */
  segmentBytes?: number;
  /** events kept in memory (default 8192) and their bytes (default 8 MiB) */
  ringEvents?: number;
  ringBytes?: number;
  /** pending lines are written at least this often (default 50 ms) */
  flushMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

/** The cursor asked for is not in the journal any more (older than its start, from another epoch, or from after its end). */
export class JournalGap extends Error {
  constructor(public why: "epoch" | "old" | "future" | "lost") {
    super(`journal gap: ${why}`);
  }
}

type Codec = "gzip" | "zstd";

interface Segment {
  first: number;
  last: number;
  bytes: number;
  /** time of the segment's last event */
  lastTime: number;
  /** time of the segment's first event (0 = not known) */
  firstTime: number;
  file: string;
  /** Each flush appends one compressed member/frame. Keep the codec, logical
   * byte budget and the physical offset of the last member for a bounded restart. */
  packed?: { codec: Codec; stored: number; tail: number };
  /** Sparse in-memory seek points at complete member/frame boundaries. */
  seeks?: { first: number; offset: number; logical: number }[];
}

interface ZstdBindings {
  zstdCompress?: (buf: Buffer, opts: { params?: Record<number, number> }, cb: (err: Error | null, res: Buffer) => void) => void;
  zstdCompressSync?: (buf: Buffer, opts?: { params?: Record<number, number> }) => Buffer;
  zstdDecompress?: (buf: Buffer, opts: { maxOutputLength?: number }, cb: (err: Error | null, res: Buffer) => void) => void;
  zstdDecompressSync?: (buf: Buffer, opts?: { maxOutputLength?: number }) => Buffer;
  createZstdDecompress?: (opts?: { chunkSize?: number }) => Transform;
  constants: typeof constants & { ZSTD_c_compressionLevel?: number };
}

const zstd = zlib as unknown as ZstdBindings;
const ZSTD_LEVEL_PARAM = zstd.constants.ZSTD_c_compressionLevel;

/** Verify that Node's built-in zstd bindings can compress and decompress a single frame. */
function probeZstdSingleFrame(): boolean {
  if (typeof zstd.zstdCompress !== "function"
    || typeof zstd.zstdCompressSync !== "function"
    || typeof zstd.zstdDecompress !== "function"
    || typeof zstd.zstdDecompressSync !== "function"
    || typeof zstd.createZstdDecompress !== "function") {
    return false;
  }
  try {
    const opts = ZSTD_LEVEL_PARAM !== undefined ? { params: { [ZSTD_LEVEL_PARAM]: 1 } } : {};
    const f1 = zstd.zstdCompressSync(Buffer.from("frame-one\n"), opts);
    const out = zstd.zstdDecompressSync(f1);
    return out.toString("utf8") === "frame-one\n";
  } catch {
    return false;
  }
}

/** Node 22's zstd decoder stops after the first concatenated frame; detect whether native multi-frame decoding works. */
function probeZstdNativeMultiFrame(): boolean {
  if (typeof zstd.zstdCompressSync !== "function" || typeof zstd.zstdDecompressSync !== "function") return false;
  try {
    const opts = ZSTD_LEVEL_PARAM !== undefined ? { params: { [ZSTD_LEVEL_PARAM]: 1 } } : {};
    const f1 = zstd.zstdCompressSync(Buffer.from("frame-one\n"), opts);
    const f2 = zstd.zstdCompressSync(Buffer.from("frame-two\n"), opts);
    const out = zstd.zstdDecompressSync(Buffer.concat([f1, f2]));
    return out.toString("utf8") === "frame-one\nframe-two\n";
  } catch {
    return false;
  }
}

export const HAS_ZSTD = probeZstdSingleFrame();
export const HAS_ZSTD_NATIVE_MULTI = HAS_ZSTD && probeZstdNativeMultiFrame();

const SEG = /^seg-(\d{15})\.jsonl(\.gz|\.zst)?$/;
const gzipCompress = promisify(gzip);
const gzipDecompress = promisify(gunzip);
const zstdCompressAsync = HAS_ZSTD ? promisify(zstd.zstdCompress!) : null;
const zstdDecompressAsync = HAS_ZSTD ? promisify(zstd.zstdDecompress!) : null;

/**
 * Scan one RFC 8878 zstd frame (or skippable frame) starting at `off`.
 * Returns the exact frame byte length if complete, `0` if more bytes are needed,
 * or `-1` if the magic or frame header is invalid.
 */
export function nextZstdFrameSize(buf: Buffer, off = 0): number {
  const len = buf.length;
  if (len - off < 4) return 0;
  const magic = buf.readUInt32LE(off);
  if (((magic & 0xfffffff0) >>> 0) === 0x184d2a50) {
    if (len - off < 8) return 0;
    const total = 8 + buf.readUInt32LE(off + 4);
    return off + total <= len ? total : 0;
  }
  if (magic !== 0xfd2fb528) return -1;
  if (len - off < 5) return 0;
  const fhd = buf[off + 4]!;
  if ((fhd & 0x08) !== 0) return -1;
  const singleSegment = (fhd & 0x20) !== 0;
  const hasChecksum = (fhd & 0x04) !== 0;
  const dictFlag = fhd & 0x03;
  const dictBytes = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  const fcsFlag = (fhd >>> 6) & 0x03;
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  const winBytes = singleSegment ? 0 : 1;
  let pos = off + 5 + winBytes + dictBytes + fcsBytes;
  if (pos > len) return 0;
  for (;;) {
    if (pos + 3 > len) return 0;
    const hdr = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
    const lastBlock = (hdr & 1) !== 0;
    const blockType = (hdr >>> 1) & 3;
    if (blockType === 3) return -1;
    const blockSize = hdr >>> 3;
    const payloadLen = blockType === 1 ? 1 : blockSize;
    pos += 3 + payloadLen;
    if (pos > len) return 0;
    if (lastBlock) break;
  }
  if (hasChecksum) {
    pos += 4;
    if (pos > len) return 0;
  }
  return pos - off;
}

/** Decompress one or more concatenated RFC 8878 zstd frames, enforcing a total output cap. */
export async function decompressZstdFrames(data: Buffer, maxOutputLength: number): Promise<Buffer> {
  if (!zstdDecompressAsync) throw new Error("zstd decompression unavailable");
  if (data.length === 0) return Buffer.alloc(0);
  let off = 0;
  let total = 0;
  const parts: Buffer[] = [];
  while (off < data.length) {
    const size = nextZstdFrameSize(data, off);
    if (size <= 0) throw new Error(size < 0 ? "invalid zstd frame" : "truncated zstd frame");
    if (((data.readUInt32LE(off) & 0xfffffff0) >>> 0) === 0x184d2a50) {
      off += size;
      continue;
    }
    const remain = maxOutputLength - total;
    if (remain < 0) throw new Error("zstd output exceeds limit");
    const frame = off === 0 && size === data.length ? data : data.subarray(off, off + size);
    // When remain === 0, cap decompression to 1 byte so valid empty frames succeed
    // while any non-empty output trips the total > maxOutputLength guard below.
    const out = await zstdDecompressAsync(frame, { maxOutputLength: Math.max(1, remain) });
    total += out.length;
    if (total > maxOutputLength) throw new Error("zstd output exceeds limit");
    parts.push(out);
    off += size;
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, total);
}

const MAX_ZSTD_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Streaming multi-frame zstd decompressor for runtimes (such as Node 22) whose
 * built-in `createZstdDecompress` stops after the first concatenated frame.
 */
export function createZstdFrameSplitterDecompressor(chunkSize?: number): Transform {
  if (!zstdDecompressAsync) throw new Error("zstd decompression unavailable");
  const decompress = zstdDecompressAsync;
  let carry: Buffer = Buffer.alloc(0);
  return new Transform({
    highWaterMark: chunkSize,
    transform(chunk: Buffer, _encoding, cb) {
      if (carry.length + chunk.length > MAX_ZSTD_FRAME_BYTES) {
        carry = Buffer.alloc(0);
        cb(new Error("zstd frame exceeds maximum size"));
        return;
      }
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      const run = async () => {
        while (off < buf.length) {
          if (this.destroyed) {
            carry = Buffer.alloc(0);
            return;
          }
          const size = nextZstdFrameSize(buf, off);
          if (size < 0) throw new Error("invalid zstd frame");
          if (size === 0) break;
          if (size > MAX_ZSTD_FRAME_BYTES) throw new Error("zstd frame exceeds maximum size");
          if (((buf.readUInt32LE(off) & 0xfffffff0) >>> 0) === 0x184d2a50) {
            off += size;
            continue;
          }
          const frame = buf.subarray(off, off + size);
          off += size;
          const out = await decompress(frame, { maxOutputLength: MAX_ZSTD_FRAME_BYTES });
          if (this.destroyed) {
            carry = Buffer.alloc(0);
            return;
          }
          if (out.length) this.push(out);
        }
        carry = off < buf.length ? Buffer.from(buf.subarray(off)) : Buffer.alloc(0);
      };
      run().then(() => cb(), (err) => cb(err as Error));
    },
    flush(cb) {
      if (carry.length) {
        carry = Buffer.alloc(0);
        cb(new Error("truncated zstd frame"));
        return;
      }
      cb();
    },
  });
}

async function compressFrame(codec: Codec, data: Buffer): Promise<Buffer> {
  if (codec === "zstd") {
    if (!zstdCompressAsync) throw new Error("zstd compression unavailable");
    const opts = ZSTD_LEVEL_PARAM !== undefined ? { params: { [ZSTD_LEVEL_PARAM]: 1 } } : {};
    if (data.length <= MAX_ZSTD_FRAME_BYTES) return zstdCompressAsync(data, opts);
    const frames: Buffer[] = [];
    for (let off = 0; off < data.length; off += MAX_ZSTD_FRAME_BYTES) {
      frames.push(await zstdCompressAsync(data.subarray(off, off + MAX_ZSTD_FRAME_BYTES), opts));
    }
    return Buffer.concat(frames);
  }
  return gzipCompress(data, { level: constants.Z_BEST_SPEED });
}

function decompressFrame(codec: Codec, data: Buffer, maxOutputLength: number): Promise<Buffer> {
  if (codec === "zstd") {
    if (!zstdDecompressAsync) return Promise.reject(new Error("zstd decompression unavailable"));
    return HAS_ZSTD_NATIVE_MULTI ? zstdDecompressAsync(data, { maxOutputLength }) : decompressZstdFrames(data, maxOutputLength);
  }
  return gzipDecompress(data, { maxOutputLength });
}

function createDecompressor(codec: Codec, chunkSize: number): Transform {
  if (codec === "zstd") {
    if (!zstd.createZstdDecompress) throw new Error("zstd decompression unavailable");
    return HAS_ZSTD_NATIVE_MULTI ? zstd.createZstdDecompress({ chunkSize }) : createZstdFrameSplitterDecompressor(chunkSize);
  }
  return createGunzip({ chunkSize });
}
const segName = (first: number) => `seg-${String(first).padStart(15, "0")}.jsonl`;
const DEFAULT_MAX_BYTES = 256 * 1024 ** 2;
/** The journal's files are read and written through the page cache, which the memory cgroup of the pod is charged for: it may hold at most this share of the limit. */
export const JOURNAL_MEMORY_SHARE = 0.25;

/**
 * The size limit to use for the journal: `requested`, but at most a quarter of the memory limit of the cgroup (`memMax`, 0 = no limit). A 2 GiB journal in a
 * 2 GiB pod fills the cgroup with page cache (row 253). `clamped` says that the request was cut.
 */
export function journalLimit(requested: number, memMax: number): { bytes: number; clamped: boolean } {
  if (!(requested > 0) || !(memMax > 0)) return { bytes: requested, clamped: false };
  const cap = Math.floor(memMax * JOURNAL_MEMORY_SHARE);
  return requested > cap ? { bytes: cap, clamped: true } : { bytes: requested, clamped: false };
}
const DEFAULT_MAX_AGE = 24 * 3600_000;
const FLUSH_BYTES = 1024 * 1024;
const STAGE_SIZE = FLUSH_BYTES + 16 * 1024;
const MEM_STAGE_SIZE = 64 * 1024;
const READ_CHUNK = 256 * 1024;

/** The sequence number in a line that starts `{"cursor":"<node>:<epoch>:<seq>"`. */
export function lineSeq(line: Buffer, from = 0): number {
  const end = line.indexOf(0x22, from + 11); // the quote that ends the cursor
  if (end < 0) return -1;
  const colon = line.lastIndexOf(0x3a, end);
  if (colon < 0) return -1;
  let n = 0;
  for (let i = colon + 1; i < end; i++) {
    const d = line[i]! - 48;
    if (d < 0 || d > 9) return -1;
    n = n * 10 + d;
  }
  return n;
}

export class Journal {
  private _epoch = "";
  private _cursorPrefix = "";
  private _cursorPrefixPlain = true;
  private _cursorPrefixBuf: Buffer = Buffer.alloc(0);
  private seq = 0;
  private segs: Segment[] = [];
  // Consecutive sequence numbers address slots directly in parallel arrays
  // (zero per-event wrapper object or subarray allocation). Drop the buffer
  // reference on byte eviction even when there are unused slots at the end.
  private ringSeq: Float64Array | null = null;
  private ringTime: Float64Array | null = null;
  private ringBuf: (Buffer | undefined)[] = [];
  private ringOff: Int32Array | null = null;
  private ringLen: Int32Array | null = null;
  private ringCount = 0;
  private ringSlot(seq: number): number {
    if (!this.ringCount || seq <= this.seq - this.ringCount || seq > this.seq) return -1;
    return seq % this.o.ringEvents;
  }
  private ringBytes = 0;
  // Append-only staging slab: encoded entry lines land directly inside `stageBuf`
  // so `doFlush()` compresses one contiguous subarray without `Buffer.concat` or
  // per-event `FastBuffer` allocations. `pendingChunks` holds rotated slabs or
  // fallback pre-encoded lines when mixed with `write()`.
  private stageBuf: Buffer | null = null;
  private stageStart = 0;
  private stageOff = 0;
  private pendingChunks: Buffer[] = [];
  private pendingCount = 0;
  private pendingBytes = 0;
  private pendingFirst = 0;
  private pendingLastTime = 0;
  private chain: Promise<void> = Promise.resolve();
  /** the flush that waits in `chain` and has not started: later calls join it instead of queueing one link per event while the disk lags */
  private queuedFlush: Promise<void> | null = null;
  private timer: NodeJS.Timeout | undefined;
  private fh: fsp.FileHandle | null = null;
  private opened = false;
  private failed = false;
  private closed = false;
  private closing: Promise<void> | undefined;
  /** true while `release()` runs: what is queued is dropped, and nothing more is written (the lease is gone) */
  private dropping = false;
  /** how many times `open()` found a journal that its last writer had not closed cleanly (a crash, a failed write, a lost lease) */
  uncleanOpens = 0;
  /** false when the directory must not be used by this process (it has no lease on the shared state): the journal is then in memory only */
  private disk = true;
  appended = 0;
  /** until when the writer before this one watched (its last heartbeat or clean stop); 0 = unknown or a new journal */
  coveredUntil = 0;
  private lastCover = 0;
  private o: Required<Pick<JournalOptions, "maxBytes" | "maxAgeMs" | "ringEvents" | "ringBytes" | "flushMs">> & JournalOptions & { segmentBytes: number; now: () => number };

  constructor(o: JournalOptions) {
    const maxBytes = o.maxBytes ?? DEFAULT_MAX_BYTES;
    this.o = {
      ...o,
      maxBytes,
      maxAgeMs: o.maxAgeMs ?? DEFAULT_MAX_AGE,
      segmentBytes: o.segmentBytes ?? Math.max(4096, Math.min(64 * 1024 * 1024, Math.floor(maxBytes / 4))),
      ringEvents: o.ringEvents ?? 8192,
      ringBytes: o.ringBytes ?? 8 * 1024 * 1024,
      flushMs: o.flushMs ?? 1500,
      now: o.now ?? Date.now,
    };
    this.epoch = newEpoch();
  }

  get epoch(): string {
    return this._epoch;
  }

  set epoch(v: string) {
    this._epoch = v;
    this._cursorPrefix = `${this.o.node}:${v}:`;
    this._cursorPrefixPlain = isPlainAscii(this._cursorPrefix);
    this._cursorPrefixBuf = Buffer.from(`{"cursor":"${this._cursorPrefix}`, "latin1");
  }

  get cursorPrefix(): string {
    return this._cursorPrefix;
  }

  get cursorPrefixPlain(): boolean {
    return this._cursorPrefixPlain;
  }

  get cursorPrefixBuf(): Buffer {
    return this._cursorPrefixBuf;
  }

  get stageBuffer(): Buffer | null {
    return this.stageBuf;
  }

  get dir(): string | null {
    return this.o.dir;
  }

  /** The newest sequence number (0 = none yet). */
  get head(): number {
    return this.seq;
  }

  /** The oldest sequence number a reader can still get (head + 1 when the journal is empty). */
  get oldest(): number {
    if (this.segs.length) return this.segs[0]!.first;
    if (this.pendingCount) return this.pendingFirst; // (written but for the flush that is due)
    return this.seq - this.ringCount + 1;
  }

  /** Time of the newest event on disk or in the ring (0 = none). */
  get lastTime(): number {
    const slot = this.ringSlot(this.seq);
    const rt = slot >= 0 && this.ringTime ? this.ringTime[slot]! : 0;
    return Math.max(this.pendingLastTime, rt, this.segs.at(-1)?.lastTime ?? 0);
  }

  /** Entries held in memory (see EventBus.entries). */
  structureEntries(): Record<string, number> {
    return { "journal.ring": this.ringCount, "journal.ringBytes": this.ringBytes, "journal.pending": this.pendingCount, "journal.pendingBytes": this.pendingBytes, "journal.segments": this.segs.length };
  }

  /** the size limit in bytes */
  get limitBytes(): number {
    return this.o.maxBytes;
  }

  get bytes(): number {
    return this.segs.reduce((n, s) => n + s.bytes, 0) + this.pendingBytes;
  }

  /** Age in ms of the oldest event still held (0 = none). */
  get oldestAgeMs(): number {
    const slot = this.ringSlot(this.seq - this.ringCount + 1);
    const t = this.segs[0]?.firstTime || (slot >= 0 && this.ringTime ? this.ringTime[slot]! : 0) || 0;
    return t ? Math.max(0, this.o.now() - t) : 0;
  }

  /** false when the directory could not be used: the journal then lives in memory only */
  get persistent(): boolean {
    return this.o.dir !== null && !this.failed && this.disk;
  }

  /** Read what is on disk: the epoch, the segments and where the sequence continues. A directory that cannot be used leaves the journal in memory. */
  async open(disk = true): Promise<void> {
    if (this.opened) return;
    this.opened = true;
    this.disk = disk;
    const dir = this.o.dir;
    if (!dir || !disk) return;
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const names = (await fsp.readdir(dir)).filter((n) => SEG.test(n)).sort();
      let epoch = "";
      let packed: Record<string, { stored: number; tail: number; bytes: number; firstTime: number; codec?: Codec }> | undefined;
      let head: number | undefined;
      let clean = false;
      this.coveredUntil = 0;
      try {
        const m = JSON.parse(await fsp.readFile(path.join(dir, "meta.json"), "utf8"));
        // On downgrade an older writer must reset, never reuse a cursor
        // for an event held only in a compressed segment it cannot read.
        const id = m.zstdEpoch ?? m.gzipEpoch ?? m.epoch;
        if (typeof id === "string" && /^[0-9a-z]{1,16}$/.test(id) && m.node === this.o.node) epoch = id;
        if (m.zstdEpoch || m.gzipEpoch) {
          packed = m.packed;
          head = m.head;
          if (!packed || typeof packed !== "object" || !Number.isSafeInteger(head)) epoch = "";
        }
        clean = m.clean === true;
        if (!clean) this.uncleanOpens++;
        this.coveredUntil = typeof m.covered === "number" ? m.covered : 0;
      } catch {
        /* no meta, or damaged: a new epoch below */
      }
      const segs: Segment[] = [];
      let compressed = 0;
      for (const n of names) {
        const file = path.join(dir, n);
        const ext = n.endsWith(".zst") ? "zstd" : n.endsWith(".gz") ? "gzip" : null;
        if (ext && !packed) {
          // Orphan from a crash or a downgrade to a plain writer.
          await fsp.rm(file, { force: true });
          continue;
        }
        const st = await fsp.stat(file);
        const first = Number(SEG.exec(n)![1]);
        const s: Segment = { first, last: first - 1, bytes: st.size, lastTime: st.mtimeMs, firstTime: 0, file };
        if (ext) {
          compressed++;
          const g = packed?.[n];
          if ((ext === "zstd" && !HAS_ZSTD) || !g || (g.codec !== undefined && g.codec !== ext)
              || g.stored !== st.size || !Number.isSafeInteger(g.tail) || g.tail < 0 || g.tail >= g.stored
              || !Number.isSafeInteger(g.bytes) || g.bytes <= 0 || !Number.isFinite(g.firstTime)) epoch = "";
          else {
            s.packed = { codec: ext, stored: g.stored, tail: g.tail };
            s.bytes = g.bytes;
            s.firstTime = g.firstTime;
          }
        }
        segs.push(s);
      }
      // the tail of the newest segment tells where the sequence continues; a half-written last line is cut off
      const lastSeg = segs.at(-1);
      let ok = !!epoch && clean && segs.length > 0;
      if (packed && Object.keys(packed).length !== compressed) ok = false;
      if (ok && lastSeg) ok = await this.scanTail(lastSeg) && (head === undefined || head === lastSeg.last);
      if (ok) {
        for (let i = 0; i < segs.length - 1; i++) segs[i]!.last = segs[i + 1]!.first - 1;
        this.segs = segs.filter((s) => s.last >= s.first - 1);
        this.seq = lastSeg!.last;
        this.epoch = epoch;
        const first = this.segs[0];
        if (first && !first.packed) first.firstTime = await this.firstTimeOf(first);
      } else {
        // not stopped cleanly, lost or damaged: nothing on disk is trusted, the epoch changes, and old cursors get a reset
        for (const s of segs) await fsp.rm(s.file, { force: true });
        this.segs = [];
        this.seq = 0;
        this.epoch = newEpoch();
        this.coveredUntil = 0;
      }
      // a journal found over the limit (an upgrade that lowered it) shrinks now, not at the first append: old cursors then get a reset
      await this.trim();
      await this.writeMeta(false); // (the clean mark is cleared while this process writes)
    } catch (e) {
      this.failed = true;
      this.segs = [];
      this.seq = 0;
      this.epoch = newEpoch();
      this.o.log?.(`event journal: ${dir} cannot be used (${(e as Error).message}); events are kept in memory only`);
    }
  }

  private async writeMeta(clean: boolean): Promise<void> {
    const dir = this.o.dir!;
    // (two containers of one volume may both be process 1: the name holds random bytes, not only the process number)
    const tmp = path.join(dir, `meta.json.${process.pid}.${randomBytes(6).toString("hex")}`);
    try {
      const hasZstd = clean && this.segs.some(s => s.packed?.codec === "zstd");
      const hasPacked = clean && this.segs.some(s => s.packed);
      const id = hasPacked
        ? {
            ...(hasZstd ? { zstdEpoch: this.epoch } : { gzipEpoch: this.epoch }),
            head: this.seq,
            packed: Object.fromEntries(this.segs.filter(s => s.packed).map(s =>
              [path.basename(s.file), { ...s.packed, bytes: s.bytes, firstTime: s.firstTime }])),
          }
        : { epoch: this.epoch };
      await fsp.writeFile(tmp, JSON.stringify({ ...id, node: this.o.node, clean, covered: this.o.now() }), { mode: 0o600 });
      // (a release that started while the file was written: the lease is gone, so `meta.json` is not replaced, it belongs to the next writer)
      if (this.dropping) {
        await fsp.rm(tmp, { force: true });
        return;
      }
      await fsp.rename(tmp, path.join(dir, "meta.json"));
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** The writer is watching now: noted in `meta.json` (at most every 5 s), so the process after this one can tell whether anything went unseen between the two. */
  cover(): void {
    if (!this.persistent || this.closed || this.dropping || this.o.now() - this.lastCover < 5000) return;
    this.lastCover = this.o.now();
    this.chain = this.chain.then(() => (this.dropping ? undefined : this.writeMeta(false))).catch((e) => this.fail(e));
  }

  /** Last complete line of a segment: sets its `last` and `lastTime`, cuts a partial line. False when the segment holds nothing readable. */
  private async scanTail(s: Segment): Promise<boolean> {
    const fh = await fsp.open(s.file, "r+");
    try {
      const size = (await fh.stat()).size;
      if (size === 0) return false;
      const len = s.packed ? size - s.packed.tail : Math.min(size, 128 * 1024);
      let buf: Buffer = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      if (s.packed) {
        try { buf = await decompressFrame(s.packed.codec, buf, s.bytes); }
        catch { return false; }
        if (buf.at(-1) !== 0x0a) return false;
      }
      const nl = buf.lastIndexOf(0x0a);
      if (nl < 0) return false;
      if (nl !== buf.length - 1) {
        await fh.truncate(size - len + nl + 1);
        s.bytes = size - len + nl + 1;
      }
      const start = buf.lastIndexOf(0x0a, nl - 1) + 1;
      const last = buf.subarray(start, nl);
      const seq = lineSeq(last);
      if (seq < s.first) return false;
      s.last = seq;
      try {
        s.lastTime = (JSON.parse(last.toString("utf8")) as { time?: number }).time ?? s.lastTime;
      } catch {
        return false;
      }
      return true;
    } finally {
      await fh.close();
    }
  }

  private async firstTimeOf(s: Segment): Promise<number> {
    try {
      const fh = await fsp.open(s.file, "r");
      try {
        const buf = Buffer.alloc(8192);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
        return nl > 0 ? ((JSON.parse(buf.subarray(0, nl).toString("utf8")) as { time?: number }).time ?? 0) : 0;
      } finally {
        await fh.close();
      }
    } catch {
      return 0;
    }
  }

  /** The next sequence number without allocating a wrapper object. */
  nextSeq(): number {
    return this.seq + 1;
  }

  /** The cursor and sequence the next event gets. */
  next(): { seq: number; cursor: string } {
    const seq = this.seq + 1;
    return { seq, cursor: `${this._cursorPrefix}${seq}` };
  }

  /** Ensure `stageBuffer` has at least `maxLen` bytes available and return the write offset, or -1 if `maxLen` exceeds slab capacity. */
  prepareStage(maxLen: number): number {
    const wantDisk = this.persistent && !this.closed && !this.dropping;
    const cap = wantDisk ? STAGE_SIZE : MEM_STAGE_SIZE;
    if (maxLen > cap) return -1;
    if (!this.stageBuf || this.stageOff + maxLen > this.stageBuf.length) {
      if (wantDisk && this.stageBuf && this.stageOff > this.stageStart) {
        this.pendingChunks.push(this.stageBuf.subarray(this.stageStart, this.stageOff));
      }
      this.stageBuf = Buffer.allocUnsafe(cap);
      this.stageStart = 0;
      this.stageOff = 0;
    }
    return this.stageOff;
  }

  /** Commit `len` bytes just written into `stageBuffer` at the offset returned by `prepareStage`. */
  commitStage(seq: number, time: number, len: number): void {
    if (seq !== this.seq + 1) throw new Error("journal: events must be written in order");
    const buf = this.stageBuf!;
    const start = this.stageOff;
    this.stageOff = start + len;
    this.seq = seq;
    this.appended++;
    this.recordRing(seq, time, buf, start, len);
    if (!this.persistent || this.closed || this.dropping) {
      this.stageStart = this.stageOff;
      return;
    }
    if (!this.pendingCount) this.pendingFirst = seq;
    this.pendingCount++;
    this.pendingBytes += len;
    this.pendingLastTime = time;
    if (this.pendingBytes >= FLUSH_BYTES) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.o.flushMs);
      this.timer.unref();
    }
  }

  private recordRing(seq: number, time: number, buf: Buffer, off: number, len: number): void {
    const capacity = this.o.ringEvents;
    if (capacity <= 0) return;
    if (!this.ringSeq) {
      this.ringSeq = new Float64Array(capacity);
      this.ringTime = new Float64Array(capacity);
      this.ringBuf = new Array<Buffer | undefined>(capacity);
      this.ringOff = new Int32Array(capacity);
      this.ringLen = new Int32Array(capacity);
    }
    while (this.ringCount && (this.ringCount >= capacity || this.ringBytes + len > this.o.ringBytes)) {
      const i = (seq - this.ringCount--) % capacity;
      const evicted = this.ringBuf[i];
      if (evicted) {
        this.ringBytes -= this.ringLen![i]!;
        this.ringBuf[i] = undefined;
        this.ringLen![i] = 0;
      }
    }
    if (len <= this.o.ringBytes) {
      const slot = seq % capacity;
      this.ringSeq[slot] = seq;
      this.ringTime![slot] = time;
      this.ringBuf[slot] = buf;
      this.ringOff![slot] = off;
      this.ringLen![slot] = len;
      this.ringCount++;
      this.ringBytes += len;
    }
  }

  /** Keep an event (the line the bus encoded with `next()`'s cursor). */
  write(seq: number, time: number, line: Buffer): void {
    if (seq !== this.seq + 1) throw new Error("journal: events must be written in order");
    this.seq = seq;
    this.appended++;
    this.recordRing(seq, time, line, 0, line.length);
    if (!this.persistent || this.closed || this.dropping) return;
    if (this.stageBuf && this.stageOff > this.stageStart) {
      this.pendingChunks.push(this.stageBuf.subarray(this.stageStart, this.stageOff));
      this.stageStart = this.stageOff;
    }
    if (!this.pendingCount) this.pendingFirst = seq;
    this.pendingChunks.push(line);
    this.pendingCount++;
    this.pendingBytes += line.length;
    this.pendingLastTime = time;
    if (this.pendingBytes >= FLUSH_BYTES) void this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => void this.flush(), this.o.flushMs);
      this.timer.unref();
    }
  }

  /** Write the pending lines; resolves when they are on disk (and older segments are trimmed). Never rejects. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    // (a flush that waits behind a slow disk takes all the lines that are pending when it starts, so a call now joins it: a chain link per event held 30 MiB in the CI test)
    if (this.queuedFlush) return this.queuedFlush;
    const queued: Promise<void> = (this.chain = this.chain
      .then(() => {
        if (this.queuedFlush === queued) this.queuedFlush = null;
        return this.dropping ? undefined : this.doFlush();
      })
      .catch((e) => this.fail(e)));
    this.queuedFlush = queued;
    return queued;
  }

  private fail(e: unknown) {
    if (this.failed) return;
    this.failed = true;
    this.o.log?.(`event journal: writing failed (${(e as Error).message}); events are kept in memory only from now on`);
  }

  private async doFlush(): Promise<void> {
    if (!this.pendingCount || !this.o.dir || this.dropping) return;
    const count = this.pendingCount;
    const first = this.pendingFirst;
    const bytes = this.pendingBytes;
    const lastTime = this.pendingLastTime;
    let data: Buffer;
    if (this.pendingChunks.length === 0) {
      data = this.stageBuf!.subarray(this.stageStart, this.stageOff);
      this.stageStart = this.stageOff;
    } else {
      const chunks = this.pendingChunks;
      this.pendingChunks = [];
      if (this.stageBuf && this.stageOff > this.stageStart) {
        chunks.push(this.stageBuf.subarray(this.stageStart, this.stageOff));
        this.stageStart = this.stageOff;
      }
      data = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bytes);
    }
    // Release nearly-spent slabs so subsequent flushes stay on the single-slice zero-copy path.
    if (this.stageBuf && this.stageBuf.length - this.stageOff < FLUSH_BYTES / 2) {
      this.stageBuf = null;
      this.stageStart = 0;
      this.stageOff = 0;
    }
    this.pendingCount = 0;
    this.pendingBytes = 0;
    let cur = this.segs.at(-1);
    // A small ready line must not keep the entire first busy segment plain.
    // Compress batches large enough to fill a zlib chunk. Continue each
    // compressed segment with complete members until rotation.
    const pack = bytes >= constants.Z_DEFAULT_CHUNK;
    // Each step below checks `dropping` again: a `release()` can start while an earlier step waits on the disk, and after it started nothing may be
    // written (the lease is gone, the next writer owns the folder). A file handle that was opened meanwhile is closed again.
    if (!this.fh && cur && cur.bytes < this.o.segmentBytes && (!pack || cur.packed)) {
      const fh = await fsp.open(cur.file, "a"); // (the first flush after open continues the last segment)
      if (this.dropping) return void (await fh.close().catch(() => {}));
      this.fh = fh;
    }
    if (!cur || cur.bytes >= this.o.segmentBytes || (pack && !cur.packed)) {
      await this.fh?.close();
      this.fh = null;
      if (this.dropping) return;
      const codec: Codec | null = pack ? (HAS_ZSTD ? "zstd" : "gzip") : null;
      const file = path.join(this.o.dir, segName(first) + (codec === "zstd" ? ".zst" : codec === "gzip" ? ".gz" : ""));
      const fh = await fsp.open(file, "a", 0o600);
      if (this.dropping) return void (await fh.close().catch(() => {}));
      this.fh = fh;
      cur = { first, last: first - 1, bytes: 0, lastTime, firstTime: 0, file };
      if (codec) cur.packed = { codec, stored: 0, tail: 0 };
      this.segs.push(cur);
    }
    cur = this.segs.at(-1)!;
    if (this.dropping) return;
    const out = cur.packed ? await compressFrame(cur.packed.codec, data) : data;
    if (this.dropping) return;
    const { bytesWritten } = await this.fh!.write(out);
    if (bytesWritten !== out.length) throw new Error("short journal write");
    if (cur.packed) {
      // Reconnecting readers need only the suffix, not a full segment
      // decompress. Bound the index by logical bytes even on tiny flushes.
      if (cur.bytes - (cur.seeks?.at(-1)?.logical ?? 0) >= READ_CHUNK) {
        (cur.seeks ??= []).push({ first, offset: cur.packed.stored, logical: cur.bytes });
      }
      cur.packed.tail = cur.packed.stored;
      cur.packed.stored += bytesWritten;
    }
    cur.bytes += bytes;
    cur.last = first + count - 1;
    cur.lastTime = lastTime;
    if (!cur.firstTime) {
      const fslot = this.ringSlot(first);
      cur.firstTime = (fslot >= 0 && this.ringTime ? this.ringTime[fslot]! : 0) || lastTime;
    }
    await this.trim();
  }

  private async trim() {
    const now = this.o.now();
    while (this.segs.length > 1) {
      const s = this.segs[0]!;
      const total = this.segs.reduce((n, x) => n + x.bytes, 0);
      if (total <= this.o.maxBytes && s.lastTime >= now - this.o.maxAgeMs) break;
      if (this.dropping) return;
      this.segs.shift();
      await fsp.rm(s.file, { force: true });
    }
  }

  /** Start over: a new epoch, nothing kept. Subscribers with an old cursor get a reset. */
  async reset(): Promise<void> {
    await this.flush();
    await this.fh?.close();
    this.fh = null;
    for (const s of this.segs) await fsp.rm(s.file, { force: true });
    this.segs = [];
    this.ringSeq = null;
    this.ringTime = null;
    this.ringBuf = [];
    this.ringOff = null;
    this.ringLen = null;
    this.ringCount = 0;
    this.ringBytes = 0;
    this.stageBuf = null;
    this.stageStart = 0;
    this.stageOff = 0;
    this.pendingChunks = [];
    this.pendingCount = 0;
    this.pendingBytes = 0;
    this.seq = 0;
    this.epoch = newEpoch();
    if (this.persistent) await this.writeMeta(false).catch((e) => this.fail(e));
  }

  /** Can a reader holding `since` (a parsed cursor's epoch and sequence) continue from here? Else why not. */
  check(epoch: string, seq: number): JournalGap | null {
    if (epoch !== this.epoch) return new JournalGap("epoch");
    if (seq > this.seq) return new JournalGap("future");
    if (seq + 1 < this.oldest) return new JournalGap("old");
    return null;
  }

  /**
   * The lines with a sequence above `after` and up to `upTo`, as chunks that hold whole lines. Starts from the ring when it reaches back far enough,
   * else from the files (after the pending lines were written). Throws JournalGap when the start is no longer held (a segment was trimmed meanwhile).
   */
  async *read(after: number, upTo: number): AsyncGenerator<Buffer> {
    if (after >= upTo) return;
    const firstSlot = this.ringSlot(this.seq - this.ringCount + 1);
    if (firstSlot >= 0 && this.ringSeq && after + 1 >= this.ringSeq[firstSlot]!) {
      // Snapshot before yielding. Later writes may overwrite any live slot.
      // Coalesce adjacent entries sharing the same staging slab into one slice.
      const cap = this.o.ringEvents;
      const endSeq = Math.min(upTo, this.seq);
      const chunks: Buffer[] = [];
      let expect = after + 1;
      let curBuf: Buffer | undefined;
      let curStart = 0;
      let curEnd = 0;
      for (let seq = expect; seq <= endSeq; seq++) {
        const slot = seq % cap;
        const buf = this.ringBuf[slot];
        const len = this.ringLen![slot]!;
        if (this.ringSeq[slot] !== expect || !buf || !len) throw new JournalGap("lost"); // (the ring is in order: a hole is never passed on silently)
        const off = this.ringOff![slot]!;
        if (buf === curBuf && off === curEnd) {
          curEnd += len;
        } else {
          if (curBuf) chunks.push(curBuf.subarray(curStart, curEnd));
          curBuf = buf;
          curStart = off;
          curEnd = off + len;
        }
        expect++;
      }
      if (curBuf) chunks.push(curBuf.subarray(curStart, curEnd));
      let batch: Buffer[] = [];
      let n = 0;
      for (const c of chunks) {
        if (!batch.length && c.length >= READ_CHUNK) {
          yield c;
          continue;
        }
        batch.push(c);
        n += c.length;
        if (n >= READ_CHUNK) {
          yield batch.length === 1 ? batch[0]! : Buffer.concat(batch, n);
          batch = [];
          n = 0;
        }
      }
      if (batch.length) yield batch.length === 1 ? batch[0]! : Buffer.concat(batch, n);
      return;
    }
    if (!this.persistent) throw new JournalGap("old");
    await this.flush();
    if (!this.persistent) throw new JournalGap("lost");
    if (after + 1 < this.oldest) throw new JournalGap("old");
    let expect = after + 1;
    for (const s of [...this.segs]) {
      if (s.last < expect) continue;
      if (s.first > expect) throw new JournalGap("lost");
      let fh: fsp.FileHandle;
      try {
        fh = await fsp.open(s.file, "r");
      } catch {
        throw new JournalGap("lost"); // trimmed while this read waited
      }
      try {
        let carry: Buffer = Buffer.alloc(0);
        let lastRead = expect - 1;
        // Snapshot complete members only. Another append can be in flight.
        const offset = s.seeks?.findLast(point => point.first <= expect)?.offset ?? 0;
        const source = fh.createReadStream({ start: offset, autoClose: false, highWaterMark: READ_CHUNK, end: (s.packed?.stored ?? s.bytes) - 1 });
        const stream = s.packed ? pipeline(source, createDecompressor(s.packed.codec, READ_CHUNK), () => {}) : source;
        for await (const data of stream) {
          let chunk: Buffer = carry.length ? Buffer.concat([carry, data]) : data;
          const nl = chunk.lastIndexOf(0x0a);
          if (nl < 0) {
            carry = chunk;
            continue;
          }
          carry = Buffer.from(chunk.subarray(nl + 1));
          chunk = chunk.subarray(0, nl + 1);
          // cut the lines at or below `after` from the front, and the ones above `upTo` from the end
          let start = 0;
          while (start < chunk.length && lineSeq(chunk, start) <= after) {
            const e = chunk.indexOf(0x0a, start);
            start = e < 0 ? chunk.length : e + 1;
          }
          let end = start;
          let stop = false;
          while (end < chunk.length) {
            const seq = lineSeq(chunk, end);
            if (seq > upTo) {
              stop = true;
              break;
            }
            if (seq > lastRead) lastRead = seq;
            const e = chunk.indexOf(0x0a, end);
            end = e < 0 ? chunk.length : e + 1;
          }
          if (end > start) yield chunk.subarray(start, end);
          if (stop) return;
        }
        if (carry.length || lastRead < Math.min(upTo, s.last)) throw new JournalGap("lost");
      } catch {
        throw new JournalGap("lost");
      } finally {
        await fh.close();
      }
      expect = s.last + 1;
    }
    if (expect <= upTo) throw new JournalGap("lost");
  }

  /**
   * Write what is pending and close the file. A journal that wrote every event notes `clean` in `meta.json`, so the next process continues its epoch; one
   * that failed to write, or that gave up its place (`release`), does not. With `remove`, delete the journal's directory (a journal made in a temporary place).
   */
  close(remove = false): Promise<void> {
    // (once only: a second call, after the lease went to a new process, must not write `meta.json` again with this journal's old epoch)
    return (this.closing ??= this.doClose(remove));
  }

  private async doClose(remove: boolean): Promise<void> {
    await this.flush();
    if (this.opened && this.persistent && !remove) await this.writeMeta(true).catch(() => {});
    this.closed = true;
    await this.fh?.close().catch(() => {});
    this.fh = null;
    if (remove && this.o.dir) fs.rmSync(this.o.dir, { recursive: true, force: true });
  }

  /**
   * This process is no longer the writer: write what is pending, close the file, and forget everything held (sequence, segments, ring), so a later `open()`
   * reads the disk as the next writer left it. The `clean` mark is not set: the next opener, this process included, starts a new epoch.
   */
  async release(): Promise<void> {
    // the lease is gone: the lines that are pending and the meta writes that are queued are dropped, and nothing more is written (the new writer owns the folder)
    this.dropping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.stageBuf = null;
    this.stageStart = 0;
    this.stageOff = 0;
    this.pendingChunks = [];
    this.pendingCount = 0;
    this.pendingBytes = 0;
    // (a write that is already running is not stopped half way: it ends at its next check of `dropping`, and this waits for that, so nothing runs after this returns)
    await this.chain;
    await this.fh?.close().catch(() => {});
    this.fh = null;
    this.segs = [];
    this.ringSeq = null;
    this.ringTime = null;
    this.ringBuf = [];
    this.ringOff = null;
    this.ringLen = null;
    this.ringCount = 0;
    this.ringBytes = 0;
    this.stageBuf = null;
    this.stageStart = 0;
    this.stageOff = 0;
    this.pendingChunks = [];
    this.pendingCount = 0;
    this.pendingBytes = 0;
    this.seq = 0;
    this.epoch = newEpoch();
    this.coveredUntil = 0;
    this.lastCover = 0;
    this.failed = false;
    this.disk = true;
    this.opened = false;
    this.dropping = false;
  }
}

function newEpoch(): string {
  return Date.now().toString(36) + randomBytes(2).toString("hex");
}
