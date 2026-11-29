import fs from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import { groupStorage, type MeasuredDrive, type StoredGroupSize } from "./group-engine.ts";
import type { GroupFill, GroupVisit } from "./group-fill.ts";
import { GroupMetrics } from "./group-metrics.ts";
import { DriveMap, groupMounts, isStorageMount } from "./group-mounts.ts";
import type { GroupRule } from "./group-rules.ts";
import type { StorageNode } from "./group-types.ts";

export interface AgentGroups extends StorageNode {
  drives: MeasuredDrive[];
  labels: { name: string; match: Record<string, string> }[];
}

export class AgentGroupReader {
  readonly metrics = new GroupMetrics("groups");
  private pending?: Promise<AgentGroups>;
  private previous?: { at: number; ttlMs: number; result: AgentGroups };

  /** the fill of the group sizes, when this agent has one: its running scans show in the answer (see GroupFill.annotate) */
  fill?: GroupFill;

  constructor(
    private readonly cfg: Pick<Config, "node" | "root" | "procMounts">,
    /** the rules, or a function that gives the rules now (the rules file may change while the agent runs) */
    private readonly rules: GroupRule[] | (() => GroupRule[]),
    private readonly stored: (p: string) => Promise<StoredGroupSize | null>,
  ) {}

  private get current(): GroupRule[] {
    return typeof this.rules === "function" ? this.rules() : this.rules;
  }

  /** The rules changed: the next read measures again. */
  rulesChanged(): void {
    this.previous = undefined;
  }

  /** The folders that `rules` need a stored size of, each with the size stored now. Reads the stores; never cached. */
  async survey(rules: GroupRule[]): Promise<GroupVisit[]> {
    const visits: GroupVisit[] = [];
    await this.measure(rules, (path, row, group) => void visits.push({ path, row, group }));
    return visits;
  }

  read(): Promise<AgentGroups> {
    if (this.previous && Date.now() - this.previous.at < this.previous.ttlMs) return Promise.resolve(this.previous.result);
    return this.pending ??= this.collect().finally(() => { this.pending = undefined; });
  }

  private async collect(): Promise<AgentGroups> {
    this.metrics.requests++;
    const { node } = this.cfg;
    const rules = this.current;
    try {
      const visits: GroupVisit[] = [];
      const drives = await this.measure(rules, this.fill && ((path, row, group) => void visits.push({ path, row, group })));
      this.fill?.annotate(drives, visits);
      if (drives.some((drive) => drive.usedBytes === null)) this.metrics.errors++;
      else this.metrics.lastSuccess = Date.now();
      const result = {
        node, drives,
        labels: rules.filter((rule) => Object.keys(rule.labels).length).map((rule) => ({ name: rule.name, match: rule.labels })),
      };
      // an answer with a group in the first scan is kept for less time, so its progress moves
      const scanning = drives.some((drive) => drive.groups.some((group) => group.scanning));
      this.previous = { at: Date.now(), ttlMs: scanning ? 2_000 : 10_000, result };
      return result;
    } catch (error) {
      this.metrics.errors++;
      throw error;
    }
  }

  private async measure(rules: GroupRule[], visit?: (path: string, row: StoredGroupSize | null, group: string) => void): Promise<MeasuredDrive[]> {
    const { root, procMounts } = this.cfg;
    const mounts = await groupMounts(root, procMounts);
    if (process.platform === "linux" && !mounts.length) throw new Error("mount table unavailable");
    const hostSys = path.join(root, "sys");
    const sys = await fs.access(path.join(hostSys, "class/block")).then(() => hostSys, () => "/sys");
    const driveMap = new DriveMap(sys, path.join(root, "dev"));
    const mapped = await Promise.all(mounts.map(async (mount) => ({
      ...mount,
      ...isStorageMount(mount) ? await driveMap.describe(mount) : { fsKey: mount.dev, drives: [] },
    })));
    return groupStorage(mapped, rules, this.stored, async (p) => {
      const target = path.join(root, p);
      const s = await fs.statfs(target).catch(() => null);
      return s && { used: (s.blocks - s.bfree) * s.bsize, capacity: s.blocks * s.bsize };
    }, isStorageMount, async (p) => {
      return fs.stat(path.join(root, p)).then(
        (info) => info.dev,
        (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined,
      );
    }, visit);
  }
}
