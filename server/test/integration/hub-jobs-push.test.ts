import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Hono } from "hono";
import { loadPostgresConnection } from "../../src/config.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { PostgresJobStore } from "../../src/hub-store/postgres-jobs.ts";
import { PostgresPushStore } from "../../src/hub-store/postgres-push.ts";
import { createPostgresDatabase, type PostgresCallLimits, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { SqliteWriteUnavailable } from "../../src/hub-store/sqlite-fence.ts";
import { registerOps } from "../../src/ops-routes.ts";
import type { OpSpec, OpView } from "../../src/ops-queue.ts";
import { runAs } from "../../src/auth/context.ts";
import type { Identity } from "../../src/auth/identity.ts";
import {
  fakeNode, finish, jobStoreContract, nap, pushContract, queueContract, queueOf, rm, sync, until, type Backend, type Hub,
} from "../hub-jobs-backends.ts";

const enabled = process.env.FILEDECK_TEST_POSTGRES === "1";
const skip = !enabled && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials";
const env = process.env;

/**
 * A database that can be cut off, as a network failure or a failover does. `writesDown`: reads work and writes fail. `commitMs`: a commit
 * that returns late (a synchronous replica that is slow). `readsDown`: writes work and reads fail. `hang`: a half-open connection, where a call never answers.
 */
function flaky(db: PostgresDatabase) {
  const state = { down: false, writesDown: false, readsDown: false, commitMs: 0, hang: false };
  const hung: ((error: Error) => void)[] = [];
  const guard = <T>(run: () => Promise<T>, write: boolean) => {
    if (state.hang) return new Promise<T>((_, reject) => hung.push(reject));
    if (state.down || (write && state.writesDown) || (!write && state.readsDown)) return Promise.reject(new Error("FileDeck Postgres operation failed"));
    return run();
  };
  const wrapped: PostgresDatabase = {
    query: (sql, values, limits) => guard(() => db.query(sql, values, limits), !/^\s*SELECT/i.test(sql)),
    transaction: (run, signal, limits) => guard(async () => {
      const result = await db.transaction(run, signal, limits);
      if (state.commitMs) await nap(state.commitMs);
      return result;
    }, true),
    close: () => db.close(),
  };
  /** End every call that hangs, so a store can close. */
  const release = () => hung.splice(0).forEach((reject) => reject(new Error("FileDeck Postgres operation failed")));
  return { db: wrapped, state, release };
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
    // each test opens its own pools: close them, so the server does not run out of connections
    for (const old of dbs.splice(0)) await old.close().catch(() => undefined);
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

const hubWith = async (o: { leaseMs: number; db?: PostgresDatabase; gate?: { allowsWrites(): boolean }; flushMs?: number; queryMs?: number; log?: (m: string) => void }): Promise<Hub> => {
  const db = o.db ?? open();
  const jobs = new PostgresJobStore(db, { leaseMs: o.leaseMs, flushMs: o.flushMs ?? 5, pollMs: 50, gate: o.gate, log: o.log ?? (() => undefined), queryMs: o.queryMs });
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
  // the holder commits a moment later: a claim before that skips the row again
  let taken = false;
  for (const t1 = Date.now(); !taken && Date.now() - t1 < 3000; await nap(25)) taken = await c.jobs.claim("j1", "hub-a", beat, "hub-c", Date.now());
  assert.equal(taken, true);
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
  assert.equal(a.get(id)?.state === "running" && hubA.jobs.leaseHeld?.(id), false);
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

// ------------------------------------------------------------------ the lease, the in-flight mark, the fence and a database that does not answer

const copyOf = (n: number): OpSpec => ({
  op: "copy", items: Array.from({ length: n }, (_, i) => ({ node: "N", path: `/f${i + 1}` })), dst: { node: "N", dir: "/dst" }, conflict: "overwrite",
});

test("postgres: a hub whose writes fail but whose reads work stops its jobs at 80% of the lease", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 500;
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
  assert.equal(await hubA.jobs.settle?.(), true); // a committed write renewed the lease
  assert.equal(hubA.jobs.leaseHeld?.(id), true);
  cut.state.writesDown = true;
  const t0 = Date.now();
  // every tick reads the table with success, which must not count as a renewal
  while (hubA.jobs.leaseHeld?.(id) !== false && Date.now() - t0 < leaseMs * 3) {
    await a.tick();
    await nap(20);
  }
  assert.equal(hubA.jobs.leaseHeld?.(id), false);
  assert.ok(Date.now() - t0 < leaseMs, "stopped before the lease ended");
  await a.tick();
  hold(); // the request that hub A had in flight ends
  await nap(100);
  assert.equal(node.calls.filter((c) => c === "delete /f3").length, 0, "hub A starts no new item");
  const v = await finish(b, id);
  assert.equal(v.state, "done");
  for (const p of ["/f1", "/f3", "/f4"]) assert.equal(node.calls.filter((c) => c === `delete ${p}`).length, 1, p);
});

test("postgres: a commit that returns late does not extend the lease", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 600;
  const cut = flaky(open());
  const hubA = await hubWith({ leaseMs, db: cut.db });
  cut.state.commitMs = 300; // the statement ran at once, the answer came 300 ms later
  const started = Date.now();
  hubA.jobs.put(row("j1", "hub-a"));
  assert.equal(await hubA.jobs.settle?.(), true);
  assert.ok(Date.now() - started >= 300);
  assert.equal(hubA.jobs.leaseHeld?.("j1"), true, "180 ms of the 480 ms are left");
  await nap(200);
  // 500 ms passed since the statement ran: the lease of the database has 100 ms left, and 80% of it is over
  assert.equal(hubA.jobs.leaseHeld?.("j1"), false);
});

test("postgres: the running mark of an item is in the database before its file work starts", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const cut = flaky(open());
  const hubA = await hubWith({ leaseMs: 5000, db: cut.db });
  const marks: string[] = [];
  let id = "";
  const node = fakeNode(async (op, p, n) => {
    if (op !== "copy" || n !== 1) return;
    const { rows } = await probe.query<{ view: string }>("SELECT view FROM filedeck.hub_jobs WHERE id = $1", [id]);
    marks.push(rows[0] ? (JSON.parse(rows[0].view) as { _p: { c: string } })._p.c : "no row");
  });
  const a = queueOf(hubA, node.target, 5000);
  cut.state.down = true; // the first write cannot reach the database
  id = a.create(copyOf(2)).id;
  await nap(600);
  assert.deepEqual(node.calls, [], "no file work while the mark is unconfirmed");
  cut.state.down = false;
  await until(() => marks.length > 0, "item 1 starts");
  assert.ok(marks[0]?.startsWith("r"), `item 1 was marked running when its file work started: ${marks[0]}`);
  await finish(a, id);
  assert.equal(marks.length, 2);
  assert.equal(marks[1]?.startsWith("dr"), true, `item 2: ${marks[1]}`);
});

