import { randomUUID } from "node:crypto";
import type { JobRow, JobStore } from "./job-store.ts";

export type JobState = "queued" | "running" | "done" | "failed" | "canceled";

/**
 * Who started a job: `ui` a person in the web UI, the rest run in the background (a CLI client, the file watcher, the fill of the group sizes, or an adopted job of
 * one of those). A `groups` job has the lowest priority: it starts only when no other job waits for a slot (see `Jobs.pump`). The origin is kept in
 * the stored view, so an adopted job keeps its priority.
 */
export type JobOrigin = "ui" | "cli" | "watcher" | "groups" | "adopted";

export interface Progress {
  bytes: number;
  /** 0 until known */
  totalBytes: number;
  entries: number;
  totalEntries: number;
  current: string;
}

export interface JobView {
  id: string;
  kind: string;
  title: string;
  state: JobState;
  /** who started it; views stored before origins existed are filled in on read */
  origin: JobOrigin;
  /** The root of a size scan, independent of its current progress path. */
  path?: string;
  /** The path the person used to request the scan. */
  requestedPath?: string;
  cancelable?: false;
  progress: Progress;
  error?: string;
  result?: unknown;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** CLI du jobs: when a client last waited on or polled the job (see Jobs.abandonMs) */
  seenAt?: number;
  /**
   * A job started under act as root (agent, sign-in on): the switch's end as the hub gave it (by the hub's clock). It names the switch:
   * when that switch is turned off early, the hub cancels the jobs that carry this very value, and no other. The job is also canceled
   * at the switch's end by this process's own clock (`Jobs.create`'s `until`).
   */
  asRootUntil?: number;
  /** Queued jobs report their position. A single-job view also gives the jobs ahead. */
  queue?: { position: number | null; aheadCount: number; ahead: { id?: string; title?: string; state: JobState }[] };
}

/**
 * Optional lanes: a running job that `isBig` stops counting against `concurrency`, so a small job queued behind
 * long ones still starts. `maxTotal` bounds how many jobs run at once, big ones included.
 */
export interface JobLanes {
  isBig: (j: JobView) => boolean;
  maxTotal: number;
  /** how often running jobs are re-checked for being big */
  checkMs?: number;
}

/** What a gate may resolve with: `urgent` starts the job at once, outside the concurrency limit (see `Jobs.create`). */
export type GateResult = void | { urgent?: boolean };

export interface JobCtl {
  signal: AbortSignal;
  progress: Progress;
}

/** What an adopted job needs to run again; built from the stored allowlisted params. */
export type Rebuild = (params: unknown, row: { title: string }) => Promise<{ run: (ctl: JobCtl) => Promise<unknown>; onDrop?: () => void; gate?: (signal: AbortSignal, self: { id: string; createdAt: number }) => Promise<GateResult> }>;

/** Shared store: `scope` names this process's jobs, `rebuild` restarts adopted kinds (others fail), the lease is how long a silent owner keeps its jobs. */
export interface JobsStore {
  store: JobStore;
  scope: string;
  rebuild?: Record<string, Rebuild>;
  leaseMs?: number;
  tickMs?: number;
}

interface Job extends JobView {
  /** with sign-in on, the account that started it (`<kind>:<name>`); kept in the stored params too, so an adopted job keeps it */
  owner?: string;
  automaticMountFill?: boolean;
  /** JSON of the allowlisted params, null = not rebuildable */
  params?: string | null;
  /** the last write to the store was skipped */
  dirty?: boolean;
  run: (ctl: JobCtl) => Promise<unknown>;
  onDrop?: () => void;
  /** set while the job waits for its gate: it is queued but takes no slot */
  gated?: boolean;
  /** the gate said so: the job starts as soon as it is free of the gate, even when every slot is taken (it still counts in `running`) */
  urgent?: boolean;
  abort: AbortController;
  big?: boolean;
  /** runs once, when the job reaches its end state (done, failed or canceled), also when it never started */
  onEnd?: (state: JobState) => void;
}

