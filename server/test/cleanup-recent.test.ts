import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { createAgent } from "../src/agent.ts";
import { signClaim, USER_HEADER } from "../src/auth/identity.ts";
import { CLEANUP_RECENT_PATH, cleanupRecent, openCleanupFile } from "../src/cleanup-recent.ts";
import { loadConfig } from "../src/config.ts";
import { createHub } from "../src/hub.ts";
import { fakeResolver } from "./worker-env.ts";

const FIXTURES = new URL("./fixtures/cleanup-recent/", import.meta.url);
const NOW = Date.parse("2026-12-06T12:00:00Z");
const LOG = "var/lib/agent-cleanup/events.jsonl";
const MAC_LOG = "Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const AGENT_TOKEN = "cleanup-test-agent-token";

async function rootDir(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-recent-")));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  return root;
}

async function fixture(root: string, log: string) {
  await fs.mkdir(path.dirname(path.join(root, log)), { recursive: true });
  await fs.copyFile(new URL(path.basename(log), FIXTURES), path.join(root, log));
}

test("cleanup reads rotations, skips bad lines and defaults to 24 hours", async (t) => {
  const root = await rootDir(t);
  for (const suffix of ["", ".1", ".2", ".3"]) await fixture(root, LOG + suffix);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.equal(report.windowStartMs, NOW - 86_400_000);
  assert.deepEqual(report.events.map((e) => e.what), ["newest", "/cache/new", "/rotate-1", "/window-start", "/rotate-2"]);
  assert.deepEqual(report.events.map((e) => e.bytesFreed), [null, 25, 0, 1024, 0]);
  assert.deepEqual(report.sources.map((s) => s.name), ["events.jsonl", "events.jsonl.1", "events.jsonl.2", "events.jsonl.3"]);
  assert.equal(report.sources[3]?.oldestTs, "2026-12-05T11:59:59.999Z");
  assert.equal(report.skipped, 3);
  assert.equal(report.truncated, false);
  const limited = await cleanupRecent(root, "fixture", new URLSearchParams("sinceMs=0&limit=1"), NOW, false);
  assert.ok("events" in limited);
  assert.deepEqual(limited.events, report.events.slice(0, 1));
  assert.equal(limited.truncated, true);
});

test("cleanup reads at most the last 4 MiB and sanitises Unicode paths", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  const before = await fs.readFile(path.join(root, LOG));
  const last = JSON.stringify({ ts: "2026-12-06T00:00:00Z", node: "fixture", source: "sweep", what: "\n" + "🦊".repeat(513), bytesFreed: 20 });
  await fs.writeFile(path.join(root, LOG), Buffer.concat([before, Buffer.alloc(4 * 1024 * 1024, "x"), Buffer.from("\n" + last + "\n")]));
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.equal(report.events.length, 1);
  assert.equal(report.events[0]?.what, "🦊".repeat(512));
  assert.equal(report.skipped, 0);
  assert.equal(report.truncated, true);
  assert.ok(report.sources.slice(1).every((s) => !s.available && s.note === "no cleanup record"));
});

test("cleanup parses Mac run headers and reports estimated bytes", async (t) => {
  const root = await rootDir(t);
  await fixture(root, MAC_LOG);
  await fixture(root, "private/" + LOG + ".3");
  await fs.appendFile(path.join(root, MAC_LOG), [
    "== image-cache gc apply 2026-12-05T17:20:00Z ==",
    "== image-cache gc auto 2026-12-05T17:21:00." + "9".repeat(8192) + "Z ==",
    "deleted cache.example/after-oversized-header:old (1 MiB)",
    "",
  ].join("\n"));
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, true);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => [e.ts, e.source, e.what, e.bytesFreed]), [
    ["2026-12-05T17:20:00.123Z", "mac-cache-gc", "cache.example/last:old", 1_048_576],
    ["2026-12-05T17:15:00.000Z", "mac-cache-gc", "cache.example/base:older", 13_107_200],
    ["2026-12-05T15:15:00.000Z", "mac-cache-gc", "cache.example/base:old", 1_610_612_736],
  ]);
  assert.equal(report.skipped, 7);
  assert.equal(report.sources[3]?.available, true);
  assert.deepEqual(report.sources.at(-1), {
    name: "cache-gc.log", available: true, oldestTs: "2026-12-05T15:15:00.000Z", note: "sizes are estimates",
  });
});

