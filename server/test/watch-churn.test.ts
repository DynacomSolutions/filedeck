import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { FanWatch, type ChangeSink } from "../src/fanwatch.ts";
import { WatchChurn } from "../src/watch-churn.ts";
import { SizeStore } from "../src/size-store.ts";

const options = { root: "/", helper: "", procMounts: "/proc/mounts", commitMs: 30_000 };
const tick = (w: FanWatch) => (w as unknown as { tick(): Promise<void> }).tick();
const flush = (w: FanWatch) => (w as unknown as { commit(): Promise<void> }).commit();

test("one path ramps from 150 ms to 30 s, has a fixed deadline, and cools independently", () => {
  const q = new WatchChurn(30_000, 2000);
  const expected = new Map([[1, 150], [4, 1000], [16, 5000], [51, 15000], [101, 30000]]);
  for (let n = 1; n <= 101; n++) {
    q.observe("/a", n);
    if (expected.has(n)) assert.equal(q.interval, expected.get(n));
  }
  for (let t = 200; t <= 30_000; t += 100) {
    q.observe("/a", t);
    assert.deepEqual(q.take(t).paths, []);
  }
  assert.deepEqual(q.take(30_001).paths, ["/a"]);
  q.observe("/a", 35_001);
  assert.equal(q.interval, 150);
  assert.deepEqual(q.take(35_151).paths, ["/a"]);
});

for (const type of ["queue", "slow writer", "concurrent storms"]) {
  test(`${type} increases only a busy path's debounce`, () => {
    const q = new WatchChurn(30_000, 64);
    for (let i = 0; i < 4; i++) q.observe("/build", 0);
    assert.equal(q.interval, 1000);
    if (type === "slow writer") q.feedback(1, 500);
    if (type === "queue") for (let i = 0; i < 32; i++) q.observe("/tmp/" + i, 1);
    if (type === "concurrent storms") for (let i = 0; i < 500; i++) q.observe(i % 2 ? "/x" : "/y", 1);
    q.observe("/build", 2);
    q.observe("/docs", 2);
    assert.equal(q.queue.get("/build")?.due, 5000);
    assert.ok(q.take(152).paths.includes("/docs"));
  });
}

for (const trees of [1, 3, 8]) for (const count of [10_000, 50_000, 100_000]) {
  test(`${count} mixed events across ${trees} build trees, quiet sibling stays live`, async t => {
    let now = 100_000, writes = 0, fallbacks = 0;
    t.mock.method(Date, "now", () => now);
    const waiting = new Set<string>(), applied = new Map<string, number>();
    const sink: ChangeSink = {
      markStale() { fallbacks++; },
      async applyChanged() { assert.fail("single-folder fallback"); },
      async notePending(items) {
        writes++;
        for (const { path } of items) waiting.add(path);
        return true;
      },
      async takeDue() { const batch = [...waiting]; waiting.clear(); return batch; },
      async applyBatch(paths) {
        writes++;
        for (const p of paths) applied.set(p, now);
        return { done: new Set(paths), busy: new Set() };
      },
      async noteRan() { writes++; },
    };
    const w = new FanWatch(sink, options);
    t.after(() => w.stop());
    const changed = new Set<string>();
    for (let i = 0; i < count; i++) {
      const folder = "/workspace/run-" + (i % trees) + "/.gradle/caches/" + (i % 64);
      changed.add(folder);
      w.line(i % 5 === 4 ? `R f ${folder}/new\t${folder}/old` : `${"CMWD"[i % 4]} f ${folder}/out`);
      if (i % 500 === 0) {
        if (i % 5000 === 0) w.line(`W f /workspace/editor/${i}/text`);
        assert.ok(w.pressure().depth <= 2000);
        now += 100;
        await tick(w);
        if (i % 5000 === 500) assert.equal(applied.get("/workspace/editor/" + (i - 500)), now);
      }
    }
    now += 1100;
    await tick(w);
    assert.equal(w.status().lostEvents, 0);
    assert.equal(fallbacks, 0);
    assert.equal(w.status().size.excludedEvents, 0);
    assert.ok(writes * 100 <= count, `${writes} writes for ${count} events`);
    for (const folder of changed) assert.ok(applied.has(folder), folder);
    assert.equal(w.pressure().depth, 0);
  });
}

test("oversized high-cardinality changes compact to one targeted checkpoint without losing coverage", () => {
  const q = new WatchChurn(30_000, 256);
  for (let i = 0; i < 100_000; i++) {
    q.observe("/containerd/overlayfs/snapshots/" + i, 0);
    assert.ok(q.queue.size <= 256 && q.counters <= 256);
  }
  q.observe("/home/user", 10);
  assert.deepEqual(q.take(160).paths, ["/home/user"]);
  assert.deepEqual(q.take(1100).trees, ["/containerd/overlayfs/snapshots"]);
});

test("a held lock does no work between release notifications, then applies the latest value", async t => {
  let unlock!: () => void;
  const holder = new Promise<void>(resolve => { unlock = resolve; });
  let blocked = true, attempts = 0, takes = 0, runs = 0, notes = 0;
  const sink: ChangeSink = {
    markStale() { assert.fail("unnecessary stale mark"); },
    async applyChanged() { assert.fail("busy fallback"); },
    async notePending() { notes++; return true; },
    async takeDue() { return ++takes === 1 ? ["/busy"] : []; },
    async noteRan() { runs++; },
    watchBlocker(paths) { return paths && blocked ? holder : undefined; },
    async applyBatch(paths) {
      attempts++;
      return { done: new Set(blocked ? [] : paths), busy: new Set(blocked ? paths : []) };
    },
  };
  const w = new FanWatch(sink, options);
  t.after(() => w.stop());
  w.line("C f /busy/file");
  await flush(w);
  for (let i = 0; i < 1000; i++) await tick(w);
  assert.deepEqual([attempts, takes, runs, notes], [1, 1, 0, 1]);
  blocked = false;
  unlock();
  await yieldTurn();
  assert.deepEqual([attempts, runs, notes, w.pressure().deferred], [2, 1, 1, 0]);
});

