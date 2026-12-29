import fs from "node:fs";

/** The group of a thread name: a fixed set, so the metric has the same series everywhere. */
export function threadGroup(name: string, isMainTid?: boolean): "main" | "libuv" | "v8" | "other" {
  if (/MainThread/.test(name)) return "main";
  if (name === "node") return isMainTid === false ? "other" : "main";
  if (/libuv/.test(name)) return "libuv";
  if (/V8/.test(name)) return "v8";
  return "other";
}

/**
 * CPU seconds of each thread group of this process, from /proc/self/task: `main`, `libuv` (the file system pool), `v8` (garbage collection helpers) and `other` (workers).
 * `ticksPerSecond` is 100: the kernel's USER_HZ, the unit of utime and stime in /proc/<pid>/task/<tid>/stat. It is 100 on every Linux the agent runs on, whatever the
 * kernel's own tick rate is (the kernel converts), so it is not read from sysconf; a test passes another value.
 */
export function threadCpuSeconds(procDir = "/proc/self/task", ticksPerSecond = 100, mainTid?: number): Map<string, number> {
  const out = new Map<string, number>();
  let tids: string[];
  try {
    tids = fs.readdirSync(procDir);
  } catch {
    return out;
  }
  const resolvedMainTid = mainTid ?? (procDir === "/proc/self/task" ? process.pid : undefined);
  for (const t of tids) {
    try {
      const s = fs.readFileSync(`${procDir}/${t}/stat`, "utf8");
      const isMain = resolvedMainTid === undefined ? undefined : Number(t) === resolvedMainTid;
      const name = threadGroup(s.slice(s.indexOf("(") + 1, s.lastIndexOf(")")), isMain);
      const f = s.slice(s.lastIndexOf(")") + 2).split(" "); // [0] = state; utime and stime are fields 14 and 15 of the line = [11] and [12] here
      const ticks = Number(f[11]) + Number(f[12]);
      if (Number.isFinite(ticks)) out.set(name, (out.get(name) ?? 0) + ticks / ticksPerSecond);
    } catch {
      /* a thread that ended */
    }
  }
  return out;
}

export function threadCpuLines(): string[] {
  const rows = threadCpuSeconds();
  if (!rows.size) return [];
  for (const g of ["main", "libuv", "v8", "other"]) if (!rows.has(g)) rows.set(g, 0);
  return [
    "# HELP filedeck_thread_cpu_seconds_total CPU time of the agent process by thread group (main thread, libuv pool, V8 helpers, workers); a busy group that the main thread does not explain is where the CPU goes",
    "# TYPE filedeck_thread_cpu_seconds_total counter",
    ...[...rows].map(([k, v]) => `filedeck_thread_cpu_seconds_total{thread="${k}"} ${v.toFixed(2)}`),
  ];
}
