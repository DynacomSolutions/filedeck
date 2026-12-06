import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Hono } from "hono";
import { loadPostgresConnection } from "../../src/config.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { PostgresJobStore } from "../../src/hub-store/postgres-jobs.ts";
import { PostgresPushStore } from "../../src/hub-store/postgres-push.ts";
import { createPostgresDatabase, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { SqliteWriteUnavailable } from "../../src/hub-store/sqlite-fence.ts";
import { registerOps } from "../../src/ops-routes.ts";
import type { OpView } from "../../src/ops-queue.ts";
import {
  fakeNode, finish, jobStoreContract, nap, pushContract, queueContract, queueOf, rm, sync, until, type Backend, type Hub,
} from "../hub-jobs-backends.ts";

const enabled = process.env.FILEDECK_TEST_POSTGRES === "1";
const skip = !enabled && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials";
const env = process.env;

/** A database that can be cut off, as a network failure or a failover does. */
function flaky(db: PostgresDatabase) {
  const state = { down: false };
  const guard = <T>(run: () => Promise<T>) => (state.down ? Promise.reject(new Error("FileDeck Postgres operation failed")) : run());
  const wrapped: PostgresDatabase = {
    query: (sql, values) => guard(() => db.query(sql, values)),
    transaction: (run, signal) => guard(() => db.transaction(run, signal)),
    close: () => db.close(),
  };
  return { db: wrapped, state };
}

const dbs: PostgresDatabase[] = [];
const stores: { close(): unknown }[] = [];
const open = () => {
  const db = createPostgresDatabase(loadPostgresConnection(env));
  dbs.push(db);
  return db;
};

async function migrate() {
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE!;
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  try {
    // another test file migrates the same database at the same time, and a probe of that file can hold the schema for a moment
    for (let attempt = 1; ; attempt++) {
      try {
        return await migrateHubStore(migrator, runtimeRole);
      } catch (error) {
        if (attempt === 20) throw error;
        await nap(500);
      }
    }
  } finally {
    await migrator.close();
  }
}

const admin = () => open();
const postgres: Backend = {
  name: "postgres",
  async hub(leaseMs) {
    const db = open();
    const jobs = new PostgresJobStore(db, { leaseMs, flushMs: 5, pollMs: 50 });
    const push = new PostgresPushStore(db);
    stores.push(jobs, push);
    return { jobs, push };
  },
  async reset() {
    for (const s of stores.splice(0)) await s.close();
    const db = admin();
    for (const table of ["hub_jobs", "push_subs", "push_sent"]) await db.query(`DELETE FROM filedeck.${table}`);
  },
  async dispose() {
    for (const s of stores.splice(0)) await s.close();
    for (const db of dbs.splice(0)) await db.close();
  },
};

if (enabled) await migrate();
after(() => postgres.dispose());

// The same contract as SQLite.
if (enabled) {
  jobStoreContract(postgres);
  queueContract(postgres);
  pushContract(postgres);
}

const hubWith = async (o: { leaseMs: number; db?: PostgresDatabase; gate?: { allowsWrites(): boolean } }): Promise<Hub> => {
  const db = o.db ?? open();
  const jobs = new PostgresJobStore(db, { leaseMs: o.leaseMs, flushMs: 5, pollMs: 50, gate: o.gate, log: () => undefined });
  const push = new PostgresPushStore(db, o.gate);
  stores.push(jobs, push);
  return { jobs, push };
};

const row = (id: string, owner: string, beat = Date.now()) => ({
  id, scope: "ops", kind: "ops", title: id, params: "{}", view: "{}", state: "running", owner, beat, created_at: beat, finished_at: null,
});

test("postgres: a live lease cannot be taken and a locked row is skipped, not waited for", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 400;
  const a = await hubWith({ leaseMs });
  const c = await hubWith({ leaseMs });
  const beat = Date.now();
  a.jobs.put(row("j1", "hub-a", beat));
  await sync(a.jobs, c.jobs);
  assert.equal(await c.jobs.claim("j1", "hub-a", beat, "hub-c", Date.now()), false);
  await nap(leaseMs + 100);
  // another hub is in the middle of taking the row: this claim returns at once and takes nothing
  const holder = open();
  let release!: () => void;
  const locked = new Promise<void>((resolve) => {
    void holder.transaction(async (tx) => {
      await tx.query("SELECT id FROM filedeck.hub_jobs WHERE id = 'j1' FOR UPDATE");
      resolve();
      await new Promise<void>((r) => (release = r));
    });
  });
  await locked;
  const t0 = Date.now();
  assert.equal(await c.jobs.claim("j1", "hub-a", beat, "hub-c", Date.now()), false);
  assert.ok(Date.now() - t0 < 300, "the claim did not wait for the lock");
  release();
  await nap(50);
  assert.equal(await c.jobs.claim("j1", "hub-a", beat, "hub-c", Date.now()), true);
  // the fence rose with the claim
  const { rows: [r] } = await open().query<{ fence: string; owner: string }>("SELECT fence, owner FROM filedeck.hub_jobs WHERE id = 'j1'");
  assert.deepEqual({ ...r }, { fence: "1", owner: "hub-c" });
});

