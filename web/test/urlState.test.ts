import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_UI, MAX_URL_LENGTH, decodeState, encodeState, splitWorkspacePath, workspaceUrl, type AppState } from "../src/urlState.ts";

test("Git HEAD diff is restored with the panel URL state", () => {
  const state: AppState = {
    tree: {
      kind: "leaf",
      id: "p1",
      node: "node-a",
      path: "/work",
      gitDiff: { node: "node-a", path: "/work/src/main.ts", rev: "HEAD" },
    },
    active: "p1",
  };

  const restored = decodeState(encodeState(state));
  assert.deepEqual(restored?.tree, state.tree);
});

test("Git HEAD diff URL state rejects relative file paths", () => {
  const invalid = `?s=${encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "node-a", p: "/work", gd: ["node-a", "src/main.ts"] }, a: "p1" }))}`;
  const restored = decodeState(invalid);

  assert.equal(restored?.tree.kind, "leaf");
  if (restored?.tree.kind === "leaf") assert.equal(restored.tree.gitDiff, undefined);
});

test("legacy worktrees side-panel URLs restore Properties on the Git tab", () => {
  const legacy = `?s=${encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "node-a", p: "/work", v: ["right", 40, "w"] }, a: "p1" }))}`;
  const restored = decodeState(legacy);

  assert.equal(restored?.tree.kind, "leaf");
  if (restored?.tree.kind === "leaf") {
    assert.deepEqual(restored.tree.pv, { dock: "right", size: 40, tab: "props" });
    assert.equal(restored.tree.pt, "git");
  }
});

test("legacy tabbed panels collapse to their active tab", () => {
  const legacy = `?s=${encodeURIComponent(JSON.stringify({
    t: { i: "p1", n: "node-b", p: "/second", s: "/second/a.txt", tb: [["node-a", "/first"], ["node-b", "/second", { s: "/x" }], ["node-a", "/third"]], ti: 1 },
    a: "p1",
  }))}`;
  const restored = decodeState(legacy);
  assert.equal(restored?.tree.kind, "leaf");
  if (restored?.tree.kind === "leaf") {
    assert.equal(restored.tree.node, "node-b");
    assert.equal(restored.tree.path, "/second");
    assert.equal(restored.tree.sel, "/second/a.txt");
    assert.equal("tabs" in restored.tree, false);
    assert.equal("ti" in restored.tree, false);
  }
  assert.doesNotMatch(encodeState(restored!), /tb|"ti"/);
});

test("legacy pull request diff routes are ignored", () => {
  const legacy = `?s=${encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "node-a", p: "/work" }, a: "p1", pd: { n: "node-a", p: "/work", r: 12 } }))}`;
  const restored = decodeState(legacy);
  assert.ok(restored);
  assert.equal("prDiff" in restored, false);
});

test("panel selection round-trips", () => {
  const state: AppState = { tree: { kind: "split", id: "p3", dir: "horizontal", children: [{ kind: "leaf", id: "p1", node: "a", path: "/" }, { kind: "leaf", id: "p2", node: "a", path: "/" }] }, active: "p1", panelSel: ["p1", "p2"] };
  assert.deepEqual(decodeState(encodeState(state))?.panelSel, ["p1", "p2"]);
});

test("closed preview and the empty-preview flag round-trip", () => {
  const state: AppState = {
    tree: { kind: "leaf", id: "p1", node: "n", path: "/w", closed: "/w/a.txt", pe: true, pv: { dock: "right", size: 40 } },
    active: "p1",
  };
  const restored = decodeState(encodeState(state));
  assert.equal(restored?.tree.kind === "leaf" && restored.tree.pe, true);
  assert.equal(restored?.tree.kind === "leaf" && restored.tree.closed, "/w/a.txt");
  const plain = decodeState(encodeState({ tree: { kind: "leaf", id: "p1", node: "n", path: "/w" }, active: "p1" }));
  assert.equal(plain?.tree.kind === "leaf" && plain.tree.pe, undefined);
});