test("postgres: an owner that dies right after the running mark leaves an item that the new owner does not copy again", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 300;
  const node = fakeNode((op, p, n) => (op === "copy" && p === "/f1" && n === 1 ? new Promise<void>(() => undefined) : undefined)); // never answers
  const hubA = await hubWith({ leaseMs });
  const hubB = await hubWith({ leaseMs });
  const a = queueOf(hubA, node.target, leaseMs);
  const b = queueOf(hubB, node.target, leaseMs);
  const id = a.create(copyOf(2)).id;
  await until(() => node.calls.includes("copy /f1"), "item 1 in flight");
  // hub A dies here: no tick, no release
  await nap(leaseMs + 100);
  await finish(b, id);
  assert.equal(node.calls.filter((c) => c === "copy /f1").length, 1, "item 1 was not copied twice");
  assert.equal(node.calls.filter((c) => c === "copy /f2").length, 1);
  assert.equal(b.get(id)?.items?.[0]?.state, "failed"); // the destination may be half written: reported, not repeated
});

test("postgres: writes queued before the fence closed wait for it to open", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const gate = { open: true, allowsWrites() { return this.open; } };
  const a = await hubWith({ leaseMs: 5000, gate, flushMs: 150 });
  const state = async () => (await probe.query<{ id: string; cancel: number }>("SELECT id, cancel FROM filedeck.hub_jobs ORDER BY id")).rows;
  a.jobs.put(row("j1", "hub-a"));
  await a.jobs.settle?.();
  assert.equal(a.jobs.put(row("j2", "hub-a")), true); // queued
  assert.equal(a.jobs.setCancel("j1", "ops"), true); // queued
  gate.open = false; // the fence closes before the flush timer fires
  await nap(400); // the timer fired and found a closed gate
  assert.equal(await a.jobs.settle?.(), false);
  assert.deepEqual(await state(), [{ id: "j1", cancel: 0 }], "nothing reached the database");
  assert.equal(a.jobs.get("j2", "ops")?.id, "j2", "the copy keeps the write");
  // a refresh does not flush it either
  await a.jobs.refresh?.();
  assert.deepEqual(await state(), [{ id: "j1", cancel: 0 }]);
  gate.open = true;
  assert.equal(await a.jobs.settle?.(), true);
  assert.deepEqual(await state(), [{ id: "j1", cancel: 1 }, { id: "j2", cancel: 0 }]);
});

