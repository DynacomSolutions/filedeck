import { FsError } from "../fsops.ts";
import { formatCursor, parseCursor } from "./cursor.ts";
import { ENTRY_KIND_BIT, Filter } from "./filter.ts";
import { Journal, JournalGap, lineSeq, type JournalOptions } from "./journal.ts";
import { LabelRules, type LabelEntry } from "./labels.ts";
import { CONTROL_KINDS, encodeEntryFast, encodeEvent, isPlainAscii, laggedLine, pingLine, encodeLine, writeUintAscii, type Encoded, type EventKind, type Matchable, type NewEvent } from "./types.ts";

const B_MID_TIME = Buffer.from('","time":', "latin1");
export const ENTRY_KINDS = ["close_write", "create", "delete", "modify", "attrib"] as const;
const ENTRY_KIND_BITS = [8, 1, 2, 4, 16] as const;

export type BusListener = ((e: Matchable) => void) & {
  /** Optional zero-allocation hook invoked for ordinary entry events from raw buffers. */
  onEntryBuf?: (buf: Buffer, start: number, end: number) => void;
};

/**
 * The agent's event bus: one in-process point where the watcher's events enter (`publish`), get a cursor, are encoded once, are kept in the
 * journal, and are handed to every subscriber whose filter accepts them. A subscriber is a bounded queue: one that does not read fast enough
 * is ended with a `lagged` line and reads the journal when it comes back, so a slow reader never holds the bus or the watcher.
 *
 * Only the process that holds the agent's writer lease writes the journal and serves subscribers (`writer`). Another process (a new one during a rolling
 * deploy) only stages what it sees, and when it becomes the writer it appends what the process before it did not see (see `adopt`).
 */

export type Transport = "socket" | "http" | "internal";

export interface BusOptions {
  node: string;
  journal: Omit<JournalOptions, "node" | "now" | "log">;
  labels?: LabelRules;
  /** may this process write the journal and serve readers? (the size store's lease). Default: always. Only asked when the journal is on disk. */
  writer?: () => boolean;
  /**
   * may this process use the journal's folder? Asked when the journal is opened. False (the size store is unusable, so there is no lease to say who writes):
   * the journal stays in memory, so two processes never write the same files. Default: yes.
   */
  disk?: () => boolean;
  now?: () => number;
  /** the most bytes one subscriber may have queued before it is ended as lagged (default 1 MiB) */
  maxQueueBytes?: number;
  /** a subscriber that has nothing to read for this long gets a `ping` line (default 15 s) */
  pingMs?: number;
  /** events a process that is not the writer keeps for the time it becomes one (default 100000) */
  stageMax?: number;
  /** how long a subscriber waits for this process to become the writer (default 15 s) */
  writerWaitMs?: number;
  /** how long a replay reader may leave queued output unread before it is ended as lagged (default 30 s) */
  replayStallMs?: number;
  log?: (s: string) => void;
}

/** An event as it was published, with its labels, waiting for the journal. */
type Staged = NewEvent & { time: number; labels?: Record<string, string>; fromLabels?: Record<string, string> };

/** Seen again after the previous writer's last event: the overlap that makes a hand-over lose nothing (a repeat is allowed, a gap is not). */
const ADOPT_SLACK_MS = 2000;
const SUB_PACK_CHUNK = 65536;

export class Subscriber {
  private qBuf: Buffer[] = [];
  private qOff: number[] = [];
  private qLen: number[] = [];
  private qSeq: number[] = [];
  private qBytes = 0;
  private qCount = 0;
  private packBuf: Buffer | null = null;
  private packOff = 0;
  private waiter: (() => void) | null = null;
  private room: (() => void) | null = null;
  private liveBufs: Buffer[] = [];
  private liveOffs: number[] = [];
  private liveLens: number[] = [];
  private liveSeqs: number[] = [];
  private liveBytes = 0;
  /** The journal holds the tail if it outgrows the in-memory hand-off. */
  private catchUp = false;
  state: "replay" | "live" | "closing" | "closed" = "live";
  /** the newest sequence number handed to the transport (or evaluated, for a ping): the point to resume from */
  delivered = 0;
  private pendingReset?: { line: Buffer; head: number; resume: string };

  get resumeCursor(): string | undefined {
    return this.pendingReset?.resume ?? (this.delivered ? this.bus.cursorOf(this.delivered) : undefined);
  }
  sent = 0;

  constructor(
    readonly bus: EventBus,
    readonly filter: Filter,
    readonly transport: Transport,
  ) {}

  /** The bus offers each new event. */
  offer(e: Encoded): void {
    this.offerFast(e.seq, e.time, e, e.line);
  }

  /** Hot-path offer: avoids allocating an Encoded wrapper when the subscriber is live. */
  offerFast(seq: number, _time: number, m: Matchable, line: Buffer): void {
    if (this.state === "closed" || this.state === "closing") return;
    if (this.catchUp) return;
    if (!this.filter.match(m)) {
      // nothing is queued for an event the filter refuses; the resume point still moves when nothing is waiting before it
      if (this.state === "live" && !this.qBuf.length) this.delivered = seq;
      return;
    }
    this.acceptSlice(seq, line, 0, line.length);
  }

  /** Zero-allocation hot-path offer for raw buffer entry events: packs oversized slabs into bounded per-subscriber chunks when unshared, or shares one detached slice across multiple subscribers. */
  offerEntryBuf(
    seq: number,
    kindBit: number,
    dir: boolean,
    vpBuf: Buffer,
    vpStart: number,
    vpEnd: number,
    labels: Record<string, string> | undefined,
    stageBuf: Buffer,
    lineStart: number,
    lineLen: number,
    share = false,
    sharedLine: Buffer | null = null,
  ): Buffer | null {
    if (this.state === "closed" || this.state === "closing") return sharedLine;
    if (this.catchUp) return sharedLine;
    if (!this.filter.matchEntryBuf(kindBit, dir, vpBuf, vpStart, vpEnd, labels)) {
      if (this.state === "live" && !this.qBuf.length) this.delivered = seq;
      return sharedLine;
    }
    if (!share) {
      this.acceptSlice(seq, stageBuf, lineStart, lineLen);
      return null;
    }
    if (sharedLine === null) {
      if (stageBuf.buffer.byteLength > 16384 && stageBuf.buffer.byteLength > lineLen) {
        const copy = Buffer.allocUnsafeSlow(lineLen);
        stageBuf.copy(copy, 0, lineStart, lineStart + lineLen);
        sharedLine = copy;
      } else {
        sharedLine = stageBuf.subarray(lineStart, lineStart + lineLen);
      }
    }
    this.acceptSlice(seq, sharedLine, 0, sharedLine.length);
    return sharedLine;
  }

