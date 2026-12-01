import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cpuPacer, cpuLimitCores, cpuStat } from "../src/cpu-pace.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-pace-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const cgroup = (name: string, files: Record<string, string>) => {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(d, f), text);
  return d;
};
/** a clock and a CPU meter the test moves by hand */
const fake = () => {
  const s = { t: 1_000_000, cpuUs: 0 };
  return { s, now: () => s.t, cpu: () => s.cpuUs };
};

test("the CPU limit is read from cpu.max; no limit means 0", () => {
  assert.equal(cpuLimitCores(cgroup("one", { "cpu.max": "100000 100000\n" })), 1);
  assert.equal(cpuLimitCores(cgroup("half", { "cpu.max": "50000 100000\n" })), 0.5);
  assert.equal(cpuLimitCores(cgroup("two", { "cpu.max": "200000 100000\n" })), 2);
  assert.equal(cpuLimitCores(cgroup("none", { "cpu.max": "max 100000\n" })), 0);
  assert.equal(cpuLimitCores(path.join(root, "absent")), 0);
});

test("cpu.stat gives the throttled periods and time", () => {
  const d = cgroup("stat", { "cpu.stat": "usage_usec 5\nnr_periods 40\nnr_throttled 7\nthrottled_usec 123456\n" });
  assert.deepEqual(cpuStat(d), { periods: 40, throttled: 7, throttledUsec: 123456 });
  assert.deepEqual(cpuStat(path.join(root, "absent")), { periods: 0, throttled: 0, throttledUsec: 0 });
});

test("no CPU limit: a walk is never paced, whatever it uses", () => {
  const f = fake();
  const p = cpuPacer({ dir: cgroup("nolimit", { "cpu.max": "max 100000\n" }), now: f.now, cpu: f.cpu });
  for (let i = 0; i < 20; i++) {
    f.s.t += 100;
    f.s.cpuUs += 400_000; // four cores
    assert.equal(p(), 0);
  }
  assert.equal(p.pacedMs, 0);
  assert.equal(p.limitCores, 0);
});

test("a process that stays under its share waits for nothing", () => {
  const f = fake();
  const p = cpuPacer({ share: 0.6, dir: cgroup("under", { "cpu.max": "100000 100000\n" }), now: f.now, cpu: f.cpu });
  for (let i = 0; i < 20; i++) {
    f.s.t += 100;
    f.s.cpuUs += 50_000; // 0.5 core of 1, share 0.6
    assert.equal(p(), 0);
  }
});

test("a process at its whole limit waits so that it falls to its share", () => {
  const f = fake();
  const p = cpuPacer({ share: 0.6, maxWaitMs: 1000, dir: cgroup("over", { "cpu.max": "100000 100000\n" }), now: f.now, cpu: f.cpu });
  f.s.t += 100;
  f.s.cpuUs += 100_000; // 100 ms of CPU in 100 ms: one whole core
  const wait = p();
  // used / (dt + wait) = 0.6  ->  wait = 100 / 0.6 - 100 = 66.7 ms
  assert.ok(wait >= 66 && wait <= 68, `wait ${wait}`);
  assert.equal(p.pacedMs, wait);
  // another walk of the same process waits for the same moment, and the wait is not counted twice
  f.s.t += 10;
  assert.ok(Math.abs(p() - (wait - 10)) <= 1);
  assert.equal(p.pacedMs, wait);
});

test("a wait is never longer than the cap, and four cores on a two core limit are paced", () => {
  const f = fake();
  const p = cpuPacer({ share: 0.5, maxWaitMs: 200, dir: cgroup("cap", { "cpu.max": "200000 100000\n" }), now: f.now, cpu: f.cpu });
  f.s.t += 100;
  f.s.cpuUs += 400_000; // 4 cores in 100 ms; the budget is 1 core
  assert.equal(p(), 200);
});

test("a window in which the kernel stopped the container waits at least one check", () => {
  const f = fake();
  const dir = cgroup("throttled", { "cpu.max": "100000 100000\n", "cpu.stat": "nr_periods 10\nnr_throttled 0\nthrottled_usec 0\n" });
  const p = cpuPacer({ share: 0.6, everyMs: 50, dir, now: f.now, cpu: f.cpu });
  f.s.t += 100;
  f.s.cpuUs += 10_000; // far under the share
  assert.equal(p(), 0);
  fs.writeFileSync(path.join(dir, "cpu.stat"), "nr_periods 12\nnr_throttled 2\nthrottled_usec 150000\n");
  f.s.t += 100;
  f.s.cpuUs += 10_000;
  assert.equal(p(), 50, "stopped by the kernel: wait, although this process used little");
});

test("a check runs at most once per interval (the walk calls it for every folder)", () => {
  const f = fake();
  let reads = 0;
  const cpu = () => (reads++, f.s.cpuUs);
  const p = cpuPacer({ share: 0.6, everyMs: 50, dir: cgroup("often", { "cpu.max": "100000 100000\n" }), now: f.now, cpu });
  const before = reads;
  for (let i = 0; i < 1000; i++) p();
  assert.equal(reads - before, 0, "no time passed: no read");
  f.s.t += 60;
  p();
  assert.equal(reads - before, 1, "one read after the interval");
});

test("share 0 turns pacing off", () => {
  const f = fake();
  const p = cpuPacer({ share: 0, dir: cgroup("off", { "cpu.max": "100000 100000\n" }), now: f.now, cpu: f.cpu });
  f.s.t += 100;
  f.s.cpuUs += 100_000;
  assert.equal(p(), 0);
  assert.equal(p.limitCores, 0);
});