for (const directory of [false, true]) {
  test(`delete, move and recreate a ${directory ? "directory" : "file"} before flush, roll up and reopen`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-races-"));
    const root = path.join(dir, "tree"), file = path.join(dir, "sizes.db");
    const open = () => new SizeStore(file, { root, ttlMs: 60_000, maxEntries: 10000 });
    const store = open(), w = new FanWatch(store, { ...options, root });
    t.after(async () => { w.stop(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const a = root + "/a/one", b = root + "/b/two";
    fs.mkdirSync(root + "/a", { recursive: true });
    fs.mkdirSync(root + "/b");
    const create = (p: string, data: string) => {
      if (directory) fs.mkdirSync(p);
      fs.writeFileSync(p + (directory ? "/file" : ""), data);
    };
    create(a, "old");
    await store.scan("/");
    const kind = directory ? "d" : "f";
    fs.renameSync(a, b);
    w.line(`R ${kind} ${b}\t${a}`);
    fs.rmSync(b, { recursive: true });
    w.line(`D ${kind} ${b}`);
    create(a, "a1234567");
    create(b, "b1");
    w.line(`C ${kind} ${a}`);
    w.line(`C ${kind} ${b}`);
    await flush(w);
    const summary = await store.liveSummary(["/"]);
    assert.equal(summary?.folders.find(row => row.path === "/")?.bytes, 10);
    assert.equal(summary?.folders.find(row => row.path === "/a")?.bytes, 8);
    assert.equal(summary?.folders.find(row => row.path === "/b")?.bytes, 2);
    w.stop();
    await store.close();
    const restarted = open();
    try {
      await restarted.whenWriter();
      assert.deepEqual((await restarted.liveSummary(["/"]))?.folders, summary?.folders);
      assert.equal((await restarted.scan("/")).bytes, 10);
    } finally { await restarted.close(); }
  });
}

test("slow traffic after a burst returns to the fast window without going completely idle", () => {
  const q = new WatchChurn(30_000, 256);
  for (let i = 0; i < 200; i++) q.observe("/hot", 0);
  // Space events just below the idle threshold and simulate the timer.
  for (let i = 1; i <= 10; i++) {
    q.take(i * 900 - 100);
    q.observe("/hot", i * 900);
    q.take(i * 900);
  }
  assert.equal(q.queue.get("/hot")?.due, 9150);
});

test("a narrow lock leaves editor changes live while repeated events stay parked", async t => {
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  const writes: string[][] = [], calls: string[][] = [];
  let due: string[] = [], busy = true;
  const w = new FanWatch({
    markStale() { assert.fail(); },
    async applyChanged() { assert.fail(); },
    async notePending(rows) {
      due = rows.map(r => r.path);
      writes.push(due);
      return true;
    },
    async takeDue() { const paths = due; due = []; return paths; },
    async applyBatch(paths) {
      calls.push(paths);
      const blocked = paths.filter(p => p === "/build/out" && busy);
      return { done: new Set(paths.filter(p => !blocked.includes(p))), busy: new Set(blocked) };
    },
    watchBlocker(paths) { return paths && busy ? gate : undefined; },
  }, options);
  t.after(() => w.stop());
  w.line("C f /build/out/file");
  await flush(w);
  for (let i = 0; i < 10_000; i++) w.line("M f /build/out/file");
  w.line("W f /docs/editor/file");
  now += 200;
  await tick(w);
  assert.deepEqual(writes, [["/build/out"], ["/docs/editor"]]);
  assert.deepEqual(calls, writes);
  busy = false;
  unlock();
  await yieldTurn();
  assert.deepEqual(calls, [...writes, ["/build/out"]]);
});

test("adaptive drain retains due changes across a long root walk", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deferred-root-"));
  const store = new SizeStore(path.join(dir, "sizes.db"), { root: dir, ttlMs: 60_000, maxEntries: 1000 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();
  await store.notePending([{ path: "/still-pending", dueAt: Date.now() - 600_000, modify: false }], 30_000);
  assert.deepEqual(await store.takeDue(Date.now(), 10, { modifyMs: 30_000, settleMs: 1000, adaptive: true }), ["/still-pending"]);
});

test("deep builds with distinct parents collapse at the first shared busy ancestor", () => {
  const q = new WatchChurn(30_000, 2000);
  const paths = new Set<string>();
  for (let i = 0; i < 500; ++i) {
    const p = `/workspace/build/jobs/${i}/debug/obj`;
    q.observe(p, i);
    paths.add(p);
  }
  assert.deepEqual([...q.queue.keys()], ["/workspace/build/jobs"]);
  q.observe("/workspace/editor", 500);
  assert.deepEqual(q.take(650).paths, ["/workspace/editor"]);
  assert.deepEqual(new Set(q.take(1500).paths), paths);
});

test("separate builds cannot heat a workspace through repeated writes to their own directories", () => {
  const q = new WatchChurn(30_000, 2000);
  for (let i = 0; i < 100_000; ++i) q.observe(`/workspace/project-${i % 8}/obj/${i % 127}`, 0);
  q.observe("/workspace/editor", 1);
  assert.deepEqual(q.take(151).paths, ["/workspace/editor"]);
  assert.equal(q.count, 8);
  assert.equal(q.take(1000).paths.length, 8 * 127);
});
