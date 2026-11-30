import assert from "node:assert/strict";
import { test } from "node:test";
import { groupStorage, type StoredGroupSize } from "../src/group-engine.ts";
import { GroupFill, type FillHost, type FillOutcome, type GroupVisit, type LiveScan } from "../src/group-fill.ts";
import type { GroupMount } from "../src/group-mounts.ts";
import { parseGroupRules, type GroupRule } from "../src/group-rules.ts";
import type { StorageGroup } from "../src/group-types.ts";

const settle = () => new Promise((r) => setImmediate(r));
const row = (fields: Partial<StoredGroupSize> = {}): StoredGroupSize =>
  ({ bytes: 10, dev: 2049, scannedAt: 100, stale: false, errors: 0, files: 1, links: 0, linkChecked: 1, ...fields });
const rules = (...list: { name: string; paths: string[] }[]): GroupRule[] =>
  list.map((r) => ({ ...r, exclude: [], labels: {} }));

/**
 * A fill over a table of stored rows: the survey reads the rules' paths from it, as the group engine does. The host is a queue by hand: `busy` is whether another
 * job is queued or running, `ends` ends the scan that runs.
 */
function fixture(stored: Record<string, StoredGroupSize | null>, answer: (p: string) => "started" | "live" | "refused" | "skipped" = () => "started", o: { revalidateMs?: number } = {}) {
  const started: string[] = [];
  const live = new Map<string, LiveScan>();
  const state = { busy: false, ends: new Map<string, (outcome: FillOutcome) => void>(), idle: undefined as undefined | (() => void), logs: [] as string[] };
  const host: FillHost = {
    idle: () => !state.busy,
    onIdle: (cb) => void (state.idle = cb),
    start: (p, ended) => {
      const a = answer(p);
      if (a === "started") {
        started.push(p);
        state.ends.set(p, ended);
        live.set(p, { state: "running", entries: 0, bytes: 0 });
      }
      return a;
    },
    live: (p) => live.get(p),
  };
  const fill = new GroupFill({
    host, now: () => 1_000_000, stored: async (p) => stored[p] ?? null, revalidateMs: o.revalidateMs, log: (l) => state.logs.push(l),
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: stored[path] ?? null, group: rule.name }))),
  });
  const end = (p: string, outcome: FillOutcome = "done") => {
    live.delete(p);
    state.ends.get(p)!(outcome);
  };
  return { fill, started, live, state, end, stored };
}

test("rules with some paths not stored list exactly those paths, once, and scan them one at a time", async () => {
  const f = fixture({ "/data/a": row(), "/data/b": null, "/data/c": row() });
  const set = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "B", paths: ["/data/c", "/data/d"] });
  assert.deepEqual(await f.fill.load(set), ["/data/b", "/data/d"]);
  await settle();
  assert.deepEqual(f.started, ["/data/b"], "one scan runs; the other waits in the list, not in the job queue");
  assert.deepEqual(f.fill.pending, ["/data/d"]);
  // loaded again (the file was touched, or the agent asked twice): nothing is listed twice, even though the sizes are still not stored
  assert.deepEqual(await f.fill.load(set), []);
  f.end("/data/b");
  await settle();
  assert.deepEqual(f.started, ["/data/b", "/data/d"], "the next scan starts when that job ends");
  f.end("/data/d");
  await settle();
  assert.deepEqual(f.started, ["/data/b", "/data/d"]);
  assert.deepEqual(f.fill.pending, []);
  assert.ok(f.state.logs.some((l) => /size scan of \/data\/b started/.test(l)) && f.state.logs.some((l) => /size scan of \/data\/b done after/.test(l)), "each start and end is logged");
});

test("no scan starts while another job is queued or running, and the next one starts when the queue is idle", async () => {
  const f = fixture({ "/a": null, "/b": null });
  f.state.busy = true; // a person's job is live
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/a", "/b"] })), ["/a", "/b"]);
  assert.deepEqual(f.started, [], "nothing is queued behind it: no job exists, so no lock is held");
  assert.deepEqual(f.fill.pending, ["/a", "/b"]);
  f.state.busy = false;
  f.state.idle!();
  await settle();
  assert.deepEqual(f.started, ["/a"]);
  // another job arrives while the fill job runs: the next scan waits until the queue is idle again
  f.state.busy = true;
  f.end("/a");
  await settle();
  assert.deepEqual(f.started, ["/a"]);
  f.state.busy = false;
  f.state.idle!();
  await settle();
  assert.deepEqual(f.started, ["/a", "/b"]);
});

