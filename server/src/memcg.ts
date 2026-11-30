import fs from "node:fs";

/**
 * Relief for the kernel memory a big walk leaves in the agent's memory cgroup.
 *
 * Every folder and file a walk stats leaves a dentry and an inode in the kernel's cache, charged to the cgroup that read it. They are reclaimable,
 * but the filesystem allocates the next ones (ext4 lookups, extent cache) with GFP_NOFS, and a reclaim started from such an allocation may not run the
 * dentry and inode shrinkers. So once the cache fills the cgroup to its limit, the next lookup is an out-of-memory kill, with the agent's own memory far
 * below the limit (measured: killed at 256 MiB with 94 MiB anonymous and 165 MiB of reclaimable slab, after about 1.5 million files).
 *
 * A page fault on anonymous memory is charged with a normal allocation, whose reclaim does run the shrinkers. So when the cgroup is close to its limit,
 * the walk writes to a short-lived buffer: the kernel frees about as much of the dentry and inode cache to make room, then the buffer is dropped.
 * Nothing happens without a cgroup limit (or where the files cannot be read). The relief is bounded (row 253): small charges, a few tries, one back-off for the
 * whole process, and none while the cgroup is full of file pages (the event journal's page cache), which the kernel frees by itself.
 */
export interface ReliefOptions {
  /** checks at most this often (default 100 ms) */
  everyMs?: number;
  dir?: string;
  /** the largest charge in bytes (default 8 MiB: the kernel frees about as much as it is over, so a small one is enough) */
  chargeBytes?: number;
  /** consecutive "still tight" answers before the shared back-off starts (default 3) */
  maxTries?: number;
  /** the first back-off (default 1 s); it doubles up to `maxBackoffMs` (default 10 s) while the cgroup stays tight, and resets when it is not */
  backoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  /** called right after a charge (a test changes the cgroup files here, as the kernel does when it frees cache) */
  afterCharge?: () => void;
}

/** The check, with what it did (for metrics). */
export interface Relief {
  /** true = still within 10% of the limit, the caller should pause a moment */
  (): boolean;
  /** charges made */
  readonly charges: number;
  /** times the back-off started: all walks of the process then stop asking for a while */
  readonly backoffs: number;
  /** true while the back-off holds: the cgroup stayed tight after the charges */
  readonly holding: boolean;
  /** checks that made no charge because file cache (the event journal) explains the use: without it the cgroup is not near its limit */
  readonly skippedFileCache: number;
}

/**
 * Returns a check to call often (cheap: it reads two files at most every `everyMs`). One check is shared by all walks of the process, so its state is too.
 * Bounded: a charge is small, and after `maxTries` charges in a row that left the cgroup tight, the check answers "no pause" for a back-off that grows to
 * `maxBackoffMs`. A cgroup that stays near its limit (page cache of the event journal, for example) costs a few small charges per back-off, not a storm per step.
 */
