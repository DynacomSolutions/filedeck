import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Journal, journalLimit } from "../src/events/journal.ts";
import { cgroupMemoryMax } from "../src/memcg.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

test("journal limit: a request above a quarter of the memory limit is cut; no limit or a small request is kept", () => {
  assert.deepEqual(journalLimit(2 * GIB, 2 * GIB), { bytes: 512 * MIB, clamped: true });
  assert.deepEqual(journalLimit(256 * MIB, 2 * GIB), { bytes: 256 * MIB, clamped: false });
  assert.deepEqual(journalLimit(512 * MIB, 2 * GIB), { bytes: 512 * MIB, clamped: false });
  assert.deepEqual(journalLimit(2 * GIB, 0), { bytes: 2 * GIB, clamped: false }, "no memory limit: nothing to cut");
  assert.deepEqual(journalLimit(0, 2 * GIB), { bytes: 0, clamped: false }, "0 = memory only stays 0");
});

test("journal limit: the cgroup memory limit reads max, a number, and a missing file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jl-"));
  try {
    assert.equal(cgroupMemoryMax(path.join(dir, "missing")), 0);
    assert.equal(cgroupMemoryMax(""), 0);
    fs.writeFileSync(path.join(dir, "memory.max"), "max\n");
    assert.equal(cgroupMemoryMax(dir), 0);
    fs.writeFileSync(path.join(dir, "memory.max"), String(2 * GIB) + "\n");
    assert.equal(cgroupMemoryMax(dir), 2 * GIB);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("journal limit: the default is 256 MiB, and a journal found bigger on disk shrinks to the limit at the next flush", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jl-"));
  try {
    assert.equal(new Journal({ dir: null, node: "n" }).limitBytes, 256 * MIB);
    // a journal of 8 segments of ~4 KiB, written under a big limit, then opened under a small one (the node's old 2 GiB journal after the roll)
    const big = new Journal({ dir, node: "n", maxBytes: 10 * MIB, segmentBytes: 4096 });
    await big.open();
    for (let i = 1; i <= 40; i++) {
      const { seq, cursor } = big.next();
      big.write(seq, Date.now(), Buffer.from(`{"cursor":"${cursor}","time":${Date.now()},"pad":"${"x".repeat(900)}"}\n`));
      await big.flush();
    }
    const before = big.bytes;
    await big.close();
    assert.ok(before > 30_000);
    const small = new Journal({ dir, node: "n", maxBytes: 12_000, segmentBytes: 4096 });
    await small.open();
    const { seq, cursor } = small.next();
    small.write(seq, Date.now(), Buffer.from(`{"cursor":"${cursor}","time":${Date.now()},"pad":"y"}\n`));
    await small.flush();
    assert.ok(small.bytes <= 12_000, `journal holds ${small.bytes} bytes`);
    await small.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("journal limit: a journal over a smaller limit shrinks at open, before any append, and an old cursor gets a reset gap", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jl-"));
  try {
    const big = new Journal({ dir, node: "n", maxBytes: 10 * MIB, segmentBytes: 4096 });
    await big.open();
    const epoch = big.epoch;
    for (let i = 1; i <= 40; i++) {
      const { seq, cursor } = big.next();
      big.write(seq, Date.now(), Buffer.from(`{"cursor":"${cursor}","time":${Date.now()},"pad":"${"x".repeat(900)}"}\n`));
      await big.flush();
    }
    assert.ok(big.bytes > 30_000);
    await big.close();
    const small = new Journal({ dir, node: "n", maxBytes: 12_000, segmentBytes: 4096 });
    await small.open();
    assert.ok(small.bytes <= 12_000, `journal holds ${small.bytes} bytes right after open`);
    assert.ok(small.oldest > 2, `the oldest kept sequence moved up (${small.oldest})`);
    assert.equal(small.epoch, epoch, "a clean journal keeps its epoch");
    const gap = small.check(epoch, 1);
    assert.ok(gap, "an old cursor cannot be continued");
    assert.equal(gap!.why, "old");
    await small.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("journal: calls to flush while a flush waits join it, so a slow disk does not queue one link per event", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jl-"));
  try {
    const j = new Journal({ dir, node: "n" });
    await j.open();
    const { seq, cursor } = j.next();
    j.write(seq, Date.now(), Buffer.from(`{"cursor":"${cursor}","time":1,"pad":"${"x".repeat(300_000)}"}\n`)); // above the size that flushes at once
    const a = j.flush();
    const b = j.flush();
    assert.equal(a, b, "one waiting flush");
    await a;
    const c = j.flush();
    assert.notEqual(c, a, "a flush after the first ran is a new one");
    await c;
    await j.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
