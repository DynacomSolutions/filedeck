import fs from "node:fs";
import { cgroupDir } from "./memcg.ts";

/**
 * CPU pacing for the size walk.
 *
 * A pod has a CPU limit (cgroup `cpu.max`). When the process uses all of it, the kernel stops EVERY thread of the process for the rest of the 100 ms period:
 * the main thread, the two SQLite workers and the libuv pool. `/healthz` then waits behind the stop, although the event loop is free. The fix is to leave
 * headroom: the walk, the only job that can use a whole CPU for minutes, waits for a moment whenever the process has used more than its share of the limit.
 * The check is a pure function of the process's CPU time (all threads) and of the time passed, so it costs no timer: the walk calls it between folders.
 *
 * Without a CPU limit (no cgroup file, or `max`) nothing is paced.
 */

export interface PaceOptions {
  /** share of the CPU limit the process may use while a walk runs, 0.1 to 1 (default 0.6); 0 turns pacing off */
  share?: number;
  /** a check at most this often (default 50 ms) */
  everyMs?: number;
  /** longest single wait (default 200 ms) */
  maxWaitMs?: number;
  /** tests: the cgroup folder, the clock (ms) and the process CPU time (µs) */
  dir?: string;
  now?: () => number;
  cpu?: () => number;
}

export interface Pacer {
  /** ms the caller should wait now (0 = go on) */
  (): number;
  /** total ms the walk was asked to wait */
  readonly pacedMs: number;
  /** the CPU limit in cores, 0 when there is none */
  readonly limitCores: number;
}

/** The CPU limit of the cgroup in cores (`cpu.max`: "<quota> <period>" or "max <period>"); 0 for none. */
export function cpuLimitCores(dir: string): number {
  try {
    const [q, p] = fs.readFileSync(dir + "/cpu.max", "utf8").trim().split(/\s+/);
    if (!q || q === "max") return 0;
    const quota = Number(q);
    const period = Number(p) || 100_000;
    return quota > 0 ? quota / period : 0;
  } catch {
    return 0;
  }
}

/** `nr_throttled` and `throttled_usec` of the cgroup's `cpu.stat`; zeros when unreadable. */
export function cpuStat(dir: string): { periods: number; throttled: number; throttledUsec: number } {
  const out = { periods: 0, throttled: 0, throttledUsec: 0 };
  if (!dir) return out;
  try {
    for (const l of fs.readFileSync(dir + "/cpu.stat", "utf8").split("\n")) {
      const [k, v] = l.split(" ");
      if (k === "nr_periods") out.periods = Number(v) || 0;
      else if (k === "nr_throttled") out.throttled = Number(v) || 0;
      else if (k === "throttled_usec") out.throttledUsec = Number(v) || 0;
    }
  } catch {
    /* no cgroup file */
  }
  return out;
}

const processCpuUs = () => {
  const u = process.cpuUsage();
  return u.user + u.system;
};

export function cpuPacer(o: PaceOptions = {}): Pacer {
  const share = o.share ?? 0.6;
  const dir = o.dir ?? cgroupDir();
  const limit = share > 0 && dir ? cpuLimitCores(dir) : 0;
  const budget = limit * Math.min(1, Math.max(0.1, share)); // cores
  const every = o.everyMs ?? 50;
  const maxWait = o.maxWaitMs ?? 200;
  const now = o.now ?? Date.now;
  const cpu = o.cpu ?? processCpuUs;
  let t0 = now();
  let c0 = cpu();
  let throttled0 = limit ? cpuStat(dir).throttled : 0;
  let paced = 0;
  /** every walk of the process waits until here (walks share one budget) */
  let holdUntil = 0;
  const pace = (() => {
    if (!budget) return 0;
    const t = now();
    if (t < holdUntil) return holdUntil - t;
    const dt = t - t0;
    if (dt < every) return 0;
    const c = cpu();
    const used = (c - c0) / 1000; // ms of CPU in dt ms of time
    const th = cpuStat(dir).throttled;
    const wasThrottled = th > throttled0;
    t0 = t;
    c0 = c;
    throttled0 = th;
    // wait so that used / (dt + wait) = budget; a window the kernel has throttled waits a little more
    let wait = used / budget - dt;
    if (wasThrottled) wait = Math.max(wait, every);
    if (wait < 1) return 0;
    wait = Math.min(maxWait, Math.ceil(wait));
    paced += wait;
    holdUntil = t + wait;
    return wait;
  }) as Pacer;
  Object.defineProperties(pace, { pacedMs: { get: () => paced }, limitCores: { value: limit } });
  return pace;
}
