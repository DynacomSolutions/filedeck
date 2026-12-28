import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { FanWatch, type ChangeSink } from "../src/fanwatch.ts";
import { fillMountPolicy, mountDevice } from "../src/mounts.ts";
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
  assert.deepEqual([attempts, takes, runs, notes], [1, 1, 0, 0]);
  blocked = false;
  unlock();
  await yieldTurn();
  assert.deepEqual([attempts, runs, notes, w.pressure().deferred], [2, 1, 0, 0]);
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
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, [["/build/out"], ["/docs/editor"]]);
  busy = false;
  unlock();
  await yieldTurn();
  assert.deepEqual(calls, [["/build/out"], ["/docs/editor"], ["/build/out"]]);
});

test("adaptive recovery parks under a root scan and collapses stale or oversized queues in bounded transactions", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deferred-root-"));
  const file = path.join(dir, "sizes.db");
  const root = path.join(dir, "tree");
  fs.mkdirSync(root + "/jobs", { recursive: true });
  fs.mkdirSync(root + "/quiet");
  const store = new SizeStore(file, { root, ttlMs: 60_000, maxEntries: 1000 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.scan("/");
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const pending = () => Number(db.prepare("SELECT count(*) n FROM pending").get()!.n);
  const now = Date.now();
  const timing = { modifyMs: 30_000, settleMs: 1000, adaptive: true, commitMs: 30_000, dirtyMax: 2000 };
  for (const [count, age] of [[10_501, 600_000], [4001, 0], [1, 600_000]] as const) {
    await store.notePending(Array.from({ length: count }, (_, i) => ({
      path: "/jobs/" + i, dueAt: now - age, modify: false,
    })), timing.modifyMs);
    const release = await store.lock("/");
    try {
      assert.deepEqual(await store.takeDue(now, 256, timing), []);
      assert.equal(pending(), count);
    } finally { release(); }
    const tx = store.writeTransactions;
    assert.equal(await store.takeDue(now, 256, timing), null);
    const writes = store.writeTransactions - tx;
    if (count > 10_000) assert.ok(writes > 1 && writes < count / 256, String(writes));
    assert.equal(pending(), 0);
    assert.deepEqual(db.prepare("SELECT path FROM dirty").all().map(r => r.path), ["/jobs"]);
    assert.deepEqual(await store.takeDue(now, 256, timing), []);
  }
});

test("live changes pass between recovery pages and a short tail still collapses", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "interleaved-recovery-"));
  const store = new SizeStore(":memory:", { root: dir, ttlMs: 60_000, maxEntries: 1000 });
  const applied: string[][] = [];
  const watch = new FanWatch(store, options);
  t.after(async () => { watch.stop(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(store, "applyBatch", async (ps: string[]) => {
    applied.push(ps);
    return { done: new Set(ps), busy: new Set() };
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await store.notePending(Array.from({ length: 4001 }, (_, i) => ({
    path: "/jobs/" + i, dueAt: now, modify: false,
  })), 1000);
  const state = watch as unknown as { nextTakeAt: number };
  watch.line("W f /editor/file");
  await flush(watch);
  assert.deepEqual(applied, [["/editor"]]);
  assert.ok(state.nextTakeAt > now && Number.isFinite(state.nextTakeAt));
  for (let page = 1; page < 4; page++) {
    assert.ok(state.nextTakeAt > now);
    now = state.nextTakeAt;
    await tick(watch);
  }
  assert.deepEqual(applied, [["/editor"]]);
  assert.equal(state.nextTakeAt, Infinity);
  assert.deepEqual(await store.takeDue(now, 256, { modifyMs: 30000, settleMs: 1000, adaptive: true }), []);
});

test("adaptive batches bypass pending, compact wide trees and preserve parked paths on handover", async t => {
  const trees: string[][] = [], saved: string[][] = [], applied: string[][] = [];
  let takes = 0, runs = 0;
  const watch = new FanWatch({
    markStale() { assert.fail(); }, async applyChanged() { assert.fail(); },
    async markTrees(ps) { trees.push(ps); return true; },
    async takeDue() { takes++; return []; },
    async notePending(items) { saved.push(items.map(i => i.path)); return true; },
    async noteRan() { runs++; },
    async applyBatch(ps) {
      applied.push(ps);
      return { done: new Set(ps.filter(p => p !== "/locked")), busy: new Set(ps.filter(p => p === "/locked")) };
    },
    watchBlocker(ps) { return ps ? new Promise<void>(() => {}) : undefined; },
  }, options);
  t.after(() => watch.stop());
  await tick(watch); // startup recovery
  for (let i = 0; i < 2000; i++) watch.line(`W f /jobs/${i}/output`);
  watch.line("W f /editor/file");
  watch.line("W f /locked/file");
  await flush(watch);
  assert.deepEqual(trees, [["/jobs"]]);
  assert.deepEqual(applied, [["/editor", "/locked"]]);
  assert.equal(watch.settled("/locked"), false);
  assert.equal(watch.settled("/editor"), true);
  assert.deepEqual([takes, runs, saved.length], [1, 0, 0]);
  await watch.handover(0);
  assert.deepEqual(saved, [["/locked"]]);
});

test("adaptive timer sleeps to the quiet check and a cold path advances it", async t => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);
  const applied: string[] = [];
  const watch = new FanWatch({
    markStale() { assert.fail(); }, async applyChanged(p) { applied.push(p); },
  }, options);
  t.after(() => watch.stop());
  const timer = watch as unknown as { timerAt: number; timer: NodeJS.Timeout | null };
  for (let i = 0; i < 200; i++) watch.line("W f /jobs/out");
  // Simulate the first timer firing after escalation of the original deadline.
  now += 150;
  clearTimeout(timer.timer!);
  timer.timer = null;
  await tick(watch);
  assert.equal(timer.timerAt, 101_000);
  watch.line("W f /editor/out");
  assert.equal(timer.timerAt, now + 150);
  now += 150;
  await tick(watch);
  assert.deepEqual(applied, ["/editor"]);
});

test("deep builds with distinct parents collapse at the first shared busy ancestor", () => {
  const q = new WatchChurn(30_000, 2000);
  for (let i = 0; i < 500; ++i) {
    const p = `/workspace/build/jobs/${i}/debug/obj`;
    q.observe(p, i);
  }
  assert.deepEqual([...q.queue.keys()], ["/workspace/build/jobs"]);
  q.observe("/workspace/editor", 500);
  assert.deepEqual(q.take(650).paths, ["/workspace/editor"]);
  assert.deepEqual(q.take(1500), { paths: [], trees: ["/workspace/build/jobs"] });
});

test("separate builds cannot heat a workspace through repeated writes to their own directories", () => {
  const q = new WatchChurn(30_000, 2000);
  for (let i = 0; i < 100_000; ++i) q.observe(`/workspace/project-${i % 8}/obj/${i % 127}`, 0);
  q.observe("/workspace/editor", 1);
  assert.deepEqual(q.take(151).paths, ["/workspace/editor"]);
  assert.equal(q.count, 8);
  const result = q.take(1000);
  assert.deepEqual(result.paths, []);
  assert.deepEqual(result.trees.sort(), Array.from({ length: 8 }, (_, i) => `/workspace/project-${i}/obj`));
});

test("capacity compaction does not collapse quiet /home/user into / and respects backoff across churn ticks", () => {
  const q = new WatchChurn(30_000, 100);
  for (let i = 0; i < 99; i++) q.observe(`/d${i}`, 1000);
  q.observe("/home/user", 1000);
  assert.equal(q.queue.has("/"), false, "quiet arrival must not collapse /");
  const flushed = q.take(1200);
  assert.ok(flushed.paths.includes("/home/user"), "quiet /home/user must flush within <300 ms");
  assert.deepEqual(flushed.trees, []);

  // Also verify compaction picks the heaviest existing subtree when over capacity instead of climbing from quiet /home/user.
  const q2 = new WatchChurn(30_000, 100);
  for (let i = 0; i < 100; i++) q2.observe(`/build/job-${i}`, 1000);
  q2.observe("/home/user", 1000);
  assert.equal(q2.queue.has("/"), false, "over-capacity compaction must pick /build, not /");
  assert.ok(q2.queue.has("/build"));
  assert.ok(q2.take(1200).paths.includes("/home/user"), "quiet /home/user must stay live under /build compaction");

  // Capacity-collapsed trees must respect their backoff window instead of flushing every 100 ms.
  const q3 = new WatchChurn(30_000, 100);
  let treeFlushes = 0;
  for (let tickIdx = 0; tickIdx < 5; tickIdx++) {
    const now = 2000 + tickIdx * 100;
    for (let i = 0; i < 150; i++) q3.observe(`/ephemeral-${tickIdx}-${i}`, now);
    assert.ok(q3.queue.size <= 100);
    const out = q3.take(now + 100);
    treeFlushes += out.trees.length;
  }
  assert.equal(treeFlushes, 0, "capacity-collapsed trees must wait out their backoff instead of flushing every 100 ms");

  // Wide depth-2 churn (/u0/sub .. /u499/sub) must keep queue.size strictly bounded <= capacity.
  const q4 = new WatchChurn(30_000, 100);
  for (let i = 0; i < 500; i++) {
    q4.observe(`/u${i}/sub`, 3000);
    assert.ok(q4.queue.size <= 100, `queue.size must stay <= 100 at i=${i}, got ${q4.queue.size}`);
  }
  assert.equal(q4.queue.has("/"), true, "uncollapsible depth-2 fanout must fall back to /");

  // 100 top-level dirs + quiet /home/user must not leave queue.size > capacity or collapse only /home/user.
  const q5 = new WatchChurn(30_000, 100);
  for (let i = 0; i < 100; i++) q5.observe(`/d${i}`, 4000);
  q5.observe("/home/user", 4000);
  assert.ok(q5.queue.size <= 100, `queue.size must shrink <= 100, got ${q5.queue.size}`);
  assert.equal(q5.queue.has("/home"), false, "count-1 ancestor /home must not be collapsed ahead of top-level fanout");
});

test("refreshEntries preserves mountpoint children and keeps /home/alice vouched on root updates", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mount-refresh-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "proc"), { recursive: true });
  fs.mkdirSync(path.join(root, "mnt"), { recursive: true });
  fs.mkdirSync(path.join(root, "home/alice"), { recursive: true });
  fs.writeFileSync(path.join(root, "rootfile.txt"), "1234");
  fs.writeFileSync(path.join(root, "mnt/disk.bin"), "12345");
  fs.writeFileSync(path.join(root, "home/alice/file.txt"), "hello!");
  const rootDev = Number(fs.statSync(root).dev);
  const procDev = rootDev + 1;
  const mntDev = rootDev + 2;
  const realLstat = fsp.lstat.bind(fsp);
  const realStat = fsp.stat.bind(fsp);
  const withCrossDev = <T extends typeof fsp.lstat>(fn: T) => (async (p: fs.PathLike, ...rest: unknown[]) => {
    const s = await (fn as (...args: unknown[]) => Promise<fs.Stats>)(p, ...rest);
    const sp = String(p);
    if (sp === path.join(root, "proc") || sp.startsWith(path.join(root, "proc") + "/")) {
      Object.defineProperty(s, "dev", { value: procDev });
    } else if (sp === path.join(root, "mnt") || sp.startsWith(path.join(root, "mnt") + "/")) {
      Object.defineProperty(s, "dev", { value: mntDev });
    }
    return s;
  }) as T;
  t.mock.method(fsp, "lstat", withCrossDev(realLstat));
  t.mock.method(fsp, "stat", withCrossDev(realStat));

  const procMounts = path.join(dir, "mounts");
  const mountInfo = path.join(dir, "mountinfo");
  fs.writeFileSync(procMounts, "/dev/root / ext4 rw 0 0\nproc /proc proc rw 0 0\n/dev/mnt /mnt ext4 rw 0 0\n");
  fs.writeFileSync(mountInfo, [
    `1 0 ${mountDevice(BigInt(rootDev))} / / rw - ext4 /dev/root rw`,
    `2 1 ${mountDevice(BigInt(procDev))} / /proc rw - proc proc rw`,
    `3 1 ${mountDevice(BigInt(mntDev))} / /mnt rw - ext4 /dev/mnt rw`,
  ].join("\n") + "\n");
  const policy = await fillMountPolicy(root, procMounts, "");
  const store = new SizeStore(path.join(dir, "sizes.db"), {
    root, ttlMs: 60_000, maxEntries: 1000,
    mountPolicy: async () => policy,
  });
  store.covers = () => true;
  store.quiet = () => true;
  store.watchedSince = () => 1;
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();

  await store.scan("/");
  await store.scan("/home/alice");
  await store.scan("/mnt");
  assert.equal(await store.vouches("/home/alice"), true, "initial scan must vouch /home/alice");
  const beforeMounts = (await store.tree("/", 1, false)).entries.filter((e) => e.type === "mount").map((e) => e.path);
  assert.deepEqual(beforeMounts, ["/mnt", "/proc"]);

  // Modify /rootfile.txt and apply via applyBatch(["/"]).
  fs.writeFileSync(path.join(root, "rootfile.txt"), "1234567890");
  const batch = await store.applyBatch(["/"], () => false);
  assert.equal(batch.done.has("/"), true, "applyBatch(['/']) must succeed with mountpoint children");
  assert.equal((await store.tree("/", 0, false)).entries[0]?.bytes, 16);
  assert.equal(await store.vouches("/home/alice"), true, "vouches('/home/alice') must stay true after applyBatch('/')");
  assert.deepEqual(
    (await store.tree("/", 1, false)).entries.filter((e) => e.type === "mount").map((e) => e.path),
    ["/mnt", "/proc"],
    "mountpoints table must retain /mnt and /proc after applyBatch",
  );
  assert.equal((await store.tree("/mnt", 0, false)).entries[0]?.bytes, 5, "stored mount row /mnt must not be deleted");

  // Modify /rootfile.txt again and apply via applyChanged("/").
  fs.writeFileSync(path.join(root, "rootfile.txt"), "12");
  assert.equal(await store.applyChanged("/"), true);
  assert.equal((await store.tree("/", 0, false)).entries[0]?.bytes, 8);
  assert.equal(await store.vouches("/home/alice"), true, "vouches('/home/alice') must stay true after applyChanged('/')");
  assert.deepEqual(
    (await store.tree("/", 1, false)).entries.filter((e) => e.type === "mount").map((e) => e.path),
    ["/mnt", "/proc"],
    "mountpoints table must retain /mnt and /proc after applyChanged",
  );
  assert.equal((await store.tree("/mnt", 0, false)).entries[0]?.bytes, 5, "stored mount row /mnt must survive applyChanged");
});

