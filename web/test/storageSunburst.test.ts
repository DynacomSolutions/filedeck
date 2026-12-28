import { legacyViewUrl, statusRoute, statusUrl } from "../src/statusRoute";
import { viewAfterRoute } from "../src/statusRoute";
import { decodeState, encodeState, leaves, type Leaf, type LeafView } from "../src/urlState";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { sliceLabel, slicePath, sliceValue, storageSlices } from "../src/storageSunburst";
import * as storage from "../src/storageSunburst";
import type { StorageNode } from "../../server/src/group-types";
import type { Slice } from "../src/storageSunburst";

const statistics = { min: 0, max: 12, mean: 8, resting: 2 };
const nodes: StorageNode[] = [
  { node: "Studio", drives: [
    { id: "disk", devices: [{ name: "disk", model: "Drive" }], mounts: ["/data"], usedBytes: 60, capacityBytes: 100, overageBytes: 0,
      groups: [
        { name: "Projects", bytes: 45, scannedAt: 123, stale: true, notStored: false, errors: 0, hardLinks: "normal",
          io: { read: statistics, write: { ...statistics, mean: 0 }, utilisation: null } },
        { name: "Unattributed", bytes: 15, scannedAt: null, stale: false, notStored: false, errors: 0, hardLinks: "unknown", unattributed: true },
        { name: "Pending", bytes: 0, scannedAt: null, stale: false, notStored: true, errors: 0, hardLinks: "unknown" },
      ] },
  ] },
  { node: "Archive", drives: [
    { id: "disk", devices: [{ name: "disk", model: "Drive" }], mounts: ["/"], usedBytes: 40, capacityBytes: 100, overageBytes: 0,
      groups: [{ name: "Backups", bytes: 40, scannedAt: 345, stale: false, notStored: false, errors: 0, hardLinks: "heavy" }] },
  ] },
];

test("rings partition the same space and preserve empty and unattributed states", () => {
  const { total, slices } = storageSlices(nodes);
  assert.equal(total, 100);
  assert.equal(slices.length, 8);
  assert.equal(slices[0]?.start, -Math.PI / 2);
  assert.ok(Math.abs(slices.at(-1)!.end - 1.5 * Math.PI) < 1e-10);
  assert.equal(slices[2]?.parent, slices[1]?.id);
  assert.equal(slices[1]?.parent, slices[0]?.id);
  assert.equal(slices[2]?.group?.stale, true);
  assert.equal(slices[3]?.group?.unattributed, true);
  assert.equal(slices[4]?.group?.notStored, true);
  assert.equal(slicePath(slices[4]!), "");
  assert.deepEqual(storageSlices([]), { total: 0, slices: [] });
});

test("single-node rings have valid paths, and pressure does not alter geometry", () => {
  const { slices } = storageSlices([nodes[0]!]);
  assert.match(slicePath(slices[0]!), /^M [^A]+ A 123\.42\d* 123\.42\d* 0 1 1 .+ A 95 95 0 1 0 .+ Z$/);
  assert.equal(sliceLabel(slices[0]!)?.text, "Studio", "a node is named on its ring, as on the dashboard");
  assert.equal(sliceLabel(slices[2]!), null, "a group is named by the legend, not on the ring");
  assert.equal(sliceValue(slices[2]!, "size"), 45);
  assert.equal(sliceValue(slices[2]!, "read"), 8);
  assert.equal(sliceValue(slices[2]!, "write"), 0);
  assert.equal(sliceValue(slices[3]!, "read"), null);
});