export function memcgRelief(o: ReliefOptions = {}): Relief {
  const every = o.everyMs ?? 100;
  const dir = o.dir ?? cgroupDir();
  const charge = o.chargeBytes ?? 8 << 20;
  const tries = Math.max(1, o.maxTries ?? 3);
  const base = o.backoffMs ?? 1000;
  const top = Math.max(base, o.maxBackoffMs ?? 10_000);
  const clock = o.now ?? Date.now;
  let next = 0;
  let max = 0;
  let maxAt = 0;
  let streak = 0;
  let backoff = base;
  let holdUntil = 0;
  let charges = 0;
  let backoffs = 0;
  let skipped = 0;
  const check = (() => {
    const now = clock();
    if (!dir || now < next || now < holdUntil) return false;
    next = now + every;
    try {
      if (now - maxAt > 60_000) {
        const m = fs.readFileSync(dir + "/memory.max", "utf8").trim();
        max = m === "max" ? 0 : Number(m);
        maxAt = now;
      }
      if (!max) return false;
      const cur = Number(fs.readFileSync(dir + "/memory.current", "utf8").trim());
      const room = Math.max(32 << 20, max * 0.2);
      if (cur < max - room) {
        streak = 0;
        backoff = base;
        return false;
      }
      const { slab, file } = reclaimable(dir);
      // memory.current counts file pages (the event journal, a big read), which the kernel frees on any allocation, also a GFP_NOFS one. What is left (anonymous
      // memory and kernel memory such as the dentry and inode slab) is the use that can end in an out-of-memory kill: judge the pressure by that.
      const used = cur - file;
      if (used < max - room) {
        skipped++;
        streak = 0;
        backoff = base;
        return false;
      }
      // more than the room left: only a charge that would pass the limit makes the kernel reclaim (about as much as it is over)
      const want = Math.min(charge, max - cur + (4 << 20));
      // ... and only when the cgroup holds at least twice that much cache the kernel can free (slab it may reclaim, file pages): else the charge
      // itself, with memory that cannot be freed (the heap, a child process in the same cgroup), would be the out-of-memory kill
      if (slab + file < 2 * Math.max(0, cur + want - max)) return false;
      const ab = new ArrayBuffer(want);
      const u = new Uint8Array(ab);
      for (let i = 0; i < want; i += 4096) u[i] = 1; // one write per page: each one is a charge
      (ab as ArrayBuffer & { transfer(n: number): ArrayBuffer }).transfer(0); // (ES2024, Node 22) given back at once (a garbage collection may be far away while the walk waits)
      charges++;
      o.afterCharge?.();
      // Judged after the charge, by the file pages of now: the charge made the kernel free cache, so the `file` read before it is too high and would make the answer look low.
      // (Two levels on purpose: a charge starts at 80% of the limit or less room than `room`, and the cgroup counts as still tight only above 90%, so one charge that frees
      // some cache ends the pressure and does not start the back-off.)
      const tight = Number(fs.readFileSync(dir + "/memory.current", "utf8").trim()) - reclaimable(dir).file > max * 0.9;
      if (!tight) {
        streak = 0;
        backoff = base;
        return false;
      }
      if (++streak >= tries) {
        // the charges do not help: every walk of the process stops asking for a while
        streak = 0;
        holdUntil = now + backoff;
        backoff = Math.min(top, backoff * 2);
        backoffs++;
      } else next = now; // checked again at once after the pause
      return true;
    } catch {
      return false; // no cgroup files here: nothing to do
    }
  }) as Relief;
  Object.defineProperties(check, {
    charges: { get: () => charges },
    backoffs: { get: () => backoffs },
    skippedFileCache: { get: () => skipped },
    holding: { get: () => clock() < holdUntil },
  });
  return check;
}

/** The check of the size walks: one for the process, so all walks share its back-off. */
export const walkRelief: Relief = memcgRelief();

/** Bytes of the cgroup's memory the kernel can free on demand: reclaimable slab (dentries, inodes) and file pages. */
function reclaimable(dir: string): { slab: number; file: number } {
  let slab = 0;
  let file = 0;
  for (const l of fs.readFileSync(dir + "/memory.stat", "utf8").split("\n")) {
    const [k, v] = l.split(" ");
    if (k === "slab_reclaimable") slab += Number(v) || 0;
    else if (k === "active_file" || k === "inactive_file") file += Number(v) || 0;
  }
  return { slab, file };
}

/** The memory limit of the cgroup in bytes; 0 when there is none ("max") or the file cannot be read. */
export function cgroupMemoryMax(dir: string = cgroupDir()): number {
  if (!dir) return 0;
  try {
    const m = fs.readFileSync(dir + "/memory.max", "utf8").trim();
    const n = m === "max" ? 0 : Number(m);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** The memory cgroup of this process (cgroup v2): the namespace root in a container, the process's own group elsewhere. */
export function cgroupDir(): string {
  try {
    const rel = fs.readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))?.slice(3).trim();
    if (rel === undefined) return "";
    const d = "/sys/fs/cgroup" + (rel === "/" ? "" : rel);
    fs.accessSync(d + "/memory.current");
    return d;
  } catch {
    return "";
  }
}
