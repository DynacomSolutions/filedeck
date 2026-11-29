import assert from "node:assert/strict";
import { test } from "node:test";
import { groupStorage, type StoredGroupSize } from "../src/group-engine.ts";
import { GroupFill, type FillHost, type GroupVisit, type LiveScan } from "../src/group-fill.ts";
import type { GroupMount } from "../src/group-mounts.ts";
import { parseGroupRules, type GroupRule } from "../src/group-rules.ts";
import type { StorageGroup } from "../src/group-types.ts";

const row = (fields: Partial<StoredGroupSize> = {}): StoredGroupSize =>
  ({ bytes: 10, dev: 2049, scannedAt: 100, stale: false, errors: 0, files: 1, links: 0, linkChecked: 1, ...fields });
const rules = (...list: { name: string; paths: string[] }[]): GroupRule[] =>
  list.map((r) => ({ ...r, exclude: [], labels: {} }));

/** A fill over a table of stored rows: the survey reads the rules' paths from it, as the group engine does. */
function fixture(stored: Record<string, StoredGroupSize | null>, answer: (p: string) => ReturnType<FillHost["queue"]> = () => "queued") {
  const queued: string[] = [];
  const live = new Map<string, LiveScan>();
  const host: FillHost = {
    queue: (p) => {
      const a = answer(p);
      if (a === "queued") queued.push(p);
      return a;
    },
    live: (p) => live.get(p),
  };
  const fill = new GroupFill({
    host,
    survey: async (r) => r.flatMap((rule) => rule.paths.map((path): GroupVisit => ({ path, row: stored[path] ?? null, group: rule.name }))),
  });
  return { fill, queued, live, stored };
}

test("rules with some paths not stored queue exactly those paths, once", async () => {
  const f = fixture({ "/data/a": row(), "/data/b": null, "/data/c": row() });
  const set = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "B", paths: ["/data/c", "/data/d"] });
  assert.deepEqual(await f.fill.load(set), ["/data/b", "/data/d"]);
  assert.deepEqual(f.queued, ["/data/b", "/data/d"]);
  // loaded again (the file was touched, or the agent asked twice): nothing is queued twice, even though the sizes are still not stored
  assert.deepEqual(await f.fill.load(set), []);
  assert.deepEqual(f.queued, ["/data/b", "/data/d"]);
});

test("a rules change queues only the new paths", async () => {
  const f = fixture({ "/data/a": null, "/data/b": null });
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/data/a"] })), ["/data/a"]);
  const changed = rules({ name: "A", paths: ["/data/a", "/data/b"] }, { name: "N", paths: ["/data/new"] });
  assert.deepEqual(await f.fill.load(changed), ["/data/b", "/data/new"]);
  // a path that a rule gave up is left alone, and stays asked for when it comes back
  assert.deepEqual(await f.fill.load(rules({ name: "N", paths: ["/data/new"] })), []);
  assert.deepEqual(await f.fill.load(changed), []);
  assert.deepEqual(f.queued, ["/data/a", "/data/b", "/data/new"]);
});

test("a stale size is queued again, unless its walk met errors", async () => {
  const f = fixture({ "/s": row({ stale: true }), "/e": row({ stale: true, errors: 3 }), "/ok": row() });
  assert.deepEqual(await f.fill.load(rules({ name: "A", paths: ["/s", "/e", "/ok"] })), ["/s"]);
});

test("a scan that is queued or running already is not started again; a stopping process asks again at the next load", async () => {
  let mode: "live" | "refused" | "queued" = "live";
  const f = fixture({ "/a": null }, () => mode);
  const set = rules({ name: "A", paths: ["/a"] });
  assert.deepEqual(await f.fill.load(set), []);
  assert.deepEqual(f.queued, []);
  // (a live scan counts as asked: it will store the size)
  mode = "queued";
  assert.deepEqual(await f.fill.load(set), []);
  const g = fixture({ "/b": null }, () => "refused");
  assert.deepEqual(await g.fill.load(rules({ name: "B", paths: ["/b"] })), []);
  const again = fixture({ "/b": null });
  assert.deepEqual(await again.fill.load(rules({ name: "B", paths: ["/b"] })), ["/b"]);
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
