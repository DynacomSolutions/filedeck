import v8 from "node:v8";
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

/**
 * Debug routes for a heap that grows (row 253). Both are for administrators only and need sign-in on:
 * - GET /api/debug/heap: the heap against its limit, its spaces, and the entries of each in-memory structure. Cheap; always there.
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
  app.get("/api/debug/heap-snapshot", (c) => {
    const no = gate(c);
    if (no) return no;
    if (!o.snapshot) return c.json({ error: "heap snapshots are off (FILEDECK_DEBUG_HEAP_SNAPSHOT=on turns them on)" }, 404);
    return new Response(Readable.toWeb(v8.getHeapSnapshot()) as ReadableStream, { headers: { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="filedeck.heapsnapshot"', "cache-control": "no-store" } });
  });
}
