import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { DiskHistoryStore, DiskSampler, readCapacities } from "../src/disk-history.ts";
import { DAY, DISK_HISTORY_PATH, MOUNT_SAMPLE_HEADER } from "../src/disk-history-types.ts";
import { parseDisks, runDisks } from "../src/disks-cli.ts";
import { createHub } from "./hub-fixture.ts";
import { listPublicMounts } from "../src/mounts.ts";
import { SqliteWriteUnavailable } from "../src/hub-store/sqlite-fence.ts";
import { sqliteWriteFence } from "../src/readonly.ts";

const THEN = Date.UTC(2026, 11, 5, 1, 0);
const cfg = { intervalMs: 300_000, retentionMs: 90 * DAY, highPercent: 85, clearPercent: 80 };
const mountpoint = "/data";
const mount = (used: number) => ({ mountpoint, device: '/dev/"disk"', total: 100, used, free: 100 - used });
const q = (node = "online", mount = mountpoint, since = THEN, until = THEN + cfg.intervalMs, step = 300) =>
  DISK_HISTORY_PATH + "?" + new URLSearchParams({ node, mount, since: String(since), until: String(until), step: String(step) });
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "fd-disk-history-"));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

test("configuration defaults to five minutes, 90 days and 85/80, with a one-minute floor", () => {
  assert.deepEqual(loadConfig({ FILEDECK_MODE: "hub" }).diskHistory, cfg);
  assert.throws(() => loadConfig({ FILEDECK_MODE: "hub", FILEDECK_DISK_HISTORY_INTERVAL_SECONDS: "59" }), /between 60/);
  assert.equal(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_DISK_HISTORY_INTERVAL_SECONDS: "60", FILEDECK_DISK_HISTORY_RETENTION_DAYS: "2",
    FILEDECK_DISK_HISTORY_HIGH_PERCENT: "90", FILEDECK_DISK_HISTORY_CLEAR_PERCENT: "85",
  }).diskHistory.retentionMs, 2 * DAY);
});

test("sampling skips offline nodes and unreachable mounts and preserves hysteresis and metric values", async () => {
  const store = new DiskHistoryStore(":memory:", cfg);
  const nodes = ["online", "offline"];
  let now = THEN;
  let used = 85;
  let reads = 0;
  let reachable = true;
  const sampler = new DiskSampler({
    store, intervalMs: cfg.intervalMs, nodes, now: () => now, writer: () => true,
    read: async (node) => {
      if (node === "offline") throw new Error("offline");
      reads++;
      return readCapacities({ mounts: [
        mount(used),
        { ...mount(92), mountpoint: "/remote", unreachable: !reachable },
        { ...mount(0), mountpoint: "/dead-nfs", total: 0, free: 0, unreachable: true },
      ] });
    },
  });
  try {
    await sampler.sample();
    assert.equal(store.alert("online", mount(used)), "high");
    const metric = store.metricLines(new Set(nodes)).join("\n");
    const labels = '{node="online",mount="/data",device="/dev/\\"disk\\""}';
    assert.ok(metric.includes(`filedeck_fs_used_bytes${labels} 85`));
    assert.ok(metric.includes(`filedeck_fs_total_bytes${labels} 100`));
    assert.ok(metric.includes(`filedeck_fs_used_ratio${labels} 0.85`));
    assert.ok(metric.includes(`filedeck_fs_alert${labels} 1`));
    assert.doesNotMatch(metric, /node="offline"|dead-nfs/);
    now += cfg.intervalMs - 1;
    await sampler.sample();
    assert.equal(reads, 1);
    now++;
    used = 82;
    await sampler.sample();
    assert.equal(store.alert("online", mount(used)), "high");
    assert.ok(store.metricLines(new Set(nodes)).includes(`filedeck_fs_used_bytes${labels} 82`));
    now += cfg.intervalMs;
    used = 80;
    reachable = false;
    await sampler.sample();
    assert.equal(store.alert("online", mount(used)), undefined);
    assert.ok(store.metricLines(new Set(nodes)).includes(`filedeck_fs_alert${labels} 0`));
    const range = { since: THEN, until: now, step: cfg.intervalMs };
    assert.deepEqual(store.history("online", mountpoint, range).points.map((p) => p.used), [85, 82, 80]);
    assert.deepEqual(store.history("online", "/dead-nfs", range).points, []);
    assert.deepEqual(store.history("offline", mountpoint, range).points, []);
    assert.equal(store.history("online", "/remote", range).points.length, 2);
    assert.equal(store.alert("online", { ...mount(0), mountpoint: "/remote" }), "high");
  } finally {
    await sampler.stop();
    store.close();
  }
});

