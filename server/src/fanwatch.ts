import { WatchChurn } from "./watch-churn.ts";
import { isAscii } from "node:buffer";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { readWatchMountSnapshot, type Mount } from "./mounts.ts";
import { isReservedName } from "./paths.ts";
import type { EventBus } from "./events/bus.ts";
import type { OwnStateCheck } from "./events/own-state.ts";
import type { NewEvent } from "./events/types.ts";
import { sizeExcluder } from "./size-exclude.ts";

const B_RESERVED = Buffer.from("/.filedeck-", "latin1");
const B_SLASH = Buffer.from("/", "latin1");
const PARENT_CACHE_SIZE = 512;
const PARENT_CACHE_MASK = PARENT_CACHE_SIZE - 1;

interface ParentSlot {
  bytes: Buffer;
  str: string;
  gen: number;
  count: number;
}

/** Check whether an ASCII buffer contains any byte < 0x20 other than LF (0x0a) or TAB (0x09), scanning 4 bytes per iteration with zero allocations. */
function hasCtrlExceptLfTab(buf: Buffer): boolean {
  const len = buf.length;
  let i = 0;
  const end4 = len - 3;
  for (; i < end4; i += 4) {
    const w = buf.readUInt32LE(i);
    if (((w - 0x20202020) & ~w & 0x80808080) !== 0) {
      let c = buf[i]!;
      if (c < 0x20 && c !== 0x0a && c !== 0x09) return true;
      c = buf[i + 1]!;
      if (c < 0x20 && c !== 0x0a && c !== 0x09) return true;
      c = buf[i + 2]!;
      if (c < 0x20 && c !== 0x0a && c !== 0x09) return true;
      c = buf[i + 3]!;
      if (c < 0x20 && c !== 0x0a && c !== 0x09) return true;
    }
  }
  for (; i < len; i++) {
    const c = buf[i]!;
    if (c < 0x20 && c !== 0x0a && c !== 0x09) return true;
  }
  return false;
}

function bufMatchAt(buf: Buffer, off: number, needle: Buffer): boolean {
  let i = needle.length - 1;
  for (; i >= 0; i--) {
    if (buf[off + i] !== needle[i]) return false;
  }
  return true;
}

/** Per-line clean ASCII check when the full chunk contained a non-ASCII, quote, backslash or control byte elsewhere. */
function isCleanAsciiSlice(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = buf[i]!;
    if (c < 0x20 || c >= 0x7f || c === 0x22 || c === 0x5c) return false;
  }
  return true;
}

function hashBufSlice(buf: Buffer, start: number, end: number): number {
  let h = 2166136261;
  for (let i = start; i < end; i++) {
    h = Math.imul(h ^ buf[i]!, 16777619);
  }
  return h;
}

/**
 * Keeps the size store current from kernel change notifications (fanotify, via the small native helper
 * `filedeck-fanwatch`, see server/native) and feeds every change to the event bus (events/bus.ts). The helper prints one line per changed entry:
 *   KIND DIR PATH | R DIR NEW<TAB>OLD | #caps ... | #ready N | #stats ... | c PATH | !overflow | #sync
 *   (KIND: C created, D deleted, M modified, W closed after writing, A attributes; DIR: d folder, f other)
 * An older helper printed one line per changed folder (`x|w|m PATH`); those lines still feed the size store.
 * Adaptive changes are debounced in memory and applied in batches. Handover saves outstanding changes in SQLite.
 * Legacy timings use SizeStore.notePending for each flush. Structure changes and closed writes
 * settle for `settleMs`, an ongoing write (modify) re-reads a folder at most every `modifyMs`.
 * Without the helper, the capabilities or kernel support the agent logs once and keeps the TTL/mtime behaviour.
 */

export interface HelperProc extends EventEmitter {
  /** a line written here is answered with `#sync` once the helper has read every event the kernel had queued (see `FanWatch.sync`) */
  stdin?: { write(s: string): unknown; on?(ev: "error", f: () => void): unknown; removeListener?(ev: "error", f: () => void): unknown } | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill(): boolean;
}
export type SpawnHelper = (cmd: string, args: string[]) => HelperProc;

export interface FanWatchOptions {
  /** helper binary; empty = disabled */
  helper: string;
  root: string;
  procMounts: string;
  kubeletPodsDir?: string;
  settleMs?: number;
  modifyMs?: number;
  spawn?: SpawnHelper;
  /** restart backoff after an unexpected helper exit */
  restartMinMs?: number;
  restartMaxMs?: number;
  /** pending changed folders held in memory (only while the store is unusable) before the burst is treated like a kernel overflow */
  maxPending?: number;
  /** on `handover`, how long the helper keeps running for a newer process to take over (default 6000) */
  handoverMs?: number;
  /** how often the watcher's run reports to the store and asks for the `since` it may use (default 1000) */
  sessionMs?: number;
  /** reconcile the host mount table, so new and removed mounts receive watcher coverage */
  reconcileMs?: number;
  /** coalesce rapid `#mounts` bursts from the helper before reading `/proc` (default 250 ms) */
  reconcileDebounceMs?: number;
  /** the event bus every change is published to (default: none) */
  bus?: EventBus;
  /**
   * The watcher is ready and its run has its session in the store, so the stored sizes can be vouched for without a new walk: the fill of the group sizes loads
   * its stale folders here (agent.ts). Without a store that keeps sessions it runs at once when the helper is ready. Runs at each ready.
   */
  onReady?: () => void;
  onMountChange?: () => void;
  onUnavailable?: () => void;
  /**
   * The agent's own state files (the event journal, the stores): a change there is not published, else every write of the journal would be an event that
   * is written to the journal. Gets an agent path; true = leave the entry out (see events/own-state.ts: it must be the agent's own folder, not a name alike).
   */
  ignorePath?: OwnStateCheck;
  /**
   * Maximum per-path debounce window. Zero selects legacy settle/modify timings.
   */
  commitMs?: number;
  /** folder names, globs or runs of names (`.git/objects`): changes inside them do not reach the size store (the event bus still gets them) */
  exclude?: string[];
  /** changed folders held in memory for one interval; beyond it they are merged into stale marks of their subtrees (default 2000) */
  dirtyMax?: number;
}

/** What the size writes did, for the agent's metrics */
export interface SizeWriteStats {
  commits: number;
  dirtyPaths: number;
  lastDirtyPaths: number;
  excludedEvents: number;
  collapsed: number;
  commitSeconds: number;
}

const KIND_OF = { C: "create", D: "delete", M: "modify", W: "close_write", A: "attrib" } as const;

/** a changed folder whose lock was busy is tried again after this long (ms) */
const RETRY_MS = 1000;

export interface TakeOptions {
  modifyMs: number;
  settleMs: number;
  adaptive?: boolean;
  recoveryOnly?: boolean;
  commitMs?: number;
  dirtyMax?: number;
  wakeAt?(at: number): void;
}

export interface ChangeSink {
  /** false when `wait` is false and an overlapping walk holds or waits for the lock: nothing was applied, the caller tries the folder again later */
  applyChanged(virtual: string, ctl?: undefined, opts?: { wait?: boolean }): Promise<boolean | void>;
  applyBatch?(paths: string[], stopping: () => boolean): Promise<{ done: Set<string>; busy: Set<string> }>;
  watchBlocker?(paths?: string[]): Promise<void> | undefined;
  recoveringUnderFill?(): boolean;
  markTrees?(roots: string[]): Promise<boolean>;
  markStale(virtual: string): void;
  /** keep changed folders on disk: false when that is not possible (the watcher then keeps them in memory) */
  notePending?(items: { path: string; dueAt: number; modify: boolean }[], modifyMs: number): Promise<boolean>;
  /** folders due at `now` (oldest first, at most `limit`), marked as run; null = the backlog was too old to drain: the store marked the pending folders stale itself and dropped the rows */
  takeDue?(now: number, limit: number, t: TakeOptions): Promise<string[] | null>;
  /** re-reads ended at `endedAt`: modifyMs counts from there. `hold` = push a waiting row to endedAt + modifyMs (false when a settle event arrived since the folder was taken) */
  noteRan?(runs: { path: string; endedAt: number; hold: boolean }[], modifyMs: number): Promise<void>;
  clearPending?(): Promise<void>;
  /** durable dirty marks for folders whose last run may not have finished (see SizeStore.markDirty); false when not possible */
  markDirty?(paths: string[]): Promise<boolean>;
  /** false while another process holds the store's writer lease: this one only reads, so events wait in memory and nothing is applied */
  readonly isWriter?: boolean;
  whenWriter?(): Promise<void>;
  /** watcher sessions: see SizeStore.sessionStart / sessionTick / sessionEnd */
  sessionStart?(mountsHash: string, readyAt: number): Promise<number | null>;
  sessionTick?(id: number, mountsHash: string, readyAt: number, lostAt: number): Promise<{ since: number; newer: boolean; minEpoch: number | null } | null>;
  sessionEnd?(id: number, clean: boolean, lostAt: number): Promise<void>;
}

