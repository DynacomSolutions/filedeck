import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { loadConfig } from "../src/config.ts";
import { DiskHistoryStore } from "../src/disk-history.ts";
import { DAY, DISKS_PATH } from "../src/disk-history-types.ts";
import { diskState, type DiskConsumers, type diskOverview } from "../src/disk-overview.ts";
import { runDisks } from "../src/disks-cli.ts";
import { createHub } from "../src/hub.ts";
import { Jobs } from "../src/jobs.ts";
import { registerSizeRoutes } from "../src/props.ts";

const when = Date.UTC(2026, 11, 6);
const hour = 3600_000;
const config = loadConfig({ FILEDECK_MODE: "hub" }).diskHistory;
const mount = (mountpoint: string, used: number, device = "/dev/disk") =>
  ({ mountpoint, device, total: 1000, used, free: 1000 - used, fstype: "xfs", network: false });
const fixtures = (t: TestContext) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fd-disks-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("disk colours use the configured thresholds, and no data takes precedence", () => {
  for (const [percent, expected] of [[79.99, "green"], [80, "amber"], [84.99, "amber"], [85, "red"], [null, "no data"]] as const) {
    assert.equal(diskState(percent, true, config), expected);
  }
  assert.equal(diskState(99, false, config), "no data");
});

test("hourly trends stay bounded and use a single filesystem identity", (t) => {
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  for (let i = 0; i <= 168; i++) {
    const time = when - 7 * DAY + i * hour;
    store.record(time, [{ node: "hq", mounts: [
      { ...mount("/data", 700 + i), aliases: [{ mountpoint: "/alias", device: "/dev/alias" }] },
      mount("/data", 999, "/dev/old"),
    ] }]);
  }
  const h = store.overviewHistory("hq", mount("/alias", 0, "/dev/alias"), when);
  assert.equal(h.day.points.length, 25);
  assert.equal(h.week.points.length, 56);
  assert.equal(h.day.changeBytes, 24);
  assert.equal(h.week.changeBytes, 168);
  assert.equal(h.week.points.at(-1)?.time, when);
  assert.equal(h.alert, "high");
  assert.equal(store.overviewHistory("hq", mount("/data", 0, "/dev/replaced"), when).week.changeBytes, null);
  store.record(when + hour, [{ node: "hq", mounts: [mount("/data", 824)] }]);
  assert.equal(store.overviewHistory("hq", mount("/data", 0), when + hour).alert, "high");
  store.record(when + 2 * hour, [{ node: "hq", mounts: [mount("/data", 800)] }]);
  assert.equal(store.overviewHistory("hq", mount("/data", 0), when + 2 * hour).alert, null);
});

