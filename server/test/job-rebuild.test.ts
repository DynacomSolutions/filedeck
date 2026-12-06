import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { haveSevenZip } from "../src/sevenzip.ts";
import { JobStore, type JobRow } from "../src/job-store.ts";
import type { Jobs } from "../src/jobs.ts";
import type { SizeStore } from "../src/size-store.ts";

let tmp: string;
let n = 0;
before(() => void (tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-rebuild-")))));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const SECRET = "Tr0ub4dor&3-correct horse";

type Job = { id: string; origin?: string; state: string; createdAt: number; result?: any; error?: string };
function agent(env: Record<string, string> = {}) {
  const root = path.join(tmp, `root${n}`);
  fs.mkdirSync(path.join(root, "tree/sub"), { recursive: true });
  fs.mkdirSync(path.join(root, "ro"), { recursive: true });
  fs.writeFileSync(path.join(root, "tree/a.txt"), "12345");
  fs.writeFileSync(path.join(root, "tree/sub/b.txt"), "1234567890");
  const jobsFile = path.join(tmp, `jobs${n++}.db`);
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_JOBS_FILE: jobsFile, ...env } as never));
  return { app, root, jobsFile, close: () => (app as unknown as { close(): Promise<void> }).close() };
}
const post = (a: { app: { request: Function } }, url: string, body: unknown, headers: Record<string, string> = {}) =>
  a.app.request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }) as Promise<Response>;
async function done(a: { app: { request: Function } }, id: string): Promise<Job> {
  for (let i = 0; i < 400; i++) {
    const r = (await a.app.request(`/api/jobs/${id}`)) as Response;
    if (r.status === 200) {
      const j = (await r.json()) as Job;
      if (j.state !== "queued" && j.state !== "running") return j;
    }
    await sleep(25);
  }
  throw new Error("job did not finish");
}
/** A row left by an owner that handed over (beat 0): the agent under test adopts it on its next tick. */
function orphan(file: string, kind: string, params: unknown, id = `adopt-${n}`, origin?: string, title = "t"): JobRow {
  const createdAt = 1_000_000 + n;
  const view = { id, kind, title, state: "running", ...(origin ? { origin } : {}), progress: { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" }, createdAt };
  const row = { id, scope: "t", kind, title, params: params === null ? null : JSON.stringify(params), view: JSON.stringify(view), state: "running", owner: "dead", beat: 0, created_at: createdAt, finished_at: null };
  assert.ok(new JobStore(file).put(row));
  return { ...row, cancel: 0 };
}

test("an adopted size job runs again under the same id with the same result", async () => {
  const a = agent();
  const first = await done(a, ((await (await post(a, "/api/jobs/size", { path: "/tree" })).json()) as Job).id);
  const r = orphan(a.jobsFile, "size", { path: "/tree", fresh: true });
  const j = await done(a, r.id);
  assert.equal(j.id, r.id);
  assert.equal(j.createdAt, r.created_at);
  assert.equal(j.state, "done", j.error);
  assert.deepEqual(j.result, first.result);
  await a.close();
});

test("an adopted perms job is planned again: a path that became read-only or left the root is refused", async () => {
  const a = agent({ FILEDECK_READONLY: "/ro" });
  fs.mkdirSync(path.join(a.root, "ro/d"));
  const outside = fs.mkdtempSync(path.join(tmp, "outside-"));
  fs.symlinkSync(outside, path.join(a.root, "tree/escape"));
  fs.mkdirSync(path.join(outside, "x"));
  const ro = await done(a, orphan(a.jobsFile, "perms", { path: "/ro/d", mode: 0o755, recursive: true }, "p-ro").id);
  assert.equal(ro.state, "failed");
  assert.match(ro.error!, /read-only/);
  const out = await done(a, orphan(a.jobsFile, "perms", { path: "/tree/escape/x", mode: 0o755, recursive: true }, "p-out").id);
  assert.equal(out.state, "failed");
  const ok = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o755, recursive: true }, "p-ok").id);
  assert.equal(ok.state, "done", ok.error);
  await a.close();
});

