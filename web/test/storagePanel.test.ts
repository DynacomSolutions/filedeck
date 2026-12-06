import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeState, encodeState, folderLeaves, leaves, maxId, withView, type Leaf, type LeafView, type Tree } from "../src/urlState";

const files: Leaf = { kind: "leaf", id: "p1", node: "studio", path: "/data" };
const view: LeafView = { kind: "storage", node: "studio", mode: "write", slice: '["studio","d","Projects",false]' };
const storage: Leaf = { kind: "leaf", id: "p2", node: "", path: "/", view };
const tree: Tree = { kind: "split", id: "p3", dir: "horizontal", children: [files, storage] };

test("the storage panel is written into the app address with the panels, and read back", () => {
  const url = encodeState({ tree, active: "p2" });
  assert.match(url, /^\?s=/);
  const back = decodeState(url)!;
  assert.equal(back.active, "p2");
  assert.deepEqual(leaves(back.tree).map((l) => l.id), ["p1", "p2"]);
  assert.deepEqual(leaves(back.tree)[1]!.view, view);
  assert.equal(leaves(back.tree)[0]!.view, undefined);
  // the colour mode "size" is the default and is not written
  const plain = encodeState({ tree: { ...storage, view: { ...view, mode: "size", node: null, slice: null } }, active: "p2" });
  assert.equal(JSON.parse(new URLSearchParams(plain).get("s")!).t.vw.m, undefined);
  assert.deepEqual(decodeState(plain)!.tree, { ...storage, view: { kind: "storage", node: null, mode: "size", slice: null } });
});

test("an address with an unknown view or colour mode is not trusted", () => {
  const bad = (vw: unknown) => "?s=" + encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "", p: "/", vw }, a: "p1" }));
  assert.equal(decodeState(bad({ k: "terminal" })), null);
  assert.equal((decodeState(bad({ k: "storage", m: "bogus" }))!.tree as Leaf).view!.mode, "size");
  assert.equal((decodeState(bad({ k: "storage", n: "x".repeat(500) }))!.tree as Leaf).view!.node!.length, 200);
});

test("the view counts as a panel for the layout, not as a folder", () => {
  assert.deepEqual(folderLeaves(tree).map((l) => l.id), ["p1"]);
  assert.equal(maxId(tree), 3);
});

test("opening the view adds one panel beside the active one, and a second open only returns the open one", () => {
  let n = 10;
  const next = () => `p${n++}`;
  const opened = withView(files, { kind: "storage", node: null, mode: "size", slice: null }, "p1", next);
  assert.equal(opened.tree.kind, "split");
  const [first, second] = (opened.tree as Extract<Tree, { kind: "split" }>).children as Leaf[];
  assert.equal(first!.id, "p1");
  assert.equal(second!.view?.kind, "storage");
  assert.equal(opened.focus, second!.id);
  const again = withView(opened.tree, { kind: "storage", node: null, mode: "size", slice: null }, "p1", next);
  assert.equal(again.tree, opened.tree);
  assert.equal(again.focus, second!.id);
  // an active panel that is gone: the view goes beside the whole tree
  const lost = withView(files, { kind: "storage", node: null, mode: "size", slice: null }, "p99", next);
  assert.deepEqual(leaves(lost.tree).map((l) => l.view?.kind), [undefined, "storage"]);
});

test("every view panel is written into the app address and read back as it was", () => {
  const views: LeafView[] = [
    { kind: "storage", node: "a", mode: "read", slice: '["a","d","G",false]' },
    { kind: "jobs", node: "a", filter: "failed", job: "op:7" },
    { kind: "events", node: "a", prefix: "/work", glob: "*.log", change: "close_write", entry: "dir" },
  ];
  const leaf = (view: LeafView, n: number): Leaf => ({ kind: "leaf", id: `p${n}`, node: "", path: "/", view });
  const split: Tree = { kind: "split", id: "p9", dir: "horizontal", children: [files, ...views.map((v, i) => leaf(v, i + 10))] };
  const back = decodeState(encodeState({ tree: split, active: "p10" }))!;
  assert.deepEqual(leaves(back.tree).slice(1).map((l) => l.view), views);
  // one panel of each kind at most: a second open returns the first (Disk pressure is a tab of Storage, so it is no kind of its own)
  let n = 40;
  const again = withView(back.tree, { kind: "events", node: null }, "p1", () => `p${n++}`);
  assert.equal(again.tree, back.tree);
  assert.equal(again.focus, "p12");
});

