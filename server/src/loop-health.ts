import { heapState } from "./heap.ts";
import { threadCpuLines } from "./thread-cpu.ts";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { Deadline } from "./deadline.ts";
import { cgroupDir } from "./memcg.ts";
import { cpuStat } from "./cpu-pace.ts";
import fs from "node:fs";

/**
 * Process health numbers for the metrics scrape: event loop lag, heap and memory, CPU and the cgroup's CPU throttling.
 *
 * No timer runs while nobody asks (FileDeck policy). The loop-lag histogram is switched on by a scrape and off again `windowMs` after the last one
 * (one one-shot timer that exists only inside that window). Scrapes come every few seconds, so while a scraper is there the histogram is always on.
 * Each scrape reports the lag seen since the scrape before, then starts a new period. The first scrape of a window also measures one live lag
 * sample (how late a macrotask runs), so it never reports an empty histogram.
 */
export class LoopHealth {
  private hist?: IntervalHistogram;
  private readonly off: Deadline;
  private readonly dir: string;

  constructor(private readonly o: { windowMs?: number; resolutionMs?: number; dir?: string } = {}) {
    this.dir = o.dir ?? cgroupDir();
    this.off = new Deadline(() => {
      this.hist?.disable();
      this.hist = undefined;
    });
  }

  /** True while the histogram is on (tests). */
  get on(): boolean {
    return !!this.hist;
  }

  /** Switch the histogram on (or keep it on) for the next `windowMs`. */
  touch(): void {
    if (!this.hist) {
      this.hist = monitorEventLoopDelay({ resolution: this.o.resolutionMs ?? 20 });
      this.hist.enable();
    }
    this.off.set(Date.now() + (this.o.windowMs ?? 120_000));
  }

  /** How late a macrotask runs now, in seconds. */
  private live(): Promise<number> {
    const t = performance.now();
    return new Promise((r) => setImmediate(() => r(Math.max(0, performance.now() - t) / 1000)));
  }

  /** Prometheus lines. Resets the lag period. */
  async lines(): Promise<string[]> {
    const fresh = !this.hist;
    this.touch();
    const h = this.hist!;
    const sample = await this.live();
    const have = h.count > 0 && !fresh;
    const q = (p: number) => (have ? h.percentile(p) / 1e9 : sample);
    const lag = { p50: q(50), p99: q(99), max: have ? h.max / 1e9 : sample };
    if (have) h.reset();
    const m = process.memoryUsage();
    const heap = heapState();
    const cpu = process.cpuUsage();
    const cs = cpuStat(this.dir);
    const out = [
      "# HELP filedeck_event_loop_lag_seconds Event loop delay of the agent's main thread since the previous scrape (quantiles, and max as quantile 1)",
      "# TYPE filedeck_event_loop_lag_seconds gauge",
      `filedeck_event_loop_lag_seconds{quantile="0.5"} ${lag.p50.toFixed(6)}`,
      `filedeck_event_loop_lag_seconds{quantile="0.99"} ${lag.p99.toFixed(6)}`,
      `filedeck_event_loop_lag_seconds{quantile="1"} ${lag.max.toFixed(6)}`,
      "# HELP filedeck_process_heap_used_bytes V8 heap in use on the main thread",
      "# TYPE filedeck_process_heap_used_bytes gauge",
      `filedeck_process_heap_used_bytes ${m.heapUsed}`,
      "# HELP filedeck_process_heap_total_bytes V8 heap reserved on the main thread",
      "# TYPE filedeck_process_heap_total_bytes gauge",
      `filedeck_process_heap_total_bytes ${m.heapTotal}`,
      "# HELP filedeck_process_heap_limit_bytes V8 heap limit of the main thread (heap_size_limit)",
      "# TYPE filedeck_process_heap_limit_bytes gauge",
      `filedeck_process_heap_limit_bytes ${heap.limit}`,
      "# HELP filedeck_process_heap_used_percent V8 heap in use as a percentage of the heap limit (alert on a high value that stays after garbage collection)",
      "# TYPE filedeck_process_heap_used_percent gauge",
      `filedeck_process_heap_used_percent ${heap.percent.toFixed(2)}`,
      ...threadCpuLines(),
      "# HELP filedeck_process_rss_bytes Resident memory of the agent process (all threads)",
      "# TYPE filedeck_process_rss_bytes gauge",
      `filedeck_process_rss_bytes ${m.rss}`,
      "# HELP filedeck_process_external_bytes Memory of C++ objects tied to JavaScript objects (buffers included)",
      "# TYPE filedeck_process_external_bytes gauge",
      `filedeck_process_external_bytes ${m.external}`,
      "# HELP filedeck_process_array_buffers_bytes Memory of ArrayBuffers and Buffers",
      "# TYPE filedeck_process_array_buffers_bytes gauge",
      `filedeck_process_array_buffers_bytes ${m.arrayBuffers}`,
      "# HELP filedeck_process_cpu_seconds_total CPU time of all threads of the agent process",
      "# TYPE filedeck_process_cpu_seconds_total counter",
      `filedeck_process_cpu_seconds_total ${((cpu.user + cpu.system) / 1e6).toFixed(3)}`,
    ];
    // always present (zero without a cgroup), so the set of series does not depend on where the agent runs
    let mem = 0;
    if (this.dir) {
      try {
        mem = Number(fs.readFileSync(this.dir + "/memory.current", "utf8").trim()) || 0;
      } catch {
        /* not a cgroup v2 memory folder */
      }
    }
    out.push(
      "# HELP filedeck_cgroup_cpu_periods_total CPU scheduler periods of the container's cgroup (0 without a cgroup)",
      "# TYPE filedeck_cgroup_cpu_periods_total counter",
      `filedeck_cgroup_cpu_periods_total ${cs.periods}`,
      "# HELP filedeck_cgroup_cpu_throttled_periods_total Periods in which the kernel stopped the container for using all of its CPU limit",
      "# TYPE filedeck_cgroup_cpu_throttled_periods_total counter",
      `filedeck_cgroup_cpu_throttled_periods_total ${cs.throttled}`,
      "# HELP filedeck_cgroup_cpu_throttled_seconds_total Time the container was stopped by its CPU limit",
      "# TYPE filedeck_cgroup_cpu_throttled_seconds_total counter",
      `filedeck_cgroup_cpu_throttled_seconds_total ${(cs.throttledUsec / 1e6).toFixed(3)}`,
      "# HELP filedeck_cgroup_memory_current_bytes Memory charged to the container's cgroup (heap, buffers, page cache and kernel caches), 0 without a cgroup",
      "# TYPE filedeck_cgroup_memory_current_bytes gauge",
      `filedeck_cgroup_memory_current_bytes ${mem}`,
    );
    return out;
  }

  close(): void {
    this.off.clear();
    this.hist?.disable();
    this.hist = undefined;
  }
}