  /** Zero-allocation hot-path offer when `Matchable` is already populated (string `commitEntry`). */
  offerStageMatch(
    seq: number,
    m: Matchable,
    stageBuf: Buffer,
    lineStart: number,
    lineLen: number,
    share = false,
    sharedLine: Buffer | null = null,
  ): Buffer | null {
    if (this.state === "closed" || this.state === "closing") return sharedLine;
    if (this.catchUp) return sharedLine;
    if (!this.filter.match(m)) {
      if (this.state === "live" && !this.qBuf.length) this.delivered = seq;
      return sharedLine;
    }
    if (!share) {
      this.acceptSlice(seq, stageBuf, lineStart, lineLen);
      return null;
    }
    if (sharedLine === null) {
      if (stageBuf.buffer.byteLength > 16384 && stageBuf.buffer.byteLength > lineLen) {
        const copy = Buffer.allocUnsafeSlow(lineLen);
        stageBuf.copy(copy, 0, lineStart, lineStart + lineLen);
        sharedLine = copy;
      } else {
        sharedLine = stageBuf.subarray(lineStart, lineStart + lineLen);
      }
    }
    this.acceptSlice(seq, sharedLine, 0, sharedLine.length);
    return sharedLine;
  }

  private acceptSlice(seq: number, buf: Buffer, off: number, len: number): void {
    // Always detach views into oversized staging slabs (e.g. 1 MiB journal buffers)
    // into a bounded 64 KiB tail chunk so a subscriber can never pin large slabs
    // AND every event in a live burst lands contiguously in packBuf (coalescing
    // into one queue entry for zero-copy nextChunk() instead of splitting Event 1
    // from Events 2..N and triggering a second full-burst copy).
    if (buf.buffer.byteLength > SUB_PACK_CHUNK && buf.buffer.byteLength > len) {
      if (len <= SUB_PACK_CHUNK) {
        if (!this.packBuf || this.packOff + len > this.packBuf.length) {
          this.packBuf = Buffer.allocUnsafeSlow(SUB_PACK_CHUNK);
          this.packOff = 0;
        }
        const dstOff = this.packOff;
        buf.copy(this.packBuf, dstOff, off, off + len);
        this.packOff = dstOff + len;
        buf = this.packBuf;
        off = dstOff;
      } else {
        const copy = Buffer.allocUnsafeSlow(len);
        buf.copy(copy, 0, off, off + len);
        buf = copy;
        off = 0;
      }
    }
    if (this.state === "replay") {
      this.liveBufs.push(buf);
      this.liveOffs.push(off);
      this.liveLens.push(len);
      this.liveSeqs.push(seq);
      this.liveBytes += len;
      if (this.liveBytes + this.qBytes > this.bus.maxQueueBytes) {
        // Resume from the end of the current snapshot instead of disconnecting
        // a reader that is draining it. Keep no second copy of that range.
        this.liveBufs = [];
        this.liveOffs = [];
        this.liveLens = [];
        this.liveSeqs = [];
        this.liveBytes = 0;
        this.catchUp = true;
      }
      return;
    }
    this.enqueueSlice(buf, off, len, seq);
    if (this.qBytes > this.bus.maxQueueBytes) this.lag();
  }

  private enqueue(line: Buffer, seq: number) {
    this.enqueueSlice(line, 0, line.length, seq);
  }

  private enqueueSlice(buf: Buffer, off: number, len: number, seq: number) {
    const last = this.qBuf.length - 1;
    if (seq > 0 && last >= 0 && this.qSeq[last]! > 0 && this.qBuf[last] === buf && this.qOff[last]! + this.qLen[last]! === off) {
      this.qLen[last]! += len;
      if (seq > this.qSeq[last]!) this.qSeq[last] = seq;
      this.qBytes += len;
      this.qCount++;
      if (this.waiter) this.wake();
      return;
    }
    this.qBuf.push(buf);
    this.qOff.push(off);
    this.qLen.push(len);
    this.qSeq.push(seq);
    this.qBytes += len;
    this.qCount++;
    if (this.waiter) this.wake();
  }