test("cleanup refuses symlinked files and folders, FIFOs and devices", async (t) => {
  const root = await rootDir(t);
  const target = path.join(root, "decoy");
  await fs.mkdir(target);
  await fs.copyFile(new URL("events.jsonl", FIXTURES), path.join(target, "events.jsonl"));
  const log = path.join(root, LOG);
  const parent = path.dirname(log);
  await fs.mkdir(parent, { recursive: true });
  const checkUnavailable = async () => {
    const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
    assert.ok("events" in report);
    assert.deepEqual(report.events, []);
    assert.deepEqual(report.sources[0], {
      name: "events.jsonl", available: false, oldestTs: null, note: "cleanup record unavailable",
    });
  };
  await fs.symlink(path.join(target, "events.jsonl"), log);
  await checkUnavailable();
  await fs.unlink(log);
  execFileSync("mkfifo", [log]);
  await checkUnavailable();
  await fs.unlink(log);
  await fs.rmdir(parent);
  await fs.symlink(target, parent);
  await checkUnavailable();
  await assert.rejects(openCleanupFile("/", "/dev/null"), /not a regular cleanup file/);
});

test("cleanup accepts the shared UTC grammar and skips future events", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.copyFile(new URL("timestamps.jsonl", FIXTURES), log);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["skew limit", "lowercase", "UTC offset", "negative zero offset"]);
  assert.equal(report.skipped, 5);
});

test("cleanup preserves a line at the tail boundary and retains at most 500 events", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  const line = (what: string) => JSON.stringify({
    ts: "2026-12-06T00:00:00Z", node: "fixture", source: "sweep", what, bytesFreed: 20,
  }) + "\n";
  const records = Array.from({ length: 501 }, (_, i) => line(String(i))).join("");
  const fill = Buffer.alloc(4 * 1024 * 1024 - records.length, "x");
  await fs.writeFile(log, Buffer.concat([Buffer.from("prefix\n"), Buffer.from(records), fill]));
  const full = await cleanupRecent(root, "fixture", new URLSearchParams("limit=501"), NOW, false);
  assert.ok("events" in full);
  assert.equal(full.events.length, 500);
  assert.equal(full.events[0]?.what, "500");
  assert.equal(full.events.at(-1)?.what, "1");
  assert.equal(full.skipped, 1);
  assert.equal(full.truncated, true);

  const first = line("boundary");
  const padding = Buffer.alloc(4 * 1024 * 1024 - first.length, "x");
  await fs.writeFile(log, Buffer.concat([Buffer.from("prefix\n" + first), padding]));
  const boundary = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in boundary);
  assert.deepEqual(boundary.events.map((e) => e.what), ["boundary"]);
  assert.equal(boundary.skipped, 1);
});

test("the agent requires the normal credentials and reads only fixed paths", async (t) => {
  const root = await rootDir(t);
  const decoy = await fs.readFile(new URL("events.jsonl", FIXTURES));
  await fs.writeFile(path.join(root, "decoy"), decoy);
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver({ alice: {} }) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const url = CLEANUP_RECENT_PATH + "?path=/decoy&sinceMs=0";
  const headers: Record<string, string> = { authorization: `Bearer ${AGENT_TOKEN}` };
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers })).status, 401);
  headers[USER_HEADER] = signClaim({ kind: "sys", name: "alice", epoch: 1, iat: Date.now() }, AGENT_TOKEN);
  const res = await app.request(url, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const report = await res.json();
  assert.equal(report.node, "fixture");
  assert.deepEqual(report.events, []);
  assert.ok(report.sources.every((s: { available: boolean; note: string }) => !s.available && s.note === "no cleanup record"));
  assert.equal((await app.request(CLEANUP_RECENT_PATH + "?limit=0", { headers })).status, 400);
});

