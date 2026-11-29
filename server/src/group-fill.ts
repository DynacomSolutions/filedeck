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

/** What the fill asks of the size job queue (props.ts). */
export interface FillHost {
  /**
   * Queues a size scan of the lowest priority. "live": one is queued or runs for this folder already, so none is made. "refused": this process is stopping.
   * "skipped": the folder cannot be scanned (it is outside the agent's root).
   */
  queue(path: string): "queued" | "live" | "refused" | "skipped";
  live(path: string): LiveScan | undefined;
}

/**
 * Fills the sizes of the group folders (docs/storage-groups.md, "Fill the sizes").
 *
 * When the rules are loaded (the agent starts, or its rules file changes), `load` reads the stored size of every folder the rules need and queues a size scan for each
 * one that has none, or whose stored size is stale. The scans go through the size job queue at its lowest priority, so they wait for every other job and run one at a
 * time, and the walk keeps its CPU pacing. A folder is asked for once for the life of the process: a rules change queues only the folders it adds, and a folder that
 * no rule needs any more is left alone. Nothing here runs on a timer. After the first scan, the change watcher keeps the sizes current.
 *
 * A stale size is queued again only when it was not caused by errors of its walk (a walk that met unreadable folders would meet them again).
 */
export class GroupFill {
  private readonly asked = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();
  queuedTotal = 0;

  constructor(private readonly o: {
    host: FillHost;
    /** one read of what the rules need (AgentGroupReader.survey) */
    survey: (rules: GroupRule[]) => Promise<GroupVisit[]>;
    log?: (line: string) => void;
  }) {}

  /** Reads the stored sizes for `rules` and queues the scans that are missing. Resolves with the folders queued by this call. Calls run one after the other. */
  load(rules: GroupRule[]): Promise<string[]> {
    const run = this.tail.then(() => this.plan(rules));
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async plan(rules: GroupRule[]): Promise<string[]> {
    const queued: string[] = [];
    const visits = await this.o.survey(rules);
    for (const { path, row } of visits) {
      if (this.asked.has(path)) continue;
      this.asked.add(path);
      if (row && !(row.stale && row.errors === 0)) continue;
      const answer = this.o.host.queue(path);
      if (answer === "queued") queued.push(path);
      // (stopping: ask again at the next start)
      else if (answer === "refused") this.asked.delete(path);
    }
    this.queuedTotal += queued.length;
    if (queued.length) this.o.log?.(`groups: queued ${queued.length} size scan${queued.length === 1 ? "" : "s"} for the group folders`);
    return queued;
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
      } else if (row) done++;
    }
    return live ? { state: running ? "scanning" : "queued", folders: folders.size, done, entries, bytes } : undefined;
  }
}