test("sampling filters volatile runtime mounts and grouped rows before storing history and gauges", async (t) => {
  const store = new DiskHistoryStore(":memory:", cfg);
  t.after(() => store.close());
  const rows = (fstype: string, count: number, runtime = false) => Array.from({ length: count }, (_, i) => ({
    ...mount(85), fstype, runtime, mountpoint: `/${runtime ? "runtime/" : ""}${fstype}/${i}`,
  }));
  const real = [...rows("ext4", 3), ...rows("nfs", 1), ...rows("ext4", 2, true)];
  const tmpAndNs = [...rows("tmpfs", 661, true), ...rows("nsfs", 1, true)];
  const overlay = rows("overlay", 443, true);
  const reportedSize = [...tmpAndNs, ...overlay.slice(0, 403), ...real];
  assert.equal(reportedSize.length, 1071);
  assert.equal(readCapacities({ mounts: reportedSize }).length, 6);
  const mixed = [...tmpAndNs, ...overlay, ...real];
  assert.equal(mixed.length, 1111);
  const tmpfs = rows("tmpfs", 2).map((m, i) => ({ ...m, mountpoint: i === 0 ? "/" : "/tmp" }));
  const group = { ...mount(85), fstype: "ext4", group: true, mountpoint: "/group" };
  const otherRuntime = ["shm", "ramfs", "proc", "sysfs", "cgroup", "cgroup2", "devtmpfs", "squashfs"]
    .flatMap((fstype) => rows(fstype, 1, true));
  const sampler = new DiskSampler({
    store, intervalMs: cfg.intervalMs, nodes: ["online"], writer: () => true, now: () => THEN,
    read: async () => readCapacities({ mounts: [...mixed, ...tmpfs, group, ...otherRuntime] }),
  });
  t.after(() => sampler.stop());
  await sampler.sample();
  const range = { since: THEN, until: THEN, step: cfg.intervalMs };
  for (const { mountpoint } of [...real, ...tmpfs]) {
    assert.equal(store.history("online", mountpoint, range).points.length, 1, mountpoint);
  }
  for (const { mountpoint } of [...mixed.slice(0, -real.length), group, ...otherRuntime]) {
    assert.equal(store.history("online", mountpoint, range).points.length, 0, mountpoint);
  }
  const metrics = store.metricLines(new Set(["online"]));
  for (const gauge of ["used_bytes", "total_bytes", "used_ratio", "alert"]) {
    assert.equal(metrics.filter((line) => line.startsWith(`filedeck_fs_${gauge}{`)).length, 8);
  }
});

test("sampling caps storage and gauges at 200 mounts per node and logs once per cycle", async (t) => {
  const store = new DiskHistoryStore(":memory:", cfg);
  t.after(() => store.close());
  const nodes = ["wide", "wider"];
  const mountAt = (i: number) => `/disk-${String(i).padStart(3, "0")}`;
  const logs: unknown[] = [];
  const sampler = new DiskSampler({
    store, intervalMs: cfg.intervalMs, nodes, writer: () => true, now: () => THEN,
    read: async (node) => readCapacities({
      mounts: Array.from({ length: node === "wide" ? 201 : 202 }, (_, i) => ({
        ...mount(85), fstype: "ext4", mountpoint: mountAt(i),
      })).reverse(),
    }),
    log: (message) => logs.push(message),
  });
  t.after(() => sampler.stop());
  await sampler.sample();
  assert.deepEqual(logs, ["capped at 200 filesystems per node: wide (201), wider (202)"]);
  const range = { since: THEN, until: THEN, step: cfg.intervalMs };
  const metrics = store.metricLines(new Set(nodes));
  for (const node of nodes) {
    for (let i = 0; i < 200; i++) {
      assert.equal(store.history(node, mountAt(i), range).points.length, 1);
    }
    assert.equal(store.history(node, mountAt(200), range).points.length, 0);
    assert.equal(store.history(node, mountAt(201), range).points.length, 0);
    for (const gauge of ["used_bytes", "total_bytes", "used_ratio", "alert"]) {
      assert.equal(metrics.filter((line) => line.startsWith(`filedeck_fs_${gauge}{node="${node}",`)).length, 200);
    }
  }
});

