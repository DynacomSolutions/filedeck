import assert from "node:assert/strict";
import { test } from "node:test";
import { diskCounts, diskErrorMessage, diskPercent, disksUrl, filterDisks, mountState, parseDisksRoute, retryDiskRequest, summariseMac, type DiskMount, type DiskNode } from "../src/disks.ts";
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
  assert.deepEqual(diskCounts(nodes), { red: 1, amber: 1 });
  assert.deepEqual(filterDisks(nodes, { node: null, state: null }), nodes);
  assert.deepEqual(filterDisks(nodes, { node: "hq1", state: null }), [nodes[2]]);
  assert.deepEqual(filterDisks(nodes, { node: "hq", state: "amber" })[0]?.mounts.map((entry) => entry.path), ["/archive"]);
  // A mount at 90% with state "no data" is neither red nor amber.
  assert.deepEqual(filterDisks(nodes, { node: "eu3", state: "red" }), []);
  assert.deepEqual(filterDisks(nodes, { node: null, state: "amber" }).map((node) => [node.node, node.error]), [
    ["hq", undefined], ["hq1", "agent unreachable"],
  ]);
});

test("the server state decides the capacity, whatever the percent", () => {
  assert.equal(mountState(mount("/a", "no data", 86.8)), "no data");
  assert.equal(mountState(mount("/b", "red", 10)), "red");
  assert.equal(mountState(mount("/c", "amber", 99)), "amber");
  assert.equal(mountState(mount("/d", "green", 95)), "green");
  assert.equal(mountState(mount("/e", "unknown" as DiskMount["state"], 95)), "no data");
  const mixed: DiskNode[] = [{ node: "n", state: "ok", mounts: [mount("/a", "no data", 86.8), mount("/b", "red", 10), mount("/c", "amber", 99)] }];
  assert.deepEqual(diskCounts(mixed), { red: 1, amber: 1 });
  assert.deepEqual(filterDisks(mixed, { node: null, state: "red" })[0]?.mounts.map((entry) => entry.path), ["/b"]);
  assert.deepEqual(filterDisks(mixed, { node: null, state: "amber" })[0]?.mounts.map((entry) => entry.path), ["/c"]);
});

test("show the percentage below a threshold until the value reaches it, and nothing for unavailable values", () => {
  const cases = [[0, "0%"], [79.99, "79.9%"], [84.99, "84.9%"], [99.99, "99.9%"], [100, "100%"], [110, "110%"]] as const;
  for (const [percent, label] of cases) assert.deepEqual(diskPercent(percent), { label, width: Math.min(percent, 100) });
  for (const value of [null, NaN, -1, Infinity]) assert.equal(diskPercent(value), null);
});

test("failed requests give fixed messages and a refusal is not retried", () => {
  const failure = (status: number) => Object.assign(new Error("server text /secret/path"), { status });
  assert.equal(diskErrorMessage(failure(403)), "You do not have access to the disk overview.");
  for (const status of [503, 413]) assert.equal(diskErrorMessage(failure(status)), "Disk overview is not ready. Try again in a moment.");
  for (const error of [failure(500), new TypeError("network"), null]) assert.equal(diskErrorMessage(error), "Disk overview unavailable.");
  assert.equal(retryDiskRequest(failure(403)), false);
  assert.equal(retryDiskRequest(failure(503)), true);
});

test("summarise Mac metrics from the documented shape", () => {
  const points = (values: number[]) => values.map((value, i) => ({ time: 1000 * i, value }));
  const summary = summariseMac({
    current: [
      { metric: "mac_node_vm_admission_free_bytes", time: 5, value: 2048 },
      { metric: "mac_node_vm_admission_enabled", time: 5, value: 1 },
      { metric: "mac_node_vm_admission_waiting", pod: "vm-1", time: 5, value: 3 },
    ],
    day: [{ metric: "mac_node_vm_admission_free_bytes", points: points([5, 1, 9, 4]) }],
    week: [{ metric: "mac_node_image_cache_total_bytes", points: [] }],
  });
  assert.deepEqual(summary, {
    current: [
      { label: "VM admission free", kind: "bytes", value: 2048 },
      { label: "VM admission enabled", kind: "flag", value: 1 },
      { label: "VM admission waiting (vm-1)", kind: "count", value: 3 },
    ],
    ranges: [{ label: "VM admission free", window: "24 h", kind: "bytes", min: 1, max: 9, latest: 4 }],
  });
  assert.deepEqual(summariseMac({ error: "metrics unavailable" }), { error: "metrics unavailable" });
  assert.equal(summariseMac({ current: [], day: [], week: [] }), null);
  assert.equal(summariseMac("text"), null);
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
