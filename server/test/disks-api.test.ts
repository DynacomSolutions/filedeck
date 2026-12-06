import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { loadConfig } from "../src/config.ts";
import { DiskHistoryStore, overviewHistoryQuery } from "../src/disk-history.ts";
import { DAY, DISK_ACCESS_HEADER, DISK_HISTORY_PATH, DISKS_PATH } from "../src/disk-history-types.ts";
import { DiskOverviewSources } from "../src/disk-overview-sources.ts";
import { DISK_OVERVIEW_BYTES, diskAccess, diskState, diskOverview, type DiskConsumers } from "../src/disk-overview.ts";
import { runDisks } from "../src/disks-cli.ts";
import { stat } from "../src/fsops.ts";
import { createHub } from "./hub-fixture.ts";
import { Jobs } from "../src/jobs.ts";
import { registerSizeRoutes } from "../src/props.ts";
import { RANK_FIRST, RANK_SMALLER, RANK_TIES, SizeStore } from "../src/size-store.ts";
import { validate } from "./size-store-fresh-support.ts";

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

test("stat reports the disk root when FILEDECK_ROOT is /", async () => {
  const root = fs.lstatSync("/");
  assert.deepEqual(await stat("/", "/"), {
    name: "/", path: "/", type: "dir", size: root.size, mtime: root.mtimeMs, mode: root.mode & 0o7777,
  });
});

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

test("overview history backfills existing aliases and seeks indexed identities in one query", (t) => {
  const file = path.join(fixtures(t), "history.sqlite");
  const old = new DiskHistoryStore(file, config);
  old.record(when - hour, [{ node: "hq", mounts: [
    { ...mount("/data", 700), aliases: [{ mountpoint: "/alias", device: "/dev/alias" }] },
    mount("/other", 300),
  ] }]);
  old.close();
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`
    DROP TRIGGER disk_fs_lookup_insert;
    DROP TRIGGER disk_fs_lookup_update;
    DROP TRIGGER disk_fs_lookup_delete;
    DROP TABLE disk_fs_lookup;
    DROP INDEX disk_hour_fs_time;
  `);
  const store = new DiskHistoryStore(file, config);
  t.after(() => store.close());
  const mounts = [mount("/alias", 0, "/dev/alias"), mount("/other", 0), mount("/missing", 0)];
  const { sql, bindings } = overviewHistoryQuery("hq", mounts, when - 7 * DAY, when);
  const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(bindings).map((row) => row.detail).join("\n");
  assert.match(plan, /SEARCH disk_fs_lookup .*node=\? AND mountpoint=\? AND device=\?/);
  assert.match(plan, /SEARCH d USING INDEX disk_hour_fs_time .*fs=\? AND time>\? AND time<\?/);
  assert.doesNotMatch(plan, /SCAN (?:disk_fs(?:_lookup)?|disk_hour|d)\b/);
  assert.deepEqual(store.overviewHistories("hq", mounts, when).map((h) => h.week.points[0]?.used),
    [700, 300, undefined]);
  store.record(when, [{ node: "hq", mounts: [mount("/data", 750)] }]);
  assert.deepEqual(store.overviewHistory("hq", mounts[0]!, when).week.points, []);
});