test("refreshEntries preserves same-device boundary directory bytes and never inserts fake mountpoints", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-boundary-snap-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "snap"), { recursive: true });
  fs.mkdirSync(path.join(root, "proc"), { recursive: true });
  fs.writeFileSync(path.join(root, "snap/pkg.bin"), "x".repeat(1000));
  fs.writeFileSync(path.join(root, "rootfile.txt"), "1234");
  const rootDev = Number(fs.statSync(root).dev);
  const procDev = rootDev + 1;
  const realLstat = fsp.lstat.bind(fsp);
  const realStat = fsp.stat.bind(fsp);
  const withProcDev = <T extends typeof fsp.lstat>(fn: T) => (async (p: fs.PathLike, ...rest: unknown[]) => {
    const s = await (fn as (...args: unknown[]) => Promise<fs.Stats>)(p, ...rest);
    const sp = String(p);
    if (sp === path.join(root, "proc") || sp.startsWith(path.join(root, "proc") + "/")) {
      Object.defineProperty(s, "dev", { value: procDev });
    }
    return s;
  }) as T;
  t.mock.method(fsp, "lstat", withProcDev(realLstat));
  t.mock.method(fsp, "stat", withProcDev(realStat));

  const procMounts = path.join(dir, "mounts");
  const mountInfo = path.join(dir, "mountinfo");
  fs.writeFileSync(procMounts, "/dev/root / ext4 rw 0 0\nproc /proc proc rw 0 0\n");
  fs.writeFileSync(mountInfo, [
    `1 0 ${mountDevice(BigInt(rootDev))} / / rw - ext4 /dev/root rw`,
    `2 1 ${mountDevice(BigInt(procDev))} / /proc rw - proc proc rw`,
  ].join("\n") + "\n");
  const policy = await fillMountPolicy(root, procMounts, "");
  assert.equal(policy.boundary("/snap"), true, "/snap must be a same-device policy boundary");
  assert.equal(policy.points.has("/snap"), false, "/snap must not be in policy.points");

  const store = new SizeStore(path.join(dir, "sizes.db"), {
    root, ttlMs: 60_000, maxEntries: 1000,
    mountPolicy: async () => policy,
  });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();

  // Foreground scan includes same-device /snap (1000 B) + /rootfile.txt (4 B) = 1004 B.
  await store.scan("/");
  assert.equal((await store.tree("/", 0, false)).entries[0]?.bytes, 1004);

  // Edit /rootfile.txt to 6 B and run applyBatch(["/"]).
  fs.writeFileSync(path.join(root, "rootfile.txt"), "123456");
  const res = await store.applyBatch(["/"], () => false);
  assert.equal(res.done.has("/"), true);
  assert.equal((await store.tree("/", 0, false)).entries[0]?.bytes, 1006, "/ must retain /snap bytes");
  const rootEntries = (await store.tree("/", 1, false)).entries;
  const snapEntries = rootEntries.filter((e) => e.path === "/snap");
  assert.equal(snapEntries.length, 1, "/snap must not appear as duplicate mount+dir entries");
  assert.equal(snapEntries[0]?.type, "dir", "/snap must stay type=dir, not mount");
  assert.deepEqual(
    rootEntries.filter((e) => e.type === "mount").map((e) => e.path),
    ["/proc"],
    "only real mountpoints may be in mountpoints table",
  );
});

