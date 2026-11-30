import v8 from "node:v8";
import inspector from "node:inspector/promises";
import type { Context, Hono } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { heapState } from "./heap.ts";

/** In-memory structures to count: each part returns entries per named structure. */
export type EntryCounter = () => Record<string, number>;

/** The gauge lines `filedeck_structure_entries{structure=...}`: a structure that grows with the event rate is the owner of a heap that grows. */
export function structureLines(counters: EntryCounter[]): string[] {
  const lines = ["# HELP filedeck_structure_entries Entries held by an in-memory structure of the agent (watcher buffers, size store marks, event bus, journal ring)", "# TYPE filedeck_structure_entries gauge"];
  for (const c of counters) for (const [k, v] of Object.entries(c())) lines.push(`filedeck_structure_entries{structure="${k}"} ${v}`);
  return lines;
}

/** The routes that this module serves (and that sign-in lets through for a caller on the loopback, see `debugRoute`). */
export const DEBUG_ROUTE = /^\/api\/debug\/(?:heap|cpu-profile|heap-sample)$/;

/** The longest profile run in seconds: a run holds the profiler, and its result is built in memory. */
export const MAX_PROFILE_SECONDS = 60;
/** A profile run is refused while the heap is above this share of its limit: the run itself needs memory, and a nearly full heap could end in an out-of-memory exit. */
export const REFUSE_HEAP_PERCENT = 80;
/** The most bytes of a CPU profile that is sent: a bigger one is refused with 413. */
export const MAX_PROFILE_BYTES = 16 << 20;
/** The CPU profiler's sampling interval in microseconds (set on purpose: the default depends on the V8 version). */
export const CPU_SAMPLING_US = 2000;
/** The heap sampler's interval in bytes: one sample per about this many bytes allocated. */
export const HEAP_SAMPLING_BYTES = 8192;

/** One profile at a time, for both routes and the automatic sample: the inspector session and the profiler are shared. */
let profiling = false;
export const profileBusy = (): boolean => profiling;
const clampSeconds = (v: string | undefined, fallback: number) => Math.min(MAX_PROFILE_SECONDS, Math.max(1, Math.floor(Number(v)) || fallback));

/** The address of the connection that carries this request (the real socket, never a header); undefined where the app is not served over a socket (tests). */
export type PeerOf = (c: Context) => string | undefined;
export const socketPeer: PeerOf = (c) => {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
};

/** Is this the loopback address of the machine (an IPv4 client on a dual-stack socket shows as `::ffff:127.0.0.1`)? */
export const isLoopback = (addr: string | undefined): boolean => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

/**
 * With the debug routes on, a request for one of them from the loopback (a person in the pod, `kubectl exec ... curl 127.0.0.1`) needs no sign-in and no claim:
 * the agent lets it past its token and claim checks (`agentAuth`, `agentUser`). Judged on the socket's address only: no header (`X-Forwarded-For`, `Host`) counts.
 */
export function debugLoopback(enabled: boolean, peer: PeerOf = socketPeer): (c: Context) => boolean {
  return (c) => enabled && DEBUG_ROUTE.test(c.req.path) && c.req.method === "GET" && isLoopback(peer(c));
}

/** A sampling heap profile as the largest live allocation sites (function, file, line, bytes still alive), summed over the tree. */
export function topAllocations(root: inspector.HeapProfiler.SamplingHeapProfileNode, top = 40): { fn: string; url: string; line: number; bytes: number }[] {
  const sites = new Map<string, { fn: string; url: string; line: number; bytes: number }>();
  const walk = (n: inspector.HeapProfiler.SamplingHeapProfileNode) => {
    const self = n.selfSize;
    if (self > 0) {
      const f = n.callFrame;
      const key = `${f.functionName}|${f.url}|${f.lineNumber}`;
      const e = sites.get(key) ?? { fn: f.functionName || "(anonymous)", url: f.url, line: f.lineNumber + 1, bytes: 0 };
      e.bytes += self;
      sites.set(key, e);
    }
    for (const c of n.children) walk(c);
  };
  walk(root);
  return [...sites.values()].sort((a, b) => b.bytes - a.bytes).slice(0, top);
}

/** The answer of one profile run: a body to send as JSON text, or why there is none. */
export type ProfileResult = { ok: true; json: string; seconds: number } | { ok: false; status: 409 | 413 | 503 | 499; error: string };

const mib = (n: number) => +(n / 1048576).toFixed(3);

