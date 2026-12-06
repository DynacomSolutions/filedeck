import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { createHub } from "./hub-fixture.ts";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { USER_HEADER, signClaim, verifyClaim, type UserClaim } from "../src/auth/identity.ts";
import { containsPath } from "../src/group-rules.ts";
import type { NodeStatus } from "../src/node-status-types.ts";
import type { Consumer, Snapshot } from "../src/pressure/types.ts";
import {
  RESTRICTED_DISK, VIEW_PATHS, cachedOpen, changePaths, filterNdjson, openCursor, registerStatusViewRoutes, sealCursor, viewChangeLine, viewChangeLines,
  viewCursorKey, viewFilesystems, viewNodeStatus, viewSnapshot, workloadAccess, type FsEntry,
  type Open, type OpenCache,
} from "../src/status-view.ts";

/**
 * Node health, disk pressure and live events for an account that is not an administrator. Every account sees every chart and list; a
 * segment or row shows its name and detail only when the account has access, and everything else is one neutral "No access" part that
 * keeps its size or load. An administrator is answered by the full routes; every other signed-in account by the agents' view routes
 * (status-view.ts), which the hub asks with the `storageView` claim. Nothing is filtered in the browser: what the account may not see never
 * leaves the agent. The fixture has two drives: /srv/share (the account's one grant) and /srv/hr (never its own), each with a disk, a
 * mount, folders and workloads.
 */

const T = "agent-secret-status-view";
const NO_ACCESS = "No access";
const grantOf = (...grants: string[]): Open => async (paths) => paths.map((p) => grants.some((g) => g === "/" || containsPath(g, p)));
const HIDDEN_WORDS = ["/srv/hr", "payroll", "Payroll", "nvme1n1", "hr-drive", "secret-pod", "payroll-batch", "salaries", "other.slice", "other-comm"];

const status = (): NodeStatus => ({
  sampledAt: 1,
  sizeStore: { available: true, damaged: false },
  roots: [
    { path: "/", scannedAt: 1, fullScan: true, state: "current" },
    { path: "/srv/share", scannedAt: 1, fullScan: true, state: "current" },
    { path: "/srv/hr", scannedAt: 1, fullScan: false, state: "partial" },
  ],
  watcher: {
    kind: "fanotify", running: true, ready: true, mounts: 3, watched: 2, covered: 2, unsupported: 0, aliases: 0, unwatched: 1, excluded: 1, backlog: 7, lostEvents: 3,
    unresolved: 0, unwatchedPaths: ["/srv/hr"],
    coverage: [{ path: "/", state: "watched" }, { path: "/srv/share", state: "watched" }, { path: "/srv/hr", state: "unwatched" }],
  },
  journal: { serving: true, epoch: "e1", oldestCursor: "n:e1:1", newestCursor: "n:e1:9", oldestAgeMs: 5, bytes: 9000, subscribers: { socket: 1, http: 4, internal: 2 }, lagMs: 3, overflows: 2, dropped: 1 },
});

const consumer = (kind: "cgroup" | "process" | "path", id: string, label: string, extra: object = {}): Consumer =>
  ({ kind, id, label, rIops: 1, wIops: 2, rBps: 10, wBps: 20, ...extra }) as Consumer;