test("the overview history query uses portable SQL", () => {
  const { sql } = overviewHistoryQuery("hq", [mount("/data", 0)], when - 7 * DAY, when);
  assert.doesNotMatch(sql, /\b(?:INDEXED\s+BY|PRAGMA|json_each)\b/i);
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
  assert.deepEqual(first!.nodes[1], { node: "macbook-m3-max", state: "no data", error: "agent unavailable", mounts: [], cleanup: [] });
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

const consumer = (path: string, name = "owner") => ({
  path, bytes: 42, mtime: when, scannedAt: when, stale: false, owner: { uid: 42, name },
});

test("a bearer-only agent supplies mount totals but no virtual account consumers", async (t) => {
  const file = path.join(fixtures(t), "disks.sqlite");
  const history = new DiskHistoryStore(file, config);
  history.record(when - hour, [{ node: "hq", mounts: [mount("/team", 460), mount("/private", 900)] }]);
  history.close();
  let permission: "unchecked" | "allowed" | "denied" = "unchecked";
  const upstream = new Hono().get("/api/info", (c) => c.json({ accessHeader: permission !== "unchecked" }))
    .get("/api/mounts", (c) => c.json({
    mounts: [
      { ...mount("/team", 500), aliases: [{ mountpoint: "/private", device: "/dev/private" }] },
      mount("/private", 930), mount("/team/../private", 990),
    ],
  })).get("/api/du", (c) => {
    if (permission === "denied") return c.text("permission denied", 403);
    if (permission === "allowed") c.header(DISK_ACCESS_HEADER, "1");
    return c.json({
      state: "stored", truncated: false,
      children: [consumer("/private/folder", "private-owner"), consumer("/team/member")],
      largestChildChildren: [consumer("/private/folder/child", "private-owner")],
      extra: { path: "/private", owner: "private-owner" },
    });
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    FILEDECK_DISK_HISTORY_FILE: file, NODES: "hq=http://127.0.0.1:" + (server.address() as { port: number }).port,
  }), undefined, () => {}, { now: () => when });
  t.after(() => h.close());
  const nodes = (folder: string) => ({ hq: { runAs: "reader", grants: [{ path: folder, write: false }] } });
  h.auth!.accounts.create({ name: "reader", admin: false, nodes: nodes("/team") });
  const cookie = (kind: "sys" | "virt") => "__Host-filedeck=" + h.auth!.sessions.create(kind, "reader");
  const get = (kind: "sys" | "virt") => h.request(DISKS_PATH, { headers: { cookie: cookie(kind) } });
  const reader = cookie("virt");
  for (const query of ["", "?all=1"]) {
    const direct = await h.request("/api/nodes/hq/api/mounts" + query, { headers: { cookie: reader } });
    assert.equal(direct.status, 200);
    assert.deepEqual(await direct.json(), { mounts: [{ ...mount("/team", 500), aliases: [] }] });
  }
  const readAsReader = () => h.request(DISKS_PATH, { headers: { cookie: reader } });
  const proxy = await h.request("/api/nodes/hq/api/du?path=/team&cachedOnly=1&topConsumers=1", { headers: { cookie: reader } });
  assert.equal(proxy.status, 503);
  assert.deepEqual(await proxy.json(), { error: "agent upgrade pending" });
  const text = await (await readAsReader()).text();
  assert.doesNotMatch(text, /private/);
  const first = JSON.parse(text);
  assert.deepEqual(first.nodes[0].mounts.map((m: { path: string }) => m.path), ["/team"]);
  assert.doesNotMatch(text, /member|owner/);
  assert.equal(first.nodes[0].mounts[0].used, 500);
  assert.equal(first.nodes[0].mounts[0].consumers.state, "unavailable");
  assert.deepEqual(first.nodes[0].mounts[0].consumers.children, []);
  assert.equal(first.nodes[0].error, "consumers not available for this account");
  assert.equal(first.nodes[0].mounts[0].week.points[0].used, 460);
  const restricted = await (await get("sys")).json();
  assert.equal(restricted.nodes[0].error, "agent upgrade pending");
  assert.deepEqual(restricted.nodes[0].mounts, []);

  permission = "allowed";
  const verified = await (await readAsReader()).json();
  assert.deepEqual(verified.nodes[0].mounts[0].consumers.children, [consumer("/team/member")]);
  permission = "denied";
  // A runAs permission change does not change the account epoch or grants.
  const denied = await (await readAsReader()).json();
  assert.deepEqual(denied.nodes[0].mounts[0].consumers.children, []);
  assert.equal(denied.nodes[0].mounts[0].used, 500);
  assert.equal(denied.nodes[0].error, "consumers not available for this account");

  h.auth!.accounts.update("reader", { nodes: nodes("/private") });
  const changed = await (await get("virt")).json();
  assert.deepEqual(changed.nodes[0].mounts.map((m: { path: string }) => m.path), ["/private"]);
});

test("mixed-version agents must confirm disk access for system accounts with Act as root off", async (t) => {
  const file = path.join(fixtures(t), "disks.sqlite");
  const history = new DiskHistoryStore(file, config);
  history.record(when - hour, [{ node: "hq", mounts: [mount("/team", 460)] }]);
  history.close();
  let upgraded = false;
  let statStatus = 200;
  let attested = false;
  let statHeader: string | undefined;
  let statCalls = 0;
  const agent = new Hono()
    .get("/api/info", (c) => c.json(upgraded ? { accessHeader: true } : {}))
    .get("/api/mounts", (c) => {
      if (attested) c.header(DISK_ACCESS_HEADER, "1");
      return c.json({ mounts: [mount("/team", 500)] });
    })
    .get("/api/du", (c) => {
      if (attested) c.header(DISK_ACCESS_HEADER, "1");
      return c.json({ state: "stored", children: [consumer("/team/member")], largestChildChildren: [], truncated: false });
    })
    .get("/api/fs/stat", (c) => {
      statCalls++;
      assert.equal(c.req.query("path"), "/team");
      assert.equal(c.req.header(DISK_ACCESS_HEADER), undefined);
      const header = statHeader ?? (attested ? "1" : undefined);
      if (header !== undefined) c.header(DISK_ACCESS_HEADER, header);
      if (statStatus === 403) return c.json({ error: "permission denied" }, 403);
      if (statStatus === 404) return c.json({ error: "path missing" }, 404);
      if (statStatus === 503) return c.json({ error: "worker unavailable" }, 503);
      return c.json({ size: 42 });
    });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    FILEDECK_ADMINS: "admin", FILEDECK_DISK_HISTORY_FILE: file,
    NODES: "hq=http://127.0.0.1:" + (server.address() as { port: number }).port,
  }), undefined, () => {}, { now: () => when });
  t.after(() => h.close());
  const reader = h.auth!.sessions.create("sys", "reader");
  const admin = h.auth!.sessions.create("sys", "admin");
  h.auth!.accounts.create({ name: "virtual", admin: false, nodes: { hq: { runAs: "reader", grants: [{ path: "/team", write: false }] } } });
  const virtual = h.auth!.sessions.create("virt", "virtual");
  const request = (route: string, session: string, headers?: Record<string, string>) =>
    h.request(route, { headers: { ...headers, cookie: "__Host-filedeck=" + session } });
  const stat = "/api/nodes/hq/api/fs/stat?path=/team";
  const consumers = "/api/nodes/hq/api/du?path=/team&cachedOnly=1&topConsumers=1";
  const overview = async () => {
    const res = await request(DISKS_PATH, admin);
    assert.equal(res.status, 200);
    return (await res.json() as Awaited<ReturnType<typeof diskOverview>>).nodes[0]!;
  };
  const trend = DISK_HISTORY_PATH + "?" + new URLSearchParams({
    node: "hq", mount: "/team", since: String(when - hour), until: String(when),
  });
  const pending = async (res: Response) => {
    assert.equal(res.status, 503);
    assert.ok(res.headers.get("retry-after"));
    assert.deepEqual(await res.json(), { error: "agent upgrade pending" });
  };
  await pending(await request(stat, reader));
  await pending(await request(stat, admin, { [DISK_ACCESS_HEADER]: "1" }));
  await pending(await request(stat, virtual));
  assert.equal((await request("/api/nodes/hq/api/fs/stat?path=/private", virtual)).status, 403);
  assert.equal(statCalls, 3, "the proxy refuses paths outside the grant before calling the agent");
  for (const status of [403, 404, 503]) {
    statStatus = status;
    for (const session of [reader, admin, virtual]) {
      await pending(await request(stat, session, { [DISK_ACCESS_HEADER]: "1" }));
    }
  }
  statStatus = 200;
  await pending(await request(trend, reader));
  await pending(await request(trend, admin));
  for (const query of ["", "?all=1"]) {
    await pending(await request("/api/nodes/hq/api/mounts" + query, reader));
    await pending(await request("/api/nodes/hq/api/mounts" + query, admin));
  }
  await pending(await request(consumers, admin));
  const oldNode = await overview();
  assert.equal(oldNode.error, "agent upgrade pending");
  assert.deepEqual(oldNode.mounts, []);

  statStatus = 503;
  await pending(await request(trend, admin));
  statHeader = "1";
  const unavailableTrend = await request(trend, admin);
  assert.equal(unavailableTrend.status, 503);
  assert.equal(unavailableTrend.headers.get("retry-after"), "10");
  assert.deepEqual(await unavailableTrend.json(), { error: "agent unavailable" });
  statHeader = undefined;
  statStatus = 200;

  h.auth!.sessions.setAsRoot(admin, Date.now() + 60_000);
  assert.equal((await request(stat, admin)).status, 200);
  const adminTrend = await request(trend, admin);
  assert.equal(adminTrend.status, 200);
  assert.equal((await adminTrend.json()).points[0].used, 460);

  h.auth!.sessions.setAsRoot(admin, null);
  attested = true;
  for (const session of [admin, reader, virtual]) {
    const res = await request(stat, session);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { size: 42 });
  }
  assert.equal((await request("/api/nodes/hq/api/fs/stat?path=/private", virtual)).status, 403);
  statHeader = "0";
  await pending(await request(stat, admin));
  statHeader = undefined;
  const previousMounts = await request("/api/nodes/hq/api/mounts?all=1", admin);
  assert.equal(previousMounts.status, 200);
  assert.deepEqual(await previousMounts.json(), { mounts: [mount("/team", 500)] });
  const previousNode = await overview();
  assert.equal(previousNode.error, undefined);
  assert.deepEqual(previousNode.mounts.map((row) => [row.path, row.used]), [["/team", 500]]);
  assert.deepEqual(previousNode.mounts[0]!.consumers.children, [consumer("/team/member")]);
  assert.equal((await request(trend, admin)).status, 200);
  const previousConsumers = await request(consumers, admin);
  assert.equal(previousConsumers.status, 200);
  assert.deepEqual((await previousConsumers.json()).children, [consumer("/team/member")]);

  upgraded = true;
  attested = false;
  await pending(await request(consumers, admin));
  await pending(await request(stat, reader));
  await pending(await request(trend, reader));

  attested = true;
  assert.equal((await request(stat, reader)).status, 200);
  assert.equal((await request(trend, reader)).status, 200);
  const verifiedAdminTrend = await request(trend, admin);
  assert.equal(verifiedAdminTrend.status, 200);
  assert.equal((await verifiedAdminTrend.json()).points[0].used, 460);
  statStatus = 403;
  assert.equal((await request(stat, reader)).status, 403);
  const deniedStat = await request(stat, admin);
  assert.equal(deniedStat.status, 403);
  assert.deepEqual(await deniedStat.json(), { error: "permission denied" });
  assert.equal((await request(trend, reader)).status, 403);
});