  private wake() {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  /** The queue filled: drop it, say so, end the stream once that line is read. */
  private lag() {
    this.bus.droppedLagged++;
    const line = laggedLine(this.bus.node, this.resumeCursor);
    this.qBuf = [line];
    this.qOff = [0];
    this.qLen = [line.length];
    this.qSeq = [0];
    this.qBytes = line.length;
    this.qCount = 1;
    this.liveBufs = [];
    this.liveOffs = [];
    this.liveLens = [];
    this.liveSeqs = [];
    this.liveBytes = 0;
    this.packBuf = null;
    this.packOff = 0;
    this.state = "closing";
    this.room?.();
    this.wake();
  }

  /** Wait for the reader to drain queued output, or end it as lagged if it stalls too long. */
  private waitRoom(): Promise<void> {
    return new Promise<void>((res) => {
      const done = () => {
        clearTimeout(t);
        if (this.room === done) this.room = null;
        res();
      };
      const t = setTimeout(() => {
        if (this.room === done) this.room = null;
        if (this.state === "replay") this.lag();
        res();
      }, this.bus.replayStallMs);
      t.unref();
      this.room = done;
    });
  }

  /** Called by the bus: this subscriber starts at the journal position `since` (or live when none). */
  async start(since: { epoch: string; seq: number } | null, head: number): Promise<void> {
    if (!since) {
      this.state = "live";
      this.queueReady(head);
      return;
    }
    this.state = "replay";
    this.delivered = since.seq;
    let ready: Buffer | null = null;
    try {
      const gap = this.bus.journal.check(since.epoch, since.seq);
      if (gap) {
        this.queueReset(gap.why, formatCursor(this.bus.node, since.epoch, since.seq));
        this.queueReady(head);
      } else {
        // the current state comes before the journal lines; its cursor is the point this subscriber starts from, so a client that stops after it loses nothing
        ready = this.queueReady(since.seq);
        let after = since.seq;
        do {
          this.catchUp = false;
          for await (const chunk of this.bus.journal.read(after, head)) {
            if (this.state !== "replay") return;
            for (let start = 0; start < chunk.length;) {
              const nl = chunk.indexOf(0x0a, start);
              const line = chunk.subarray(start, nl < 0 ? chunk.length : nl + 1);
              start += line.length;
              if (!this.accepts(line)) continue;
              if (this.qBytes && this.qBytes + line.length > this.bus.maxQueueBytes) {
                await this.waitRoom();
                if (this.state !== "replay") return;
              }
              this.enqueue(line, lineSeq(line));
              this.bus.replayed++;
            }
            if (this.qBytes && (this.qBytes > this.bus.maxQueueBytes / 2 || this.qBytes + this.liveBytes > this.bus.maxQueueBytes)) {
              await this.waitRoom();
              if (this.state !== "replay") return;
            }
          }
          if (this.state !== "replay") return;
          // Ensure the queue has room for `this.live` before transitioning to
          // `live` so the handoff cannot immediately trip `lag()` on the next event.
          if (!this.catchUp && this.qBytes > 0 && this.qBytes + this.liveBytes > this.bus.maxQueueBytes / 2) {
            await this.waitRoom();
            if (this.state !== "replay") return;
          }
          after = head;
          head = this.bus.journal.head;
        } while (this.catchUp);
      }
    } catch (e) {
      if (this.state !== "replay") return;
      if (!(e instanceof JournalGap)) throw e;
      this.catchUp = false;
      this.liveBufs = [];
      this.liveOffs = [];
      this.liveLens = [];
      this.liveSeqs = [];
      this.liveBytes = 0;
      head = this.bus.journal.head;
      // the journal was lost while it was read: the `reset` comes before the `ready` line, so the `ready` that is still waiting in the queue is put after it
      // (one that the reader took already stays where it was, and `ready` follows the reset again)
      const at = ready ? this.qBuf.indexOf(ready) : -1;
      if (at >= 0) {
        this.qBuf.splice(at, 1);
        this.qOff.splice(at, 1);
        this.qLen.splice(at, 1);
        this.qSeq.splice(at, 1);
        this.qBytes -= ready!.length;
        this.qCount--;
      }
      this.queueReset(e.why, this.bus.cursorOf(this.delivered));
      if (ready) this.queueReady(head);
    }
    if (this.state !== "replay") return;
    // events that came while the journal was read follow, in order, with nothing between
    this.state = "live";
    const bufs = this.liveBufs;
    const offs = this.liveOffs;
    const lens = this.liveLens;
    const seqs = this.liveSeqs;
    this.liveBufs = [];
    this.liveOffs = [];
    this.liveLens = [];
    this.liveSeqs = [];
    this.liveBytes = 0;
    for (let i = 0; i < bufs.length; i++) this.enqueueSlice(bufs[i]!, offs[i]!, lens[i]!, seqs[i]!);
  }

  private accepts(line: Buffer): boolean {
    if (this.filter.empty) return true;
    try {
      return this.filter.matchLineBuffer(line);
    } catch {
      return false;
    }
  }

  /** The watcher state now, as one `ready` line (when the watcher is ready): a new subscriber learns it without waiting for the next change of it. Not in the journal. */
  private queueReady(seq: number): Buffer | null {
    const line = this.bus.readyLine(seq);
    if (line) this.enqueue(line, 0);
    return line;
  }

  /** The cursor asked for cannot be continued from: one `reset` line (its cursor is the journal's head), then live events. */
  private queueReset(why: string, resume: string) {
    const head = this.bus.journal.head;
    const line = Buffer.from(
      JSON.stringify({ cursor: this.bus.cursorOf(head), time: this.bus.now(), node: this.bus.node, kind: "reset", dir: false, scope: "node", reason: `cursor not usable (${why}): look at everything again` }) + "\n",
    );
    this.bus.resets++;
    // Until next() hands this line to the reader, a disconnect must repeat
    // the reset, even when the request named an older epoch or a future seq.
    this.pendingReset = { line, head, resume };
    this.enqueue(line, 0);
  }

  /** The next lines to send, or null once the stream is over. A `ping` comes when nothing happened for the ping time. */
  async next(): Promise<Buffer[] | null> {
    for (;;) {
      if (this.qBuf.length) {
        const bufs = this.qBuf;
        const offs = this.qOff;
        const lens = this.qLen;
        const seqs = this.qSeq;
        const count = this.qCount;
        this.qBuf = [];
        this.qOff = [];
        this.qLen = [];
        this.qSeq = [];
        this.qBytes = 0;
        this.qCount = 0;
        if (this.pendingReset && bufs.includes(this.pendingReset.line)) {
          this.delivered = this.pendingReset.head;
          this.pendingReset = undefined;
        }
        const n = bufs.length;
        let out: Buffer[];
        if (count === n) {
          out = new Array<Buffer>(n);
          for (let i = 0; i < n; i++) {
            const s = seqs[i]!;
            if (s > this.delivered) this.delivered = s;
            const b = bufs[i]!;
            const o = offs[i]!;
            const l = lens[i]!;
            out[i] = o === 0 && l === b.length ? b : b.subarray(o, o + l);
          }
        } else {
          out = [];
          for (let i = 0; i < n; i++) {
            const s = seqs[i]!;
            if (s > this.delivered) this.delivered = s;
            const b = bufs[i]!;
            const o = offs[i]!;
            const end = o + lens[i]!;
            if (s === 0) {
              out.push(o === 0 && end === b.length ? b : b.subarray(o, end));
            } else {
              for (let p = o; p < end; ) {
                const nl = b.indexOf(0x0a, p);
                const lineEnd = nl < 0 || nl >= end ? end : nl + 1;
                out.push(b.subarray(p, lineEnd));
                p = lineEnd;
              }
            }
          }
        }
        this.sent += count;
        this.room?.();
        return out;
      }
      if (this.state === "closing" || this.state === "closed") return null;
      await this.waitEvent();
    }
  }

  /** Coalesced single-Buffer variant of `next()` for socket and HTTP transports: avoids per-line FastBuffer slices and Buffer.concat overhead. */
  async nextChunk(): Promise<Buffer | null> {
    for (;;) {
      if (this.qBuf.length) {
        const bufs = this.qBuf;
        const offs = this.qOff;
        const lens = this.qLen;
        const seqs = this.qSeq;
        const total = this.qBytes;
        const count = this.qCount;
        this.qBuf = [];
        this.qOff = [];
        this.qLen = [];
        this.qSeq = [];
        this.qBytes = 0;
        this.qCount = 0;
        if (this.pendingReset && bufs.includes(this.pendingReset.line)) {
          this.delivered = this.pendingReset.head;
          this.pendingReset = undefined;
        }
        const n = bufs.length;
        for (let i = 0; i < n; i++) {
          const s = seqs[i]!;
          if (s > this.delivered) this.delivered = s;
        }
        this.sent += count;
        this.room?.();
        if (n === 1) {
          const b = bufs[0]!;
          const o = offs[0]!;
          const l = lens[0]!;
          return o === 0 && l === b.length ? b : b.subarray(o, o + l);
        }
        // Zero-copy fast path when every queued slice is contiguous in the same staging buffer.
        const b0 = bufs[0]!;
        const start0 = offs[0]!;
        let cur = start0 + lens[0]!;
        let contiguous = true;
        for (let i = 1; i < n; i++) {
          if (bufs[i] !== b0 || offs[i] !== cur) {
            contiguous = false;
            break;
          }
          cur += lens[i]!;
        }
        if (contiguous) return b0.subarray(start0, cur);
        const out = Buffer.allocUnsafe(total);
        let p = 0;
        for (let i = 0; i < n; i++) {
          const o = offs[i]!;
          const l = lens[i]!;
          bufs[i]!.copy(out, p, o, o + l);
          p += l;
        }
        return out;
      }
      if (this.state === "closing" || this.state === "closed") return null;
      await this.waitEvent();
    }
  }

  private waitEvent(): Promise<void> {
    return new Promise<void>((res) => {
      const t = setTimeout(() => {
        this.waiter = null;
        // all that came so far was looked at: the ping's cursor lets a client with a narrow filter resume from here
        if (this.state === "live") this.enqueue(this.bus.pingLine(), this.bus.journal.head);
        res();
      }, this.bus.pingMs);
      t.unref();
      this.waiter = () => {
        clearTimeout(t);
        res();
      };
    });
  }

  /** End the stream after `line`: what is queued is dropped. */
  endWith(line: Buffer): void {
    if (this.state === "closed") return;
    this.qBuf = [line];
    this.qOff = [0];
    this.qLen = [line.length];
    this.qSeq = [0];
    this.qBytes = line.length;
    this.qCount = 1;
    this.liveBufs = [];
    this.liveOffs = [];
    this.liveLens = [];
    this.liveSeqs = [];
    this.liveBytes = 0;
    this.packBuf = null;
    this.packOff = 0;
    this.state = "closing";
    this.room?.();
    this.wake();
  }

  /** The client is gone (or the stream is over): nothing more is queued. */
  close(): void {
    if (this.state === "closed") return;
    this.state = "closed";
    this.qBuf = [];
    this.qOff = [];
    this.qLen = [];
    this.qSeq = [];
    this.qBytes = 0;
    this.qCount = 0;
    this.liveBufs = [];
    this.liveOffs = [];
    this.liveLens = [];
    this.liveSeqs = [];
    this.packBuf = null;
    this.packOff = 0;
    this.bus.remove(this);
    this.room?.();
    this.wake();
  }
}

export class EventBus {
  readonly node: string;
  readonly journal: Journal;
  readonly labels: LabelRules;
  readonly maxQueueBytes: number;
  readonly pingMs: number;
  readonly replayStallMs: number;
  now: () => number;
  private subs = new Set<Subscriber>();
  private soleSub: Subscriber | null = null;
  private listeners = new Set<BusListener>();
  private rawListeners = 0;
  private stopListeners = new Set<() => void>();
  private releasing: Promise<void> | undefined;
  private stage: Staged[] = [];
  private stageLost = false;
  private state: "staging" | "opening" | "serving" | "demoting" | "closed" = "staging";
  private timer: NodeJS.Timeout | undefined;
  private waiters: ((ok: boolean) => void)[] = [];
  private readonly o: BusOptions;
  private readonly nodePlain: boolean;
  private readonly nodePart: string;
  private readonly kindDirBufs: Buffer[];
  private prefixSeqRaw = Buffer.allocUnsafe(128);
  private prefixSeqPrefix: Buffer | null = null;
  private prefixSeqBaseLen = 0;
  private prefixSeqSlice: Buffer = Buffer.alloc(0);
  private lastSeqVal = -1;
  private seqLen = 0;
  private lastTimeVal = -1;
  private timeGen = 0;
  private readonly midTimeRaw = Buffer.allocUnsafe(36);
  private midTimeSlice: Buffer = B_MID_TIME;
  private readonly midTimeKindDirRaw: Buffer[];
  private readonly midTimeKindDirSlice: (Buffer | undefined)[];
  private readonly midTimeKindDirGen = new Int32Array(10);
  private readonly scratch: Matchable = { kind: "create", dir: false, path: undefined, from: undefined, labels: undefined, fromLabels: undefined };
  private inScratch = false;
  private lagSample = 0;
  private _ready = false;
  private _unwatched: string[] | undefined;
  // counters for /metrics (counts only)
  events: Record<string, number> = {};
  overflows = 0;
  resets = 0;
  droppedLagged = 0;
  replayed = 0;
  lastEventAt = 0;
  /** ms between an event's arrival from the helper and its hand-over to the subscribers (the larger of the last few) */
  lagMs = 0;

