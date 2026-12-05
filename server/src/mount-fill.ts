import path from "node:path";
import fs from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { Config } from "./config.ts";
import type { FillHost, FillRun } from "./group-fill.ts";
import type { Jobs } from "./jobs.ts";
import { fillDirectory, fillMountPolicy, type FillMountPolicy } from "./mounts.ts";
import { isScanDenied } from "./readonly.ts";
import type { SizeStore } from "./size-store.ts";

export interface RepairEvidence { path: string; scannedAt: number; identity?: string }
export interface FillScan { identity?: string; repair?: RepairEvidence }

const MAX_REPAIRS = 1024;
const RETRY_MS = 60_000;
const MAX_RETRIES = 3;
const YIELD_MS = 25;

const repairKey = (target: string, evidence: RepairEvidence) =>
  JSON.stringify([target, evidence.path, evidence.scannedAt, evidence.identity]);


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
export function mountFill(cfg: Config, jobs: Jobs, sizes: SizeStore, host: FillHost, retryMs = RETRY_MS) {
  let reload = false;
  let working = false;
  let active = false;
  let known = new Map<string, string | undefined>();
  type Candidate = { scan: FillScan; run: FillRun; retries: number; readyAt: number };
  const pending = new Map<string, Candidate>();
  const repairs = new Map<string, Candidate>();
  const exhausted = new Map<string, number>();
  let wake: NodeJS.Timeout | undefined;
  const enqueue = (queue: Map<string, Candidate>, p: string, scan: FillScan) => {
    queue.set(p, { scan, run: { resume: { stamps: [] } }, retries: 0, readyAt: 0 });
  };

  function kick() {
    if (working || active || !jobs.idle || jobs.isStopping || sizes.stopping) return;
    clearTimeout(wake);
    const now = performance.now();
    if (!reload) {
      let next = Infinity;
      for (const queue of [pending, repairs]) for (const candidate of queue.values()) {
        next = Math.min(next, candidate.readyAt);
      }
      if (next > now) {
        if (next < Infinity) {
          wake = setTimeout(kick, next - now);
          wake.unref();
        }
        return;
      }
    }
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
        if ((!known.has(p) || known.get(p) !== identity) && !isScanDenied(cfg.scanDeny, p)) {
          pending.delete(p);
          enqueue(pending, p, { identity });
        }
      }
      known = next;
    }
    if (!jobs.idle || jobs.isStopping) return;
    const now = performance.now();
    const ready = (queue: Map<string, Candidate>) => {
      for (const entry of queue) if (entry[1].readyAt <= now) return entry;
    };
    const mount = ready(pending);
    const queue = mount ? pending : repairs;
    const entry = mount ?? ready(repairs);
    if (!entry) return;
    const [p, candidate] = entry;
    active = true;
    const result = host.start(p, (outcome) => {
      active = false;
      queue.delete(p);
      if (outcome === "canceled") queue.set(p, candidate);
      if (outcome === "failed" || outcome === "timedOut") {
        if (candidate.retries < MAX_RETRIES) {
          const delay = retryMs * 2 ** candidate.retries;
          queue.set(p, { ...candidate, retries: candidate.retries + 1, readyAt: performance.now() + delay });
        } else if (candidate.scan.repair) {
          if (exhausted.size >= MAX_REPAIRS) exhausted.delete(exhausted.keys().next().value!);
          exhausted.set(repairKey(p, candidate.scan.repair), performance.now() + RETRY_MS);
        }
      }
      kick();
    }, candidate.scan, candidate.run);
    if (result !== "started") {
      active = false;
      queue.delete(p);
    }
  }

  jobs.onMountFillIdle = kick;
  sizes.onStaleCachedSize = (paths) => {
    const now = performance.now();
    for (const [p, evidence] of paths) {
      const key = repairKey(p, evidence);
      if ((exhausted.get(key) ?? 0) > now) continue;
      exhausted.delete(key);
      if (repairs.has(p) || isScanDenied(cfg.scanDeny, p)) continue;
      if (repairs.size >= MAX_REPAIRS) break;
      enqueue(repairs, p, { repair: evidence });
    }
    kick();
  };
  return () => {
    if (!cfg.mountFill) return;
    reload = true;
    kick();
  };
}