test("disk routes apply the account and agent response matrix", async (t) => {
  const file = path.join(fixtures(t), "disks.sqlite");
  const store = new DiskHistoryStore(file, config);
  store.record(when - hour, [{ node: "hq", mounts: [mount("/team", 460)] }]);
  store.close();
  const agentData = {
    "/api/mounts": { mounts: [mount("/team", 500), mount("/private", 900, "/dev/private")] },
    "/api/fs/stat": { size: 42 },
    "/api/du": { state: "stored", children: [consumer("/team/member")], largestChildChildren: [], truncated: false },
  };
  type AgentRoute = keyof typeof agentData;
  let replyRoute: AgentRoute | undefined;
  let replyStatus: 200 | 403 | 404 | 500 = 200;
  let replyHeader: string | undefined;
  let calls = 0;
  const agent = new Hono();
  for (const route of Object.keys(agentData) as AgentRoute[]) {
    agent.get(route, (c) => {
      const ranked = c.req.query("topConsumers") === "1";
      const data = route !== "/api/du" ? agentData[route] : ranked ? {
        ...agentData[route],
        children: [consumer("/team/member"), consumer("/team-private")],
        largestChildChildren: [consumer("/team/member/child"), consumer("/private/child")],
      } : {
        path: "/team",
        entries: [{ ...consumer("/team/member"), mount: "/" }, consumer("/team-private")],
      };
      calls++;
      assert.equal(c.req.header(DISK_ACCESS_HEADER), undefined);
      const header = replyRoute === route || !replyRoute ? replyHeader : "1";
      if (header !== undefined) c.header(DISK_ACCESS_HEADER, header);
      const status = replyRoute === route || !replyRoute ? replyStatus : 200;
      return c.json(status === 200 ? data : { error: "agent error" }, status);
    });
  }
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    FILEDECK_ADMINS: "admin", FILEDECK_DISK_HISTORY_FILE: file,
    NODES: ["hq", ".", ".."].map((node) => node + "=http://127.0.0.1:" + (server.address() as { port: number }).port).join(","),
  }), undefined, () => {}, { now: () => when });
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "virtual", admin: false, nodes: Object.fromEntries(["hq", ".", ".."].map((node) => [node, { runAs: "reader", grants: [{ path: "/team", write: false }] }])) });
  const root = hub.auth!.sessions.create("sys", "admin");
  hub.auth!.sessions.setAsRoot(root, Date.now() + 60_000);
  const accounts = {
    root,
    system: hub.auth!.sessions.create("sys", "reader"),
    admin: hub.auth!.sessions.create("sys", "admin"),
    folder: hub.auth!.sessions.create("virt", "virtual"),
    unknown: hub.auth!.sessions.create("virt", "missing"),
  };
  const prefix = "/api/nodes/hq";
  const mounts = prefix + "/api/mounts";
  const stat = prefix + "/api/fs/stat?path=/team";
  const duRoutes = [prefix, "/api/dot-nodes/@.", "/api/dot-nodes/@.."].flatMap((base) =>
    ["", "&cachedOnly=1", "&cachedOnly=1&children=1", "&cachedOnly=1&topConsumers=1", "&fresh=1", "&refresh=auto"]
      .map((flags) => base + "/api/du?path=/team" + flags));
  const history = DISK_HISTORY_PATH + "?" + new URLSearchParams({
    node: "hq", mount: "/team", since: String(when - hour), until: String(when),
  });
  const request = (route: string, session: string) => hub.request(route, {
    headers: { cookie: "__Host-filedeck=" + session, [DISK_ACCESS_HEADER]: "1" },
  });
  const assertPending = async (res: Response, label: string) => {
    assert.equal(res.status, 503, label);
    assert.equal(res.headers.get("retry-after"), "10", label);
    assert.equal(res.headers.get("cache-control"), "no-store", label);
    assert.deepEqual(await res.json(), { error: "agent upgrade pending" }, label);
  };
  for (const [account, session] of Object.entries(accounts)) {
    const system = account === "system" || account === "admin";
    const folder = account === "folder";
    for (const header of ["1", undefined, "0", "1, 1"]) {
      replyHeader = header;
      for (const status of [200, 403, 404, 500] as const) {
        replyStatus = status;
        const label = `${account}, agent ${status}, header ${header}`;
        const before = calls;
        for (const route of [mounts, mounts + "?all=1", stat, ...duRoutes, history]) {
          const res = await request(route, session);
          const routeLabel = `${label}: ${route}`;
          const needsHeader = system || (folder && (route === stat || duRoutes.includes(route)));
          if (account === "unknown") {
            assert.equal(res.status, 401, routeLabel);
          } else if (needsHeader && header !== "1") {
            await assertPending(res, routeLabel);
          } else if (route === history) {
            const expected = !system || status === 200 ? 200 : status === 500 ? 503 : 403;
            assert.equal(res.status, expected, routeLabel);
          } else if (folder && route.startsWith(mounts)) {
            assert.equal(res.status, status === 200 ? 200 : 502, routeLabel);
            if (status === 200) assert.deepEqual(await res.json(), { mounts: [mount("/team", 500)] }, routeLabel);
          } else {
            assert.equal(res.status, status, routeLabel);
            if (status === 200 && duRoutes.includes(route)) {
              const body = await res.json();
              const rows = body.entries ?? body.children;
              assert.deepEqual(rows.map((row: { path: string }) => row.path),
                folder ? ["/team/member"] : ["/team/member", "/team-private"], routeLabel);
              if (folder && body.entries) assert.equal(rows[0]?.mount, undefined, routeLabel);
              if (folder && body.children) assert.deepEqual(body.largestChildChildren, [consumer("/team/member/child")], routeLabel);
            } else {
              await res.body?.cancel();
            }
          }
        }
        const res = await request(DISKS_PATH, session);
        if (account === "unknown") {
          assert.equal(res.status, 401, label);
          assert.equal(calls, before, label);
          continue;
        }
        assert.equal(res.status, 200, label);
        const { nodes: [node] } = await res.json() as Awaited<ReturnType<typeof diskOverview>>;
        assert.ok(node, label);
        assert.deepEqual(node.cleanup, [], label);
        if (system && header !== "1") {
          assert.equal(node.error, "agent upgrade pending", label);
          assert.deepEqual(node.mounts, [], label);
        } else if (status !== 200) {
          assert.equal(node.error, status === 500 ? "agent unavailable" : "mounts unavailable", label);
          assert.deepEqual(node.mounts, [], label);
        } else {
          assert.deepEqual(node.mounts.map((row) => row.path), folder ? ["/team"] : ["/team", "/private"], label);
          assert.equal(node.mounts[0]?.consumers.state, folder && header !== "1" ? "unavailable" : "stored", label);
        }
      }
    }
  }
  for (const route of [stat, ...duRoutes, history]) {
    const before = calls;
    assert.equal((await request(route.replace("%2Fteam", "%2Fprivate").replace("/team", "/private"), accounts.folder)).status, 403);
    assert.equal(calls, before);
  }
  replyRoute = "/api/du";
  replyHeader = undefined;
  const openHub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    NODES: "hq=http://127.0.0.1:" + (server.address() as { port: number }).port,
  }));
  t.after(() => openHub.close());
  for (const status of [200, 403, 404, 500] as const) {
    replyStatus = status;
    const res = await openHub.request(duRoutes[1]!);
    assert.equal(res.status, status);
    if (status === 200) assert.equal((await res.json()).entries.length, 2);
  }
  for (const route of ["/api/fs/stat", "/api/du"] as const) {
    replyRoute = route;
    replyHeader = undefined;
    for (const status of [200, 403, 404, 500] as const) {
      replyStatus = status;
      const { nodes: [node] } = await (await request(DISKS_PATH, accounts.admin)).json() as Awaited<ReturnType<typeof diskOverview>>;
      assert.ok(node);
      assert.equal(node.error, "agent upgrade pending", `${route}: ${status}`);
      assert.deepEqual(node.mounts, []);
    }
  }
});

