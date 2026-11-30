import v8 from "node:v8";

/** The V8 heap of the main thread against its limit (`--max-old-space-size`, or V8's default). */
export function heapState(): { used: number; limit: number; percent: number } {
  const s = v8.getHeapStatistics();
  const limit = s.heap_size_limit;
  return { used: s.used_heap_size, limit, percent: limit > 0 ? (s.used_heap_size / limit) * 100 : 0 };
}