  constructor(o: BusOptions) {
    this.o = o;
    this.node = o.node;
    this.nodePlain = isPlainAscii(o.node);
    this.nodePart = `,"node":"${o.node}","kind":"`;
    this.kindDirBufs = [];
    this.midTimeKindDirRaw = [];
    this.midTimeKindDirSlice = new Array(10);
    for (let i = 0; i < ENTRY_KINDS.length; i++) {
      const k = ENTRY_KINDS[i]!;
      const bFalse = Buffer.from(`,"node":"${o.node}","kind":"${k}","dir":false,"path":"`, "latin1");
      const bTrue = Buffer.from(`,"node":"${o.node}","kind":"${k}","dir":true,"path":"`, "latin1");
      this.kindDirBufs.push(bFalse, bTrue);
      this.midTimeKindDirRaw.push(
        Buffer.allocUnsafe(B_MID_TIME.length + 24 + bFalse.length),
        Buffer.allocUnsafe(B_MID_TIME.length + 24 + bTrue.length),
      );
    }
    this.now = o.now ?? Date.now;
    this.labels = o.labels ?? new LabelRules();
    this.maxQueueBytes = o.maxQueueBytes ?? 4 * 1024 * 1024;
    this.pingMs = o.pingMs ?? 15_000;
    this.replayStallMs = o.replayStallMs ?? 30_000;
    this.journal = new Journal({ ...o.journal, node: o.node, now: this.now, log: o.log });
  }

