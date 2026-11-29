import v8 from "node:v8";
import inspector from "node:inspector/promises";
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import { heapState } from "./heap.ts";

/** In-memory structures to count: each part returns entries per named structure. */
export type EntryCounter = () => Record<string, number>;

/** The gauge lines `filedeck_structure_entries{structure=...}`: a structure that grows with the event rate is the owner of a heap that grows. */
export function structureLines(counters: EntryCounter[]): string[] {
  const lines = ["# HELP filedeck_structure_entries Entries held by an in-memory structure of the agent (watcher buffers, size store marks, event bus, journal ring)", "# TYPE filedeck_structure_entries gauge"];
  for (const c of counters) for (const [k, v] of Object.entries(c())) lines.push(`filedeck_structure_entries{structure="${k}"} ${v}`);
  return lines;
}

/** One profile at a time: the inspector session is shared by the routes. */
let profiling = false;
const clampSeconds = (v: string | undefined, fallback: number) => Math.min(120, Math.max(1, Math.floor(Number(v)) || fallback));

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

/**
 * Debug routes for a heap that grows (row 253). Both are for administrators only and need sign-in on:
 * - GET /api/debug/heap: the heap against its limit, its spaces, and the entries of each in-memory structure. Cheap; always there.
 * - GET /api/debug/cpu-profile?seconds=10 and GET /api/debug/heap-sample?seconds=30: a CPU profile and the live allocation sites of the next seconds.
 * - GET /api/debug/heap-snapshot: a V8 heap snapshot as a download. It holds file names and other data of the process and needs memory
 *   (about the size of the heap), so it is off unless `FILEDECK_DEBUG_HEAP_SNAPSHOT=on`.
 */
export function registerDebugHeap(app: Hono, o: { auth: boolean; snapshot: boolean; counters: EntryCounter[] }): void {
  const gate = (c: Context): Response | null => {
    if (!o.auth) return c.json({ error: "the debug routes need sign-in" }, 403);
    if ((c.get("user") as { admin?: boolean } | undefined)?.admin !== true) return c.json({ error: "administrators only" }, 403);
    return null;
  };
  app.get("/api/debug/heap", (c) => {
    const no = gate(c);
    if (no) return no;
    const entries: Record<string, number> = {};
    for (const f of o.counters) Object.assign(entries, f());
    return c.json({ heap: heapState(), spaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, used: s.space_used_size, size: s.space_size })), memory: process.memoryUsage(), entries }, 200, { "cache-control": "no-store" });
  });
  // Where the main thread spends its CPU: a V8 CPU profile (open the JSON in Chrome DevTools) of the next `seconds` (default 10, at most 120).
  app.get("/api/debug/cpu-profile", async (c) => {
    const no = gate(c);
    if (no) return no;
    if (profiling) return c.json({ error: "another profile is running" }, 409);
    profiling = true;
    const session = new inspector.Session();
    session.connect();
    try {
      await session.post("Profiler.enable");
      await session.post("Profiler.start");
      await new Promise((r) => setTimeout(r, clampSeconds(c.req.query("seconds"), 10) * 1000));
      const { profile } = await session.post("Profiler.stop");
      return c.json(profile, 200, { "cache-control": "no-store" });
    } finally {
      session.disconnect();
      profiling = false;
    }
  });
  // What holds memory: a sampling heap profile of the next `seconds` (default 30, at most 120). Only allocations that are still alive at the end are
  // listed, so a leak shows as the sites with the most live bytes. Light: no snapshot, no pause.
  app.get("/api/debug/heap-sample", async (c) => {
    const no = gate(c);
    if (no) return no;
    if (profiling) return c.json({ error: "another profile is running" }, 409);
    profiling = true;
    const session = new inspector.Session();
    session.connect();
    try {
      await session.post("HeapProfiler.enable");
      await session.post("HeapProfiler.startSampling", { samplingInterval: 8192 });
      await new Promise((r) => setTimeout(r, clampSeconds(c.req.query("seconds"), 30) * 1000));
      const { profile } = await session.post("HeapProfiler.stopSampling");
      return c.json({ seconds: clampSeconds(c.req.query("seconds"), 30), heap: heapState(), top: topAllocations(profile.head) }, 200, { "cache-control": "no-store" });
    } finally {
      await session.post("HeapProfiler.disable").catch(() => undefined);
      session.disconnect();
      profiling = false;
    }
  });
  app.get("/api/debug/heap-snapshot", (c) => {
    const no = gate(c);
    if (no) return no;
    if (!o.snapshot) return c.json({ error: "heap snapshots are off (FILEDECK_DEBUG_HEAP_SNAPSHOT=on turns them on)" }, 404);
    return new Response(Readable.toWeb(v8.getHeapSnapshot()) as ReadableStream, { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="filedeck.heapsnapshot"', "cache-control": "no-store" } });
  });
}
