import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createHub } from "../src/hub.ts";
import { loadConfig } from "../src/config.ts";
import { USER_HEADER, signClaim, verifyClaim, type UserClaim } from "../src/auth/identity.ts";
import { containsPath } from "../src/group-rules.ts";
import type { NodeStatus } from "../src/node-status-types.ts";
import type { Snapshot } from "../src/pressure/types.ts";
import {
  RESTRICTED_DISK, VIEW_PATHS, cachedOpen, filterNdjson, registerStatusViewRoutes, viewChangeLine, viewFilesystems, viewNodeStatus, viewSnapshot,
  type Open,
} from "../src/status-view.ts";

/**
 * Node health, disk pressure and live events for an account that is not an administrator: each shows only what the account may open.
 * An administrator is answered by the full routes; every other signed-in account by the agents' view routes (status-view.ts), which the
 * hub asks with the `storageView` claim. Nothing is filtered in the browser: what the account may not see never leaves the agent.
 * The fixture has two drives: /srv/share (the account's one grant) and /srv/hr (never its own), each with a disk, a mount and folders.
 */

const T = "agent-secret-status-view";
const grantOf = (...grants: string[]): Open => async (paths) => paths.map((p) => grants.some((g) => g === "/" || containsPath(g, p)));
const HIDDEN_WORDS = ["/srv/hr", "payroll", "Payroll", "nvme1n1", "hr-drive", "secret-pod", "payroll-batch", "salaries"];

const status = (): NodeStatus => ({
  sampledAt: 1,
  sizeStore: { available: true, damaged: false },
  roots: [
    { path: "/", scannedAt: 1, fullScan: true, state: "current" },
    { path: "/srv/share", scannedAt: 1, fullScan: true, state: "current" },
    { path: "/srv/hr", scannedAt: 1, fullScan: false, state: "partial" },
  ],
  watcher: {
    kind: "fanotify", running: true, ready: true, mounts: 3, watched: 2, covered: 2, unsupported: 0, aliases: 0, unwatched: 1, excluded: 1, backlog: 0, lostEvents: 0,
    unresolved: 0, unwatchedPaths: ["/srv/hr"],
    coverage: [{ path: "/", state: "watched" }, { path: "/srv/share", state: "watched" }, { path: "/srv/hr", state: "unwatched" }],
  },
  journal: { serving: true, epoch: "e1", oldestCursor: "n:e1:1", newestCursor: "n:e1:9", oldestAgeMs: 5, bytes: 9000, subscribers: { socket: 1, http: 4, internal: 2 }, lagMs: 3, overflows: 0, dropped: 0 },
});

const consumer = (kind: "cgroup" | "process" | "path", label: string, extra: object = {}) => ({ kind, id: `${kind}:${label}`, label, rIops: 1, wIops: 1, rBps: 10, wBps: 10, ...extra });
const snapshot = (): Snapshot => ({
  type: "snapshot", node: "alpha", at: 5, intervalMs: 1000, source: "proc",
  psi: { some: { avg10: 0, avg60: 0, avg300: 0 }, full: { avg10: 0.5, avg60: 0, avg300: 0 } },
  disks: [
    { name: "nvme0n1", dev: "259:0", mounts: ["/srv/share"], util: 0.2, rIops: 5, wIops: 5, rBps: 50, wBps: 50, queueDepth: 1, rAwaitMs: 1, wAwaitMs: 1, inflight: 1,
      consumers: [consumer("path", "/srv/share/projects", { path: "/srv/share/projects" }), consumer("cgroup", "kubepods/secret-pod", { cgroup: "kubepods/secret-pod" }),
        consumer("process", "payroll-batch", { comm: "payroll-batch", pid: 7 }), consumer("path", "/srv/hr/payroll", { path: "/srv/hr/payroll" })] },
    { name: "nvme1n1", dev: "259:1", mounts: ["/srv/hr"], util: 0.9, rIops: 50, wIops: 60, rBps: 500, wBps: 600, queueDepth: 4, rAwaitMs: 9, wAwaitMs: 8, inflight: 3,
      consumers: [consumer("path", "/srv/hr/payroll", { path: "/srv/hr/payroll" })] },
  ],
});