test("postgres: the fence closes writes and keeps reads", { skip }, async () => {
  await postgres.reset();
  const gate = { open: true, allowsWrites() { return this.open; } };
  const a = await hubWith({ leaseMs: 5000, gate });
  const c = await hubWith({ leaseMs: 5000 });
  a.jobs.put(row("j1", "hub-a"));
  await a.push.add({ endpoint: "https://fcm.googleapis.com/fcm/send/f1", p256dh: "p", auth: "a", owner: "", session: null });
  await sync(a.jobs, c.jobs);
  gate.open = false;
  assert.throws(() => a.jobs.put(row("j2", "hub-a")), SqliteWriteUnavailable);
  assert.equal(a.jobs.beatAll("hub-a", [{ id: "j1", view: "{\"x\":1}" }], Date.now()), undefined);
  assert.equal(a.jobs.setCancel("j1", "ops"), false);
  a.jobs.delete("j1", "ops");
  a.jobs.release("hub-a");
  await assert.rejects(async () => a.push.add({ endpoint: "https://fcm.googleapis.com/fcm/send/f2", p256dh: "p", auth: "a", owner: "", session: null }), SqliteWriteUnavailable);
  await assert.rejects(async () => a.push.claimSend("k", 1000), SqliteWriteUnavailable);
  await assert.rejects(async () => a.push.drop("https://fcm.googleapis.com/fcm/send/f1"), SqliteWriteUnavailable);
  // reads stay open and nothing changed
  assert.equal(a.jobs.get("j1", "ops")?.title, "j1");
  assert.equal((await a.push.of("")).length, 1);
  await sync(a.jobs, c.jobs);
  assert.equal(c.jobs.get("j1", "ops")?.view, "{}");
  assert.equal(c.jobs.get("j2", "ops"), undefined);
  assert.equal(c.jobs.list("ops")[0]?.cancel, 0);
  assert.equal(c.jobs.list("ops")[0]?.beat === 0, false);
  assert.equal((await c.push.of("")).length, 1);
  gate.open = true;
  assert.equal(a.jobs.put(row("j2", "hub-a")), true);
});