const ME = 1000;
const snapshot = (): Snapshot => ({
  type: "snapshot", node: "alpha", at: 5, intervalMs: 1000, source: "proc",
  psi: { some: { avg10: 0, avg60: 0, avg300: 0 }, full: { avg10: 0.5, avg60: 0, avg300: 0 } },
  disks: [
    { name: "nvme0n1", dev: "259:0", mounts: ["/srv/share"], util: 0.2, rIops: 5, wIops: 5, rBps: 50, wBps: 50, queueDepth: 1, rAwaitMs: 1, wAwaitMs: 1, inflight: 1,
      consumers: [
        consumer("path", "path:/srv/share/projects", "/srv/share/projects", { path: "/srv/share/projects" }),
        consumer("process", "pid:11:111", "my-comm", { pid: 11, comm: "my-comm" }),
        consumer("cgroup", "/mine.slice", "mine.slice", { cgroup: "/mine.slice" }),
        consumer("cgroup", "/other.slice/secret-pod", "secret-pod", { cgroup: "/other.slice/secret-pod" }),
        consumer("process", "pid:12:222", "payroll-batch", { pid: 12, comm: "other-comm" }),
        consumer("path", "path:/srv/hr/payroll", "/srv/hr/payroll", { path: "/srv/hr/payroll" }),
      ] },
    { name: "nvme1n1", dev: "259:1", mounts: ["/srv/hr"], util: 0.9, rIops: 50, wIops: 60, rBps: 500, wBps: 600, queueDepth: 4, rAwaitMs: 9, wAwaitMs: 8, inflight: 3,
      consumers: [consumer("path", "path:/srv/hr/payroll", "/srv/hr/payroll", { path: "/srv/hr/payroll" })] },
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
  let t = "";
  while (t.split("\n").filter(Boolean).length < n) {
    const { done, value } = await reader.read();
    if (done) break;
    t += dec.decode(value, { stream: true });
  }
  await reader.cancel();
  return t.split("\n").filter(Boolean).slice(0, n);
}
const readAll = async (res: Response) => (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

/** Processes and cgroups on disk: pid 11 and the cgroup `mine.slice` are the account's (user id ME), pid 12 and `other.slice` are another user's. */
function world() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-view-world-"));
  const procRoot = path.join(root, "proc");
  const cgroupRoot = path.join(root, "cgroup");
  const stat = (start: string) => ["S", ...Array.from({ length: 24 }, (_, i) => (i === 18 ? start : "0"))].join(" ");
  for (const [pid, start, cwd] of [[11, "111", "/srv/hr"], [12, "222", "/srv/hr"], [13, "333", "/srv/share/work"], [14, "444", "/srv/hr"]] as const) {
    fs.mkdirSync(path.join(procRoot, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(procRoot, String(pid), "stat"), `${pid} (c) ${stat(start)}`);
    fs.symlinkSync(cwd, path.join(procRoot, String(pid), "cwd"));
  }
  const group = (name: string, pids: number[]) => {
    fs.mkdirSync(path.join(cgroupRoot, name), { recursive: true });
    fs.writeFileSync(path.join(cgroupRoot, name, "cgroup.procs"), pids.join("\n") + "\n");
  };
  group("mine.slice", [11, 11]);
  group("other.slice/secret-pod", [12]);
  group("work.slice", [13, 12]); // one of them works in a folder the account may open, the other is another user's and works elsewhere
  group("shared.slice", [11, 12]);
  const uids: Record<number, number> = { 11: ME, 12: 2000, 13: 2000, 14: 2000 };
  return { procRoot, cgroupRoot, uidOf: async (pid: number) => uids[pid], done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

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

test("node health: a one-grant account sees its own scan root and mount, the rest as one No access entry, and none of what other folders cause", async () => {
  const seen = await viewNodeStatus(status(), grantOf("/srv/share"));
  assert.deepEqual(seen.roots.map((r) => [r.path, r.restricted]), [["/srv/share", undefined], [NO_ACCESS, true]]);
  assert.deepEqual(seen.watcher.coverage.map((m) => [m.path, m.restricted]), [["/srv/share", undefined], [NO_ACCESS, true]]);
  assert.deepEqual(seen.watcher.unwatchedPaths, [NO_ACCESS]);
  // the counts are of what the account sees; the entry says nothing of how many it stands for
  assert.deepEqual([seen.watcher.mounts, seen.watcher.watched, seen.watcher.covered, seen.watcher.unwatched, seen.watcher.excluded], [1, 1, 1, 0, 0]);
  // what happened in folders the account has no access to (backlog, lost events, journal size, age, lag, overflows, readers, cursors) is hidden
  assert.deepEqual([seen.watcher.backlog, seen.watcher.lostEvents], [0, 0]);
  assert.deepEqual(seen.journal, { serving: true, epoch: "e1", oldestCursor: null, newestCursor: null, oldestAgeMs: 0, bytes: 0, subscribers: { socket: 0, http: 0, internal: 0 }, lagMs: 0, overflows: 0, dropped: 0 });
  assertNoHidden("node health", seen);
  // everything open: the whole picture, no No access entry (but never the other readers' numbers)
  const all = await viewNodeStatus(status(), grantOf("/"));
  assert.deepEqual(all.roots.map((r) => r.path), ["/", "/srv/share", "/srv/hr"]);
  assert.ok(!all.roots.some((r) => r.restricted));
  // nothing open: one No access entry for each list, and only the health of the machine
  const none = await viewNodeStatus(status(), grantOf());
  assert.deepEqual(none.roots.map((r) => r.path), [NO_ACCESS]);
  assert.deepEqual(none.watcher.coverage.map((m) => m.path), [NO_ACCESS]);
  assert.equal(none.watcher.mounts, 0);
  assert.equal(none.watcher.running, true);
});

test("disk pressure: the account's own disk shows its own folders and workloads, and every other part is one No access segment with its load", async () => {
  const w = world();
  try {
    const open = grantOf("/srv/share");
    const workload = workloadAccess({ ...w, uid: ME });
    const seen = await viewSnapshot(snapshot(), open, { top: 20, workload });
    assert.deepEqual(seen.disks.map((d) => d.name), ["nvme0n1", NO_ACCESS]);
    const own = seen.disks[0]!;
    // named: the folder it may open, its own process, its own cgroup
    assert.deepEqual(own.consumers.filter((c) => !c.restricted).map((c) => c.label), ["/srv/share/projects", "my-comm", "mine.slice"]);
    // everything else is one segment that keeps the load (3 consumers of 1, 2, 10 and 20) and names nothing
    const rest = own.consumers.filter((c) => c.restricted);
    assert.equal(rest.length, 1);
    assert.deepEqual([rest[0]!.label, rest[0]!.kind, rest[0]!.rIops, rest[0]!.wIops, rest[0]!.rBps, rest[0]!.wBps], [NO_ACCESS, "path", 3, 6, 30, 60]);
    assert.deepEqual(Object.keys(rest[0]!).sort(), ["id", "kind", "label", "rBps", "rIops", "restricted", "wBps", "wIops"]);
    const disk = seen.disks[1]!;
    assert.deepEqual([disk.dev, disk.mounts, disk.consumers, disk.restricted, disk.util, disk.wIops, disk.wBps], ["", [], [], true, 0.9, 60, 600]);
    assertNoHidden("disk pressure", seen);
    // a disk named in the request that the account may not open does not exist for it
    const asked = await viewSnapshot(snapshot(), open, { disk: "nvme1n1", top: 20, workload });
    assert.deepEqual(asked.disks, []);
    assertNoHidden("disk pressure, hidden disk asked", asked);
    // the top limit applies to what the account may see; the rest joins the No access segment, so the totals stay true
    const top1 = await viewSnapshot(snapshot(), open, { top: 1, workload });
    assert.deepEqual(top1.disks[0]!.consumers.map((c) => c.label), ["/srv/share/projects", NO_ACCESS]);
    const total = (s: Snapshot) => s.disks[0]!.consumers.reduce((t, c) => t + c.wIops, 0);
    assert.equal(total(top1), total(seen));
    // without a user id (a virtual account), no workload is the account's: only folders count
    const noUid = await viewSnapshot(snapshot(), open, { top: 20, workload: workloadAccess({ ...w, uid: undefined }) });
    assert.deepEqual(noUid.disks[0]!.consumers.map((c) => c.label), ["/srv/share/projects", NO_ACCESS]);
    // nothing open: one segment, the whole machine's load, nothing named
    const none = await viewSnapshot(snapshot(), grantOf(), { top: 20 });
    assert.deepEqual(none.disks.map((d) => [d.name, d.restricted, d.consumers.length]), [[NO_ACCESS, true, 0]]);
    assertNoHidden("disk pressure, nothing open", none);
  } finally {
    w.done();
  }
});

test("workloads: by the user id and nothing else: a process, and a cgroup whose processes all run as the account", async () => {
  const w = world();
  try {
    const mine = workloadAccess({ ...w, uid: ME });
    const c = (kind: "process" | "cgroup", id: string, extra: object) => consumer(kind, id, id, extra);
    assert.equal(await mine(c("process", "pid:11:111", { pid: 11 })), true);
    assert.equal(await mine(c("process", "pid:12:222", { pid: 12 })), false, "another user's process");
    assert.equal(await mine(c("process", "pid:11:999", { pid: 11 })), false, "the same number, a later process");
    assert.equal(await mine(c("process", "pid:77:1", { pid: 77 })), false, "a process that is gone");
    assert.equal(await mine(c("cgroup", "/mine.slice", { cgroup: "/mine.slice" })), true);
    assert.equal(await mine(c("cgroup", "/other.slice/secret-pod", { cgroup: "/other.slice/secret-pod" })), false);
    assert.equal(await mine(c("cgroup", "/shared.slice", { cgroup: "/shared.slice" })), false, "one process of another user");
    assert.equal(await mine(c("cgroup", "/work.slice", { cgroup: "/work.slice" })), false);
    assert.equal(await mine(c("cgroup", "/missing.slice", { cgroup: "/missing.slice" })), false);
    assert.equal(await mine(c("cgroup", "/../x", { cgroup: "/../x" })), false);
  } finally {
    w.done();
  }
});

test("workloads: a root daemon whose folder is `/` is nobody's, and a virtual account that shares its runAs user owns no workload", async () => {
  const w = world();
  try {
    // pid 15 is root's (user id 0), a daemon whose working folder is `/`, which every account can list; pid 16 is another account's, with its folder in a granted one
    const uids: Record<number, number> = { 11: ME, 15: 0, 16: 2000 };
    fs.mkdirSync(path.join(w.procRoot, "15"));
    fs.writeFileSync(path.join(w.procRoot, "15", "stat"), `15 (d) ${["S", ...Array.from({ length: 24 }, (_, i) => (i === 18 ? "555" : "0"))].join(" ")}`);
    fs.symlinkSync("/", path.join(w.procRoot, "15", "cwd"));
    fs.mkdirSync(path.join(w.cgroupRoot, "daemon.slice"), { recursive: true });
    fs.writeFileSync(path.join(w.cgroupRoot, "daemon.slice", "cgroup.procs"), "15\n");
    const deps = { ...w, uidOf: async (pid: number) => uids[pid] };
    // the account may list `/` (every account does): that does not make a root service its own
    const mine = workloadAccess({ ...deps, uid: ME });
    assert.equal(await mine(consumer("process", "pid:15:555", "d", { pid: 15 })), false, "a root process with its folder at /");
    assert.equal(await mine(consumer("cgroup", "/daemon.slice", "d", { cgroup: "/daemon.slice" })), false, "a root service with its folder at /");
    assert.equal(await mine(consumer("process", "pid:11:111", "m", { pid: 11 })), true, "its own is still its own");
    // a virtual account runs as a user that other accounts share: it has no user id of its own (the agent gives none), so no process is its own
    const virtual = workloadAccess({ ...deps, uid: undefined });
    assert.equal(await virtual(consumer("process", "pid:11:111", "m", { pid: 11 })), false, "the process of the shared runAs user");
    assert.equal(await virtual(consumer("cgroup", "/mine.slice", "m", { cgroup: "/mine.slice" })), false);
  } finally {
    w.done();
  }
});

test("filesystem levels: the account's own mount, and the rest as one No access filesystem with the summed sizes", async () => {
  const seen = await viewFilesystems<FsEntry>(filesystems(), grantOf("/srv/share"));
  assert.deepEqual(seen.map((f) => [f.path, f.restricted]), [["/srv/share", undefined], [NO_ACCESS, true]]);
  assert.deepEqual([seen[1]!.sizeBytes, seen[1]!.availBytes, seen[1]!.level, seen[1]!.loss1h], [10, 1, "critical", 9]);
  assertNoHidden("filesystems", seen);
  assert.deepEqual((await viewFilesystems(filesystems(), grantOf("/"))).map((f) => f.path), ["/srv/share", "/srv/hr"]);
  assert.deepEqual((await viewFilesystems(filesystems(), grantOf())).map((f) => f.path), [NO_ACCESS]);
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
  // a hidden event is said to be hidden, and carries nothing
  assert.deepEqual(await viewChangeLines(events()[1]!, grantOf("/srv/share")), { out: null, hidden: true });
  // a move into a hidden folder shows the delete at the old place with the labels of the old place only
  const moved = ev(20, "move", { path: "/srv/hr/payroll/x", from: "/srv/share/x", labels: { team: "payroll" }, fromLabels: { team: "share" } });
  assert.deepEqual(JSON.parse((await viewChangeLine(moved, grantOf("/srv/share")))!).labels, { team: "share" });
  assertNoHidden("move into a hidden folder", await viewChangeLine(moved, grantOf("/srv/share")));
  const movedNoLabels = ev(21, "move", { path: "/srv/hr/payroll/x", from: "/srv/share/x", labels: { team: "payroll" } });
  assert.ok(!("labels" in JSON.parse((await viewChangeLine(movedNoLabels, grantOf("/srv/share")))!)), "the labels of the hidden new place are never used");
});

test("live events: the cursors of an account are its own, so the gaps cannot be used to count the events it was not shown", async () => {
  const key = viewCursorKey(T, { kind: "virt", name: "sharer" });
  const other = viewCursorKey(T, { kind: "virt", name: "someone-else" });
  // one visible event, then 50 events in a folder it has no access to, then one visible event
  const lines = [ev(1, "create", { path: "/srv/share/a" }), ...Array.from({ length: 50 }, (_, i) => ev(2 + i, "create", { path: `/srv/hr/f${i}` })), ev(52, "create", { path: "/srv/share/b" }),
    JSON.stringify({ kind: "lagged", cursors: { alpha: "alpha:e1:51" }, reason: "slow" })];
  const open = cachedOpen(grantOf("/srv/share"));
  const out = (await Promise.all(lines.map((l) => viewChangeLines(l, open, key)))).flatMap((r) => (r.out ? [JSON.parse(r.out) as Record<string, unknown>] : []));
  const [a, b, lagged] = out as [{ cursor: string }, { cursor: string }, { cursors: Record<string, string> }];
  const seq = (c: string) => Number(c.split(":").pop());
  assert.match(a.cursor, /^alpha:e1:\d{1,15}$/, "the shape the hub reads");
  assert.notEqual(seq(b.cursor) - seq(a.cursor), 51, "the difference of the two cursors is not the number of events");
  assert.notEqual(seq(a.cursor), 1);
  assert.notEqual(seq(b.cursor), 52);
  // the agent reads its own cursor back (a resume), and only this account's: another account's key gives nothing it could use
  assert.equal(openCursor(a.cursor, key), "alpha:e1:1");
  assert.equal(openCursor(b.cursor, key), "alpha:e1:52");
  assert.notEqual(openCursor(a.cursor, other), "alpha:e1:1");
  // a lagged line carries an opaque cursor too, never the cursor of a hidden event
  assert.equal(openCursor(lagged.cursors.alpha!, key), "alpha:e1:51");
  assert.notEqual(lagged.cursors.alpha, "alpha:e1:51");
  // the permutation is a bijection on the cursors in use
  const seen = new Set<string>();
  for (let n = 0; n < 2000; n++) {
    const sealed = sealCursor(`alpha:e1:${n}`, key);
    assert.equal(openCursor(sealed, key), `alpha:e1:${n}`);
    seen.add(sealed);
  }
  assert.equal(seen.size, 2000);
  // not a cursor: left as it is
  assert.equal(sealCursor("not a cursor", key), "not a cursor");
  // there is no public key: without the agent token there is no cursor key
  assert.throws(() => viewCursorKey(undefined, { kind: "virt", name: "x" }), /agent token/);
  assert.throws(() => viewCursorKey("", { kind: "virt", name: "x" }), /agent token/);
});

test("live events: a delete in a folder that is gone is still shown, from the earlier answer; a folder whose mode was revoked is not", async () => {
  let now = 0;
  let exists = true;
  let revoked = false;
  const open = cachedOpen(async (paths) => paths.map((p) => exists && !revoked && p.startsWith("/srv/share")), () => now, 1000);
  open.gone = async () => !exists; // ENOENT only
  assert.ok(await viewChangeLine(ev(1, "create", { path: "/srv/share/d/a.txt" }), open));
  exists = false; // the folder is removed: it cannot be opened now
  now = 5000;
  assert.ok(await viewChangeLine(ev(2, "delete", { path: "/srv/share/d/a.txt" }), open), "the delete of the file is shown");
  assert.ok(await viewChangeLine(ev(3, "delete", { path: "/srv/share/d", dir: true }), open), "so is the delete of the folder itself");
  // a folder the account never had is not shown, and a create in the gone folder is not either
  assert.equal(await viewChangeLine(ev(4, "delete", { path: "/srv/hr/x" }), open), null);
  assert.equal(await viewChangeLine(ev(5, "create", { path: "/srv/share/d/new.txt" }), open), null);
  // the folder still exists, but the account's mode was revoked: its deletes are not shown
  exists = true;
  revoked = true;
  now = 9000;
  assert.equal(await viewChangeLine(ev(6, "delete", { path: "/srv/share/d/b.txt" }), open), null, "a revoked folder is not a gone folder");
});

test("an NDJSON body is filtered line by line across chunk edges, the checks of a chunk go out together, and the server drops the rest", async () => {
  const lines = events();
  const joined = lines.join("\n") + "\n";
  const cut = joined.indexOf("salaries") + 3; // in the middle of a hidden line
  const body = new ReadableStream<Uint8Array>({ start(c) { const e = new TextEncoder(); c.enqueue(e.encode(joined.slice(0, cut))); c.enqueue(e.encode(joined.slice(cut))); c.close(); } });
  const calls: string[][] = [];
  const open = cachedOpen(async (paths) => (calls.push(paths), grantOf("/srv/share")(paths)));
  const out = await new Response(filterNdjson(body, async (l) => (await viewChangeLines(l, open)).out, async (chunk) => { await open(chunk.flatMap(changePaths)); })).text();
  assertNoHidden("filtered body", out);
  assert.equal(out.trim().split("\n").length, 7);
  assert.ok(calls.length <= 2, `one worker call for each chunk, not for each line (${calls.length})`);
  // a hundred lines of one folder: one call
  const many = Array.from({ length: 100 }, (_, i) => ev(i + 1, "create", { path: `/srv/share/d/f${i}` }));
  const counted: string[][] = [];
  const open2 = cachedOpen(async (paths) => (counted.push(paths), grantOf("/srv/share")(paths)));
  const result = await new Response(filterNdjson(bodyOf(many), async (l) => (await viewChangeLines(l, open2)).out, async (chunk) => { await open2(chunk.flatMap(changePaths)); })).text();
  assert.equal(result.trim().split("\n").length, 100);
  assert.equal(counted.length, 1);
});

// ---- the agent's routes ----

/** An agent's view routes with the account's folder check stubbed. `claim` is what the hub signed; `open` is what the account may open. */
function agentApp(claim: Partial<UserClaim> | null, open: Open | (() => never), auth = true, batches?: string[][]) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    if (claim) c.set("user", { kind: "sys", name: c.req.header("x-account") ?? "reader", epoch: 1, iat: Date.now(), ...claim } as UserClaim);
    await next();
  });
  const sub = (() => {
    const queue: (Buffer[] | null)[] = [(batches?.[0] ?? events()).map((l) => Buffer.from(l + "\n")), null];
    return { next: async () => queue.shift() ?? null, close: () => undefined };
  })();
  const collector = {
    read: async () => snapshot(), format: (s: Snapshot) => JSON.stringify(s),
    subscribe: (fn: (s: Snapshot) => void) => { setTimeout(() => fn(snapshot()), 0); return () => undefined; },
  };
  registerStatusViewRoutes(app, {
    auth, node: "alpha", token: T, status: async () => status(), bus: { subscribe: async () => sub } as never, collector: collector as never,
    fsPressure: { current: async () => filesystems() } as never,
    access: { canList: async (_c: unknown, paths: string[]) => (await (open as Open)(paths)), inside: () => undefined, uid: async () => ME } as never,
    procRoot: "/nonexistent-proc", cgroupRoot: "/nonexistent-cgroup",
  });
  app.onError((e, c) => c.json({ error: e.message }, 503));
  return app;
}
const everyRoute = Object.values(VIEW_PATHS);

test("the agent answers the view routes only to a call with the storage view claim, and never when sign-in is off", async () => {
  for (const claim of [null, {}, { storageGroups: true }]) {
    for (const p of everyRoute) assert.equal((await agentApp(claim as never, grantOf("/")).request(p)).status, 403, `${p} ${JSON.stringify(claim)}`);
  }
  assert.equal(verifyClaim(signClaim({ kind: "sys", name: "x", epoch: 1, iat: Date.now(), storageView: true }, T), T, Date.now())?.storageView, true);
  // sign-in off: no account whose folders could be checked, so a claim that arrives is refused (fail closed)
  for (const p of everyRoute) {
    const res = await agentApp({ storageView: true }, grantOf("/"), false).request(p);
    assert.equal(res.status, 403, p);
    assertNoHidden(p, await res.text());
  }
});

test("agent: a one-grant virtual account gets its own drive in node health, disk pressure and live events, and nothing of the other drive", async () => {
  const app = agentApp({ storageView: true, name: "sharer" }, grantOf("/srv/share"));
  const health = await (await app.request(VIEW_PATHS.nodeStatus)).json() as NodeStatus;
  assert.deepEqual(health.roots.map((r) => r.path), ["/srv/share", NO_ACCESS]);
  assertNoHidden("health", health);
  const pressure = await (await app.request(VIEW_PATHS.diskPressure + "?top=20")).text();
  assert.deepEqual((JSON.parse(pressure) as Snapshot).disks.map((d) => d.name), ["nvme0n1", NO_ACCESS]);
  assertNoHidden("pressure", pressure);
  const levels = await (await app.request(VIEW_PATHS.pressure)).json() as { node: string; filesystems: { path: string }[] };
  assert.deepEqual([levels.node, levels.filesystems.map((f) => f.path)], ["alpha", ["/srv/share", NO_ACCESS]]);
  assertNoHidden("levels", levels);
  const first = await firstLines(await app.request(VIEW_PATHS.diskPressureStream + "?top=20"), 2);
  assert.equal(first[0], '{"type":"ready"}');
  assertNoHidden("pressure stream", first.join("\n"));
  assert.deepEqual((JSON.parse(first[1]!) as Snapshot).disks.map((d) => d.name), ["nvme0n1", NO_ACCESS]);
  // the events: what it may see, and one "No access" line (at most once a second) where events were hidden
  const changes = await readAll(await app.request(VIEW_PATHS.changes));
  assert.deepEqual(changes.map((e) => e.kind), ["create", "noaccess", "move", "delete", "pressure", "ready", "overflow", "ping"]);
  assertNoHidden("changes", changes);
  assert.ok(!("cursor" in changes.find((e) => e.kind === "noaccess")!));
});

test("agent: 50 hidden events between two visible ones give one No access line and cursors that do not show the count", async () => {
  const lines = [ev(1, "create", { path: "/srv/share/a" }), ...Array.from({ length: 50 }, (_, i) => ev(2 + i, "create", { path: `/srv/hr/f${i}` })), ev(52, "create", { path: "/srv/share/b" })];
  const app = agentApp({ storageView: true, name: "sharer" }, grantOf("/srv/share"), true, [lines]);
  const out = await readAll(await app.request(VIEW_PATHS.changes));
  assert.deepEqual(out.map((e) => e.kind), ["create", "noaccess", "create"]);
  const key = viewCursorKey(T, { kind: "sys", name: "sharer" });
  const [a, , b] = out as { cursor: string }[];
  assert.equal(openCursor(a!.cursor, key), "alpha:e1:1");
  assert.equal(openCursor(b!.cursor, key), "alpha:e1:52");
  assert.notEqual(Number(b!.cursor.split(":")[2]) - Number(a!.cursor.split(":")[2]), 51);
  // a resume with something that is not a cursor is refused, not guessed
  assert.equal((await app.request(VIEW_PATHS.changes + "?since=garbage")).status, 400);
});

test("agent: an account that may open nothing gets one No access part of load, no root, and no event with a name", async () => {
  const app = agentApp({ storageView: true }, grantOf());
  const health = await (await app.request(VIEW_PATHS.nodeStatus)).json() as NodeStatus;
  assert.deepEqual(health.roots.map((r) => r.path), [NO_ACCESS]);
  const pressure = JSON.parse(await (await app.request(VIEW_PATHS.diskPressure)).text()) as Snapshot;
  assert.deepEqual(pressure.disks.map((d) => d.name), [NO_ACCESS]);
  const levels = await (await app.request(VIEW_PATHS.pressure)).json() as { filesystems: { path: string; restricted?: boolean }[] };
  assert.deepEqual(levels.filesystems.map((f) => [f.path, f.restricted]), [[NO_ACCESS, true]]);
  const changes = await readAll(await app.request(VIEW_PATHS.changes));
  assert.deepEqual(changes.map((e) => e.kind), ["noaccess", "ready", "overflow", "ping"]);
  for (const body of [health, pressure, changes]) assertNoHidden("nothing open", body);
});

test("agent: when the account's folders cannot be checked, no answer is sent, in a stream too (fail closed)", async () => {
  const app = agentApp({ storageView: true }, () => { throw new Error("account lookup failed"); });
  for (const p of [VIEW_PATHS.nodeStatus, VIEW_PATHS.diskPressure, VIEW_PATHS.pressure]) {
    const res = await app.request(p);
    assert.equal(res.status, 503, p);
    assertNoHidden(p, await res.text());
  }
  // the streams: the answer starts, and then the body fails before any line of data
  for (const p of [VIEW_PATHS.changes, VIEW_PATHS.diskPressureStream]) {
    const res = await app.request(p);
    let got = "";
    try {
      const reader = res.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += new TextDecoder().decode(value);
      }
    } catch {
      /* the body failed: the account has nothing */
    }
    assertNoHidden(p, got);
    assert.ok(!got.includes("/srv/share") && !got.includes("nvme0n1"), `${p}: no data line came before the failure`);
  }
});

test("agent: at most 32 pressure streams are open for one account; another account is not held back by it", async () => {
  const a = agentApp({ storageView: true }, grantOf("/srv/share"));
  const as = (name: string) => ({ headers: { "x-account": name } });
  const open: Response[] = [];
  for (let i = 0; i < 32; i++) open.push(await a.request(VIEW_PATHS.diskPressureStream, as("alice")));
  assert.ok(open.every((r) => r.status === 200));
  assert.equal((await a.request(VIEW_PATHS.diskPressureStream, as("alice"))).status, 429);
  const bob = await a.request(VIEW_PATHS.diskPressureStream, as("bob"));
  assert.equal(bob.status, 200, "another account is not held back");
  await bob.body?.cancel();
  for (const r of open) await r.body?.cancel();
  const again = await a.request(VIEW_PATHS.diskPressureStream, as("alice"));
  assert.equal(again.status, 200, "a closed stream frees its place");
  await again.body?.cancel();
});

test("the real agent (sign-in on, a system account) answers a signed storage view claim for node health and events, never the full data", async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-view-agent-")));
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: work, FILEDECK_NODE: "n", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_EVENTS_JOURNAL_BYTES: "0" } as never));
  try {
    const head = (extra: Partial<UserClaim>) => ({ authorization: `Bearer ${T}`, [USER_HEADER]: signClaim({ kind: "sys", name: "reader", epoch: 1, iat: Date.now(), ...extra }, T) });
    for (const p of [VIEW_PATHS.nodeStatus, VIEW_PATHS.changes]) {
      assert.equal((await agent.request(p, { headers: head({}) })).status, 403, `${p} without the claim`);
      assert.equal((await agent.request(p, { headers: head({ storageGroups: true }) })).status, 403, `${p} with the groups claim`);
      assert.equal((await agent.request(p, { headers: { authorization: `Bearer ${T}` } })).status, 401, `${p} with no account`);
      assert.equal((await agent.request(p, { headers: head({ admin: true }) })).status, 403, `${p} an administrator claim alone is not a view`);
    }
    // with the claim: the account's folders are checked by its own worker. Where that cannot run (no sandbox here) the answer fails closed;
    // where it can, the account is a stranger to this root, and the answer holds nothing but No access. Either way: no root or mount of the node.
    const res = await agent.request(VIEW_PATHS.nodeStatus, { headers: head({ storageView: true }) });
    const body = await res.text();
    assert.ok(!body.includes(work), "the node's own folder is not named");
    const full = await agent.request("/api/node-status", { headers: head({ storageView: true }) });
    assert.equal(full.status, 403, "the view claim does not open the full route");
    const stream = await agent.request(VIEW_PATHS.changes, { headers: head({ storageView: true }) });
    assert.ok([200, 503, 502, 500].includes(stream.status));
    await stream.body?.cancel().catch(() => undefined);
  } finally {
    await (agent as unknown as { close(): Promise<void> }).close();
    fs.rmSync(work, { recursive: true, force: true });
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
      if (p === "/api/info") return Response.json({ node });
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
  assert.deepEqual((JSON.parse(by["/api/status"]!.text) as { nodes: { node: string; status: NodeStatus }[] }).nodes.map((n) => [n.node, n.status.roots.map((r) => r.path)]), [["alpha", ["/srv/share", NO_ACCESS]]]);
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
  assert.deepEqual(nodes.map((n) => [n.node, n.status.roots.map((r) => r.path)]), [["alpha", ["/srv/share", NO_ACCESS]], ["beta", [NO_ACCESS]]]);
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
  assert.deepEqual((JSON.parse(health.text) as { nodes: { status: NodeStatus }[] }).nodes.map((n) => n.status.roots.map((r) => r.path)), [[NO_ACCESS]]);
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
  assert.deepEqual((JSON.parse(node.text) as NodeStatus).roots.map((r) => r.path), ["/srv/share", NO_ACCESS]);
  assert.ok(f.called.every((c) => c.path === VIEW_PATHS.nodeStatus || !["/api/node-status", "/api/v1/pressure"].includes(c.path)));
});

