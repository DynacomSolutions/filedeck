import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { FanWatch } from "../src/fanwatch.ts";
import { SizeStore } from "../src/size-store.ts";
import { EventBus } from "../src/events/bus.ts";
import { Filter } from "../src/events/filter.ts";
import { LabelRules } from "../src/events/labels.ts";
import { DirWatchers } from "../src/events/dirwatch.ts";

/**
 * Row 253: the heap of the eu2 agent grew 3.3 MiB per minute at 4 to 7 thousand change events per second, and no owner was found by reading. This drives such a rate (in
 * bursts, much faster than real time) through the whole change path (watcher, commit rounds, size store marks, event bus, journal, a live subscriber, folder watches)
 * and measures the heap after a full garbage collection: it must stay flat, and every structure must stay inside its bound.
 */
class Fake extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill() {
    return true;
  }
}
v8.setFlagsFromString("--expose-gc");
const gc = vm.runInNewContext("gc") as () => void;
const heapMiB = () => {
  gc();
  gc();
  return process.memoryUsage().heapUsed / 1048576;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The heap after a full garbage collection, the lowest of three readings 150 ms apart: work that is in flight (a flush that waits for the disk on a busy machine, queued timers) swings one reading by 10 MiB or more, a leak raises every reading. */
const settledMiB = async () => {
  // first let the work in flight end (watcher commit rounds, the journal's pending lines, the bus stage): on a busy machine they are still queued, and the heap then holds them
  const inflight = () => Object.entries({ ...watch.structureEntries(), ...bus.structureEntries() }).filter(([k]) => ["fanwatch.buf", "fanwatch.flushing", "journal.pending", "bus.stage"].includes(k)).reduce((n, [, v]) => n + v, 0);
  for (let i = 0; i < 100 && inflight() > 0; i++) await sleep(100);
  // work that is still in flight after 10 s is a failure, not a reading: a heap read now would hold it, and the test could not tell that from a leak (or hide one)
  assert.equal(inflight(), 0, `the work in flight did not end within 10 s: ${JSON.stringify({ ...watch.structureEntries(), ...bus.structureEntries() })}`);
  let low = Infinity;
  for (let i = 0; i < 3; i++) {
    await sleep(150);
    low = Math.min(low, heapMiB());
  }
  return low;
};
let watch: FanWatch;
let bus: EventBus;
const cleanups: (() => Promise<void> | void)[] = [];
after(async () => {
  for (const c of cleanups.reverse()) await c();
});

test("a high event rate through the change path leaves the heap flat and every structure bounded", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "heap-events-"));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, "root-")));
  const pth = (d: number) => `a${d % 10}/b${((d / 10) | 0) % 50}/c${((d / 500) | 0) % 20}`;
  for (let d = 0; d < 3000; d++) {
    fs.mkdirSync(`${root}/${pth(d)}`, { recursive: true });
    if (d % 7 === 0) fs.writeFileSync(`${root}/${pth(d)}/f`, "x");
  }
  const mounts = path.join(base, "mounts");
  fs.writeFileSync(mounts, "/dev/a / ext4 rw 0 0\n");
  const store = new SizeStore(path.join(base, "sizes.db"), { root, ttlMs: 3600_000, maxEntries: 100_000, readDelayMs: 1 });
  bus = new EventBus({ node: "n", labels: new LabelRules(["/{a}/{b}"]), journal: { dir: path.join(base, "journal"), maxBytes: 8 << 20 }, writer: () => store.mayWrite, disk: () => store.isWriter });
  watch = new FanWatch(store, { helper: "fake", root, procMounts: mounts, commitMs: 200, dirtyMax: 500, settleMs: 40, modifyMs: 100, bus, spawn: () => new Fake() as never });
  const folders = new DirWatchers(bus, () => true);
  cleanups.push(async () => {
    watch.stop();
    folders.close();
    await bus.close().catch(() => undefined);
    await store.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (let i = 0; i < 50; i++) folders.watch(`/a${i % 10}/b${i % 50}`, () => undefined);
  const sub = await bus.subscribe(new Filter({}), undefined, "http");
  let got = 0;
  void (async () => {
    for (let b = await sub.next(); b; b = await sub.next()) got += b.length;
  })();
  await watch.start();
  watch.line("#ready 1");
  await sleep(100);
  // a walk of the whole tree runs beside the burst, as the fill's walk does, slowly (every read waits)
  let walking = true;
  void (async () => {
    while (walking) await store.scan("/").catch(() => undefined);
  })();

  const kinds = ["C", "D", "M", "W", "A"];
  let n = 0;
  const burst = async (events: number) => {
    for (let sent = 0; sent < events; sent += 2000) {
      for (let i = 0; i < 2000; i++, n++) watch.line(`${kinds[n % 5]} f ${root}/${pth(Math.floor(Math.random() * 3000))}/file-${n}`);
      await sleep(5);
    }
  };
  // warm up: the first rounds fill the caches that are meant to stay (the heap steps up once here, then stays)
  await burst(60_000);
  await sleep(300);
  heapMiB();
  await burst(60_000);
  await sleep(300);
  const first = await settledMiB();
  const maxEntries: Record<string, number> = {};
  const watchEntries = () => {
    for (const [k, v] of Object.entries({ ...watch.structureEntries(), ...store.structureEntries(), ...bus.structureEntries() })) maxEntries[k] = Math.max(maxEntries[k] ?? 0, v);
  };
  const samples = [first];
  for (let r = 0; r < 7; r++) {
    for (let i = 0; i < 5; i++) {
      await burst(30_000);
      watchEntries();
    }
    await sleep(300);
    samples.push(await settledMiB());
  }
  walking = false;
  // (counted from the first round's reading, not from `first`: the caches that are meant to stay can still be filling at `first`: 14.7 then 28 to 34 MiB flat in the image build)
  // (7 rounds, 6 of them counted: 900 thousand events)
  const growth = samples.at(-1)! - samples[1]!;
  assert.ok(got > 100_000, `the live subscriber read the events (${got})`);
  // 900 thousand events after the first round: a leak of the eu2 size (about 10 bytes per event) would add 8.6 MiB, over the 6 MiB limit (the 3 counted rounds before were 4.3 MiB: under it)
  assert.ok(growth < 6, `heap after GC: ${samples.map((s) => s.toFixed(1)).join(", ")} MiB (grew ${growth.toFixed(1)})`);
  assert.ok((maxEntries["fanwatch.buf"] ?? 0) <= 600, `buf ${maxEntries["fanwatch.buf"]}`);
  assert.ok((maxEntries["journal.ring"] ?? 0) <= 8192, `ring ${maxEntries["journal.ring"]}`);
  assert.ok((maxEntries["fanwatch.lastRun"] ?? 0) < 50_000, `lastRun ${maxEntries["fanwatch.lastRun"]}`);
  assert.ok((maxEntries["fanwatch.mem"] ?? 0) < 50_000, `mem ${maxEntries["fanwatch.mem"]}`);
  assert.ok((maxEntries["sizes.marks"] ?? 0) < 10_000, `marks ${maxEntries["sizes.marks"]}`);
});
