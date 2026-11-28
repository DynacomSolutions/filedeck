import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { SizeStore } from "../src/size-store.ts";

/**
 * Load tests for the agent that was found at its CPU limit with a slow /healthz (29 Nov 2026):
 *  - while size walks, folder answers and a flood of change events run, /healthz and /readyz answer fast (p99 under 100 ms);
 *  - repeated size sessions on a big tree do not grow the heap.
 */
const work = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-busy-"));
const closers: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of closers.reverse()) await c();
  fs.rmSync(work, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `dirs` folders with `files` files each, in a three level fan, under `base` */
function makeTree(base: string, dirs: number, files: number) {
  for (let i = 0; i < dirs; i++) {
    const d = path.join(base, `a${i % 20}`, `b${i % 100}`, `c${i}`);
    fs.mkdirSync(d, { recursive: true });
    for (let f = 0; f < files; f++) fs.writeFileSync(path.join(d, `f${f}`), "x".repeat(f % 5));
  }
}
const gc = (() => {
  v8.setFlagsFromString("--expose-gc");
  return vm.runInNewContext("gc") as () => void;
})();

test("under size walks, answers and an event flood, /healthz and /readyz answer within 100 ms at the 99th percentile", async () => {
  const root = path.join(work, "load-root");
  makeTree(root, 500, 20); // 10 000 files, 500 folders
  const idx = path.join(work, "load-idx");
  fs.mkdirSync(idx);
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "load", FILEDECK_INDEX_DIR: idx, FILEDECK_SANDBOX: "off" } as never));
  const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  await new Promise((r) => server.once("listening", r));
  closers.push(
    () => (app as unknown as { close(): Promise<void> }).close(),
    () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  );
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const bus = (app as unknown as { events: { publish(e: object): void } }).events;

  const lat: number[] = [];
  let run = true;
  const probe = (async () => {
    for (let i = 0; run; i++) {
      const t = performance.now();
      const r = await fetch(`${base}${i % 2 ? "/readyz" : "/healthz"}`);
      await r.text();
      assert.equal(r.status, 200);
      lat.push(performance.now() - t);
      await sleep(10);
    }
  })();
  // a flood of change events from the watcher (the bus encodes, labels and journals each one)
  const flood = (async () => {
    for (let n = 0; run; n++) {
      for (let i = 0; i < 500; i++) bus.publish({ kind: i % 3 ? "modify" : "create", dir: false, path: `/a${i % 20}/b${i % 100}/f${n}-${i}` });
      await sleep(10);
    }
  })();
  const post = async (p: string, fresh: boolean) => {
    const r = await fetch(`${base}/api/jobs/size`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: p, fresh }) });
    const j = (await r.json()) as { id: string };
    for (;;) {
      const s = (await (await fetch(`${base}/api/jobs/${j.id}`)).json()) as { state: string };
      if (s.state === "done") return;
      assert.ok(s.state === "queued" || s.state === "running", s.state);
      await sleep(25);
    }
  };
  const t0 = Date.now();
  await post("/", true);
  await post("/", true); // a second full re-read, as a burst of changes causes
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${base}/api/du?path=/&depth=4&all=1`);
    assert.equal(r.status, 200);
    await r.text();
  }
  run = false;
  await Promise.all([probe, flood]);
  lat.sort((a, b) => a - b);
  const p99 = lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.99))]!;
  console.log(`health probes under load: n=${lat.length} p50=${lat[lat.length >> 1]!.toFixed(1)} ms p99=${p99.toFixed(1)} ms max=${lat[lat.length - 1]!.toFixed(1)} ms over ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  assert.ok(lat.length > 100, `probed ${lat.length} times`);
  assert.ok(p99 < 100, `p99 ${p99.toFixed(1)} ms`);

  // the numbers the scrape gives for this
  const m = await (await fetch(`${base}/metrics`)).text();
  assert.match(m, /^filedeck_event_loop_lag_seconds\{quantile="0.99"\} \d/m);
  assert.match(m, /^filedeck_process_heap_used_bytes \d+/m);
  assert.match(m, /^filedeck_walk_cpu_paced_seconds_total \d/m);
});

test("repeated size sessions on a big tree do not grow the heap", async () => {
  const root = path.join(work, "mem-root");
  makeTree(root, 250, 20);
  const store = new SizeStore(path.join(work, "mem-sizes.db"), { root, ttlMs: 60_000, maxEntries: 1_000_000 });
  closers.push(() => store.close());
  await store.mayScan();
  const heap = () => (gc(), gc(), process.memoryUsage().heapUsed);
  const session = async () => {
    await store.scan("/", undefined, true);
    for (let i = 0; i < 3; i++) {
      const r = await store.tree("/", 4, true);
      assert.equal(r.truncated, false);
    }
    let n = 0;
    await store.treeEach("/", 5, true, () => void n++);
    assert.ok(n > 5_000);
  };
  await session(); // warm up: statements, caches, JIT
  const base = heap();
  for (let i = 0; i < 5; i++) await session();
  const grown = heap() - base;
  console.log(`heap after 5 more size sessions: ${(grown / 1e6).toFixed(1)} MB over the warm base of ${(base / 1e6).toFixed(0)} MB`);
  assert.ok(grown < 24 * 1024 * 1024, `heap grew by ${(grown / 1e6).toFixed(1)} MB`);
});

test("a walk waits when the pacer says so, and asks it between folders", async () => {
  const root = path.join(work, "pace-root");
  makeTree(root, 40, 3);
  let asked = 0;
  let waited = 0;
  const pacer = Object.assign(
    () => {
      asked++;
      waited += 2;
      return 2;
    },
    { pacedMs: 0, limitCores: 1 },
  );
  const store = new SizeStore(":memory:", { root, ttlMs: 60_000, maxEntries: 100_000, pacer });
  closers.push(() => store.close());
  const t0 = performance.now();
  const r = await store.scan("/", undefined, true);
  const ms = performance.now() - t0;
  assert.ok(r.dirs >= 40);
  assert.ok(asked >= 40, `the pacer was asked ${asked} times`);
  assert.ok(ms >= waited * 0.8, `the walk took ${ms.toFixed(0)} ms for ${waited} ms of waiting`);
});