test("the hub polls mounts after readiness with its agent credential", { timeout: 5000 }, async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const request = deferred<Headers>();
  const upstream = new Hono().get("/healthz", (c) => c.text("ok")).get("/api/mounts", (c) => {
    request.resolve(c.req.raw.headers);
    return c.json({ mounts: [mount(85)] });
  });
  const listening = deferred<AddressInfo>();
  const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, listening.resolve);
  t.after(() => server.close());
  const { port } = await listening.promise;
  const h = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: dir, FILEDECK_AGENT_TOKEN: "agent-test-token",
    FILEDECK_PUSH: "off", NODES: `online=http://127.0.0.1:${port}`,
  }));
  t.after(() => h.close());
  assert.equal((await h.request("/readyz")).status, 503);
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>FileDeck</title>");
  assert.equal((await h.request("/readyz")).status, 200);
  const headers = await request.promise;
  assert.equal(headers.get(MOUNT_SAMPLE_HEADER), "1");
  assert.equal(headers.get("authorization"), "Bearer agent-test-token");
  await h.leave();
  assert.equal((await h.request("/readyz")).status, 503);
});

test("the scheduler drains an in-flight poll without committing an incomplete cycle", async () => {
  const store = new DiskHistoryStore(":memory:", cfg);
  const started = deferred<void>();
  const keepAlive = setTimeout(() => started.reject(new Error("sampler did not start")), 5000);
  const sampler = new DiskSampler({
    store, intervalMs: cfg.intervalMs, nodes: ["online"], writer: () => true,
    read: (_, signal) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve([mount(85)]), { once: true });
      started.resolve();
    }),
  });
  try {
    assert.equal(store.lastCycle(), undefined);
    sampler.start();
    await started.promise;
    await sampler.stop();
    assert.equal(store.lastCycle(), undefined);
  } finally {
    clearTimeout(keepAlive);
    await sampler.stop();
    store.close();
  }
});

test("hourly rollup retains the last measured point and expires history across restarts", (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "history.sqlite");
  const record = (store: DiskHistoryStore, at: number, used: number) => store.record(at, [{ node: "online", mounts: [mount(used)] }]);
  let store = new DiskHistoryStore(file, cfg);
  record(store, THEN, 85);
  record(store, THEN + cfg.intervalMs, 83);
  store.close();
  store = new DiskHistoryStore(file, cfg);
  t.after(() => store.close());
  assert.equal(store.lastCycle(), THEN + cfg.intervalMs);
  assert.equal(store.alert("online", mount(83)), "high");
  record(store, THEN + 8 * DAY, 70);
  const range = { since: THEN, until: THEN + DAY, step: cfg.intervalMs };
  assert.deepEqual(store.history("online", mountpoint, range).points.map((p) => [p.time, p.used]), [[THEN + cfg.intervalMs, 83]]);
  record(store, THEN + 91 * DAY, 75);
  assert.deepEqual(store.history("online", mountpoint, range).points, []);
});

test("hub history validates bounds and computes delta before resampling, with grant and token checks", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const historyFile = path.join(dir, "history.sqlite");
  const store = new DiskHistoryStore(historyFile, cfg);
  store.record(THEN, [{ node: "online", mounts: [mount(70), { ...mount(94), mountpoint: "/hidden" }] }]);
  store.record(THEN + cfg.intervalMs, [{ node: "online", mounts: [mount(85), { ...mount(95), mountpoint: "/hidden" }] }]);
  store.close();
  const make = (scope: string) => {
    const h = createHub(loadConfig({
      FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-test-token",
      FILEDECK_API_TOKEN: "test-token", FILEDECK_API_TOKEN_ACCOUNT: "guest", FILEDECK_API_TOKEN_SCOPES: scope,
      FILEDECK_DISK_HISTORY_FILE: historyFile, FILEDECK_PUSH: "off", NODES: "online=http://invalid,hidden=http://invalid",
    }), undefined, () => {});
    h.auth!.accounts.create({ name: "guest", admin: false, nodes: { online: { runAs: "guest", grants: [{ path: "/data", write: false }] } } });
    t.after(() => h.close());
    return h;
  };
  const hub = make("fs-read");
  const token = { headers: { "x-filedeck-token": "test-token" } };
  assert.equal((await hub.request(q())).status, 401);
  const cookie = { headers: { cookie: `__Host-filedeck=${hub.auth!.sessions.create("virt", "guest")}` } };
  assert.equal((await hub.request(q(), cookie)).status, 200);
  assert.equal((await hub.request(q("hidden"), token)).status, 403);
  assert.equal((await hub.request(q("online", "/hidden"), cookie)).status, 403);
  assert.equal((await hub.request(q("online", "/hidden"), token)).status, 403);
  assert.equal((await hub.request(DISK_HISTORY_PATH + "?node=online&mount=/data", token)).status, 400);
  assert.equal((await hub.request(q("online", mountpoint, THEN, THEN + 2_000_000, 1), token)).status, 400);
  const result = await hub.request(q("online", mountpoint, THEN, THEN + cfg.intervalMs, 3600), token);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    points: [{ time: THEN + cfg.intervalMs, used: 85, total: 100, free: 15, alert: "high" }], delta: 15, alert: "high",
  });
  assert.equal((await make("disk-pressure").request(q(), token)).status, 200);
  assert.equal((await make("du").request(q(), token)).status, 403);
});