test("a long selection or sync plan never makes the URL too long to reload", () => {
  const names = Array.from({ length: 100 }, (_, i) => `${"n".repeat(200)}-${i}`);
  const paths = Array.from({ length: 500 }, (_, i) => `/very/deep/${"d".repeat(150)}/file-${i}.bin`);
  const state: AppState = {
    tree: { kind: "split", id: "p3", dir: "horizontal", children: [{ kind: "leaf", id: "p1", node: "node-a", path: "/work", sels: names, sel: names[0] }, { kind: "leaf", id: "p2", node: "node-a", path: "/other" }] },
    active: "p1",
    folder: { left: { node: "node-a", path: "/a" }, right: { node: "node-a", path: "/b" }, preset: "", lp: "p1", rp: "p2", rel: "", hide: [], opts: { ...DEFAULT_UI } },
    sync: { action: "copy-lr", paths },
  };
  const url = encodeState(state);
  assert.ok(url.length <= MAX_URL_LENGTH, `url is ${url.length} long`);
  const back = decodeState(url);
  assert.equal(back?.tree.kind, "split");
  if (back?.tree.kind === "split") assert.equal((back.tree.children[0] as { sel?: string }).sel, names[0]);
  assert.equal(back?.sync, undefined);
});

test("a short sync plan and selection stay in the URL", () => {
  const state: AppState = {
    tree: { kind: "split", id: "p3", dir: "horizontal", children: [{ kind: "leaf", id: "p1", node: "node-a", path: "/work", sels: ["a", "b"], sel: "a" }, { kind: "leaf", id: "p2", node: "node-a", path: "/other" }] },
    active: "p1",
    folder: { left: { node: "node-a", path: "/a" }, right: { node: "node-a", path: "/b" }, preset: "", lp: "p1", rp: "p2", rel: "", hide: [], opts: { ...DEFAULT_UI } },
    sync: { action: "copy-lr", paths: ["x"] },
  };
  const back = decodeState(encodeState(state));
  assert.deepEqual(back?.sync, state.sync);
  assert.equal(back?.tree.kind, "split");
  if (back?.tree.kind === "split") assert.deepEqual((back.tree.children[0] as { sels?: string[] }).sels, ["a", "b"]);
});

test("Properties opened for a breadcrumb folder keeps that folder in the URL", () => {
  const state: AppState = {
    tree: { kind: "leaf", id: "p1", node: "node-a", path: "/work/repo/sub", sel: "/work/repo/sub/a.txt", pv: { dock: "right", size: 40, tab: "props" }, pt: "git", wtPath: "/work/repo" },
    active: "p1",
  };
  const restored = decodeState(encodeState(state));
  assert.deepEqual(restored?.tree, state.tree);
  // closing the side panel drops it; a relative path is never accepted
  const closed = decodeState(encodeState({ ...state, tree: { ...state.tree, pv: undefined } as AppState["tree"] }));
  assert.equal(closed?.tree.kind === "leaf" ? closed.tree.wtPath : "x", undefined);
  const bad = `?s=${encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "node-a", p: "/work", v: ["right", 40, "p"], wp: "repo" }, a: "p1" }))}`;
  const parsed = decodeState(bad);
  assert.equal(parsed?.tree.kind === "leaf" ? parsed.tree.wtPath : "x", undefined);
});

test("an object store panel is written like a node panel: the store, the bucket and the prefix are in the address and come back", () => {
  const state: AppState = {
    tree: { kind: "leaf", id: "p1", node: "hoarddb", path: "/tenant.media/photos/2026/11/b b+c%.txt-dir", sel: "/tenant.media/photos/2026/11/a_b.jpg" },
    active: "p1",
  };
  const url = encodeState(state);
  assert.match(decodeURIComponent(url), /"n":"hoarddb","p":"\/tenant\.media\/photos\/2026\/11\/b b\+c%\.txt-dir"/);
  assert.deepEqual(decodeState(url)?.tree, state.tree);
  // a bucket with underscores and a name of 127 characters is not checked as a host name
  const long = `/${"t".repeat(60)}.${"b".repeat(66)}/k`;
  const back = decodeState(encodeState({ tree: { kind: "leaf", id: "p1", node: "hoarddb", path: long }, active: "p1" }))?.tree;
  assert.equal(back?.kind === "leaf" ? back.path : "", long);
});