test("a rules change lists only the new paths", async () => {
  const f = fixture({ "/data/a": null, "/data/b": null });
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/data/a"] })), ["/data/a"]);
  await settle();
  f.end("/data/a");
  const changed = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "N", paths: ["/data/new"] });
  assert.deepEqual(await f.fill.load(changed), ["/data/b", "/data/new"]);
  await settle();
  f.end("/data/b");
  await settle();
  f.end("/data/new");
  await settle();
  // a path that a rule gave up is left alone, and stays asked for when it comes back
  assert.deepEqual(await f.fill.load(rules({ name: "N", paths: ["/data/new"] })), []);
  assert.deepEqual(await f.fill.load(changed), []);
  assert.deepEqual(f.started, ["/data/a", "/data/b", "/data/new"]);
});

test("a stale size is scanned again, unless its walk met errors or it is younger than the revalidate interval", async () => {
  const old = { scannedAt: 1_000_000 - 3_600_000 };
  const f = fixture({ "/s": row({ stale: true, ...old }), "/e": row({ stale: true, errors: 3, ...old }), "/ok": row(), "/young": row({ stale: true, scannedAt: 1_000_000 - 60_000 }) }, () => "started", { revalidateMs: 1_800_000 });
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/s", "/e", "/ok", "/young"] })), ["/s"]);
});

test("a scan that is queued or running already is not started again; a stopping process asks again at the next load", async () => {
  let mode: "live" | "refused" | "started" = "live";
  const f = fixture({ "/a": null }, () => mode);
  const set = rules({ name: "A", paths: ["/a"] });
  await f.fill.load(set);
  assert.deepEqual(f.started, []);
  // (a live scan counts as asked: it will store the size)
  mode = "started";
  assert.deepEqual(await f.fill.load(set), []);
  assert.deepEqual(f.started, []);
  // a size that a scan of the host already produces is not listed
  const g = fixture({ "/b": null });
  g.live.set("/b", { state: "running", entries: 1, bytes: 1 });
  assert.deepEqual(await g.fill.load(rules({ name: "B", paths: ["/b"] })), []);
  const h = fixture({ "/b": null, "/c": null }, () => "refused");
  await h.fill.load(rules({ name: "B", paths: ["/b", "/c"] }));
  assert.deepEqual(h.fill.pending, [], "the list is dropped: this process is stopping");
  const again = fixture({ "/b": null });
  assert.deepEqual(await again.fill.load(rules({ name: "B", paths: ["/b"] })), ["/b"]);
});

test("a scan that failed is asked for again at the next load; one that is done is not", async () => {
  const f = fixture({ "/a": null, "/b": null, "/c": null });
  const set = rules({ name: "A", paths: ["/a", "/b", "/c"] });
  await f.fill.load(set);
  await settle();
  f.end("/a", "failed");
  await settle();
  f.end("/b", "done");
  await settle();
  f.end("/c", "done");
  await settle();
  assert.deepEqual(f.started, ["/a", "/b", "/c"]);
  assert.deepEqual(await f.fill.load(set), ["/a"], "a failed scan is asked for again at the next load, a done one is not");
  assert.ok(f.state.logs.some((l) => /size scan of \/a failed after/.test(l)));
});

test("two loads at once are read one after the other", async () => {
  const f = fixture({ "/a": null });
  const set = rules({ name: "A", paths: ["/a"] });
  const [one, two] = await Promise.all([f.fill.load(set), f.fill.load(set)]);
  await settle();
  assert.deepEqual([one, two], [["/a"], []]);
});

const group = (name: string, fields: Partial<StorageGroup> = {}): StorageGroup =>
  ({ name, bytes: 0, scannedAt: null, stale: false, notStored: true, errors: 0, hardLinks: "unknown", ...fields });
const drive = (groups: StorageGroup[]) => ({ id: "d", devices: [], mounts: ["/"], usedBytes: 100, capacityBytes: 200, overageBytes: 0, groups });