// Linux hosts in this fleet can have more than 256 bind and loop mounts.
// Keep the limit above the supported host inventory and report any remainder as unwatched.
const MAXFS = 4096;
const FLUSH_MS = 250;
const FLUSH_MAX = 2000;
const DRAIN_BATCH = 256;
const SESSION_MS = 1000;
const RECONCILE_MS = 30_000;
const RECONCILE_DEBOUNCE_MS = 250;

/** Agent virtual path of a helper path (as the helper's mount namespace sees it, i.e. under the agent root), or null outside the root or inside a trash store. */
export function mapPath(root: string, hostPath: string): string | null {
  if (hostPath.charCodeAt(0) !== 47) return null;
  let v: string;
  if (root === "/") v = hostPath;
  else if (hostPath === root) v = "/";
  else if (hostPath.charCodeAt(root.length) === 47 && hostPath.startsWith(root)) v = hostPath.slice(root.length);
  else return null;
  // All reserved names (.filedeck-trash, .filedeck-work, .filedeck-work-*) start with "/.filedeck-".
  if (v.includes("/.filedeck-")) {
    for (let i = v.indexOf("/.filedeck-"); i >= 0; i = v.indexOf("/.filedeck-", i + 11)) {
      const end = v.indexOf("/", i + 1);
      if (isReservedName(v.slice(i + 1, end < 0 ? undefined : end))) return null;
    }
  }
  return v;
}

/** Inverse of the helper's escaping: `\\` and `\xHH`. Lines are split on "\n" only, which the helper never leaves unescaped inside a path. */
export const unescapeLine = (s: string) => (s.includes("\\") ? unescapeText(s) : s);
const unescapeText = (s: string) => s.replace(/\\(?:(\\)|x([0-9a-f]{2}))/g, (_, b?: string, h?: string) => (b ? "\\" : String.fromCharCode(parseInt(h!, 16))));
export const escapeLine = (s: string) => s.replace(/[\\\x00-\x1f\x7f]/g, (c) => (c === "\\" ? "\\\\" : `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`));

export class FanWatch {
  private proc: HelperProc | null = null;
  /** events not yet handed to the store: the only per-folder state in memory, at most FLUSH_MAX entries */
  private buf = new Map<string, { at: number; modify: boolean }>();
  private inflight = 0;
  /** events handed to the store and not yet stored (count per folder) */
  private flushing = new Map<string, number>();
  /** the store is read for due folders only until this time (events were noted lately) or after a take that found some; the first drain always reads */
  private activeUntil = 0;
  private firstTake = true;
  private lastTake = 0;
  private resume: (() => void) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = Infinity;
  private nextTakeAt = Infinity;
  /** Direct batches never acquired a SQLite taker, including across lock retries. */
  private direct = new Set<string>();
  /** fallback while the store is unusable: due time per folder (capped by maxPending), and last runs for the modify interval */
  private mem = new Map<string, number>();
  private lastRun = new Map<string, number>();
  /** folders taken but not yet re-read to the end: true once a settle event for it was handed to the store meanwhile */
  private taken = new Map<string, boolean>();
  private draining = false;
  /** the watcher's run in the store (see SizeStore.sessionStart), the time from which every change was seen without a gap, and whether it saw every change so far */
  private session: { id: number; hash: string; readyAt: number } | null = null;
  private since = Infinity;
  /** when events were last lost (a kernel overflow, too many held in memory): nothing from before it is vouched for, the run goes on */
  private lostAt = 0;
  /** the run continues a predecessor that ended clean (see `SizeStore.sessionTick`): its validations count */
  private chain: number | null = null;
  private syncing: (() => void)[] = [];
  private lastSession = 0;
  private handingOver = false;
  private stopped = false;
  private warned = false;
  private marks: string[] = [];
  private unwatched: string[] = [];
  /** when the helper reported #ready (every mark is in place); Infinity while it is not running or not ready */
  private readyAt = Infinity;
  private settleMs: number;
  private modifyMs: number;
  private commitMs: number;
  private churn: WatchChurn;
  private blocked?: Promise<void>;
  private retry: string[] = [];
  private parked = new Set<string>();
  private retries = 0;
  private committing = false;
  private dirtyMax: number;
  private excluded: (virtual: string) => boolean;
  private hasExclude: boolean;
  private sizeStats: SizeWriteStats = { commits: 0, dirtyPaths: 0, lastDirtyPaths: 0, excludedEvents: 0, collapsed: 0, commitSeconds: 0 };
  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileDebounceTimer: NodeJS.Timeout | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private mountChangePending = false;
  private reconciling = false;
  private reconcileAgain = false;
  private sessionPending = false;
  private sessionTimer: NodeJS.Timeout | null = null;
  private mountSignature = "";
  private visibleMountKey: string | undefined;
  private mountEntries = new Map<string, string>();
  private supportsUpdate = false;
  private mountCount = 0;
  private watchedCount = 0;
  /** Local mount paths for which the helper reported a failed mark. */
  private unsupportedMounts: string[] = [];
  /** Extra local mount paths sharing an existing device and filesystem identity. */
  private aliasCount = 0;
  /** Local mount paths used to report effective parent-filesystem coverage. */
  private coverageMounts: string[] = [];
  private reconcileError = "";
  private lostEvents = 0;
  private excludedMounts = 0;
  /** what the helper said about itself (`#caps`) and its counters (`#stats`) */
  private caps = "";
  private helperStats: Record<string, number> = {};
  /** when the watcher last stopped seeing events (0 = it has not stopped since it last was ready) */
  private gapFrom = 0;

  /** Reused per-chunk parent touch aggregator for adaptive mode (avoids redundant WatchChurn walks per chunk). */
  private chunkTouches = new Map<string, number>();
  /** Fixed-size direct-mapped parent path cache (zero string alloc and zero Map lookup for hot directories). */
  private parentCache: (ParentSlot | undefined)[] = new Array(PARENT_CACHE_SIZE);
  private dirtySlots: ParentSlot[] = [];
  private chunkGen = 0;

  constructor(
    private store: ChangeSink,
    private o: FanWatchOptions,
  ) {
    this.settleMs = o.settleMs ?? 1000;
    this.modifyMs = o.modifyMs ?? 30_000;
    this.commitMs = Math.max(0, o.commitMs ?? 0);
    this.dirtyMax = Math.max(16, o.dirtyMax ?? 2000);
    this.churn = new WatchChurn(this.commitMs, this.dirtyMax, this.settleMs);
    this.hasExclude = (o.exclude?.length ?? 0) > 0;
    this.excluded = sizeExcluder(o.exclude ?? []); // already memoised
  }

  private warn(msg: string) {
    if (this.warned) return;
    this.warned = true;
    this.o.onUnavailable?.();
    console.error(`fanotify watcher off, folder sizes refresh by age and folder mtime only: ${msg}`);
  }

  private lastLog = 0;
  private backoff = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private note(msg: string) {
    if (Date.now() - this.lastLog < 60_000) return;
    this.lastLog = Date.now();
    console.error(`fanotify watcher: ${msg}`);
  }