const live = (s: string) => s === "queued" || s === "running";
const scanPath = (kind: string, params: unknown, key: "path" | "requestedPath" = "path"): string | undefined => {
  if (kind !== "size" && kind !== "du") return undefined;
  const p = (params as Partial<Record<typeof key, unknown>> | null)?.[key];
  return typeof p === "string" ? p : undefined;
};
/** The owner kept in a job's stored params (see `Jobs.create`). */
const ownerIn = (params: unknown): string | undefined => {
  const o = params && typeof params === "object" ? (params as { owner?: unknown }).owner : undefined;
  // (only an account, `<kind>:<name>`: a perms job stored before its file owner became `fileOwner` kept a user name here)
  return typeof o === "string" && /^(sys|virt):/.test(o) ? o : undefined;
};
const rowOwner = (r: JobRow): string | undefined => {
  try {
    return r.params ? ownerIn(JSON.parse(r.params)) : undefined;
  } catch {
    return undefined;
  }
};
/** The act-as-root ends kept in a job's stored params (see `Jobs.create`). */
const numberIn = (params: unknown, key: "asRootEndsAt" | "asRootUntil"): number | undefined => {
  const u = params && typeof params === "object" ? (params as Record<string, unknown>)[key] : undefined;
  return typeof u === "number" && Number.isFinite(u) ? u : undefined;
};
/** setTimeout's longest delay */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Stored views from before origins existed: a du job came from the CLI, anything else from the UI. */
const rowView = (r: JobRow): JobView => {
  const v = JSON.parse(r.view) as JobView;
  v.origin ??= r.kind === "du" ? "cli" : "ui";
  if (v.path === undefined && r.params && (r.kind === "du" || r.kind === "size")) {
    try { v.path = scanPath(r.kind, JSON.parse(r.params)); } catch { /* old or unreadable params */ }
  }
  return v;
};

/** Seam for tests: the clock `Jobs.touch` reads for its once-a-second limit on shared writes (the default is the real clock). */
export const jobsHooks = { now: (): number => Date.now() };

/** Background job queue: bounded concurrency, progress, cancel. In memory, or shared through a JobStore: bounded concurrency, progress, cancel. */
export class Jobs {
  private jobs = new Map<string, Job>();
  private running = 0;
  constructor(
    private concurrency = 2,
    private keep = 100,
    private mapErr: (e: unknown) => string = (e) => (e as Error)?.message ?? "failed",
    private lanes?: JobLanes,
    private shared?: JobsStore,
  ) {
    // one unref'd timer while there is work: heartbeat, foreign cancels, adoption of jobs whose owner went silent (see `arm`)
    this.arm();
    this.unwatch = shared?.store.watch(() => this.arm());
  }
  private unwatch?: () => void;
  private beatTimer?: ReturnType<typeof setInterval>;

  /** Start the shared-store tick. It stops itself when this process has no job and the store holds no live row (`working`), and the next job starts it again. */
  private arm() {
    const sh = this.shared;
    if (!sh || this.beatTimer || this.stopping) return;
    this.beatTimer = setInterval(() => {
      this.tick();
      if (this.working()) return;
      clearInterval(this.beatTimer);
      this.beatTimer = undefined;
    }, sh.tickMs ?? 1000);
    this.beatTimer.unref();
  }

  /** True while a job is live here, a write waits for the store, an adoption runs, or the store holds a live row (a peer's job may need adopting). */
  private working(): boolean {
    if (this.adopting.size) return true;
    for (const j of this.jobs.values()) if (live(j.state) || j.dirty) return true;
    return this.shared!.store.liveCount(this.shared!.scope) !== 0;
  }
  private timer?: ReturnType<typeof setInterval>;
  private lastSkipLog = 0;
  private readonly me = randomUUID();
  private stopping = false;
  /** Shutting down: jobs are being interrupted (not cancelled by anyone), and new ones would never be run or reported. */
  get isStopping(): boolean {
    return this.stopping;
  }
  private adopting = new Set<string>();
  /**
   * Grace period (ms, 0 = off) for CLI `du` jobs: one that no client has waited on or polled (`touch`) for longer is cancelled while it is still queued,
   * and is not adopted after a restart. Jobs of any other kind or origin are never affected.
   */
  abandonMs = 0;
  private reaper?: ReturnType<typeof setInterval>;

