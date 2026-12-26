import assert from "node:assert/strict";
import { test } from "node:test";
import { LiveSampler, MemoryLiveStore, type LiveSnapshot } from "../src/hub-store/live-state.ts";

const snapshot = { status: { sampledAt: 1, sizeStore: { available: true, damaged: false }, roots: [], watcher: {}, journal: {} }, sizes: null, jobs: { running: 0, queued: 0 }, pressure: { io: null, filesystems: [] } } as unknown as LiveSnapshot;

test("memory live state fences polls and reports stale rows", async () => {
  let now = 1000;
  const store = new MemoryLiveStore(() => now);
  const first = await store.claim(100);
  assert.equal(first, 1000);
  assert.equal(await store.claim(100), undefined);
  assert.equal(await store.publish(first!, [{ node: "n", state: "available", snapshot }]), true);
  assert.equal((await store.read(["n"], 50))[0]!.stale, false);
  now = 1100;
  assert.equal((await store.read(["n"], 50))[0]!.stale, true);
  assert.equal(await store.publish(999, [{ node: "n", state: "available", snapshot }]), false);
});

test("live sampler polls once and publishes an unavailable node without a queue", async () => {
  let calls = 0;
  const store = new MemoryLiveStore(() => 1000);
  const sampler = new LiveSampler({
    store, nodes: ["n"], intervalMs: 60_000, writable: () => true,
    fetch: async () => { calls++; return new Response("offline", { status: 503 }); },
    log: () => undefined,
  });
  sampler.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await sampler.stop();
  assert.equal(calls, 1);
  const row = (await store.read(["n"], 60_000))[0]!;
  assert.equal(row.state, "unavailable");
  assert.equal(row.stale, false);
});
