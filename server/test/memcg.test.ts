import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { memcgRelief } from "../src/memcg.ts";

const MIB = 1 << 20;

function cgroup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memcg-"));
  return {
    dir,
    set(max: string, cur: number) {
      fs.writeFileSync(path.join(dir, "memory.max"), max + "\n");
      fs.writeFileSync(path.join(dir, "memory.current"), cur + "\n");
    },
    stat(o: { anon?: number; slab?: number; active?: number; inactive?: number }) {
      fs.writeFileSync(path.join(dir, "memory.stat"), `anon ${o.anon ?? 0}\nslab_reclaimable ${o.slab ?? 0}\nactive_file ${o.active ?? 0}\ninactive_file ${o.inactive ?? 0}\n`);
    },
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("memcg relief: nothing without a limit or far from it; close to the limit it asks the walk to wait", () => {
  const c = cgroup();
  try {
    c.set("max", 1 << 30);
    assert.equal(memcgRelief({ dir: c.dir, everyMs: 0 })(), false);
    c.set(String(256 * MIB), 100 * MIB);
    assert.equal(memcgRelief({ dir: c.dir, everyMs: 0 })(), false);
    c.set(String(256 * MIB), 250 * MIB);
    // close to the limit, but nothing the kernel could free: no charge (it would be the out-of-memory kill), no pause
    c.stat({ anon: 230_000_000, slab: 1_000_000, inactive: 2_000_000 });
    const none = memcgRelief({ dir: c.dir, everyMs: 0 });
    assert.equal(none(), false);
    assert.equal(none.charges, 0);
    // with enough reclaimable slab it charges and asks the walk to wait (the file does not change when the buffer is written: still tight)
    c.stat({ anon: 90_000_000, slab: 150_000_000 });
    const some = memcgRelief({ dir: c.dir, everyMs: 0 });
    assert.equal(some(), true);
    assert.equal(some.charges, 1);
    assert.equal(memcgRelief({ dir: path.join(c.dir, "missing"), everyMs: 0 })(), false);
  } finally {
    c.done();
  }
});

test("memcg relief: a tight cgroup costs at most maxTries small charges per back-off, shared by every caller", () => {
  const c = cgroup();
  try {
    c.set(String(2048 * MIB), 2000 * MIB);
    c.stat({ anon: 300 * MIB, slab: 400 * MIB, inactive: 100 * MIB });
    let t = 1_000_000;
    const relief = memcgRelief({ dir: c.dir, everyMs: 0, now: () => t, backoffMs: 1000, maxBackoffMs: 4000, maxTries: 3 });
    // 100 "walk steps" in the same second, each asking up to 3 times (as the walk does): 3 charges, then silence
    let pauses = 0;
    for (let step = 0; step < 100; step++) for (let n = 0; n < 3 && relief(); n++) pauses++;
    assert.equal(relief.charges, 3);
    assert.equal(pauses, 3);
    assert.equal(relief.backoffs, 1);
    // still held 999 ms later, free after 1 s: three more charges, and the back-off doubles
    t += 999;
    assert.equal(relief(), false);
    assert.equal(relief.charges, 3);
    t += 2;
    for (let n = 0; n < 10; n++) relief();
    assert.equal(relief.charges, 6);
    assert.equal(relief.backoffs, 2);
    t += 1500;
    assert.equal(relief(), false, "the second back-off lasts 2 s");
    t += 600;
    for (let n = 0; n < 10; n++) relief();
    assert.equal(relief.charges, 9);
    // the charge is small: no more than 8 MiB at a time, so a step never costs 64 MiB
    assert.ok(relief.charges * 8 * MIB <= 9 * 8 * MIB);
  } finally {
    c.done();
  }
});

test("memcg relief: the back-off ends and resets when the cgroup is no longer tight", () => {
  const c = cgroup();
  try {
    c.set(String(2048 * MIB), 2000 * MIB);
    c.stat({ anon: 300 * MIB, slab: 400 * MIB });
    let t = 5_000_000;
    const relief = memcgRelief({ dir: c.dir, everyMs: 0, now: () => t, backoffMs: 1000, maxTries: 1 });
    assert.equal(relief(), true);
    assert.equal(relief.backoffs, 1);
    c.set(String(2048 * MIB), 600 * MIB); // memory fell
    t += 1001;
    assert.equal(relief(), false);
    c.set(String(2048 * MIB), 2000 * MIB);
    assert.equal(relief(), true); // a new streak starts with the first back-off again
    t += 1001;
    assert.equal(relief(), true, "back-off was 1 s again, not 2 s");
  } finally {
    c.done();
  }
});

test("memcg relief: a cgroup full of file pages (the event journal) makes no charge and no pause; the same fill with the slab near the limit does", () => {
  const c = cgroup();
  try {
    c.set(String(2048 * MIB), 2010 * MIB);
    c.stat({ anon: 250 * MIB, slab: 100 * MIB, active: 300 * MIB, inactive: 1300 * MIB });
    const relief = memcgRelief({ dir: c.dir, everyMs: 0 });
    for (let i = 0; i < 100; i++) assert.equal(relief(), false);
    assert.equal(relief.charges, 0);
    assert.equal(relief.skippedFileCache, 100);
    // memory.current minus file cache is what counts: 1.9 GiB of anon and slab with a little cache is real pressure
    c.set(String(2048 * MIB), 2040 * MIB);
    c.stat({ anon: 300 * MIB, slab: 1500 * MIB, active: 20 * MIB, inactive: 40 * MIB });
    const real = memcgRelief({ dir: c.dir, everyMs: 0 });
    assert.equal(real(), true);
    assert.equal(real.charges, 1);
  } finally {
    c.done();
  }
});

test("memcg relief: an unlimited cgroup, a missing cgroup and unreadable files do nothing", () => {
  const c = cgroup();
  try {
    c.set("max", 4000 * MIB);
    const unlimited = memcgRelief({ dir: c.dir, everyMs: 0 });
    for (let i = 0; i < 10; i++) assert.equal(unlimited(), false);
    assert.equal(unlimited.charges, 0);
    const missing = memcgRelief({ dir: path.join(c.dir, "missing"), everyMs: 0 });
    assert.equal(missing(), false);
    // memory.stat missing while the group is near its limit: no throw, no pause
    c.set(String(256 * MIB), 250 * MIB);
    assert.equal(memcgRelief({ dir: c.dir, everyMs: 0 })(), false);
    assert.equal(memcgRelief({ dir: "", everyMs: 0 })(), false);
  } finally {
    c.done();
  }
});

test("memcg relief: the still-tight check after a charge uses the file pages of that moment, not those read before it", () => {
  const c = cgroup();
  try {
    c.set(String(2048 * MIB), 2000 * MIB);
    c.stat({ anon: 800 * MIB, slab: 800 * MIB, active: 100 * MIB, inactive: 100 * MIB }); // 200 MiB of file pages: used = 1800 MiB, above the room (1638 MiB)
    // the charge made the kernel free the file pages (and nothing else): memory.current stays, the file value falls to 0, so the use is 2000 MiB, above 90%
    const relief = memcgRelief({ dir: c.dir, everyMs: 0, afterCharge: () => c.stat({ anon: 800 * MIB, slab: 800 * MIB }) });
    assert.equal(relief(), true, "still tight: the pause is asked for");
    assert.equal(relief.charges, 1);
  } finally {
    c.done();
  }
});
