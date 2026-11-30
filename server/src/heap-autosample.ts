import fs from "node:fs";
import path from "node:path";
import { heapState } from "./heap.ts";
import { MAX_PROFILE_BYTES, REFUSE_HEAP_PERCENT, runHeapSample, type ProfileResult } from "./debug-heap.ts";

/** The files kept: the newest three, older ones are deleted at each new file. */
export const KEEP_SAMPLES = 3;
/** At most one automatic sample in this time, across restarts (the time of the last one is on disk). */
export const SAMPLE_EVERY_MS = 6 * 3600_000;
/** How often the heap is looked at, and how many seconds the automatic sample runs. */
const CHECK_MS = 30_000;
const SAMPLE_SECONDS = 30;
const STATE_FILE = "state.json";
const FILE = /^heap-sample-\d{8}T\d{6}Z\.json$/;
/** A file that a crash left half written, between its creation and its rename. */
const STALE_TMP = /^heap-sample-\d{8}T\d{6}Z\.json\.tmp$/;

export interface AutoSampleOptions {
  /** the folder for the files and the state (`heap-samples` in the index folder on the node); none = no automatic sample */
  dir: string;
  /** a sample is taken when the heap passes this percentage of its limit (0 = never) */
  thresholdPercent: number;
  now?: () => number;
  heapPercent?: () => number;
  /** takes one heap sample (default: the sampling profile of the debug routes, which shares their lock) */
  sample?: () => Promise<ProfileResult>;
  log?: (line: string) => void;
  /** the size limit of one file (default 16 MiB) */
  maxBytes?: number;
}

export interface AutoSample {
  /** One look at the heap: takes a sample when the threshold is passed and the 6 hours are over. Returns what it did. */
  tick(): Promise<"idle" | "below-threshold" | "too-soon" | "refused" | "written" | "failed">;
  stop(): void;
}

const stamp = (t: number) => new Date(t).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** The time of the last automatic sample, from disk (0 = none or unreadable): a restart does not start the six hours again. */
export function lastSampleAt(dir: string): number {
  try {
    const n = (JSON.parse(fs.readFileSync(path.join(dir, STATE_FILE), "utf8")) as { lastRunAt?: unknown }).lastRunAt;
    return typeof n === "number" && Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** Keeps the newest `KEEP_SAMPLES` sample files and deletes the others. Returns the names deleted. */
export function rotateSamples(dir: string, keep = KEEP_SAMPLES): string[] {
  const names = fs.readdirSync(dir).filter((n) => FILE.test(n)).sort(); // (the name holds the time: sorted = oldest first)
  const gone = names.slice(0, Math.max(0, names.length - keep));
  for (const n of gone) fs.rmSync(path.join(dir, n), { force: true });
  return gone;
}

/** Deletes the `.tmp` files that a crash left behind (a start of the agent, or a failed write). Returns the names deleted; a folder that does not exist yet has none. */
export function removeStaleTmp(dir: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => STALE_TMP.test(n));
  } catch {
    return [];
  }
  for (const n of names) fs.rmSync(path.join(dir, n), { force: true });
  return names;
}

/** Writes `text` to `file` and forces it to disk before it returns, so a rename of the file after it never shows a file that a power cut left empty. */
function writeDurable(file: string, text: string): void {
  const fd = fs.openSync(file, "w", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The agent takes one heap sample itself when its heap passes `thresholdPercent` of the limit, at most once in 6 hours (the time of the last one is kept in
 * `<dir>/state.json`, so a restart does not reset it), and writes it as JSON into `dir`. It uses the lock of the debug routes (no run beside another), and no run starts
 * above 80% of the heap. The newest three files stay. Only this process writes to `dir`, with mode 0600 and names from the clock, never from a request.
 */
export function startAutoSample(o: AutoSampleOptions): AutoSample {
  const now = o.now ?? Date.now;
  const percent = o.heapPercent ?? (() => heapState().percent);
  const sample = o.sample ?? (() => runHeapSample(SAMPLE_SECONDS, o.maxBytes ? { maxBytes: o.maxBytes } : {}));
  let running = false;
  removeStaleTmp(o.dir);
  const tick: AutoSample["tick"] = async () => {
    if (running || !(o.thresholdPercent > 0)) return "idle";
    const pct = percent();
    if (pct < o.thresholdPercent) return "below-threshold";
    if (pct > REFUSE_HEAP_PERCENT) return "refused"; // the run would need memory that the heap does not have (the same refusal as the routes)
    const t = now();
    const before = lastSampleAt(o.dir);
    if (t - before < SAMPLE_EVERY_MS) return "too-soon";
    running = true;
    try {
      fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 });
      // the time is written first: a sample that crashes the process is not tried again at once after the restart
      fs.writeFileSync(path.join(o.dir, STATE_FILE), JSON.stringify({ lastRunAt: t }), { mode: 0o600 });
      const r = await sample();
      if (!r.ok) {
        fs.writeFileSync(path.join(o.dir, STATE_FILE), JSON.stringify({ lastRunAt: before }), { mode: 0o600 }); // (a run that did not start, or was refused, uses none of the six hours)
        o.log?.(`heap sample: not taken (${r.error})`);
        return "refused";
      }
      if (r.json.length > (o.maxBytes ?? MAX_PROFILE_BYTES)) {
        o.log?.(`heap sample: dropped, ${r.json.length} bytes is over the size limit`);
        return "failed";
      }
      const file = path.join(o.dir, `heap-sample-${stamp(t)}.json`);
      writeDurable(file + ".tmp", r.json);
      fs.renameSync(file + ".tmp", file);
      rotateSamples(o.dir);
      o.log?.(`heap sample: the heap is at ${pct.toFixed(0)}% of its limit, a sample of ${r.seconds} s is in ${file}`);
      return "written";
    } catch (e) {
      o.log?.(`heap sample failed: ${(e as Error).message}`);
      return "failed";
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), CHECK_MS);
  timer.unref();
  return { tick, stop: () => clearInterval(timer) };
}
