import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Target } from "./hub.ts";
import type { JobRow } from "./job-store.ts";
import type { HubJobStore } from "./hub-store/jobs.ts";
import { ChildListError, listChildren } from "./child-list.ts";
import { asOwner, ownerFrom, seesJob } from "./auth/job-owner.ts";
import type { Identity } from "./auth/identity.ts";
import { SqliteWriteUnavailable, type SqliteOperation, type SqliteStoreAccess } from "./hub-store/sqlite-fence.ts";

/**
 * Hub-side queue for bulk file operations (copy, move, trash, delete, folder-diff sync).
 * Jobs live in hub memory, so they keep running when the browser closes. Each job
 * processes its items one after another; files between nodes or network sources are
 * streamed through the hub with byte counting, pause and cancel.
 */

export type ConflictPolicy = "ask" | "skip" | "overwrite" | "rename";
export type Choice = "skip" | "overwrite" | "rename";
export interface Loc {
  node: string;
  path: string;
}
export type SyncStep =
  | { kind: "mkdir"; node: string; path: string }
  | { kind: "trash"; node: string; path: string }
  | { kind: "copy"; src: Loc; dst: { node: string; dir: string }; bytes?: number };
export type OpSpec =
  | { op: "copy" | "move"; items: Loc[]; dst: { node: string; dir: string }; conflict: ConflictPolicy; preserveTimes?: boolean }
  | { op: "trash" | "delete"; items: Loc[] }
  | { op: "sync"; steps: SyncStep[]; title?: string };

export type OpState = "queued" | "running" | "paused" | "waiting" | "done" | "failed" | "canceled";
export type ItemState = "pending" | "running" | "done" | "skipped" | "failed";

export interface ItemView {
  label: string;
  state: ItemState;
  bytes: number;
  size: number;
  note?: string;
  error?: string;
}
export interface PendingConflict {
  /** the destination that is in the way, as node:path */
  target: string;
  name: string;
  srcType: string;
  dstType: string;
  srcSize: number;
  dstSize: number;
}
export interface OpView {
  id: string;
  kind: "ops";
  op: OpSpec["op"];
  nodes?: string[];
  title: string;
  state: OpState;
  conflictPolicy?: ConflictPolicy;
  progress: { bytes: number; totalBytes: number; entries: number; totalEntries: number; current: string };
  /** bytes per second, smoothed */
  speed: number;
  counts: { total: number; done: number; skipped: number; failed: number };
  conflict?: PendingConflict;
  items?: ItemView[];
  itemsTruncated?: boolean;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

class FencedUpload extends Error {
  constructor() {
    super("Storage cutover stopped the paused upload. Retry after cutover.");
  }
}

export class OpError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}
class Aborted extends Error {
  constructor() {
    super("canceled");
  }
}

interface TreeRes {
  errors: number;
  skipped: number;
  firstError?: string;
}

interface StatLite {
  type: string;
  size?: number;
  mtime?: number;
  /** a link: whether it points at a folder, and whether it points at nothing */
  linkDir?: boolean;
  broken?: boolean;
  /** a link chosen by name, followed to what it points at */
  viaLink?: boolean;
}

interface Job {
  id: string;
  spec: OpSpec;
  nodes: string[];
  /** the account that started the job, as it was then (with auth off, none); every step runs as it */
  user?: Identity;
  title: string;
  state: "queued" | "running" | "done" | "failed" | "canceled";
  paused: boolean;
  waiting?: { conflict: PendingConflict; resolve: (c: { action: Choice; all: boolean }) => void };
  policy: ConflictPolicy;
  progress: OpView["progress"];
  speed: number;
  items: ItemView[];
  counts: OpView["counts"];
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  abort: AbortController;
  gate?: { promise: Promise<void>; open: () => void };
  /** a pause happened during the current file, so one failure is retried */
  pausedDuring: boolean;
  /** another hub took the job over: stop at the next checkpoint and write nothing */
  lost?: boolean;
  /** the last write was skipped or coalesced; the tick writes it */
  dirty?: boolean;
  savedAt: number;
  /** this job counts against the concurrency limit */
  holdsSlot?: boolean;
  /** the job has ended: it never takes a slot again */
  closed?: boolean;
  slotWait?: Promise<void>;
  /** copy/move totals are known (a resumed job must not count them twice) */
  scanned?: boolean;
  /** items taken over mid-flight and retried: a 404 then means the earlier attempt succeeded */
  retried: Set<number>;
  /** was asking about a conflict when it was interrupted */
  wasWaiting?: boolean;
  /** the spec is in the store */
  specStored?: boolean;
  operation?: SqliteOperation;
  uploading?: boolean;
  fencePaused?: boolean;
}

/**
 * What a hub needs to carry on a job. The spec (node names and paths only, never credentials) is written once, to the row's
 * params. Everything that changes lives in the view column as `_p`, kept small: a state letter per item, bytes of done items,
 * and the rare note or error.
 */
interface Persisted {
  /** one letter per item: p pending, r running, d done, s skipped, f failed */
  c: string;
  /** bytes per item, up to the last non-zero one */
  b: number[];
  x: Record<number, { n?: string; e?: string }>;
  policy: ConflictPolicy;
  paused: boolean;
  scanned: boolean;
  waiting: boolean;
  progress: OpView["progress"];
}