test("postgres: a dropped write is logged although a retry message came a moment before", { skip }, async () => {
  await postgres.reset();
  const messages: string[] = [];
  const cut = flaky(open());
  const a = await hubWith({ leaseMs: 5000, db: cut.db, log: (m) => messages.push(m) });
  cut.state.down = true;
  a.jobs.put(row("j1", "hub-a"));
  assert.equal(await a.jobs.settle?.(), false);
  cut.state.down = false;
  // a state that the database refuses for good (a text that holds a NUL byte)
  a.jobs.put({ ...row("j2", "hub-a"), title: "bad\0title" });
  await a.jobs.settle?.();
  assert.ok(messages.some((m) => /tried again/.test(m)));
  assert.ok(messages.some((m) => /dropped/.test(m)), messages.join("\n"));
});

test("postgres: a stale owner cannot bring back a row that was pruned", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const a = await hubWith({ leaseMs: 5000 });
  a.jobs.put(row("j1", "hub-a"));
  await a.jobs.settle?.();
  await probe.query("DELETE FROM filedeck.hub_jobs WHERE id = 'j1'"); // another hub finished the job and pruned it
  a.jobs.beatAll("hub-a", [{ id: "j1", view: "{}" }], Date.now());
  assert.equal(await a.jobs.settle?.(), true);
  assert.equal((await probe.query("SELECT id FROM filedeck.hub_jobs")).rows.length, 0);
});

test("postgres: a database that does not answer does not hold the routes or the tick", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 500;
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode((_o, p, n) => (p === "/f2" && n === 1 ? held : undefined));
  const cut = flaky(open());
  const hubA = await hubWith({ leaseMs, db: cut.db, queryMs: 20_000 });
  const cold = flaky(open());
  cold.state.hang = true; // this hub never reads the table
  const hubC = await hubWith({ leaseMs, db: cold.db, queryMs: 20_000 }); // never loaded the table
  const app = new Hono();
  const queue = registerOps(app, new Map([["N", node.target]]), () => false, { store: hubA.jobs, leaseMs, tickMs: 3_600_000 });
  const coldApp = new Hono();
  registerOps(coldApp, new Map([["N", node.target]]), () => false, { store: hubC.jobs, leaseMs, tickMs: 3_600_000 });
  const id = queue.create(rm(4)).id;
  await until(() => node.calls.includes("delete /f2"), "item 2 in flight");
  await queue.tick();
  assert.equal(await hubA.jobs.settle?.(), true);
  cut.state.hang = true;
  // the routes answer within the limit of the route, from the copy that the hub holds
  let t0 = Date.now();
  const list = await app.request("/api/ops/jobs");
  assert.equal(list.status, 200);
  assert.deepEqual(((await list.json()) as { jobs: OpView[] }).jobs.map((j) => j.id), [id]);
  assert.ok(Date.now() - t0 < 5000, `the list took ${Date.now() - t0} ms`);
  t0 = Date.now();
  assert.equal((await app.request(`/api/ops/jobs/${id}`)).status, 200);
  assert.ok(Date.now() - t0 < 5000);
  // a hub with no copy answers 503, which the client may try again
  t0 = Date.now();
  const busy = await coldApp.request("/api/ops/jobs");
  assert.equal(busy.status, 503);
  assert.ok(busy.headers.get("retry-after"));
  assert.ok(Date.now() - t0 < 5000);
  // the tick waits for the database, and the next tick still ends the jobs of a hub that cannot renew its lease
  const first = queue.tick();
  await nap(leaseMs * 0.8 + 100);
  void queue.tick();
  hold();
  await nap(150);
  assert.equal(hubA.jobs.leaseHeld?.(id), false);
  assert.equal(node.calls.filter((c) => c === "delete /f3").length, 0, "no new item after the lease stopped");
  await first; // the tick ends at its own limit
  cut.release();
  cold.release();
  cut.state.hang = false;
  cold.state.hang = false;
});