test("old storage links redirect into the app and keep the node, mode and slice", () => {
  const query = new URLSearchParams({ keep: "yes", node: "Blue Room", slice: '["Blue Room","disk","Photos",false]', storageMode: "read" });
  for (const [path, search] of [["/storage", "?" + query], ["/storage/", "?" + query], ["/status", "?section=storage&" + query]] as const) {
    const legacy = legacyViewUrl(path, search, "#details");
    const changed = new URL(legacy!, "https://filemanager.example");
    assert.equal(changed.pathname, "/views/storage/~Blue%20Room", path);
    assert.equal(changed.hash, "#details");
    const state = decodeState(changed.search, changed.pathname)!;
    assert.equal(leaves(state.tree).length, 1);
    assert.deepEqual(state.tree.kind === "leaf" && state.tree.view, { kind: "storage", node: "Blue Room", mode: "read", slice: query.get("slice") });
  }
  // the node as a path segment, the old form of the status page
  const segmentUrl = new URL(legacyViewUrl("/status/Blue%20Room", "?section=storage", "")!, "https://x.example");
  assert.equal(segmentUrl.pathname, "/views/storage/~Blue%20Room");
  const segment = decodeState(segmentUrl.search, segmentUrl.pathname)!;
  assert.deepEqual(segment.tree.kind === "leaf" && segment.tree.view, { kind: "storage", node: "Blue Room", mode: "size", slice: null });
  // addresses that are not old pages stay where they are
  assert.equal(legacyViewUrl("/", "?section=storage", ""), null);
  assert.equal(legacyViewUrl("/status/a/b/c", "", ""), null);
  assert.equal(legacyViewUrl("/status/%E0%A4%A", "?section=storage", ""), null);
  assert.equal(statusRoute("/status", "?section=storage")!.section, "jobs");
  assert.equal(statusUrl({ node: null, section: "nodes" }), "/status?section=nodes");
});

test("node throughput sums available drives and the maximum is independent for each ring", () => {
  const { slices } = storageSlices([{
    ...nodes[0]!, drives: [
      { ...nodes[0]!.drives[0]!, io: { read: { ...statistics, mean: 1000 }, write: { ...statistics, mean: 500 }, utilisation: null } },
      { id: "other", devices: [], mounts: [], usedBytes: 0, capacityBytes: 0, overageBytes: 0, groups: [],
        io: { read: { ...statistics, mean: 200 }, write: { ...statistics, mean: 100 }, utilisation: null } },
    ],
  }, nodes[1]!]);
  assert.equal(sliceValue(slices[0]!, "read"), 1200);
  assert.equal(sliceValue(slices[0]!, "write"), 600);
  assert.equal(sliceValue(slices.find((slice) => slice.label === "Archive")!, "read"), null);
  assert.deepEqual(storage.ringMaximums(slices, "read"), { node: 1200, drive: 1000, group: 8 });
  assert.deepEqual(storage.ringMaximums(slices, "write"), { node: 600, drive: 500, group: 0 });
  const projects = slices.find((slice) => slice.label === "Projects")!;
  assert.equal(storage.colourBand(projects, "read", storage.ringMaximums(slices, "read")), 3);
});

test("node throughput is partial only when some drives have samples for the selected metric", () => {
  const studio = nodes[0]!;
  const { slices } = storageSlices([{
    ...studio,
    drives: [
      { ...studio.drives[0]!, io: { read: statistics, write: { ...statistics, mean: 0 }, utilisation: null } },
      { ...studio.drives[0]!, id: "second", io: { read: statistics, write: null, utilisation: null } },
    ],
  }, nodes[1]!]);
  const studioSlice = slices.find((slice) => slice.label === "Studio")!;
  const archiveSlice = slices.find((slice) => slice.label === "Archive")!;
  assert.equal(sliceValue(studioSlice, "write"), 0);
  assert.equal(storage.sliceHasPartialIO(studioSlice, "write"), true);
  assert.equal(storage.sliceHasPartialIO(studioSlice, "read"), false);
  assert.equal(storage.sliceHasPartialIO(studioSlice, "size"), false);
  assert.equal(storage.sliceHasPartialIO(archiveSlice, "write"), false);
});

import { enGB } from "../src/i18n/en-GB.ts";

test("the app exposes every view as a real button that opens a panel, for every account", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  // outcome 3: the left rail has Storage only; Job status opens from the Jobs button at the top right, Live events from a button next to it
  assert.match(app, /<button key=\{kind\} type="button" className="side-view-btn"[^>]*onClick=\{\(\) => onView\(kind\)\}>\s*<Icon size=\{16\} aria-hidden="true" \/> <span>\{title\}<\/span>/);
  assert.doesNotMatch(app, /showStorage|href="\/status/);
  assert.match(app, /<Sidebar views=\{viewButtons\} onView=\{openView\}/);
  // no view is for administrators only: the agents filter each one by what the account may open
  assert.match(app, /const viewButtons = VIEW_ORDER\.map\(\(kind\) => \(\{ kind, open: openKinds\.has\(kind\) \}\)\);/);
  assert.doesNotMatch(app, /mayAdmin|VIEWS\[kind\]\.admin/);
  const panel = readFileSync(new URL("../src/ViewPanel.tsx", import.meta.url), "utf8");
  assert.deepEqual([...panel.matchAll(/^  (\w+): \{ titleKey: "([^"]+)" as const, title: "([^"]+)", Icon: \w+ \},$/gm)].map((m) => m[1]), ["storage", "jobs", "events"]);
  assert.doesNotMatch(panel, /admin/i);
});