test("the hub forwards only cleanup options, excludes scoped tokens and isolates an unreachable agent", async (t) => {
  const root = await rootDir(t);
  const seen: string[] = [];
  const agent = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname !== CLEANUP_RECENT_PATH) return new Response(null, { status: 404 });
        seen.push(new URL(req.url).search);
        assert.equal(req.headers.get("authorization"), `Bearer ${AGENT_TOKEN}`);
        return Response.json({ node: "fixture" });
      },
    }, () => resolve(server));
  });
  const closeAgent = () => new Promise<void>((resolve) => agent.close(() => resolve()));
  t.after(closeAgent);
  const readToken = "cleanup-test-scoped-token";
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
    FILEDECK_API_TOKEN: readToken, FILEDECK_API_TOKEN_SCOPES: "fs-read",
    NODES: `fixture=http://127.0.0.1:${(agent.address() as AddressInfo).port}`,
  }), undefined, () => {});
  t.after(() => hub.close());
  const url = CLEANUP_RECENT_PATH + "?node=fixture&sinceMs=10&limit=1&path=/decoy";
  const tokenHeaders = { "x-filedeck-token": readToken };
  assert.equal((await hub.request("/api/nodes", { headers: tokenHeaders })).status, 200);
  assert.equal((await hub.request(url, { headers: tokenHeaders })).status, 403);
  assert.equal((await hub.request("/api/nodes/fixture" + CLEANUP_RECENT_PATH, { headers: tokenHeaders })).status, 403);
  assert.deepEqual(seen, []);
  assert.equal((await hub.request(CLEANUP_RECENT_PATH)).status, 400);
  assert.equal((await hub.request(CLEANUP_RECENT_PATH + "?node=missing")).status, 404);
  assert.deepEqual(await (await hub.request(url)).json(), { node: "fixture" });
  assert.deepEqual(seen, ["?sinceMs=10&limit=1"]);
  await closeAgent();
  const unavailable = await hub.request(url);
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { error: "agent unreachable" });
});

test("sharing credentials cannot reach either cleanup route", async (t) => {
  const root = await rootDir(t);
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AUTH: "on", FILEDECK_AUTH_FILE: ":memory:",
    FILEDECK_AGENT_TOKEN: AGENT_TOKEN, NODES: "fixture=http://127.0.0.1:1",
  }), undefined, () => {});
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "owner", admin: true, nodes: {} });
  const session = "__Host-filedeck=" + hub.auth!.sessions.create("virt", "owner");
  const mint = await hub.request("/api/connections/share-tokens", {
    method: "POST",
    headers: { cookie: session, "content-type": "application/json" },
    body: JSON.stringify({ label: "Cleanup regression test" }),
  });
  const routes = [CLEANUP_RECENT_PATH + "?node=fixture", "/api/nodes/fixture" + CLEANUP_RECENT_PATH];
  if (mint.status === 404) {
    // Before PR 454, the hub rejects sharing credentials at the token gate.
    for (const route of routes) {
      assert.equal((await hub.request(route, { headers: { "x-filedeck-token": "fds_unknown." + "a".repeat(43) } })).status, 401);
    }
    return;
  }
  assert.equal(mint.status, 201);
  const { token } = await mint.json();
  const header = { "x-filedeck-token": token };
  assert.equal((await hub.request("/api/nodes", { headers: header })).status, 200);
  const login = await hub.request("/api/connections/share-session", { method: "POST", headers: header });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
  for (const route of routes) {
    assert.equal((await hub.request(route, { headers: header })).status, 403);
    assert.equal((await hub.request(route, { headers: { cookie } })).status, 403);
  }
});