  /**
   * The 200 ms tick (writer lease: promotion, loss) runs only while something needs it: a subscriber, a waiter, staged events, or a journal that is
   * opening or giving up the lease. It stops itself when none is left. A writer with no subscriber checks the lease at each event, so an idle bus has no timer.
   */
  private arm() {
    if (this.timer || this.state === "closed") return;
    this.timer = setInterval(() => {
      void this.advance();
      if (this.needsTick()) return;
      clearInterval(this.timer);
      this.timer = undefined;
    }, 200);
    this.timer.unref();
  }

  private needsTick(): boolean {
    return this.state !== "closed" && (this.subs.size > 0 || this.waiters.length > 0 || this.stage.length > 0 || this.state === "opening" || this.state === "demoting");
  }

  /** `<node>:<epoch>:<seq>` of the journal as it is now */
  cursorOf(seq: number): string {
    return formatCursor(this.node, this.journal.epoch, seq);
  }

  /** true while the kernel watcher runs and has every mark in place (set by the watcher). When it turns false, `onStopped` listeners are told at once. */
  get ready(): boolean {
    return this._ready;
  }

  set ready(v: boolean) {
    const was = this._ready;
    this._ready = v;
    if (!v) this._unwatched = undefined;
    if (was && !v) for (const f of [...this.stopListeners]) this.safely(f);
  }

  /** The mounts that no event covers, as the watcher reported them with its `ready` (kept while it is ready, for each new subscriber's `ready` line). */
  setUnwatched(paths: string[] | undefined) {
    this._unwatched = paths?.length ? [...paths] : undefined;
  }

  /** The `ready` line of the watcher's state now, with the cursor `seq`, or null while the watcher is not ready (nothing is sent then, and `ready` follows when it starts). */
  readyLine(seq: number): Buffer | null {
    if (!this._ready) return null;
    return encodeEvent({ cursor: this.cursorOf(seq), time: this.now(), node: this.node, kind: "ready", dir: false, scope: "node", ...(this._unwatched ? { unwatched: [...this._unwatched] } : {}) });
  }

  /** Told when the watcher stops: what is held in memory about folders (the folder feed) is no longer kept current. */
  onStopped(fn: () => void): () => void {
    this.stopListeners.add(fn);
    return () => void this.stopListeners.delete(fn);
  }

  private safely(f: () => void) {
    try {
      f();
    } catch {
      /* a listener's fault is its own */
    }
  }

  get serving(): boolean {
    return this.state === "serving";
  }

  pingLine(): Buffer {
    const seq = this.journal.head;
    const b = pingLine(this.node);
    const o = JSON.parse(b.toString("utf8")) as Record<string, unknown>;
    return Buffer.from(JSON.stringify({ ...o, cursor: this.cursorOf(seq) }) + "\n");
  }

  /** Does this process write the journal? Always when the journal is in memory only. */
  private mayWrite(): boolean {
    return !this.journal.dir || !this.o.writer || this.o.writer();
  }

  /**
   * A listener sees every event the watcher publishes, at once and whether or not this process writes the journal (the folder feed of the compare index and
   * the live feed need the events of the kernel watcher also while another process is the writer). It runs before the filters of the subscribers.
   */
  listen(fn: BusListener): () => void {
    if (!this.listeners.has(fn)) {
      this.listeners.add(fn);
      if (!fn.onEntryBuf) this.rawListeners++;
    }
    return () => {
      if (this.listeners.delete(fn) && !fn.onEntryBuf) this.rawListeners--;
    };
  }