const filesystems = () => [
  { path: "/srv/share", level: "ok", availBytes: 5, sizeBytes: 10, freePercent: 50, loss1h: 0, loss6h: 0, growthBreach: false, at: 1 },
  { path: "/srv/hr", level: "critical", availBytes: 1, sizeBytes: 10, freePercent: 10, loss1h: 9, loss6h: 9, growthBreach: true, at: 1 },
];

const ev = (n: number, kind: string, extra: object = {}) => JSON.stringify({ cursor: `alpha:e1:${n}`, time: 1000 + n, node: "alpha", kind, dir: false, ...extra });
const events = (): string[] => [
  ev(1, "create", { path: "/srv/share/projects/a.txt" }),
  ev(2, "create", { path: "/srv/hr/payroll/salaries.csv" }),
  ev(3, "move", { path: "/srv/share/in.txt", from: "/srv/hr/payroll/out.txt" }),
  ev(4, "move", { path: "/srv/hr/payroll/in2.txt", from: "/srv/share/gone.txt" }),
  ev(5, "pressure", { path: "/srv/hr", level: "critical", availBytes: 1, sizeBytes: 10 }),
  ev(6, "pressure", { path: "/srv/share", level: "ok", availBytes: 5, sizeBytes: 10 }),
  JSON.stringify({ cursor: "alpha:e1:7", time: 1007, node: "alpha", kind: "ready", unwatched: ["/srv/hr", "/srv/share"], dir: false }),
  JSON.stringify({ cursor: "alpha:e1:8", time: 1008, node: "alpha", kind: "reset", scope: "filesystem", path: "/srv/hr", dir: false }),
  JSON.stringify({ cursor: "alpha:e1:9", time: 1009, node: "alpha", kind: "overflow", scope: "node", dir: false }),
  ev(10, "delete", { path: "/srv/hr/payroll", dir: true }),
  JSON.stringify({ kind: "ping", cursor: "alpha:e1:10" }),
];