test("applyBatch handles transient ENOENT and isolates per-directory errors from quiet siblings", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-enoent-batch-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "zzz_hot_churn/sub"), { recursive: true });
  fs.mkdirSync(path.join(root, "aaa_quiet/sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "zzz_hot_churn/ephemeral.txt"), "temp");
  fs.writeFileSync(path.join(root, "zzz_hot_churn/keep.txt"), "ok");
  fs.writeFileSync(path.join(root, "aaa_quiet/doc.txt"), "old");
  const store = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 1000 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();
  await store.scan("/");

  fs.writeFileSync(path.join(root, "aaa_quiet/doc.txt"), "updated-quiet");
  const realLstat = fsp.lstat.bind(fsp);
  t.mock.method(fsp, "lstat", async (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).endsWith("zzz_hot_churn/ephemeral.txt")) {
      const err = new Error("ENOENT: vanished") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return (realLstat as (...args: unknown[]) => Promise<fs.Stats>)(p, ...rest);
  });

  const res = await store.applyBatch(["/zzz_hot_churn", "/aaa_quiet"], () => false);
  assert.equal(res.done.has("/aaa_quiet"), true, "/aaa_quiet must succeed despite transient ENOENT in /zzz_hot_churn");
  assert.equal((await store.tree("/aaa_quiet", 0, false)).entries[0]?.bytes, "updated-quiet".length);
  assert.equal(res.done.has("/zzz_hot_churn"), true, "vanished ephemeral entry must be skipped cleanly");
  assert.equal((await store.tree("/zzz_hot_churn", 0, false)).entries[0]?.bytes, 2);

  // Also verify a non-ENOENT per-directory error in /zzz_hot_churn does not abort /aaa_quiet.
  fs.writeFileSync(path.join(root, "aaa_quiet/doc.txt"), "updated-again");
  t.mock.method(fsp, "lstat", async (p: fs.PathLike, ...rest: unknown[]) => {
    if (String(p).endsWith("zzz_hot_churn/keep.txt")) {
      const err = new Error("EACCES: denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    }
    return (realLstat as (...args: unknown[]) => Promise<fs.Stats>)(p, ...rest);
  });
  const res2 = await store.applyBatch(["/zzz_hot_churn", "/aaa_quiet"], () => false);
  assert.equal(res2.done.has("/aaa_quiet"), true, "/aaa_quiet must still succeed when /zzz_hot_churn throws EACCES");
  assert.equal(res2.done.has("/zzz_hot_churn"), false);
  assert.equal((await store.tree("/aaa_quiet", 0, false)).entries[0]?.bytes, "updated-again".length);
});

test("refreshEntries refuses to reuse stale-marked or dirty child rows and keeps liveSummary pending", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-stale-child-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "workspace/hot"), { recursive: true });
  fs.writeFileSync(path.join(root, "workspace/hot/data.bin"), "x".repeat(100));
  fs.writeFileSync(path.join(root, "workspace/readme.txt"), "hi");
  const store = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 1000 });
  store.quiet = () => true;
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();
  await store.scan("/workspace");

  // Overwrite data.bin to 50,000 B (mtime of /workspace/hot does not change!) and mark /workspace/hot stale.
  fs.writeFileSync(path.join(root, "workspace/hot/data.bin"), "y".repeat(50_000));
  assert.equal(await store.markTrees(["/workspace/hot"]), true);

  // Update /workspace/readme.txt to 10 B and run applyBatch(["/workspace"]).
  fs.writeFileSync(path.join(root, "workspace/readme.txt"), "1234567890");
  const res = await store.applyBatch(["/workspace"], () => false);
  assert.equal(res.done.has("/workspace"), false, "refreshEntries must refuse to roll up stale-marked child");

  const summary = await store.liveSummary(["/workspace"]);
  const ws = summary?.folders.find((f) => f.path === "/workspace");
  assert.ok(ws, "/workspace must be present in liveSummary");
  assert.notEqual(
    ws.bytes === 110 && ws.pending === false,
    true,
    "liveSummary must not report stale 110 bytes with pending: false",
  );
  assert.equal(ws.pending, true, "/workspace must remain pending until /workspace/hot is re-walked");
});