  /**
   * Zero-allocation hot path for clean ASCII native entry events (C/D/M/W/A) read
   * directly from the helper pipe buffer. Writes JSON directly into the journal's
   * staging slab and slices a `Buffer` only if a subscriber accepts the event.
   */
  publishEntryBuf(kindIdx: number, dir: boolean, vpBuf: Buffer, vpStart: number, vpEnd: number, time = this.now()): void {
    if (this.state === "closed") return;
    const kind = ENTRY_KINDS[kindIdx]!;
    const le = this.labels.empty ? undefined : this.labels.entryBuf(vpBuf, vpStart, vpEnd);
    const labels = le?.labels;
    let pathStr: string | undefined;
    if (this.listeners.size) {
      if (this.rawListeners === 0) {
        for (const l of this.listeners) {
          try { l.onEntryBuf!(vpBuf, vpStart, vpEnd); } catch { /* isolate listener failures */ }
        }
      } else {
        pathStr = vpBuf.toString("latin1", vpStart, vpEnd);
        if (this.inScratch) {
          const m: Matchable = { kind, dir, path: pathStr, labels };
          for (const l of this.listeners) {
            try {
              if (l.onEntryBuf) l.onEntryBuf(vpBuf, vpStart, vpEnd);
              else l(m);
            } catch { /* isolate listener failures */ }
          }
        } else {
          const m = this.scratch;
          m.kind = kind;
          m.dir = dir;
          m.path = pathStr;
          m.from = undefined;
          m.labels = labels;
          m.fromLabels = undefined;
          this.inScratch = true;
          try {
            for (const l of this.listeners) {
              try {
                if (l.onEntryBuf) l.onEntryBuf(vpBuf, vpStart, vpEnd);
                else l(m);
              } catch { /* isolate listener failures */ }
            }
          } finally {
            this.inScratch = false;
          }
        }
      }
    }
    if (this.state === "serving") {
      if (this.mayWrite()) {
        if (this.nodePlain && this.journal.cursorPrefixPlain && Number.isFinite(time) && (!le || le.ascii)) {
          const vpLen = vpEnd - vpStart;
          const prefixBuf = this.journal.cursorPrefixBuf;
          const kdIdx = kindIdx * 2 + (dir ? 1 : 0);
          const kindDirBuf = this.kindDirBufs[kdIdx]!;
          const labelLen = le ? le.tailBuf.length : 3;
          // 24 bytes headroom each for decimal seq and decimal time
          const maxLen = prefixBuf.length + 24 + B_MID_TIME.length + 24 + kindDirBuf.length + vpLen + labelLen;
          const off = this.journal.prepareStage(maxLen);
          if (off >= 0) {
            const dst = this.journal.stageBuffer!;
            const seq = this.journal.nextSeq();
            if (prefixBuf !== this.prefixSeqPrefix) {
              this.prefixSeqPrefix = prefixBuf;
              this.prefixSeqBaseLen = prefixBuf.length;
              if (this.prefixSeqBaseLen + 24 > this.prefixSeqRaw.length) {
                this.prefixSeqRaw = Buffer.allocUnsafe(this.prefixSeqBaseLen + 32);
              }
              this.prefixSeqRaw.set(prefixBuf, 0);
              this.lastSeqVal = -1;
            }
            const baseLen = this.prefixSeqBaseLen;
            if (seq === this.lastSeqVal + 1 && this.seqLen > 0) {
              this.lastSeqVal = seq;
              let i = baseLen + this.seqLen - 1;
              while (i >= baseLen && this.prefixSeqRaw[i] === 0x39) {
                this.prefixSeqRaw[i--] = 0x30;
              }
              if (i >= baseLen) {
                this.prefixSeqRaw[i]!++;
              } else {
                this.prefixSeqRaw[baseLen] = 0x31;
                this.prefixSeqRaw[baseLen + this.seqLen++] = 0x30;
                this.prefixSeqSlice = this.prefixSeqRaw.subarray(0, baseLen + this.seqLen);
              }
            } else {
              this.lastSeqVal = seq;
              const endSeq = writeUintAscii(this.prefixSeqRaw, baseLen, seq);
              this.seqLen = endSeq - baseLen;
              this.prefixSeqSlice = this.prefixSeqRaw.subarray(0, endSeq);
            }
            if (time !== this.lastTimeVal) {
              this.lastTimeVal = time;
              this.timeGen++;
              this.midTimeRaw.set(B_MID_TIME, 0);
              const mtEnd = writeUintAscii(this.midTimeRaw, B_MID_TIME.length, time);
              this.midTimeSlice = this.midTimeRaw.subarray(0, mtEnd);
            }
            let mtkd = this.midTimeKindDirSlice[kdIdx];
            if (this.midTimeKindDirGen[kdIdx] !== this.timeGen || !mtkd) {
              const raw = this.midTimeKindDirRaw[kdIdx]!;
              const mt = this.midTimeSlice;
              raw.set(mt, 0);
              raw.set(kindDirBuf, mt.length);
              mtkd = raw.subarray(0, mt.length + kindDirBuf.length);
              this.midTimeKindDirSlice[kdIdx] = mtkd;
              this.midTimeKindDirGen[kdIdx] = this.timeGen;
            }
            let p = off;
            dst.set(this.prefixSeqSlice, p);
            p += this.prefixSeqSlice.length;
            dst.set(mtkd, p);
            p += mtkd.length;
            vpBuf.copy(dst, p, vpStart, vpEnd);
            p += vpLen;
            if (le) {
              dst.set(le.tailBuf, p);
              p += le.tailBuf.length;
            } else {
              dst[p++] = 0x22;
              dst[p++] = 0x7d;
              dst[p++] = 0x0a;
            }
            const lineLen = p - off;
            this.journal.commitStage(seq, time, lineLen);
            this.events[kind] = (this.events[kind] ?? 0) + 1;
            this.lastEventAt = time;
            if (!this.subs.size) {
              this.lagMs *= 0.9;
              return;
            }
            const kindBit = ENTRY_KIND_BITS[kindIdx]!;
            const sample = (this.lagSample++ & 63) === 0;
            const t0 = sample ? performance.now() : 0;
            const sole = this.soleSub;
            if (sole) {
              sole.offerEntryBuf(seq, kindBit, dir, vpBuf, vpStart, vpEnd, labels, dst, off, lineLen, false, null);
            } else {
              let sharedLine: Buffer | null = null;
              for (const sub of this.subs) {
                sharedLine = sub.offerEntryBuf(seq, kindBit, dir, vpBuf, vpStart, vpEnd, labels, dst, off, lineLen, true, sharedLine);
              }
            }
            if (sample) this.lagMs = Math.max(this.lagMs * 0.9, performance.now() - t0);
            return;
          }
        }
        return this.commitEntry(kind, dir, pathStr ?? vpBuf.toString("latin1", vpStart, vpEnd), time, le);
      }
      this.demote("this process is no longer the writer");
    }
    this.stage.push({ kind, dir, path: pathStr ?? vpBuf.toString("latin1", vpStart, vpEnd), time, labels });
    this.arm();
    const max = this.o.stageMax ?? 100_000;
    if (this.stage.length > max) {
      this.stage.splice(0, this.stage.length - max + 1000);
      this.stageLost = true;
    }
    void this.advance();
  }

  /** Fast path for native entry events (C/D/M/W/A): avoids intermediate NewEvent/Staged/Matchable/Encoded objects. */
  publishEntry(kind: "create" | "delete" | "modify" | "close_write" | "attrib", dir: boolean, path: string, time = this.now()): void {
    if (this.state === "closed") return;
    const le = this.labels.empty ? undefined : this.labels.entry(path);
    const labels = le?.labels;
    if (this.listeners.size) {
      if (this.inScratch) {
        const m: Matchable = { kind, dir, path, labels };
        for (const l of this.listeners) {
          try { l(m); } catch { /* isolate listener failures */ }
        }
      } else {
        const m = this.scratch;
        m.kind = kind;
        m.dir = dir;
        m.path = path;
        m.from = undefined;
        m.labels = labels;
        m.fromLabels = undefined;
        this.inScratch = true;
        try {
          for (const l of this.listeners) {
            try { l(m); } catch { /* isolate listener failures */ }
          }
        } finally {
          this.inScratch = false;
        }
      }
    }
    if (this.state === "serving") {
      if (this.mayWrite()) return this.commitEntry(kind, dir, path, time, le);
      this.demote("this process is no longer the writer");
    }
    this.stage.push({ kind, dir, path, time, labels });
    this.arm();
    const max = this.o.stageMax ?? 100_000;
    if (this.stage.length > max) {
      this.stage.splice(0, this.stage.length - max + 1000);
      this.stageLost = true;
    }
    void this.advance();
  }

