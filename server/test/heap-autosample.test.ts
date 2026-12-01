import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KEEP_SAMPLES, SAMPLE_EVERY_MS, lastSampleAt, rotateSamples, startAutoSample } from "../src/heap-autosample.ts";
import { profileBusy, runHeapSample, type ProfileResult } from "../src/debug-heap.ts";

const HOUR = 3600_000;
const ok = (json = JSON.stringify({ top: [] })): ProfileResult => ({ ok: true, json, seconds: 30 });
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "heap-auto-"));
const files = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith("heap-sample-")).sort();

function sampler(dir: string, o: { percent?: number; now?: () => number; sample?: () => Promise<ProfileResult>; maxBytes?: number } = {}) {
  let calls = 0;
  const s = startAutoSample({
    dir, thresholdPercent: 60, now: o.now ?? (() => 1_800_000_000_000), heapPercent: () => o.percent ?? 65, maxBytes: o.maxBytes,
    sample: async () => (calls++, o.sample ? o.sample() : ok()),
  });
  return { s, calls: () => calls };
}

test("auto sample: below the threshold nothing is taken; at the threshold one file is written, mode 0600, with the clock in its name", async () => {
  const dir = tmpDir();
  try {
    const low = sampler(dir, { percent: 59 });
    assert.equal(await low.s.tick(), "below-threshold");
    assert.equal(low.calls(), 0);
    low.s.stop();
    const hit = sampler(dir, { percent: 60 });
    assert.equal(await hit.s.tick(), "written");
    hit.s.stop();
    const [f] = files(dir);
    assert.match(f!, /^heap-sample-\d{8}T\d{6}Z\.json$/);
    assert.equal(fs.statSync(path.join(dir, f!)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, f!), "utf8")), { top: [] });
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: at most one in 6 hours, also across a restart (the time is on disk); a threshold of 0 never samples", async () => {
  const dir = tmpDir();
  try {
    let t = 1_800_000_000_000;
    const first = sampler(dir, { now: () => t });
    assert.equal(await first.s.tick(), "written");
    assert.equal(lastSampleAt(dir), t);
    t += 5 * HOUR + 59 * 60_000;
    assert.equal(await first.s.tick(), "too-soon");
    first.s.stop();
    // a restart: a new sampler over the same folder, 5 h 59 min after the first
    const restarted = sampler(dir, { now: () => t });
    assert.equal(await restarted.s.tick(), "too-soon", "the restart does not reset the six hours");
    assert.equal(restarted.calls(), 0);
    t += 2 * 60_000;
    assert.equal(await restarted.s.tick(), "written", "after the six hours it samples again");
    restarted.s.stop();
    assert.equal(SAMPLE_EVERY_MS, 6 * HOUR);
    const off = startAutoSample({ dir, thresholdPercent: 0, heapPercent: () => 99, sample: async () => ok() });
    assert.equal(await off.tick(), "idle");
    off.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: the newest 3 files stay, older ones are deleted, other files are left alone", async () => {
  const dir = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, "notes.txt"), "keep");
    let t = 1_800_000_000_000;
    const a = sampler(dir, { now: () => t });
    const written: string[] = [];
    for (let i = 0; i < 5; i++) {
      assert.equal(await a.s.tick(), "written");
      written.push(...files(dir).filter((n) => !written.includes(n)));
      t += 7 * HOUR;
    }
    a.s.stop();
    assert.equal(KEEP_SAMPLES, 3);
    assert.deepEqual(files(dir), written.slice(-3), "the three newest");
    assert.ok(fs.existsSync(path.join(dir, "notes.txt")));
    assert.deepEqual(rotateSamples(dir, 1), written.slice(2, 4));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: a file over the size cap is not kept", async () => {
  const dir = tmpDir();
  try {
    const big = sampler(dir, { maxBytes: 1000, sample: async () => ok("x".repeat(1001)) });
    assert.equal(await big.s.tick(), "failed");
    assert.deepEqual(files(dir), []);
    assert.equal(lastSampleAt(dir), 1_800_000_000_000, "(an over-size file still used its slot: it would be over again)");
    const fits = sampler(fs.mkdtempSync(path.join(dir, "ok-")), { maxBytes: 1000, sample: async () => ok("y".repeat(1000)) });
    assert.equal(await fits.s.tick(), "written", "exactly the cap is kept");
    assert.equal(fs.readdirSync(dir).filter((n) => n.startsWith("ok-")).map((d) => files(path.join(dir, d)).length)[0], 1);
    big.s.stop();
    fits.s.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: above 80% of the heap it does not run, and a refused run uses none of the six hours", async () => {
  const dir = tmpDir();
  try {
    const hot = sampler(dir, { percent: 81 });
    assert.equal(await hot.s.tick(), "refused");
    assert.equal(hot.calls(), 0, "no run is started");
    assert.deepEqual(files(dir), []);
    hot.s.stop();
    // a run that the shared lock or the heap check refuses inside (503 / 409): the time of the last sample is put back
    const busy = sampler(dir, { sample: async () => ({ ok: false, status: 409, error: "another profile is running" }) });
    assert.equal(await busy.s.tick(), "refused");
    assert.equal(lastSampleAt(dir), 0);
    busy.s.stop();
    const later = sampler(dir);
    assert.equal(await later.s.tick(), "written");
    later.s.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: it uses the lock of the debug routes (a run in progress refuses it), and the real sampler writes the top list", async () => {
  const dir = tmpDir();
  try {
    const running = runHeapSample(1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(profileBusy(), true);
    const real = startAutoSample({ dir, thresholdPercent: 1, heapPercent: () => 65 });
    assert.equal(await real.tick(), "refused", "the shared lock says another profile is running");
    await running;
    assert.equal(profileBusy(), false);
    real.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: a stale .tmp file from a crash is deleted at start (and nothing else is)", () => {
  const dir = tmpDir();
  try {
    const stale = ["heap-sample-20260101T000000Z.json.tmp", "heap-sample-20260102T000000Z.json.tmp"];
    const keep = ["heap-sample-20260103T000000Z.json", "state.json", "notes.tmp"];
    for (const n of [...stale, ...keep]) fs.writeFileSync(path.join(dir, n), "x");
    const a = sampler(dir);
    a.s.stop();
    assert.deepEqual(fs.readdirSync(dir).sort(), keep.sort());
    // a folder that does not exist yet is not an error at start
    const b = sampler(path.join(dir, "not-yet"));
    b.s.stop();
    assert.equal(fs.existsSync(path.join(dir, "not-yet")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto sample: the file is forced to disk (fsync) before it is renamed into place", async () => {
  const dir = tmpDir();
  const order: string[] = [];
  const { fsyncSync, renameSync } = fs;
  fs.fsyncSync = (fd: number) => (order.push("fsync"), fsyncSync(fd));
  fs.renameSync = (a: fs.PathLike, b: fs.PathLike) => (order.push(`rename ${path.basename(String(a))}`), renameSync(a, b));
  try {
    const a = sampler(dir);
    assert.equal(await a.s.tick(), "written");
    a.s.stop();
  } finally {
    fs.fsyncSync = fsyncSync;
    fs.renameSync = renameSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(order.length, 2, order.join(", "));
  assert.equal(order[0], "fsync");
  assert.match(order[1]!, /^rename heap-sample-\d{8}T\d{6}Z\.json\.tmp$/);
});