test("a group whose folders are being scanned says so, with progress, in place of not stored", async () => {
  const f = fixture({});
  const visits: GroupVisit[] = [
    { path: "/a", row: null, group: "Scanned" }, { path: "/b", row: row(), group: "Scanned" }, { path: "/c", row: null, group: "Scanned" },
    { path: "/d", row: null, group: "Waiting" }, { path: "/e", row: null, group: "Failed" }, { path: "/f", row: row(), group: "Fine" },
  ];
  f.live.set("/a", { state: "running", entries: 1200, bytes: 4096 });
  f.live.set("/c", { state: "queued", entries: 0, bytes: 0 });
  f.live.set("/d", { state: "queued", entries: 0, bytes: 0 });
  const groups = [group("Scanned"), group("Waiting"), group("Failed"), group("Fine", { notStored: false, bytes: 10 }), group("Unattributed", { unattributed: true, notStored: false })];
  f.fill.annotate([drive(groups)], visits);
  const by = Object.fromEntries(groups.map((g) => [g.name, g.scanning]));
  assert.deepEqual(by.Scanned, { state: "scanning", folders: 3, done: 1, entries: 1200, bytes: 4096 });
  assert.deepEqual(by.Waiting, { state: "queued", folders: 1, done: 0, entries: 0, bytes: 0 });
  assert.equal(by.Failed, undefined); // no scan runs for it: it stays "not stored"
  assert.equal(by.Fine, undefined);
  assert.equal(by.Unattributed, undefined);
});

// The real group engine: the folders that a group needs a stored size of are the ones the fill asks for.
const root: GroupMount = { id: 1, mountpoint: "/", root: "/", device: "/dev/disk1", dev: "8:1", fsKey: "fs1", fstype: "ext4", drives: [{ name: "disk", model: "Drive" }] };
const other: GroupMount = { ...root, id: 2, mountpoint: "/data/other", dev: "8:2", fsKey: "fs2", device: "/dev/disk2" };

async function visitsOf(set: GroupRule[], stored: Record<string, StoredGroupSize>, mounts: GroupMount[] = [root], gone: string[] = []) {
  const visits: GroupVisit[] = [];
  await groupStorage(mounts, set, async (p) => stored[p] ?? null, async () => ({ used: 100, capacity: 400 }), () => true,
    async (p) => (gone.includes(p) ? null : mounts.find((m) => m.mountpoint !== "/" && (p === m.mountpoint || p.startsWith(m.mountpoint + "/")))?.dev === "8:2" ? 2050 : 2049),
    (path, r, g) => void visits.push({ path, row: r, group: g }));
  return visits.map((v) => [v.path, v.row ? "stored" : "missing", v.group]);
}

test("the engine names the rule paths, their exclusions, the rule paths and the mounts inside them, even when the parent is not stored; never a mount boundary or a folder that is gone", async () => {
  const set = parseGroupRules(JSON.stringify({ n: [
    { name: "A", paths: ["/data", "/gone"], exclude: ["/data/tmp"] },
    { name: "B", paths: ["/data/keep"] },
  ] }), "n");
  assert.deepEqual(await visitsOf(set, { "/data/keep": row() }, [root, other], ["/gone"]), [
    ["/data", "missing", "A"], ["/data/tmp", "missing", "A"], ["/data/keep", "stored", "A"], ["/data/keep", "stored", "B"],
    // (a mount of another filesystem inside a group folder is sized on its own)
    ["/data/other", "missing", "A"],
  ]);
  const stored = await visitsOf(set, { "/data": row(), "/data/tmp": row(), "/data/keep": row(), "/data/other": row({ dev: 2050 }) }, [root, other], ["/gone"]);
  assert.ok(stored.every(([, state]) => state === "stored"));
});

test("a folder that waits in the fill's list shows as queued, with no job behind it", async () => {
  const f = fixture({ "/w": null });
  f.state.busy = true;
  await f.fill.load(rules({ name: "Waits", paths: ["/w"] }));
  await settle();
  const groups = [group("Waits")];
  f.fill.annotate([drive(groups)], [{ path: "/w", row: null, group: "Waits" }]);
  assert.deepEqual(groups[0]!.scanning, { state: "queued", folders: 1, done: 0, entries: 0, bytes: 0 });
});