const text = (r: unknown) => (typeof r === "string" ? r : JSON.stringify(r));
const assertNoHidden = (what: string, body: unknown) => {
  const t = text(body);
  for (const word of HIDDEN_WORDS) assert.ok(!t.includes(word), `${what}: ${word} reached the account`);
};
const bodyOf = (lines: string[]) => new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(lines.join("\n") + "\n")); c.close(); } });
/** The first `n` lines of a stream that stays open, then the stream is closed. */
async function firstLines(res: Response, n: number): Promise<string[]> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  while (text.split("\n").filter(Boolean).length < n) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  await reader.cancel();
  return text.split("\n").filter(Boolean).slice(0, n);
}
const readAll = async (res: Response) => (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

// ---- the filters themselves ----

test("the cache asks the account's worker once for each folder, and asks again after its time", async () => {
  let asked = 0;
  let now = 0;
  const open = cachedOpen(async (paths) => (asked += paths.length, paths.map((p) => p === "/a")), () => now, 1000);
  assert.deepEqual(await open(["/a", "/b", "/a"]), [true, false, true]);
  assert.deepEqual(await open(["/a", "/b"]), [true, false]);
  assert.equal(asked, 2);
  now = 1500;
  assert.deepEqual(await open(["/a"]), [true]);
  assert.equal(asked, 3);
});

test("node health: a one-grant account sees its own scan root and mount, with counts from what is left, and no other drive", async () => {
  const seen = await viewNodeStatus(status(), grantOf("/srv/share"));
  assert.deepEqual(seen.roots.map((r) => r.path), ["/srv/share"]);
  assert.deepEqual(seen.watcher.coverage, [{ path: "/srv/share", state: "watched" }]);
  assert.deepEqual([seen.watcher.mounts, seen.watcher.watched, seen.watcher.covered, seen.watcher.unwatched, seen.watcher.excluded], [1, 1, 1, 0, 0]);
  assert.deepEqual(seen.watcher.unwatchedPaths, []);
  assert.deepEqual(seen.journal.subscribers, { socket: 0, http: 0, internal: 0 });
  assert.equal(seen.journal.bytes, 0);
  assertNoHidden("node health", seen);
  // everything open: the whole picture (but never other readers' numbers)
  const all = await viewNodeStatus(status(), grantOf("/"));
  assert.deepEqual(all.roots.map((r) => r.path), ["/", "/srv/share", "/srv/hr"]);
  // nothing open: no root, no mount, only the health of the machine
  const none = await viewNodeStatus(status(), grantOf());
  assert.deepEqual([none.roots, none.watcher.coverage, none.watcher.unwatchedPaths, none.watcher.mounts], [[], [], [], 0]);
  assert.equal(none.watcher.running, true);
});

test("disk pressure: the disk of a one-grant account stays with its own folders, every other disk is one part with its load only, and workloads are not shown", async () => {
  const seen = await viewSnapshot(snapshot(), grantOf("/srv/share"), { top: 20 });
  assert.deepEqual(seen.disks.map((d) => d.name), ["nvme0n1", RESTRICTED_DISK]);
  assert.deepEqual(seen.disks[0]!.consumers.map((c) => c.path), ["/srv/share/projects"]);
  const rest = seen.disks[1]!;
  assert.deepEqual([rest.dev, rest.mounts, rest.consumers, rest.restricted, rest.util, rest.wIops, rest.wBps], ["", [], [], true, 0.9, 60, 600]);
  assertNoHidden("disk pressure", seen);
  // a disk named in the request that the account may not open does not exist for it
  const asked = await viewSnapshot(snapshot(), grantOf("/srv/share"), { disk: "nvme1n1", top: 20 });
  assert.deepEqual(asked.disks, []);
  assertNoHidden("disk pressure, hidden disk asked", asked);
  // the top limit applies to what the account may see
  assert.equal((await viewSnapshot(snapshot(), grantOf("/"), { top: 0 })).disks.every((d) => d.consumers.length === 0), true);
  // nothing open: one part, the whole machine's load, and nothing named
  const none = await viewSnapshot(snapshot(), grantOf(), { top: 20 });
  assert.deepEqual(none.disks.map((d) => [d.name, d.restricted, d.consumers.length]), [[RESTRICTED_DISK, true, 0]]);
  assertNoHidden("disk pressure, nothing open", none);
  // filesystem levels
  assert.deepEqual((await viewFilesystems(filesystems(), grantOf("/srv/share"))).map((f) => f.path), ["/srv/share"]);
  assert.deepEqual(await viewFilesystems(filesystems(), grantOf()), []);
});

test("live events: only the events of folders the account may open reach it, and a move shows no hidden end", async () => {
  const kept = async (open: Open) => (await Promise.all(events().map((l) => viewChangeLine(l, open)))).filter((l): l is string => l !== null).map((l) => JSON.parse(l) as Record<string, unknown>);
  const one = await kept(grantOf("/srv/share"));
  assert.deepEqual(one.map((e) => [e.cursor, e.kind, e.path]), [
    ["alpha:e1:1", "create", "/srv/share/projects/a.txt"],
    ["alpha:e1:3", "move", "/srv/share/in.txt"], // came from a folder it may not open: no `from`
    ["alpha:e1:4", "delete", "/srv/share/gone.txt"], // went to a folder it may not open: it sees the entry go, not where
    ["alpha:e1:6", "pressure", "/srv/share"],
    ["alpha:e1:7", "ready", undefined],
    ["alpha:e1:9", "overflow", undefined],
    ["alpha:e1:10", "ping", undefined],
  ]);
  assert.deepEqual(one.find((e) => e.kind === "ready")!.unwatched, ["/srv/share"]);
  assert.ok(!("from" in one.find((e) => e.cursor === "alpha:e1:3")!));
  assert.ok(!("from" in one.find((e) => e.cursor === "alpha:e1:4")!));
  assertNoHidden("live events", one);
  // a line still starts with its cursor, as the hub's fan-in reads it
  assert.match((await viewChangeLine(events()[2]!, grantOf("/srv/share")))!, /^\{"cursor":"alpha:e1:3"/);
  // everything open: every event, as written
  assert.equal((await kept(grantOf("/"))).length, events().length);
  // nothing open: no entry, no filesystem, only the control lines that name no path
  const none = await kept(grantOf());
  assert.deepEqual(none.map((e) => e.kind), ["ready", "overflow", "ping"]);
  assert.deepEqual(none[0]!.unwatched, []);
  assertNoHidden("live events, nothing open", none);
  // a line that is not an event is never passed on
  assert.equal(await viewChangeLine("not json", grantOf("/")), null);
  assert.equal(await viewChangeLine(JSON.stringify({ kind: "mystery", path: "/srv/share/x" }), grantOf("/")), "{\"kind\":\"mystery\",\"path\":\"/srv/share/x\"}");
});

test("an NDJSON body is filtered line by line across chunk edges, and the server drops the rest", async () => {
  const lines = events();
  const text = lines.join("\n") + "\n";
  const cut = text.indexOf("salaries") + 3; // in the middle of a hidden line
  const body = new ReadableStream<Uint8Array>({ start(c) { const e = new TextEncoder(); c.enqueue(e.encode(text.slice(0, cut))); c.enqueue(e.encode(text.slice(cut))); c.close(); } });
  const out = await new Response(filterNdjson(body, (l) => viewChangeLine(l, grantOf("/srv/share")))).text();
  assertNoHidden("filtered body", out);
  assert.equal(out.trim().split("\n").length, 7);
});

// ---- the agent's routes ----

/** An agent's view routes with the account's folder check stubbed. `claim` is what the hub signed; `open` is what the account may open. */
function agentApp(claim: Partial<UserClaim> | null, open: Open | (() => never), auth = true) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (claim) c.set("user", { kind: "sys", name: "reader", epoch: 1, iat: Date.now(), ...claim } as UserClaim);
    await next();
  });
  const sub = (() => {
    const batches: (Buffer[] | null)[] = [events().map((l) => Buffer.from(l + "\n")), null];
    return { next: async () => batches.shift() ?? null, close: () => undefined };
  })();
  const collector = {
    read: async () => snapshot(), format: (s: Snapshot) => JSON.stringify(s),
    subscribe: (fn: (s: Snapshot) => void) => { setTimeout(() => fn(snapshot()), 0); return () => undefined; },
  };
  registerStatusViewRoutes(app, {
    auth, node: "alpha", status: async () => status(), bus: { subscribe: async () => sub } as never, collector: collector as never,
    fsPressure: { current: async () => filesystems() } as never,
    access: { canList: async (_c: unknown, paths: string[]) => (await (open as Open)(paths)), inside: () => undefined } as never,
  });
  app.onError((e, c) => c.json({ error: e.message }, 503));
  return app;
}
const everyRoute = Object.values(VIEW_PATHS);