  /** Spawn the helper for every local filesystem under the root. Never throws. */
  async start(): Promise<void> {
    if (!this.o.helper || this.proc || this.stopped) return;
    this.ensureTimer(); // also drains folders a previous run left pending
    try {
      const snap = await readWatchMountSnapshot(this.o.root, this.o.procMounts, this.o.kubeletPodsDir);
      const all = snap.all;
      this.unsupportedMounts = [];
      this.excludedMounts = snap.excluded;
      const mounts = await this.localMounts(all);
      this.coverageMounts = mounts.map((m) => m.mountpoint);
      this.unwatched = all.filter((m) => m.network || m.unreachable).map((m) => m.mountpoint);
      // Fanotify marks a whole filesystem, and the helper marks each one once. It still needs every mount of it: a filesystem is often shown at more
      // than one place (bind mounts of some of its folders), and the helper reports an entry under each mount that shows it. So every local mount
      // is passed, aliases too (an absolute path each, nothing else). When there are more than the helper takes, one mount of every
      // filesystem comes first, and the rest of the aliases are reported as unwatched.
      const unique = this.limit(mounts);
      const hostPaths = unique.map((m) => this.hostPath(m.mountpoint));
      this.marks = unique.map((m) => m.mountpoint);
      const kept = new Set(this.marks);
      this.unwatched.push(...mounts.filter((m) => !kept.has(m.mountpoint)).map((m) => m.mountpoint));
      this.mountCount = all.length;
      this.watchedCount = unique.length;
      this.mountEntries = this.entriesFromRoots(mounts, snap.roots, snap.identities);
      this.mountSignature = this.formatSignature(this.mountEntries);
      this.visibleMountKey = all.length === snap.rawCount && !all.some((m) => m.unreachable) ? snap.visibleKey : undefined;
      this.supportsUpdate = false;
      if (!hostPaths.length) return this.warn("no local filesystem under the root");
      if (this.stopped) return;
      // the helper polls this file for mount changes (a change wakes it, so nothing here asks on a timer)
      const env = { ...process.env, FILEDECK_FANWATCH_MOUNTINFO: this.o.procMounts };
      const p = (this.o.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["pipe", "pipe", "pipe"], env }) as unknown as HelperProc))(this.o.helper, hostPaths);
      this.proc = p;
      this.readyAt = Infinity;
      let err = "";
      p.stderr?.on("data", (d: Buffer) => (err = (err + d).slice(-500)));
      p.stdin?.on?.("error", () => {}); // a helper that is gone: writing to it must not be an unhandled error (a sync then simply does not happen)
      p.on("error", (e: Error) => this.warn(e.message));
      p.on("exit", (code: number | null, sig: string | null) => {
        if (this.proc !== p) return;
        this.proc = null;
        this.readyAt = Infinity;
        this.endSession(false);
        if (this.stopped) return;
        this.announceStopped(`the helper exited (${code ?? sig})`);
        // 2 = not permitted, 3 = not supported: retrying cannot help. Anything else may have lost events.
        if (code === 2 || code === 3 || !this.o.helper) return this.warn(err.trim() || `helper exited (${code})`);
        for (const m of this.marks) this.store.markStale(m);
        this.backoff = Math.min(this.o.restartMaxMs ?? 300_000, this.backoff ? this.backoff * 2 : (this.o.restartMinMs ?? 1000));
        this.note(`helper exited (${code ?? sig}${err.trim() ? ": " + err.trim() : ""}), restarting in ${this.backoff} ms`);
        this.restartTimer = setTimeout(() => void this.start(), this.backoff);
        this.restartTimer.unref();
      });
      let carry: Buffer | null = null;
      const root = this.o.root;
      const rootIsSlash = root === "/";
      const rootBuf = Buffer.from(root, "utf8");
      const rootLen = rootBuf.length;
      p.stdout?.on("data", (d: string | Buffer) => {
        const raw = typeof d === "string" ? Buffer.from(d, "utf8") : d;
        if (!raw.length) return;
        const chunk = carry ? Buffer.concat([carry, raw], carry.length + raw.length) : raw;
        carry = null;
        const now = Date.now();
        const ignore = this.o.ignorePath;
        const bus = this.o.bus;
        const busTime = bus && bus.now === Date.now ? now : undefined;
        const batchChurn = this.commitMs > 0;
        const hasExclude = this.hasExclude;
        const cleanChunk = isAscii(chunk) && chunk.indexOf(0x5c) < 0 && chunk.indexOf(0x22) < 0 && chunk.indexOf(0x7f) < 0 && !hasCtrlExceptLfTab(chunk);
        let nextTab = cleanChunk ? chunk.indexOf(0x09) : -1;
        let nextReserved = chunk.indexOf(B_RESERVED);
        let nextOwn = ignore
          ? (ignore.nextCandidate ? ignore.nextCandidate(chunk, 0) : (ignore.hasCandidate && !ignore.hasCandidate(chunk) ? -1 : -2))
          : -1;
        const gen = ++this.chunkGen;
        let lastSlot: ParentSlot | undefined;
        let start = 0;
        let i: number;
        while ((i = chunk.indexOf(0x0a, start)) >= 0) {
          // Fast-path clean ASCII entry lines (C/D/M/W/A) directly on raw Buffer offsets.
          // Move lines (`R`) carry a TAB separator and fall through to `this.line(...)` without
          // disabling the fast path for the rest of the chunk. When a chunk contains an isolated
          // non-ASCII or escaped path, fall back to a per-line ASCII check so the remaining
          // clean lines in the chunk still stay on the zero-copy path.
          if (i - start > 4 && chunk[start + 1] === 0x20 && chunk[start + 3] === 0x20) {
            const kc = chunk[start]!;
            const dc = chunk[start + 2]!;
            const kindIdx =
              kc === 87 ? 0 // W -> close_write
              : kc === 67 ? 1 // C -> create
              : kc === 68 ? 2 // D -> delete
              : kc === 77 ? 3 // M -> modify
              : kc === 65 ? 4 // A -> attrib
              : -1;
            if (kindIdx >= 0 && (dc === 102 || dc === 100)) {
              const pStart = start + 4;
              if (cleanChunk) {
                if (nextTab >= 0) {
                  if (nextTab < pStart) nextTab = chunk.indexOf(0x09, pStart);
                  if (nextTab >= 0 && nextTab < i) {
                    if (this.dirtySlots.length || this.chunkTouches.size) { this.flushChunkTouches(now); lastSlot = undefined; }
                    this.line(chunk.toString("utf8", start, i));
                    start = i + 1;
                    continue;
                  }
                }
              } else if (!isCleanAsciiSlice(chunk, pStart, i)) {
                if (this.dirtySlots.length || this.chunkTouches.size) { this.flushChunkTouches(now); lastSlot = undefined; }
                this.line(chunk.toString("utf8", start, i));
                start = i + 1;
                continue;
              }
              const pLen = i - pStart;
              let vpBuf: Buffer | null = null;
              let vpStart = 0;
              let vpEnd = 0;
              if (chunk[pStart] === 0x2f) {
                if (rootIsSlash) {
                  vpBuf = chunk;
                  vpStart = pStart;
                  vpEnd = i;
                } else if (pLen === rootLen && bufMatchAt(chunk, pStart, rootBuf)) {
                  vpBuf = B_SLASH;
                  vpStart = 0;
                  vpEnd = 1;
                } else if (pLen > rootLen && chunk[pStart + rootLen] === 0x2f && bufMatchAt(chunk, pStart, rootBuf)) {
                  vpBuf = chunk;
                  vpStart = pStart + rootLen;
                  vpEnd = i;
                }
              }
              start = i + 1;
              if (!vpBuf) continue;
              let vStr: string | undefined;
              if (nextReserved >= 0 && vpBuf === chunk) {
                if (nextReserved < vpStart) nextReserved = chunk.indexOf(B_RESERVED, vpStart);
                if (nextReserved >= 0 && nextReserved < vpEnd) {
                  vStr = vpBuf.toString("latin1", vpStart, vpEnd);
                  if (!mapPath("/", vStr)) continue;
                }
              }
              if (nextOwn !== -1) {
                if (nextOwn === -2 || vpBuf !== chunk) {
                  vStr ??= vpBuf.toString("latin1", vpStart, vpEnd);
                  if (ignore!(vStr)) continue;
                } else {
                  if (nextOwn < vpStart) nextOwn = ignore!.nextCandidate!(chunk, vpStart);
                  if (nextOwn >= 0 && nextOwn < vpEnd) {
                    vStr ??= vpBuf.toString("latin1", vpStart, vpEnd);
                    if (ignore!(vStr)) continue;
                  }
                }
              }
              const dir = dc === 100;
              bus?.publishEntryBuf(kindIdx, dir, vpBuf, vpStart, vpEnd, busTime);
              if (batchChurn) {
                let lastSlash = vpEnd - 1;
                while (lastSlash > vpStart && vpBuf[lastSlash] !== 0x2f) lastSlash--;
                const parEnd = lastSlash <= vpStart ? vpStart + 1 : lastSlash;
                if (!hasExclude && !this.parked.size && (!dir || kc === 77)) {
                  const parLen = parEnd - vpStart;
                  if (lastSlot && lastSlot.bytes.length === parLen && vpBuf[parEnd - 1] === lastSlot.bytes[parLen - 1] && bufMatchAt(vpBuf, vpStart, lastSlot.bytes)) {
                    lastSlot.count++;
                  } else {
                    const idx = hashBufSlice(vpBuf, vpStart, parEnd) & PARENT_CACHE_MASK;
                    const slot = this.parentCache[idx];
                    if (slot && slot.bytes.length === parLen && bufMatchAt(vpBuf, vpStart, slot.bytes)) {
                      if (slot.gen === gen) slot.count++;
                      else {
                        slot.gen = gen;
                        slot.count = 1;
                        this.dirtySlots.push(slot);
                      }
                      lastSlot = slot;
                    } else {
                      if (slot && slot.gen === gen) {
                        this.chunkTouches.set(slot.str, (this.chunkTouches.get(slot.str) ?? 0) + slot.count);
                        slot.gen = 0;
                      }
                      const bytes = Buffer.from(vpBuf.subarray(vpStart, parEnd));
                      const fresh: ParentSlot = { bytes, str: bytes.toString("latin1"), gen, count: 1 };
                      this.parentCache[idx] = fresh;
                      this.dirtySlots.push(fresh);
                      lastSlot = fresh;
                    }
                  }
                } else {
                  const parent = parEnd === vpStart + 1 ? "/" : vpBuf.toString("latin1", vpStart, parEnd);
                  const exclParent = hasExclude && this.excluded(parent);
                  let kept = !exclParent;
                  if (!exclParent && (!this.parked.size || !this.parked.has(parent))) {
                    this.chunkTouches.set(parent, (this.chunkTouches.get(parent) ?? 0) + 1);
                  }
                  if (dir && kc !== 77) {
                    vStr ??= vpBuf.toString("latin1", vpStart, vpEnd);
                    const exclSelf = hasExclude && this.excluded(vStr);
                    if (!exclSelf) {
                      kept = true;
                      if (!this.parked.size || !this.parked.has(vStr)) this.chunkTouches.set(vStr, (this.chunkTouches.get(vStr) ?? 0) + 1);
                    }
                  }
                  if (!kept) this.sizeStats.excludedEvents++;
                }
              } else {
                vStr ??= vpBuf.toString("latin1", vpStart, vpEnd);
                this.touch(vStr, dir, kc === 77);
              }
              continue;
            }
          }
          if ((chunk[start] === 0x21 || chunk[start] === 0x23) && (this.dirtySlots.length || this.chunkTouches.size)) { this.flushChunkTouches(now); lastSlot = undefined; }
          this.line(chunk.toString("utf8", start, i));
          start = i + 1;
        }
        if (this.dirtySlots.length || this.chunkTouches.size) this.flushChunkTouches(now);
        const rem = chunk.length - start;
        if (rem > 0 && rem <= 65_536) carry = Buffer.from(chunk.subarray(start));
        // the store is behind: stop reading until it has taken what is in flight
        if (this.inflight >= 4 && p.stdout?.pause) {
          p.stdout.pause();
          this.resume = () => {
            if (this.inflight >= 4) return;
            this.resume = null;
            p.stdout?.resume();
          };
        }
      });
    } catch (e) {
      this.warn((e as Error).message);
    }
  }

  /** Return every reachable local mount, including single-file bind aliases. */
  private async localMounts(all: Mount[]): Promise<Mount[]> {
    const local = all.filter((m) => !m.network && !m.unreachable);
    this.aliasCount = Math.max(0, local.length - new Set(local.map((m) => `${m.device}\0${m.fstype}`)).size);
    return local;
  }

  /** The mounts the helper is given: all of them, or the first MAXFS when there are more (one mount of every filesystem first, so none is left out for an alias). */
  private limit(mounts: Mount[]): Mount[] {
    if (mounts.length <= MAXFS) return mounts;
    const first = new Map<string, Mount>();
    for (const m of mounts) first.set(`${m.device}\0${m.fstype}`, first.get(`${m.device}\0${m.fstype}`) ?? m);
    const lead = new Set(first.values());
    return [...lead, ...mounts.filter((m) => !lead.has(m))].slice(0, MAXFS);
  }

  private hostPath(mountpoint: string): string {
    return this.o.root === "/" ? mountpoint : this.o.root + (mountpoint === "/" ? "" : mountpoint);
  }

  /**
   * What the helper's view depends on: each mount, its filesystem, the folder of it that the mount shows (mountinfo "root"),
   * and its mountinfo identity (`id` + `dev`). Kernel mount IDs can theoretically recycle after rapid unmount+remount, though
   * pairing `id` with `dev`, `device`, `fstype`, and `fsroot` catches normal remounts at the same path.
   */
  private entriesFromRoots(mounts: Mount[], roots: Map<string, string>, identities?: Map<string, string>): Map<string, string> {
    const out = new Map<string, string>();
    for (const m of mounts) out.set(m.mountpoint, `${m.device}\0${m.fstype}\0${roots.get(m.mountpoint) ?? ""}\0${identities?.get(m.mountpoint) ?? ""}`);
    return out;
  }

  private formatSignature(entries: Map<string, string>): string {
    return [...entries].map(([mp, sig]) => `${mp}\0${sig}`).sort().join("\n");
  }

  /**
   * Only for a helper that cannot watch the mount table itself (`#caps ... mounts=0`): ask on a timer. A helper that can watch it prints `#mounts`
   * when the table changes, and nothing runs while the table is quiet.
   */
  private ensureReconcileTimer() {
    if (this.reconcileTimer || this.stopped) return;
    this.reconcileTimer = setInterval(() => void this.reconcileMounts(), this.o.reconcileMs ?? RECONCILE_MS);
    this.reconcileTimer.unref();
  }

  /** Coalesce rapid `#mounts` bursts before reading `/proc` so container mount churn never storms reconciliation. */
  private scheduleReconcile() {
    if (this.stopped || !this.proc) return;
    this.mountChangePending = true;
    if (this.handingOver) {
      if (this.reconciling) this.reconcileAgain = true;
      return;
    }
    const delay = Math.max(0, this.o.reconcileDebounceMs ?? RECONCILE_DEBOUNCE_MS);
    if (delay === 0) return void this.reconcileMounts();
    if (this.reconcileDebounceTimer) return;
    this.reconcileDebounceTimer = setTimeout(() => {
      this.reconcileDebounceTimer = null;
      void this.reconcileMounts();
    }, delay);
    this.reconcileDebounceTimer.unref();
  }

  /** Rebuild helper marks after a mount or bind alias changes. This marks affected trees stale. One run at a time: a change during a run asks for one more. */
  private reconcileMounts(allowDuringHandover = false): Promise<void> {
    if (this.reconciling) {
      this.reconcileAgain = true;
      return this.reconcilePromise ?? Promise.resolve();
    }
    this.reconciling = true;
    let run!: Promise<void>;
    run = (async () => {
      try {
        do {
          this.reconcileAgain = false;
          const ok = await this.reconcileOnce(allowDuringHandover);
          if (ok && !this.reconcileAgain && !this.reconcileDebounceTimer) this.mountChangePending = false;
        } while (this.reconcileAgain);
      } finally {
        this.reconciling = false;
        if (this.reconcilePromise === run) this.reconcilePromise = null;
      }
    })();
    this.reconcilePromise = run;
    return run;
  }

  private async reconcileOnce(allowDuringHandover = false): Promise<boolean> {
    if (this.stopped || (!allowDuringHandover && this.handingOver) || !this.proc) return false;
    try {
      const snap = await readWatchMountSnapshot(this.o.root, this.o.procMounts, this.o.kubeletPodsDir, this.visibleMountKey);
      this.excludedMounts = snap.excluded;
      if (snap.unchanged) return true;
      const all = snap.all;
      const mounts = await this.localMounts(all);
      const nextEntries = this.entriesFromRoots(mounts, snap.roots, snap.identities);
      const signature = this.formatSignature(nextEntries);
      this.mountCount = all.length;
      this.coverageMounts = mounts.map((m) => m.mountpoint);
      const unique = this.limit(mounts);
      const nextMarks = unique.map((m) => m.mountpoint);
      const kept = new Set(nextMarks);
      const nextVisibleKey = all.length === snap.rawCount && !all.some((m) => m.unreachable) ? snap.visibleKey : undefined;
      if (signature === this.mountSignature) {
        this.unwatched = [...new Set([
          ...all.filter((m) => m.network || m.unreachable).map((m) => m.mountpoint),
          ...mounts.filter((m) => !kept.has(m.mountpoint)).map((m) => m.mountpoint),
          ...this.unsupportedMounts,
        ])];
        this.o.bus?.setUnwatched(this.unwatched);
        this.visibleMountKey = nextVisibleKey;
        return true;
      }
      const prevMarks = new Set(this.marks);
      const added: string[] = [];
      const removed: string[] = [];
      const changed: string[] = [];
      for (const [mp, sig] of nextEntries) {
        const prev = this.mountEntries.get(mp);
        if (prev === undefined) added.push(mp);
        else if (prev !== sig) changed.push(mp);
        else if (!prevMarks.has(mp) && kept.has(mp)) added.push(mp);
      }
      for (const mp of this.mountEntries.keys()) {
        if (!nextEntries.has(mp)) removed.push(mp);
      }
      for (const mp of this.marks) {
        if (nextEntries.has(mp) && !kept.has(mp) && !removed.includes(mp)) removed.push(mp);
      }
      const affected = [...new Set([...added, ...removed, ...changed])];
      const toRemove = [...new Set([...removed, ...changed])].filter((mp) => prevMarks.has(mp));
      const toAdd = [...new Set([...added, ...changed])].filter((mp) => kept.has(mp));
      if (this.supportsUpdate && this.proc.stdin && (toRemove.length || toAdd.length || affected.length)) {
        let updated = true;
        try {
          for (const mp of toRemove) this.proc.stdin.write(`del ${escapeLine(this.hostPath(mp))}\n`);
          for (const mp of toAdd) this.proc.stdin.write(`add ${escapeLine(this.hostPath(mp))}\n`);
        } catch {
          updated = false;
        }
        if (updated) {
          this.mountEntries = nextEntries;
          this.mountSignature = signature;
          this.marks = nextMarks;
          this.watchedCount = unique.length;
          this.unsupportedMounts = this.unsupportedMounts.filter((mp) => !toAdd.includes(mp) && !toRemove.includes(mp));
          this.unwatched = [...new Set([
            ...all.filter((m) => m.network || m.unreachable).map((m) => m.mountpoint),
            ...mounts.filter((m) => !kept.has(m.mountpoint)).map((m) => m.mountpoint),
            ...this.unsupportedMounts,
          ])];
          this.o.bus?.setUnwatched(this.unwatched);
          for (const m of affected) this.store.markStale(m);
          this.o.onMountChange?.();
          this.visibleMountKey = nextVisibleKey;
          return true;
        }
      }
      for (const m of affected) this.store.markStale(m);
      this.note(`mount table changed, restarting coverage for ${affected.length} mount roots`);
      this.mountEntries = nextEntries;
      this.mountSignature = signature;
      this.visibleMountKey = nextVisibleKey;
      this.o.onMountChange?.();
      this.endSession(false);
      this.proc.kill();
      return false;
    } catch (e) {
      this.reconcileError = String((e as Error)?.message ?? e);
      this.note(`mount reconciliation failed: ${this.reconcileError}`);
      return false;
    }
  }

  /** Entries held by each in-memory structure (for the heap gauge and the debug route: a structure that grows with the event rate is the owner of a heap that grows). */
  structureEntries(): Record<string, number> {
    return { "fanwatch.buf": this.buf.size + this.churn.queue.size, "fanwatch.rates": this.churn.counters, "fanwatch.flushing": this.flushing.size, "fanwatch.mem": this.mem.size, "fanwatch.lastRun": this.lastRun.size, "fanwatch.taken": this.taken.size, "fanwatch.marks": this.marks.length, "fanwatch.unwatched": this.unwatched.length };
  }

  status() {
    return {
      running: !!this.proc,
      ready: this.readyAt !== Infinity,
      mounts: this.mountCount,
      watched: this.watchedCount,
      covered: this.readyAt === Infinity ? 0 : this.coverageMounts.filter((m) => this.covers(m)).length,
      unsupported: this.unsupportedMounts.length,
      aliases: this.aliasCount,
      unwatched: this.unwatched.length,
      excluded: this.excludedMounts,
      backlog: this.buf.size + this.churn.queue.size + this.flushing.size + this.mem.size + this.taken.size,
      lostEvents: this.lostEvents,
      size: { ...this.sizeStats },
      reconcileError: this.reconcileError,
      caps: this.caps,
      helper: { ...this.helperStats },
    };
  }

  /**
   * True when the helper is running and `virtual` lies on a watched filesystem with no unwatched one below it, so stored sizes are kept current.
   * Overflow and exit mark the rows stale, so the next read re-scans them and is current again.
   */
  covers(virtual: string, nested = true): boolean {
    if (!this.proc || this.readyAt === Infinity) return false; // marks are not all in place yet
    const under = (dir: string, v: string) => dir === "/" || v === dir || v.startsWith(dir + "/");
    const home = (v: string, dirs: string[]) => dirs.filter((d) => under(d, v)).reduce((a, d) => Math.max(a, d.length), -1);
    const localHome = this.coverageMounts.filter((d) => under(d, virtual)).sort((a, b) => b.length - a.length)[0];
    if (!localHome || !this.marks.includes(localHome)) return false;
    if (home(virtual, this.marks) < localHome.length) return false;
    if (home(virtual, this.marks) <= home(virtual, this.unwatched)) return false;
    return !nested || !this.unwatched.some((d) => d !== virtual && under(virtual, d));
  }

  /**
   * True when no change of `virtual`, of any folder above it or of anything below it is waiting in this watcher: still in the helper's pipe (reading is
   * paused), buffered, being handed to the store, held in memory, or taken and not yet applied. Changes in the store's pending table, and the ones
   * the store handed out, are the store's to check (SizeStore.freshTree).
   */
  settled(virtual: string): boolean {
    if (this.resume) return false; // output is not being read: events may be waiting in the pipe
    const pre = virtual === "/" ? "/" : virtual + "/";
    const hit = (p: string) => p === "/" || p === virtual || p.startsWith(pre) || virtual.startsWith(p + "/");
    for (const p of this.buf.keys()) if (hit(p)) return false;
    for (const p of this.churn.queue.keys()) if (hit(p)) return false;
    for (const p of this.flushing.keys()) if (hit(p)) return false;
    for (const p of this.mem.keys()) if (hit(p)) return false;
    for (const p of this.parked) if (hit(p)) return false;
    for (const p of this.retry) if (hit(p)) return false;
    for (const p of this.taken.keys()) if (hit(p)) return false;
    return true;
  }

  /** Rows written before this time were not watched while they aged (the restart gap): the size store gives them the TTL rule, not the watcher's trust. */
  chainMin(): number | null {
    return this.chain;
  }

  watchedSince(): number {
    return this.readyAt === Infinity ? Infinity : this.since;
  }

  private endSession(clean: boolean) {
    const s = this.session;
    this.session = null;
    if (s) void this.store.sessionEnd?.(s.id, clean, this.lostAt);
  }

  /**
   * Stop for a rolling deploy: take no more work, hand every event noted so far to the store, keep the helper running until a newer process over the same
   * mounts reports ready (at most `handoverMs`), and only then end the run as clean. The newer process continues the watched time from this run's `since`, so
   * nothing it stored has to be read again. Without a newer process the run ends clean anyway: its events are all in the store.
   */
  async handover(waitMs = this.o.handoverMs ?? 6000): Promise<void> {
    this.handingOver = true;
    try {
      if (this.proc && this.readyAt !== Infinity && this.session) {
        const sess = this.session;
        for (let i = 0; this.draining && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
        await this.flush();
        const until = Date.now() + waitMs;
        while (Date.now() < until && this.session === sess) {
          const t = await this.store.sessionTick?.(sess.id, sess.hash, sess.readyAt, this.lostAt);
          if (!t || t.newer) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        // A newer run is watching now, so only what this one has not yet read from its helper can be missing: ask the helper to read what the kernel has queued
        // and wait for its answer. Without that (an old helper, a stuck pipe) the run is not reported clean.
        const synced = await this.sync(1500);
        if (this.reconcileDebounceTimer) {
          clearTimeout(this.reconcileDebounceTimer);
          this.reconcileDebounceTimer = null;
          this.mountChangePending = true;
        }
        if (this.reconcilePromise) await this.reconcilePromise;
        if (this.mountChangePending) await this.reconcileMounts(true);
        await this.flush();
        if (this.session === sess) {
          const clean = synced && !this.resume && !this.mountChangePending && !this.reconcileDebounceTimer && !this.reconciling && !this.buf.size && !this.churn.queue.size && !this.mem.size && !this.direct.size && !this.parked.size && !this.retry.length && !this.inflight && !this.draining && !this.taken.size;
          this.session = null;
          await this.store.sessionEnd?.(sess.id, clean, this.lostAt);
        }
      }
      // changes of the commit interval that is still open reach the store whatever the state of the run: the next process applies them
      if (this.buf.size || this.churn.queue.size || this.direct.size || this.mem.size || this.parked.size || this.retry.length) await this.flush().catch(() => {});
    } finally {
      this.stop();
    }
  }

  /** True when the helper has written every event the kernel had queued when this was called and `line` has seen them all. */
  private sync(timeoutMs: number): Promise<boolean> {
    const stdin = this.proc?.stdin;
    if (!stdin) return Promise.resolve(false);
    return new Promise((res) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        stdin.removeListener?.("error", broken);
        this.syncing = this.syncing.filter((f) => f !== fire);
        res(ok);
      };
      const fire = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.syncing.push(fire);
      const broken = () => done(false);
      stdin.on?.("error", broken);
      try {
        stdin.write("sync\n");
      } catch {
        done(false);
      }
    });
  }

  stop() {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    if (this.timer) {
      if (this.commitMs) clearTimeout(this.timer);
      else clearInterval(this.timer);
    }
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    if (this.reconcileDebounceTimer) clearTimeout(this.reconcileDebounceTimer);
    if (this.sessionTimer) clearInterval(this.sessionTimer);
    this.sessionTimer = null;
    this.timer = null;
    this.reconcileTimer = null;
    this.reconcileDebounceTimer = null;
    this.mountChangePending = false;
    this.buf.clear();
    this.churn.clear();
    this.chunkTouches.clear();
    this.dirtySlots.length = 0;
    this.parentCache.fill(undefined);
    this.retry = [];
    this.blocked = undefined;
    this.parked = new Set();
    this.mem.clear();
    this.proc?.kill();
    this.proc = null;
    this.readyAt = Infinity;
    if (this.o.bus) this.o.bus.ready = false;
  }

  /** One helper output line. */
  line(l: string) {
    const kind = l[0]!;
    // an entry event: KIND DIR PATH (a move: NEW<TAB>OLD)
    if (l[1] === " " && l[3] === " " && (l[2] === "d" || l[2] === "f") && "CDMWAR".includes(kind)) return void this.entry(kind, l[2] === "d", l.slice(4));
    if (l === "!overflow") return this.overflow();
    if (l === "#sync") return void this.syncing.slice().forEach((f) => f());
    if (l.startsWith("#stats ")) return void this.stats(l);
    if (l === "#mounts") return void this.scheduleReconcile();
    if (l.startsWith("#caps ")) {
      this.caps = l.slice(6);
      this.supportsUpdate = /\bupdate=1\b/.test(this.caps);
      if (/\bmounts=0\b/.test(this.caps)) this.ensureReconcileTimer();
      return;
    }
    if (l.startsWith("#ready")) {
      this.backoff = 0;
      this.readyAt = Date.now();
      this.since = this.readyAt;
      this.lostAt = 0;
      this.chain = null;
      void this.beginSession(this.readyAt);
      if (!this.store.sessionStart) this.o.onReady?.();
      this.announceReady();
      this.ensureTimer(); // drains what a previous run left pending, then stops again
      void this.reconcileMounts(); // a mount that changed before the helper began to watch the table
    }
    if (l.startsWith("c ")) {
      const host = unescapeLine(l.slice(2));
      const v = mapPath(this.o.root, host);
      if (v) {
        this.unwatched.push(v); // the mark failed: stored sizes there are never trusted past the TTL
        if (!this.unsupportedMounts.includes(v)) this.unsupportedMounts.push(v);
        this.publish({ kind: "reset", scope: "filesystem", path: v, reason: "no event covers this filesystem" });
      }
      return void this.note(`cannot watch ${host}, changes there are seen only by age and folder mtime`);
    }
    // an older helper: one line per folder
    if ((kind !== "x" && kind !== "w" && kind !== "m") || l[1] !== " ") return;
    const v = mapPath(this.o.root, unescapeLine(l.slice(2)));
    if (v && !this.schedule(v, kind === "m")) this.sizeStats.excludedEvents++;
  }

  /** One changed entry: it goes to the bus, and its folders (the one that holds it, and a folder entry itself) to the size store. */
  private entry(kind: string, dir: boolean, rest: string) {
    const tab = kind === "R" ? rest.indexOf("\t") : -1;
    const host = unescapeLine(tab >= 0 ? rest.slice(0, tab) : rest);
    const old = tab >= 0 ? mapPath(this.o.root, unescapeLine(rest.slice(tab + 1))) : null;
    const v = mapPath(this.o.root, host);
    if (kind === "R") {
      const own = (p: string | null) => !!p && !!this.o.ignorePath && this.o.ignorePath(p);
      // a move from or to a place outside what is served (or a trash store) is a create or a delete as far as this agent shows
      if (own(v) || own(old)) {
        for (const p of [v, old]) if (p && !own(p)) {
          this.publish({ kind: p === v ? "create" : "delete", dir, path: p });
          this.touch(p, dir, false);
        }
        return;
      }
      if (v && old) this.publish({ kind: "move", dir, path: v, from: old });
      else if (v) this.publish({ kind: "create", dir, path: v });
      else if (old) this.publish({ kind: "delete", dir, path: old });
      for (const p of [v, old]) if (p) this.touch(p, dir, false);
      return;
    }
    if (!v || this.o.ignorePath?.(v)) return;
    this.o.bus?.publishEntry(KIND_OF[kind as keyof typeof KIND_OF], dir, v);
    this.touch(v, dir, kind === "M");
  }

  private flushChunkTouches(now: number) {
    for (let i = 0; i < this.dirtySlots.length; i++) {
      const slot = this.dirtySlots[i]!;
      if (slot.gen !== 0) {
        this.churn.observe(slot.str, now, slot.count);
        slot.gen = 0;
      }
    }
    this.dirtySlots.length = 0;
    if (this.chunkTouches.size) {
      for (const [p, count] of this.chunkTouches) {
        this.churn.observe(p, now, count);
      }
      this.chunkTouches.clear();
    }
    this.sizeStats.collapsed = this.churn.collapsed;
    if (!(this.timer && this.timerAt <= this.churn.nextAt)) this.ensureTimer();
  }

  private touch(v: string, dir: boolean, modify: boolean) {
    const i = v.lastIndexOf("/");
    const parent = i <= 0 ? "/" : v.slice(0, i);
    // a folder inside an excluded one (or an excluded folder itself) is never handed to the size store; the event bus has already got the event
    let kept = this.schedule(parent, modify);
    if (dir && !modify) kept = this.schedule(v, false) || kept;
    if (!kept) this.sizeStats.excludedEvents++;
  }

  private publish(ev: NewEvent) {
    this.o.bus?.publish(ev);
  }

  /** The helper is ready: subscribers learn it, and, after a time without a watcher, which window may hold missed events. */
  private announceReady() {
    const bus = this.o.bus;
    if (!bus) return;
    bus.ready = true;
    bus.setUnwatched(this.unwatched);
    const now = Date.now();
    if (this.gapFrom) this.publish({ kind: "reset", scope: "node", window: { from: this.gapFrom, to: now }, reason: "the watcher was not running" });
    this.gapFrom = 0;
    this.publish({ kind: "ready", scope: "node", ...(this.unwatched.length ? { unwatched: [...this.unwatched] } : {}) });
  }

  /** The helper went away: what is held in memory about folders (the compare index, live feeds) is told at once. */
  private announceStopped(why: string) {
    const bus = this.o.bus;
    if (!bus) return;
    bus.ready = false;
    if (!this.gapFrom) this.gapFrom = Date.now();
    this.publish({ kind: "reset", scope: "node", window: { from: this.gapFrom }, reason: why });
  }

  /** `#stats events=1 hits=2 ...` */
  private stats(l: string) {
    for (const kv of l.slice(7).split(" ")) {
      const [k, v] = kv.split("=");
      if (k && v !== undefined && Number.isFinite(Number(v))) this.helperStats[k] = Number(v);
    }
  }

  /**
   * The store answers from a file again (back after an outage, or a new generation after a heal): the session of this run, if any, was in the old file
   * and its chain of epochs means nothing in the new one. A new session starts there; nothing from before now is vouched for.
   */
  storeReplaced() {
    if (this.stopped || this.readyAt === Infinity || this.handingOver) return;
    this.session = null;
    this.chain = null;
    this.lostAt = Date.now();
    this.since = Math.max(this.since, this.lostAt);
    void this.beginSession(this.readyAt);
  }

  private async beginSession(readyAt: number) {
    if (!this.store.sessionStart) return;
    const hash = createHash("sha1").update([...this.marks].sort().join("\0")).digest("hex");
    const id = await this.store.sessionStart(hash, readyAt);
    if (id === null && !this.stopped) this.o.onUnavailable?.();
    if (id !== null && !this.stopped && this.readyAt === readyAt) {
      this.session = { id, hash, readyAt };
      this.ensureSessionTimer();
      // The predecessor writes its final continuity record just before it
      // releases the lease. Read it before offering any automatic fill work.
      const run = this.session;
      await this.store.whenWriter?.().catch(() => {});
      if (this.session !== run || this.stopped) return;
      const current = await this.store.sessionTick?.(id, hash, readyAt, this.lostAt);
      if (this.session !== run || this.stopped) return;
      if (current) {
        this.since = Math.max(current.since, this.lostAt);
        this.chain = current.minEpoch;
      }
      this.o.onReady?.();
    }
  }

  /** The run's heartbeat: it runs while a session is open, and ends with it. */
  private ensureSessionTimer() {
    if (this.sessionTimer || this.stopped) return;
    this.sessionTimer = setInterval(() => {
      if (!this.session) {
        if (this.sessionTimer) clearInterval(this.sessionTimer);
        this.sessionTimer = null;
        return;
      }
      void this.sessionTick();
    }, this.o.sessionMs ?? SESSION_MS);
    this.sessionTimer.unref();
  }

  /** Once a second: the run's heartbeat, and the `since` the store lets it use now that the run before it may have ended. */
  private async sessionTick() {
    const s = this.session;
    if (this.sessionPending || !s || Date.now() - this.lastSession < (this.o.sessionMs ?? SESSION_MS) || this.handingOver) return;
    this.lastSession = Date.now();
    this.sessionPending = true;
    const t = await this.store.sessionTick?.(s.id, s.hash, s.readyAt, this.lostAt).finally(() => { this.sessionPending = false; });
    if (t && this.session === s) {
      this.since = Math.max(t.since, this.lostAt);
      this.chain = t.minEpoch;
    }
  }

  /** Events were lost: forget the pending folders and let the next read re-scan the watched trees. */
  private overflow() {
    this.lostEvents++;
    this.taken.clear();
    this.direct.clear();
    const now = Date.now();
    this.publish({ kind: "overflow", scope: "node", window: { from: this.o.bus?.lastEventAt || now, to: now }, reason: "the kernel dropped events" });
    this.since = this.lostAt = Math.max(this.since, Date.now());
    this.buf.clear();
    this.churn.clear();
    this.chunkTouches.clear();
    this.dirtySlots.length = 0;
    this.parentCache.fill(undefined);
    this.retry = [];
    this.blocked = undefined;
    this.parked = new Set();
    this.mem.clear();
    void this.store.clearPending?.();
    for (const m of this.marks) this.store.markStale(m);
    this.o.onReady?.();
  }

  /** A new cold path can advance a hot tree's deadline without polling the queue. */
  private ensureTimer() {
    if (this.stopped || this.handingOver) return;
    if (!this.commitMs) {
      this.timer ??= setInterval(() => void this.tick(), Math.max(10, Math.min(FLUSH_MS, this.settleMs))).unref();
      return;
    }
    if (this.committing) return;
    const now = Date.now();
    let at = this.churn.nextAt;
    if (this.blocked && this.store.recoveringUnderFill?.() && !this.draining && this.store.isWriter !== false) {
      at = Math.min(at, this.firstTake ? now : this.nextTakeAt);
    } else if (!this.blocked) {
      if (this.store.isWriter === false) at = Math.min(at, now + SESSION_MS);
      else if (!this.draining) {
        if ((this.store.takeDue && this.firstTake) || this.retry.length) at = Math.min(at, now);
        at = Math.min(at, this.nextTakeAt);
        if (this.mem.size) at = Math.min(at, this.mem.values().next().value!);
        if (!this.store.applyBatch && this.activeUntil >= this.lastTake && this.store.takeDue) {
          at = Math.min(at, now + Math.max(10, Math.min(FLUSH_MS, this.settleMs)));
        }
      }
    }
    if (at === Infinity || (this.timer && this.timerAt <= at)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timerAt = Infinity;
      void this.tick();
    }, Math.max(1, at - now));
    this.timer.unref();
  }

  private schedule(v: string, modify: boolean): boolean {
    if (this.excluded(v)) return false;
    // The parked take stays visible. Its re-read starts after the lock
    // releases and therefore includes all changes made while parked.
    if (this.parked.has(v)) return true;
    const now = Date.now();
    if (this.commitMs) {
      this.churn.observe(v, now);
      this.sizeStats.collapsed = this.churn.collapsed;
      if (this.timer && this.timerAt <= this.churn.nextAt) return true;
    } else {
      const cur = this.buf.get(v);
      if (cur) cur.modify &&= modify;
      else this.buf.set(v, { at: now + this.settleMs, modify });
      if (this.buf.size >= FLUSH_MAX) void this.flush();
    }
    this.ensureTimer();
    return true;
  }

  /** A clean stop checkpoints even entries whose deadline has not arrived.
   * A crash leaves an unclean watch session, which fences automatic reuse. */
  private async flush(force = true): Promise<void> {
    const now = Date.now();
    const { trees: roots, paths: due } = this.churn.take(now, force, !!this.store.applyBatch);
    // A parked direct take has no durable row yet. Save it with the open
    // window before declaring continuity, even if the scan never released.
    if (this.commitMs && this.handingOver) {
      const seen = new Set(due);
      const add = (p: string) => {
        if (!seen.has(p)) {
          seen.add(p);
          due.push(p);
        }
      };
      for (const p of this.mem.keys()) add(p);
      for (const p of this.direct) add(p);
      for (const p of this.parked) add(p);
      for (const p of this.retry) add(p);
      this.mem.clear();
      this.retry.length = 0;
    }
    if (!this.buf.size && !roots.length && !due.length) return;
    const items = this.commitMs ? due.map(path => ({ path, dueAt: now, modify: false }))
      : [...this.buf].map(([path, e]) => ({ path, dueAt: e.at, modify: e.modify }));
    this.buf.clear();
    for (const i of items) if (!i.modify && this.taken.has(i.path)) this.taken.set(i.path, true);
    this.inflight++;
    const paths = roots.concat(items.map(i => i.path));
    for (const p of paths) this.flushing.set(p, (this.flushing.get(p) ?? 0) + 1);
    try {
      if (roots.length && !await this.store.markTrees?.(roots)) {
        for (const p of roots) this.store.markStale(p);
        if (this.store.markTrees) this.lostAt = this.since = Date.now();
      }
      if (!items.length) return;
      if (this.commitMs && !this.handingOver && this.store.applyBatch) {
        // Keep the batch visible to settled() until drain takes it. Under a
        // long root lock, spill excess changes as durable invalidations.
        const spill: string[] = [];
        for (const p of due) {
          if (this.mem.has(p) || this.parked.has(p)) continue;
          if (this.mem.size + this.direct.size < this.dirtyMax) this.mem.set(p, now);
          else spill.push(p);
        }
        if (spill.length && !await this.store.markTrees?.(spill)) {
          for (const p of spill) this.store.markStale(p);
          this.lostAt = this.since = Date.now();
        }
        return;
      }
      if (this.store.notePending && (await this.store.notePending(items, this.modifyMs))) {
        if (this.handingOver) {
          for (const p of this.direct) this.taken.delete(p);
          for (const p of this.parked) this.taken.delete(p);
          this.direct.clear();
          this.parked.clear();
        }
        this.firstTake = true;
        if (!this.commitMs) this.activeUntil = Date.now() + this.modifyMs + this.settleMs;
        return;
      }
      this.keepInMemory(items);
    } finally {
      for (const p of paths) {
        const n = (this.flushing.get(p) ?? 1) - 1;
        if (n > 0) this.flushing.set(p, n);
        else this.flushing.delete(p);
      }
      this.inflight--;
      this.resume?.();
      const s = this.sizeStats;
      s.commits++;
      s.lastDirtyPaths = paths.length;
      s.dirtyPaths += paths.length;
      s.commitSeconds += (Date.now() - now) / 1000;
    }
  }

  private keepInMemory(items: { path: string; dueAt: number; modify: boolean }[]) {
    for (const i of items) {
      const at = i.modify ? Math.max(i.dueAt, (this.lastRun.get(i.path) ?? 0) + this.modifyMs) : i.dueAt;
      const cur = this.mem.get(i.path);
      if (cur !== undefined && cur <= at) continue;
      if (cur === undefined && this.mem.size >= (this.o.maxPending ?? 50_000)) {
        this.note("too many changed folders pending, treating it as an overflow");
        this.since = this.lostAt = Math.max(this.since, Date.now());
        this.mem.clear();
        for (const m of this.marks) this.store.markStale(m);
        return;
      }
      this.mem.set(i.path, at);
    }
  }

  private async tick() {
    if (!this.committing && !this.handingOver) await this.commit(false);
    if (!this.commitMs && this.timer && this.idle()) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Nothing waits: no event is buffered, in flight or held, and the store has been read once since its last due time. */
  private idle(): boolean {
    if (this.blocked && !this.buf.size && !this.churn.queue.size && !this.inflight)
      return !this.store.recoveringUnderFill?.() || (!this.firstTake && this.nextTakeAt === Infinity);
    if (this.buf.size || this.churn.queue.size || this.mem.size || this.inflight || this.draining || this.taken.size > this.parked.size || this.flushing.size) return false;
    if (this.store.isWriter === false) return false; // a standby has nothing to apply, but it must take over rows when it gets the lease
    if (this.nextTakeAt !== Infinity) return false;
    if (Date.now() <= this.activeUntil) return false;
    return !this.store.takeDue || (!this.firstTake && this.lastTake > this.activeUntil);
  }

  /** Write the folders that changed since the last commit to the store and re-read them, once. */
  private async commit(force = true) {
    const t0 = Date.now();
    this.committing = true;
    try {
      await this.flush(force);
      await this.drain();
    } finally {
      this.committing = false;
      this.churn.feedback(Date.now(), Date.now() - t0);
      if (this.commitMs && !this.idle()) this.ensureTimer();
    }
  }

  /** The re-reads ended (or failed): modifyMs counts from their end, not from when the folders were taken. One write per batch. */
  private async ran(ends: [string, number][], direct?: ReadonlySet<string>) {
    const runs = ends.filter(([path]) => !(direct ? direct.has(path) : this.direct.has(path))).map(([path, endedAt]) => ({ path, endedAt, hold: !this.taken.get(path) }));
    for (const [v] of ends) {
      this.direct.delete(v);
      this.taken.delete(v);
    }
    for (const { path, endedAt, hold } of runs) {
      if (this.lastRun.has(path)) {
        this.lastRun.delete(path);
        this.lastRun.set(path, endedAt);
      }
      const at = this.mem.get(path);
      if (at !== undefined && hold) {
        this.mem.delete(path);
        this.mem.set(path, Math.max(at, endedAt + this.modifyMs));
      }
    }
    try {
      if (runs.length) await this.store.noteRan?.(runs, this.modifyMs);
    } catch {
      /* the rows keep the take time */
    }
  }

  /** Folders that were busy (an overlapping walk holds the lock): due again after RETRY_MS, on disk when possible, else in memory. */
  private async retryLater(paths: string[]) {
    const dueAt = Date.now() + RETRY_MS;
    const items = paths.map((path) => ({ path, dueAt, modify: false }));
    try {
      if (this.store.notePending && (await this.store.notePending(items, this.modifyMs))) return void (this.activeUntil = Math.max(this.activeUntil, dueAt + this.modifyMs + this.settleMs));
    } catch {
      /* in memory below */
    }
    this.keepInMemory(items);
  }

  pressure() {
    return { hot: this.churn.count, depth: this.buf.size + this.churn.queue.size + this.mem.size,
      interval: this.churn.interval, deferred: this.parked.size, retries: this.retries };
  }

  private park(holder: Promise<void>, paths: string[]) {
    const parked = this.parked;
    for (const p of paths) {
      parked.add(p);
      this.mem.delete(p);
    }
    // A root walk blocks all changes. With a narrower lock keep draining
    // unrelated folders until the in-memory budget is full.
    if (!paths.length || parked.size >= this.dirtyMax) this.blocked = holder;
    void holder.then(() => {
      if (this.parked !== parked || this.stopped || this.handingOver) return;
      if (this.blocked === holder) {
        this.blocked = undefined;
        this.firstTake = true;
      }
      for (const p of paths) parked.delete(p);
      this.retry.push(...paths);
      this.retries += paths.length;
      this.ensureTimer();
      if (!this.committing) void this.drain();
    });
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (!this.stopped && !this.handingOver && this.store.isWriter !== false) {
        const now = Date.now();
        const blocker = this.blocked ?? this.store.watchBlocker?.();
        if (blocker && !this.blocked) this.park(blocker, []);
        if (blocker && (!this.commitMs || !this.store.recoveringUnderFill?.())) break;
        let batch: string[] | null = blocker ? [] : this.retry.splice(0, DRAIN_BATCH);
        const legacy = !this.commitMs || !this.store.applyBatch;
        const poll = legacy && (now <= this.activeUntil || this.lastTake <= this.activeUntil || now - this.lastTake >= this.modifyMs);
        if (!batch.length && this.store.takeDue && (this.firstTake || now >= this.nextTakeAt || poll)) {
          // the periodic read catches a row that fell due after activeUntil (a modify row waits for last_run + modifyMs, an event loop stall can skip its window)
          this.firstTake = false;
          this.lastTake = now;
          this.nextTakeAt = Infinity;
          batch = await this.store.takeDue(now, DRAIN_BATCH, {
            modifyMs: this.modifyMs, settleMs: this.settleMs, adaptive: !!this.commitMs, recoveryOnly: !!blocker,
            commitMs: this.commitMs, dirtyMax: this.dirtyMax, wakeAt: at => { this.nextTakeAt = at; },
          });
          // An inherited take also covers any change waiting for its first read.
          if (this.commitMs && this.store.applyBatch && batch) for (const p of batch) this.mem.delete(p);
          if (batch?.length === DRAIN_BATCH) this.firstTake = true;
          if (batch === null) {
            // the store marked just those folders stale (nothing was lost, only not applied): the watched trees stay trusted
            this.note("changed folders are too far behind, marking them stale to be re-read on access");
            batch = [];
          }
        }
        if (blocker) break; // at most one recovery page, leave live changes parked
        if (!batch.length && this.mem.size) {
          for (const [p, at] of this.mem) {
            if (at <= now && !this.parked.has(p)) batch.push(p);
            if (batch.length === DRAIN_BATCH) break;
          }
          for (const p of batch) {
            this.mem.delete(p);
            if (this.commitMs && this.store.applyBatch) {
              this.direct.add(p);
              continue;
            }
            this.lastRun.delete(p);
            this.lastRun.set(p, now);
          }
          // insertion order = age order: drop the old ones from the front, stop at the first young one
          for (const [k, t] of this.lastRun) {
            if (now - t <= this.modifyMs) break;
            this.lastRun.delete(k);
          }
        }
        if (!batch.length) break;
        for (const v of batch) if (!this.taken.has(v)) this.taken.set(v, false);
        const ends: [string, number][] = [];
        // Keep the take until the conflicting lock is released. No
        // pending rewrite, polling read or individual apply while it is held.
        const stopping = () => this.stopped || this.handingOver || this.store.isWriter === false;
        if (this.store.applyBatch) {
          const directBatch = new Set(batch.filter(v => this.direct.has(v)));
          const result = await this.store.applyBatch(batch, stopping).catch(() => undefined);
          const parked = [...(result?.busy ?? [])];
          const incomplete = batch.filter(v => !result?.done.has(v) && !result?.busy.has(v));
          if (incomplete.length && !await this.store.markDirty?.(incomplete)) {
            for (const v of incomplete) this.store.markStale(v);
          }
          const ended = Date.now();
          await this.ran(batch.filter(v => !result?.busy.has(v)).map(v => [v, ended]), directBatch);
          if (parked.length && !stopping()) {
            // A lock can be released between the failed tryLock and
            // subscription. Yield once in that case and retry the exact take.
            this.park(this.store.watchBlocker?.(parked) ?? new Promise<void>(r => setImmediate(r)), parked);
            if (this.blocked) break;
          }
          continue;
        }
        // Single-folder sinks (no batch or lock notification interface).
        const busy: string[] = [];
        let yieldAt = Date.now() + 15;
        for (const v of batch) {
          if (stopping()) break;
          try {
            if ((await this.store.applyChanged(v, undefined, { wait: false })) === false) busy.push(v);
          } catch {
            // Keep a failed re-read visible until a walk can repair it.
            if (!(await this.store.markDirty?.([v]))) busy.push(v);
          }
          const t = Date.now();
          ends.push([v, t]);
          if (t >= yieldAt) {
            await new Promise<void>((r) => setImmediate(r));
            yieldAt = Date.now() + 15;
          }
        }
        // taken and not applied (the process is stopping): dirty, so the next process re-reads them
        const applied = new Set(ends.map(([v]) => v));
        const rest = batch.filter((v) => !applied.has(v));
        if (rest.length) {
          if (!(await this.store.markDirty?.(rest))) for (const v of rest) this.store.markStale(v);
          for (const v of rest) this.taken.delete(v);
        }
        await this.ran(ends); // before the next take, so a row noted during the batch is held until modifyMs after its folder's end
        if (busy.length) await this.retryLater(busy); // after `ran`: that makes the rows idle, this gives them their new due time
        if (this.store.takeDue) this.activeUntil = Math.max(this.activeUntil, Date.now() + this.modifyMs + this.settleMs); // rows may remain after a slow batch
      }
    } finally {
      this.draining = false;
      if (this.commitMs && !this.idle()) this.ensureTimer();
    }
  }
}