test("at start only the folders with no stored size are listed; the stale ones come with the load after the watcher is ready", async () => {
  const old = { scannedAt: 1_000_000 - 3_600_000 };
  const f = fixture({ "/none": null, "/stale": row({ stale: true, ...old }), "/ok": row() });
  const set = rules({ name: "A", paths: ["/none", "/stale", "/ok"] });
  assert.deepEqual(await f.fill.load(set, { stale: false }), ["/none"]);
  await settle();
  f.end("/none");
  await settle();
  assert.deepEqual(f.started, ["/none"], "the stale folder is not walked at start");
  assert.deepEqual(await f.fill.load(set), ["/stale"], "the later load decides it");
  assert.deepEqual(await f.fill.load(set), []);
});

test("a folder that a person scanned while it waited is not scanned again: the stored size is read just before the scan starts", async () => {
  const f = fixture({ "/a": null, "/b": null });
  f.state.busy = true;
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/a", "/b"] })), ["/a", "/b"]);
  f.stored["/a"] = row(); // a person's scan stored it
  f.state.busy = false;
  f.state.idle!();
  await settle();
  assert.deepEqual(f.started, ["/b"]);
  assert.deepEqual(f.fill.pending, []);
  assert.ok(f.state.logs.some((l) => /scan of \/a not needed/.test(l)));
});

test("a job that arrives while the stored size is read keeps its turn: the folder waits for the next idle event", async () => {
  const f = fixture({ "/a": null });
  f.state.busy = true;
  await f.fill.load(rules({ name: "A", paths: ["/a"] }));
  f.state.busy = false;
  f.state.idle!();
  f.state.busy = true; // (before the read ends)
  await settle();
  assert.deepEqual(f.started, []);
  assert.deepEqual(f.fill.pending, ["/a"]);
  f.state.busy = false;
  f.state.idle!();
  await settle();
  assert.deepEqual(f.started, ["/a"]);
});

test("two calls at once start one scan only, and a scan that does not start frees its place", async () => {
  const f = fixture({ "/a": null, "/b": null });
  f.state.busy = true;
  await f.fill.load(rules({ name: "A", paths: ["/a", "/b"] }));
  f.state.busy = false;
  f.state.idle!();
  f.state.idle!();
  await f.fill.load(rules({ name: "A", paths: ["/a", "/b"] }));
  await settle();
  assert.deepEqual(f.started, ["/a"], "one scan at a time, whatever calls the fill");
  const g = fixture({ "/x": null, "/y": null }, (p) => (p === "/x" ? "live" : "started"));
  await g.fill.load(rules({ name: "A", paths: ["/x", "/y"] }));
  await settle();
  assert.deepEqual(g.started, ["/y"], "a folder whose scan exists already does not hold the place of the next");
});

test("a scan that a person's scan cancelled goes back in the list, and is dropped later if a size is stored", async () => {
  const f = fixture({ "/a": null, "/b": null });
  await f.fill.load(rules({ name: "A", paths: ["/a", "/b"] }));
  await settle();
  assert.deepEqual(f.started, ["/a"]);
  f.state.busy = true; // the person's scan runs
  f.end("/a", "canceled");
  await settle();
  assert.deepEqual(f.fill.pending, ["/b", "/a"], "the folder is at the end of the list");
  assert.deepEqual(f.started, ["/a"]);
  f.stored["/a"] = row(); // the person's scan of the parent folder stored it
  f.state.busy = false;
  f.state.idle!();
  await settle();
  assert.deepEqual(f.started, ["/a", "/b"], "the next folder went on first");
  f.end("/b");
  await settle();
  assert.deepEqual(f.started, ["/a", "/b"], "the folder with a stored size is dropped, not scanned again");
  assert.deepEqual(f.fill.pending, []);
});

test("row 253: an excluded folder is never scanned, logged once, and counted", async () => {
  const f = fixture({ "/srv/scratch/rancher": null, "/data/a": null });
  const fill = new GroupFill({
    host: { idle: () => true, onIdle: () => undefined, start: (p, ended) => (f.started.push(p), f.state.ends.set(p, ended), "started"), live: () => undefined },
    now: () => 1_000_000, stored: async () => null, exclude: (p) => p.split("/").includes("rancher"), log: (l) => f.state.logs.push(l),
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: null, group: rule.name }))),
  });
  const set = rules({ name: "A", paths: ["/srv/scratch/rancher", "/data/a"] });
  assert.deepEqual(await fill.load(set), ["/data/a"]);
  assert.deepEqual(await fill.load(set), []);
  await settle();
  assert.deepEqual(f.started, ["/data/a"]);
  assert.equal(fill.excluded, 1);
  assert.equal(f.state.logs.filter((l) => /rancher is left out/.test(l)).length, 1);
});