test("applyBatch invalidates stored descendants when neither path nor its parent is in sizes", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-below-batch-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "a/b/c"), { recursive: true });
  fs.writeFileSync(path.join(root, "a/b/c/file.txt"), "hello");
  const store = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 1000 });
  store.covers = () => true;
  store.quiet = () => true;
  store.watchedSince = () => 1;
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();

  // Scan only /a/b/c so neither /a nor / is in sizes, but descendant /a/b/c is vouched.
  await store.scan("/a/b/c");
  assert.equal(await store.vouches("/a/b/c"), true);

  const res = await store.applyBatch(["/a"], () => false);
  assert.equal(res.done.has("/a"), true);
  assert.equal(await store.vouches("/a/b/c"), false, "descendant /a/b/c must no longer be vouched after applyBatch(['/a'])");
  const summary = await store.liveSummary(["/a/b/c"]);
  assert.equal(summary?.folders.find((f) => f.path === "/a/b/c")?.pending, true);
});

test("FanWatch keeps parked direct paths unsettled across concurrent flush and does not call noteRan on late direct completion during handover", async () => {
  let releaseLock!: () => void;
  const lockPromise = new Promise<void>((r) => { releaseLock = r; });
  let finishSlowBatch!: () => void;
  const slowBatch = new Promise<void>((r) => { finishSlowBatch = r; });
  const notedPending: string[] = [];
  const notedRan: string[] = [];
  let batchCalls = 0;

  const sink = {
    isWriter: true,
    markStale() {},
    async markTrees() { return true; },
    async markDirty() { return true; },
    async applyChanged() { return true; },
    watchBlocker(paths?: string[]) { return paths?.includes("/a") ? lockPromise : undefined; },
    async notePending(items: { path: string }[]) {
      for (const i of items) notedPending.push(i.path);
      return true;
    },
    async noteRan(runs: { path: string }[]) {
      for (const r of runs) notedRan.push(r.path);
    },
    async applyBatch(paths: string[]) {
      batchCalls++;
      if (batchCalls === 1) {
        // Simulate a concurrent flush arriving while attempt 1 is in flight and will park /a.
        return { done: new Set<string>(), busy: new Set(paths) };
      }
      await slowBatch;
      return { done: new Set(paths), busy: new Set<string>() };
    },
  };

  const w = new FanWatch(sink as never, { root: "/", helper: "/bin/false", procMounts: "/dev/null", commitMs: 30_000, dirtyMax: 100 });
  const fw = w as unknown as {
    mem: Map<string, number>;
    parked: Set<string>;
    direct: Set<string>;
    schedule(v: string, modify: boolean): boolean;
    flush(force?: boolean): Promise<void>;
    drain(): Promise<void>;
  };

  // Seed /a in mem, start drain -> attempt 1 parks /a on lockPromise.
  fw.mem.set("/a", 0);
  await fw.drain();
  assert.equal(fw.parked.has("/a"), true);
  assert.equal(w.settled("/a"), false, "parked path must remain unsettled");

  // Even if mem somehow had /a while parked, park() removed it and drain() skips parked paths.
  fw.mem.set("/a", 0);
  await fw.drain();
  assert.equal(batchCalls, 1, "drain must not re-run a parked path from mem");
  assert.equal(w.settled("/a"), false);

  // Release lock -> attempt 2 starts slowBatch on /a.
  releaseLock();
  for (let i = 0; i < 50 && batchCalls < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(batchCalls, 2);

  // Simulate handover flushing direct paths before slowBatch resolves.
  (w as unknown as { handingOver: boolean }).handingOver = true;
  await fw.flush(true);
  assert.equal(notedPending.includes("/a"), true, "handover flush must persist in-flight direct path");
  assert.equal(fw.direct.size, 0);
  assert.equal(fw.parked.size, 0);

  // Now let slowBatch finish: ran() must recognize /a as direct and NOT call noteRan.
  finishSlowBatch();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(notedRan, [], "late direct applyBatch completion must not call noteRan on handover-persisted rows");
  w.stop();
});

test("SizeStore clearPending resets adaptive collapsingPending so fresh rows are taken normally", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-clear-collapse-")));
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "sub/a.txt"), "hello");
  const store = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 1000 });
  t.after(async () => { await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();
  await store.scan("/");

  // Trigger paged adaptive collapse with stale pending rows (> dirtyMax * 2).
  const old = Date.now() - 120_000;
  const staleItems = Array.from({ length: 40 }, (_, i) => ({ path: `/sub/d${i}`, dueAt: old, modify: false }));
  assert.equal(await store.notePending(staleItems, 30_000), true);
  let wokeAt: number | undefined;
  const first = await store.takeDue(Date.now(), 64, {
    modifyMs: 30_000, settleMs: 150, adaptive: true, commitMs: 30_000, dirtyMax: 16,
    wakeAt: (at) => { wokeAt = at; },
  });
  assert.equal(first, null, "oversized stale pending queue should enter collapse mode");

  // Force collapsingPending = true (simulating multi-page backlog interrupted by overflow/clearPending).
  (store as unknown as { collapsingPending: boolean }).collapsingPending = true;
  await store.clearPending();

  // Add one fresh pending row and verify takeDue returns it instead of collapsing it.
  const now = Date.now();
  assert.equal(await store.notePending([{ path: "/sub", dueAt: now - 10, modify: false }], 30_000), true);
  const next = await store.takeDue(now, 64, {
    modifyMs: 30_000, settleMs: 150, adaptive: true, commitMs: 30_000, dirtyMax: 16,
    wakeAt: (at) => { wokeAt = at; },
  });
  assert.deepEqual(next, ["/sub"], "fresh pending row after clearPending must be returned, not collapsed");
  void wokeAt;
});

