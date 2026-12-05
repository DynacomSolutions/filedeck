import type { FillScan } from "./mount-fill.ts";
import type { StoredGroupSize } from "./group-engine.ts";
import type { GroupRule } from "./group-rules.ts";
import type { GroupScanning, StorageDrive, StorageGroup } from "./group-types.ts";

/** A folder that a group needs a stored size of, as the group engine read it: `row` is null when none is stored. */
export interface GroupVisit {
  path: string;
  row: StoredGroupSize | null;
  group: string;
}

/** A size scan of a folder, queued or running. */
export interface LiveScan {
  state: "queued" | "running";
  entries: number;
  bytes: number;
}

/** how often a paused fill looks again */
const PAUSE_RECHECK_MS = 30_000;

/** How a scan of the fill ended. */
export type FillOutcome = "done" | "failed" | "canceled" | "timedOut";

/** What the fill asks of the size job queue (props.ts). */
export interface FillHost {
  /** True while no job of the queue is queued or running. */
  idle(): boolean;
  /** `cb` runs each time the queue becomes idle (a job ended and nothing else is live). */
  onIdle(cb: () => void): void;
  /**
   * Starts one size scan of the lowest priority, and calls `ended` once when the job reaches its end. "live": a scan is queued or runs for this folder already, so none is
   * made. "refused": this process is stopping. "skipped": the folder cannot be scanned (it is outside the agent's root).
   */
  start(path: string, ended: (outcome: FillOutcome) => void, mountFill?: FillScan): "started" | "live" | "refused" | "skipped";
  live(path: string): LiveScan | undefined;
  /** Stops the scan of this folder that this fill started (a running or queued one); its end is reported with "canceled". */
  cancel?(path: string): void;
}

/**
 * Fills the sizes of the group folders (docs/storage-groups.md, "Fill the sizes").
 *
 * When the rules are loaded (the agent starts, or its rules file changes), `load` reads the stored size of every folder the rules need and puts each one that has none
 * (or whose stored size is stale and older than the revalidate interval) in a list kept here. The list is not the job queue: a scan is made only when no job is queued or
 * running, one at a time, and the next one when that job ends. So no scan waits in the queue with the lock of its folder held, and nothing of the fill is in the job
 * store while it waits. The scans have the lowest priority, and keep the CPU pacing of the walk. Nothing here runs on a timer: the queue's idle event and the end of the
 * job drive it. A folder is asked for once for the life of the process, so a rules change adds only the new folders; a scan that failed or was cancelled is asked for
 * again at the next load; one that a person's scan cancelled goes back in the list. Just before a scan starts the stored size is read again, and a folder that a person scanned while it waited is dropped. A folder that no rule needs any more is left alone. After the first scan, the change watcher keeps the sizes current.
 *
 * A stale size is scanned again only when its last walk had no errors (a walk that met unreadable folders would meet them again).
 */
export class GroupFill {
  private readonly asked = new Set<string>();
  private readonly waiting: string[] = [];
  private current: { path: string; startedAt: number } | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  /** folders put in the list, and scans started, for the life of the process */
  listed = 0;
  started = 0;

  private starting = false;
  private again = false;
  /** no scan starts before this time (the gap after a scan) */
  private notBefore = 0;
  private wake: NodeJS.Timeout | undefined;
  private budget: NodeJS.Timeout | undefined;
  /** folders left out (excluded, or stopped at their time budget), and counts for metrics */
  readonly skipped = new Set<string>();
  excluded = 0;
  overBudget = 0;
  pausedChecks = 0;
  /** scans stopped at the time budget, per folder: the retry waits longer each time (the rows a scan wrote stay, so each try goes on from there) */
  private readonly budgetStops = new Map<string, number>();
  private readonly retryTimers = new Set<NodeJS.Timeout>();

  constructor(private readonly o: {
    host: FillHost;
    /** one read of what the rules need (AgentGroupReader.survey) */
    survey: (rules: GroupRule[]) => Promise<GroupVisit[]>;
    /** the stored size of one folder now: read again just before a scan starts, because a person may have scanned the folder while it waited */
    stored?: (path: string) => Promise<StoredGroupSize | null>;
    log?: (line: string) => void;
    /** a stale size younger than this (the agent's revalidate interval) is not scanned again: the watcher or the next read revalidates it */
    revalidateMs?: number;
    now?: () => number;
    /** a folder for which this says true is never scanned by the fill (build caches, container stores): it is listed in the log once */
    exclude?: (path: string) => boolean;
    eligible?: (path: string) => Promise<boolean>;
    /** wait this long after a scan before the next one starts (default 0: the agent sets 2 s, FILEDECK_GROUPS_FILL_GAP_MS) */
    gapMs?: number;
    /** a scan that runs longer than this is stopped; the partial rows stay, and its folder is tried again after a growing wait (retryMs) (default 0 = no limit: the agent sets 15 min, FILEDECK_GROUPS_FILL_BUDGET_MS) */
    budgetMs?: number;
    /** the first wait before a folder stopped at its budget is tried again (default 1 h); it doubles each time up to `retryMaxMs` (default 24 h) */
    retryMs?: number;
    retryMaxMs?: number;
    /** true while the process is short of memory (heap high, the memory cgroup tight): no scan starts, and the fill looks again after 30 s */
    paused?: () => boolean;
  }) {
    o.host.onIdle(() => this.next());
  }