test("the agent answers the view routes only to a call with the storage view claim", async () => {
  for (const claim of [null, {}, { storageGroups: true }]) {
    for (const p of everyRoute) assert.equal((await agentApp(claim as never, grantOf("/")).request(p)).status, 403, `${p} ${JSON.stringify(claim)}`);
  }
  assert.equal(verifyClaim(signClaim({ kind: "sys", name: "x", epoch: 1, iat: Date.now(), storageView: true }, T), T, Date.now())?.storageView, true);
  // sign-in off: no account, every folder is open
  const off = agentApp(null, grantOf(), false);
  assert.equal((await (await off.request(VIEW_PATHS.nodeStatus)).json() as NodeStatus).roots.length, 3);
});

test("agent: a one-grant virtual account gets its own drive in node health, disk pressure and live events, and nothing of the other drive", async () => {
  const app = agentApp({ storageView: true }, grantOf("/srv/share"));
  const health = await (await app.request(VIEW_PATHS.nodeStatus)).json() as NodeStatus;
  assert.deepEqual(health.roots.map((r) => r.path), ["/srv/share"]);
  assertNoHidden("health", health);
  const pressure = await (await app.request(VIEW_PATHS.diskPressure + "?top=20")).text();
  assert.deepEqual((JSON.parse(pressure) as Snapshot).disks.map((d) => d.name), ["nvme0n1", RESTRICTED_DISK]);
  assertNoHidden("pressure", pressure);
  const levels = await (await app.request(VIEW_PATHS.pressure)).json() as { node: string; filesystems: { path: string }[] };
  assert.deepEqual([levels.node, levels.filesystems.map((f) => f.path)], ["alpha", ["/srv/share"]]);
  assertNoHidden("levels", levels);
  const first = await firstLines(await app.request(VIEW_PATHS.diskPressureStream + "?top=20"), 2);
  const streamed = first.join("\n");
  assert.equal(first[0], '{"type":"ready"}');
  assertNoHidden("pressure stream", streamed);
  assert.deepEqual((JSON.parse(first[1]!) as Snapshot).disks.map((d) => d.name), ["nvme0n1", RESTRICTED_DISK]);
  const changes = await readAll(await app.request(VIEW_PATHS.changes));
  assert.deepEqual(changes.map((e) => e.kind), ["create", "move", "delete", "pressure", "ready", "overflow", "ping"]);
  assertNoHidden("changes", changes);
});