test("a canonical folder link keeps the active location out of the layout and escapes each segment", () => {
  const active = { kind: "leaf", id: "p1", node: "Lab / %", path: "/.cache/A #1/台/~notes", sel: "/.cache/A #1/台/~notes/file" } as const;
  const other = { kind: "leaf", id: "p2", node: "other", path: "/data" } as const;
  const state: AppState = {
    tree: { kind: "split", id: "p3", dir: "horizontal", children: [active, other], sizes: [45, 55] },
    active: active.id,
  };
  const url = new URL(workspaceUrl(state, "/mount/devices/~Lab%20%2F%20%25"), "https://files.test");
  assert.equal(url.pathname, "/mount/devices/~Lab%20%2F%20%25/files/~Lab%20%2F%20%25/.cache/A%20%231/%E5%8F%B0/~~notes");
  const layout = JSON.parse(url.searchParams.get("s")!);
  assert.deepEqual(layout.t.k, [{ i: "p1", s: active.sel }, { i: "p2", n: "other", p: "/data" }]);
  assert.deepEqual(decodeState(url.search, url.pathname), state);
  assert.deepEqual(decodeState(encodeState(state)), state);
});

test("a folder link works by itself, including dot device names and escaped path segments", () => {
  assert.deepEqual(decodeState("", "/files/~../~./~../~~"), {
    tree: { kind: "leaf", id: "p1", node: "..", path: "/./../~" }, active: "p1",
  });
  assert.equal(decodeState("", "/files/~node/%C0"), null);
});

test("browse deep links and tilde-free files paths decode and normalise trailing slashes", () => {
  const dmg = "/browse/hq0/home/Storage/Projects/repositories/.data/PsychoZone/aftermath/Aftermath-Mac-arm64.dmg";
  assert.deepEqual(decodeState("", dmg), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/home/Storage/Projects/repositories/.data/PsychoZone/aftermath/Aftermath-Mac-arm64.dmg" },
    active: "p1",
  });
  assert.deepEqual(decodeState("", "/browse/hq0"), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/" }, active: "p1",
  });
  assert.deepEqual(decodeState("", "/browse/hq0/"), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/" }, active: "p1",
  });
  assert.deepEqual(decodeState("", "/browse/~hq0/work/dir/"), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/work/dir" }, active: "p1",
  });
  assert.deepEqual(decodeState("", "/files/hq0/home/Storage/file.txt"), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/home/Storage/file.txt" }, active: "p1",
  });
  assert.deepEqual(decodeState("", "/files/hq0/home/Storage/"), {
    tree: { kind: "leaf", id: "p1", node: "hq0", path: "/home/Storage" }, active: "p1",
  });
});

test("deployment mount paths under /files are not misparsed as workspace routes", () => {
  assert.equal(splitWorkspacePath("/files/index.html"), null);
  assert.equal(splitWorkspacePath("/files/disks"), null);
  assert.equal(splitWorkspacePath("/files/connections/add"), null);
  assert.equal(splitWorkspacePath("/files/connections/share/server"), null);
  assert.equal(splitWorkspacePath("/files/devices/~Lab"), null);
  assert.deepEqual(splitWorkspacePath("/files/views/storage/~hq0"), {
    basePath: "/files",
    routePath: "/views/storage/~hq0",
  });
  assert.deepEqual(splitWorkspacePath("/files/files/~hq0/work"), {
    basePath: "/files",
    routePath: "/files/~hq0/work",
  });
  assert.deepEqual(splitWorkspacePath("/files/browse/hq0/work/file.txt"), {
    basePath: "/files",
    routePath: "/browse/hq0/work/file.txt",
  });
});
