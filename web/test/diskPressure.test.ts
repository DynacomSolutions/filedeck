import assert from "node:assert/strict";
import { test } from "node:test";
import { browserUrl, filesystemsOf, HISTORY_POINTS, polyline, pushPoint, worstLevel, type Filesystem, type Snapshot } from "../src/diskPressure.ts";
import { readNdjson } from "../src/ndjsonStream.ts";
import { statusHistoryAction, statusRoute, statusUrl } from "../src/statusRoute.ts";

test("disk route keeps node and disk in the path and the view options in the query", () => {
  const route = statusRoute("/status/web%201/disk/nvme0n1", "?top=50&consumer=path")!;
  assert.equal(route.section, "disk");
  assert.equal(route.node, "web 1");
  assert.equal(route.disk, "nvme0n1");
  assert.equal(route.top, 50);
  assert.equal(route.consumer, "path");
  assert.equal(statusUrl(route), "/status/web%201/disk/nvme0n1?top=50&consumer=path");
  const url = new URL(statusUrl(route), "https://files.test");
  assert.deepEqual(statusRoute(url.pathname, url.search), route);
});

test("disk route without a disk, and the node summary without a node", () => {
  const route = statusRoute("/status/a/disk", "")!;
  assert.equal(route.section, "disk");
  assert.equal(route.disk, undefined);
  assert.equal(statusUrl(route), "/status/a/disk");
  assert.equal(statusUrl({ node: null, section: "disk" }), "/status?section=disk");
  assert.equal(statusRoute("/status", "?section=disk")!.section, "disk");
  assert.equal(statusRoute("/status/a/disk/x/y", ""), null);
  assert.equal(statusRoute("/status/a/disk", "?top=500")!.top, undefined);
});

test("a change of node or disk pushes history, a view option replaces it", () => {
  const from = statusRoute("/status/a/disk/sda", "")!;
  assert.equal(statusHistoryAction(from, { ...from, disk: "sdb" }), "push");
  assert.equal(statusHistoryAction(from, { ...from, top: 10 }), "replace");
  assert.equal(statusHistoryAction(from, { ...from, consumer: "cgroup" }), "replace");
});

const snapshot = (at: number, util: number): Snapshot => ({
  type: "snapshot", node: "a", at, intervalMs: 1000, source: "proc",
  psi: { some: { avg10: 1, avg60: 1, avg300: 1 }, full: { avg10: 2, avg60: 2, avg300: 2 } },
  disks: [{ name: "sda", dev: "8:0", mounts: ["/"], util, rIops: 0, wIops: 0, rBps: 0, wBps: 0, queueDepth: 0, rAwaitMs: 0, wAwaitMs: 0, inflight: 0, consumers: [] }],
});

test("the history keeps the newest points of each disk", () => {
  let history = {};
  for (let i = 0; i < HISTORY_POINTS + 5; i++) history = pushPoint(history, snapshot(i, 0.5));
  const points = (history as Record<string, { at: number }[]>).sda!;
  assert.equal(points.length, HISTORY_POINTS);
  assert.equal(points.at(-1)!.at, HISTORY_POINTS + 4);
});

test("polyline maps values into the box and clamps them", () => {
  assert.equal(polyline([], 100, 10), "");
  assert.match(polyline([0, 2], 240, 10), /,10\.0 .*,0\.0$/);
});

test("filesystem levels: worst level and the filesystems of a disk", () => {
  const fs = (path: string, level: Filesystem["level"]): Filesystem => ({ path, level, availBytes: 1, sizeBytes: 2, freePercent: 50, loss1h: 0, loss6h: 0, growthBreach: false });
  assert.equal(worstLevel([fs("/", "ok"), fs("/v", "reserve")]), "reserve");
  assert.equal(worstLevel([fs("/", "critical"), fs("/v", "reserve")]), "critical");
  assert.equal(worstLevel([]), "ok");
  assert.deepEqual(filesystemsOf(snapshot(1, 0).disks[0]!, [fs("/", "ok"), fs("/v", "ok")]).map((f) => f.path), ["/"]);
});

test("a folder consumer opens in the file browser", () => {
  const url = new URL(browserUrl("a", "/var/log"), "https://files.test");
  assert.equal(url.pathname, "/files/~a/var/log");
  assert.deepEqual(JSON.parse(url.searchParams.get("s")!), { t: { i: "p1" }, a: "p1" });
});

test("readNdjson reads lines split across chunks", async () => {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(enc.encode('{"a":1}\n{"a"')); c.enqueue(enc.encode(':2}\n')); c.close(); } });
  const seen: unknown[] = [];
  await readNdjson(body, (v) => seen.push(v));
  assert.deepEqual(seen, [{ a: 1 }, { a: 2 }]);
});