test("the rail opens Storage, which has a Disk pressure tab; the header opens Active jobs and Live events", () => {
  const source = readFileSync(new URL("../src/ViewPanel.tsx", import.meta.url), "utf8");
  assert.match(source, /export const VIEW_ORDER = \["storage"\] as const/, "no Job status, Disk pressure, Node health or Live events entry in the left rail");
  assert.doesNotMatch(source, /^  (disk|nodes): \{ title/m, "no separate Disk pressure or Node health view");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const header = app.slice(app.indexOf('className="site-header__actions"'), app.indexOf("</header>"));
  assert.equal(enGB["app.liveEvents"], "Live events");
  assert.equal(enGB["app.activeJobs"], "Active jobs");
  assert.equal(enGB["view.storageSections"], "Storage sections");
  assert.match(header, /className="jobs-btn events-btn hide-phone"[^>]*aria-pressed=\{!!eventsLeaf\}[\s\S]*t\("app\.liveEvents"\)/);
  assert.match(header, /<button[^>]*aria-controls="jobs-panel"[^>]*>\s*<Ic\.Activity[^>]*\/>\s*<span className="bl">\{t\("app\.activeJobs"\)\}<\/span>/);
  assert.ok(header.indexOf("events-btn") < header.indexOf('aria-controls="jobs-panel"'), "Live events sits next to Active jobs");
  const panel = readFileSync(new URL("../src/ViewPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /<SegmentedControl kind="tabs"[^>]*label=\{t\("view\.storageSections"\)\}/);
  assert.doesNotMatch(panel, /HeartPulse|Node health/);
});

test("the view panels carry no kiosk chrome: the app tokens only,", () => {
  const css = readFileSync(new URL("../src/viewPanel.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.fp\.view-panel\s*\{/, "no separate frame for the panel");
  assert.doesNotMatch(css, /#000|rgba\(255,255,255|:root:not\(\[data-theme="light"\]\) \.view-panel/, "no pure black kiosk background");
  assert.doesNotMatch(css, /--bg: var\(--hl-page\)/, "the panel does not override the app tokens");
});

test("Node health is a tab of a node's info panel; the old links and addresses open it", () => {
  const node = (path: string, search = "") => {
    const url = new URL(legacyViewUrl(path, search, "")!, "https://filemanager.example");
    const tree = decodeState(url.search, url.pathname)!.tree;
    return tree.kind === "leaf" ? tree : undefined;
  };
  const health = node("/status/studio", "?section=nodes")!;
  assert.equal(health.view, undefined, "no view panel: a folder panel of the node");
  assert.deepEqual([health.node, health.path, health.pv?.tab, health.pt], ["studio", "/", "props", "health"]);
  // an old panel address of the Node health view reads the same way
  const wire = (vw: unknown) => "?s=" + encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "", p: "/", vw }, a: "p1" }));
  const old = decodeState(wire({ k: "nodes", n: "studio" }))!.tree as Leaf;
  assert.deepEqual([old.view, old.node, old.pt], [undefined, "studio", "health"]);
  // the Health tab is kept in the address and read back
  const back = decodeState(encodeState({ tree: health, active: health.id }))!.tree as Leaf;
  assert.equal(back.pt, "health");
});

test("Disk pressure is the Disk pressure tab of Storage in the address, with its disk, top and consumer kept", () => {
  const tab: LeafView = { kind: "storage", node: "a", mode: "size", slice: null, tab: "disk", disk: "nvme0n1", top: 10, consumer: "cgroup" };
  const leaf: Leaf = { kind: "leaf", id: "p1", node: "", path: "/", view: tab };
  assert.deepEqual((decodeState(encodeState({ tree: leaf, active: "p1" }))!.tree as Leaf).view, tab);
  // an old panel address of the Disk pressure view opens the same tab
  const wire = "?s=" + encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "", p: "/", vw: { k: "disk", n: "a", d: "nvme0n1", t: 10, x: "cgroup" } }, a: "p1" }));
  assert.deepEqual((decodeState(wire)!.tree as Leaf).view, tab);
  // Storage without the tab keeps no disk options
  const plain: Leaf = { kind: "leaf", id: "p1", node: "", path: "/", view: { kind: "storage", node: null, mode: "size", slice: null } };
  assert.equal(encodeState({ tree: plain, active: "p1" }).includes('"b"'), false);
});test("the chart and server use the same storage response types", () => {
  const chart = readFileSync(new URL("../src/StorageSunburst.tsx", import.meta.url), "utf8");
  assert.match(chart, /from "\.\.\/\.\.\/server\/src\/group-types"/);
  assert.equal(existsSync(new URL("../src/storageTypes.ts", import.meta.url)), false);
});

