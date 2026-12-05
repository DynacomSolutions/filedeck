import assert from "node:assert/strict";
import { test } from "node:test";
import { Jobs } from "../src/jobs.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hang = (ctl: { signal: AbortSignal }) => new Promise<void>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))));
/** a job that ends when `end()` is called */
const gate = () => {
  let end!: () => void;
  const done = new Promise<void>((r) => (end = r));
  return { run: () => done, end };
};

test("a lowest priority job (origin groups) starts after every other job, and one at a time", async () => {
  const jobs = new Jobs(3);
  const order: string[] = [];
  const a = gate();
  const b = gate();
  const c = gate();
  // two lowest priority jobs are made first; the other jobs, made later, still go first
  const low1 = jobs.create("size", "low 1", async () => { order.push("low 1"); await b.run(); }, undefined, undefined, { origin: "groups" });
  const low2 = jobs.create("size", "low 2", async () => { order.push("low 2"); await c.run(); }, undefined, undefined, { origin: "groups" });
  assert.equal(jobs.get(low1.id)?.state, "running"); // nothing else waits: it starts
  assert.equal(jobs.get(low2.id)?.state, "queued"); // one at a time
  const first = jobs.create("size", "first", async () => { order.push("first"); await a.run(); });
  const second = jobs.create("size", "second", async () => { order.push("second"); });
  await sleep(10);
  assert.equal(jobs.get(first.id)?.state, "running");
  assert.equal(jobs.get(second.id)?.state, "done");
  assert.equal(jobs.get(low2.id)?.state, "queued");
  b.end();
  await sleep(10);
  assert.equal(jobs.get(low2.id)?.state, "queued");
  a.end();
  await sleep(10);
  assert.equal(jobs.get(low2.id)?.state, "running");
  c.end();
  await sleep(10);
  assert.deepEqual(order, ["low 1", "first", "second", "low 2"]);
});

test("a lowest priority job waits while another job waits for a slot, and starts when none waits", async () => {
  const jobs = new Jobs(1);
  const hold = jobs.create("size", "hold", hang);
  const low = jobs.create("size", "low", async () => "low", undefined, undefined, { origin: "groups" });
  const normal = jobs.create("size", "normal", async () => "normal");
  jobs.cancel(hold.id);
  await sleep(20);
  assert.equal(jobs.get(normal.id)?.startedAt !== undefined, true);
  assert.ok(jobs.get(normal.id)!.startedAt! <= jobs.get(low.id)!.startedAt!);
  assert.equal(jobs.get(low.id)?.state, "done");
});

test("a lowest priority job keeps its origin in the list, for the views", () => {
  const jobs = new Jobs(1);
  const hold = jobs.create("size", "hold", hang);
  const low = jobs.create("size", "low", hang, undefined, undefined, { origin: "groups" });
  assert.equal(jobs.get(low.id)?.origin, "groups");
  jobs.cancel(hold.id);
  jobs.cancel(low.id);
});

test("a person who joins a lowest priority job gives it their origin: it then goes in the order of its creation", async () => {
  const jobs = new Jobs(1);
  const hold = jobs.create("size", "hold", hang);
  const low = jobs.create("size", "low", async () => "low", undefined, undefined, { origin: "groups" });
  const other = jobs.create("size", "other", async () => "other");
  jobs.setOrigin(low.id, "ui");
  assert.equal(jobs.get(low.id)?.origin, "ui");
  jobs.cancel(hold.id);
  await sleep(20);
  assert.ok(jobs.get(low.id)!.startedAt! <= jobs.get(other.id)!.startedAt!, "the joined job starts before the job created after it");
  // a job that is over, or has that origin already, is left alone
  jobs.setOrigin(low.id, "cli");
  assert.equal(jobs.get(low.id)?.origin, "ui");
});

test("the queue says when it is idle, and a job tells when it ends, whatever its end", async () => {
  const jobs = new Jobs(2);
  let idle = 0;
  jobs.onIdle = () => void idle++;
  assert.equal(jobs.idle, true);
  const ends: string[] = [];
  const g = gate();
  const done = jobs.create("size", "done", g.run, undefined, undefined, { onEnd: (s) => void ends.push(`done:${s}`) });
  assert.equal(jobs.idle, false);
  const failing = jobs.create("size", "failing", async () => { throw new Error("x"); }, undefined, undefined, { onEnd: (s) => void ends.push(`failing:${s}`) });
  const waiting = jobs.create("size", "queued", hang, undefined, async () => { await new Promise((r) => setTimeout(r, 5)); throw new Error("gate"); }, { onEnd: (s) => void ends.push(`gate:${s}`) });
  const cancelled = jobs.create("size", "cancelled", hang, undefined, () => new Promise(() => undefined), { onEnd: (s) => void ends.push(`cancel:${s}`) });
  jobs.cancel(cancelled.id);
  await sleep(30);
  assert.equal(idle, 0, "a job still runs");
  g.end();
  await sleep(20);
  assert.equal(jobs.idle, true);
  assert.equal(idle > 0, true, "the idle event came after the last job ended");
  assert.deepEqual(ends.sort(), ["cancel:canceled", "done:done", "failing:failed", "gate:failed"]);
  void [done, failing, waiting];
});
