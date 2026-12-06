import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Identity } from "../src/auth/identity.ts";
import type { HubJobStore } from "../src/hub-store/jobs.ts";
import type { HubPushStore } from "../src/hub-store/push.ts";
import { JobStore, type JobRow } from "../src/job-store.ts";
import type { Target } from "../src/hub.ts";
import { OpQueue, type OpSpec, type OpView } from "../src/ops-queue.ts";
import { PushStore } from "../src/push/store.ts";
import { PushWatch, type SourcedJob } from "../src/push/watch.ts";

/** One hub's handle on the shared job and push state. Two handles on one backend are two hubs. */
export interface Hub {
  jobs: HubJobStore;
  push: HubPushStore;
}

export interface Backend {
  name: string;
  /** Open a hub. `leaseMs` is how long a silent owner keeps its jobs. */
  hub(leaseMs: number): Promise<Hub>;
  /** Start from empty tables. */
  reset(): Promise<void>;
  dispose(): Promise<void>;
}

export const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Write each hub's queued changes, then read the shared state again (a file store has nothing to do). */
export async function sync(...stores: HubJobStore[]): Promise<void> {
  for (const s of stores) await s.settle?.();
  for (const s of stores) await s.refresh?.();
}

export function sqliteBackend(): Backend {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-hub-jobs-"));
  const opened: { jobs: JobStore; push: PushStore }[] = [];
  return {
    name: "sqlite",
    async hub() {
      const hub = { jobs: new JobStore(path.join(dir, "jobs.sqlite")), push: new PushStore(path.join(dir, "push.sqlite")) };
      opened.push(hub);
      return hub;
    },
    async reset() {
      for (const h of opened.splice(0)) {
        h.jobs.close();
        h.push.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
      dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-hub-jobs-"));
    },
    async dispose() {
      await this.reset();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const row = (id: string, owner: string, extra: Partial<JobRow> = {}): Omit<JobRow, "cancel"> => ({
  id, scope: "ops", kind: "ops", title: `Job ${id}`, params: "{}", view: JSON.stringify({ id, state: "running" }), state: "running",
  owner, beat: Date.now(), created_at: Date.now(), finished_at: null, ...extra,
});

/** The contract of the job store. Both backends must pass it. */
export function jobStoreContract(b: Backend) {
  const name = (s: string) => `${b.name}: ${s}`;

  test(name("job state written by one hub is read through the other"), async () => {
    await b.reset();
    const a = await b.hub(10_000);
    const c = await b.hub(10_000);
    a.jobs.put(row("j1", "hub-a"));
    await sync(a.jobs, c.jobs);
    assert.equal(c.jobs.get("j1", "ops")?.title, "Job j1");
    assert.deepEqual(c.jobs.list("ops").map((r) => r.id), ["j1"]);
    assert.equal(c.jobs.liveCount("ops"), 1);
    a.jobs.put(row("j1", "hub-a", { state: "done", finished_at: Date.now(), params: "" }));
    await sync(a.jobs, c.jobs);
    assert.equal(c.jobs.get("j1", "ops")?.state, "done");
    assert.equal(c.jobs.liveCount("ops"), 0);
  });

  test(name("a hub that does not own a job cannot write it"), async () => {
    await b.reset();
    const a = await b.hub(10_000);
    const c = await b.hub(10_000);
    assert.equal(a.jobs.put(row("j1", "hub-a")), true);
    await sync(a.jobs, c.jobs);
    assert.equal(c.jobs.put(row("j1", "hub-c", { title: "stolen" })), false);
    await sync(a.jobs, c.jobs);
    assert.equal(a.jobs.get("j1", "ops")?.title, "Job j1");
    assert.deepEqual(a.jobs.beatAll("hub-c", [{ id: "j1", view: "{}" }], Date.now()), ["j1"]);
  });

  test(name("a live lease cannot be taken, an expired one goes to exactly one of three hubs"), async () => {
    await b.reset();
    const leaseMs = 120;
    const hubs = [await b.hub(leaseMs), await b.hub(leaseMs), await b.hub(leaseMs)];
    const beat = Date.now();
    hubs[0]!.jobs.put(row("j1", "hub-a", { beat }));
    hubs[0]!.jobs.put(row("j2", "hub-a", { beat }));
    await sync(...hubs.map((h) => h.jobs));
    // the lease is live: nothing is an orphan
    assert.deepEqual(hubs[1]!.jobs.orphans("ops", "hub-b", Date.now() - leaseMs).map((r) => r.id), []);
    await nap(leaseMs + 80);
    await sync(...hubs.map((h) => h.jobs));
    for (const id of ["j1", "j2"]) {
      const results = await Promise.all(hubs.slice(1).map((h, i) => h.jobs.claim(id, "hub-a", beat, `hub-${i + 1}`, Date.now())));
      assert.equal(results.filter(Boolean).length, 1, `${id} goes to one hub`);
    }
    await sync(...hubs.map((h) => h.jobs));
    const owners = new Set(hubs[0]!.jobs.list("ops").map((r) => r.owner));
    assert.ok(![...owners].includes("hub-a"));
  });

  test(name("a stale owner changes nothing after another hub took the job"), async () => {
    await b.reset();
    const leaseMs = 250;
    const a = await b.hub(leaseMs);
    const c = await b.hub(leaseMs);
    const beat = Date.now();
    a.jobs.put(row("j1", "hub-a", { beat }));
    await sync(a.jobs, c.jobs);
    await nap(leaseMs + 60);
    await sync(a.jobs, c.jobs);
    assert.equal(await c.jobs.claim("j1", "hub-a", beat, "hub-c", Date.now()), true);
    // the old owner heartbeats and writes before it learns that it lost the job
    a.jobs.beatAll("hub-a", [{ id: "j1", view: JSON.stringify({ from: "a" }) }], Date.now());
    a.jobs.put(row("j1", "hub-a", { view: JSON.stringify({ from: "a" }) }));
    await sync(a.jobs, c.jobs);
    assert.equal(JSON.parse(c.jobs.get("j1", "ops")!.view).from, undefined);
    assert.equal(a.jobs.get("j1", "ops")?.owner, "hub-c");
    assert.deepEqual(a.jobs.beatAll("hub-a", [{ id: "j1", view: "{}" }], Date.now()), ["j1"]);
    // the new owner writes
    assert.equal(c.jobs.put(row("j1", "hub-c", { state: "done", finished_at: Date.now() })), true);
    await sync(a.jobs, c.jobs);
    assert.equal(a.jobs.get("j1", "ops")?.state, "done");
  });

  test(name("a released job is taken at once"), async () => {
    await b.reset();
    const a = await b.hub(60_000);
    const c = await b.hub(60_000);
    const beat = Date.now();
    a.jobs.put(row("j1", "hub-a", { beat }));
    await sync(a.jobs, c.jobs);
    a.jobs.release("hub-a");
    await sync(a.jobs, c.jobs);
    const found = c.jobs.orphans("ops", "hub-c", Date.now() - 60_000);
    assert.deepEqual(found.map((r) => [r.id, r.beat]), [["j1", 0]]);
    assert.equal(await c.jobs.claim("j1", "hub-a", 0, "hub-c", Date.now()), true);
  });

  test(name("cancel, pause and resume requests reach the owner; a cancel is kept"), async () => {
    await b.reset();
    const a = await b.hub(10_000);
    const c = await b.hub(10_000);
    a.jobs.put(row("j1", "hub-a"));
    a.jobs.put(row("j2", "hub-a"));
    await sync(a.jobs, c.jobs);
    assert.equal(c.jobs.setFlag("j1", "ops", 2), true);
    assert.equal(c.jobs.flagCancel("j2", "ops"), "flagged");
    assert.equal(c.jobs.setFlag("j2", "ops", 3), false); // a pending cancel is never overwritten
    await sync(c.jobs, a.jobs);
    assert.deepEqual(a.jobs.flagged("hub-a").map((f) => ({ ...f })), [{ id: "j1", cancel: 2 }]);
    assert.deepEqual(a.jobs.canceled("hub-a"), ["j2"]);
    a.jobs.clearFlag("j1", 2);
    await sync(a.jobs, c.jobs);
    assert.deepEqual(c.jobs.flagged("hub-a").length, 0);
    assert.equal(c.jobs.flagCancel("missing", "ops"), "ended");
  });

  test(name("delete, prune and the size of the stored specs are shared"), async () => {
    await b.reset();
    const a = await b.hub(10_000);
    const c = await b.hub(10_000);
    const now = Date.now();
    for (let i = 1; i <= 5; i++) a.jobs.put(row(`d${i}`, "hub-a", { state: "done", finished_at: now - i * 1000, params: null }));
    a.jobs.put(row("live", "hub-a", { params: "x".repeat(100) }));
    await sync(a.jobs, c.jobs);
    assert.equal(c.jobs.paramsBytes("ops"), 100);
    c.jobs.delete("d5", "ops");
    c.jobs.prune("ops", 2, now);
    await sync(c.jobs, a.jobs);
    assert.deepEqual(a.jobs.list("ops").map((r) => r.id).sort(), ["d1", "d2", "live"]);
  });
}

// ------------------------------------------------------------------ operations queue on two hubs

/** A fake node that counts calls. `hook` may return a promise to hold a call. */
export function fakeNode(hook?: (op: string, p: string, n: number) => Promise<void> | void) {
  const calls: string[] = [];
  const seen = new Map<string, number>();
  const target: Target = {
    async fetch(rest, init) {
      const u = new URL("http://x" + rest);
      if (u.pathname === "/api/fs/stat") {
        const p = u.searchParams.get("path")!;
        return p.startsWith("/dst/") ? new Response("{}", { status: 404 }) : Response.json({ type: "file", size: 10 });
      }
      const body = JSON.parse((init?.body as string) ?? "{}") as { paths?: string[]; from?: string[]; path?: string };
      const target = body.paths?.[0] ?? body.from?.[0] ?? body.path ?? "";
      const key = u.pathname.split("/").pop() + " " + target;
      calls.push(key);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      await hook?.(u.pathname.split("/").pop()!, target, n);
      return Response.json({ ok: true });
    },
  };
  return { target, calls };
}

export const rm = (n: number): OpSpec => ({ op: "delete", items: Array.from({ length: n }, (_, i) => ({ node: "N", path: `/f${i + 1}` })) });
const finished = (v: OpView) => ["done", "failed", "canceled"].includes(v.state);

export const queueOf = (hub: Hub, node: Target, leaseMs: number) =>
  new OpQueue({ agents: new Map([["N", node]]), isSource: () => false, shared: { store: hub.jobs, leaseMs, tickMs: 3_600_000 } });

/** Tick until the job ends on this hub. */
export async function finish(q: OpQueue, id: string, ms = 30_000): Promise<OpView> {
  for (const t0 = Date.now(); !finished(q.get(id)!); ) {
    if (Date.now() - t0 > ms) assert.fail(`timeout: ${JSON.stringify(q.get(id))}`);
    await q.tick();
    await nap(15);
  }
  return q.get(id)!;
}

export async function until(f: () => boolean, what: string, ms = 30_000) {
  for (const t0 = Date.now(); !f(); await nap(10)) if (Date.now() - t0 > ms) assert.fail(`timeout: ${what}`);
}

/** The queue of a hub that dies stops where it is, with no release. Its lease runs out. */
export function queueContract(b: Backend) {
  const name = (s: string) => `${b.name}: ${s}`;

  test(name("a job whose owner died is taken over by the live hub, which skips the items that were done"), async () => {
    await b.reset();
    const leaseMs = 150;
    let hold!: () => void;
    const held = new Promise<void>((r) => (hold = r));
    const node = fakeNode((_o, p, n) => (p === "/f3" && n === 1 ? held : undefined));
    const hubA = await b.hub(leaseMs);
    const hubB = await b.hub(leaseMs);
    const a = queueOf(hubA, node.target, leaseMs);
    const q = queueOf(hubB, node.target, leaseMs);
    const id = a.create(rm(5)).id;
    await until(() => node.calls.includes("delete /f3"), "item 3 in flight");
    await a.tick(); // writes the progress
    await hubA.jobs.settle?.();
    // hub A hangs on item 3 and never beats again
    await nap(leaseMs + 100);
    const v = await finish(q, id);
    assert.equal(v.state, "done");
    assert.deepEqual(v.counts, { total: 5, done: 5, skipped: 0, failed: 0 });
    assert.equal(node.calls.filter((c) => c === "delete /f1").length, 1);
    assert.equal(node.calls.filter((c) => c === "delete /f2").length, 1);
    assert.equal(node.calls.filter((c) => c === "delete /f5").length, 1);
    // an idempotent delete in flight is retried, and only that one
    assert.equal(node.calls.filter((c) => c === "delete /f3").length, 2);
    // the old owner learns that the job is not its own and sends nothing more
    await a.tick();
    hold();
    await nap(80);
    assert.equal(node.calls.filter((c) => c === "delete /f4").length, 1);
    assert.equal(node.calls.filter((c) => c === "delete /f5").length, 1);
    assert.equal(a.get(id)!.state, "done");
  });

  test(name("a copy in flight when the owner died is failed, never sent again"), async () => {
    await b.reset();
    const leaseMs = 150;
    let hold!: () => void;
    const held = new Promise<void>((r) => (hold = r));
    const node = fakeNode((o, p, n) => (o === "copy" && p === "/s2" && n === 1 ? held : undefined));
    const a = queueOf(await b.hub(leaseMs), node.target, leaseMs);
    const q = queueOf(await b.hub(leaseMs), node.target, leaseMs);
    const id = a.create({ op: "copy", items: ["/s1", "/s2", "/s3"].map((p) => ({ node: "N", path: p })), dst: { node: "N", dir: "/dst" }, conflict: "overwrite" }).id;
    await until(() => node.calls.includes("copy /s2"), "copy 2 in flight");
    await a.tick();
    await nap(leaseMs + 100);
    const v = await finish(q, id);
    assert.deepEqual(v.items!.map((i) => i.state), ["done", "failed", "done"]);
    assert.match(v.items![1]!.error!, /Interrupted by a restart; the destination may be incomplete/);
    assert.equal(node.calls.filter((c) => c === "copy /s2").length, 1);
    hold();
  });

  test(name("two hubs that tick together adopt each orphan once"), async () => {
    await b.reset();
    const leaseMs = 500;
    const node = fakeNode();
    const hubA = await b.hub(leaseMs);
    const a = queueOf(hubA, node.target, leaseMs);
    // A makes six jobs and stops them at once, as a hard failure does (no release)
    const ids = Array.from({ length: 6 }, (_, i) => {
      const id = a.create({ op: "delete", items: [{ node: "N", path: `/job${i}/a` }, { node: "N", path: `/job${i}/b` }] }).id;
      a.pause(id);
      return id;
    });
    await a.tick();
    await hubA.jobs.settle?.();
    await nap(leaseMs + 150);
    const x = queueOf(await b.hub(leaseMs), node.target, leaseMs);
    const y = queueOf(await b.hub(leaseMs), node.target, leaseMs);
    for (let round = 0; round < 3; round++) await Promise.all([x.tick(), y.tick()]);
    for (const q of [x, y]) for (const id of ids) q.resume(id);
    for (let round = 0; round < 40 && node.calls.length < 12; round++) {
      await Promise.all([x.tick(), y.tick()]);
      await nap(15);
    }
    await Promise.all([x.tick(), y.tick()]);
    await nap(50);
    // every item was sent once: no job ran on two hubs
    assert.deepEqual(node.calls.length, 12, JSON.stringify(node.calls));
    assert.equal(new Set(node.calls).size, 12);
  });

  test(name("a job started on one hub shows its progress and output through the other, which can cancel it"), async () => {
    await b.reset();
    let hold!: () => void;
    const held = new Promise<void>((r) => (hold = r));
    const node = fakeNode((_o, p) => (p === "/f1" ? held : undefined));
    const hubA = await b.hub(60_000);
    const hubB = await b.hub(60_000);
    const a = queueOf(hubA, node.target, 60_000);
    const q = queueOf(hubB, node.target, 60_000);
    const id = a.create(rm(3)).id;
    await a.tick();
    await sync(hubA.jobs, hubB.jobs);
    assert.equal(q.get(id)!.items!.length, 3);
    assert.deepEqual(q.list().map((j) => j.id), [id]);
    q.cancel(id);
    await q.tick();
    await a.tick();
    hold();
    await finish(a, id);
    await a.tick();
    await sync(hubA.jobs, hubB.jobs);
    assert.equal(q.get(id)!.state, "canceled");
  });
}

// ------------------------------------------------------------------ push on two hubs

const alice: Identity = { kind: "sys", name: "alice", admin: false, epoch: 1 };
const H = 3600_000;

export const watchOf = (push: HubPushStore, sent: string[], jobs: SourcedJob[], status = 201) =>
  new PushWatch({
    store: push, subject: "https://example.test", signIn: false, identityOf: () => alice,
    listJobs: async () => jobs,
    send: async (x) => {
      sent.push(x.endpoint);
      await nap(30); // a send takes a moment: the other hub is in its pass at the same time
      return status;
    },
    log: () => undefined,
  });

export function pushContract(b: Backend) {
  const name = (s: string) => `${b.name}: ${s}`;
  const sub = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/e${n}`, p256dh: "p", auth: "a", owner: "", session: null });
  const ended = (id: string): SourcedJob => ({ source: "ops", id, title: `Copy ${id}`, state: "done", finishedAt: Date.now() });

  test(name("subscriptions and the key pair are shared between two hubs"), async () => {
    await b.reset();
    const a = await b.hub(1000);
    const c = await b.hub(1000);
    const [ka, kc] = await Promise.all([a.push.keys(), c.push.keys()]);
    assert.deepEqual(ka, kc);
    assert.deepEqual(await a.push.keysIfPresent(), ka);
    await a.push.add(sub(1));
    await c.push.add(sub(2));
    assert.deepEqual((await c.push.of("")).map((s) => s.endpoint), [sub(1).endpoint, sub(2).endpoint]);
    assert.deepEqual(await a.push.owners(), [""]);
    assert.equal(await c.push.remove(sub(1).endpoint, "someone else"), 0);
    assert.equal(await c.push.remove(sub(1).endpoint, ""), 1);
    assert.equal((await a.push.of("")).length, 1);
  });

  test(name("a notification is delivered once with two hubs"), async () => {
    await b.reset();
    const a = await b.hub(1000);
    const c = await b.hub(1000);
    await a.push.add(sub(1));
    const sent: string[] = [];
    const jobs = [ended("j1")];
    const wa = watchOf(a.push, sent, jobs);
    const wc = watchOf(c.push, sent, jobs);
    await Promise.all([wa.tick(), wc.tick()]);
    assert.deepEqual(sent, [sub(1).endpoint]);
    // later passes on either hub send nothing more
    await Promise.all([wa.tick(), wc.tick(), wa.tick()]);
    assert.equal(sent.length, 1);
    jobs.push(ended("j2"));
    await Promise.all([wa.tick(), wc.tick()]);
    assert.equal(sent.length, 2);
  });

  test(name("a send that failed is tried again by either hub"), async () => {
    await b.reset();
    const a = await b.hub(1000);
    const c = await b.hub(1000);
    await a.push.add(sub(1));
    const sent: string[] = [];
    const jobs = [ended("j1")];
    await watchOf(a.push, sent, jobs, 503).tick();
    assert.equal(sent.length, 1);
    await watchOf(c.push, sent, jobs, 201).tick();
    assert.equal(sent.length, 2);
    await watchOf(a.push, sent, jobs, 201).tick();
    assert.equal(sent.length, 2);
  });

  test(name("a subscription that the push service dropped is removed for both hubs"), async () => {
    await b.reset();
    const a = await b.hub(1000);
    const c = await b.hub(1000);
    await a.push.add(sub(1));
    const sent: string[] = [];
    await watchOf(c.push, sent, [ended("j1")], 410).tick();
    assert.deepEqual(await a.push.of(""), []);
  });
}

export const pushHours = H;