test("an adopted recursive perms job on an ancestor of a read-only prefix is refused on restart", async () => {
  const a = agent({ FILEDECK_READONLY: "/tree/sub" });
  const j = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o755, recursive: true }, "p-anc").id);
  assert.equal(j.state, "failed");
  assert.match(j.error!, /read-only/);
  const flat = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o755, recursive: false }, "p-flat").id);
  assert.equal(flat.state, "done", flat.error);
  await a.close();
});

test("passworded compress and extract are failed as interrupted; the password is never stored", async () => {
  const a = agent();
  if (haveSevenZip()) {
    const r = await post(a, "/api/jobs/compress", { dir: "/tree", names: ["a.txt"], format: "zip", name: "pw" }, { "x-filedeck-password": Buffer.from(SECRET).toString("base64") });
    const id = ((await r.json()) as Job).id;
    await done(a, id);
    assert.equal(new JobStore(a.jobsFile).get(id, "t")!.params, null);
  }
  const c = await done(a, orphan(a.jobsFile, "compress", null, "c-pw").id);
  assert.equal(c.state, "failed");
  assert.match(c.error!, /Start it again/);
  const x = await done(a, orphan(a.jobsFile, "extract", null, "x-1").id);
  assert.equal(x.state, "failed");
  await a.close();
  for (const f of [a.jobsFile, a.jobsFile + "-wal"]) if (fs.existsSync(f)) assert.ok(!fs.readFileSync(f).includes(SECRET), f);
});

test("an adopted password-free compress runs again and produces one archive", async () => {
  const a = agent();
  const r = orphan(a.jobsFile, "compress", { dir: "/tree", names: ["a.txt", "sub"], format: "zip", name: "out", exclude: [] }, "c-1");
  const j = await done(a, r.id);
  assert.equal(j.state, "done", j.error);
  assert.deepEqual(fs.readdirSync(path.join(a.root, "tree")).filter((f) => f.startsWith("out") || f.startsWith(".filedeck")), ["out.zip"]);
  await a.close();
});

test("an adopted compress into a volume that became read-only is refused", async () => {
  const a = agent({ FILEDECK_READONLY: "/tree" });
  const j = await done(a, orphan(a.jobsFile, "compress", { dir: "/tree", names: ["a.txt"], format: "zip", exclude: [] }, "c-ro").id);
  assert.equal(j.state, "failed");
  assert.match(j.error!, /read-only/);
  await a.close();
});

test("a size request attaches to a live job only the shared store shows", async () => {
  const a = agent();
  const row = orphan(a.jobsFile, "size", { path: "/tree", fresh: true }, "foreign-1");
  new JobStore(a.jobsFile).put({ ...row, beat: Date.now() }); // fresh heartbeat: still owned by the other pod
  const j = (await (await post(a, "/api/jobs/size", { path: "/tree" })).json()) as Job;
  assert.equal(j.id, "foreign-1");
  await a.close();
});

test("an adopted ancestor size walk waits for its adopted descendant", { timeout: 10000 }, async (t) => {
  const a = agent();
  t.after(() => a.close());
  const sizes = (a.app as unknown as { sizes: SizeStore }).sizes;
  const childWalking = gate();
  const ancestorWaiting = gate();
  const finishChild = gate();
  const walked: string[] = [];
  let ancestorAcquired = false;
  const lock = sizes.lock.bind(sizes);
  t.mock.method(sizes, "lock", async (...args: Parameters<typeof lock>) => {
    if (args[0] !== "/tree") return lock(...args);
    await childWalking.promise;
    const pending = lock(...args).then((release) => {
      ancestorAcquired = true;
      return release;
    });
    ancestorWaiting.resolve();
    return pending;
  });
  const scanRead = sizes.scanRead.bind(sizes);
  t.mock.method(sizes, "scanRead", async (...args: Parameters<typeof scanRead>) => {
    walked.push(args[0]);
    if (args[0] === "/tree/sub") {
      childWalking.resolve();
      await finishChild.promise;
    }
    return scanRead(...args);
  });
  orphan(a.jobsFile, "size", { path: "/tree/sub", fresh: true }, "adopt-desc");
  orphan(a.jobsFile, "size", { path: "/tree", fresh: true }, "adopt-anc");
  let adoptionTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The adoption timer is unreferenced. Keep the process alive until the gate opens.
    const adoptionTimeout = new Promise<never>((_, reject) => {
      adoptionTimer = setTimeout(() => reject(new Error("adopted walks did not reach the lock gate")), 5000);
    });
    await Promise.race([ancestorWaiting.promise, adoptionTimeout]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(ancestorAcquired, false);
    assert.deepEqual(walked, ["/tree/sub"]);
    assert.equal((a.app as unknown as { jobs: Jobs }).jobs.get("adopt-anc")?.state, "queued");
  } finally {
    clearTimeout(adoptionTimer);
    finishChild.resolve();
  }
  const [child, ancestor] = await Promise.all([done(a, "adopt-desc"), done(a, "adopt-anc")]);
  assert.equal(child.state, "done", child.error);
  assert.equal(ancestor.state, "done", ancestor.error);
  assert.deepEqual(walked, ["/tree/sub", "/tree"]);
});