test("postgres: an account never reads a job of another account through the other hub", { skip }, async () => {
  await postgres.reset();
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode((_o, p) => (p === "/f1" ? held : undefined));
  const hubA = await hubWith({ leaseMs: 30_000 });
  const hubB = await hubWith({ leaseMs: 30_000 });
  const mk = (hub: Hub) => {
    const app = new Hono();
    return { app, queue: registerOps(app, new Map([["N", node.target]]), () => false, { store: hub.jobs, leaseMs: 30_000, tickMs: 3_600_000 }) };
  };
  const a = mk(hubA);
  const b = mk(hubB);
  const alice: Identity = { kind: "sys", name: "alice", admin: false, epoch: 1 };
  const bob: Identity = { kind: "sys", name: "bob", admin: false, epoch: 1 };
  const id = runAs(alice, () => a.queue.create(rm(2), alice)).id;
  await hubA.jobs.settle?.();
  const get = (who: Identity, path: string, method = "GET") => runAs(who, async () => b.app.request(path, { method }));
  assert.equal((await get(alice, `/api/ops/jobs/${id}`)).status, 200);
  for (const [path, method] of [[`/api/ops/jobs/${id}`, "GET"], [`/api/ops/jobs/${id}/cancel`, "POST"], [`/api/ops/jobs/${id}/pause`, "POST"]] as const) {
    assert.equal((await get(bob, path, method)).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(((await (await get(bob, "/api/ops/jobs")).json()) as { jobs: OpView[] }).jobs, []);
  assert.equal((await (await get(alice, "/api/ops/jobs")).json() as { jobs: OpView[] }).jobs.length, 1);
  hold();
  await finish(a.queue, id);
});

test("postgres: a job made after the hub was idle for more than 80% of the lease runs and reaches the agent", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 1000;
  const node = fakeNode();
  const hub = await hubWith({ leaseMs });
  const queue = queueOf(hub, node.target, leaseMs);
  await nap(leaseMs * 0.9); // no live row: no lease to renew
  const id = queue.create(rm(2)).id;
  await until(() => node.calls.includes("delete /f1"), "the first agent call", 5000);
  assert.equal((await finish(queue, id)).state, "done");
  assert.deepEqual(node.calls.filter((c) => c.startsWith("delete")), ["delete /f1", "delete /f2"]);
  assert.equal(hub.jobs.leaseHeld?.(id), true);
});

test("postgres: a rejected write of one job stops that job while another job of the hub renews", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const hub = await hubWith({ leaseMs: 5000 });
  hub.jobs.put(row("j1", "hub-a"));
  hub.jobs.put(row("j2", "hub-a"));
  assert.equal(await hub.jobs.settle?.(), true);
  await probe.query("UPDATE filedeck.hub_jobs SET owner = 'hub-b', fence = fence + 1 WHERE id = 'j1'"); // a peer took j1
  assert.equal(hub.jobs.leaseHeld?.("j1"), true, "the hub has not written yet");
  hub.jobs.beatAll("hub-a", [{ id: "j1", view: "{}" }, { id: "j2", view: "{}" }], Date.now());
  assert.equal(await hub.jobs.settle?.(), true, "the settle succeeds: nothing is left to write");
  assert.equal(hub.jobs.leaseHeld?.("j1"), false, "the write that changed no row shows that j1 is not ours");
  assert.equal(hub.jobs.leaseHeld?.("j2"), true, "the committed write of j2 renewed j2 only");
  assert.equal(hub.jobs.get("j1", "ops")?.owner !== "hub-a", true);
});

