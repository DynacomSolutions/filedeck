import fs from "node:fs";

/** CPU seconds of each thread group of this process, from /proc/self/task: `node-MainThread`, `libuv-worker`, `node-V8Worker` (garbage collection helpers) and so on. */
export function threadCpuSeconds(procDir = "/proc/self/task", ticksPerSecond = 100): Map<string, number> {
  const out = new Map<string, number>();
  let tids: string[];
  try {
    tids = fs.readdirSync(procDir);
  } catch {
    return out;
  }
  for (const t of tids) {
    try {
      const s = fs.readFileSync(`${procDir}/${t}/stat`, "utf8");
      const name = s.slice(s.indexOf("(") + 1, s.lastIndexOf(")")).replace(/[^A-Za-z0-9_.-]/g, "_") || "thread";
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
  return [
    "# HELP filedeck_thread_cpu_seconds_total CPU time of the agent process by thread group (main thread, libuv pool, V8 helpers, workers); a busy group that the main thread does not explain is where the CPU goes",
    "# TYPE filedeck_thread_cpu_seconds_total counter",
    ...[...rows].map(([k, v]) => `filedeck_thread_cpu_seconds_total{thread="${k}"} ${v.toFixed(2)}`),
  ];
}
