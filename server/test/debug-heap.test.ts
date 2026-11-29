import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { registerDebugHeap, structureLines } from "../src/debug-heap.ts";

const make = (o: { auth: boolean; snapshot: boolean; admin?: boolean }) => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (o.admin !== undefined) c.set("user" as never, { admin: o.admin } as never);
    await next();
  });
  registerDebugHeap(app, { auth: o.auth, snapshot: o.snapshot, counters: [() => ({ "x.one": 3 }), () => ({ "y.two": 5 })] });
  return app;
};

test("the heap debug route needs sign-in on and an administrator", async () => {
  assert.equal((await make({ auth: false, snapshot: false }).request("/api/debug/heap")).status, 403);
  assert.equal((await make({ auth: true, snapshot: false, admin: false }).request("/api/debug/heap")).status, 403);
  assert.equal((await make({ auth: true, snapshot: false }).request("/api/debug/heap")).status, 403);
  const r = await make({ auth: true, snapshot: false, admin: true }).request("/api/debug/heap");
  assert.equal(r.status, 200);
  const j = (await r.json()) as { heap: { used: number; limit: number; percent: number }; entries: Record<string, number>; spaces: unknown[] };
  assert.ok(j.heap.used > 0 && j.heap.limit > j.heap.used && j.heap.percent > 0);
  assert.deepEqual(j.entries, { "x.one": 3, "y.two": 5 });
  assert.ok(j.spaces.length > 0);
});

test("the heap snapshot is off by default, admin only, and a V8 snapshot when on", async () => {
  assert.equal((await make({ auth: true, snapshot: false, admin: true }).request("/api/debug/heap-snapshot")).status, 404);
  assert.equal((await make({ auth: true, snapshot: true, admin: false }).request("/api/debug/heap-snapshot")).status, 403);
  assert.equal((await make({ auth: false, snapshot: true }).request("/api/debug/heap-snapshot")).status, 403);
  const r = await make({ auth: true, snapshot: true, admin: true }).request("/api/debug/heap-snapshot");
  assert.equal(r.status, 200);
  const head = Buffer.from(await r.arrayBuffer()).subarray(0, 40).toString("utf8");
  assert.match(head, /^\{"snapshot":/);
});

test("the structure gauge has one line per structure", () => {
  const lines = structureLines([() => ({ "a.b": 1 }), () => ({ "c.d": 2 })]);
  assert.ok(lines.includes('filedeck_structure_entries{structure="a.b"} 1'));
  assert.ok(lines.includes('filedeck_structure_entries{structure="c.d"} 2'));
});

test("the CPU profile and the heap sample are admin only, and return a profile of the next second", async () => {
  assert.equal((await make({ auth: true, snapshot: false, admin: false }).request("/api/debug/cpu-profile?seconds=1")).status, 403);
  assert.equal((await make({ auth: true, snapshot: false, admin: false }).request("/api/debug/heap-sample?seconds=1")).status, 403);
  const app = make({ auth: true, snapshot: false, admin: true });
  const keep: unknown[] = [];
  const timer = setInterval(() => keep.push(new Array(2000).fill("x".repeat(40))), 5); // live allocations during the sample
  try {
    const cpu = await app.request("/api/debug/cpu-profile?seconds=1");
    assert.equal(cpu.status, 200);
    const p = (await cpu.json()) as { nodes: unknown[]; samples: unknown[] };
    assert.ok(p.nodes.length > 0 && p.samples.length > 0);
    const heap = await app.request("/api/debug/heap-sample?seconds=1");
    assert.equal(heap.status, 200);
    const h = (await heap.json()) as { top: { fn: string; bytes: number }[]; heap: { used: number } };
    assert.ok(h.top.length > 0 && h.top[0]!.bytes > 0, "live allocation sites are listed");
  } finally {
    clearInterval(timer);
  }
});