test("hub: a node that does not exist and a node the account may not use get the same answer on every status route, so the status code never tells which names exist", async (t) => {
  const f = await fixture(t);
  const user = f.virt("sharer", { alpha: ["/srv/share"] });
  const routes = (node: string) => [
    `/api/v1/changes?node=${node}`, `/api/v1/disk-pressure?node=${node}&top=20`, `/api/v1/disk-pressure/nodes?node=${node}`, `/api/v1/disk-pressure/stream?node=${node}`,
    `/api/status?node=${node}`, `/api/nodes/${node}/api/v1/pressure`,
  ];
  const unknown = routes("nosuchnode");
  const hidden = routes("beta");
  for (let i = 0; i < unknown.length; i++) {
    const a = await f.get(user, unknown[i]!);
    const b = await f.get(user, hidden[i]!);
    assert.equal(a.status, 403, unknown[i]);
    assert.equal(b.status, a.status, `${hidden[i]}: the status differs for a node that exists`);
    assert.equal(b.text, a.text, `${hidden[i]}: the body differs for a node that exists`);
    assert.ok(!a.text.includes("nosuchnode") && !b.text.includes("beta"), "the name is not echoed");
  }
  assert.ok(f.called.every((c) => c.node === "alpha"), "no agent of a node the account may not use is asked");
  // an administrator is told the same for a node that does not exist (it has no node it may not use)
  await f.hub.presence!.refresh("operator");
  const admin = f.sys("operator");
  assert.equal((await f.get(admin, "/api/v1/changes?node=nosuchnode")).status, 403);
  assert.equal((await f.get(admin, "/api/v1/disk-pressure/nodes?node=nosuchnode")).status, 403);
});

