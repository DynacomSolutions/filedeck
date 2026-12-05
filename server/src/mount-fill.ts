import path from "node:path";
import fs from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { Config } from "./config.ts";
import type { FillHost } from "./group-fill.ts";
import type { Jobs } from "./jobs.ts";
import { fillDirectory, fillMountPolicy, type FillMountPolicy } from "./mounts.ts";
import { isScanDenied } from "./readonly.ts";
import type { SizeStore } from "./size-store.ts";

export interface RepairEvidence { path: string; scannedAt: number; identity?: string }
export interface FillScan { identity?: string; repair?: RepairEvidence }

const MAX_REPAIRS = 1024;
const RETRY_MS = 60_000;
const YIELD_MS = 25;

/** Recheck the same evidence under the scan lock before a repair writes rows. */
export async function repairTarget(cfg: Config, sizes: SizeStore, policy: FillMountPolicy, evidence: RepairEvidence) {
  const p = evidence.path;
  if (!policy.eligible(p) || policy.identity(p) !== evidence.identity || isScanDenied(cfg.scanDeny, p)) return;
  const row = await sizes.treeTop(p);
  if (!row || row.partial || row.scanned_at !== evidence.scannedAt) return;
  if (!(await fillDirectory(cfg.root, p, policy))) {
    for (let parent = path.posix.dirname(p); parent !== p; parent = path.posix.dirname(parent)) {
      if (policy.eligible(parent) && !isScanDenied(cfg.scanDeny, parent) && await fillDirectory(cfg.root, parent, policy)) return parent;
      if (parent === "/") break;
    }
    return;
  }
  if (sizes.missedCoverage(p, row.scanned_at) || sizes.markedSince(p, row.scanned_at)) return p;
  if (!row.tot.bytes && !row.tot.disk && !row.tot.files && !row.tot.dirs) return;
  const dir = await fs.opendir(path.join(cfg.root, p));
  try {
    if (!(await dir.read())) return p;
  } finally {
    await dir.close();
  }
}

/** Queue one mount at a time. The walk itself discovers and stores its children. */
export function mountFill(cfg: Config, jobs: Jobs, sizes: SizeStore, host: FillHost) {
  let reload = false;
  let working = false;
  let active = false;
  let known = new Map<string, string | undefined>();
  const pending = new Map<string, FillScan>();
  const repairs = new Map<string, RepairEvidence>();
  const failures = new Map<string, number>();

  function kick() {
    if (working || active || !jobs.idle || jobs.isStopping || sizes.stopping || (!reload && !pending.size && !repairs.size)) return;
    working = true;
    void run().catch((e: Error) => console.error(`mount fill: ${e.message}`)).finally(() => {
      working = false;
      kick();
    });
  }

  async function run() {
    await pause(YIELD_MS);
    if (!jobs.idle || jobs.isStopping) return;
    await sizes.whenWriter();
    if (reload) {
      reload = false;
      const policy = await fillMountPolicy(cfg.root, cfg.procMounts, cfg.kubeletPodsDir);
      const next = new Map(policy.mounts.map(({ mountpoint }) => [mountpoint, policy.identity(mountpoint)]));
      for (const p of pending.keys()) if (!next.has(p)) pending.delete(p);
      for (const [p, identity] of next) {
        if ((!known.has(p) || known.get(p) !== identity) && !isScanDenied(cfg.scanDeny, p)) pending.set(p, { identity });
      }
      known = next;
    }
    if (!jobs.idle || jobs.isStopping) return;
    const repair = repairs.entries().next().value;
    const candidate = repair ? [repair[0], { repair: repair[1] }] as const : pending.entries().next().value;
    if (!candidate) return;
    const [p, scan] = candidate;
    if ((failures.get(p) ?? 0) > Date.now()) {
      repairs.delete(p);
      pending.delete(p);
      return;
    }
    active = true;
    const result = host.start(p, (outcome) => {
      active = false;
      if (outcome !== "canceled") {
        if (repair) repairs.delete(p);
        else pending.delete(p);
      }
      if (outcome === "failed") {
        failures.delete(p);
        failures.set(p, Date.now() + RETRY_MS);
        if (failures.size > MAX_REPAIRS) failures.delete(failures.keys().next().value!);
      }
      kick();
    }, scan);
    if (result !== "started") {
      active = false;
      if (repair) repairs.delete(p);
      else pending.delete(p);
    }
  }

  jobs.onMountFillIdle = kick;
  sizes.onStaleCachedSize = (paths) => {
    for (const [p, evidence] of paths) {
      if (repairs.has(p) || isScanDenied(cfg.scanDeny, p) || (failures.get(p) ?? 0) > Date.now()) continue;
      if (repairs.size >= MAX_REPAIRS) break;
      repairs.set(p, evidence);
    }
    kick();
  };
  return () => {
    if (!cfg.mountFill) return;
    reload = true;
    kick();
  };
}
