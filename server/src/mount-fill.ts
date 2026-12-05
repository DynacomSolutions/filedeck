import fs from "node:fs/promises";
import type { Config } from "./config.ts";
import type { FillHost } from "./group-fill.ts";
import type { Jobs } from "./jobs.ts";
import { dataMounts, mountDevice, scanAliases } from "./mounts.ts";
import { isReservedName, resolveRead, virtualJoin } from "./paths.ts";
import { isScanDenied } from "./readonly.ts";
import type { SizeStore } from "./size-store.ts";

const below = (p: string, base: string) => p !== base && p.startsWith((base === "/" ? "" : base) + "/");

/** Seed missing mount trees from the queue's idle event and the watcher's mount event. */
export function mountFill(cfg: Config, jobs: Jobs, sizes: SizeStore, host: FillHost) {
  let reload = false;
  let working = false;
  let pending: string[] = [];
  const repairs = new Set<string>();
  const repairing = new Set<string>();
  let aliases = (p: string) => [p];
  const overlap = (p: string, q: string) =>
    aliases(p).some((a) => a === q || below(a, q)) || aliases(q).some((a) => below(a, p));
  const have = async (p: string, stat: { dev: number; ino: number }) => {
    const row = await sizes.treeTop(p);
    return row && !row.partial && row.scanned_at && row.dev === stat.dev && row.ino === stat.ino
      && !sizes.missedCoverage(p, row.scanned_at) && !sizes.markedSince(p, row.scanned_at);
  };

  async function plan() {
    const mounts = await dataMounts(cfg.root, cfg.procMounts, cfg.kubeletPodsDir);
    aliases = await scanAliases(cfg.root, cfg.procMounts);
    const paths = new Set<string>();
    for (const { mountpoint: mount, dev } of mounts) {
      try {
        const { real, virtual } = resolveRead(cfg.root, mount);
        if (isScanDenied(cfg.scanDeny, virtual)) continue;
        const stat = await fs.stat(real);
        if (!stat.isDirectory() || (dev && dev !== mountDevice(BigInt(stat.dev))) || await have(virtual, stat)) continue;
        for await (const entry of await fs.opendir(real)) {
          if (!entry.isDirectory() || isReservedName(entry.name)) continue;
          const child = virtualJoin(virtual, entry.name);
          const metadata = await fs.lstat(resolveRead(cfg.root, child).real).catch(() => undefined);
          if (metadata?.isDirectory() && metadata.dev === stat.dev && !(await have(child, metadata))) paths.add(child);
        }
        paths.add(virtual);
      } catch (e) {
        console.error(`mount fill: ${mount}: ${(e as Error).message}`);
      }
    }
    return [...paths].sort((a, b) => b.split("/").length - a.split("/").length || b.length - a.length);
  }

  function kick() {
    if (working || !jobs.idle || jobs.isStopping || sizes.stopping || (!reload && !pending.length && !repairs.size)) return;
    working = true;
    void run().catch((e: Error) => console.error(`mount fill: ${e.message}`)).finally(() => {
      working = false;
      kick();
    });
  }

  async function run() {
    if (reload || repairs.size) await sizes.whenWriter();
    if (reload) {
      reload = false;
      pending = await plan();
    }
    if (!jobs.idle || jobs.isStopping) return;
    const batch: string[] = [];
    const wanted = [...new Set([...repairs, ...pending])];
    for (const p of wanted) {
      if (batch.length === Math.max(1, Math.min(2, cfg.jobConcurrency))) break;
      if (wanted.some((q) => below(q, p)) || batch.some((q) => overlap(p, q))) continue;
      batch.push(p);
    }
    const missing: { path: string; scannedAt?: number }[] = [];
    for (const p of batch) {
      try {
        const stat = await fs.lstat(resolveRead(cfg.root, p).real);
        if (stat.isDirectory() && (repairs.has(p) || !(await have(p, stat)))) missing.push({ path: p, scannedAt: (await sizes.treeTop(p))?.scanned_at });
      } catch (e) {
        console.error(`mount fill: ${p}: ${(e as Error).message}`);
      }
    }
    if (!jobs.idle || jobs.isStopping || reload) return;
    pending = pending.filter((p) => !batch.includes(p));
    for (const { path: p, scannedAt } of missing) {
      if (repairs.has(p)) sizes.markStale(p);
      else if (scannedAt && sizes.missedCoverage(p, scannedAt)) sizes.markStale(p, sizes.watchedSince());
      const result = host.start(p, (outcome) => {
        repairing.delete(p);
        if (outcome === "canceled") pending.push(p);
      }, true);
      if (result === "started") repairing.add(p);
    }
    for (const p of batch) repairs.delete(p);
  }

  jobs.onMountFillIdle = kick;
  sizes.onStaleCachedSize = (paths) => {
    for (const p of paths) {
      if (repairs.has(p) || repairing.has(p) || isScanDenied(cfg.scanDeny, p)) continue;
      if (repairs.size >= 1024) break;
      repairs.add(p);
    }
    kick();
  };
  return () => {
    if (!cfg.mountFill) return;
    reload = true;
    kick();
  };
}