test("postgres: the queue refuses the item of a job whose write was rejected, and runs the other job", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const leaseMs = 5000;
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode((_o, p, n) => (p.endsWith("1") && n === 1 ? held : undefined));
  const cut = flaky(open());
  const hub = await hubWith({ leaseMs, db: cut.db });
  const queue = queueOf(hub, node.target, leaseMs);
  // a copy marks each item as running in the database first, and that write is where the rejection shows
  const two = (c: string): OpSpec => ({ op: "copy", items: [1, 2].map((i) => ({ node: "N", path: `/${c}${i}` })), dst: { node: "N", dir: "/dst" }, conflict: "overwrite" });
  const one = queue.create(two("a")).id;
  const other = queue.create(two("b")).id;
  await until(() => node.calls.includes("copy /a1") && node.calls.includes("copy /b1"), "both jobs in flight");
  await hub.jobs.settle?.();
  cut.state.readsDown = true; // the copy still shows the job as ours
  await probe.query("UPDATE filedeck.hub_jobs SET owner = 'hub-b', fence = fence + 1 WHERE id = $1", [one]); // a peer took it
  hold();
  await until(() => node.calls.includes("copy /b2"), "the other job goes on", 5000);
  assert.equal(node.calls.includes("copy /a2"), false, "the job of the peer does not run on this hub");
  cut.state.readsDown = false;
  assert.equal(hub.jobs.leaseHeld?.(one), false);
  assert.equal(hub.jobs.leaseHeld?.(other), true);
});

test("postgres: a closed fence does not skip the check of the lease on the tick", { skip }, async () => {
  await postgres.reset();
  const leaseMs = 400;
  const gate = { open: true, allowsWrites() { return this.open; } };
  const signals: AbortSignal[] = [];
  let hold!: () => void;
  const held = new Promise<void>((r) => (hold = r));
  const node = fakeNode();
  const target = {
    async fetch(rest: string, init?: RequestInit) {
      if (init?.signal) signals.push(init.signal);
      const response = await node.target.fetch(rest, init);
      if (rest.includes("delete") && node.calls.length === 1) await held;
      return response;
    },
  };
  const hub = await hubWith({ leaseMs, gate });
  const queue = queueOf(hub, target, leaseMs);
  queue.create(rm(3));
  await until(() => node.calls.length === 1, "item 1 in flight");
  await hub.jobs.settle?.();
  gate.open = false; // the fence closes: no write renews the lease
  await nap(leaseMs * 0.8 + 80);
  await queue.tick();
  assert.ok(signals.length > 0 && signals.every((s) => s.aborted), "the tick stopped the job although the gate was closed");
  hold();
});

test("postgres: a finished job that a peer pruned is not brought back by a late write", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const a = await hubWith({ leaseMs: 5000 });
  a.jobs.put(row("j1", "hub-a"));
  await a.jobs.settle?.();
  await probe.query("DELETE FROM filedeck.hub_jobs WHERE id = 'j1'"); // a peer pruned it
  await a.jobs.refresh?.();
  assert.equal(a.jobs.get("j1", "ops"), undefined);
  assert.equal(a.jobs.put({ ...row("j1", "hub-a"), state: "done", finished_at: Date.now(), params: "" }), true);
  assert.equal(await a.jobs.settle?.(), true);
  assert.equal((await probe.query("SELECT id FROM filedeck.hub_jobs")).rows.length, 0);
  assert.equal(a.jobs.get("j1", "ops"), undefined);
  // a job that this hub makes is still inserted, also when it is already finished by the first write
  assert.equal(a.jobs.put({ ...row("j2", "hub-a"), state: "done", finished_at: Date.now(), params: "" }), true);
  await a.jobs.settle?.();
  assert.deepEqual((await probe.query("SELECT id FROM filedeck.hub_jobs")).rows, [{ id: "j2" }]);
});

/** A database whose next read of the jobs table takes its snapshot now and answers only when `release` runs. */
function slowRead(db: PostgresDatabase) {
  const state: { snapshot?: Promise<unknown>; release?: () => void; armed: boolean } = { armed: false };
  const wrapped: PostgresDatabase = {
    ...db,
    query: (async (sql: string, values?: unknown[], limits?: PostgresCallLimits) => {
      if (!state.armed || !/^\s*SELECT/i.test(sql) || !/FROM filedeck\.hub_jobs\s*$/.test(sql.trim())) return db.query(sql, values, limits);
      state.armed = false;
      const result = await db.query(sql, values, limits); // the snapshot is taken here
      await new Promise<void>((resolve) => { state.release = resolve; });
      return result;
    }) as PostgresDatabase["query"],
    transaction: (run, signal, limits) => db.transaction(run, signal, limits),
    close: () => db.close(),
  };
  return { db: wrapped, state };
}