  /** A client waits on or polls this job: it is not abandoned. A job another process owns is recorded in the shared store, where its owner reads it. */
  touch(id: string) {
    const now = jobsHooks.now();
    const j = this.jobs.get(id);
    if (j) {
      j.seenAt = now;
      return;
    }
    if (!this.shared) return;
    // a waiting request polls every 20 ms: the shared database gets one write a second per job (the owner's grace period is far longer)
    if (now - (this.sharedSeen.get(id) ?? 0) < 1000) return;
    this.sharedSeen.set(id, now);
    if (this.sharedSeen.size > 256) for (const [k, t] of this.sharedSeen) if (now - t >= 1000) this.sharedSeen.delete(k);
    this.shared.store.seen(id, this.shared.scope, now);
  }
  /** when each job of another process was last recorded in the shared store (see `touch`) */
  private sharedSeen = new Map<string, number>();

  private abandonable(kind: string, origin: JobOrigin): boolean {
    return this.abandonMs > 0 && kind === "du" && origin === "cli";
  }

  /** Forget queued CLI du jobs nobody has asked about within the grace period. */
  private reap() {
    const cutoff = Date.now() - this.abandonMs;
    for (const j of this.jobs.values()) {
      if (j.state !== "queued" || !this.abandonable(j.kind, j.origin)) continue;
      const sh = this.shared;
      if (sh?.store.available) {
        const row = sh.store.get(j.id, sh.scope);
        if (!row || row.owner !== this.me || row.state !== "queued") continue;
        const stored = rowView(row);
        j.origin = stored.origin;
        if (stored.origin !== "cli") continue;
        if ((Math.max(j.seenAt ?? 0, row.seen_at ?? 0, stored.seenAt ?? 0) || j.createdAt) >= cutoff) continue;
        if (!sh.store.dropLive(row, "cli")) continue;
      } else if ((j.seenAt || j.createdAt) >= cutoff) continue;
      this.jobs.delete(j.id);
      j.state = "canceled";
      j.abort.abort();
      j.onDrop?.();
      this.ended(j);
    }
  }

  /** How an adopted job of this kind is run again (no-op without a shared store). */
  register(kind: string, rebuild: Rebuild) {
    if (this.shared) (this.shared.rebuild ??= {})[kind] = rebuild;
  }

