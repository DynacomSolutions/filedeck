import assert from "node:assert/strict";
import { test } from "node:test";
import { groupStorage, type StoredGroupSize } from "../src/group-engine.ts";
import { GroupFill, type FillHost, type FillOutcome, type GroupVisit, type LiveScan } from "../src/group-fill.ts";
import type { GroupMount } from "../src/group-mounts.ts";
import { parseGroupRules, type GroupRule } from "../src/group-rules.ts";
import type { StorageGroup } from "../src/group-types.ts";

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
    host, now: () => 1_000_000, revalidateMs: o.revalidateMs, log: (l) => state.logs.push(l),
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: stored[path] ?? null, group: rule.name }))),
  });
  const end = (p: string, outcome: FillOutcome = "done") => {
    live.delete(p);
    state.ends.get(p)!(outcome);
  };
  return { fill, started, live, state, end };
}

test("rules with some paths not stored list exactly those paths, once, and scan them one at a time", async () => {
  const f = fixture({ "/data/a": row(), "/data/b": null, "/data/c": row() });
  const set = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "B", paths: ["/data/c", "/data/d"] });
  assert.deepEqual(await f.fill.load(set), ["/data/b", "/data/d"]);
  assert.deepEqual(f.started, ["/data/b"], "one scan runs; the other waits in the list, not in the job queue");
  assert.deepEqual(f.fill.pending, ["/data/d"]);
  // loaded again (the file was touched, or the agent asked twice): nothing is listed twice, even though the sizes are still not stored
  assert.deepEqual(await f.fill.load(set), []);
  f.end("/data/b");
  assert.deepEqual(f.started, ["/data/b", "/data/d"], "the next scan starts when that job ends");
  f.end("/data/d");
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
  assert.deepEqual(f.started, ["/a"]);
  // another job arrives while the fill job runs: the next scan waits until the queue is idle again
  f.state.busy = true;
  f.end("/a");
  assert.deepEqual(f.started, ["/a"]);
  f.state.busy = false;
  f.state.idle!();
  assert.deepEqual(f.started, ["/a", "/b"]);
});

test("a rules change lists only the new paths", async () => {
  const f = fixture({ "/data/a": null, "/data/b": null });
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/data/a"] })), ["/data/a"]);
  f.end("/data/a");
  const changed = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "N", paths: ["/data/new"] });
  assert.deepEqual(await f.fill.load(changed), ["/data/b", "/data/new"]);
  f.end("/data/b");
  f.end("/data/new");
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

test("a scan that failed or was cancelled is asked for again at the next load; one that is done is not", async () => {
  const f = fixture({ "/a": null, "/b": null, "/c": null });
  const set = rules({ name: "A", paths: ["/a", "/b", "/c"] });
  await f.fill.load(set);
  f.end("/a", "failed");
  f.end("/b", "canceled");
  f.end("/c", "done");
  assert.deepEqual(f.started, ["/a", "/b", "/c"]);
  assert.deepEqual(await f.fill.load(set), ["/a", "/b"]);
  assert.ok(f.state.logs.some((l) => /size scan of \/a failed after/.test(l)));
  assert.ok(f.state.logs.some((l) => /size scan of \/b canceled after/.test(l)));
});

test("two loads at once are read one after the other", async () => {
  const f = fixture({ "/a": null });
  const set = rules({ name: "A", paths: ["/a"] });
  const [one, two] = await Promise.all([f.fill.load(set), f.fill.load(set)]);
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
  const groups = [group("Waits")];
  f.fill.annotate([drive(groups)], [{ path: "/w", row: null, group: "Waits" }]);
  assert.deepEqual(groups[0]!.scanning, { state: "queued", folders: 1, done: 0, entries: 0, bytes: 0 });
});