test("an automatic root scan allows paged recovery and parks fresh reads until release", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fill-backlog-"));
  fs.mkdirSync(root + "/known");
  const store = new SizeStore(":memory:", { root, ttlMs: 60_000, maxEntries: 10_000 });
  const watch = new FanWatch(store, { ...options, root });
  const db = (store as any).db;
  const count = () => db.prepare("SELECT count(*) AS n FROM pending").get().n;
  let reads = 0;
  store.applyBatch = async paths => {
    reads++;
    return { done: new Set(paths), busy: new Set() };
  };
  t.after(async () => { watch.stop(); await store.close(); fs.rmSync(root, { recursive: true }); });
  await store.scan("/");
  const release = await store.lock("/", undefined, false, { nest: true, automatic: true });
  const old = Array.from({ length: 2049 }, (_, i) => ({
    path: (i ? "/known/" : "/buffered/") + i, dueAt: 1, modify: false,
  }));
  assert.ok(await store.notePending(old, 30_000));
  watch.line("W f " + root + "/known/output");
  await flush(watch);
  assert.equal(count(), 1025);
  for (let i = 0; i < 100 && count(); i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(count(), 0);
  assert.equal(reads, 0);
  const dirty = new Set<string>(db.prepare("SELECT path FROM dirty").all().map((r: any) => r.path));
  assert.ok(dirty.has("/buffered") && dirty.has("/buffered/0"), "marks both buffered folder and its parent dirty during fill");
  assert.ok(dirty.has("/known") && dirty.has("/known/1") && dirty.has("/known/2048"), "marks both changed child and known parent dirty during fill");
  const now = Date.now();
  assert.ok(await store.notePending([{ path: "/fresh", dueAt: now, modify: false }], 30_000));
  let wake = 0;
  assert.deepEqual(await store.takeDue(now, 64, { adaptive: true, recoveryOnly: true, settleMs: 100, modifyMs: 30_000, wakeAt: at => wake = at }), []);
  assert.equal(count(), 1);
  assert.equal(wake, now + 300_001);
  // Without recoveryOnly, a watchBlocker race wakes immediately instead of parking for maxAge (~300s).
  let raceWake = 0;
  assert.deepEqual(await store.takeDue(now, 64, { adaptive: true, recoveryOnly: false, settleMs: 100, modifyMs: 30_000, wakeAt: at => raceWake = at }), []);
  assert.equal(raceWake, now);
  release();
  await new Promise(r => setImmediate(r));
  await flush(watch);
  assert.ok(reads > 0);
});

