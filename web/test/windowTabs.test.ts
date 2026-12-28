import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { dockPanel, insertLeaf, removeLeaf } from "../src/dock.ts";
import { decodeState, leaves, type Leaf, type Tree } from "../src/urlState.ts";
import { PendingTabs, TAB_CHANNEL, TAB_MIME, dragEndPoint, isTabDrag, openTabChannel, popupFeatures, readTab, releasedOutside, sanitizeLeaf, sourceRemoval, tearOffUrl, writeTab, type TabMessage, type TabPayload } from "../src/windowTabs.ts";

const leaf = (id: string, path = "/"): Leaf => ({ kind: "leaf", id, node: "n1", path });
const ids = (t: Tree | null) => (t ? leaves(t).map((l) => l.id) : []);
const mk = () => {
  let n = 100;
  return () => `p${n++}`;
};
const two = (): Tree => ({ kind: "split", id: "p9", dir: "horizontal", children: [leaf("p1", "/a"), leaf("p2", "/b")] });

test("reorder: the centre zone swaps two panels' places", () => {
  assert.deepEqual(ids(dockPanel(two(), "p1", "p2", "center", mk())), ["p2", "p1"]);
});

test("cross-panel move and split: an edge zone docks the panel beside the target", () => {
  const t: Tree = { kind: "split", id: "p9", dir: "horizontal", children: [leaf("p1"), leaf("p2"), leaf("p3")] };
  assert.deepEqual(ids(dockPanel(t, "p3", "p1", "left", mk())), ["p3", "p1", "p2"]);
  const down = dockPanel(two(), "p1", "p2", "bottom", mk())!;
  assert.equal(down.kind === "split" && down.dir, "vertical");
  assert.deepEqual(ids(down), ["p2", "p1"]);
});

test("collapse: removing a panel collapses a split to its remaining child, and the last panel leaves nothing", () => {
  assert.deepEqual(removeLeaf(two(), "p1"), leaf("p2", "/b"));
  assert.equal(removeLeaf(leaf("p1"), "p1"), null);
  assert.equal(removeLeaf(two(), "p7")?.kind, "split");
});

test("insertLeaf adds a panel from another window beside the target; the centre adds it to the right", () => {
  const src = leaf("p50", "/x");
  assert.deepEqual(ids(insertLeaf(two(), src, "p1", "left", mk())), ["p50", "p1", "p2"]);
  assert.deepEqual(ids(insertLeaf(two(), src, "p1", "right", mk())), ["p1", "p50", "p2"]);
  assert.deepEqual(ids(insertLeaf(two(), src, "p2", "center", mk())), ["p1", "p2", "p50"]);
  const nested = insertLeaf(leaf("p1"), src, "p1", "bottom", mk())!;
  assert.equal(nested.kind === "split" && nested.dir, "vertical");
  assert.equal(insertLeaf(two(), src, "nope", "left", mk()), null);
  assert.deepEqual(insertLeaf(null, src, "x", "left", mk()), src);
});

