import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Jobs, type Rebuild } from "../src/jobs.ts";
import { DatabaseSync } from "node:sqlite";
import { JobStore } from "../src/job-store.ts";

let tmp: string;
let n = 0;
before(() => void (tmp = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-jobstore-"))));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const file = () => path.join(tmp, `jobs-${n++}.db`);
const mk = (f: string, leaseMs = 50, keep = 100, rebuild?: Record<string, Rebuild>) =>
  new Jobs(2, keep, undefined, undefined, { store: new JobStore(f), scope: "n", leaseMs, tickMs: 3_600_000, rebuild });
const hang = (ctl: { signal: AbortSignal }) => new Promise<void>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))));

test("another instance reads, lists and cancels a job it does not own", async () => {
  const f = file();
  const a = mk(f, 10_000);
  const b = mk(f, 10_000);
  const v = a.create("x", "slow", hang);
  assert.equal(b.get(v.id)?.title, "slow");
  assert.deepEqual(b.list().map((j) => j.id), [v.id]);
  assert.equal(b.dismiss(v.id), false);
  b.cancel(v.id);
  a.tick();
  await sleep(20);
  assert.equal(a.get(v.id)?.state, "canceled");
  assert.equal(b.get(v.id)?.state, "canceled");
  assert.equal(b.dismiss(v.id), true);
  assert.equal(a.get(v.id)?.state, "canceled"); // a still remembers it, the row is gone
  assert.equal(new Jobs(1, 100, undefined, undefined, { store: new JobStore(f), scope: "n" }).get(v.id), undefined);
});

test("a silent owner's job is failed by an adopter, same id; a beating owner keeps it", async () => {
  const f = file();
  const lease = 2000; // (a stall of the loaded host's event loop has to be longer than this to pass for a silent owner)
  const a = mk(f, lease);
  const b = mk(f, lease);
  const v = a.create("x", "slow", hang);
  await sleep(10);
  b.tick();
  assert.equal(b.get(v.id)?.state, "running"); // lease not over
  a.tick(); // beat
  await sleep(lease / 5);
  b.tick();
  assert.equal(b.get(v.id)?.state, "running");
  await sleep(lease + 100);
  b.tick();
  const got = b.get(v.id)!;
  assert.equal(got.state, "failed");
  assert.match(got.error!, /Start it again/);
  assert.ok(got.finishedAt);
  a.tick(); // the old owner learns it lost the job and stops it, persisting nothing
  await sleep(10);
  assert.equal(a.get(v.id)?.state, "failed");
});

test("claim is a compare and swap: one winner", () => {
  const f = file();
  const a = mk(f);
  const s = new JobStore(f);
  const v = a.create("x", "slow", hang);
  const row = s.get(v.id, "n")!;
  assert.equal(s.claim(v.id, row.owner, row.beat, "p1", 1), true);
  assert.equal(s.claim(v.id, row.owner, row.beat, "p2", 2), false);
});

test("an adopted job with params and a rebuilder runs again under the same id", async () => {
  const f = file();
  const a = mk(f);
  const v = a.create("x", "again", hang, undefined, undefined, { params: { p: 1 } });
  const seen: unknown[] = [];
  const b = mk(f, 50, 100, { x: async (p) => (seen.push(p), { run: async () => "ok" }) });
  await sleep(70);
  b.tick();
  await sleep(30);
  assert.deepEqual(seen, [{ p: 1 }]);
  assert.equal(b.get(v.id)?.state, "done");
  assert.equal(b.get(v.id)?.createdAt, v.createdAt);
});

test("prune keeps the newest N finished rows", async () => {
  const f = file();
  const a = mk(f, 10_000, 2);
  for (let i = 0; i < 4; i++) {
    a.create("x", `j${i}`, async () => i);
    await sleep(5);
  }
  await sleep(20);
  assert.equal(new JobStore(f).list("n").length, 2);
});

test("no jobsFile: in memory, nothing persisted", async () => {
  const a = new Jobs(1);
  const v = a.create("x", "t", async () => 1);
  await sleep(10);
  a.tick();
  assert.equal(a.get(v.id)?.state, "done");
  assert.equal(a.dismiss(v.id), true);
  assert.equal(a.get(v.id), undefined);
});

test("interrupt hands live jobs over: beat 0, not canceled, adopted at once", async () => {
  const f = file();
  const a = mk(f, 10_000);
  const b = mk(f, 10_000);
  const v = a.create("x", "slow", hang);
  await a.interrupt(500);
  const row = new JobStore(f).get(v.id, "n")!;
  assert.equal(row.beat, 0);
  assert.equal(row.state, "running");
  b.tick();
  assert.equal(b.get(v.id)?.state, "failed"); // no rebuilder: failed, by the adopter and not as canceled
  assert.equal(new JobStore(f).get(v.id, "n")!.owner === row.owner, false);
});

// a second connection holding the write lock makes every write of the store busy
const lock = (f: string) => {
  const db = new DatabaseSync(f);
  db.exec("BEGIN IMMEDIATE");
  return () => (db.exec("COMMIT"), db.close());
};