test("a cold deadline batches waiting siblings without advancing the busy deadline", () => {
  const q = new WatchChurn(30_000, 2000);
  q.observe("/first", 1000);
  for (let i = 0; i < 5; i++) q.observe("/busy", 1010 + i);
  q.observe("/second", 1149);
  assert.deepEqual(q.take(1149, false, true).paths, []);
  assert.deepEqual(q.take(1150, false, true).paths, ["/first", "/second"]);
  assert.deepEqual(q.take(2010, false, true).paths, ["/busy"]);
});

test("a wide parent stays dirty across restart until the next exact read", async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-wide-parent-")));
  const root = path.join(dir, "root");
  const open = () => {
    const s = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 10000 });
    s.covers = s.quiet = () => true;
    s.watchedSince = () => 1;
    return s;
  };
  fs.mkdirSync(root);
  for (let i = 0; i < 80; i++) fs.mkdirSync(path.join(root, String(i)));
  let store = open();
  const w = new FanWatch(store, { ...options, root });
  t.after(async () => { w.stop(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await store.whenWriter();
  await store.scan("/");
  assert.equal(await store.vouches("/"), true);
  fs.writeFileSync(path.join(root, "new"), "changed");
  w.line("C f " + root + "/new");
  await flush(w);
  assert.equal(await store.vouches("/"), false);
  w.stop();
  await store.close();
  store = open();
  await store.whenWriter();
  assert.equal(await store.vouches("/"), false);
  assert.equal((await store.scan("/")).bytes, 7);
  assert.equal(await store.vouches("/"), true);
});

test("WatchChurn reaches 60 s window with commitMs=60000 under sustained churn or pressure", () => {
  const q = new WatchChurn(60_000, 2000);
  // Single hot path exceeding HOT * 4 reaches level 5 -> 60_000 ms.
  for (let n = 1; n <= 205; n++) q.observe("/hot", n);
  assert.equal(q.interval, 60_000);
  for (let t = 300; t <= 60_000; t += 100) {
    q.observe("/hot", t);
    assert.deepEqual(q.take(t).paths, []);
  }
  assert.deepEqual(q.take(60_001).paths, ["/hot"]);

  // Level 4 under pressure also reaches 60_000 ms.
  const q2 = new WatchChurn(60_000, 64);
  q2.feedback(0, 500);
  for (let n = 1; n <= 105; n++) q2.observe("/busy", n);
  assert.equal(q2.interval, 60_000);
});

test("WatchChurn promotes repeated 1-3 ev/s trickle across consecutive seconds and decays when quiet", () => {
  const q = new WatchChurn(60_000, 2000);
  // One-off edit stays responsive at 150 ms.
  q.observe("/trickle", 0);
  assert.equal(q.interval, 150);
  assert.deepEqual(q.take(150).paths, ["/trickle"]);

  // Repeated 1 ev/s touches across consecutive seconds climb the backoff ladder.
  const seenWindows = new Set<number>();
  for (let sec = 1; sec <= 20; sec++) {
    const t = sec * 1000;
    q.observe("/trickle", t);
    seenWindows.add(q.interval);
    q.take(t);
  }
  assert.ok(seenWindows.has(1000), `expected promotion to 1000 ms, saw ${[...seenWindows]}`);
  assert.ok(seenWindows.has(5000), `expected promotion to 5000 ms, saw ${[...seenWindows]}`);
  assert.ok(seenWindows.has(15000), `expected promotion to 15000 ms, saw ${[...seenWindows]}`);
  assert.ok(q.interval >= 15000, `expected sustained trickle >= 15000 ms, got ${q.interval}`);

  // After a quiet gap (>= 10 s), the path decays cleanly back to 150 ms.
  q.take(60_000);
  q.observe("/trickle", 75_000);
  assert.equal(q.interval, 150);
  assert.deepEqual(q.take(75_150).paths, ["/trickle"]);
});

test("WatchChurn compact() applies 85% hysteresis without collapsing quiet paths into /", () => {
  const q = new WatchChurn(60_000, 100);
  // Seed 20 subtrees of 5 dirs each = 100 entries.
  for (let g = 0; g < 20; g++) {
    for (let i = 0; i < 5; i++) q.observe(`/grp-${g}/d${i}`, 1000);
  }
  assert.equal(q.queue.size, 100);
  // One more dir crosses capacity -> compact() collapses down to <= 85 (15% headroom).
  q.observe("/home/user", 1000);
  assert.ok(q.queue.size <= 85, `expected queue.size <= 85 after compact hysteresis, got ${q.queue.size}`);
  assert.equal(q.queue.has("/"), false, "hysteresis must not collapse into / while non-root subtrees exist");
  assert.ok(q.take(1200).paths.includes("/home/user"), "quiet /home/user must stay live");
});

test("WatchChurn take() respects settleMs=15000 for cold batching without delaying first quiet edit", () => {
  const q = new WatchChurn(60_000, 2000, 15_000);
  q.observe("/first", 1000);
  assert.deepEqual(q.take(1150, false, true).paths, ["/first"]);
  // Subsequent cold edits wait for settleMs (15000 ms after 1150 -> 16150).
  q.observe("/second", 2000);
  q.observe("/third", 5000);
  assert.deepEqual(q.take(10_000, false, true).paths, []);
  assert.deepEqual(q.take(16_149, false, true).paths, []);
  assert.deepEqual(q.take(16_150, false, true).paths.sort(), ["/second", "/third"]);
});

test("WatchChurn trickle promotion does not heat ancestor folders for one-off edits", () => {
  const q = new WatchChurn(60_000, 2000);
  for (let sec = 0; sec < 30; sec++) {
    q.observe("/ws/proj/src/a", sec * 1000);
    q.take(sec * 1000);
  }
  // One-off edit in parent folder immediately after child trickle stays responsive at 150 ms.
  q.observe("/ws/proj", 30_000);
  assert.deepEqual(q.take(30_150).paths, ["/ws/proj"]);
});

test("WatchChurn compact() hysteresis stops before collapsing an ancestor of the quiet path", () => {
  const q = new WatchChurn(60_000, 100);
  for (let i = 0; i < 10; i++) q.observe(`/g/d${i}`, 1000);
  for (let i = 0; i < 90; i++) q.observe(`/w/d${i}`, i < 45 ? 1000 : 2000);
  assert.equal(q.queue.size, 100);
  q.observe("/w/quiet/home", 2000);
  assert.equal(q.queue.size, 92);
  assert.equal(q.queue.has("/w"), false, "compact hysteresis must not collapse ancestor /w once under capacity");
  assert.equal(q.queue.has("/g"), true);
  assert.ok(q.take(2200).paths.includes("/w/quiet/home"), "quiet /w/quiet/home must stay live");
});

test("WatchChurn wide cold take collapses busy subtrees (>= 16) to trees, preserves quiet siblings, never collapses /, and respects force=true", () => {
  // 1) Wide cold take (>= 64 paths) collapses busy non-root subtrees (>= 16) into trees while keeping quiet siblings in paths.
  const q = new WatchChurn(60_000, 2000);
  for (let i = 0; i < 40; i++) q.observe(`/srv/docker/overlay2/layer-${i}`, 1000);
  for (let i = 0; i < 30; i++) q.observe(`/var/log/pods/pod-${i}`, 1000);
  q.observe("/home/user/notes", 1000);
  q.observe("/etc/filedeck", 1000);
  const res = q.take(1200, false, true);
  assert.ok(res.trees.includes("/srv/docker/overlay2"), `expected busy docker subtree in trees, got ${JSON.stringify(res.trees)}`);
  assert.equal(res.trees.includes("/"), false, "wide cold take must never collapse /");
  assert.ok(res.paths.includes("/home/user/notes"), "quiet sibling /home/user/notes must stay in paths");
  assert.ok(res.paths.includes("/etc/filedeck"), "quiet sibling /etc/filedeck must stay in paths");
  assert.ok(!res.paths.some((p) => p.startsWith("/srv/docker/overlay2/")), "collapsed subtree paths must be removed from paths");

  // 2) >= 64 paths spread across top-level roots with no non-root ancestor >= 16 must NEVER collapse /.
  const q2 = new WatchChurn(60_000, 2000);
  for (let i = 0; i < 80; i++) q2.observe(`/top-${i}`, 1000);
  const res2 = q2.take(1200, false, true);
  assert.deepEqual(res2.trees, [], "must never collapse / when no non-root subtree has >= 16 entries");
  assert.equal(res2.paths.length, 80);

  // 3) force = true (handover / explicit sync) must NOT collapse cold paths into trees.
  const q3 = new WatchChurn(60_000, 2000);
  for (let i = 0; i < 40; i++) q3.observe(`/busy-a/sub-${i}`, 1000);
  for (let i = 0; i < 40; i++) q3.observe(`/busy-b/sub-${i}`, 1000);
  q3.observe("/home/user", 1000);
  const res3 = q3.take(1200, true, true);
  assert.deepEqual(res3.trees, [], "force=true must not collapse paths into trees");
  // 4) Nested busy subtrees under a shared top-level folder (/home/build/a and /home/build/b)
  //    must collapse the deepest qualifying subtree and NEVER collapse /home or swallow /home/user/notes.
  const q4 = new WatchChurn(60_000, 2000);
  for (let i = 0; i < 35; i++) q4.observe(`/home/build/a/d${i}`, 1000);
  for (let i = 0; i < 35; i++) q4.observe(`/home/build/b/d${i}`, 1000);
  q4.observe("/home/user/notes", 1000);
  const res4 = q4.take(1200, false, true);
  assert.equal(res4.trees.includes("/home"), false, "must never collapse top-level /home");
  assert.equal(res4.trees.includes("/"), false, "must never collapse /");
  assert.ok(
    res4.trees.includes("/home/build/a") || res4.trees.includes("/home/build/b"),
    `expected deepest busy subtree under /home/build/*, got ${JSON.stringify(res4.trees)}`,
  );
  assert.ok(res4.paths.includes("/home/user/notes"), "quiet sibling /home/user/notes under /home must stay in paths");
});
