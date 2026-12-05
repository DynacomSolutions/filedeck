import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { Jobs, jobsHooks } from "../src/jobs.ts";
import { JobStore, type JobRow } from "../src/job-store.ts";
import { SizeStore } from "../src/size-store.ts";
import { run as duRun, type RunIo } from "../src/du-cli.ts";

let tmp: string;
let n = 0;
before(() => void (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-abandon-")))));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Job = { id: string; state: string; origin?: string; seenAt?: number };
function agent(env: Record<string, string> = {}) {
  const root = path.join(tmp, `root${n}`);
  fs.mkdirSync(path.join(root, "tree"), { recursive: true });
  fs.writeFileSync(path.join(root, "tree/a.txt"), "12345");
  const jobsFile = path.join(tmp, `jobs${n++}.db`);
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_JOBS_FILE: jobsFile, ...env } as never));
  return { app, jobsFile, close: () => (app as unknown as { close(): Promise<void> }).close() };
}
async function settle(a: { app: { request: Function } }, id: string): Promise<Job> {
  for (let i = 0; i < 400; i++) {
    const r = (await a.app.request(`/api/jobs/${id}`)) as Response;
    if (r.status === 200) {
      const j = (await r.json()) as Job;
      if (j.state !== "queued" && j.state !== "running") return j;
    }
    await sleep(25);
  }
  throw new Error("job did not settle");
}
function orphan(file: string, id: string, state: string, origin: string, kind: string, seenAt?: number, column = 0): JobRow {
  const createdAt = 1_000_000 + n;
  const view = { id, kind, title: "t", state, origin, ...(seenAt ? { seenAt } : {}), progress: { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" }, createdAt };
  const row = { id, scope: "t", kind, title: "t", params: JSON.stringify({ path: "/tree", fresh: false }), view: JSON.stringify(view), state, owner: "dead", beat: 0, created_at: createdAt, finished_at: null };
  void column;
  assert.ok(new JobStore(file).put(row));
  return { ...row, cancel: 0 };
}
const never = (signal: AbortSignal) => new Promise<void>((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted"))));

/** (read from the store, not through the API: a poll is exactly what keeps a job alive) */
async function gone(a: { jobsFile: string }, id: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (!new JobStore(a.jobsFile).get(id, "t")) return;
    await sleep(25);
  }
  throw new Error("job still known");
}

test("a queued CLI du job nobody asks about is forgotten; a polled one, a UI one and another kind are kept", async () => {
  const jobs = new Jobs(2);
  jobs.abandonMs = 200;
  const mk = (kind: string, origin: "cli" | "ui") => jobs.create(kind, "t", async () => 1, undefined, never, { origin });
  const idle = mk("du", "cli");
  const polled = mk("du", "cli");
  const ui = mk("du", "ui");
  const size = mk("size", "cli");
  for (let i = 0; i < 12; i++) {
    jobs.touch(polled.id);
    await sleep(40);
  }
  assert.equal(jobs.get(idle.id), undefined, "forgotten, not canceled: a returning client gets 404");
  assert.equal(jobs.get(polled.id)!.state, "queued");
  assert.equal(jobs.get(ui.id)!.state, "queued");
  assert.equal(jobs.get(size.id)!.state, "queued");
  for (const j of [polled, ui, size]) jobs.cancel(j.id);
});

test("without a grace period nothing is dropped", async () => {
  const jobs = new Jobs(2);
  const j = jobs.create("du", "t", async () => 1, undefined, never, { origin: "cli" });
  await sleep(150);
  assert.equal(jobs.get(j.id)!.state, "queued");
  jobs.cancel(j.id);
});

test("a client polling through another process keeps the owner's queued job alive, and the owner's heartbeat does not lose it", async () => {
  const file = path.join(tmp, `shared${n++}.db`);
  const shared = (store: JobStore) => ({ store, scope: "t", tickMs: 50, leaseMs: 30_000 });
  const A = new Jobs(2, 100, undefined, undefined, shared(new JobStore(file)));
  const B = new Jobs(2, 100, undefined, undefined, shared(new JobStore(file)));
  A.abandonMs = B.abandonMs = 1500; // (a poll through another process is recorded at most once a second)
  const j = A.create("du", "t", async () => 1, undefined, never, { origin: "cli", params: { path: "/x", fresh: false } });
  for (let i = 0; i < 40; i++) {
    B.touch(j.id);
    await sleep(50);
  }
  assert.equal(A.get(j.id)!.state, "queued");
  assert.equal(B.get(j.id)!.state, "queued");
  assert.ok(JSON.parse(new JobStore(file).get(j.id, "t")!.view).seenAt > 0, "the owner's heartbeat carries the time other processes recorded");
  // and once nobody polls, the owner forgets it
  await sleep(1800);
  assert.equal(A.get(j.id), undefined);
  assert.equal(new JobStore(file).get(j.id, "t"), undefined);
});

test("joining a foreign CLI scan promotes its original id and survives the owner's expiry", async () => {
  const a = agent({ FILEDECK_DU_ABANDON_MS: "50" });
  const store = new JobStore(a.jobsFile);
  const owner = new Jobs(1, 100, undefined, undefined, { store, scope: "t" });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let runs = 0;
  try {
    owner.abandonMs = 60_000;
    const cli = owner.create("du", "t", async () => ++runs, undefined, () => gate, {
      origin: "cli", params: { path: "/tree", fresh: false }, createdAt: Date.now() - 1000,
    });
    const stale = store.get(cli.id, "t")!;
    const calculate = async () => {
      const r = await a.app.request("/api/jobs/size", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/tree" }),
      });
      assert.equal(r.status, 202);
      return await r.json() as Job;
    };
    const ui = await calculate();
    assert.equal(ui.id, cli.id);
    assert.equal(ui.origin, "ui");
    assert.equal((await calculate()).id, cli.id);
    assert.equal(store.list("t").length, 1);
    assert.equal(store.dropLive(stale, "cli"), false, "a stale expiry decision cannot delete the promoted row");
    assert.deepEqual(store.beatAll(stale.owner, [stale], Date.now()), []);
    assert.equal(JSON.parse(store.get(cli.id, "t")!.view).origin, "ui", "a stale heartbeat preserves the promotion");
    owner.abandonMs = 50;
    (owner as unknown as { reap(): void }).reap();
    assert.equal(owner.get(cli.id)?.origin, "ui");
    assert.equal(owner.get(cli.id)?.state, "queued");
    release();
    assert.equal((await settle(a, cli.id)).state, "done");
    assert.equal(runs, 1);
  } finally {
    await owner.interrupt();
    await a.close();
  }
});

test("after a restart a CLI du job whose client was last seen long ago is forgotten, one seen recently or never recorded is adopted, UI jobs are adopted", async () => {
  const a = agent({ FILEDECK_DU_ABANDON_MS: "60000" });
  orphan(a.jobsFile, "q-stale", "queued", "cli", "du", 5_000);
  orphan(a.jobsFile, "r-stale", "running", "cli", "du", 5_000);
  orphan(a.jobsFile, "r-seen", "running", "cli", "du", Date.now());
  orphan(a.jobsFile, "r-unknown", "running", "cli", "du"); // a row of a version that did not record it: its client may well be polling
  orphan(a.jobsFile, "ui-size", "running", "ui", "size");
  await gone(a, "q-stale");
  await gone(a, "r-stale");
  for (const id of ["r-seen", "r-unknown", "ui-size"]) assert.equal((await settle(a, id)).state, "done", id);
  await a.close();
});

test("the replay of a finished du still works and the poll marks the job as seen", async () => {
  const a = agent({ FILEDECK_DU_ABANDON_MS: "60000" });
  const first = (await a.app.request("/api/du?path=/tree&fresh=1")) as Response;
  assert.equal(first.status, 200);
  const list = ((await (await a.app.request("/api/jobs")).json()) as { jobs: Job[] }).jobs;
  assert.equal(list[0]!.origin, "cli");
  assert.ok(list[0]!.seenAt);
  assert.equal(((await a.app.request("/api/du?path=/tree&fresh=1")) as Response).status, 200);
  await a.close();
});

test("the du CLI whose job was forgotten while it was away asks for the scan again and gets its answer", async () => {
  const dir = path.join(tmp, `idx${n}`);
  fs.mkdirSync(dir);
  // another process holds the writer lease, so the agent's scan stays queued
  const holder = new SizeStore(path.join(dir, "sizes-t.db"), { root: tmp, ttlMs: 1000, maxEntries: 1000, leaseMs: 60_000 });
  assert.equal(await holder.mayScan(), true);
  const a = agent({ FILEDECK_DU_ABANDON_MS: "300", FILEDECK_DU_WAIT_MS: "50", FILEDECK_INDEX_DIR: dir, FILEDECK_NODE: "t" });
  const err: string[] = [];
  const out: string[] = [];
  let sleeps = 0;
  let released = false;
  let away = false;
  const io: RunIo = {
    // The first job request comes after the client was away until its queued job was forgotten (the grace period passed and the agent dropped it,
    // however long a loaded host takes for that). A client that waits on a long poll keeps its job alive, so the test cannot just wait on one.
    fetch: (async (u: string) => {
      if (String(u).includes("/jobs/") && !away) {
        away = true;
        for (let i = 0; i < 3000; i++) {
          const list = (await (await a.app.request("/api/jobs")).json()) as { jobs: { kind?: string; state: string }[] };
          if (!list.jobs.some((j) => j.state === "queued" || j.state === "running")) break;
          await sleep(20);
        }
      }
      const r = await a.app.request(String(u).replace("https://hub.example/api/nodes/t", ""));
      if (String(u).includes("/jobs/") && r.status === 404 && !released) {
        released = true;
        await holder.close(); // then the other process leaves and the scan can run
      }
      return r;
    }) as never,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    sleep: async () => {
      sleeps++;
      await sleep(20);
    },
    now: Date.now,
  };
  const status = await duRun(["-s", "--fresh", "t:/tree"], { FILEDECK_URL: "https://hub.example", FILEDECK_TOKEN: "tok" }, io);
  assert.equal(status, 0, err.join("") + " sleeps=" + sleeps);
  assert.match(err.join(""), /job lost, asking for the scan again/);
  assert.match(out.join(""), /\/tree/);
  await a.close();
});

test("a poll through another process writes the shared store at most once a second per job", async () => {
  const file = path.join(tmp, `rate${n++}.db`);
  const shared = (store: JobStore) => ({ store, scope: "t", tickMs: 50, leaseMs: 30_000 });
  const storeB = new JobStore(file);
  const writes: string[] = [];
  const seen = storeB.seen.bind(storeB);
  storeB.seen = (id, scope, now) => (writes.push(id), seen(id, scope, now));
  const A = new Jobs(2, 100, undefined, undefined, shared(new JobStore(file)));
  const B = new Jobs(2, 100, undefined, undefined, shared(storeB));
  A.abandonMs = B.abandonMs = 60_000;
  const j1 = A.create("du", "t", async () => 1, undefined, never, { origin: "cli", params: { path: "/x", fresh: false } });
  const j2 = A.create("du", "t", async () => 1, undefined, never, { origin: "cli", params: { path: "/y", fresh: false } });
  // a clock of the test's own: 1300 ms of polls every 20 ms, without waiting for them
  let clock = 1_000_000;
  const realNow = jobsHooks.now;
  jobsHooks.now = () => clock;
  try {
    for (const end = clock + 1300; clock < end; clock += 20) {
      B.touch(j1.id);
      B.touch(j2.id);
    }
  } finally {
    jobsHooks.now = realNow;
  }
  assert.ok(writes.filter((x) => x === j1.id).length >= 2 && writes.filter((x) => x === j1.id).length <= 3, writes.length + " writes for job 1");
  assert.ok(writes.filter((x) => x === j2.id).length >= 2 && writes.filter((x) => x === j2.id).length <= 3, "per job id");
  assert.ok(new JobStore(file).seenAt(j1.id, "t") > 0, "and the time is still recorded");
  A.cancel(j1.id);
  A.cancel(j2.id);
});

test("mixed-owner job lists preserve the legacy queue array with linear payload size", async () => {
  const file = path.join(tmp, `queue-list${n++}.db`);
  const shared = () => ({ store: new JobStore(file), scope: "t", tickMs: 60_000 });
  const local = new Jobs(1, 100, undefined, undefined, shared());
  const peer = new Jobs(1, 100, undefined, undefined, shared());
  const add = (jobs: Jobs, createdAt: number) => jobs.create("compare", "A queued job", async () => 1, undefined, never, { createdAt });
  const measure = (count: number) => {
    const list = local.list();
    assert.equal(list.length, count);
    const legacy = JSON.parse(JSON.stringify(list)) as { queue: { ahead: unknown[] } }[];
    assert.equal(legacy.reduce((sum, job) => sum + job.queue.ahead.length, 0), 0);
    for (const [i, job] of list.entries()) {
      assert.deepEqual(job.queue, { position: count - i - 1, aheadCount: count - i - 1, ahead: [] });
    }
    return Buffer.byteLength(JSON.stringify(list));
  };
  try {
    const first = add(local, 1);
    const second = add(local, 2);
    assert.deepEqual(second.queue?.ahead.map((job) => job.id), [first.id]);
    assert.deepEqual(local.get(second.id)?.queue, second.queue);
    assert.deepEqual(peer.get(second.id)?.queue, second.queue);
    for (let i = 3; i <= 100; i++) add(i % 2 ? peer : local, i);
    const small = measure(100);
    for (let i = 101; i <= 200; i++) add(i % 2 ? peer : local, i);
    assert.ok(measure(200) < small * 2.1);
  } finally {
    await local.interrupt();
    await peer.interrupt();
  }
});