test("history access is independent of consumer reads and SQLite errors stay on their node", async (t) => {
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  store.record(when - hour, [{ node: "ok", mounts: [mount("/data", 720)] }]);
  const history = store.overviewHistories.bind(store);
  t.mock.method(store, "overviewHistories", (node: string, row: Parameters<typeof history>[1], at: number) => {
    if (node === "failed") throw new Error("SQLite read failed");
    return history(node, row, at);
  });
  const headers = { [DISK_ACCESS_HEADER]: "1" };
  const report = await diskOverview(["ok", "failed", "denied"], when, config, store, async (node, route) => {
    if (route.startsWith("/api/mounts")) return Response.json({ mounts: [mount("/data", 800)] }, { headers });
    if (route.startsWith("/api/fs/stat")) return new Response(null, { status: node === "denied" ? 403 : 200, headers });
    return new Response(null, { status: 503, headers });
  }, new AbortController().signal, () => diskAccess(true));
  assert.equal(report.nodes[0]!.mounts[0]!.week.points[0]!.used, 720);
  assert.equal(report.nodes[0]!.mounts[0]!.consumers.state, "unavailable");
  assert.match(report.nodes[1]!.error!, /disk history unavailable/);
  assert.deepEqual(report.nodes[1]!.mounts[0]!.week.points, []);
  assert.deepEqual(report.nodes[2]!.mounts, []);
});