test("live events: a filter on a hidden folder does not change what the account is sent (real bus): a matching and a non-matching hidden create give the same output", async () => {
  const { EventBus } = await import("../src/events/bus.ts");
  const run = async (hiddenPath: string, query: string) => {
    const bus = new EventBus({ node: "alpha", journal: { dir: null }, pingMs: 120 });
    try {
      const app = agentApp({ storageView: true, name: "sharer" }, grantOf("/srv/share"));
      // the same route as the agent's, on the real bus
      const real = new Hono();
      real.use("*", async (c, next) => {
        c.set("user", { kind: "sys", name: "sharer", epoch: 1, iat: Date.now(), storageView: true } as UserClaim);
        await next();
      });
      registerStatusViewRoutes(real, {
        auth: true, node: "alpha", token: T, status: async () => status(), bus,
        access: { canList: async (_c: unknown, paths: string[]) => grantOf("/srv/share")(paths), inside: () => undefined, uid: async () => ME } as never,
      });
      void app;
      const res = await real.request(VIEW_PATHS.changes + query);
      const reader = res.body!.getReader();
      const lines: string[] = [];
      let text = "";
      const done = (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
        }
      })();
      await new Promise((r) => setTimeout(r, 60));
      bus.publish({ kind: "create", path: hiddenPath, dir: false });
      await new Promise((r) => setTimeout(r, 400));
      await reader.cancel();
      await done.catch(() => undefined);
      lines.push(...text.split("\n").filter(Boolean));
      return lines.map((l) => JSON.parse(l) as Record<string, unknown>).map(({ cursor: _c, time: _t, ...rest }) => rest);
    } finally {
      await bus.close();
    }
  };
  const glob = "?glob=" + encodeURIComponent("/srv/hr/**/salaries*.csv");
  const matching = await run("/srv/hr/payroll/salaries2026.csv", glob);
  const other = await run("/srv/hr/payroll/readme.txt", glob);
  assert.deepEqual(matching, other, "the output must not depend on whether a hidden file matches the filter");
  // what the account is told: that something it has no access to happened, and nothing else (pings may follow when the stream is idle)
  assert.deepEqual(matching.filter((e) => e.kind === "noaccess"), [{ kind: "noaccess" }]);
  assert.ok(matching.every((e) => ["noaccess", "ping", "ready"].includes(e.kind as string)), JSON.stringify(matching));
  assertNoHidden("filtered stream", matching);
  // without any filter the output is the same as with one: the filter is applied to what the account may see
  assert.deepEqual(await run("/srv/hr/payroll/salaries2026.csv", ""), matching);
});