test("postgres: a queue that the fence closed refuses new jobs and the route answers 503", { skip }, async () => {
  await postgres.reset();
  const gate = { open: true, allowsWrites() { return this.open; } };
  const a = await hubWith({ leaseMs: 5000, gate });
  const node = fakeNode();
  const app = new Hono();
  const queue = registerOps(app, new Map([["N", node.target]]), () => false, { store: a.jobs, leaseMs: 5000, tickMs: 3_600_000 });
  const post = () => app.request("/api/ops/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rm(1)) });
  const ok = await post();
  assert.equal(ok.status, 202);
  gate.open = false;
  const refused = await post();
  assert.equal(refused.status, 503);
  assert.ok(refused.headers.get("retry-after"));
  assert.equal((await app.request("/api/ops/jobs")).status, 200);
  gate.open = true;
  await queue.interrupt(); // a job that waits for the fence to open would keep the process alive
});

test("postgres: a job made through one hub is read and cancelled through the other, by its id at once", { skip }, async () => {
  await postgres.reset();
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode((_o, p) => (p === "/f1" ? held : undefined));
  const hubA = await hubWith({ leaseMs: 30_000 });
  const hubB = await hubWith({ leaseMs: 30_000 });
  const mk = (hub: Hub) => {
    const app = new Hono();
    const queue = registerOps(app, new Map([["N", node.target]]), () => false, { store: hub.jobs, leaseMs: 30_000, tickMs: 3_600_000 });
    return { app, queue };
  };
  const a = mk(hubA);
  const b = mk(hubB);
  const made = await a.app.request("/api/ops/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(rm(3)) });
  assert.equal(made.status, 202);
  const id = ((await made.json()) as OpView).id;
  await hubA.jobs.settle?.();
  // no tick ran on hub B: the id is unknown to its copy, and the route reads the store
  const seen = await b.app.request(`/api/ops/jobs/${id}`);
  assert.equal(seen.status, 200);
  const view = (await seen.json()) as OpView;
  assert.equal(view.items?.length, 3);
  assert.deepEqual(((await (await b.app.request("/api/ops/jobs")).json()) as { jobs: OpView[] }).jobs.map((j) => j.id), [id]);
  assert.equal((await b.app.request(`/api/ops/jobs/${id}/cancel`, { method: "POST" })).status, 200);
  await hubB.jobs.settle?.();
  await a.queue.tick();
  hold();
  await finish(a.queue, id);
  await a.queue.tick();
  await hubA.jobs.settle?.();
  // hub B reads its copy again within a quarter of a second
  let state = "";
  for (const t0 = Date.now(); state !== "canceled" && Date.now() - t0 < 5000; await nap(50)) {
    state = ((await (await b.app.request(`/api/ops/jobs/${id}`)).json()) as OpView).state;
  }
  assert.equal(state, "canceled");
});

test("postgres: a hub that cannot reach the database stops its jobs, and the other hub runs them once", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 400;
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode((_o, p, n) => (p === "/f2" && n === 1 ? held : undefined));
  const cut = flaky(open());
  const hubA = await hubWith({ leaseMs, db: cut.db });
  const hubB = await hubWith({ leaseMs });
  const a = queueOf(hubA, node.target, leaseMs);
  const b = queueOf(hubB, node.target, leaseMs);
  const id = a.create(rm(4)).id;
  await until(() => node.calls.includes("delete /f2"), "item 2 in flight");
  await a.tick();
  await hubA.jobs.settle?.();
  cut.state.down = true; // the network to hub A fails, hub B still sees the database
  await nap(leaseMs * 0.8 + 60);
  await a.tick(); // the lease cannot be renewed: hub A gives its jobs up before the lease ends
  assert.equal(a.get(id)?.state === "running" && hubA.jobs.leaseHeld?.(1), false);
  await nap(leaseMs * 0.2 + 120); // now the lease is over for every hub
  const v = await finish(b, id);
  assert.equal(v.state, "done");
  hold(); // the request that hub A had in flight ends
  await nap(80);
  cut.state.down = false;
  await a.tick();
  await nap(50);
  // the later items went out once, from hub B only; the in flight delete is the one that was sent again
  for (const p of ["/f1", "/f3", "/f4"]) assert.equal(node.calls.filter((c) => c === `delete ${p}`).length, 1, p);
  assert.equal(node.calls.filter((c) => c === "delete /f2").length, 2);
});

test("postgres: writes queued during an outage reach the database when it returns", { skip }, async () => {
  await postgres.reset();
  const cut = flaky(open());
  const hubA = await hubWith({ leaseMs: 5000, db: cut.db });
  const hubB = await hubWith({ leaseMs: 5000 });
  cut.state.down = true;
  assert.equal(hubA.jobs.put(row("j1", "hub-a")), true);
  await assert.rejects(hubA.jobs.refresh?.() ?? Promise.resolve(), /operation failed/);
  await sync(hubB.jobs);
  assert.equal(hubB.jobs.get("j1", "ops"), undefined);
  assert.equal(hubA.jobs.get("j1", "ops")?.owner, "hub-a"); // the copy keeps what hub A wrote
  cut.state.down = false;
  await sync(hubA.jobs, hubB.jobs);
  assert.equal(hubB.jobs.get("j1", "ops")?.owner, "hub-a");
});

test("postgres: errors name no connection string or password", { skip }, async () => {
  const bad = createPostgresDatabase(loadPostgresConnection({
    ...env, FILEDECK_POSTGRES_URL: env.FILEDECK_POSTGRES_URL!.replace(/:[^:@/]*@/, ":wrong-secret-value@"),
  }));
  try {
    const store = new PostgresJobStore(bad, { leaseMs: 1000, log: () => undefined });
    const error = await store.refresh().then(() => assert.fail("no error"), (e: Error) => e);
    assert.doesNotMatch(String(error.message) + String(error.stack), /wrong-secret-value|postgresql:|filedeck_runtime/);
    await store.close();
  } finally {
    await bad.close();
  }
});

test("postgres: an expired send claim goes to another hub, and the first holder cannot mark it sent", { skip }, async () => {
  await postgres.reset();
  const a = await hubWith({ leaseMs: 1000 });
  const c = await hubWith({ leaseMs: 1000 });
  const first = await a.push.claimSend("k1", 100);
  assert.ok(first);
  assert.equal(await c.push.claimSend("k1", 100), undefined);
  await nap(160);
  const second = await c.push.claimSend("k1", 5000);
  assert.ok(second && second !== first);
  assert.equal(await a.push.markSent("k1", first!), false);
  assert.equal(await a.push.releaseSend("k1", first!), false);
  assert.equal(await c.push.markSent("k1", second!), true);
  // a sent key is never claimed again
  await nap(10);
  assert.equal(await a.push.claimSend("k1", 100), undefined);
  assert.equal(await c.push.claimSend("k1", 100), undefined);
  // a key that was given back is free
  const third = await a.push.claimSend("k2", 5000);
  assert.equal(await a.push.releaseSend("k2", third!), true);
  assert.ok(await c.push.claimSend("k2", 5000));
});