test("mount proxy adds sampled alias alerts, omits group alerts and strips the credential marker", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const historyFile = path.join(dir, "history.sqlite");
  const store = new DiskHistoryStore(historyFile, cfg);
  const alias = { mountpoint: "/bind", device: "/dev/by-id" };
  const groupKey = { mountpoint: "/var/lib/kubelet/pods", device: "tmpfs" };
  const group = { ...mount(85), ...groupKey, fstype: "tmpfs", runtime: true, group: true, count: 2 };
  store.record(THEN, [{ node: "online", mounts: [{ ...mount(85), aliases: [alias] }, { ...mount(85), ...groupKey }] }]);
  assert.equal(store.alert("online", groupKey), "high");
  store.close();
  let forwarded: string | undefined;
  const upstream = new Hono().get("/api/mounts", (c) => {
    forwarded = c.req.header(MOUNT_SAMPLE_HEADER);
    return c.json({ mounts: [{ ...mount(85), ...alias }, ...(c.req.query("all") === "1" ? [group] : [])] });
  });
  const listening = deferred<AddressInfo>();
  const server = serve({ fetch: upstream.fetch, hostname: "127.0.0.1", port: 0 }, (address) => listening.resolve(address));
  t.after(() => server.close());
  const { port } = await listening.promise;
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_DISK_HISTORY_FILE: historyFile, FILEDECK_PUSH: "off", NODES: `online=http://127.0.0.1:${port}`,
  }));
  t.after(() => hub.close());
  const result = await hub.request("/api/nodes/online/api/mounts", { headers: { [MOUNT_SAMPLE_HEADER]: "1" } });
  assert.equal(result.status, 200);
  assert.equal(forwarded, undefined);
  assert.equal((await result.json()).mounts[0].alert, "high");
  const all = await hub.request("/api/nodes/online/api/mounts?all=1");
  assert.equal(all.status, 200);
  assert.deepEqual((await all.json()).mounts, [{ ...mount(85), ...alias, alert: "high" }, group]);
  assert.equal((await (await hub.request(q("online", "/bind"))).json()).points[0].used, 85);
  assert.match(await (await hub.metrics.request("/metrics")).text(), /filedeck_fs_alert\{[^\n]+\} 1/);
});

test("internal mount sampling requires the agent token and returns capacity without a user claim", async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const table = path.join(root, "mounts");
  fs.writeFileSync(table, "/dev/test / ext4 rw 0 0\n");
  const agent = createAgent(loadConfig({ FILEDECK_AUTH: "on", FILEDECK_ROOT: root, FILEDECK_PROC_MOUNTS: table, FILEDECK_AGENT_TOKEN: "agent-test-token" }), () => {});
  t.after(() => (agent as Hono & { close(): Promise<void> }).close());
  const sample = { [MOUNT_SAMPLE_HEADER]: "1", authorization: "Bearer agent-test-token" };
  assert.equal((await agent.request("/api/mounts", { headers: { [MOUNT_SAMPLE_HEADER]: "1" } })).status, 401);
  assert.equal((await agent.request("/api/mounts", { headers: { authorization: sample.authorization } })).status, 401);
  const reply = await agent.request("/api/mounts?all=1", { headers: sample });
  assert.equal(reply.status, 200);
  const { mounts } = await reply.json();
  assert.equal(mounts[0].device, "/dev/test");
  assert.equal(mounts[0].walkedBytes, undefined);
});

test("capacity reads local filesystems before network probes and does not add their timeouts", { timeout: 5000 }, async (t) => {
  const root = tempDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const table = path.join(root, "mounts");
  fs.writeFileSync(table, [
    "host:/first /first nfs rw 0 0",
    "host:/second /second nfs rw 0 0",
    "/dev/data /run/user/1000/volume ext4 rw 0 0",
  ].join("\n"));
  const calls: string[] = [];
  const firstRemote = deferred<void>();
  const remoteResult = deferred<void>();
  t.mock.method(fsp, "statfs", async (real: string) => {
    calls.push(path.relative(root, real));
    if (real.endsWith("/first") || real.endsWith("/second")) {
      firstRemote.resolve();
      await remoteResult.promise;
      throw new Error("unreachable");
    }
    return { blocks: 100, bsize: 1, bfree: 15, bavail: 15 };
  });
  const pending = listPublicMounts(root, table, { all: true, history: true, kubeletPodsDir: "" });
  await firstRemote.promise;
  remoteResult.resolve();
  assert.deepEqual(calls, ["run/user/1000/volume", "first", "second"]);
  const mounts = await pending;
  assert.deepEqual(mounts.map((m) => [m.mountpoint, m.unreachable ?? false, m.used]), [
    ["/first", true, 0],
    ["/run/user/1000/volume", false, 85],
    ["/second", true, 0],
  ]);
});