test("live events: the account's own prefix, glob and label apply to what it may see", async () => {
  const lines = [ev(1, "create", { path: "/srv/share/projects/a.txt" }), ev(2, "create", { path: "/srv/share/docs/b.txt" }), ev(3, "create", { path: "/srv/hr/x/salaries.csv" }),
    ev(4, "create", { path: "/srv/share/projects/c.csv", labels: { team: "p" } })];
  const kinds = async (query: string) => {
    const app = agentApp({ storageView: true, name: "sharer" }, grantOf("/srv/share"), true, [lines]);
    return (await readAll(await app.request(VIEW_PATHS.changes + query))).map((e) => e.path ?? e.kind);
  };
  assert.deepEqual(await kinds(""), ["/srv/share/projects/a.txt", "/srv/share/docs/b.txt", "noaccess", "/srv/share/projects/c.csv"]);
  assert.deepEqual(await kinds("?prefix=/srv/share/projects"), ["/srv/share/projects/a.txt", "noaccess", "/srv/share/projects/c.csv"]);
  assert.deepEqual(await kinds("?glob=" + encodeURIComponent("**/*.csv")), ["noaccess", "/srv/share/projects/c.csv"]);
  assert.deepEqual(await kinds("?label=team:p"), ["noaccess", "/srv/share/projects/c.csv"]);
  // a filter that names only the hidden folder shows the account nothing but the same marker
  assert.deepEqual(await kinds("?prefix=/srv/hr"), ["noaccess"]);
});
