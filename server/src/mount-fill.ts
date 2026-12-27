import path from "node:path";
import fs from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";
import type { Config } from "./config.ts";
import type { FillHost, FillRun } from "./group-fill.ts";
import type { Jobs } from "./jobs.ts";
import { fillDirectory, fillMountPolicy, type FillMountPolicy } from "./mounts.ts";
import { isScanDenied, isScanExcluded } from "./readonly.ts";
import type { SizeStore } from "./size-store.ts";

export interface RepairEvidence { path: string; scannedAt: number; identity?: string }
export interface FillScan { identity?: string; repair?: RepairEvidence; coverageStart?: number }

const MAX_REPAIRS = 1024;
const RETRY_MS = 60_000;
const MAX_RETRIES = 3;
/** The first wait before a mount that changed during its walk is tried again; it doubles each time. */
const MOUNT_RETRY_MS = 1000;
const YIELD_MS = 25;

const repairKey = (target: string, evidence: RepairEvidence) =>
  JSON.stringify([target, evidence.path, evidence.scannedAt, evidence.identity]);


export function deniedMountSource(cfg: Config, policy: FillMountPolicy, p: string): boolean {
  return policy.sourcePaths(p).some((source) => !policy.eligible(source)
    || isScanDenied(cfg.scanDeny, source) || isScanExcluded(cfg.scanDeny, source));
}

const overlaps = (a: string, b: string) =>
  a === b || a === "/" || b === "/" || a.startsWith(b + "/") || b.startsWith(a + "/");

/** Recheck the same evidence under the scan lock before a repair writes rows. */
export async function repairTarget(cfg: Config, sizes: SizeStore, policy: FillMountPolicy, evidence: RepairEvidence) {
  const p = evidence.path;
  if (!policy.eligible(p) || deniedMountSource(cfg, policy, p) || policy.identity(p) !== evidence.identity || isScanDenied(cfg.scanDeny, p)) return;
  const row = await sizes.treeTop(p);
  if (!row || row.partial || row.scanned_at !== evidence.scannedAt) return;
  if (!(await fillDirectory(cfg.root, p, policy))) {
    for (let parent = path.posix.dirname(p); parent !== p; parent = path.posix.dirname(parent)) {
      if (policy.eligible(parent) && !deniedMountSource(cfg, policy, parent) && !isScanDenied(cfg.scanDeny, parent) && await fillDirectory(cfg.root, parent, policy)) return parent;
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

/** Queue up to two disjoint mounts. Each walk discovers and stores its children. */
export function mountFill(cfg: Config, jobs: Jobs, sizes: SizeStore, host: FillHost, retryMs = RETRY_MS, mountRetryMs = MOUNT_RETRY_MS) {
  let reload = false;
  let working = false;
  const active = new Map<string, string[]>();
  let policy: FillMountPolicy | undefined;
  let coverageStart = Infinity;
  const denied = new Set<string>();
  const paths = (p: string) => [p, ...(policy?.sourcePaths(p) ?? [])];
  const canStart = (p: string) => !paths(p).some((a) =>
    [...active.values()].some((roots) => roots.some((b) => overlaps(a, b))));
  const idle = () => jobs.idleExceptMountFills(active);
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
    if (working || active.size >= 2 || !idle() || jobs.isStopping || sizes.stopping) return;
    clearTimeout(wake);
    const now = performance.now();
    if (!reload) {
      let next = Infinity;
      for (const queue of [pending, repairs]) for (const [p, candidate] of queue) {
        if (!canStart(p)) continue;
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
    if (!idle() || jobs.isStopping) return;
    await sizes.whenWriter();
    if (reload) {
      reload = false;
      policy = await fillMountPolicy(cfg.root, cfg.procMounts, cfg.kubeletPodsDir);
      const next = new Map<string, string | undefined>();
      const since = sizes.watchedSince();
      const reassess = Number.isFinite(since) && since !== coverageStart;
      coverageStart = since;
      const deniedNow = new Set<string>();
      for (const { mountpoint: p } of policy.mounts) {
        const identity = policy.identity(p);
        if (deniedMountSource(cfg, policy, p)) {
          const key = JSON.stringify([p, identity]);
          deniedNow.add(key);
          if (!denied.has(key)) console.error(`mount fill: source of ${p} is excluded`);
          continue;
        }
        if (isScanDenied(cfg.scanDeny, p) || isScanExcluded(cfg.scanDeny, p)) continue;
        next.set(p, identity);
        const row = reassess ? await sizes.treeTop(p) : undefined;
        const missed = reassess && (active.has(p) || !row || row.scanned_at < since || sizes.markedSince(p, row.scanned_at));
        if (!known.has(p) || known.get(p) !== identity || missed) {
          pending.delete(p);
          enqueue(pending, p, { identity, coverageStart: Number.isFinite(since) ? since : undefined });
        }
      }
      for (const p of pending.keys()) if (!next.has(p)) pending.delete(p);
      denied.clear();
      for (const key of deniedNow) denied.add(key);
      known = next;
    }
    if (!idle() || jobs.isStopping) return;
    const now = performance.now();
    const ready = (queue: Map<string, Candidate>) => {
      for (const entry of queue) if (entry[1].readyAt <= now && canStart(entry[0])) return entry;
    };
    const mount = ready(pending);
    const queue = mount ? pending : repairs;
    const entry = mount ?? ready(repairs);
    if (!entry) return;
    const [p, candidate] = entry;
    queue.delete(p);
    active.set(p, paths(p));
    const result = host.start(p, (outcome) => {
      active.delete(p);
      if (queue.has(p) || (!candidate.scan.repair && (!known.has(p) || known.get(p) !== candidate.scan.identity))) {
        kick();
        return;
      }
      if (outcome === "canceled") queue.set(p, candidate);
      if (outcome === "failed" || outcome === "timedOut") {
        const mountRetry = candidate.run.resume.mountRetry;
        if (candidate.retries < MAX_RETRIES) {
          if (mountRetry && !candidate.scan.repair) reload = true;
          const delay = (mountRetry ? mountRetryMs : retryMs) * 2 ** candidate.retries;
          queue.set(p, { ...candidate, retries: candidate.retries + 1, readyAt: performance.now() + delay });
        } else if (mountRetry && !candidate.scan.repair) {
          // A busy host keeps changing its mounts: queue the mount again, never leave it unfilled.
          reload = true;
          queue.set(p, { ...candidate, retries: 0, readyAt: performance.now() + retryMs });
        } else if (candidate.scan.repair) {
          if (exhausted.size >= MAX_REPAIRS) exhausted.delete(exhausted.keys().next().value!);
          exhausted.set(repairKey(p, candidate.scan.repair), performance.now() + RETRY_MS);
        }
      }
      kick();
    }, candidate.scan, candidate.run);
    if (result !== "started") active.delete(p);
  }

  jobs.onMountFillIdle = kick;
  sizes.onStaleCachedSize = (paths) => {
    const now = performance.now();
    for (const [p, evidence] of paths) {
      const key = repairKey(p, evidence);
      if ((exhausted.get(key) ?? 0) > now) continue;
      exhausted.delete(key);
      if (repairs.has(p) || active.has(p) || isScanDenied(cfg.scanDeny, p)) continue;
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
