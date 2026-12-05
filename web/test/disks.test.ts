import assert from "node:assert/strict";
import { test } from "node:test";
import { diskCapacity, diskCounts, diskPercent, disksUrl, filterDisks, parseDisksRoute, type DiskMount, type DiskNode } from "../src/disks.ts";
import { splitConnectionPath } from "../src/connectionShare.ts";

const mount = (path: string, state: DiskMount["state"], percent: DiskMount["percent"]): DiskMount => ({
  path, state, percent, device: path, size: null, used: null, free: null,
  day: { points: [], changeBytes: null }, week: { points: [], changeBytes: null },
  consumers: { state: "not stored yet", children: [], truncated: false },
});
const nodes: DiskNode[] = [
  { node: "hq", state: "ok", mounts: [mount("/data", "red", 85), mount("/archive", "amber", 80)] },
  { node: "eu3", state: "ok", mounts: [mount("/data", "green", 79.99), mount("/backup", "no data", 90)] },
  { node: "hq1", state: "no data", error: "agent unreachable", mounts: [] },
];

test("count mounts by capacity and retain offline nodes under a capacity filter", () => {
  assert.deepEqual(diskCounts(nodes), { red: 2, amber: 1 });
  assert.deepEqual(filterDisks(nodes, { node: null, state: null }), nodes);
  assert.deepEqual(filterDisks(nodes, { node: "hq1", state: null }), [nodes[2]]);
  assert.deepEqual(filterDisks(nodes, { node: "hq", state: "amber" })[0]?.mounts.map((entry) => entry.path), ["/archive"]);
  assert.deepEqual(filterDisks(nodes, { node: "eu3", state: "red" })[0]?.mounts.map((entry) => entry.path), ["/backup"]);
  assert.deepEqual(filterDisks(nodes, { node: null, state: "amber" }).map((node) => [node.node, node.error]), [
    ["hq", undefined], ["hq1", "agent unreachable"],
  ]);
});

test("show exact threshold crossings, real zero use and unavailable percentages", () => {
  const cases = [[0, "0%", "green"], [79.99, "79.9%", "green"], [80, "80%", "amber"], [84.99, "84.9%", "amber"], [85, "85%", "red"], [99.99, "99.9%", "red"], [100, "100%", "red"], [110, "110%", "red"]] as const;
  for (const [percent, label, colour] of cases) {
    assert.deepEqual(diskPercent(percent), { label, width: Math.min(percent, 100) });
    assert.equal(diskCapacity(percent), colour);
  }
  for (const value of [null, NaN, -1, Infinity]) {
    assert.equal(diskPercent(value), null);
    assert.equal(diskCapacity(value), "no data");
  }
});

test("the path opens Disks and the query holds its shareable filters", () => {
  assert.equal(parseDisksRoute("/", "?node=hq"), null);
  assert.deepEqual(parseDisksRoute("/disks", "?state=green"), { node: null, state: null });
  const expected = { node: "hq & mac", state: "red" } as const;
  const url = new URL(disksUrl("/filedeck", expected), "https://example.com");
  const { basePath, routePath } = splitConnectionPath(url.pathname);
  assert.equal(basePath, "/filedeck");
  assert.deepEqual(parseDisksRoute(routePath, url.search), expected);
});