test("the overview bounds lookups and response size across wide nodes", async (t) => {
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  const nodes = Array.from({ length: 10 }, (_, i) => "node-" + i);
  const lookup = store.overviewHistories.bind(store);
  let historyMounts = 0;
  t.mock.method(store, "overviewHistories", (...args: Parameters<typeof lookup>) => {
    historyMounts += args[1].length;
    return lookup(...args);
  });
  const mounts = Array.from({ length: 1000 }, (_, i) => mount("/mount-" + i, 950));
  let inFlight = 0;
  let peak = 0;
  let duCalls = 0;
  const report = await diskOverview(nodes, when, config, store, async (node, route) => {
    peak = Math.max(peak, ++inFlight);
    await new Promise<void>((resolve) => setImmediate(resolve));
    inFlight--;
    if (route.startsWith("/api/mounts")) return Response.json({ mounts: node === nodes[0] ? [] : [...mounts, mounts[0]] });
    duCalls++;
    const p = new URLSearchParams(route.split("?")[1]).get("path");
    return Response.json({
      state: "stored", truncated: false,
      children: [consumer(p + "/child", "한".repeat(9000))], largestChildChildren: [],
    });
  }, new AbortController().signal);
  assert.equal(report.nodes.length, nodes.length);
  assert.equal(historyMounts, 512);
  assert.ok(peak >= 2 && peak <= 8);
  assert.equal(duCalls, (nodes.length - 1) * 64);
  assert.ok(Buffer.byteLength(JSON.stringify(report)) <= DISK_OVERVIEW_BYTES);
  assert.deepEqual(report.nodes[0]!.mounts, []);
  for (const n of report.nodes.slice(1)) {
    assert.ok(n.mounts.length > 0 && n.mounts.length < 64);
    assert.equal(n.mounts.length + (n.omittedMounts ?? 0), 1000);
  }
});

test("at most eight nodes can have pending agent calls", async (t) => {
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  const nodes = Array.from({ length: 12 }, (_, i) => "node-" + i);
  let active = 0;
  let peak = 0;
  const report = await diskOverview(nodes, when, config, store, async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return Response.json({ mounts: [] });
  }, new AbortController().signal);
  assert.equal(peak, 8);
  assert.equal(report.nodes.length, 12);
});

test("a ninth node gets its own deadline after the first eight time out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  const nodes = Array.from({ length: 9 }, (_, i) => "node-" + i);
  let started = 0;
  const pending = diskOverview(nodes, when, config, store, async (node, route) => {
    if (node !== nodes[8]) {
      started++;
      return new Response(new ReadableStream());
    }
    if (route.startsWith("/api/mounts")) return Response.json({ mounts: [mount("/data", 830)] });
    return Response.json({ state: "not stored yet", children: [], largestChildChildren: [], truncated: false });
  }, new AbortController().signal);
  assert.equal(started, 8);
  t.mock.timers.tick(8_000);
  const report = await pending;
  assert.ok(report.nodes.slice(0, 8).every((node) => node.error === "agent request timed out"));
  assert.equal(report.nodes[8]?.mounts[0]?.used, 830);
  assert.equal(report.omittedNodes, undefined);
});

test("an agent that stalls after sending headers gets a node error at the deadline", async (t) => {
  const store = new DiskHistoryStore(":memory:", config);
  t.after(() => store.close());
  const controller = new AbortController();
  let started!: () => void;
  let cancelled = false;
  const reading = new Promise<void>((resolve) => { started = resolve; });
  const pending = diskOverview(["stalled", "ok"], when, config, store, async (node) => {
    if (node === "ok") return Response.json({ mounts: [] });
    return new Response(new ReadableStream({
      pull() { started(); },
      cancel() { cancelled = true; },
    }));
  }, controller.signal);
  await reading;
  // Let the healthy node finish parsing its complete reply before the deadline.
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort(new DOMException("deadline exceeded", "TimeoutError"));
  const report = await pending;
  assert.equal(report.nodes[0]!.error, "agent request timed out");
  assert.equal(report.nodes[1]!.error, undefined);
  assert.equal(cancelled, true);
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
  const sizes = registerSizeRoutes(agent, loadConfig({ FILEDECK_ROOT: dir, FILEDECK_INDEX_DIR: path.join(dir, "index") }), jobs, {
    canList: async (_c, paths) => paths.map((p) => p !== "/stored/child-16"),
  });
  t.after(() => sizes.close());
  await validate(sizes, "/stored");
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
  assert.equal(children[0]!.stale, false);
  fs.mkdirSync(path.join(dir, "etc"));
  const passwd = path.join(dir, "etc", "passwd");
  const account = `reader:x:${st.uid}:0::/:/bin/sh\n`;
  fs.writeFileSync(passwd, account);
  assert.equal((await get("/stored")).children[0]!.owner?.name, "reader");
  fs.writeFileSync(passwd, account + "#".repeat(1024 * 1024));
  assert.equal((await get("/stored")).children[0]!.owner?.name, null);
  sizes.markStale("/stored/child-15/nested");
  assert.equal((await get("/stored")).children[0]!.stale, true);
  fs.rmSync(path.join(dir, "stored/child-15"), { recursive: true });
  const deleted = (await get("/stored")).children[0]!;
  assert.equal(deleted.path, "/stored/child-15");
  assert.equal(deleted.owner, null);
  assert.equal(deleted.stale, true);
  assert.equal(jobs.list().length, 0);
  const db = new DatabaseSync(sizes.storeFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000; DROP INDEX sizes_rank");
    assert.equal((await get("/empty")).state, "unavailable");
  } finally {
    db.close();
  }
});