  /** The watcher saw a change. Never throws, never waits. */
  publish(ev: NewEvent): void {
    if (this.state === "closed") return;
    const time = ev.time ?? this.now();
    const control = CONTROL_KINDS.has(ev.kind);
    const simple = !control && ev.from === undefined && ev.kind !== "pressure" &&
      !ev.scope && !ev.window && !ev.reason && !ev.unwatched;
    if (simple && ev.path !== undefined) {
      return this.publishEntry(ev.kind as "create" | "delete" | "modify" | "close_write" | "attrib", !!ev.dir, ev.path, time);
    }
    const le = ev.path !== undefined && !control && !this.labels.empty ? this.labels.entry(ev.path) : undefined;
    const fle = ev.from !== undefined && !this.labels.empty ? this.labels.entry(ev.from) : undefined;
    const labels = le?.labels;
    const fromLabels = fle?.labels === labels ? undefined : fle?.labels;
    if (this.listeners.size) {
      if (this.inScratch) {
        const m: Matchable = { kind: ev.kind, dir: !!ev.dir, path: ev.path, from: ev.from, labels, fromLabels };
        for (const l of this.listeners) {
          try { l(m); } catch { /* isolate listener failures */ }
        }
      } else {
        const m = this.scratch;
        m.kind = ev.kind;
        m.dir = !!ev.dir;
        m.path = ev.path;
        m.from = ev.from;
        m.labels = labels;
        m.fromLabels = fromLabels;
        this.inScratch = true;
        try {
          for (const l of this.listeners) {
            try { l(m); } catch { /* isolate listener failures */ }
          }
        } finally {
          this.inScratch = false;
        }
      }
    }
    const s: Staged = { ...ev, time, labels, fromLabels };
    if (this.state === "serving") {
      // the lease is checked at each event: a process that lost it writes nothing more
      if (this.mayWrite()) return this.commit(s, le, fromLabels ? fle : undefined);
      this.demote("this process is no longer the writer");
    }
    this.stage.push(s);
    this.arm();
    const max = this.o.stageMax ?? 100_000;
    if (this.stage.length > max) {
      this.stage.splice(0, this.stage.length - max + 1000);
      this.stageLost = true;
    }
    void this.advance();
  }

  /** Becomes the writer when the lease allows (or at once without a journal on disk). */
  private async advance(): Promise<void> {
    if (this.state === "serving") {
      if (!this.mayWrite()) this.demote("this process is no longer the writer");
      else this.journal.cover();
      return;
    }
    if (this.state !== "staging" || !this.mayWrite()) return;
    this.state = "opening";
    try {
      await this.journal.open(this.o.disk ? this.o.disk() : true);
      const last = this.journal.lastTime;
      const covered = this.journal.coveredUntil;
      // Where did this process start to watch? Its first `ready` event, else its first event. A journal that was covered up to then (the process
      // before this one watched until a newer one was ready) has no gap; a journal that stopped being covered earlier has one.
      const watchStart = (this.stage.find((s) => s.kind === "ready") ?? this.stage[0])?.time ?? this.now();
      const adopt = last ? this.stage.filter((s) => s.time > last - ADOPT_SLACK_MS) : this.stage;
      if (this.stageLost || (covered > 0 && watchStart > covered + ADOPT_SLACK_MS)) {
        // what happened in between is unknown: subscribers look at everything again
        this.state = "serving";
        this.commit({ kind: "reset", time: this.now(), scope: "node", window: { from: covered || last || watchStart, to: watchStart }, reason: "events between two watchers were not seen" });
      }
      this.state = "serving";
      this.stage = [];
      this.stageLost = false;
      for (const s of adopt) this.commit(s);
      for (const w of this.waiters.splice(0)) w(true);
    } catch (e) {
      this.state = "staging";
      this.o.log?.(`event bus: ${(e as Error).message}`);
    }
  }

  /**
   * This process lost the writer lease: its subscribers are told to come back, the journal writes what it holds and lets go of its files and its state, and
   * the events that come meanwhile are staged. Re-promotion opens the journal again and reads the disk as the new writer left it.
   */
  private demote(why: string) {
    this.state = "demoting";
    for (const s of [...this.subs]) s.endWith(laggedLine(this.node, s.resumeCursor));
    this.o.log?.(`event bus: ${why}`);
    const done = () => {
      if (this.state === "demoting") this.state = "staging";
    };
    this.releasing = this.journal.release().catch(() => {}).then(done);
  }

  private commitEntry(kind: EventKind, dir: boolean, path: string, time: number, le: LabelEntry | undefined): void {
    const seq = this.journal.nextSeq();
    const kindIdx = kind === "close_write" ? 0 : kind === "create" ? 1 : kind === "delete" ? 2 : kind === "modify" ? 3 : kind === "attrib" ? 4 : -1;
    if (kindIdx >= 0 && this.nodePlain && this.journal.cursorPrefixPlain && Number.isFinite(time) && (!le || le.ascii) && isPlainAscii(path)) {
      const prefixBuf = this.journal.cursorPrefixBuf;
      const kindDirBuf = this.kindDirBufs[kindIdx * 2 + (dir ? 1 : 0)]!;
      const labelLen = le ? le.tailBuf.length : 3;
      const maxLen = prefixBuf.length + 24 + B_MID_TIME.length + 24 + kindDirBuf.length + path.length + labelLen;
      const off = this.journal.prepareStage(maxLen);
      if (off >= 0) {
        const dst = this.journal.stageBuffer!;
        let p = off;
        dst.set(prefixBuf, p);
        p += prefixBuf.length;
        p = writeUintAscii(dst, p, seq);
        if (time !== this.lastTimeVal) {
          this.lastTimeVal = time;
          this.timeGen++;
          this.midTimeRaw.set(B_MID_TIME, 0);
          const mtEnd = writeUintAscii(this.midTimeRaw, B_MID_TIME.length, time);
          this.midTimeSlice = this.midTimeRaw.subarray(0, mtEnd);
        }
        dst.set(this.midTimeSlice, p);
        p += this.midTimeSlice.length;
        dst.set(kindDirBuf, p);
        p += kindDirBuf.length;
        dst.write(path, p, path.length, "latin1");
        p += path.length;
        if (le) {
          dst.set(le.tailBuf, p);
          p += le.tailBuf.length;
        } else {
          dst[p++] = 0x22;
          dst[p++] = 0x7d;
          dst[p++] = 0x0a;
        }
        const lineLen = p - off;
        this.journal.commitStage(seq, time, lineLen);
        this.events[kind] = (this.events[kind] ?? 0) + 1;
        this.lastEventAt = time;
        if (!this.subs.size) {
          this.lagMs *= 0.9;
          return;
        }
        const m = this.scratch;
        m.kind = kind;
        m.dir = dir;
        m.path = path;
        m.from = undefined;
        m.labels = le?.labels;
        m.fromLabels = undefined;
        const sample = (this.lagSample++ & 63) === 0;
        const t0 = sample ? performance.now() : 0;
        const sole = this.soleSub;
        if (sole) {
          sole.offerStageMatch(seq, m, dst, off, lineLen, false, null);
        } else {
          let sharedLine: Buffer | null = null;
          for (const sub of this.subs) {
            sharedLine = sub.offerStageMatch(seq, m, dst, off, lineLen, true, sharedLine);
          }
        }
        if (sample) this.lagMs = Math.max(this.lagMs * 0.9, performance.now() - t0);
        return;
      }
    }
    const line =
      (this.nodePlain && this.journal.cursorPrefixPlain
        ? encodeEntryFast(this.journal.cursorPrefix, seq, time, this.nodePart, kind, dir, path, undefined, le, undefined)
        : null) ?? encodeLine({ kind, dir, path, time, labels: le?.labels }, `${this.journal.cursorPrefix}${seq}`, this.node);
    this.journal.write(seq, time, line);
    this.events[kind] = (this.events[kind] ?? 0) + 1;
    this.lastEventAt = time;
    if (!this.subs.size) {
      this.lagMs *= 0.9;
      return;
    }
    const m = this.scratch;
    m.kind = kind;
    m.dir = dir;
    m.path = path;
    m.from = undefined;
    m.labels = le?.labels;
    m.fromLabels = undefined;
    const sample = (this.lagSample++ & 63) === 0;
    const t0 = sample ? performance.now() : 0;
    for (const sub of this.subs) sub.offerFast(seq, time, m, line);
    if (sample) this.lagMs = Math.max(this.lagMs * 0.9, performance.now() - t0);
  }