test("the part an account has no access to stays in a disk's list whatever kind is asked for, and a panel address opens only that panel", async () => {
  const { consumersOf } = await import("../src/diskPressure");
  const { viewAddress } = await import("../src/statusRoute");
  const disk = { consumers: [
    { kind: "process", id: "pid:1:1", label: "mine", rIops: 1, wIops: 1, rBps: 1, wBps: 1 },
    { kind: "cgroup", id: "/c", label: "c", rIops: 1, wIops: 1, rBps: 1, wBps: 1 },
    { kind: "path", id: "restricted", label: "No access", restricted: true, rIops: 5, wIops: 5, rBps: 5, wBps: 5 },
  ] } as never;
  assert.deepEqual(consumersOf(disk, "process").map((c) => c.id), ["pid:1:1", "restricted"]);
  assert.deepEqual(consumersOf(disk, undefined).map((c) => c.id), ["pid:1:1", "/c", "restricted"]);
  const address = viewAddress({ node: "alpha", section: "disk", disk: "nvme0n1", top: 5 });
  assert.match(address, /^\/views\/storage\/~alpha\?s=/);
  assert.equal(address.includes("/status"), false, "an address of the app, not the old page");
  const url = new URL(address, "https://files.test");
  const state = decodeState(url.search, url.pathname)!;
  assert.deepEqual(leaves(state.tree)[0]!.view, { kind: "storage", node: "alpha", mode: "size", slice: null, tab: "disk", disk: "nvme0n1", top: 5 });
});

test("a layout of view panels only (no file panel) is a valid address, and a second view goes beside the first", () => {
  const only: Tree = { kind: "leaf", id: "p1", node: "", path: "/", view: { kind: "storage", node: null, mode: "size", slice: null } };
  const back = decodeState(encodeState({ tree: only, active: "p1" }))!;
  assert.deepEqual(back.tree, only);
  assert.deepEqual(folderLeaves(back.tree), []);
  assert.equal(back.active, "p1");
  let n = 5;
  const two = withView(back.tree, { kind: "events", node: null }, "p1", () => `p${n++}`);
  assert.deepEqual(leaves(two.tree).map((l) => l.view?.kind), ["storage", "events"]);
  // two views, then a file panel beside one of them: still a valid address
  const mixed: Tree = { kind: "split", id: "p9", dir: "horizontal", children: [two.tree, { kind: "leaf", id: "p20", node: "studio", path: "/data" }] };
  assert.deepEqual(leaves(decodeState(encodeState({ tree: mixed, active: "p20" }))!.tree).map((l) => l.id), ["p1", "p5", "p20"]);
});

test("an address holds one panel of each view kind: a second Job status is dropped, and a layout keeps the rest", () => {
  const view = (id: string, kind: "jobs" | "events"): Leaf => ({ kind: "leaf", id, node: "", path: "/", view: kind === "jobs" ? { kind, node: null, job: `op:${id}` } : { kind, node: null } });
  const split: Tree = { kind: "split", id: "p9", dir: "horizontal", sizes: [30, 40, 30], children: [view("p1", "jobs"), view("p2", "events"), view("p3", "jobs")] };
  const back = decodeState(encodeState({ tree: split, active: "p3" }))!;
  assert.deepEqual(leaves(back.tree).map((l) => [l.id, l.view?.kind]), [["p1", "jobs"], ["p2", "events"]]);
  assert.equal(back.active, "p1", "the active panel that was dropped falls back to the first");
  // two of the same kind alone: one panel, no split
  const two: Tree = { kind: "split", id: "p9", dir: "horizontal", children: [view("p1", "jobs"), view("p3", "jobs")] };
  assert.equal(decodeState(encodeState({ tree: two, active: "p1" }))!.tree.kind, "leaf");
});