test("agent: an account that may open nothing gets one part of load, no root, no filesystem and no event with a name", async () => {
  const app = agentApp({ storageView: true }, grantOf());
  const health = await (await app.request(VIEW_PATHS.nodeStatus)).json() as NodeStatus;
  assert.deepEqual([health.roots, health.watcher.coverage], [[], []]);
  const pressure = JSON.parse(await (await app.request(VIEW_PATHS.diskPressure)).text()) as Snapshot;
  assert.deepEqual(pressure.disks.map((d) => d.name), [RESTRICTED_DISK]);
  assert.deepEqual((await (await app.request(VIEW_PATHS.pressure)).json() as { filesystems: unknown[] }).filesystems, []);
  const changes = await readAll(await app.request(VIEW_PATHS.changes));
  assert.deepEqual(changes.map((e) => e.kind), ["ready", "overflow", "ping"]);
  for (const body of [health, pressure, changes]) assertNoHidden("nothing open", body);
});

test("agent: when the account's folders cannot be checked, no answer is sent (fail closed)", async () => {
  const app = agentApp({ storageView: true }, () => { throw new Error("account lookup failed"); });
  for (const p of [VIEW_PATHS.nodeStatus, VIEW_PATHS.diskPressure, VIEW_PATHS.pressure]) {
    const res = await app.request(p);
    assert.equal(res.status, 503, p);
    assertNoHidden(p, await res.text());
  }
});

// ---- through the hub ----

type Called = { node: string; path: string; claim: UserClaim | null };