test("pressure views keep the hue of the drive in bands, and only a node is named on the ring, whole or not at all", () => {
  const { slices } = storageSlices(nodes);
  const maximums = storage.ringMaximums(slices, "read");
  for (const theme of ["light", "dark"] as const) {
    const projects = storage.slicePaint(slices.find((s) => s.label === "Projects")!, "read", maximums, theme);
    // the group with the most throughput has its drive's hue at full strength ("disk" is the only key of both nodes: the first hue)
    assert.deepEqual(projects, { kind: "fill", fill: theme === "light" ? "#0072b2" : "#56b4e9" });
  }
  const wide = { id: "x", label: "Studio", description: "", level: "node", node: "n", nodeIndex: 0, colourIndex: 0, sibling: 0, start: 0, end: 1.5, bytes: 1 } as Slice;
  assert.equal(storage.sliceLabel(wide)!.text, "Studio");
  assert.equal(storage.sliceLabel({ ...wide, label: "A node with a very long name indeed", end: 0.6 } as Slice), null, "a name that does not fit is not cut: no label");
  assert.equal(storage.sliceLabel({ ...wide, level: "group" } as Slice), null);
});

test("a part that an account may not open has its own slice id, even beside a rule of the same name", () => {
  const entry = (name: string, extra = {}) => ({ name, bytes: 1, scannedAt: 1, stale: false, notStored: false, errors: 0, hardLinks: "normal" as const, ...extra });
  const drive = { id: "d", devices: [{ name: "d", model: null }], mounts: [], usedBytes: 2, capacityBytes: 4, overageBytes: 0,
    groups: [entry("No access"), entry("No access", { restricted: true })] };
  const { slices } = storageSlices([{ node: "n", drives: [drive] }]);
  const ids = slices.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "no two slices share an id");
  // an id written before this change keeps its form
  assert.equal(slices.find((s) => s.group && !s.group.restricted)!.id, JSON.stringify(["n", "d", "No access", false]));
  assert.equal(storage.driveLabel({ ...drive, restricted: true, devices: [] } as never), "No access");
});

test("every old status page redirects into the app with its view, node and filters kept", () => {
  const to = (path: string, search = "") => {
    const url = new URL(legacyViewUrl(path, search, "#top")!, "https://filemanager.example");
    assert.match(url.pathname, /^\/views\/(?:storage|events|jobs)(?:\/|$)/);
    assert.equal(url.hash, "#top");
    const leaf = decodeState(url.search, url.pathname)!.tree;
    return leaf.kind === "leaf" ? leaf.view : undefined;
  };
  assert.deepEqual(to("/status"), { kind: "jobs", node: null });
  assert.deepEqual(to("/status", "?section=jobs&jobs=failed&job=agent:a:7"), { kind: "jobs", node: null, filter: "failed", job: "agent:a:7" });
  assert.deepEqual(to("/status", "?section=nodes"), { kind: "storage", node: null, mode: "size", slice: null });
  assert.deepEqual(to("/status/studio", "?section=events&prefix=/work&glob=*.log&kind=modify&type=file"),
    { kind: "events", node: "studio", prefix: "/work", glob: "*.log", change: "modify", entry: "file" });
  assert.deepEqual(to("/status", "?section=disk&top=5&consumer=process"), { kind: "storage", node: null, mode: "size", slice: null, tab: "disk", top: 5, consumer: "process" });
  assert.deepEqual(to("/status/studio/disk/nvme0n1", "?top=20"), { kind: "storage", node: "studio", mode: "size", slice: null, tab: "disk", disk: "nvme0n1", top: 20 });
  assert.deepEqual(to("/status/Blue%20Room/disk"), { kind: "storage", node: "Blue Room", mode: "size", slice: null, tab: "disk" });
  // a filter the panel does not know is dropped, never trusted
  assert.deepEqual(to("/status", "?section=events&kind=explode&type=socket"), { kind: "events", node: null });
});