/** Waits `seconds`, or less when `signal` aborts (the client went away): resolves with whether the wait was cut. */
function wait(seconds: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(true);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, seconds * 1000);
    const onAbort = () => {
      clearTimeout(t);
      resolve(true);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** What a run reads: the heap (tests give another one) and the size limit of its result. */
export interface RunOptions {
  signal?: AbortSignal;
  heap?: () => { percent: number };
  maxBytes?: number;
}

/** The checks before a run starts: the one-at-a-time lock and the heap. Null = go on (and the lock is taken). */
function begin(heap: () => { percent: number } = heapState): ProfileResult | null {
  if (profiling) return { ok: false, status: 409, error: "another profile is running" };
  const h = heap();
  if (h.percent > REFUSE_HEAP_PERCENT) return { ok: false, status: 503, error: `the heap is at ${h.percent.toFixed(0)}% of its limit (more than ${REFUSE_HEAP_PERCENT}%): a profile run needs memory, so none starts now` };
  profiling = true;
  return null;
}

/** Where the main thread spends its CPU: a V8 CPU profile of the next `seconds` (at most 60), as JSON text for Chrome DevTools. Over 16 MiB it is refused (413). */
export async function runCpuProfile(seconds: number, o: RunOptions = {}): Promise<ProfileResult> {
  const { signal, maxBytes = MAX_PROFILE_BYTES } = o;
  const no = begin(o.heap);
  if (no) return no;
  const session = new inspector.Session();
  try {
    session.connect(); // (inside the try: a connect that throws must still free the lock in the finally)
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: CPU_SAMPLING_US });
    await session.post("Profiler.start");
    const cut = await wait(seconds, signal);
    const { profile } = await session.post("Profiler.stop");
    if (cut) return { ok: false, status: 499, error: "the client went away" };
    // (the size is bounded before the text is made: a profile of this many samples cannot fit, and the text of it would be the memory of the run)
    if (profile.samples && profile.samples.length > maxBytes / 4) return { ok: false, status: 413, error: `the CPU profile has ${profile.samples.length} samples and is over ${mib(maxBytes)} MiB: ask for fewer seconds` };
    const json = JSON.stringify(profile);
    if (json.length > maxBytes) return { ok: false, status: 413, error: `the CPU profile is ${(json.length / 1048576).toFixed(1)} MiB, over the ${mib(maxBytes)} MiB limit: ask for fewer seconds` };
    return { ok: true, json, seconds };
  } finally {
    await session.post("Profiler.disable").catch(() => undefined);
    session.disconnect();
    profiling = false;
  }
}

/** What holds memory: a sampling heap profile of the next `seconds` (at most 60), reduced to the 40 sites with the most live bytes. No snapshot, no pause. */
export async function runHeapSample(seconds: number, o: RunOptions = {}): Promise<ProfileResult> {
  const { signal, maxBytes = MAX_PROFILE_BYTES } = o;
  const no = begin(o.heap);
  if (no) return no;
  const session = new inspector.Session();
  try {
    session.connect(); // (inside the try: a connect that throws must still free the lock in the finally)
    await session.post("HeapProfiler.enable");
    await session.post("HeapProfiler.startSampling", { samplingInterval: HEAP_SAMPLING_BYTES });
    const cut = await wait(seconds, signal);
    const { profile } = await session.post("HeapProfiler.stopSampling");
    if (cut) return { ok: false, status: 499, error: "the client went away" };
    const json = JSON.stringify({ seconds, at: new Date().toISOString(), heap: heapState(), top: topAllocations(profile.head) });
    if (json.length > maxBytes) return { ok: false, status: 413, error: `the heap sample is over the ${mib(maxBytes)} MiB limit` };
    return { ok: true, json, seconds };
  } finally {
    await session.post("HeapProfiler.disable").catch(() => undefined);
    session.disconnect();
    profiling = false;
  }
}

/**
 * Debug routes for a heap that grows (row 253). Registered only when `enabled` (the chart value `agent.debug.profiling`, one switch for all of them); else they do not
 * exist (404). No heap snapshot of any kind is offered: only sampling profiles. Each route answers an administrator (a hub-signed claim with `admin`) or a caller on
 * the loopback of the agent's own machine (judged on the socket, see `debugLoopback`); nobody else, whatever the agent token or a read-only token allows.
 * - GET /api/debug/heap: the heap against its limit, its spaces, and the entries of each in-memory structure. Cheap.
 * - GET /api/debug/cpu-profile?seconds=10: a CPU profile of the next seconds (at most 60; at most 16 MiB of JSON).
 * - GET /api/debug/heap-sample?seconds=30: the live allocation sites of the next seconds (at most 60; the top 40).
 * One profile runs at a time over both profile routes (409 otherwise), none starts above 80% of the heap (503), and a client that goes away ends its run.
 */
export function registerDebugHeap(app: Hono, o: { enabled: boolean; auth: boolean; counters: EntryCounter[]; peer?: PeerOf; run?: RunOptions }): void {
  if (!o.enabled) return;
  const loopback = debugLoopback(true, o.peer);
  const gate = (c: Context): Response | null => {
    if (loopback(c)) return null;
    if (!o.auth) return c.json({ error: "the debug routes need sign-in with an administrator, or a call from the agent's own loopback" }, 403);
    if ((c.get("user") as { admin?: boolean } | undefined)?.admin !== true) return c.json({ error: "administrators only" }, 403);
    return null;
  };
  const send = (r: ProfileResult): Response =>
    new Response(r.ok ? r.json : JSON.stringify({ error: r.error }), { status: r.ok ? 200 : r.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  app.get("/api/debug/heap", (c) => {
    const no = gate(c);
    if (no) return no;
    const entries: Record<string, number> = {};
    for (const f of o.counters) Object.assign(entries, f());
    return c.json({ heap: heapState(), spaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, used: s.space_used_size, size: s.space_size })), memory: process.memoryUsage(), entries }, 200, { "cache-control": "no-store" });
  });
  app.get("/api/debug/cpu-profile", async (c) => {
    const no = gate(c);
    return no ?? send(await runCpuProfile(clampSeconds(c.req.query("seconds"), 10), { ...o.run, signal: c.req.raw.signal }));
  });
  app.get("/api/debug/heap-sample", async (c) => {
    const no = gate(c);
    return no ?? send(await runHeapSample(clampSeconds(c.req.query("seconds"), 30), { ...o.run, signal: c.req.raw.signal }));
  });
}