  /**
   * `onDrop` runs when the job is canceled while still queued (its `run` then never starts).
   * `gate` runs at once with the job's abort signal; the job takes no slot until it resolves (a rejection fails the job).
   * A gate that resolves with `{ urgent: true }` starts its job at once, outside the concurrency limit. A job that waits for a slot while a running job waits for
   * it (a scan of a subfolder that a running scan of a folder above it holds up) would never start otherwise.
   * `owner` (sign-in on: `<kind>:<name>` of the account) is kept in the stored params as `owner`, so the shared store and a process that
   * adopts the job keep it; an adopted job takes it from there. A job without params keeps it in this process only.
   * `until` (a job started under act as root): the job is canceled at that time (this process's clock), queued or running; `rootSwitch`
   * is the switch's end as the hub gave it, which names the switch (the view's `asRootUntil`; `until` when not given). Both are kept in
   * the stored params (`asRootEndsAt`, `asRootUntil`) in the same way as `owner`, so an adopted job is canceled at the same time.
   */
  create(kind: string, title: string, run: (ctl: JobCtl) => Promise<unknown>, onDrop?: () => void, gate?: (signal: AbortSignal, self: { id: string; createdAt: number }) => Promise<GateResult>, meta?: { params?: unknown; id?: string; createdAt?: number; origin?: JobOrigin; owner?: string; until?: number; rootSwitch?: number; automaticMountFill?: boolean; onEnd?: (state: JobState) => void }): JobView {
    const owner = meta?.owner ?? ownerIn(meta?.params);
    const until = meta?.until ?? numberIn(meta?.params, "asRootEndsAt") ?? numberIn(meta?.params, "asRootUntil");
    const rootSwitch = until === undefined ? undefined : (meta?.rootSwitch ?? numberIn(meta?.params, "asRootUntil") ?? until);
    const extra = { ...(owner !== undefined ? { owner } : {}), ...(until !== undefined ? { asRootEndsAt: until, asRootUntil: rootSwitch } : {}) };
    const params = meta?.params !== undefined && Object.keys(extra).length > 0 && typeof meta.params === "object" && meta.params !== null ? { ...meta.params, ...extra } : meta?.params;
    const job: Job = {
      id: meta?.id ?? randomUUID(),
      ...(owner !== undefined ? { owner } : {}),
      ...(rootSwitch !== undefined ? { asRootUntil: rootSwitch } : {}),
      params: params === undefined ? null : JSON.stringify(params),
      kind,
      title,
      path: scanPath(kind, params),
      requestedPath: scanPath(kind, params, "requestedPath"),
      state: "queued",
      origin: meta?.origin ?? "ui",
      automaticMountFill: meta?.automaticMountFill,
      progress: { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" },
      createdAt: meta?.createdAt ?? Date.now(),
      run,
      onDrop,
      onEnd: meta?.onEnd,
      abort: new AbortController(),
    };
    this.jobs.set(job.id, job);
    // an end that has already passed (a job adopted after it): canceled as it is made, and never run
    if (until !== undefined && until <= Date.now()) {
      job.state = "canceled";
      job.finishedAt = Date.now();
      job.abort.abort();
      this.save(job);
      onDrop?.();
      this.ended(job);
      this.prune();
      return this.view(job);
    }
    if (!this.reaper && this.abandonable(kind, job.origin)) {
      this.reaper = setInterval(() => this.reap(), Math.max(50, Math.min(5000, this.abandonMs / 4)));
      this.reaper.unref();
    }
    this.save(job);
    if (gate) {
      job.gated = true;
      gate(job.abort.signal, { id: job.id, createdAt: job.createdAt })
        .then(
          (g) => {
            job.gated = false;
            if (g && g.urgent) job.urgent = true;
          },
          (e) => {
            job.gated = false;
            if (job.state !== "queued") return;
            job.state = job.abort.signal.aborted ? "canceled" : "failed";
            if (job.state === "failed") job.error = this.mapErr(e);
            job.finishedAt = Date.now();
            this.save(job);
            this.ended(job);
          },
        )
        .finally(() => this.pump());
    }
    if (until !== undefined) this.endAt(job, until);
    this.prune();
    this.pump();
    return this.view(job);
  }

  /** Cancels `job` at `until` (act as root has ended) if it is still queued or running in this process then. */
  private endAt(job: Job, until: number): void {
    const fire = () => {
      const left = until - Date.now();
      if (left > 0) return void setTimeout(fire, Math.min(left, MAX_TIMER_MS)).unref();
      if (this.jobs.get(job.id) === job && live(job.state)) this.cancel(job.id);
    };
    setTimeout(fire, Math.min(Math.max(0, until - Date.now()), MAX_TIMER_MS)).unref();
  }

  private view(j: Job, queue: "detail" | "none" = "detail"): JobView {
    const { run: _r, onDrop: _d, gated: _g, urgent: _u, abort: _a, big: _b, params: _p, dirty: _y, owner: _o, automaticMountFill: _m, ...v } = j;
    const out: JobView = { ...v, progress: { ...j.progress } };
    if (j.state === "queued" && queue === "detail") {
      const all = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
      const me = all.indexOf(j);
      const ahead = all.filter((x, i) => x.state === "running" || (x.state === "queued" && i < me));
      out.queue = { position: ahead.length, aheadCount: ahead.length, ahead: ahead.map((x) => ({ id: x.id, title: x.title, state: x.state })) };
    }
    return out;
  }

  /**
   * Other processes' jobs are read from the store (during a rollout the old pod still runs what the new one is polled for).
   * With `owner`, only the jobs of that owner (a job without one is nobody's).
   */
  list(owner?: string): JobView[] {
    const ordered = [
      ...Array.from(this.jobs.values(), (job) => ({ owner: job.owner, view: this.view(job, "none") })),
      ...(this.shared?.store.list(this.shared.scope) ?? []).filter((r) => !this.jobs.has(r.id))
        .map((row) => ({ owner: rowOwner(row), view: rowView(row) })),
    ].sort((a, b) => a.view.createdAt - b.view.createdAt);
    let position = ordered.filter(({ view }) => view.state === "running").length;
    const visible: JobView[] = [];
    for (const entry of ordered) {
      const { view } = entry;
      if (view.state === "queued") {
        view.queue = { position, aheadCount: position, ahead: [] };
        position++;
      }
      if (owner === undefined || entry.owner === owner) visible.push(view);
    }
    return visible.sort((a, b) => b.createdAt - a.createdAt);
  }

  private sharedView(row: JobRow, queue: "detail" | "none" = "detail"): JobView {
    const view = rowView(row);
    if (queue === "none" || view.state !== "queued") return view;
    const listed = this.list();
    const position = listed.find((j) => j.id === row.id)?.queue?.position;
    if (position == null) {
      // The row may have changed since the first read.
      const ahead = view.queue?.ahead ?? [];
      const count = view.queue?.position ?? ahead.length;
      return { ...view, queue: { position: count, aheadCount: count, ahead } };
    }
    const ahead = listed.filter((j) => j.state === "running" || (j.state === "queued" && j.queue?.position != null && j.queue.position < position))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(({ id, title, state }) => ({ id, title, state }));
    return { ...view, queue: { position, aheadCount: position, ahead } };
  }

  /** A queued or running job of `kind` whose params match: this process's own, or one only the shared store knows (another pod during a rollout). */
  findLive(kind: string, match: (params: any) => boolean): JobView | undefined {
    const ok = (s: string | null | undefined) => {
      try {
        return !!s && match(JSON.parse(s));
      } catch {
        return false;
      }
    };
    for (const j of this.jobs.values()) if (j.kind === kind && live(j.state) && ok(j.params)) return this.view(j);
    const r = this.shared?.store.list(this.shared.scope).find((x) => x.kind === kind && live(x.state) && !this.jobs.has(x.id) && ok(x.params));
    return r && this.sharedView(r);
  }

  runningScans(): JobView[] {
    const scan = (j: { kind: string; state: string }) => j.state === "running" && (j.kind === "size" || j.kind === "du");
    return [
      ...[...this.jobs.values()].filter(scan).map((j) => this.view(j, "none")),
      ...(this.shared?.store.list(this.shared.scope) ?? []).filter((j) => !this.jobs.has(j.id) && scan(j)).map((j) => this.sharedView(j)),
    ];
  }

  /**
   * True while another process holds a live job of `kinds` with matching params that runs now or was created before `self`
   * (the one created first goes first, so two processes never wait for each other). Rollout guard for 0.3.31, which has no writer lease: a lock is per process.
   * Removable once no such process can share the store file.
   */
  foreignAhead(kinds: string[], self: { id: string; createdAt: number }, match: (params: any) => boolean): boolean {
    const sh = this.shared;
    if (!sh) return false;
    return sh.store.list(sh.scope).some((r) => {
      if (!kinds.includes(r.kind) || !live(r.state) || r.owner === this.me || this.jobs.has(r.id)) return false;
      try {
        if (!r.params || !match(JSON.parse(r.params))) return false;
      } catch {
        return false;
      }
      return r.state === "running" || r.created_at < self.createdAt || (r.created_at === self.createdAt && r.id < self.id);
    });
  }

  /** Null means the shared store could not confirm the job's state. */
  stateOf(id: string): JobState | undefined | null {
    return this.jobs.get(id)?.state ?? this.shared?.store.stateOf(id, this.shared.scope);
  }

  /** The account that started a job (`create`'s `owner`), of this process or only in the shared store; undefined for none or an unknown id. */
  ownerOf(id: string): string | undefined {
    const j = this.jobs.get(id);
    if (j) return j.owner;
    const r = this.shared?.store.get(id, this.shared.scope);
    return r ? rowOwner(r) : undefined;
  }

  get(id: string, queue: "detail" | "none" = "detail"): JobView | undefined {
    const j = this.jobs.get(id);
    if (j) return this.view(j, queue);
    const r = this.shared?.store.get(id, this.shared.scope);
    return r && this.sharedView(r, queue);
  }

  cancel(id: string): JobView | undefined {
    const j = this.jobs.get(id);
    if (!j) {
      const r = this.shared?.store.get(id, this.shared.scope);
      if (r && live(r.state)) this.shared!.store.setCancel(id, this.shared!.scope); // its owner aborts it at the next tick
      return r && rowView(r);
    }
    if (j.state === "queued") {
      j.state = "canceled";
      j.finishedAt = Date.now();
      j.abort.abort();
      j.onDrop?.();
      this.save(j);
      this.ended(j);
    } else if (j.state === "running") {
      j.abort.abort();
    }
    return this.view(j);
  }

  /** Forget a finished job. */
  dismiss(id: string): boolean {
    const j = this.jobs.get(id);
    if (!j) {
      const r = this.shared?.store.get(id, this.shared.scope);
      if (!r || live(r.state)) return false;
      this.shared!.store.delete(id, this.shared!.scope);
      return true;
    }
    if (j.state === "queued" || j.state === "running") return false;
    this.shared?.store.delete(id, this.shared.scope);
    return this.jobs.delete(id);
  }

  /** Queued jobs of this process, and the age in seconds of the oldest (0 when none): for the metrics, nothing that names a job. */
  queuedStats(now = Date.now()): { count: number; oldestSeconds: number } {
    let count = 0;
    let oldest = Infinity;
    for (const j of this.jobs.values()) {
      if (j.state !== "queued") continue;
      count++;
      if (j.createdAt < oldest) oldest = j.createdAt;
    }
    return { count, oldestSeconds: count ? Math.max(0, (now - oldest) / 1000) : 0 };
  }

  get active(): number {
    return [...this.jobs.values()].filter((j) => j.state === "queued" || j.state === "running").length;
  }

  private prune() {
    const finished = [...this.jobs.values()].filter((j) => j.finishedAt).sort((a, b) => a.finishedAt! - b.finishedAt!);
    for (const j of finished.slice(0, Math.max(0, finished.length - this.keep))) this.jobs.delete(j.id);
    this.shared?.store.prune(this.shared.scope, this.keep, Date.now());
  }

  private save(j: Job) {
    if (!this.shared || this.stopping) return;
    this.arm();
    // a skipped write (busy database) is retried by tick
    j.dirty = !this.shared.store.put({
      id: j.id, scope: this.shared.scope, kind: j.kind, title: j.title, params: j.params ?? null, view: JSON.stringify(this.view(j, "none")),
      state: j.state, owner: this.me, beat: Date.now(), created_at: j.createdAt, finished_at: j.finishedAt ?? null,
    });
  }

  /** One heartbeat round. A busy database only skips it; nothing here waits. */
  tick() {
    const sh = this.shared;
    if (!sh || this.stopping) return;
    try {
      const now = Date.now();
      const all = [...this.jobs.values()];
      for (const j of all) if (j.dirty && !live(j.state)) this.save(j);
      const mine = all.filter((j) => live(j.state));
      let promoted = false;
      for (const j of mine) {
        if (j.origin !== "cli" && j.origin !== "groups") continue;
        const row = sh.store.get(j.id, sh.scope);
        if (!row || row.owner !== this.me) continue;
        const origin = rowView(row).origin;
        if (origin !== j.origin) {
          j.origin = origin;
          promoted = true;
        }
        if (this.abandonable(j.kind, j.origin)) j.seenAt = Math.max(j.seenAt ?? 0, row.seen_at ?? 0) || undefined;
      }
      const lost = sh.store.beatAll(this.me, mine.map((j) => ({ id: j.id, view: JSON.stringify(this.view(j, "none")) })), now);
      if (!lost) {
        // busy: skip the whole round (noted at most once a minute)
        if (now - this.lastSkipLog > 60_000) {
          this.lastSkipLog = now;
          console.error(JSON.stringify({ slow: "job-beat-skipped", jobs: mine.map((j) => j.id) }));
        }
        return;
      }
      for (const id of lost) {
        const j = this.jobs.get(id)!;
        const r = sh.store.get(id, sh.scope);
        if (!r) this.save(j); // the first write was skipped
        else if (r.owner !== this.me) {
          // adopted elsewhere: stop here and persist nothing
          this.jobs.delete(id);
          j.abort.abort();
          this.idleCheck(); // (the job left the queue: the fill may be the next)
        }
      }
      for (const id of sh.store.canceled(this.me)) this.cancel(id);
      if (promoted) this.pump();
      for (const r of sh.store.orphans(sh.scope, this.me, now - (sh.leaseMs ?? 30_000))) {
        if (this.jobs.has(r.id) || this.adopting.has(r.id)) continue;
        const v = rowView(r);
        const seen = Math.max(r.seen_at ?? 0, v.seenAt ?? 0);
        if (this.abandonable(r.kind, v.origin) && seen > 0 && now - seen > this.abandonMs) {
          // a CLI du whose client was last seen longer ago than the grace period: it gave up, so forget the job instead of walking for no one (unknown = adopt)
          sh.store.dropLive(r, v.origin);
          continue;
        }
        if (v.origin === "groups") {
          // a scan of the fill is never adopted: the fill of the next process lists the folders that still have no size
          sh.store.dropLive(r, v.origin);
          continue;
        }
        if (r.params && sh.rebuild?.[r.kind]) {
          if (sh.store.claim(r.id, r.owner, r.beat, this.me, now)) void this.adopt(r);
        } else sh.store.failClaim(r, this.me, JSON.stringify(this.interrupted(r, now)), now);
      }
    } catch {
      /* try again next tick */
    }
  }

  private interrupted(r: JobRow, now: number) {
    return { ...rowView(r), state: "failed", error: "Interrupted by an agent restart. Start it again.", finishedAt: now };
  }

  /** Rebuild a claimed job; if that fails it is marked failed (a busy write is found again by the next tick as our own orphan). */
  private async adopt(r: JobRow) {
    const sh = this.shared!;
    this.adopting.add(r.id);
    try {
      const params = JSON.parse(r.params!);
      const b = await sh.rebuild![r.kind]!(params, { title: r.title });
      const v = rowView(r);
      this.create(r.kind, r.title, b.run, b.onDrop, b.gate, { params, id: r.id, createdAt: r.created_at, origin: v.origin });
      // a client of the old owner may still be polling: it gets the grace period from now on, not from a seen time that was never recorded
      this.jobs.get(r.id)!.seenAt = Math.max(r.seen_at ?? 0, v.seenAt ?? 0) || Date.now();
    } catch {
      const now = Date.now();
      sh.store.put({ ...r, view: JSON.stringify(this.interrupted(r, now)), state: "failed", owner: this.me, beat: now, finished_at: now });
    } finally {
      this.adopting.delete(r.id);
    }
  }

  /**
   * Shutdown: abort what runs (their catch blocks clean staging), wait up to `ms`, then hand the live rows over at once (beat 0).
   * Nothing is persisted as canceled: the next process rebuilds or fails them. The rows of the fill's scans (origin `groups`) are deleted instead.
   */
  async interrupt(ms = 3000) {
    this.stopping = true;
    this.unwatch?.();
    for (const j of this.jobs.values()) {
      if (!live(j.state)) continue;
      j.abort.abort();
      // a scan of the fill is never handed over: its row goes, and the next process lists the folders again (nothing is saved after this: `stopping`)
      if (j.origin === "groups" && this.shared) {
        const row = this.shared.store.get(j.id, this.shared.scope);
        if (row?.owner === this.me) this.shared.store.dropLive(row, "groups");
      }
    }
    for (const end = Date.now() + ms; this.running > 0 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    this.shared?.store.release(this.me);
  }

  private canStart(): boolean {
    let fills = 0;
    for (const j of this.jobs.values()) if (j.state === "running" && Jobs.lowest(j)) fills++;
    if (!this.lanes) return this.running - fills < this.concurrency;
    let big = 0;
    for (const j of this.jobs.values()) if (j.state === "running" && j.big && !Jobs.lowest(j)) big++;
    return this.running - fills - big < this.concurrency && this.running - fills < this.lanes.maxTotal;
  }

  /** Mark long-running jobs big (sticky) and start what that frees room for. */
  private recheck() {
    let any = false;
    for (const j of this.jobs.values()) {
      if (j.state !== "running") continue;
      any = true;
      if (!j.big && this.lanes!.isBig(this.view(j))) j.big = true;
    }
    if (!any && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.pump();
  }

  /**
   * Runs (in a microtask, after the job that ended has been saved) each time no job of this process is queued or running. The fill of the group sizes
   * (group-fill.ts) makes its next job here: it never has a job waiting in the queue, so a job that waits holds no lock.
   */
  onIdle?: () => void;
  onMountFillIdle?: () => void;

  /** True while no job of this process is queued or running. */
  get idle(): boolean {
    for (const j of this.jobs.values()) if (live(j.state)) return false;
    return true;
  }

  idleExceptMountFills(fills: ReadonlyMap<string, unknown>): boolean {
    for (const j of this.jobs.values()) {
      if (live(j.state) && !(j.automaticMountFill && Jobs.lowest(j) && j.path && fills.has(j.path))) return false;
    }
    return true;
  }

  foregroundRunning(fill: AbortSignal): boolean {
    let foreground = false;
    for (const j of this.jobs.values()) {
      if (j.state !== "running" || Jobs.lowest(j)) continue;
      if (j.abort.signal === fill) return false;
      foreground = true;
    }
    return foreground;
  }

  private ended(j: Job) {
    const done = j.onEnd;
    j.onEnd = undefined;
    try {
      done?.(j.state);
    } catch {
      /* the job's own end hook must never break the queue */
    }
    this.idleCheck();
  }

  private idleCheck() {
    if (this.onMountFillIdle) queueMicrotask(() => this.onMountFillIdle?.());
    if (this.onIdle && this.idle) queueMicrotask(() => this.onIdle?.());
  }

  /** The live jobs of this process that have this origin. */
  liveByOrigin(origin: JobOrigin): JobView[] {
    return [...this.jobs.values()].filter((j) => live(j.state) && j.origin === origin).map((j) => this.view(j, "none"));
  }

  /**
   * A person (or the CLI) joined a job of the lowest priority: the job takes their origin, so it no longer waits behind other jobs, and the queue is looked at
   * again. A job that is not live, or has that origin already, is left alone.
   */
  setOrigin(id: string, origin: "cli" | "ui"): JobView | undefined {
    if (this.stopping) return;
    const j = this.jobs.get(id);
    if (!j) {
      const row = this.shared?.store.promote(id, this.shared.scope, origin);
      return row && this.sharedView(row);
    }
    if (!live(j.state)) return;
    if (j.origin === "groups" || (j.origin === "cli" && origin === "ui")) {
      j.origin = origin;
      this.save(j);
      this.pump();
    }
    return this.view(j);
  }

  /** A job of the lowest priority: it never takes a slot that another job waits for (see `pump`). */
  private static lowest = (j: Job) => j.origin === "groups";

  private pump() {
    if (this.stopping) return;
    // Two passes: every other job first, then the lowest priority ones, when no other job waits to start and none of them runs.
    for (const lowest of [false, true]) {
      for (const j of this.jobs.values()) {
        if (j.state !== "queued" || j.gated || Jobs.lowest(j) !== lowest) continue;
        if (lowest && !this.canStartLowest(j)) continue;
        // an urgent job starts whatever the limit says; the others wait for room (and a later urgent job is still looked at)
        if (!j.urgent && !this.canStart()) continue;
        this.start(j);
      }
    }
  }

  private canStartLowest(candidate: Job): boolean {
    let fills = 0;
    for (const j of this.jobs.values()) {
      if (Jobs.lowest(j)) {
        if (j.state === "running" && (!candidate.automaticMountFill || !j.automaticMountFill || ++fills >= 2)) return false;
      } else if (j.state === "running" || (j.state === "queued" && !j.gated)) return false;
    }
    return true;
  }

  private start(j: Job) {
    if (this.lanes && !this.timer) {
      this.timer = setInterval(() => this.recheck(), this.lanes.checkMs ?? 1000);
      this.timer.unref();
    }
    this.running++;
    j.state = "running";
    j.startedAt = Date.now();
    this.save(j);
    void j
      .run({ signal: j.abort.signal, progress: j.progress })
      .then((r) => {
        if (j.abort.signal.aborted) {
          j.state = "canceled";
        } else {
          j.state = "done";
          j.result = r;
        }
      })
      .catch((e) => {
        if (j.abort.signal.aborted) j.state = "canceled";
        else {
          j.state = "failed";
          j.error = this.mapErr(e);
        }
      })
      .finally(() => {
        j.finishedAt = Date.now();
        this.save(j);
        this.running--;
        this.ended(j);
        this.prune();
        this.pump();
      });
  }
}

/** Longest `?wait=` a job request may ask for, in seconds. */
export const MAX_JOB_WAIT_S = 30;

/** The `wait` query value in seconds: 0 when absent. Anything but a whole number from 0 to MAX_JOB_WAIT_S is an error message. */
export function jobWait(v: string | undefined): number | string {
  if (v === undefined) return 0;
  if (!/^\d+$/.test(v) || Number(v) > MAX_JOB_WAIT_S) return `wait must be a whole number of seconds from 0 to ${MAX_JOB_WAIT_S}`;
  return Number(v);
}

/**
 * Long poll: the job as it is once it has ended (not queued or running), or as it is after `seconds`, or when the client goes away.
 * `read` also keeps the job alive (see `Jobs.touch`).
 */
export async function untilEnded(read: () => JobView | undefined, seconds: number, signal?: AbortSignal): Promise<JobView | undefined> {
  const end = Date.now() + seconds * 1000;
  let v = read();
  while (v && (v.state === "queued" || v.state === "running") && Date.now() < end && !signal?.aborted) {
    await new Promise((r) => setTimeout(r, 50));
    v = read();
  }
  return v;
}