test("the hub combines grouped local mounts, handles an offline node and shares a ten-second response", async (t) => {
  const file = path.join(fixtures(t), "disk-history.sqlite");
  const store = new DiskHistoryStore(file, config);
  store.record(when - hour, [{ node: "hq", mounts: [mount("/data", 860)] }]);
  store.close();
  let upstreamCalls = 0;
  const upstream = new Hono().get("/api/mounts", (c) => {
    assert.equal(c.req.query("all"), "1");
    upstreamCalls++;
    return c.json({ mounts: [
      mount("/data", 830), mount("/new", 210),
      { ...mount("/runtime", 1), runtime: true, group: true },
      { ...mount("/overlay", 1), runtime: true, fstype: "overlay" },
      { ...mount("/remote", 1), fstype: "nfs", network: true },
    ] });
  }).get("/api/du", (c) => {
    upstreamCalls++;
    assert.equal(c.req.query("cachedOnly"), "1");
    assert.equal(c.req.query("topConsumers"), "1");
    return c.json({ state: "not stored yet", children: [], largestChildChildren: [], truncated: false });
  }).get("/offline/api/mounts", (c) => c.text("offline", 503));
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  let now = when;
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_PUSH: "off", FILEDECK_DISK_HISTORY_FILE: file,
    FILEDECK_API_TOKEN: "test-read-token", FILEDECK_API_TOKEN_SCOPES: "fs-read",
    NODES: `hq=${url},macbook-m3-max=${url}/offline`,
  }), undefined, () => {}, { now: () => now });
  t.after(() => h.close());
  const get = () => h.request(DISKS_PATH, { headers: { "x-filedeck-token": "test-read-token" } });
  const results = await Promise.all([get(), get()]);
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  const [first, second] = await Promise.all(results.map((r) => r.json() as Promise<Awaited<ReturnType<typeof diskOverview>>>));
  assert.deepEqual(first, second);
  assert.equal(upstreamCalls, 3);
  assert.deepEqual(first!.nodes[1], { node: "macbook-m3-max", state: "no data", error: "agent unavailable", mounts: [], mac: null, cleanup: [] });
  assert.deepEqual(first!.nodes[0]!.mounts.map((m) => [m.path, m.state, m.alert, m.consumers.state]), [
    ["/data", "amber", "high", "not stored yet"],
    ["/new", "no data", null, "not stored yet"],
  ]);
  now += 9999;
  assert.equal((await get()).status, 200);
  assert.equal(upstreamCalls, 3);
  now++;
  assert.equal((await get()).status, 200);
  assert.equal(upstreamCalls, 6);
});

test("stored consumers are ranked and permission filtered, with one level under the largest", async (t) => {
  const dir = fixtures(t);
  for (let i = 0; i < 17; i++) {
    const folder = path.join(dir, "stored", `child-${i}`, "nested");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "file"), Buffer.alloc((i + 1) * 4096, 1));
  }
  fs.mkdirSync(path.join(dir, "empty"));
  const agent = new Hono();
  const jobs = new Jobs();
  const sizes = registerSizeRoutes(agent, loadConfig({ FILEDECK_ROOT: dir }), jobs, {
    canList: async (_c, paths) => paths.map((p) => p !== "/stored/child-16"),
  });
  t.after(() => sizes.close());
  await sizes.scan("/stored");
  const get = async (p: string) => {
    const res = await agent.request("/api/du?cachedOnly=1&topConsumers=1&path=" + p);
    assert.equal(res.status, 200);
    return await res.json() as DiskConsumers;
  };
  assert.equal((await get("/empty")).state, "not stored yet");
  const { state, children, largestChildChildren } = await get("/stored");
  assert.equal(state, "stored");
  assert.deepEqual(children.map((e) => e.path), Array.from({ length: 15 }, (_, i) => `/stored/child-${15 - i}`));
  assert.deepEqual(largestChildChildren.map((e) => e.path), ["/stored/child-15/nested"]);
  const st = fs.statSync(path.join(dir, "stored/child-15"));
  assert.equal(children[0]!.mtime, st.mtimeMs);
  assert.equal(children[0]!.owner?.uid, st.uid);
  assert.equal(children[0]!.stale, true);
  assert.equal(jobs.list().length, 0);
});