test("the size ranking seeks through ties and smaller sizes without a sort", async (t) => {
  const file = path.join(fixtures(t), "wide.sqlite");
  const sizes = new SizeStore(file, { root: "/", ttlMs: hour, maxEntries: 30_000 });
  t.after(() => sizes.close());
  await sizes.mayScan();
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec("PRAGMA busy_timeout = 5000");
  const metrics = db.prepare("PRAGMA table_info(sizes)").all().filter((c) => /^(own|tot)_/.test(String(c.name)));
  db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 24999)
    INSERT INTO sizes (path, parent, dev, scanned_at, ${metrics.map((m) => m.name)})
    SELECT printf('/wide/%05d', i), '/wide', 1, 1, ${metrics.map((m) => m.name === "tot_disk" ? "CASE WHEN i < 520 THEN 1024 ELSE 512 END" : "0")}
    FROM n
  `);
  const result = await sizes.largestStoredChildren("/wide", 1, async (paths) => paths.map((p) => p > "/wide/00514"));
  assert.deepEqual(result?.entries.map((e) => [e.path, e.bytes]), Array.from({ length: 15 }, (_, i) =>
    ["/wide/" + String(i + 515).padStart(5, "0"), i < 5 ? 1024 : 512]));
  const hidden = await sizes.largestStoredChildren("/wide", 1, async (paths) => paths.map(() => false));
  assert.deepEqual(hidden, { entries: [], truncated: true });
  const scope = ["/wide", "/wide", 1] as const;
  for (const [sql, args] of [[RANK_FIRST, [...scope, 15]], [RANK_TIES, [...scope, 1024, "/wide/00519", 15]], [RANK_SMALLER, [...scope, 1024, 15]]] as const) {
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map((r) => r.detail).join("\n");
    assert.match(plan, /SEARCH.*sizes_rank/);
    assert.doesNotMatch(plan, /TEMP B-TREE/);
  }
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
  assert.equal(mint.status, 201);
  const { token } = await mint.json() as { token: string };
  const headers = { "x-filedeck-token": token };
  assert.equal((await h.request("/api/nodes", { headers })).status, 200);
  assert.equal((await h.request(DISKS_PATH, { headers })).status, 403);
  const shared = await h.request("/api/connections/share-session", { method: "POST", headers });
  assert.equal(shared.status, 200);
  const shareCookie = shared.headers.get("set-cookie")!.split(";", 1)[0]!;
  assert.equal((await h.request("/api/nodes", { headers: { cookie: shareCookie } })).status, 200);
  assert.equal((await h.request(DISKS_PATH, { headers: { cookie: shareCookie } })).status, 403);
});

test("the CLI requests the overview once through the hub", async () => {
  let requests = 0;
  let output = "";
  const code = await runDisks(["--overview", "hq"], { FILEDECK_URL: "https://example.test", FILEDECK_TOKEN: "token" }, {
    fetch: async (url) => {
      assert.equal(String(url), "https://example.test" + DISKS_PATH);
      requests++;
      return Response.json({ at: when, nodes: [{ node: "hq", mounts: [] }, { node: "eu4", mounts: [] }] });
    },
    now: () => when, sleep: async () => {}, out: (s) => { output += s; }, err: assert.fail,
  });
  assert.equal(code, 0);
  assert.equal(requests, 1);
  assert.deepEqual(JSON.parse(output), { at: when, nodes: [{ node: "hq", mounts: [] }] });
});

test("the CLI keeps a truncated ranking in JSON and exits with code 1", async () => {
  const report = {
    at: when,
    nodes: [{
      node: "hq",
      mounts: [{
        path: "/data",
        consumers: { state: "stored", children: [consumer("/data/dir")], largestChildChildren: [], truncated: true },
      }],
    }],
  };
  let output = "";
  const code = await runDisks(["--overview"], { FILEDECK_URL: "https://example.test", FILEDECK_TOKEN: "token" }, {
    fetch: async () => Response.json(report),
    now: () => when, sleep: async () => {}, out: (s) => { output += s; }, err: assert.fail,
  });
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(output), report);
});

test("the CLI reports omissions and distinguishes omitted nodes from unknown nodes", async () => {
  const report = { at: when, nodes: [{ node: "hq", mounts: [] }], omittedNodes: 1 };
  for (const [node, message] of [[undefined, ""], ["eu4", "node eu4 was omitted from the overview"], ["typo", "unknown node"]] as const) {
    const requests: string[] = [];
    let output = "";
    let errors = "";
    const code = await runDisks(node ? ["--overview", node] : ["--overview"], {
      FILEDECK_URL: "https://example.test", FILEDECK_TOKEN: "token",
    }, {
      fetch: async (url) => {
        const route = new URL(String(url)).pathname;
        requests.push(route);
        if (route === DISKS_PATH) return Response.json(report);
        assert.equal(route, "/api/nodes");
        return Response.json({ nodes: [{ name: "hq" }, { name: "eu4" }] });
      },
      now: () => when, sleep: async () => {}, out: (s) => { output += s; }, err: (s) => { errors += s; },
    });
    assert.equal(code, 1);
    assert.equal(errors, "filedeck disks: the hub omitted 1 node\n" + (message ? `filedeck disks: ${message}\n` : ""));
    assert.deepEqual(requests, node ? [DISKS_PATH, "/api/nodes"] : [DISKS_PATH]);
    if (node) assert.equal(output, "");
    else assert.deepEqual(JSON.parse(output), report);
  }
});

test("a folder-only size reply over the limit is refused and the agent body is cancelled", async (t) => {
  const file = path.join(fixtures(t), "disks.sqlite");
  let cancelled = false;
  let sent = 0;
  const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
  const agent = new Hono();
  agent.get("/api/du", (c) => {
    c.header(DISK_ACCESS_HEADER, "1");
    c.header("content-type", "application/json");
    const body = new ReadableStream<Uint8Array>({
      // an endless reply: only a reader that stops can end it
      pull(controller) {
        sent++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(body, { status: 200, headers: c.res.headers });
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    FILEDECK_ADMINS: "admin", FILEDECK_DISK_HISTORY_FILE: file,
    NODES: "hq=http://127.0.0.1:" + (server.address() as { port: number }).port,
  }), undefined, () => {}, { now: () => when });
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "virtual", admin: false, nodes: { hq: { runAs: "reader", grants: [{ path: "/team", write: false }] } } });
  const session = hub.auth!.sessions.create("virt", "virtual");
  const res = await hub.request("/api/nodes/hq/api/du?path=/team&cachedOnly=1", { headers: { cookie: "__Host-filedeck=" + session } });
  assert.equal(res.status, 413);
  assert.equal(res.headers.get("retry-after"), null);
  const text = await res.text();
  assert.equal(text, '{"error":"folder size answer is too large; reduce --max-depth"}');
  assert.ok(!text.includes("/team"), "no path data in the error");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(cancelled, "the upstream body is cancelled");
  // bounded: the limit is 8 chunks of 1 MiB, plus what the stream queued ahead of the reader
  assert.ok(sent <= 16, `agent produced ${sent} chunks`);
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

test("cleanup events and Mac metrics reach only callers who may read the whole node", async (t) => {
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
    FILEDECK_MODE: "hub", FILEDECK_PUSH: "off", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token",
    FILEDECK_ADMINS: "admin", NODES: `macbook-m3-max=${url}`, FILEDECK_VM_QUERY_URL: url, FILEDECK_VLOGS_QUERY_URL: url,
  }), undefined, () => {}, { now: () => when });
  t.after(() => hub.close());
  const grant = (path: string) => ({ "macbook-m3-max": { runAs: "reader", grants: [{ path, write: false }] } });
  hub.auth!.accounts.create({ name: "folder", admin: false, nodes: grant("/team") });
  hub.auth!.accounts.create({ name: "wide", admin: false, nodes: grant("/") });
  const root = hub.auth!.sessions.create("sys", "admin");
  hub.auth!.sessions.setAsRoot(root, Date.now() + 60_000);
  const sessions = {
    folder: hub.auth!.sessions.create("virt", "folder"),
    systemOff: hub.auth!.sessions.create("sys", "reader"),
    adminOff: hub.auth!.sessions.create("sys", "admin"),
    wide: hub.auth!.sessions.create("virt", "wide"),
    adminRoot: root,
  };
  const read = async (session: string) => {
    const res = await hub.request(DISKS_PATH, { headers: { cookie: "__Host-filedeck=" + session } });
    assert.equal(res.status, 200);
    return (await res.json() as Awaited<ReturnType<typeof diskOverview>>).nodes[0]!;
  };
  for (const name of ["folder", "systemOff", "adminOff"] as const) {
    const node = await read(sessions[name]);
    assert.deepEqual(node.cleanup, [], name);
    assert.equal("mac" in node, false, name);
    assert.equal("error" in node && /cleanup|metrics/.test(String(node.error)), false, name);
  }
  for (const name of ["wide", "adminRoot"] as const) {
    const node = await read(sessions[name]);
    assert.equal(node.cleanup[0]?.source, "image-gc", name);
    assert.deepEqual(node.mac, { current: [], day: [], week: [] }, name);
  }
});

test("the plain and the token answers use separate caches with sign-in off", async (t) => {
  let logQueries = 0;
  const upstream = new Hono()
    .get("/api/mounts", (c) => c.text("offline", 503))
    .get("/api/v1/query", (c) => c.json({ status: "success", data: { resultType: "vector", result: [] } }))
    .get("/api/v1/query_range", (c) => c.json({ status: "success", data: { resultType: "matrix", result: [] } }))
    .get("/select/logsql/query", (c) => {
      logQueries++;
      return c.text(JSON.stringify({
        node: "macbook-m3-max", unit: "kubelet", _time: new Date(when - hour).toISOString(), _msg: "Removing image to free bytes",
      }) + "\n");
    });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
    t.after(() => server.close());
  });
  const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  let now = when;
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_PUSH: "off", NODES: `macbook-m3-max=${url}`,
    FILEDECK_VM_QUERY_URL: url, FILEDECK_VLOGS_QUERY_URL: url,
    FILEDECK_API_TOKEN: "test-read-token", FILEDECK_API_TOKEN_SCOPES: "fs-read",
  }), undefined, () => {}, { now: () => now });
  t.after(() => hub.close());
  const read = async (token: boolean) => {
    const res = await hub.request(DISKS_PATH, token ? { headers: { "x-filedeck-token": "test-read-token" } } : undefined);
    assert.equal(res.status, 200);
    return (await res.json() as Awaited<ReturnType<typeof diskOverview>>).nodes[0]!;
  };
  // The token answer comes first, so it cannot fill the plain cache.
  const token = await read(true);
  assert.deepEqual(token.cleanup, []);
  assert.equal("mac" in token, false);
  const plain = await read(false);
  assert.equal(plain.cleanup[0]?.source, "image-gc");
  assert.deepEqual(plain.mac, { current: [], day: [], week: [] });
  // Both answers stay cached for 10 seconds, each in its own cache.
  now += 9999;
  assert.deepEqual(await read(true), token);
  assert.deepEqual(await read(false), plain);
  assert.equal(logQueries, 1);
  now++;
  assert.deepEqual((await read(true)).cleanup, []);
  assert.equal((await read(false)).cleanup[0]?.source, "image-gc");
  assert.equal(logQueries, 2);
});

test("cleanup events and Mac metrics count against the response budget", async (t) => {
  const store = new DiskHistoryStore(path.join(fixtures(t), "budget.sqlite"), config);
  t.after(() => store.close());
  const nodes = ["macbook-m3-max", ...Array.from({ length: 100 }, (_, i) => `node-${i}`)];
  const events = Array.from({ length: 200 }, (_, i) => ({
    ts: new Date(when - i * 1000).toISOString(), source: "sweep", what: "x".repeat(512), bytesFreed: 1,
  }));
  const sources = {
    macMetrics: async () => ({ current: [], day: [{ metric: "mac_node_image_cache_total_bytes", points: Array.from({ length: 20_000 }, (_, i) => ({ time: i, value: i })) }], week: [] }),
    eventsEnabled: true,
    cleanupEvents: async () => ({ events, error: "cleanup events unavailable" }),
  };
  const result = await diskOverview(nodes, when, config, store, async () => new Response("offline", { status: 503 }),
    new AbortController().signal, () => diskAccess(), sources as never);
  const size = Buffer.byteLength(JSON.stringify(result));
  assert.ok(size <= DISK_OVERVIEW_BYTES, `response is ${size} bytes`);
  assert.ok(result.nodes.length > 1);
  assert.ok((result.omittedNodes ?? 0) > 0);
  const mac = result.nodes[0]!;
  assert.deepEqual("mac" in mac ? mac.mac : undefined, { error: "metrics too large" });
  assert.ok(mac.cleanup.length > 0 && mac.cleanup.length < 200);
  assert.equal(mac.cleanupError, "cleanup events unavailable");
});

test("a whole-node caller gets mac null when the metrics source is off, and no field on other nodes", async (t) => {
  const store = new DiskHistoryStore(path.join(fixtures(t), "mac-null.sqlite"), config);
  t.after(() => store.close());
  const nodes = new Set(["macbook-m3-max", "hq0"]);
  const offline = async () => new Response("offline", { status: 503 });
  const sources = new DiskOverviewSources({ vlogsQueryUrl: "http://queries.test" }, nodes, async () => new Response(""));
  const result = await diskOverview([...nodes], when, config, store, offline, new AbortController().signal, () => diskAccess(), sources);
  const mac = result.nodes.find((n) => n.node === "macbook-m3-max")!;
  assert.equal("mac" in mac, true);
  assert.equal((mac as { mac?: unknown }).mac, null);
  assert.equal("mac" in result.nodes.find((n) => n.node === "hq0")!, false);
  // A caller who cannot read the whole node gets no field at all.
  const folder = await diskOverview([...nodes], when, config, store, offline, new AbortController().signal,
    () => diskAccess(false, [{ path: "/team", write: false }]), sources);
  assert.equal(folder.nodes.some((n) => "mac" in n), false);
});

test("the events reserve applies only when an event source is on", async (t) => {
  const store = new DiskHistoryStore(path.join(fixtures(t), "reserve.sqlite"), config);
  t.after(() => store.close());
  const nodes = Array.from({ length: 100 }, (_, i) => `node-${i}`);
  const offline = async () => new Response("offline", { status: 503 });
  const run = (cfg: ConstructorParameters<typeof DiskOverviewSources>[0]) => diskOverview(nodes, when, config, store, offline,
    new AbortController().signal, () => diskAccess(), new DiskOverviewSources(cfg, new Set(nodes), async () => new Response("")));
  const off = await run({});
  assert.equal(off.nodes.length, 100);
  assert.equal(off.omittedNodes, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(off)) <= DISK_OVERVIEW_BYTES);
  for (const cfg of [{ vlogsQueryUrl: "http://queries.test" }, { diskAgentCleanup: true }]) {
    const on = await run(cfg);
    assert.ok(on.nodes.length < 100);
    assert.ok((on.omittedNodes ?? 0) > 0);
    assert.equal(on.nodes.length + (on.omittedNodes ?? 0), 100);
    assert.ok(Buffer.byteLength(JSON.stringify(on)) <= DISK_OVERVIEW_BYTES);
  }
});

test("the ninth parallel folder-only size read is refused, and the counter is released after an error and an abort", async (t) => {
  const hangs: ReadableStreamDefaultController<Uint8Array>[] = [];
  const agent = new Hono().get("/api/du", (c) => {
    c.header(DISK_ACCESS_HEADER, "1");
    c.header("content-type", "application/json");
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { hangs.push(controller); } }), { status: 200, headers: c.res.headers });
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => resolve(server));
  });
  t.after(() => server.close());
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token", FILEDECK_PUSH: "off",
    FILEDECK_ADMINS: "admin", FILEDECK_DISK_HISTORY_FILE: path.join(fixtures(t), "disks.sqlite"),
    NODES: "hq=http://127.0.0.1:" + (server.address() as { port: number }).port,
  }), undefined, () => {}, { now: () => when });
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "virtual", admin: false, nodes: { hq: { runAs: "reader", grants: [{ path: "/team", write: false }] } } });
  const headers = { cookie: "__Host-filedeck=" + hub.auth!.sessions.create("virt", "virtual") };
  const route = "/api/nodes/hq/api/du?path=/team&cachedOnly=1";
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const fill = async () => {
    hangs.length = 0;
    const settled: unknown[] = [];
    const aborts = Array.from({ length: 8 }, () => new AbortController());
    const reads = aborts.map((abort) => Promise.resolve(hub.request(route, { headers, signal: abort.signal }))
      .then((res) => res.status, () => "aborted").then((result) => { settled.push(result); return result; }));
    for (let i = 0; i < 100 && hangs.length < 8; i++) await pause(20);
    assert.equal(hangs.length, 8);
    await pause(100);
    const ninth = await hub.request(route, { headers });
    assert.equal(ninth.status, 503);
    assert.equal(ninth.headers.get("retry-after"), "5");
    assert.equal(settled.length, 0, "the first eight reads still hold their place");
    return { aborts, reads };
  };
  // An agent body error releases every place.
  const first = await fill();
  for (const controller of hangs) { try { controller.error(new Error("agent failed")); } catch { /* the ninth read was cancelled */ } }
  assert.deepEqual(await Promise.all(first.reads), Array(8).fill(502));
  // An abort releases every place.
  const second = await fill();
  for (const abort of second.aborts) abort.abort();
  await Promise.all(second.reads);
  // The eight new reads would get 503 if a place stayed taken.
  const third = await fill();
  for (const controller of hangs) {
    try {
      controller.enqueue(new TextEncoder().encode('{"path":"/team","entries":[]}'));
      controller.close();
    } catch { /* the ninth read was cancelled */ }
  }
  assert.deepEqual(await Promise.all(third.reads), Array(8).fill(200));
});