test("row 253: the fill waits the gap after a scan, and a paused fill starts nothing until memory is free", async () => {
  let now = 1_000_000;
  let paused = true;
  const started: string[] = [];
  const ends = new Map<string, (o: FillOutcome) => void>();
  const fill = new GroupFill({
    host: { idle: () => true, onIdle: () => undefined, start: (p, ended) => (started.push(p), ends.set(p, ended), "started"), live: () => undefined },
    now: () => now, stored: async () => null, gapMs: 60, paused: () => paused,
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: null, group: rule.name }))),
  });
  await fill.load(rules({ name: "A", paths: ["/a", "/b"] }));
  await settle();
  assert.deepEqual(started, [], "paused: nothing starts");
  assert.equal(fill.pausedChecks, 1);
  paused = false;
  fill.close();
  // the recheck timer is 30 s: a new load wakes the fill at once
  await fill.load(rules({ name: "B", paths: ["/c"] }));
  await settle();
  assert.deepEqual(started, ["/a"]);
  now += 10;
  ends.get("/a")!("done");
  await settle();
  assert.deepEqual(started, ["/a"], "the gap has not passed");
  now += 100;
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(started, ["/a", "/b"], "after the gap the next scan starts");
  fill.close();
});

test("row 253: a scan over its time budget is cancelled, its folder does not go back in the list at once, and the fill goes on", async () => {
  const started: string[] = [];
  const ends = new Map<string, (o: FillOutcome) => void>();
  const cancelled: string[] = [];
  const logs: string[] = [];
  const fill = new GroupFill({
    host: {
      idle: () => true, onIdle: () => undefined, live: () => undefined,
      start: (p, ended) => (started.push(p), ends.set(p, ended), "started"),
      cancel: (p) => { cancelled.push(p); ends.get(p)!("canceled"); },
    },
    now: Date.now, stored: async () => null, budgetMs: 100, log: (l) => logs.push(l),
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: null, group: rule.name }))),
  });
  await fill.load(rules({ name: "A", paths: ["/huge", "/small"] }));
  await settle();
  assert.deepEqual(started, ["/huge"]);
  await new Promise((r) => setTimeout(r, 160));
  assert.deepEqual(cancelled, ["/huge"]);
  assert.equal(fill.overBudget, 1);
  assert.deepEqual(started, ["/huge", "/small"], "the next folder started, the huge one did not go back in the list");
  assert.deepEqual(fill.pending, []);
  assert.ok(logs.some((l) => /time budget/.test(l)));
  ends.get("/small")!("done");
  fill.close();
});

test("row 253: a folder stopped at its time budget is tried again after a wait that doubles, up to a cap", async () => {
  const started: string[] = [];
  const ends = new Map<string, (o: FillOutcome) => void>();
  const fill = new GroupFill({
    host: {
      idle: () => true, onIdle: () => undefined, live: () => undefined,
      start: (p, ended) => (started.push(p), ends.set(p, ended), "started"),
      cancel: (p) => ends.get(p)!("canceled"),
    },
    now: Date.now, stored: async () => null, budgetMs: 30, retryMs: 80, retryMaxMs: 160,
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: null, group: rule.name }))),
  });
  await fill.load(rules({ name: "A", paths: ["/huge"] }));
  await settle();
  assert.deepEqual(started, ["/huge"]);
  await new Promise((r) => setTimeout(r, 60)); // stopped at 30 ms; the retry is due at 110 ms
  assert.deepEqual(started, ["/huge"], "not tried again before its wait");
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(started, ["/huge", "/huge"], "tried again after the first wait (80 ms)");
  // stopped again at about 140 ms + 30: the wait is 160 ms now (doubled), so no third start 100 ms after the stop
  await new Promise((r) => setTimeout(r, 130));
  assert.deepEqual(started, ["/huge", "/huge"], "the second wait is longer");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(started.length, 3, "and the folder is tried again after it");
  fill.close();
  assert.equal(fill.overBudget >= 2, true);
});