  private commit(ev: Staged, le?: LabelEntry, fle?: LabelEntry): void {
    const seq = this.journal.nextSeq();
    const line =
      (ev.path !== undefined && !ev.scope && !ev.window && !ev.reason && !ev.unwatched && ev.kind !== "pressure" &&
       this.nodePlain && this.journal.cursorPrefixPlain && (!ev.labels || le) && (!ev.fromLabels || fle)
        ? encodeEntryFast(this.journal.cursorPrefix, seq, ev.time, this.nodePart, ev.kind, !!ev.dir, ev.path, ev.from, le, fle)
        : null) ?? encodeLine(ev, `${this.journal.cursorPrefix}${seq}`, this.node);
    this.journal.write(seq, ev.time, line);
    this.events[ev.kind] = (this.events[ev.kind] ?? 0) + 1;
    if (ev.kind === "overflow") this.overflows++;
    if (ev.kind === "reset") this.resets++;
    this.lastEventAt = ev.time;
    if (!this.subs.size) {
      this.lagMs *= 0.9;
      return;
    }
    const m = this.scratch;
    m.kind = ev.kind;
    m.dir = !!ev.dir;
    m.path = ev.path;
    m.from = ev.from;
    m.labels = ev.labels;
    m.fromLabels = ev.fromLabels;
    const sample = (this.lagSample++ & 63) === 0;
    const t0 = sample ? performance.now() : 0;
    for (const sub of this.subs) sub.offerFast(seq, ev.time, m, line);
    if (sample) this.lagMs = Math.max(this.lagMs * 0.9, performance.now() - t0);
  }

  /** Wait until this process may serve (it is the writer), at most `ms`. */
  whenServing(ms = this.o.writerWaitMs ?? 15_000): Promise<boolean> {
    if (this.state === "serving") return Promise.resolve(true);
    void this.advance();
    return new Promise((res) => {
      this.arm();
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== done);
        res(false);
      }, ms);
      const done = (ok: boolean) => {
        clearTimeout(t);
        res(ok);
      };
      this.waiters.push(done);
    });
  }

  /**
   * A new subscriber. `since` is a cursor the client holds: the journal from there is sent first, then live events, with nothing between. A bad cursor
   * is a 400; one that cannot be continued (another epoch, older than the journal) is answered with one `reset` line. 503 when this process is not the writer.
   */
  async subscribe(filter: Filter, since: string | undefined, transport: Transport): Promise<Subscriber> {
    let cur: { epoch: string; seq: number } | null = null;
    if (since) {
      const c = parseCursor(since);
      if (!c || c.node !== this.node) throw new FsError(400, "since is not a cursor of this node");
      cur = { epoch: c.epoch, seq: c.seq };
    }
    if (!(await this.whenServing())) throw new FsError(503, "this process does not write the event journal yet, try again");
    const sub = new Subscriber(this, filter, transport);
    // registered and the head read in one step: an event is either at or below `head` (read from the journal) or offered to the subscriber
    const head = this.journal.head;
    sub.state = cur ? "replay" : "live";
    this.subs.add(sub);
    this.syncSoleSub();
    this.arm();
    sub.start(cur, head).catch(() => sub.close());
    return sub;
  }

  private syncSoleSub() {
    this.soleSub = this.subs.size === 1 ? this.subs.values().next().value! : null;
  }

  remove(s: Subscriber) {
    this.subs.delete(s);
    this.syncSoleSub();
  }

  /** Entries held by each in-memory structure (see FanWatch.entries). */
  structureEntries(): Record<string, number> {
    const j = this.journal.structureEntries();
    return { "bus.subscribers": this.subs.size, "bus.listeners": this.listeners.size, "bus.stage": this.stage.length, "bus.eventKinds": Object.keys(this.events).length, ...j };
  }

  subscribers(): Record<Transport, number> {
    const n: Record<Transport, number> = { socket: 0, http: 0, internal: 0 };
    for (const s of this.subs) n[s.transport]++;
    return n;
  }

  close(removeJournal = false): Promise<void> {
    return (this.closing ??= this.doClose(removeJournal));
  }

  private closing: Promise<void> | undefined;

  private async doClose(removeJournal: boolean): Promise<void> {
    this.state = "closed";
    if (this.timer) clearInterval(this.timer);
    for (const s of [...this.subs]) s.close();
    for (const w of this.waiters.splice(0)) w(false);
    this.listeners.clear();
    this.rawListeners = 0;
    this.stopListeners.clear();
    await this.releasing;
    await this.journal.close(removeJournal);
  }
}