test("the panel of every view is restored from the address with only the filters it knows", () => {
  const wire = (vw: unknown) => "?s=" + encodeURIComponent(JSON.stringify({ t: { i: "p1", n: "", p: "/", vw }, a: "p1" }));
  const view = (vw: unknown) => { const t = decodeState(wire(vw))!.tree; return t.kind === "leaf" ? t.view : undefined; };
  assert.deepEqual(view({ k: "disk", n: "a", d: "sda", t: 500, x: "bogus" }), { kind: "storage", node: "a", mode: "size", slice: null, tab: "disk", disk: "sda" });
  assert.deepEqual(view({ k: "events", e: "socket", c: "move", p: "/x" }), { kind: "events", node: null, prefix: "/x", change: "move" });
  assert.deepEqual(view({ k: "jobs", f: "recent" }), { kind: "jobs", node: null, filter: "recent" });
  assert.equal(decodeState(wire({ k: "nodes" }))!.tree.kind, "leaf");
});

test("a group whose folders are being sized shows its progress, and the panel asks again sooner", () => {
  const size = (n: number) => `${n} B`;
  const base = { bytes: 0, scannedAt: null, stale: false, notStored: true, errors: 0, hardLinks: "unknown" as const };
  const running = { ...base, name: "Run", scanning: { state: "scanning" as const, folders: 3, done: 1, entries: 1200, bytes: 4096 } };
  const waiting = { ...base, name: "Wait", scanning: { state: "queued" as const, folders: 1, done: 0, entries: 0, bytes: 0 } };
  const failed = { ...base, name: "Failed" };
  assert.equal(storage.scanningLabel(running, size), "Scanning · 1 of 3 folders · 1,200 entries · 4096 B");
  assert.equal(storage.scanningLabel(waiting, size), "Queued");
  assert.equal(storage.scanningLabel(failed, size), null);
  assert.equal(storage.scanningWord(running), "Scanning");
  assert.equal(storage.scanningWord(waiting), "Queued");
  assert.equal(storage.scanningWord(failed), null);
  const drive = (groups: typeof running[]) => ({ id: "d", devices: [], mounts: ["/"], usedBytes: 1, capacityBytes: 2, overageBytes: 0, groups });
  const result = (groups: typeof running[]) => ({ nodes: [{ node: "n", drives: [drive(groups)] }], unavailable: [], io: { status: "disabled" as const } });
  assert.equal(storage.storageRefreshMs(result([running, failed])), 10_000);
  assert.equal(storage.storageRefreshMs(result([failed])), 60_000);
  assert.equal(storage.storageRefreshMs(null), 60_000);
});

test("the Disk pressure tab keeps the map's colour mode and slice", () => {
  const view: LeafView = { kind: "storage", node: "a", mode: "read", slice: "s1" };
  const disk = viewAfterRoute(view, { node: "a", section: "disk", disk: "nvme0n1" });
  assert.deepEqual(disk, { kind: "storage", node: "a", mode: "read", slice: "s1", tab: "disk", disk: "nvme0n1" });
});

test("closing Job status or Live events returns focus to its button at the top right; Storage with no node shows every node's health", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const close = app.slice(app.indexOf("const closePanelView"), app.indexOf("// the sidebar gives the folder"));
  assert.match(close, /kind === "jobs" \? 'button\[aria-controls="jobs-panel"\]'/);
  assert.match(close, /kind === "events" \? "\.site-header \.events-btn"/);
  const panel = readFileSync(new URL("../src/ViewPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /: devices\?\.map\(\(device\) => \([\s\S]*<NodeHealth node=\{device\.name\} \/>/, "no node chosen: the health of every node");
});

test("an old address with Storage and Disk pressure keeps the options of both in the one Storage panel", () => {
  const wire = "?s=" + encodeURIComponent(JSON.stringify({ t: { i: "p3", d: "h", k: [
    { i: "p1", n: "", p: "/", vw: { k: "storage", n: "a", m: "read", s: "s1" } },
    { i: "p2", n: "", p: "/", vw: { k: "disk", n: "a", d: "nvme0n1", t: 10, x: "cgroup" } },
  ] }, a: "p1" }));
  const tree = decodeState(wire)!.tree as Leaf;
  assert.equal(tree.kind, "leaf");
  assert.deepEqual(tree.view, { kind: "storage", node: "a", mode: "read", slice: "s1", tab: "disk", disk: "nvme0n1", top: 10, consumer: "cgroup" });
});
