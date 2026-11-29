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

/** How a scan of the fill ended. */
export type FillOutcome = "done" | "failed" | "canceled";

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
  start(path: string, ended: (outcome: FillOutcome) => void): "started" | "live" | "refused" | "skipped";
  live(path: string): LiveScan | undefined;
}

/**
 * Fills the sizes of the group folders (docs/storage-groups.md, "Fill the sizes").
 *
 * When the rules are loaded (the agent starts, or its rules file changes), `load` reads the stored size of every folder the rules need and puts each one that has none
 * (or whose stored size is stale and older than the revalidate interval) in a list kept here. The list is not the job queue: a scan is made only when no job is queued or
 * running, one at a time, and the next one when that job ends. So no scan waits in the queue with the lock of its folder held, and nothing of the fill is in the job
 * store while it waits. The scans have the lowest priority, and keep the CPU pacing of the walk. Nothing here runs on a timer: the queue's idle event and the end of the
 * job drive it. A folder is asked for once for the life of the process, so a rules change adds only the new folders; a scan that failed or was cancelled is asked for
 * again at the next load. A folder that no rule needs any more is left alone. After the first scan, the change watcher keeps the sizes current.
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

  constructor(private readonly o: {
    host: FillHost;
    /** one read of what the rules need (AgentGroupReader.survey) */
    survey: (rules: GroupRule[]) => Promise<GroupVisit[]>;
    log?: (line: string) => void;
    /** a stale size younger than this (the agent's revalidate interval) is not scanned again: the watcher or the next read revalidates it */
    revalidateMs?: number;
    now?: () => number;
  }) {
    o.host.onIdle(() => this.next());
  }

  /** The folders that wait for their scan, in order. */
  get pending(): readonly string[] {
    return this.waiting;
  }

  /** Reads the stored sizes for `rules` and lists the scans that are missing. Resolves with the folders listed by this call. Calls run one after the other. */
  load(rules: GroupRule[]): Promise<string[]> {
    const run = this.tail.then(() => this.plan(rules));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async plan(rules: GroupRule[]): Promise<string[]> {
    const listed: string[] = [];
    const now = (this.o.now ?? Date.now)();
    for (const { path, row } of await this.o.survey(rules)) {
      if (this.asked.has(path)) continue;
      this.asked.add(path);
      if (row && !(row.stale && row.errors === 0 && now - row.scannedAt >= (this.o.revalidateMs ?? 0))) continue;
      // (a scan that is queued or runs already, from a person or the CLI, stores the size: none is made)
      if (this.o.host.live(path) || this.current?.path === path) continue;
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
    while (!this.current && this.waiting.length) {
      if (!this.o.host.idle()) return;
      const path = this.waiting[0]!;
      const answer = this.o.host.start(path, (outcome) => this.ended(path, outcome));
      this.waiting.shift();
      if (answer === "refused") {
        // (stopping: ask again at the next start)
        this.asked.delete(path);
        for (const p of this.waiting.splice(0)) this.asked.delete(p);
        return;
      }
      if (answer === "started") {
        this.current = { path, startedAt: (this.o.now ?? Date.now)() };
        this.started++;
        this.o.log?.(`groups: size scan of ${path} started`);
      }
    }
  }

  private ended(path: string, outcome: FillOutcome): void {
    const seconds = Math.round(((this.o.now ?? Date.now)() - (this.current?.startedAt ?? 0)) / 100) / 10;
    this.current = undefined;
    // a scan that failed or was cancelled is asked for again at the next load
    if (outcome !== "done") this.asked.delete(path);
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
