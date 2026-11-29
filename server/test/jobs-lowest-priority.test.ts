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
  assert.equal(jobs.get(low2.id)?.state, "running");
  c.end();
  a.end();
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