test("the overview refuses a du-only token and a sharing credential", async (t) => {
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token",
    FILEDECK_API_TOKEN: "du-only", FILEDECK_API_TOKEN_ACCOUNT: "owner", FILEDECK_PUSH: "off",
  }), undefined, () => {});
  t.after(() => h.close());
  h.auth!.accounts.create({ name: "owner", admin: false, nodes: {} });
  const cookie = "__Host-filedeck=" + h.auth!.sessions.create("virt", "owner");
  assert.equal((await h.request(DISKS_PATH, { headers: { cookie } })).status, 200);
  assert.equal((await h.request(DISKS_PATH, { headers: { "x-filedeck-token": "du-only" } })).status, 403);
  const mint = await h.request("/api/connections/share-tokens", {
    method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ label: "Overview test" }),
  });
  if (mint.status === 404) {
    // Main can lack the sharing routes until PR 454 merges.
    const token = "fds_" + "A".repeat(22) + "." + "B".repeat(43);
    assert.equal((await h.request(DISKS_PATH, { headers: { "x-filedeck-token": token } })).status, 401);
  } else {
    assert.equal(mint.status, 201);
    const { token } = await mint.json() as { token: string };
    const headers = { "x-filedeck-token": token };
    assert.equal((await h.request("/api/nodes", { headers })).status, 200);
    assert.equal((await h.request(DISKS_PATH, { headers })).status, 403);
    const shared = await h.request("/api/connections/share-session", { method: "POST", headers });
    assert.equal(shared.status, 200);
    const shareCookie = shared.headers.get("set-cookie")!.split(";", 1)[0]!;
    assert.equal((await h.request(DISKS_PATH, { headers: { cookie: shareCookie } })).status, 403);
  }
});

test("the CLI requests the overview once through the hub", async () => {
  let requests = 0;
  let output = "";
  const code = await runDisks(["--overview", "hq"], { FILEDECK_URL: "https://example.test", FILEDECK_TOKEN: "token" }, {
    fetch: async (url) => {
      assert.equal(String(url), "https://example.test" + DISKS_PATH);
      requests++;
      return Response.json({ at: when, nodes: [{ node: "hq" }, { node: "eu4" }] });
    },
    now: () => when, sleep: async () => {}, out: (s) => { output += s; }, err: assert.fail,
  });
  assert.equal(code, 0);
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(output), { at: when, nodes: [{ node: "hq" }] });
});

test("the hub serves metrics during an agent outage and limits cleanup to signed-in requests", async (t) => {
  const upstream = new Hono()
    .get("/api/mounts", (c) => c.text("offline", 503))
    .get("/api/v1/query", (c) => c.json({ status: "success", data: { resultType: "vector", result: [] } }))
    .get("/api/v1/query_range", (c) => c.json({ status: "success", data: { resultType: "matrix", result: [] } }))
    .get("/select/logsql/query", (c) => c.text(JSON.stringify({
      node: "macbook-m3-max", unit: "kubelet", _time: new Date(when - hour).toISOString(),
      _msg: "Removing image to free bytes",
    }) + "\n"));
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
    t.after(() => server.close());
  });
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_PUSH: "off",
    NODES: `macbook-m3-max=${url}`, FILEDECK_VM_QUERY_URL: url, FILEDECK_VLOGS_QUERY_URL: url,
    FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token",
    FILEDECK_API_TOKEN: "test-read-token", FILEDECK_API_TOKEN_SCOPES: "fs-read", FILEDECK_API_TOKEN_ACCOUNT: "owner",
  }), undefined, () => {}, { now: () => when });
  t.after(() => hub.close());
  hub.auth!.accounts.create({
    name: "owner", admin: false,
    nodes: { "macbook-m3-max": { runAs: "owner", grants: [{ path: "/", write: false }] } },
  });
  const cookie = "__Host-filedeck=" + hub.auth!.sessions.create("virt", "owner");
  const signedIn = await hub.request(DISKS_PATH, { headers: { cookie } });
  assert.equal(signedIn.status, 200);
  const { nodes } = await signedIn.json() as Awaited<ReturnType<typeof diskOverview>>;
  assert.equal(nodes[0]?.state, "no data");
  assert.deepEqual(nodes[0]?.mac, { current: [], day: [], week: [] });
  assert.equal(nodes[0]?.cleanup[0]?.source, "image-gc");

  const scoped = await hub.request(DISKS_PATH, { headers: { "x-filedeck-token": "test-read-token" } });
  assert.equal(scoped.status, 200);
  const result = await scoped.json() as Awaited<ReturnType<typeof diskOverview>>;
  assert.equal(result.nodes[0]?.node, "macbook-m3-max");
  assert.deepEqual(result.nodes[0]?.cleanup, []);
});