test("postgres: a job that is made while a read runs and finishes before the next tick ends done, not running", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const slow = slowRead(open());
  const a = await hubWith({ leaseMs: 5000, db: slow.db });
  slow.state.armed = true;
  const reading = a.jobs.refresh?.(); // the read starts before the job exists
  await until(() => slow.state.release !== undefined, "the read to start");
  a.jobs.put(row("j1", "hub-a"));
  assert.equal(await a.jobs.settle?.(), true); // the insert commits while the read waits
  slow.state.release!();
  await reading;
  // the job finishes before the next tick saves it again
  assert.equal(a.jobs.put({ ...row("j1", "hub-a"), state: "done", finished_at: Date.now(), params: "" }), true);
  assert.equal(await a.jobs.settle?.(), true);
  assert.deepEqual((await probe.query("SELECT state, owner FROM filedeck.hub_jobs WHERE id = 'j1'")).rows, [{ state: "done", owner: "hub-a" }]);
});

test("postgres: a finished job whose row a peer pruned is not brought back, also after a read that began later", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const a = await hubWith({ leaseMs: 5000 });
  a.jobs.put(row("j1", "hub-a"));
  await a.jobs.settle?.();
  await nap(5);
  await probe.query("DELETE FROM filedeck.hub_jobs WHERE id = 'j1'"); // a peer pruned the row
  await a.jobs.refresh?.(); // the read began after the insert committed: the row is gone, not late
  assert.equal(a.jobs.put({ ...row("j1", "hub-a"), state: "done", finished_at: Date.now(), params: "" }), true);
  assert.equal(await a.jobs.settle?.(), true);
  assert.equal((await probe.query("SELECT id FROM filedeck.hub_jobs")).rows.length, 0);
});

test("postgres: the lease clock of a job that left the copy is dropped", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const a = await hubWith({ leaseMs: 5000 });
  const clock = (a.jobs as unknown as { renewedAt: Map<string, number> }).renewedAt;
  a.jobs.put(row("j1", "hub-a"));
  a.jobs.put(row("j2", "hub-a"));
  await a.jobs.settle?.();
  assert.deepEqual([...clock.keys()].sort(), ["j1", "j2"]);
  // a peer took j1 and finished it, and pruned j2
  await probe.query("UPDATE filedeck.hub_jobs SET owner = 'hub-b', state = 'done', finished_at = $1 WHERE id = 'j1'", [Date.now()]);
  await probe.query("DELETE FROM filedeck.hub_jobs WHERE id = 'j2'");
  await nap(5);
  await a.jobs.refresh?.();
  assert.deepEqual([...clock.keys()], []);
  // prune clears the entry of a row that it drops too
  a.jobs.put(row("j3", "hub-a"));
  await a.jobs.settle?.();
  (a.jobs as unknown as { rows: Map<string, { finished_at: number | null }> }).rows.get("j3")!.finished_at = 1; // as a peer showed it
  a.jobs.prune("ops", 0, Date.now());
  assert.deepEqual([...clock.keys()], []);
});

test("postgres: a stale owner clears no request and releases no row", { skip }, async () => {
  await postgres.reset();
  const probe = open();
  const a = await hubWith({ leaseMs: 5000 });
  const b = await hubWith({ leaseMs: 5000 });
  a.jobs.put(row("j1", "hub-a"));
  await a.jobs.settle?.();
  await b.jobs.refresh?.();
  assert.equal(b.jobs.setFlag("j1", "ops", 2), true);
  await b.jobs.settle?.();
  await a.jobs.refresh?.();
  assert.deepEqual(a.jobs.flagged("hub-a").map((f) => ({ ...f })), [{ id: "j1", cancel: 2 }]);
  await probe.query("UPDATE filedeck.hub_jobs SET owner = 'hub-c', fence = fence + 1, lease_until = lease_until + 100000 WHERE id = 'j1'");
  const before = (await probe.query("SELECT cancel, beat, lease_until, owner FROM filedeck.hub_jobs")).rows;
  a.jobs.clearFlag("j1", 2); // hub A has not learned yet that hub C owns the row
  a.jobs.release("hub-a");
  assert.equal(await a.jobs.settle?.(), true);
  assert.deepEqual((await probe.query("SELECT cancel, beat, lease_until, owner FROM filedeck.hub_jobs")).rows, before);
});