test("a finish written while the database is busy is retried by the next tick", async () => {
  const f = file();
  const a = mk(f, 10_000);
  let done!: () => void;
  const v = a.create("x", "t", () => new Promise<void>((r) => (done = r)));
  const unlock = lock(f);
  done();
  await sleep(250);
  unlock();
  assert.equal(new JobStore(f).get(v.id, "n")!.state, "running");
  a.tick();
  assert.equal(new JobStore(f).get(v.id, "n")!.state, "done");
});

test("a claim never leaves a running row nobody runs", async () => {
  const f = file();
  const a = mk(f);
  const v = a.create("x", "t", hang);
  const b = mk(f);
  await sleep(70);
  const unlock = lock(f);
  b.tick(); // busy: nothing claimed
  unlock();
  assert.equal(new JobStore(f).get(v.id, "n")!.state, "running");
  b.tick();
  assert.equal(new JobStore(f).get(v.id, "n")!.state, "failed");
});

test("an own live row missing from memory is failed, not left running", async () => {
  const f = file();
  const a = mk(f, 10_000);
  const v = a.create("x", "t", hang);
  (a as unknown as { jobs: Map<string, unknown> }).jobs.delete(v.id);
  a.tick();
  assert.equal(new JobStore(f).get(v.id, "n")!.state, "failed");
});

test("a damaged jobs file is started afresh", () => {
  const f = file();
  fs.writeFileSync(f, "this is not a database, it is long enough to be read as a bad header ".repeat(80));
  const a = mk(f, 10_000);
  const v = a.create("x", "t", async () => 1);
  assert.equal(new JobStore(f).get(v.id, "n")?.title, "t");
});

test("heartbeats of many jobs are one transaction: a busy database costs one wait", async () => {
  const f = file();
  const a = new Jobs(0, 100, undefined, undefined, { store: new JobStore(f), scope: "n", tickMs: 3_600_000 });
  for (let i = 0; i < 30; i++) a.create("x", `j${i}`, hang);
  const unlock = lock(f);
  const t = Date.now();
  a.tick();
  const took = Date.now() - t;
  unlock();
  assert.ok(took < 500, `tick took ${took} ms`);
});

test("rows of another scope are not visible", () => {
  const f = file();
  const a = mk(f, 10_000);
  const v = a.create("x", "t", hang);
  const other = new Jobs(1, 100, undefined, undefined, { store: new JobStore(f), scope: "m" });
  assert.equal(other.get(v.id), undefined);
  assert.equal(other.cancel(v.id), undefined);
  assert.equal(other.dismiss(v.id), false);
  assert.equal(new JobStore(f).get(v.id, "n")?.cancel, 0);
});

test("the scans of the fill (origin groups) are never handed over: deleted at the stop, and deleted, not adopted, from a process that died", async () => {
  // at the stop
  const f = file();
  const a = mk(f, 10_000);
  const fill = a.create("size", "fill", hang, undefined, undefined, { origin: "groups", params: { path: "/x" } });
  const mine = a.create("size", "person", hang, undefined, undefined, { params: { path: "/y" } });
  assert.deepEqual(new JobStore(f).list("n").map((r) => r.id).sort(), [fill.id, mine.id].sort());
  await a.interrupt(50);
  assert.deepEqual(new JobStore(f).list("n").map((r) => r.id), [mine.id], "the person's job is handed over, the fill's is gone");

  // from a process that died: the rows stay, its lease runs out
  const g = file();
  const dead = mk(g);
  const fill2 = dead.create("size", "fill", hang, undefined, undefined, { origin: "groups", params: { path: "/x" } });
  const mine2 = dead.create("size", "person", hang, undefined, undefined, { params: { path: "/y" } });
  const rebuilt: unknown[] = [];
  const b = mk(g, 50, 100, { size: async (p) => (rebuilt.push(p), { run: async () => "ok" }) });
  await sleep(70);
  b.tick();
  await sleep(30);
  assert.deepEqual(rebuilt, [{ path: "/y" }], "only the person's job was rebuilt");
  assert.equal(b.get(fill2.id), undefined);
  assert.equal(b.get(mine2.id)?.state, "done");
  assert.equal(new JobStore(g).list("n").some((r) => r.id === fill2.id), false, "the row of the fill is deleted");
});

test("after a pod takes a job from this one, the queue says it is idle (the fill may go on)", async () => {
  const f = file();
  const lease = 2000;
  const a = mk(f, lease);
  const b = mk(f, lease);
  let idle = 0;
  a.onIdle = () => void idle++;
  const v = a.create("x", "slow", () => new Promise(() => undefined)); // (a job that does not end when it is aborted)
  await sleep(10);
  assert.equal(a.idle, false);
  await sleep(lease + 100);
  b.tick(); // b adopts the job of the silent owner
  a.tick(); // a learns it lost the job
  await sleep(20);
  assert.equal(a.idle, true);
  assert.equal(idle > 0, true, "the idle event came");
  void v;
});