test("an adopted du job without a rescan reads nothing the first run already stored", async () => {
  const a = agent();
  await done(a, ((await (await post(a, "/api/jobs/size", { path: "/tree" })).json()) as Job).id);
  const cached = await done(a, orphan(a.jobsFile, "du", { path: "/tree", fresh: false }, "adopt-du-cached").id);
  assert.equal(cached.result.read, 0);
  const rescan = await done(a, orphan(a.jobsFile, "du", { path: "/tree", fresh: true }, "adopt-du-fresh").id);
  assert.ok(rescan.result.read > 0);
  await a.close();
});

test("a size walk waits for an overlapping walk of another process on the same store, then runs", async () => {
  const root = path.join(tmp, "xpod");
  fs.mkdirSync(path.join(root, "big/sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "big/sub/f"), "x");
  const jobsFile = path.join(tmp, "xpod.db");
  const fsp = (await import("node:fs/promises")).default;
  const orig = fsp.readdir;
  (fsp as { readdir: unknown }).readdir = async (p: string, ...a: unknown[]) => {
    if (String(p) === path.join(root, "big")) await sleep(700);
    return (orig as (...x: unknown[]) => Promise<unknown>)(p, ...a);
  };
  const mk = () => createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_JOBS_FILE: jobsFile } as never));
  const old = { app: mk() }, fresh = { app: mk() }; // two processes (an old and a new pod) on one job store
  try {
    const big = (await (await post(old, "/api/jobs/size", { path: "/big" })).json()) as Job;
    await sleep(150);
    const sub = (await (await post(fresh, "/api/jobs/size", { path: "/big/sub" })).json()) as Job;
    await sleep(150);
    const mid = (await (await fresh.app.request(`/api/jobs/${sub.id}`)).json()) as Job;
    assert.equal(mid.state, "queued", "the descendant walk waits for the other process");
    const b = (await done(old, big.id)) as Job & { finishedAt: number };
    const s = (await done(fresh, sub.id)) as Job & { startedAt: number };
    assert.ok(s.state === "done" && b.state === "done");
    assert.ok(s.startedAt >= b.finishedAt, "walks overlapped");
  } finally {
    (fsp as { readdir: unknown }).readdir = orig;
    await (old.app as unknown as { close(): Promise<void> }).close();
    await (fresh.app as unknown as { close(): Promise<void> }).close();
  }
});

test("origin: the UI endpoint starts a ui job, GET /api/du a cli job, and the job list carries it", async () => {
  const a = agent();
  const ui = (await (await post(a, "/api/jobs/size", { path: "/tree" })).json()) as Job;
  assert.equal(ui.origin, "ui");
  assert.equal((await done(a, ui.id)).origin, "ui");
  const r = (await a.app.request("/api/du?path=/tree/sub&fresh=1")) as Response;
  assert.equal(r.status, 200);
  const list = ((await (await a.app.request("/api/jobs")).json()) as { jobs: Job[] }).jobs;
  assert.deepEqual(list.map((j) => j.origin).sort(), ["cli", "ui"]);
  assert.equal(new JobStore(a.jobsFile).get(ui.id, "t") && JSON.parse(new JobStore(a.jobsFile).get(ui.id, "t")!.view).origin, "ui");
  await a.close();
});