/** Two agents. Each serves the full routes (everything) and the view routes (the real filters, with the account's grants or `open`). */
async function fixture(t: { after(fn: () => void): void }, o: { oldAgents?: boolean; open?: Record<string, Open> } = {}) {
  const called: Called[] = [];
  const nodes = ["alpha", "beta"];
  const urls = await Promise.all(nodes.map((node) => new Promise<string>((resolve) => {
    const s = serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      const u = new URL(req.url);
      const p = u.pathname.replace(`/${node}`, "");
      if (p === "/api/auth/lookup") return Response.json({ exists: true });
      const header = req.headers.get(USER_HEADER);
      const claim = header ? verifyClaim(header, T, Date.now()) : null;
      called.push({ node, path: p, claim });
      const json = (v: unknown) => Response.json(v);
      const nd = (lines: string[]) => new Response(lines.join("\n") + "\n", { headers: { "content-type": "application/x-ndjson" } });
      const open: Open = claim?.kind === "virt" ? grantOf(...claim.grants!.map((g) => g.path)) : o.open?.[node] ?? grantOf();
      const isView = Object.values(VIEW_PATHS).includes(p as never);
      if (isView) {
        if (o.oldAgents) return new Response(null, { status: 404 });
        if (claim?.storageView !== true) return json({ error: "no storage view for this caller" });
        if (p === VIEW_PATHS.nodeStatus) return json(await viewNodeStatus(status(), open));
        if (p === VIEW_PATHS.pressure) return json({ node, at: 1, filesystems: await viewFilesystems(filesystems(), open) });
        if (p === VIEW_PATHS.diskPressure) return json(await viewSnapshot(snapshot(), open, { top: 20 }));
        if (p === VIEW_PATHS.diskPressureStream) return nd(['{"type":"ready"}', JSON.stringify(await viewSnapshot(snapshot(), open, { top: 20 }))]);
        if (p === VIEW_PATHS.changes) return new Response(filterNdjson(bodyOf(events()), (l) => viewChangeLine(l, open)), { headers: { "content-type": "application/x-ndjson" } });
      }
      // the full routes: everything, with the workloads
      if (p === "/api/node-status") return json(status());
      if (p === "/api/v1/pressure") return json({ node, at: 1, filesystems: filesystems() });
      if (p === "/api/v1/disk-pressure") return json(snapshot());
      if (p === "/api/v1/disk-pressure/stream") return nd(['{"type":"ready"}', JSON.stringify(snapshot())]);
      if (p === "/api/v1/changes") return nd(events());
      return new Response(null, { status: 404 });
    } }, () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}/${node}`));
    t.after(() => s.close());
  })));
  const hub = createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: nodes.map((n, i) => `${n}=${urls[i]}`).join(","), FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T,
    FILEDECK_ADMINS: "operator", FILEDECK_VAULT_FILE: ":memory:", FILEDECK_AUTH_FILE: ":memory:", FILEDECK_JOBS_FILE: ":memory:", FILEDECK_PUSH_FILE: ":memory:" }));
  t.after(() => hub.close());
  const sys = (name: string) => ({ cookie: `__Host-filedeck=${hub.auth!.sessions.create("sys", name)}` });
  const virt = (name: string, access: Record<string, string[]>) => {
    hub.auth!.accounts.create({ name, password: `pw-${name}-123`, admin: false,
      nodes: Object.fromEntries(Object.entries(access).map(([node, paths]) => [node, { runAs: "guest", grants: paths.map((path) => ({ path, write: false })) }])) });
    return { cookie: `__Host-filedeck=${hub.auth!.sessions.create("virt", name)}` };
  };
  const get = async (headers: Record<string, string>, p: string, init: RequestInit = {}) => {
    const res = await hub.request(p, { ...init, headers });
    // a stream (the hub's fan-in) stays open: read until it has been quiet for a moment, then close it
    const reader = res.body?.getReader();
    const dec = new TextDecoder();
    let text = "";
    for (let quiet = 5000; reader; quiet = 400) {
      const next = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), quiet))]);
      if (next === null || next.done) break;
      text += dec.decode(next.value, { stream: true });
    }
    await reader?.cancel().catch(() => undefined);
    return { status: res.status, text };
  };
  return { hub, called, sys, virt, get };
}

const views = ["/api/status", "/api/v1/disk-pressure/nodes", "/api/v1/disk-pressure?node=alpha&top=20", "/api/v1/changes?node=alpha", "/api/v1/disk-pressure/stream?node=alpha",
  "/api/nodes/alpha/api/v1/pressure", "/api/nodes/alpha/api/v1/disk-pressure/stream?top=20"];

test("hub: an administrator is answered by the full routes, with no view claim, and sees every drive, folder, workload and event", async (t) => {
  const f = await fixture(t);
  await f.hub.presence!.refresh("operator");
  const admin = f.sys("operator");
  const all: Record<string, { status: number; text: string }> = Object.fromEntries(await Promise.all(views.map(async (v) => [v, await f.get(admin, v)] as const)));
  for (const [v, r] of Object.entries(all)) assert.equal(r.status, 200, v);
  assert.ok(all["/api/status"]!.text.includes("/srv/hr"));
  assert.ok(all["/api/v1/disk-pressure?node=alpha&top=20"]!.text.includes("secret-pod") && all["/api/v1/disk-pressure?node=alpha&top=20"]!.text.includes("nvme1n1"));
  assert.ok(all["/api/v1/changes?node=alpha"]!.text.includes("salaries.csv"));
  assert.ok(all["/api/nodes/alpha/api/v1/pressure"]!.text.includes("/srv/hr"));
  assert.ok(f.called.length > 0 && f.called.every((c) => !Object.values(VIEW_PATHS).includes(c.path as never) && c.claim?.storageView === undefined), "the administrator never gets a view");
});

test("hub: a one-grant virtual account is answered by the view routes, and no hidden drive, folder, workload or event reaches it", async (t) => {
  const f = await fixture(t);
  const user = f.virt("sharer", { alpha: ["/srv/share"] });
  const results = await Promise.all(views.map(async (v) => [v, await f.get(user, v)] as const));
  for (const [v, r] of results) {
    assert.equal(r.status, 200, v);
    assertNoHidden(v, r.text);
    assert.ok(!r.text.includes("beta"), `${v}: the other node reached the account`);
  }
  const by = Object.fromEntries(results);
  assert.deepEqual((JSON.parse(by["/api/status"]!.text) as { nodes: { node: string; status: NodeStatus }[] }).nodes.map((n) => [n.node, n.status.roots.map((r) => r.path)]), [["alpha", ["/srv/share"]]]);
  const summary = JSON.parse(by["/api/v1/disk-pressure/nodes"]!.text) as { node: string; disks: { name: string }[] }[];
  assert.deepEqual(summary.map((n) => [n.node, n.disks.map((d) => d.name)]), [["alpha", ["nvme0n1", RESTRICTED_DISK]]]);
  assert.deepEqual(by["/api/v1/changes?node=alpha"]!.text.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { kind: string }).kind).filter((k) => k !== "offline"), ["create", "move", "delete", "pressure", "ready", "overflow", "ping"]);
  assert.ok(f.called.every((c) => c.node === "alpha"), "the node the account may not use is never asked");
  assert.ok(f.called.length > 0 && f.called.every((c) => Object.values(VIEW_PATHS).includes(c.path as never) && c.claim?.storageView === true && c.claim.storageGroups === undefined),
    "every call is a view call with the storage view claim, never the full route");
});

test("hub: a system account sees the nodes where it exists, each filtered by the agent", async (t) => {
  const f = await fixture(t, { open: { alpha: grantOf("/srv/share"), beta: grantOf() } });
  await f.hub.presence!.refresh("reader");
  const { status, text } = await f.get(f.sys("reader"), "/api/status");
  assert.equal(status, 200);
  const nodes = (JSON.parse(text) as { nodes: { node: string; status: NodeStatus }[] }).nodes;
  assert.deepEqual(nodes.map((n) => [n.node, n.status.roots.map((r) => r.path)]), [["alpha", ["/srv/share"]], ["beta", []]]);
  assertNoHidden("system account", text);
});

test("hub: an account with no node, and an account that may open nothing on its node, are answered with no data and no error", async (t) => {
  const f = await fixture(t);
  const nobody = f.virt("nobody", {});
  const status = await f.get(nobody, "/api/status");
  assert.equal(status.status, 200);
  assert.deepEqual(JSON.parse(status.text), { nodes: [] });
  assert.deepEqual(JSON.parse((await f.get(nobody, "/api/v1/disk-pressure/nodes")).text), []);
  for (const v of ["/api/v1/disk-pressure?node=alpha&top=20", "/api/status?node=alpha", "/api/v1/changes?node=alpha", "/api/nodes/alpha/api/v1/pressure"]) {
    const r = await f.get(nobody, v);
    assert.equal(r.status, 403, v);
    assertNoHidden(v, r.text);
  }
  assert.deepEqual(f.called, [], "no agent is asked for an account with no node");
  // the node is open, but not one of its folders: one part of load, no root, no event with a name
  const empty = f.virt("nothingopen", { alpha: ["/elsewhere"] });
  const health = await f.get(empty, "/api/status");
  assert.deepEqual((JSON.parse(health.text) as { nodes: { status: NodeStatus }[] }).nodes.map((n) => n.status.roots), [[]]);
  const disks = JSON.parse((await f.get(empty, "/api/v1/disk-pressure/nodes")).text) as { disks: { name: string }[] }[];
  assert.deepEqual(disks.map((n) => n.disks.map((d) => d.name)), [[RESTRICTED_DISK]]);
  // ("offline" is the hub's own line when the fake agent ends its stream)
  const changes = (await f.get(empty, "/api/v1/changes?node=alpha")).text.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { kind: string }).kind).filter((k) => k !== "offline");
  assert.deepEqual(changes, ["ready", "overflow", "ping"]);
  for (const v of views) assertNoHidden(v, (await f.get(empty, v)).text);
});

test("hub: an agent older than the hub is shown as unavailable and never answers a non-administrator unfiltered", async (t) => {
  const f = await fixture(t, { oldAgents: true });
  const user = f.virt("sharer", { alpha: ["/srv/share"] });
  const health = JSON.parse((await f.get(user, "/api/status")).text) as { nodes: { node: string; state: string; reason?: string }[] };
  assert.deepEqual(health.nodes.map((n) => [n.node, n.state]), [["alpha", "unavailable"]]);
  assert.match(health.nodes[0]!.reason!, /must be updated/);
  const summary = JSON.parse((await f.get(user, "/api/v1/disk-pressure/nodes")).text) as { state: string; disks: unknown[] }[];
  assert.notEqual(summary[0]!.state, "ok");
  assert.deepEqual(summary[0]!.disks, []);
  const stream = await f.get(user, "/api/v1/changes?node=alpha");
  assert.ok(!stream.text.includes("/srv/") && !stream.text.includes("salaries"));
  assert.match(stream.text, /"kind":"error"/);
  const pressure = await f.get(user, "/api/nodes/alpha/api/v1/pressure");
  assert.equal(pressure.status, 404);
  assert.ok(f.called.length > 0 && f.called.every((c) => Object.values(VIEW_PATHS).includes(c.path as never)), "the full routes are never asked for this account");
});

test("hub: a non-administrator reaches no status route by any other way", async (t) => {
  const f = await fixture(t);
  const user = f.virt("sharer", { alpha: ["/srv/share"] });
  for (const [method, p] of [["POST", "/api/nodes/alpha/api/v1/pressure"], ["GET", "/api/nodes/alpha//api/node-status/../x"], ["DELETE", "/api/nodes/alpha/api/node-status"]] as const) {
    const r = await f.get(user, p, { method });
    assert.ok([403, 404].includes(r.status), `${method} ${p} ${r.status}`);
    assertNoHidden(p, r.text);
  }
  // the proxied routes the web app uses are answered by the view routes
  const node = await f.get(user, "/api/nodes/alpha/api/node-status");
  assert.equal(node.status, 200);
  assertNoHidden("proxied node status", node.text);
  assert.deepEqual((JSON.parse(node.text) as NodeStatus).roots.map((r) => r.path), ["/srv/share"]);
  assert.ok(f.called.every((c) => c.path === VIEW_PATHS.nodeStatus || !["/api/node-status", "/api/v1/pressure"].includes(c.path)));
});