  /** The folders that wait for their scan, in order. */
  get pending(): readonly string[] {
    return this.waiting;
  }

  /**
   * Reads the stored sizes for `rules` and lists the scans that are missing. Resolves with the folders listed by this call. Calls run one after the other.
   * `stale: false` (at start, before the change watcher is ready and holds the writer lease, when every stored size looks stale) lists only the folders with no stored
   * size, and leaves the stale ones for a later load.
   */
  load(rules: GroupRule[], o: { stale?: boolean } = {}): Promise<string[]> {
    const run = this.tail.then(() => this.plan(rules, o.stale !== false));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Does a stored size (null: none) need a scan: none stored, or stale with no errors and older than the revalidate interval. */
  private needs(row: StoredGroupSize | null): boolean {
    return !row || (row.stale && row.errors === 0 && (this.o.now ?? Date.now)() - row.scannedAt >= (this.o.revalidateMs ?? 0));
  }

  private async plan(rules: GroupRule[], staleToo: boolean): Promise<string[]> {
    const listed: string[] = [];
    for (const { path, row } of await this.o.survey(rules)) {
      if (this.asked.has(path)) continue;
      if (this.o.exclude?.(path)) {
        this.asked.add(path);
        this.excluded++;
        this.skipped.add(path);
        this.o.log?.(`groups: ${path} is left out of the fill (excluded)`);
        continue;
      }
      // (a stale size that this load leaves alone is not decided: the load after the watcher is ready decides it)
      if (row && !staleToo && this.needs(row)) continue;
      this.asked.add(path);
      if (!this.needs(row)) continue;
      // (a scan that is queued or runs already, from a person or the CLI, stores the size: none is made)
      if (this.o.host.live(path) || this.current?.path === path || this.waiting.includes(path)) continue;
      this.waiting.push(path);
      listed.push(path);
    }
    this.listed += listed.length;
    if (listed.length) this.o.log?.(`groups: ${listed.length} group folder${listed.length === 1 ? "" : "s"} wait for a size scan (one at a time, when no other job runs)`);
    this.next();
    return listed;
  }

  /** Starts the next scan when none runs and no other job is queued or running. Called by `load`, by the end of a scan, and by the queue's idle event. */
  private next(): void {
    if (this.starting) {
      this.again = true;
      return;
    }
    this.starting = true;
    void this.run().catch((e: Error) => this.o.log?.(`groups: the fill failed (${e.message})`)).finally(() => {
      this.starting = false;
      if (this.again) {
        this.again = false;
        this.next();
      }
    });
  }

  private async run(): Promise<void> {
    while (!this.current && this.waiting.length) {
      if (!this.o.host.idle()) return;
      const now = (this.o.now ?? Date.now)();
      if (now < this.notBefore) return this.rest(this.notBefore - now);
      if (this.o.paused?.()) {
        this.pausedChecks++;
        return this.rest(PAUSE_RECHECK_MS);
      }
      const path = this.waiting[0]!;
      // (set before anything else is awaited or started: no other call of `next` starts a scan beside this one)
      this.current = { path, startedAt: (this.o.now ?? Date.now)() };
      let row: StoredGroupSize | null = null;
      try {
        row = (await this.o.stored?.(path)) ?? null;
      } catch {
        /* unreadable: scan it */
      }
      const eligible = await this.o.eligible?.(path).catch((e: Error) => {
        this.o.log?.(`groups: cannot check the scan policy for ${path} (${e.message})`);
        return false;
      }) ?? true;
      if (!this.o.host.idle()) {
        // another job came while the size was read: the folder keeps its place, and waits for the next idle event
        this.current = undefined;
        return;
      }
      if (!eligible) {
        this.waiting.shift();
        this.current = undefined;
        this.skipped.add(path);
        this.excluded++;
        continue;
      }
      if (!this.needs(row)) {
        // a person scanned it while it waited: nothing to do
        this.waiting.shift();
        this.current = undefined;
        this.o.log?.(`groups: size scan of ${path} not needed, a size is stored now`);
        continue;
      }
      const answer = this.o.host.start(path, (outcome) => this.ended(path, outcome));
      this.waiting.shift();
      if (answer !== "started") this.current = undefined;
      if (answer === "refused") {
        // (stopping: ask again at the next start)
        this.asked.delete(path);
        for (const p of this.waiting.splice(0)) this.asked.delete(p);
        return;
      }
      if (answer === "started") {
        if (this.current) this.current.startedAt = (this.o.now ?? Date.now)();
        this.started++;
        this.armBudget(path);
        this.o.log?.(`groups: size scan of ${path} started`);
      }
    }
  }

  /** One short timer, only while the fill waits for its gap or for memory: the queue's idle event does not come then. */
  private rest(ms: number): void {
    if (this.wake) return;
    this.wake = setTimeout(() => {
      this.wake = undefined;
      this.next();
    }, Math.max(10, ms));
    this.wake.unref();
  }

  /** The time budget of one scan: past it the scan is stopped, and its folder is tried again after a wait that doubles each time. */
  private armBudget(path: string): void {
    const ms = this.o.budgetMs ?? 0;
    if (!ms || !this.o.host.cancel) return;
    clearTimeout(this.budget);
    this.budget = setTimeout(() => {
      if (this.current?.path !== path) return;
      this.retryAfterBudget(path, ms);
      this.o.host.cancel!(path);
    }, ms);
    this.budget.unref();
  }

  private retryAfterBudget(path: string, ms: number): void {
    this.overBudget++;
    this.skipped.add(path);
    const tries = (this.budgetStops.get(path) ?? 0) + 1;
    this.budgetStops.set(path, tries);
    const wait = Math.min(this.o.retryMaxMs ?? 24 * 3600_000, (this.o.retryMs ?? 3600_000) * 2 ** (tries - 1));
    this.o.log?.(`groups: size scan of ${path} exceeded its time budget after ${Math.round(ms / 1000)} s. The next attempt starts in ${Math.round(wait / 60_000)} min.`);
    const t = setTimeout(() => {
      this.retryTimers.delete(t);
      this.skipped.delete(path);
      if (!this.waiting.includes(path) && this.current?.path !== path) this.waiting.push(path);
      this.next();
    }, wait);
    t.unref();
    this.retryTimers.add(t);
  }

  /** Stops the timers (the process is stopping). */
  close(): void {
    clearTimeout(this.wake);
    clearTimeout(this.budget);
    this.wake = this.budget = undefined;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
  }

  private ended(path: string, outcome: FillOutcome): void {
    clearTimeout(this.budget);
    this.budget = undefined;
    this.notBefore = (this.o.now ?? Date.now)() + (this.o.gapMs ?? 0);
    const seconds = Math.round(((this.o.now ?? Date.now)() - (this.current?.startedAt ?? 0)) / 100) / 10;
    this.current = undefined;
    // a scan that a person's scan cancelled (the folder overlaps it) goes back to the end of the list, for later. One that failed is asked for again at the next load.
    if (outcome === "canceled" && !this.waiting.includes(path) && !this.skipped.has(path)) this.waiting.push(path);
    if (outcome === "failed") this.asked.delete(path);
    if (outcome === "timedOut") this.retryAfterBudget(path, seconds * 1000);
    this.o.log?.(`groups: size scan of ${path} ${outcome} after ${seconds} s${this.waiting.length ? `, ${this.waiting.length} to go` : ""}`);
    this.next();
  }

  /**
   * Marks the groups of a read that have no stored size yet and whose folders are being scanned: "scanning" in place of "not stored".
   * `visits` are from the same read as `drives`.
   */
  annotate(drives: (Omit<StorageDrive, "groups"> & { groups: StorageGroup[] })[], visits: GroupVisit[]): void {
    const byGroup = new Map<string, Map<string, GroupVisit>>();
    for (const v of visits) {
      const folders = byGroup.get(v.group) ?? new Map<string, GroupVisit>();
      folders.set(v.path, v);
      byGroup.set(v.group, folders);
    }
    for (const drive of drives) {
      for (const group of drive.groups) {
        if (!group.notStored || group.unattributed) continue;
        const scanning = this.scanning(byGroup.get(group.name));
        if (scanning) group.scanning = scanning;
      }
    }
  }

  private scanning(folders: Map<string, GroupVisit> | undefined): GroupScanning | undefined {
    if (!folders) return undefined;
    let running = false;
    let live = false;
    let done = 0;
    let entries = 0;
    let bytes = 0;
    for (const { path, row } of folders.values()) {
      const scan = this.o.host.live(path);
      if (scan) {
        live = true;
        if (scan.state === "running") running = true;
        entries += scan.entries;
        bytes += scan.bytes;
      } else if (this.waiting.includes(path)) live = true;
      else if (row) done++;
    }
    return live ? { state: running ? "scanning" : "queued", folders: folders.size, done, entries, bytes } : undefined;
  }
}