test("disks CLI parses a duration and reads the scoped mounts and history APIs", async () => {
  assert.deepEqual(parseDisks(["--json", "--since", "2d", "node / 1"]), { json: true, node: "node / 1", since: 172800 });
  for (const args of [["--since"], ["--since", "0h"], ["--since", "366d"], ["a", "b"], ["--bad"]]) assert.equal(parseDisks(args), undefined);
  const requests: URL[] = [];
  let output = "";
  const exit = await runDisks(["--json", "--since", "3h", ".."], { FILEDECK_URL: "https://example.test/", FILEDECK_TOKEN: "token" }, {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      assert.equal(new Headers(init?.headers).get("x-filedeck-token"), "token");
      return Response.json(url.pathname === DISK_HISTORY_PATH ? { delta: 10 } : { mounts: [{ ...mount(90), alert: "high" }] });
    },
    now: () => THEN, sleep: async () => {}, out: (s) => { output += s; }, err: assert.fail,
  });
  assert.equal(exit, 0);
  assert.equal(requests[0]?.pathname, "/api/dot-nodes/@../api/mounts");
  assert.equal(requests[1]?.searchParams.get("since"), String(THEN - 3 * 3600_000));
  assert.deepEqual(JSON.parse(output)[0], { node: "..", mount: mountpoint, device: mount(90).device, used: 90, free: 10, percent: 90, delta: 10, alert: "high" });
});

test("the SQLite store claims a cycle only when it is due and reports the sampler gap", async (t) => {
  const store = new DiskHistoryStore(":memory:", cfg);
  t.after(() => store.close());
  let now = THEN;
  let collected = 0;
  const batch = async () => { collected++; return [{ node: "online", mounts: [mount(70)] }]; };
  assert.equal(await store.sampleCycle(THEN, batch), true);
  assert.equal(await store.sampleCycle(THEN + cfg.intervalMs - 1, batch), false);
  assert.equal(collected, 1);
  const sampler = new DiskSampler({ store, intervalMs: cfg.intervalMs, nodes: ["online"], now: () => now, writer: () => true, read: async () => undefined });
  await sampler.sample(THEN + cfg.intervalMs);
  const before = sampler.metricLines();
  assert.ok(before.includes("filedeck_disk_sampler_gap_seconds 0"), before.join("\n"));
  assert.ok(!before.some((line) => line.includes("lock_held")), "no lock metric without an advisory lock");
  now = THEN + cfg.intervalMs + 90_000;
  const lines = sampler.metricLines();
  assert.ok(lines.includes("filedeck_disk_sampler_gap_seconds 90"), lines.join("\n"));
});

test("the SQLite fence refuses history writes and the sampler skips while fenced", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = path.join(dir, "state");
  const publish = (value: string) => {
    fs.writeFileSync(path.join(dir, "next"), value);
    fs.renameSync(path.join(dir, "next"), state);
  };
  publish("sqlite-writable\n");
  const { admission } = sqliteWriteFence(state);
  const store = new DiskHistoryStore(path.join(dir, "history.sqlite"), cfg, { admission, readOnly: false });
  t.after(() => store.close());
  let reads = 0;
  const sampler = new DiskSampler({
    store, intervalMs: cfg.intervalMs, nodes: ["online"], writer: () => admission.allowsWrites(),
    read: async () => { reads++; return readCapacities({ mounts: [mount(70)] }); },
  });
  await sampler.sample(THEN);
  assert.equal(store.lastCycle(), THEN);
  publish("fenced\n");
  await sampler.sample(THEN + cfg.intervalMs);
  assert.equal(reads, 1, "a fenced hub does not even read the agents");
  assert.throws(() => store.record(THEN + cfg.intervalMs, [{ node: "online", mounts: [mount(71)] }]), SqliteWriteUnavailable);
  assert.equal(store.lastCycle(), THEN);
  publish("sqlite-writable\n");
  await sampler.sample(THEN + cfg.intervalMs);
  assert.equal(store.lastCycle(), THEN + cfg.intervalMs);
});