const SCOPE = "ops";
const FINISHED_ITEMS = 200; // finished jobs keep only this many items, so 50 of them fit a small volume
const clip = (s: string | undefined) => (s && s.length > 300 ? s.slice(0, 300) : s);
/** Drop credentials from a URL (user:pass@host) in text that is stored. */
const scrub = (s: string) => s.replace(/(\/\/)[^/@\s"\\]+@/g, "$1");
const CODE = { pending: "p", running: "r", done: "d", skipped: "s", failed: "f" } as const;
const STATE = { p: "pending", r: "running", d: "done", s: "skipped", f: "failed" } as const;
/** Live jobs together keep at most this much spec in the store, which a small volume shares with the vault. */
const MAX_PARAMS_BYTES = 8 * 1024 * 1024;
const live = (s: string) => s === "queued" || s === "running";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The longest that a request or a tick waits for the shared store to load. A store that does not answer cannot hold them. */
const READ_LIMIT_MS = 3000;
/** Wait for `p`, but not longer than `ms`. The work itself goes on (the store has its own limit). */
const within = <T>(p: Promise<T> | undefined, ms: number): Promise<T | undefined> => {
  if (!p) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the shared store did not answer in time")), ms); timer.unref(); });
  p.catch(() => undefined);
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};
const INTERRUPTED = "Interrupted by a restart; the destination may be incomplete";

function itemsOf(spec: OpSpec): ItemView[] {
  return spec.op === "sync"
    ? spec.steps.map((s) => ({
        label: s.kind === "copy" ? `copy ${s.src.node}:${s.src.path} -> ${s.dst.node}:${s.dst.dir}` : `${s.kind} ${s.node}:${s.path}`,
        state: "pending" as const,
        bytes: 0,
        size: s.kind === "copy" ? (s.bytes ?? 0) : 0,
      }))
    : spec.items.map((i) => ({ label: `${i.node}:${i.path}`, state: "pending" as const, bytes: 0, size: 0 }));
}

const q = encodeURIComponent;
const joinP = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
const MAX_ITEMS_VIEW = 2000;

/** "name (1).ext", "name (2).ext", ... first that is not in `taken`. */
export function freeName(name: string, taken: (n: string) => boolean | Promise<boolean>): Promise<string> {
  const dot = name.lastIndexOf(".");
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  return (async () => {
    for (let i = 1; i < 10000; i++) {
      const cand = `${base} (${i})${ext}`;
      if (!(await taken(cand))) return cand;
    }
    throw new OpError(409, "cannot find a free name");
  })();
}

export interface OpQueueDeps {
  agents: Map<string, Target>;
  isSource: (node: string) => boolean;
  concurrency?: number;
  keep?: number;
  /** a store shared with the other hub pod of a rollout: jobs survive a restart. leaseMs: how long a silent owner keeps its jobs */
  shared?: { store: HubJobStore; leaseMs?: number; tickMs?: number };
  access?: SqliteStoreAccess;
}

export class OpQueue {
  private jobs = new Map<string, Job>();
  /** jobs that hold a slot: running and moving, not paused and not waiting for an answer */
  private running = 0;
  private readonly executions = new Set<Promise<void>>();
  private slotWaiters: { job: Job; wake: () => void }[] = [];
  private readonly me = randomUUID();
  private stopping = false;
  /** cancel flags the shared store could not take (busy): each tick writes them again until it can, or the row has ended */
  private pendingCancels = new Set<string>();
  constructor(private d: OpQueueDeps) {
    // one unref'd timer while there is work: heartbeat, progress snapshot, foreign requests, adoption of jobs whose owner went silent (see `arm`)
    this.arm();
    this.unwatch = d.shared?.store.watch(() => this.arm());
  }
  private unwatch?: () => void;
  private beatTimer?: ReturnType<typeof setInterval>;

  /** Start the shared-store tick. It stops itself when this process has no job and the store holds no live row (`working`), and the next job starts it again. */
  private arm() {
    const sh = this.d.shared;
    if ((!sh && !this.d.access) || this.beatTimer || this.stopping) return;
    this.beatTimer = setInterval(() => {
      void Promise.resolve(this.tick()).catch(() => undefined);
      if (this.working()) return;
      clearInterval(this.beatTimer);
      this.beatTimer = undefined;
    }, sh?.tickMs ?? 1000);
    this.beatTimer.unref();
  }

  /** True while a job is live here, a write or a cancel waits for the store, or the store holds a live row (a peer's job may need adopting). */
  private working(): boolean {
    if (this.pendingCancels.size) return true;
    for (const j of this.jobs.values()) if (live(j.state) || j.dirty) return true;
    return (this.d.shared?.store.liveCount(SCOPE) ?? 0) !== 0;
  }

  create(spec: OpSpec, owner?: Identity): OpView {
    const job = this.build(spec, randomUUID(), Date.now());
    job.user = owner;
    this.jobs.set(job.id, job);
    try {
      if (!this.writable()) throw new SqliteWriteUnavailable();
      this.save(job, true, true);
    } catch (error) {
      this.jobs.delete(job.id);
      throw error;
    }
    this.arm();
    this.prune();
    this.pump();
    return this.view(job, false);
  }

  private build(spec: OpSpec, id: string, createdAt: number): Job {
    const nodes = new Set<string>();
    if (spec.op === "sync") {
      for (const step of spec.steps) {
        if (step.kind === "copy") { nodes.add(step.src.node); nodes.add(step.dst.node); }
        else nodes.add(step.node);
      }
    } else {
      for (const item of spec.items) nodes.add(item.node);
      if (spec.op === "copy" || spec.op === "move") nodes.add(spec.dst.node);
    }
    const items = itemsOf(spec);
    return {
      id,
      spec,
      nodes: [...nodes],
      title: titleOf(spec),
      state: "queued",
      paused: false,
      policy: spec.op === "copy" || spec.op === "move" ? spec.conflict : "overwrite",
      progress: { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" },
      speed: 0,
      items,
      counts: { total: items.length, done: 0, skipped: 0, failed: 0 },
      createdAt,
      abort: new AbortController(),
      pausedDuring: false,
      savedAt: 0,
      retried: new Set(),
    };
  }

  private view(j: Job, withItems: boolean): OpView {
    let state: OpState = j.state;
    if (j.fencePaused && live(j.state)) state = "paused";
    else if (j.state === "running" && j.waiting) state = "waiting";
    else if (j.paused && live(j.state)) state = "paused";
    const v: OpView = {
      id: j.id,
      kind: "ops",
      op: j.spec.op,
      nodes: j.nodes,
      title: j.title,
      state,
      progress: { ...j.progress },
      speed: Math.round(j.speed),
      counts: { ...j.counts },
      createdAt: j.createdAt,
    };
    if (j.spec.op === "copy" || j.spec.op === "move") v.conflictPolicy = j.policy;
    if (j.waiting) v.conflict = j.waiting.conflict;
    if (j.error) v.error = j.error;
    if (j.startedAt) v.startedAt = j.startedAt;
    if (j.finishedAt) v.finishedAt = j.finishedAt;
    if (withItems) {
      v.items = j.items.slice(0, MAX_ITEMS_VIEW).map((i) => ({ ...i }));
      if (j.items.length > MAX_ITEMS_VIEW) v.itemsTruncated = true;
    }
    return v;
  }

  /** Jobs `who` may see (with no caller, every job). */
  list(who?: Identity): OpView[] {
    const own = [...this.jobs.values()].filter((j) => seesJob(who, j.user)).map((j) => this.view(j, false));
    const other = (this.d.shared?.store.list(SCOPE) ?? []).filter((r) => !this.jobs.has(r.id) && seesJob(who, ownerFrom(r.user))).map((r) => this.rowView(r));
    return [...own, ...other].sort((a, b) => b.createdAt - a.createdAt);
  }
  /** Whether `who` may see the job; an unknown id counts as visible, so the route itself answers "not found". */
  visible(id: string, who: Identity | undefined): boolean {
    if (!who) return true;
    const j = this.jobs.get(id);
    if (j) return seesJob(who, j.user);
    const r = this.d.shared?.store.get(id, SCOPE);
    return !r || seesJob(who, ownerFrom(r.user));
  }

  get(id: string): OpView | undefined {
    const j = this.jobs.get(id);
    if (j) return this.view(j, true);
    const r = this.d.shared?.store.get(id, SCOPE);
    if (!r) return undefined;
    const v = this.rowView(r);
    const p = (JSON.parse(r.view) as { _p?: Persisted })._p;
    if (r.params && p) {
      try {
        const spec = (JSON.parse(r.params) as { spec: OpSpec }).spec;
        v.items = itemsOf(spec).slice(0, MAX_ITEMS_VIEW).map((it, i) => ({ ...it, ...this.itemOf(p, i) }));
        if (p.c.length > MAX_ITEMS_VIEW) v.itemsTruncated = true;
      } catch {
        /* the summary is enough */
      }
    }
    return v;
  }

  private rowView(r: JobRow): OpView {
    const { _p, ...v } = JSON.parse(r.view) as OpView & { _p?: Persisted };
    return v;
  }

  private itemOf(p: Persisted, i: number): Pick<ItemView, "state" | "bytes" | "note" | "error"> {
    return { state: STATE[p.c[i] as keyof typeof STATE] ?? "pending", bytes: p.b[i] ?? 0, note: p.x[i]?.n, error: p.x[i]?.e };
  }

  /** A job another hub runs: ask its owner (flag read at its next tick) and show the row as it is. */
  private foreign(id: string, flag?: 1 | 2 | 3): OpView | undefined {
    const sh = this.d.shared;
    const r = sh?.store.get(id, SCOPE);
    if (!sh || !r) return undefined;
    if (flag && live(r.state)) flag === 1 ? sh.store.setCancel(id, SCOPE) : sh.store.setFlag(id, SCOPE, flag);
    return this.get(id);
  }

  cancel(id: string): OpView | undefined {
    const j = this.jobs.get(id);
    if (!j) return this.foreign(id, 1);
    if (j.state === "queued") {
      j.state = "canceled";
      j.finishedAt = Date.now();
      this.save(j);
    } else if (j.state === "running") {
      j.abort.abort();
      j.gate?.open();
    }
    return this.view(j, false);
  }

  /**
   * Cancels every live job of the account `kind:name` (queued, running, paused or waiting for an answer): the account changed, so its
   * jobs must not carry on as it was. A live row another hub holds in the shared store gets the cancel flag (its holder cancels it at its
   * next tick; a hub that adopts it instead finds the flag first). Returns how many jobs were cancelled or flagged.
   */
  cancelOwner(kind: "sys" | "virt", name: string): number {
    const mine = (u: Identity | undefined) => !!u && u.kind === kind && u.name === name;
    let count = 0;
    for (const j of [...this.jobs.values()]) {
      if (!live(j.state) || j.lost || !mine(j.user)) continue;
      this.cancel(j.id);
      count++;
    }
    const sh = this.d.shared;
    for (const r of sh?.store.list(SCOPE) ?? []) {
      if (this.jobs.has(r.id) || !live(r.state) || !mine(ownerFrom(r.user))) continue;
      count++;
      if (sh!.store.flagCancel(r.id, SCOPE) !== "busy") continue;
      if (this.pendingCancels.size === 0) console.error(`jobs: the job store was busy; the cancel of job ${r.id} is written at a later tick`);
      this.pendingCancels.add(r.id);
    }
    return count;
  }

  /** Writes the cancel flags the store was too busy to take; one this hub holds by now is cancelled here, one that has ended is dropped. */
  private retryCancels(sh: NonNullable<OpQueueDeps["shared"]>) {
    for (const id of [...this.pendingCancels]) {
      if (this.jobs.has(id)) this.cancel(id);
      else if (sh.store.flagCancel(id, SCOPE) === "busy") continue;
      this.pendingCancels.delete(id);
    }
  }

  pause(id: string): OpView | undefined {
    const j = this.jobs.get(id);
    if (!j) return this.foreign(id, 2);
    if ((j.state === "queued" || j.state === "running") && !j.paused) {
      this.hold(j);
      this.save(j);
    }
    return this.view(j, false);
  }

  private hold(j: Job) {
    j.paused = true;
    if (j.state === "running") j.pausedDuring = true;
    let open!: () => void;
    const promise = new Promise<void>((r) => (open = r));
    j.gate = { promise, open };
  }

  resume(id: string): OpView | undefined {
    const j = this.jobs.get(id);
    if (!j) return this.foreign(id, 3);
    if (j.paused) {
      j.paused = false;
      j.gate?.open();
      j.gate = undefined;
      this.save(j);
      this.pump();
    }
    return this.view(j, false);
  }

  /** Answer a pending conflict question. `all` applies the answer to the rest of the job. */
  resolve(id: string, action: Choice, all: boolean): OpView | undefined | "none" | "moving" {
    const j = this.jobs.get(id);
    if (!j) return this.d.shared?.store.get(id, SCOPE) ? "moving" : undefined; // the other hub asked; it is being handed over
    if (!j.waiting) return "none";
    j.waiting.resolve({ action, all });
    return this.view(j, false);
  }

  dismiss(id: string): boolean {
    const j = this.jobs.get(id);
    const sh = this.d.shared;
    if (!j) {
      const r = sh?.store.get(id, SCOPE);
      if (!sh || !r || live(r.state)) return false;
      sh.store.delete(id, SCOPE);
      return true;
    }
    if (j.state === "queued" || j.state === "running") return false;
    sh?.store.delete(id, SCOPE);
    return this.jobs.delete(id);
  }

  private prune() {
    const keep = this.d.keep ?? 50;
    const finished = [...this.jobs.values()].filter((j) => j.finishedAt).sort((a, b) => a.finishedAt! - b.finishedAt!);
    for (const j of finished.slice(0, Math.max(0, finished.length - keep))) this.jobs.delete(j.id);
    this.d.shared?.store.prune(SCOPE, keep, Date.now());
  }

  // ---------------------------------------------------------------- persistence

  private snapshot(j: Job): OpView {
    const v = this.view(j, false);
    if (j.finishedAt) {
      v.items = j.items.slice(0, FINISHED_ITEMS).map((i) => ({ ...i }));
      if (j.items.length > FINISHED_ITEMS) v.itemsTruncated = true;
    }
    return v;
  }

  /** The view column: the snapshot, plus for a live job the compact state a new owner needs. Credentials in URLs are scrubbed. */
  private stored(j: Job): string {
    const v: OpView & { _p?: Persisted } = this.snapshot(j);
    if (!j.finishedAt) {
      const x: Persisted["x"] = {};
      let last = -1;
      const b = j.items.map((i, n) => {
        if (i.note || i.error) x[n] = { n: clip(i.note), e: clip(i.error) };
        if (i.bytes) last = n;
        return i.bytes;
      });
      v._p = { c: j.items.map((i) => CODE[i.state]).join(""), b: b.slice(0, last + 1), x, policy: j.policy, paused: j.paused, scanned: !!j.scanned, waiting: !!j.waiting || !!j.wasWaiting, progress: j.progress };
    }
    return scrub(JSON.stringify(v));
  }

  /** Write the job through. Per-item updates (force=false) of a big job are coalesced to one write per 250 ms; the tick flushes the rest. */
  private save(j: Job, force = true, reportFence = false): boolean {
    const sh = this.d.shared;
    if (!sh || j.lost) return true;
    this.arm();
    const now = Date.now();
    if (!force && j.items.length > FINISHED_ITEMS && now - j.savedAt < 250) {
      j.dirty = true;
      return false;
    }
    j.savedAt = now;
    const fin = j.finishedAt !== undefined;
    let params: string | null = null; // null: keep what the row has
    if (fin) params = "";
    else if (!j.specStored) {
      const spec = JSON.stringify({ spec: j.spec });
      // over the cap the job is stored without its spec: it shows up, but a restart fails it instead of resuming it
      params = sh.store.paramsBytes(SCOPE) + spec.length > MAX_PARAMS_BYTES ? null : spec;
    }
    let ok: boolean;
    try {
      ok = sh.store.put({
        id: j.id, scope: SCOPE, kind: "ops", title: j.title, params, view: this.stored(j),
        state: j.state, owner: this.me, beat: now, created_at: j.createdAt, finished_at: j.finishedAt ?? null,
        user: j.user ? JSON.stringify(j.user) : null,
      });
    } catch (error) {
      if (!(error instanceof SqliteWriteUnavailable) || reportFence) throw error;
      j.dirty = true;
      return false;
    }
    if (ok && !fin && params !== null) j.specStored = true;
    j.dirty = !ok;
    const row = ok ? undefined : sh.store.get(j.id, SCOPE);
    if (row && row.owner !== this.me) this.drop(j);
    return ok;
  }

  /** Another hub owns the job now: forget it here (the running code stops at its next checkpoint). */
  private drop(j: Job) {
    j.lost = true;
    this.jobs.delete(j.id);
  }

  /**
   * Load the shared state before a read, unless it is newer than `maxAgeMs`. A store in a file has nothing to load. A database that fails or
   * does not answer within `limitMs` leaves the last state. True when the state is current, or when the store has nothing to load.
   */
  async fresh(maxAgeMs = 0, limitMs = READ_LIMIT_MS): Promise<boolean> {
    try {
      await within(this.d.shared?.store.refresh?.(maxAgeMs), limitMs);
      return true;
    } catch {
      return false; // the last known state is shown
    }
  }

  /** Whether this hub holds a copy of the shared state to answer from (a store in a file always does). */
  hasCopy(): boolean {
    const sh = this.d.shared;
    return !sh || sh.store.liveCount(SCOPE) >= 0;
  }

  /** False when this hub cannot renew the lease of the job any longer: another hub may own it, so it sends no request for it. */
  private leaseOk(j: Job): boolean {
    return this.d.shared?.store.leaseHeld?.(j.id) !== false;
  }

  /** Stop each live job whose lease is over, at once. Another hub may adopt it. The other jobs of this hub go on. */
  private stopStale(store: HubJobStore) {
    for (const j of [...this.jobs.values()]) {
      if (!live(j.state) || j.lost || store.leaseHeld?.(j.id) !== false) continue;
      this.drop(j);
      j.abort.abort();
      j.gate?.open();
    }
  }

  /**
   * Wait until the shared store holds every queued write, before an item does work that cannot be undone. A hub that takes the work up
   * again after a crash must find the "running" mark, or it copies the item twice. A queue in a file has written it already.
   */
  private async durable(j: Job) {
    const store = this.d.shared?.store;
    if (!store?.settle) return;
    while (!(await store.settle())) {
      this.stopStale(store);
      if (j.abort.signal.aborted || j.lost || this.stopping) throw new Aborted();
      await sleep(this.d.shared?.tickMs ? Math.min(250, this.d.shared.tickMs) : 250);
    }
    // a settle that wrote nothing for this job (the store refused its write) must not pass: the job may be another hub's now
    this.stopStale(store);
    if (j.abort.signal.aborted || j.lost || this.stopping) throw new Aborted();
  }

  /** Whether this hub knows the job, as its own or as a row of the shared store. */
  has(id: string): boolean {
    return this.jobs.has(id) || !!this.d.shared?.store.get(id, SCOPE);
  }

  private ticking?: Promise<void>;

  /**
   * One heartbeat round. A busy database only skips it; nothing here waits. A store that has to be read first (Postgres) returns a promise
   * that ends with the round, and one round runs at a time.
   */
  tick(): void | Promise<void> {
    if (this.stopping) return;
    if (!this.writable()) {
      // a closed gate stops the renewals, so the lease check must still run
      if (this.d.shared) this.stopStale(this.d.shared.store);
      for (const j of this.jobs.values()) {
        if (!j.paused || !j.uploading || !j.operation || j.abort.signal.aborted) continue;
        j.abort.abort(new FencedUpload());
        j.gate?.open();
      }
      return;
    }
    const sh = this.d.shared;
    if (!sh) return;
    const store = sh.store;
    if (!store.refresh) return this.round(sh);
    // A hub that cannot renew its lease must stop at once: another hub may own its jobs by now, and none may run twice.
    // This runs on every tick, also while an earlier round still waits for a database that does not answer.
    this.stopStale(store);
    return (this.ticking ??= (async () => {
      try {
        await within(store.refresh!(), READ_LIMIT_MS);
        this.stopStale(store);
        if (!this.stopping) await this.round(sh);
      } catch {
        /* try again next tick */
      } finally {
        this.ticking = undefined;
      }
    })());
  }

  private round(sh: NonNullable<OpQueueDeps["shared"]>): void | Promise<void> {
    const claims: Promise<void>[] = [];
    try {
      if (this.pendingCancels.size > 0) this.retryCancels(sh);
      const now = Date.now();
      const all = [...this.jobs.values()];
      for (const j of all) if (j.dirty) this.save(j);
      const mine = all.filter((j) => live(j.state) && !j.lost);
      const lost = sh.store.beatAll(this.me, mine.map((j) => ({ id: j.id, view: this.stored(j) })), now);
      if (!lost) return; // busy: skip the whole round
      for (const id of lost) {
        const j = this.jobs.get(id)!;
        const r = sh.store.get(id, SCOPE);
        if (!r) this.save(j); // the first write was skipped
        else if (r.owner !== this.me) this.drop(j);
      }
      for (const id of sh.store.canceled(this.me)) this.cancel(id);
      for (const f of sh.store.flagged(this.me)) {
        if (f.cancel === 2) this.pause(f.id);
        else this.resume(f.id);
        sh.store.clearFlag(f.id, f.cancel);
      }
      for (const r of sh.store.orphans(SCOPE, this.me, now - (sh.leaseMs ?? 30_000))) {
        if (this.jobs.has(r.id)) continue;
        const won = sh.store.claim(r.id, r.owner, r.beat, this.me, now);
        if (typeof won === "boolean") {
          if (won) this.adopt(r);
        } else claims.push(won.then((ok) => void (ok && !this.stopping && this.adopt(r)), () => undefined));
      }
      this.pump();
    } catch {
      /* try again next tick */
    }
    if (claims.length) return Promise.all(claims).then(() => this.pump());
  }

  /**
   * Carry on a job whose owner is gone. Finished items are skipped by the loops. The item that was in flight: a copy/move is
   * marked failed (a half-written destination, never retried), anything else is retried (a 404 then counts as done).
   */
  private adopt(listed: JobRow) {
    const sh = this.d.shared!;
    // the claim set the copy to the row that it took; `listed` is older (read before the claim)
    const r = sh.store.get(listed.id, SCOPE) ?? listed;
    try {
      if (!r.params) throw new Error("not resumable");
      const spec = (JSON.parse(r.params) as { spec: OpSpec }).spec;
      const v = JSON.parse(r.view) as OpView & { _p: Persisted };
      const p = v._p;
      const j = this.build(spec, r.id, r.created_at);
      j.user = ownerFrom(r.user); // the identity the job started with: it runs as that, whoever is signed in now
      const transfer = spec.op === "copy" || spec.op === "move";
      j.policy = p.policy;
      j.scanned = p.scanned;
      j.specStored = true;
      j.progress = { ...p.progress, current: "" };
      j.startedAt = v.startedAt;
      j.items.forEach((iv, i) => {
        Object.assign(iv, this.itemOf(p, i));
        if (iv.state === "pending" && !transfer) j.retried.add(i); // the last updates may not have been written: it may be done
        if (iv.state !== "running") return;
        if (transfer && !p.waiting) {
          iv.state = "failed";
          iv.error = INTERRUPTED;
        } else {
          iv.state = "pending"; // a question not yet answered, an idempotent step, or a remove
          j.retried.add(i);
        }
      });
      j.counts = { total: j.items.length, done: 0, skipped: 0, failed: 0 };
      for (const iv of j.items) if (iv.state === "done" || iv.state === "skipped" || iv.state === "failed") j.counts[iv.state]++;
      j.progress.bytes = j.items.reduce((n, i) => n + i.bytes, 0);
      if (p.paused) this.hold(j);
      this.jobs.set(j.id, j);
      this.save(j);
      // cancelled while nobody held it (its account changed, or someone pressed cancel): it ends here and never runs again. The flag is
      // read again now that the row is ours: `r` was listed before the claim, and a flag set in between would otherwise wait a tick.
      if ((sh.store.get(r.id, SCOPE) ?? r).cancel === 1) this.cancel(j.id);
      this.pump();
    } catch {
      const now = Date.now();
      const { _p, ...v } = JSON.parse(r.view) as OpView & { _p?: Persisted };
      sh.store.put({ ...r, view: JSON.stringify({ ...v, state: "failed", error: "Interrupted by a restart. Start it again.", finishedAt: now }), params: "", state: "failed", owner: this.me, beat: now, finished_at: now });
    }
  }

  /**
   * Shutdown: stop at the current item boundary (the running item may finish for up to `ms`, then it is aborted), write the live
   * jobs as they stand and hand them over at once (beat 0). Nothing is persisted as canceled: the next hub resumes them.
   */
  async interrupt(ms = 3000, waitForExecutions = false) {
    this.stopping = true;
    this.unwatch?.();
    const liveJobs = () => [...this.jobs.values()].filter((j) => live(j.state));
    for (const j of liveJobs()) {
      j.wasWaiting = !!j.waiting;
      if (j.waiting || j.paused) {
        j.abort.abort();
        j.gate?.open();
      }
    }
    for (const end = Date.now() + ms; this.running > 0 && Date.now() < end; ) await sleep(20);
    for (const j of liveJobs()) j.abort.abort();
    for (const end = Date.now() + 300; this.running > 0 && Date.now() < end; ) await sleep(10);
    if (waitForExecutions) await Promise.all(this.executions);
    for (const j of liveJobs()) this.save(j);
    this.d.shared?.store.release(this.me);
    await this.d.shared?.store.settle?.().catch(() => undefined);
  }

  private pump() {
    if (this.stopping || !this.writable()) return;
    for (const j of this.jobs.values()) {
      if (this.running >= (this.d.concurrency ?? 2) || this.slotWaiters.length) return; // a resumed job goes first
      if (j.state !== "queued" || j.paused) continue; // a job paused before it started waits without a slot
      j.holdsSlot = true;
      this.running++;
      j.state = "running";
      j.startedAt ??= Date.now();
      this.save(j);
      // pump runs from whatever moved the queue (a request, another job ending, the tick): the job runs as its own owner
      const execution = asOwner(j.user, () => this.exec(j))
        .catch((e) => {
          if (this.stopping || j.lost) return; // interrupted or taken over: the job is not finished, so it is not recorded as canceled
          const reason: unknown = j.abort.signal.reason;
          if (reason instanceof FencedUpload) {
            j.state = "failed";
            j.error = reason.message;
          } else if (j.abort.signal.aborted || e instanceof Aborted) j.state = "canceled";
          else {
            j.state = "failed";
            j.error = e instanceof OpError ? e.message : "operation failed";
          }
        })
        .finally(async () => {
          try {
            if ((this.stopping || j.lost) && live(j.state)) {
              await this.flushOperation(j);
              return;
            }
            j.finishedAt = Date.now();
            j.progress.current = "";
            if (j.operation) await this.flushOperation(j);
            else this.save(j);
            this.prune();
          } finally {
            this.executions.delete(execution);
            j.closed = true;
            this.release(j);
            this.pump();
          }
        });
      this.executions.add(execution);
      void execution.catch((error) => console.error("hub: could not finish operation", error));
    }
  }

  // ---------------------------------------------------------------- concurrency slots

  /**
   * Give the slot back (idempotent). Waiting jobs that are resuming get it directly, in the same step, so no queued job can slip in
   * between; the count never goes over the limit. With nobody to hand it to, the next queued job starts.
   */
  private release(j: Job) {
    if (!j.holdsSlot) return;
    j.holdsSlot = false;
    this.running--;
    while (this.running < (this.d.concurrency ?? 2)) {
      const w = this.slotWaiters.shift();
      if (!w) break;
      if (w.job.holdsSlot || w.job.closed) {
        w.wake(); // nothing to hand over to this one
        continue;
      }
      w.job.holdsSlot = true;
      this.running++;
      w.wake();
    }
    if (!this.slotWaiters.length) this.pump();
  }

  /**
   * Take a slot again after a pause or a question; waits while the queue is full. A job that is canceled (or lost, or stopping)
   * while it waits leaves without a slot: it only has to unwind. Several checkpoints of one job may wait at once; it takes one slot.
   */
  private async acquire(j: Job) {
    if (j.holdsSlot || j.closed) return;
    const sig = j.abort.signal;
    const leaving = () => sig.aborted || !!j.lost || this.stopping;
    if (this.running >= (this.d.concurrency ?? 2)) {
      if (leaving()) return;
      j.slotWait ??= new Promise<void>((resolve) => {
        const w = {
          job: j,
          wake: () => {
            sig.removeEventListener("abort", onAbort);
            resolve();
          },
        };
        const onAbort = () => {
          const at = this.slotWaiters.indexOf(w);
          if (at >= 0) this.slotWaiters.splice(at, 1);
          w.wake();
        };
        this.slotWaiters.push(w);
        sig.addEventListener("abort", onAbort, { once: true });
      }).finally(() => (j.slotWait = undefined));
      await j.slotWait;
    }
    if (j.holdsSlot || j.closed || leaving()) return; // handed over directly, or the job ended or is leaving
    j.holdsSlot = true;
    this.running++;
  }

  // ---------------------------------------------------------------- execution

  private async exec(j: Job) {
    const sig = j.abort.signal;
    // Smoothed throughput, sampled once a second while the job is moving.
    let last = 0;
    const ticker = setInterval(() => {
      const delta = j.progress.bytes - last;
      last = j.progress.bytes;
      j.speed = j.paused || j.waiting ? 0 : j.speed * 0.5 + delta * 0.5;
    }, 1000);
    ticker.unref();
    try {
      const ctx = this.ctx(j);
      await ctx.boundary();
      const spec = j.spec;
      if (spec.op === "copy" || spec.op === "move") await this.runTransfer(j, ctx, spec);
      else if (spec.op === "sync") await this.runSync(j, ctx, spec);
      else if (spec.op === "trash" || spec.op === "delete") await this.runRemove(j, ctx, spec);
      if (sig.aborted) throw new Aborted();
      j.state = j.counts.total > 0 && j.counts.failed === j.counts.total ? "failed" : "done";
      if (j.state === "failed") j.error = j.items.find((i) => i.error)?.error ?? "every item failed";
      j.speed = 0;
    } finally {
      clearInterval(ticker);
    }
  }

  /** False while the store fence refuses writes (SQLite file fence or Postgres fence). Reads stay open. */
  writable(): boolean {
    const access = this.d.access;
    if (access && (access.readOnly || !access.admission.allowsWrites())) return false;
    return this.d.shared?.store.allowsWrites?.() !== false;
  }

  private async flushOperation(j: Job) {
    const operation = j.operation;
    if (!operation) return;
    if (live(j.state) && !this.writable()) j.fencePaused = true;
    // Keep drain pending if the result cannot yet be saved.
    await this.saveCheckpoint(j, operation);
    operation.release();
    j.operation = undefined;
  }

  private async saveCheckpoint(j: Job, operation: SqliteOperation) {
    while (!operation.checkpoint(() => this.save(j, true, true))) await sleep(100);
  }

  private async checkFence(j: Job) {
    if (this.writable()) {
      j.fencePaused = false;
      return;
    }
    j.fencePaused = true;
    await this.flushOperation(j);
    this.release(j);
    while (!this.writable()) {
      if (j.abort.signal.aborted || j.lost || this.stopping) throw new Aborted();
      await sleep(100);
    }
    await this.acquire(j);
    j.fencePaused = false;
  }

  private target(j: Job, node: string): Target {
    const t = this.d.agents.get(node);
    if (!t) throw new OpError(404, `unknown node ${node}`);
    // a connection failure is reported by node name; the address and the system's wording never reach a job view
    return {
      fetch: async (rest, init) => {
        const admission = this.d.access?.admission;
        const mutates = init?.method === "POST" || init?.method === "PUT";
        let release: (() => void) | undefined;
        for (;;) {
          if (j.abort.signal.aborted || j.lost) throw new Aborted();
          if (!this.leaseOk(j)) {
            this.stopStale(this.d.shared!.store);
            throw new Aborted();
          }
          if (!this.writable()) {
            await this.checkFence(j);
            continue;
          }
          if (!admission) break;
          if (j.operation) {
            release = admission.acquire(0);
            if (release) break;
          } else if (mutates) {
            const operation = admission.acquireOperation();
            if (operation) {
              j.operation = operation;
              await this.saveCheckpoint(j, operation);
              continue;
            }
          } else {
            release = admission.acquire(0);
            if (release) break;
          }
          await sleep(100);
        }
        try {
          return await t.fetch(rest, init);
        } catch (e) {
          if (connectionFailure(e)) throw new OpError(502, `agent unreachable (${node})`);
          throw e;
        } finally {
          release?.();
        }
      },
    };
  }

  private ctx(j: Job) {
    const sig = j.abort.signal;
    const checkpoint = async (stream = false) => {
      if (sig.aborted || j.lost) throw new Aborted();
      // An admitted upload must finish before the drain can confirm.
      const admittedStream = stream && !!j.operation;
      if (!admittedStream) await this.checkFence(j);
      if (j.paused && j.gate) {
        if (!admittedStream) await this.flushOperation(j);
        this.release(j); // a paused job does not keep other jobs from running
        try {
          while (j.paused && j.gate) {
            await j.gate.promise;
            if (sig.aborted || j.lost) throw new Aborted();
          }
        } finally {
          await this.acquire(j);
        }
        if (!admittedStream) await this.checkFence(j);
        if (sig.aborted || j.lost) throw new Aborted();
      }
    };
    // between items only: a shutdown lets the current item finish
    const boundary = async () => {
      if (this.stopping) throw new Aborted();
      await checkpoint();
    };
    const ask = async (c: PendingConflict): Promise<Choice> => {
      if (j.policy !== "ask") return j.policy as Choice;
      await checkpoint();
      await this.flushOperation(j);
      this.release(j); // waiting for the user: the slot is free for other jobs
      const answer = await new Promise<{ action: Choice; all: boolean }>((resolve, reject) => {
        j.waiting = { conflict: c, resolve };
        this.save(j);
        sig.addEventListener("abort", () => reject(new Aborted()), { once: true });
      }).finally(async () => {
        j.waiting = undefined;
        await this.acquire(j);
      });
      await checkpoint();
      if (answer.all) j.policy = answer.action;
      return answer.action;
    };
    return { sig, checkpoint, boundary, ask };
  }

  private async failed(r: Response, what: string): Promise<OpError> {
    let msg = r.statusText;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    return new OpError(r.status === 404 ? 404 : r.status === 409 ? 409 : r.status >= 400 && r.status < 500 ? 400 : 502, `${what}: ${msg}`);
  }

  private async statOf(t: Target, p: string, signal: AbortSignal): Promise<StatLite | null> {
    const r = await t.fetch(`/api/fs/stat?path=${q(p)}`, { signal });
    if (r.status === 404) return null;
    if (!r.ok) throw await this.failed(r, "stat");
    return (await r.json()) as StatLite;
  }

  private async json(t: Target, p: string, body: unknown, signal: AbortSignal, what: string) {
    const r = await t.fetch(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    if (!r.ok) throw await this.failed(r, what);
    return r;
  }

  /** Every child of a folder (not a page: a folder of any size is listed completely, or the job says it could not). */
  private async listDir(t: Target, p: string, signal: AbortSignal, what: string) {
    const got = await listChildren((rest, init) => t.fetch(rest, init), p, signal, (r) => this.failed(r, what)).catch((e) => {
      if (e instanceof ChildListError) throw new OpError(502, `${what}: ${p}: ${e.message}`);
      throw e;
    });
    if (got.truncated) throw new OpError(502, `${what}: ${p} has more entries than the node lists in one walk; copy it in parts`);
    return got.entries;
  }

  /** Remove one path: node trash, or permanent on a network source (which has no trash). */
  private async removePath(j: Job, node: string, p: string, signal: AbortSignal, permanent: boolean) {
    const t = this.target(j, node);
    const perm = permanent || this.d.isSource(node);
    await this.json(t, perm ? "/api/fs/delete" : "/api/fs/trash", { paths: [p] }, signal, perm ? "delete" : "trash");
  }

  /** Files and total bytes below a path (a file counts as itself). Best effort: 0/0 when the walk fails. */
  private async measure(t: Target, p: string, st: StatLite, signal: AbortSignal): Promise<{ files: number; bytes: number }> {
    if (st.type === "file") return { files: 1, bytes: st.size ?? 0 };
    if (st.type !== "dir") return { files: 0, bytes: 0 };
    try {
      const r = await t.fetch(`/api/fs/walk?path=${q(p)}&depth=64&max=500000&hidden=1`, { signal });
      if (!r.ok || !r.body) return { files: 0, bytes: 0 };
      let files = 0;
      let bytes = 0;
      const dec = new TextDecoder();
      let buf = "";
      const eat = (line: string) => {
        if (!line) return;
        const m = JSON.parse(line) as { e?: { t: string; s: number }[] };
        for (const e of m.e ?? []) if (e.t === "file") (files++, (bytes += e.s));
      };
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          eat(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
      }
      eat(buf);
      return { files, bytes };
    } catch (e) {
      if (signal.aborted) throw new Aborted();
      return { files: 0, bytes: 0 };
    }
  }

  private async runRemove(j: Job, ctx: ReturnType<OpQueue["ctx"]>, spec: Extract<OpSpec, { op: "trash" | "delete" }>) {
    j.progress.totalEntries = spec.items.length;
    for (let i = 0; i < spec.items.length; i++) {
      await ctx.boundary();
      const it = spec.items[i]!;
      const iv = j.items[i]!;
      if (iv.state !== "pending") continue; // done before a restart
      iv.state = "running";
      j.progress.current = it.path;
      try {
        await this.removePath(j, it.node, it.path, ctx.sig, spec.op === "delete");
        iv.state = "done";
        j.counts.done++;
      } catch (e) {
        if (ctx.sig.aborted || j.lost) throw new Aborted();
        if (this.goneOnRetry(j, i, e)) {
          iv.state = "done";
          j.counts.done++;
        } else {
          iv.state = "failed";
          iv.error = (e as Error).message;
          j.counts.failed++;
        }
      }
      j.progress.entries++;
      if (j.operation) await this.flushOperation(j);
      else this.save(j, false);
    }
  }

  /** The retry of an item that was in flight at a restart found nothing to remove: the first attempt did it. */
  private goneOnRetry(j: Job, i: number, e: unknown): boolean {
    return j.retried.has(i) && e instanceof OpError && e.status === 404 && !e.message.startsWith("unknown node");
  }

  private async runSync(j: Job, ctx: ReturnType<OpQueue["ctx"]>, spec: Extract<OpSpec, { op: "sync" }>) {
    j.progress.totalEntries = spec.steps.length;
    j.progress.totalBytes = spec.steps.reduce((n, s) => n + (s.kind === "copy" ? (s.bytes ?? 0) : 0), 0);
    for (let i = 0; i < spec.steps.length; i++) {
      await ctx.boundary();
      const s = spec.steps[i]!;
      const iv = j.items[i]!;
      if (iv.state !== "pending") continue;
      iv.state = "running";
      if (s.kind === "copy") {
        this.save(j);
        await this.durable(j);
      }
      try {
        if (s.kind === "mkdir") {
          j.progress.current = `mkdir ${s.path}`;
          const r = await this.target(j, s.node).fetch("/api/fs/mkdir", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: s.path }), signal: ctx.sig });
          if (!r.ok && r.status !== 409) throw await this.failed(r, "mkdir");
        } else if (s.kind === "trash") {
          j.progress.current = `trash ${s.path}`;
          await this.removePath(j, s.node, s.path, ctx.sig, false);
        } else {
          j.progress.current = s.src.path;
          const before = j.progress.bytes;
          await this.copyOne(j, ctx, s.src, s.dst, { overwrite: true, preserveTimes: true, move: false });
          iv.bytes = j.progress.bytes - before;
          // keep the byte total honest when the plan's size was off
          if (j.progress.bytes > j.progress.totalBytes) j.progress.totalBytes = j.progress.bytes;
        }
        iv.state = "done";
        j.counts.done++;
      } catch (e) {
        if (ctx.sig.aborted || j.lost) throw new Aborted();
        if (s.kind === "trash" && this.goneOnRetry(j, i, e)) {
          iv.state = "done";
          j.counts.done++;
        } else {
          iv.state = "failed";
          iv.error = (e as Error).message;
          j.counts.failed++;
        }
      }
      j.progress.entries++;
      if (j.operation) await this.flushOperation(j);
      else this.save(j, false);
    }
  }

  private async runTransfer(j: Job, ctx: ReturnType<OpQueue["ctx"]>, spec: Extract<OpSpec, { op: "copy" | "move" }>) {
    // Totals first, so progress has a denominator (a resumed job already has them).
    if (!j.scanned) {
      j.progress.current = "scanning";
      j.progress.totalBytes = 0;
      j.progress.totalEntries = 0;
      for (let i = 0; i < spec.items.length; i++) {
        await ctx.boundary();
        const it = spec.items[i]!;
        const t = this.target(j, it.node);
        // an item that cannot be read now is not counted; its own turn reports the cause and the other items still run
        const st = await this.statOf(t, it.path, ctx.sig).catch((e) => {
          if (ctx.sig.aborted) throw new Aborted();
          return null;
        });
        if (st) {
          const m = await this.measure(t, it.path, st, ctx.sig);
          j.progress.totalBytes += m.bytes;
          j.progress.totalEntries += m.files;
          j.items[i]!.size = m.bytes;
        }
      }
      j.scanned = true;
    }
    const preserveTimes = spec.preserveTimes === true;
    for (let i = 0; i < spec.items.length; i++) {
      await ctx.boundary();
      const it = spec.items[i]!;
      const iv = j.items[i]!;
      if (iv.state !== "pending") continue;
      iv.state = "running";
      j.progress.current = it.path;
      this.save(j); // a restart must find this item in flight: its destination may be half written
      const before = j.progress.bytes;
      await this.durable(j); // the mark is in the shared store before the first file changes
      try {
        const r = await this.copyOne(j, ctx, it, spec.dst, { overwrite: false, preserveTimes, move: spec.op === "move" }, iv);
        iv.state = r === "skipped" ? "skipped" : "done";
        if (r === "skipped") j.counts.skipped++;
        else j.counts.done++;
      } catch (e) {
        if (ctx.sig.aborted || j.lost) throw new Aborted();
        iv.state = "failed";
        iv.error = (e as Error).message;
        j.counts.failed++;
      }
      iv.bytes = j.progress.bytes - before;
      if (j.operation) await this.flushOperation(j);
      else this.save(j, false);
    }
  }

  /**
   * Copy or move one top-level item into `dst.dir`. `o.overwrite` forces replacement without asking
   * (sync); otherwise the job's conflict policy decides when the name is taken.
   */
  private async copyOne(
    j: Job,
    ctx: ReturnType<OpQueue["ctx"]>,
    src: Loc,
    dst: { node: string; dir: string },
    o: { overwrite: boolean; preserveTimes: boolean; move: boolean },
    iv?: ItemView,
  ): Promise<"done" | "skipped"> {
    if (!src.path.startsWith("/") || src.path === "/") throw new OpError(400, "invalid source path");
    const srcT = this.target(j, src.node);
    const dstT = this.target(j, dst.node);
    const st = await this.statOf(srcT, src.path, ctx.sig);
    let isLink = false;
    if (!st) throw new OpError(404, "source not found");
    if (st.type === "symlink") {
      // A link chosen by name is followed to what it points at (the node keeps that inside its root); nested links are not.
      if (st.broken) throw new OpError(400, "the link points at nothing");
      st.type = st.linkDir ? "dir" : "file";
      st.viaLink = true;
      isLink = true;
      // Moving would copy what the link points at and remove only the link: the data would exist twice. Refused, nothing is touched.
      if (o.move && !(src.node === dst.node)) throw new OpError(400, "a link cannot be moved to another node; copy it, or move what it points at");
    }
    if (st.type !== "file" && st.type !== "dir") throw new OpError(400, "only files and folders can be copied");
    const name = path.posix.basename(src.path);
    const same = src.node === dst.node;
    if (same && st.type === "dir" && (dst.dir === src.path || dst.dir.startsWith(src.path + "/"))) throw new OpError(400, "cannot copy a folder into itself");
    const target = joinP(dst.dir, name);
    if (same && target === src.path && o.move) {
      if (iv) iv.note = "already in this folder";
      await this.accountMeasure(j, srcT, src.path, st, ctx.sig);
      return "skipped";
    }
    const cur = await this.statOf(dstT, target, ctx.sig);

    let useName = name;
    let free = !cur; // nothing at the destination name
    let merge = false; // folder into folder
    let force = false; // same-named files inside a merge are replaced without asking
    let replaceFile = false;
    if (cur) {
      const bothDirs = cur.type === "dir" && st.type === "dir";
      let choice: Choice;
      if (o.overwrite) choice = "overwrite";
      else if (bothDirs && j.policy === "skip") choice = "overwrite"; // merge; clashing files are skipped below
      else choice = await ctx.ask({ target: `${dst.node}:${target}`, name, srcType: st.type, dstType: cur.type, srcSize: st.size ?? 0, dstSize: cur.size ?? 0 });
      if (choice === "skip") {
        if (iv) iv.note = "skipped, name already exists";
        await this.accountMeasure(j, srcT, src.path, st, ctx.sig);
        return "skipped";
      }
      if (choice === "rename") {
        useName = await freeName(name, async (n) => (await this.statOf(dstT, joinP(dst.dir, n), ctx.sig)) !== null);
        free = true;
        if (iv) iv.note = `kept both as ${useName}`;
      } else {
        if (same && target === src.path) throw new OpError(400, "source and destination are the same");
        if (bothDirs) {
          merge = true;
          force = o.overwrite || j.policy !== "skip";
        } else if (cur.type !== st.type) {
          await this.removePath(j, dst.node, target, ctx.sig, false);
          free = true;
        } else replaceFile = true;
      }
    }

    // Fast native path: same node and nothing in the way (or an in-place file replace by move).
    if (same && (free || (replaceFile && o.move)) && !(isLink && !o.move)) {
      const m = await this.measure(srcT, src.path, st, ctx.sig).catch(() => ({ files: 0, bytes: 0 }));
      const finalTarget = joinP(dst.dir, useName);
      if (o.move) await this.json(srcT, "/api/fs/rename", { from: src.path, to: finalTarget, overwrite: replaceFile }, ctx.sig, "move");
      else if (useName === name) await this.json(srcT, "/api/fs/copy", { from: [src.path], toDir: dst.dir, preserveTimes: o.preserveTimes }, ctx.sig, "copy");
      else return this.viaStream(j, ctx, src, st, dst, useName, false, force, o, iv);
      j.progress.bytes += m.bytes;
      j.progress.entries += m.files;
      return "done";
    }
    return this.viaStream(j, ctx, src, st, dst, useName, replaceFile, force, o, iv);
  }

  /** Count a skipped item's size as processed so the bar still reaches 100%. */
  private async accountMeasure(j: Job, t: Target, p: string, st: StatLite, signal: AbortSignal) {
    const m = await this.measure(t, p, st, signal).catch(() => ({ files: 0, bytes: 0 }));
    j.progress.bytes += m.bytes;
    j.progress.entries += m.files;
  }

  private async viaStream(
    j: Job,
    ctx: ReturnType<OpQueue["ctx"]>,
    src: Loc,
    st: StatLite,
    dst: { node: string; dir: string },
    useName: string,
    overwriteFile: boolean,
    force: boolean,
    o: { overwrite: boolean; preserveTimes: boolean; move: boolean },
    iv?: ItemView,
  ): Promise<"done" | "skipped"> {
    if (o.move && st.viaLink) throw new OpError(400, "a link cannot be moved this way; copy it, or move what it points at");
    const res: TreeRes = { errors: 0, skipped: 0 };
    await this.tree(j, ctx, this.target(j, src.node), src.path, st, this.target(j, dst.node), dst.dir, useName, overwriteFile || force, o, res, 0);
    if (res.errors > 0) throw new OpError(502, `${res.errors} item${res.errors === 1 ? "" : "s"} failed${res.firstError ? `, first: ${res.firstError}` : ""}${o.move ? "; the source was kept" : ""}`);
    if (res.skipped > 0) {
      if (iv) iv.note = `${res.skipped} item${res.skipped === 1 ? "" : "s"} skipped${o.move ? "; the source was kept" : ""}`;
      return o.move ? "skipped" : "done";
    }
    if (o.move) await this.removePath(j, src.node, src.path, ctx.sig, false);
    return "done";
  }

  /** Copy a file or a folder tree. `forceOverwrite` replaces same-named files; otherwise nested clashes follow the job policy. */
  private async tree(
    j: Job,
    ctx: ReturnType<OpQueue["ctx"]>,
    src: Target,
    sp: string,
    st: StatLite,
    dst: Target,
    dir: string,
    name: string,
    forceOverwrite: boolean,
    o: { overwrite: boolean; preserveTimes: boolean },
    res: TreeRes,
    depth: number,
  ): Promise<void> {
    await ctx.checkpoint();
    if (st.type === "file") {
      await this.file(j, ctx, src, sp, st, dst, dir, name, forceOverwrite, o);
      return;
    }
    if (depth > 64) throw new OpError(400, "folder nesting too deep");
    const dp = joinP(dir, name);
    const existing = new Map<string, StatLite>();
    const cur = await this.statOf(dst, dp, ctx.sig);
    if (cur && cur.type !== "dir") throw new OpError(409, "destination exists and is not a folder");
    if (!cur) {
      await this.json(dst, "/api/fs/mkdir", { path: dp }, ctx.sig, "destination mkdir");
    } else {
      for (const e of await this.listDir(dst, dp, ctx.sig, "destination list")) existing.set(e.name, e);
    }
    const entries = await this.listDir(src, sp, ctx.sig, "source list");
    for (const e of entries) {
      if (e.type === "symlink" || e.type === "other") {
        res.skipped++; // links and special files are not transferred; counted so a move keeps its source
        continue;
      }
      await ctx.checkpoint();
      const hit = existing.get(e.name);
      let childName = e.name;
      let childForce = o.overwrite || forceOverwrite;
      if (hit) {
        if (hit.type === "dir" && e.type === "dir") {
          // folders merge without asking
        } else if (o.overwrite || forceOverwrite) {
          if (hit.type !== e.type) await this.removeOn(dst, joinP(dp, e.name), ctx.sig);
        } else {
          const choice = await ctx.ask({ target: `${joinP(dp, e.name)}`, name: e.name, srcType: e.type, dstType: hit.type, srcSize: e.size, dstSize: hit.size ?? 0 });
          if (choice === "skip") {
            res.skipped++;
            const m = await this.measure(src, e.path, e, ctx.sig).catch(() => ({ files: 0, bytes: 0 }));
            j.progress.bytes += m.bytes;
            j.progress.entries += m.files;
            continue;
          }
          if (choice === "rename") {
            childName = await freeName(e.name, async (n) => existing.has(n) || (await this.statOf(dst, joinP(dp, n), ctx.sig)) !== null);
            childForce = false;
          } else {
            childForce = true;
            if (hit.type !== e.type) await this.removeOn(dst, joinP(dp, e.name), ctx.sig);
          }
        }
      }
      try {
        await this.tree(j, ctx, src, e.path, e, dst, dp, childName, childForce, o, res, depth + 1);
      } catch (err) {
        if (ctx.sig.aborted) throw new Aborted();
        res.errors++;
        res.firstError ??= `${e.path}: ${(err as Error).message}`;
        // a failed file does not stop its siblings; count it as processed so the bar still completes
        const m = e.type === "file" ? { files: 1, bytes: e.size } : { files: 0, bytes: 0 };
        j.progress.bytes += m.bytes;
        j.progress.entries += m.files;
      }
    }
  }

  private async removeOn(t: Target, p: string, signal: AbortSignal) {
    await this.json(t, "/api/fs/trash", { paths: [p] }, signal, "replace").catch(async () => {
      await this.json(t, "/api/fs/delete", { paths: [p] }, signal, "replace");
    });
  }

  private async file(
    j: Job,
    ctx: ReturnType<OpQueue["ctx"]>,
    src: Target,
    sp: string,
    st: StatLite,
    dst: Target,
    dir: string,
    name: string,
    overwrite: boolean,
    o: { preserveTimes: boolean },
  ) {
    j.progress.current = sp;
    const attempt = async () => {
      await ctx.checkpoint();
      const down = await src.fetch(`/api/fs/download?path=${q(sp)}`, { signal: ctx.sig });
      if (!down.ok) throw await this.failed(down, "source read");
      const headers: Record<string, string> = {};
      const len = down.headers.get("content-length");
      if (len !== null) headers["content-length"] = len;
      const reader = down.body?.getReader();
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          await ctx.checkpoint(true); // parks a paused stream and frees the slot; takes one again (once per job, however many wait) on resume
          const r = reader ? await reader.read() : { done: true as const, value: undefined };
          if (r.done) return ctl.close();
          sent += r.value.length;
          j.progress.bytes += r.value.length;
          ctl.enqueue(r.value);
        },
        cancel(reason) {
          return reader?.cancel(reason);
        },
      }, { highWaterMark: 0 });
      try {
        j.uploading = true;
        const up = await dst.fetch(
          `/api/fs/upload?dir=${q(dir)}&name=${q(name)}` + (overwrite ? "&overwrite=1" : "") + (o.preserveTimes && st.mtime ? `&mtime=${Math.floor(st.mtime)}` : ""),
          { method: "PUT", body, duplex: "half", headers, signal: ctx.sig } as RequestInit,
        );
        if (!up.ok) {
          await reader?.cancel().catch(() => undefined);
          throw await this.failed(up, "destination write");
        }
      } catch (e) {
        j.progress.bytes -= sent; // the file will be retried or reported; do not count it twice
        // a destination that failed without reading the body (unreachable, no access): the source's read stream is closed here
        await reader?.cancel().catch(() => undefined);
        throw e;
      } finally {
        j.uploading = false;
      }
    };
    j.pausedDuring = false;
    try {
      await attempt();
    } catch (e) {
      if (ctx.sig.aborted) throw new Aborted();
      // A long pause can time out the idle connection; one retry after a pause is safe (uploads are atomic).
      if (j.pausedDuring && !(e instanceof OpError && e.status < 500 && e.status !== 400)) await attempt();
      else throw e;
    }
    j.progress.entries++;
  }
}

const CONN_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "ECONNABORTED"]);
/** A failed connection to an agent (a Node error with a code, or a fetch TypeError), as opposed to an answer or an abort. */
export function connectionFailure(e: unknown): boolean {
  if (!(e instanceof Error) || e.name === "AbortError") return false;
  const code = (e as { code?: unknown }).code ?? (e as { cause?: { code?: unknown } }).cause?.code;
  return (typeof code === "string" && (CONN_CODES.has(code) || code.startsWith("UND_ERR"))) || (e instanceof TypeError && e.message === "fetch failed");
}

function titleOf(s: OpSpec): string {
  const n = s.op === "sync" ? s.steps.length : s.items.length;
  const what = s.op === "sync" ? `${n} step${n === 1 ? "" : "s"}` : n === 1 ? path.posix.basename(s.items[0]!.path) || s.items[0]!.path : `${n} items`;
  switch (s.op) {
    case "copy":
      return `Copy ${what} to ${s.dst.node}:${s.dst.dir}`;
    case "move":
      return `Move ${what} to ${s.dst.node}:${s.dst.dir}`;
    case "trash":
      return `Trash ${what}`;
    case "delete":
      return `Delete ${what}`;
    case "sync":
      return s.title ?? `Sync ${what}`;
  }
}