test("tear-off URL reproduces the panel: decoding it gives the same panel and nothing else", () => {
  const l: Leaf = { kind: "leaf", id: "p4", node: "hq0", path: "/srv/data", sel: "/srv/data/a.txt", sort: { key: "size", asc: false }, w: "g" };
  const url = tearOffUrl(l, "/");
  assert.match(url, /^\/files\/~hq0\/srv\/data\?s=/);
  const { pathname, search } = new URL(url, "https://files.test");
  const back = decodeState(search, pathname);
  assert.deepEqual(back?.tree, l);
  assert.equal(back?.active, "p4");
  assert.match(tearOffUrl(l, "/mount/"), /^\/mount\/files\/~hq0\//);
  const view: Leaf = { kind: "leaf", id: "p2", node: "", path: "/", view: { kind: "jobs", node: null } };
  const status = new URL(tearOffUrl(view), "https://files.test");
  assert.deepEqual(decodeState(status.search, status.pathname)?.tree, view);
});

test("sanitizeLeaf keeps what the address can hold and refuses anything else", () => {
  const l = leaf("p3", "/x");
  assert.deepEqual(sanitizeLeaf({ ...l, extra: "dropped" }), l);
  assert.equal(sanitizeLeaf({ kind: "split" }), null);
  assert.equal(sanitizeLeaf(null), null);
  assert.equal(sanitizeLeaf({ kind: "leaf", id: "<script>", node: "n", path: "/" }), null);
});

const dt = () => {
  const data = new Map<string, string>();
  return { types: [] as string[], setData: (k: string, v: string) => (data.set(k, v), void (dt0.types = [...data.keys()])), getData: (k: string) => data.get(k) ?? "" };
};
let dt0 = dt();

test("the drag carries the panel under a custom type and reads back whole", () => {
  dt0 = dt();
  assert.equal(isTabDrag(dt0), false);
  const p: TabPayload = { windowId: "wA", panelId: "p1", tabId: "wA.p1.1", tabSnapshot: leaf("p1", "/a") };
  writeTab(dt0, p);
  assert.equal(isTabDrag(dt0), true);
  assert.deepEqual(dt0.types, [TAB_MIME]);
  assert.deepEqual(readTab(dt0), p);
  assert.equal(readTab({ getData: () => "{not json" }), null);
  assert.equal(readTab({ getData: () => JSON.stringify({ windowId: "w" }) }), null);
});

const win = { innerWidth: 1000, innerHeight: 700, screenX: 100, screenY: 50, outerWidth: 1000, outerHeight: 760 };
const pt = (clientX: number, clientY: number, screenX = 100 + clientX, screenY = 50 + clientY) => ({ clientX, clientY, screenX, screenY });

test("a release outside the window is found by viewport and by screen rectangle", () => {
  assert.equal(releasedOutside(pt(500, 300), win), false);
  assert.equal(releasedOutside(pt(-5, 300), win), true);
  assert.equal(releasedOutside(pt(500, -1), win), true);
  assert.equal(releasedOutside(pt(1001, 300), win), true);
  assert.equal(releasedOutside(pt(500, 701), win), true);
  // viewport says inside (a browser that reports client coordinates oddly), the screen says outside
  assert.equal(releasedOutside({ clientX: 10, clientY: 10, screenX: 2000, screenY: 100 }, win), true);
  assert.equal(releasedOutside({ clientX: 10, clientY: 10, screenX: 50, screenY: 100 }, win), true);
});

test("dragend with all-zero coordinates falls back to the last drag position", () => {
  const last = pt(1200, 100);
  assert.deepEqual(dragEndPoint(pt(0, 0, 0, 0), last), last);
  assert.deepEqual(dragEndPoint(pt(5, 5), last), pt(5, 5));
  assert.equal(dragEndPoint(pt(0, 0, 0, 0), null), null);
});

test("pop-up features place the window near the drop point and never off-screen", () => {
  assert.equal(popupFeatures(), "popup=yes,width=1120,height=760");
  assert.equal(popupFeatures({ screenX: 1000, screenY: 400 }), "popup=yes,width=1120,height=760,left=920,top=376");
  assert.match(popupFeatures({ screenX: 10, screenY: 5 }), /left=0,top=0$/);
});

test("the source forgets a panel only after a target window confirms its own drag, and only once", () => {
  const pending = new PendingTabs("wA");
  const tabId = pending.add("p1");
  const msg: TabMessage = { type: "tab-transferred", tabId, sourceWindowId: "wA", targetWindowId: "wB" };
  assert.equal(sourceRemoval({ ...msg, sourceWindowId: "wC" }, "wA", pending), null);
  assert.equal(sourceRemoval({ type: "other" }, "wA", pending), null);
  assert.equal(sourceRemoval(msg, "wA", pending), "p1");
  assert.equal(sourceRemoval(msg, "wA", pending), null);
  const gone = pending.add("p2");
  pending.drop(gone);
  assert.equal(sourceRemoval({ ...msg, tabId: gone }, "wA", pending), null);
});

test("pending drags expire", () => {
  let now = 0;
  const pending = new PendingTabs("wA", 1000, () => now);
  const old = pending.add("p1");
  now = 2000;
  pending.add("p2");
  assert.equal(pending.take(old), null);
});

test("cross-window handshake over BroadcastChannel: the target confirms, the source removes the panel", async () => {
  const source = openTabChannel();
  const target = openTabChannel();
  try {
    const pending = new PendingTabs("wA");
    const tabId = pending.add("p1");
    const removed: string[] = [];
    const heard = new Promise<void>((resolve) =>
      source.subscribe((m) => {
        const pid = sourceRemoval(m, "wA", pending);
        if (pid) removed.push(pid);
        resolve();
      }),
    );
    target.announce({ type: "tab-transferred", tabId, sourceWindowId: "wA", targetWindowId: "wB" });
    await heard;
    assert.deepEqual(removed, ["p1"]);
  } finally {
    source.close();
    target.close();
  }
});

test("without BroadcastChannel the localStorage storage event carries the message", () => {
  const listeners: ((e: { key: string | null; newValue: string | null }) => void)[] = [];
  const store = new Map<string, string>();
  const other = { listeners };
  // `a` writes; the storage event reaches `b` (another window), never `a` itself
  const a = openTabChannel({ localStorage: { setItem: (k, v) => (store.set(k, v), void other.listeners.forEach((f) => f({ key: k, newValue: v }))), removeItem: (k) => (store.delete(k), void other.listeners.forEach((f) => f({ key: k, newValue: null }))) }, addEventListener: () => undefined, removeEventListener: () => undefined });
  const b = openTabChannel({ addEventListener: (_t, fn) => void listeners.push(fn), removeEventListener: () => undefined });
  const got: TabMessage[] = [];
  b.subscribe((m) => got.push(m));
  const m: TabMessage = { type: "tab-transferred", tabId: "t", sourceWindowId: "wA", targetWindowId: "wB" };
  a.announce(m);
  assert.deepEqual(got, [m]);
  assert.equal(TAB_CHANNEL, "filedeck-window-tabs");
});

import { enGB } from "../src/i18n/en-GB.ts";

test("both kinds of panel offer Pop out to new window, and the app opens it only where a window can be taken from", () => {
  const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  assert.equal(enGB["view.popOut"], "Pop out to new window");
  for (const f of ["FilePanel.tsx", "ViewPanel.tsx"]) assert.match(read(f), /aria-label=\{t\("view\.popOut"\)\}/);
  const app = read("App.tsx");
  assert.match(app, /window\.open\(tearOffUrl\(/);
  assert.match(app, /onDockTab=\{dockTab\}/);
  assert.match(app, /type: "tab-transferred"/);
});