test("origin: an adopted job keeps its stored origin; old rows without one default by kind", async () => {
  const a = agent();
  const kept = await done(a, orphan(a.jobsFile, "size", { path: "/tree" }, "o-watch", "watcher").id);
  assert.equal(kept.origin, "watcher");
  const oldDu = await done(a, orphan(a.jobsFile, "du", { path: "/tree", fresh: false }, "o-du").id);
  assert.equal(oldDu.origin, "cli");
  const oldSize = await done(a, orphan(a.jobsFile, "size", { path: "/tree", fresh: false }, "o-size").id);
  assert.equal(oldSize.origin, "ui");
  assert.equal(JSON.parse(new JobStore(a.jobsFile).get("o-watch", "t")!.view).origin, "watcher");
  await a.close();
});

test("an adopted perms job: the file owner to set is `fileOwner`; `owner` is the job's account and is never chowned to", async () => {
  const a = agent();
  const me = String(process.getuid!());
  // as a job stored now: the account in `owner` (added by the job queue), the file owner in `fileOwner`
  const now = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o750, fileOwner: me, recursive: true, owner: "sys:alice" }, "p-new").id);
  assert.equal(now.state, "done", now.error);
  assert.equal(fs.statSync(path.join(a.root, "tree/sub")).mode & 0o777, 0o750);
  // stored before the rename with an account owner and no owner change (its title): no chown to "sys:alice", the mode is still set
  const acct = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o755, recursive: true, owner: "sys:alice" }, "p-acct", undefined, "Set mode 755 on tree recursively").id);
  assert.equal(acct.state, "done", acct.error);
  assert.equal(fs.statSync(path.join(a.root, "tree/sub")).mode & 0o777, 0o755);
  // the same, but its title says it also changed the owner: the file owner was lost when it was stored, so it is not run
  fs.chmodSync(path.join(a.root, "tree/sub"), 0o700);
  for (const [id, title] of [["p-acct-own", "Set mode 755 and owner on tree recursively"], ["p-acct-own2", "Set owner on tree recursively"]] as const) {
    const lost = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", mode: 0o755, recursive: true, owner: "sys:alice" }, id, undefined, title).id);
    assert.equal(lost.state, "failed", id);
    assert.equal(lost.error, "Interrupted by an agent restart. Start it again.");
  }
  assert.equal(fs.statSync(path.join(a.root, "tree/sub")).mode & 0o777, 0o700, "nothing was changed");
  // stored before the rename with sign-in off: `owner` was the file owner, and still is; it is not the job's account
  const old = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", owner: me, recursive: true }, "p-old").id);
  assert.equal(old.state, "done", old.error);
  assert.equal((a.app as unknown as { jobs: Jobs }).jobs.ownerOf("p-old"), undefined);
  // and one that names an owner that does not exist fails on that name, not on an account
  const bad = await done(a, orphan(a.jobsFile, "perms", { path: "/tree", fileOwner: "no-such-user-xyz", recursive: true, owner: "sys:alice" }, "p-bad").id);
  assert.equal(bad.state, "failed");
  assert.match(bad.error ?? "", /no-such-user-xyz/);
  await a.close();
});

test("a perms job made now stores the file owner as `fileOwner`", async () => {
  const a = agent();
  const me = String(process.getuid!());
  const r = await post(a, "/api/fs/perms", { path: "/tree", owner: me, recursive: true });
  assert.equal(r.status, 202, await r.clone().text());
  const { id } = (await r.json()) as { id: string };
  await done(a, id);
  const row = new JobStore(a.jobsFile).get(id, "t");
  const params = JSON.parse(row!.params!) as Record<string, unknown>;
  assert.equal(params.fileOwner, me);
  assert.equal(params.owner, undefined);
  await a.close();
});
