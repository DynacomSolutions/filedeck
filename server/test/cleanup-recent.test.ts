import assert from "node:assert/strict";
import { constants as C } from "node:fs";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { serve } from "@hono/node-server";
import { createAgent } from "../src/agent.ts";
import { signClaim, USER_HEADER, verifyClaim } from "../src/auth/identity.ts";
import { cleanupRunAsProof, RUN_AS_HEADER, RUN_AS_PROBE } from "../src/auth/run-as.ts";
import { CLEANUP_RECENT_PATH, cleanupRecent, openCheckedCleanupFile, openCleanupFile } from "../src/cleanup-recent.ts";
import { loadConfig } from "../src/config.ts";
import { createHub } from "./hub-fixture.ts";
import { MAX_ACCOUNTS } from "../src/worker-pool.ts";
import { fakeResolver } from "./worker-env.ts";

const FIXTURES = new URL("./fixtures/cleanup-recent/", import.meta.url);
const NOW = Date.parse("2026-12-06T12:00:00Z");
const LOG = "var/lib/agent-cleanup/events.jsonl";
const MAC_LOG = "Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const AGENT_TOKEN = "cleanup-test-agent-token";

function bindingFrom(response: Response): string | undefined {
  return response.headers.get(RUN_AS_HEADER)?.split(".", 1)[0];
}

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

test("cleanup reads an inode once when the active and rotated paths share it", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.writeFile(log, JSON.stringify({ ts: new Date(NOW).toISOString(), node: "fixture", source: "sweep", what: "one deletion", bytesFreed: 1 }));
  await fs.link(log, log + ".1");
  const report = await cleanupRecent(root, "fixture", new URLSearchParams("limit=2"), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["one deletion"]);
  assert.equal(report.truncated, false);
  assert.equal(report.sources[1]?.note, "same file as an earlier cleanup record");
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
  assert.equal(report.skipped, 13);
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

test("cleanup checked open refuses a device before opening it", async (t) => {
  const mock = t.mock.method(fs, "open");
  await assert.rejects(openCheckedCleanupFile("/dev/null"), /not a regular cleanup file/);
  assert.equal(mock.mock.callCount(), 0);
});

test("cleanup checked open refuses replacements without waiting for a FIFO writer", { timeout: 2000 }, async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, "events.jsonl");
  const original = path.join(root, "original");
  const open = fs.open;
  const swap = async (replace: () => void | Promise<void>, expected: RegExp) => {
    const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      const flags = Number(args[1]);
      const required = C.O_NONBLOCK | C.O_NOFOLLOW | C.O_NOCTTY;
      assert.equal(flags & required, required);
      await replace();
      return open(...args);
    }, { times: 1 });
    try {
      await assert.rejects(openCheckedCleanupFile(log), expected);
      assert.equal(mock.mock.callCount(), 1);
    } finally {
      mock.mock.restore();
    }
  };

  await fs.writeFile(log, "", { mode: 0o644 });
  await swap(() => fs.chmod(log, 0o600), /cleanup file changed during open/);
  await swap(async () => {
    await fs.rename(log, original);
    // A symlink to the original would pass the metadata check if followed.
    await fs.symlink(original, log);
  }, /ELOOP/);
  await fs.unlink(log);
  await fs.rename(original, log);
  await swap(async () => {
    await fs.rename(log, original);
    execFileSync("mkfifo", [log]);
  }, /not a regular cleanup file/);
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

test("cleanup bounds JSON depth in the shared fixture", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.copyFile(new URL("depth.jsonl", FIXTURES), log);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["depth 64"]);
  assert.equal(report.skipped, 2);
  assert.equal(report.truncated, false);
});

test("cleanup rejects lone surrogates in the shared fixture", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.copyFile(new URL("surrogates.jsonl", FIXTURES), log);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["🦊 \\ud800"]);
  assert.equal(report.skipped, 4);
});

test("cleanup accepts exact integer byte counts and rejects overflowing numbers in the shared fixture", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  await fs.copyFile(new URL("numbers.jsonl", FIXTURES), log);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  const expected = JSON.parse(await fs.readFile(new URL("numbers.expected.json", FIXTURES), "utf8"));
  assert.deepEqual({ events: report.events, skipped: report.skipped }, expected);
});

test("cleanup ignores 50,000 blank lines before the newest record", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  const records = (await fs.readFile(new URL("reverse.jsonl", FIXTURES), "utf8")).trimEnd().split("\n");
  await fs.writeFile(path.join(root, LOG), "\n".repeat(49_999) + " \t\r\n" + records.at(-1));
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["newest"]);
  assert.equal(report.skipped, 0);
  assert.equal(report.truncated, false);
});

test("cleanup spends the remaining line budget on the newest records in a rotation", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fixture(root, LOG);
  const records = await fs.readFile(new URL("reverse.jsonl", FIXTURES), "utf8");
  const old = records.slice(0, records.indexOf("\n") + 1);
  await fs.writeFile(log, "!\n".repeat(49_998));
  await fs.writeFile(log + ".1", old.repeat(100) + records);
  t.mock.method(performance, "now", () => 0);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["newest", "new"]);
  assert.equal(report.skipped, 49_998);
  assert.equal(report.truncated, true);
});

test("cleanup parses the newest record before the deadline", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  await fs.copyFile(new URL("reverse.jsonl", FIXTURES), path.join(root, LOG));
  let reads = 0;
  t.mock.method(performance, "now", () => reads++ < 3 ? 0 : 500);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.deepEqual(report.events.map((e) => e.what), ["newest"]);
  assert.equal(report.truncated, true);
});

test("cleanup stops parsing when the request budget expires", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  await fixture(root, LOG + ".1");
  let reads = 0;
  t.mock.method(performance, "now", () => reads++ === 0 ? 0 : 500);
  const report = await cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false);
  assert.ok("events" in report);
  assert.equal(report.skipped, 0);
  assert.deepEqual(report.events, []);
  assert.ok(report.sources.slice(0, 2).every((source) => source.available));
  assert.equal(report.truncated, true);
});

test("concurrent cleanup reads keep event-loop delay below 150 ms", async (t) => {
  const root = await rootDir(t);
  const log = path.join(root, LOG);
  await fs.mkdir(path.dirname(log), { recursive: true });
  const line = JSON.stringify({
    ts: "2026-12-06T00:00:00Z", node: "fixture", source: "sweep", what: "x".repeat(512), bytesFreed: 20,
  }) + "\n";
  const contents = line.repeat(Math.floor(4 * 1024 * 1024 / line.length));
  await Promise.all(["", ".1", ".2", ".3"].map((suffix) => fs.writeFile(log + suffix, contents)));

  let previous = performance.now();
  let longest = 0;
  let ticks = 0;
  const sample = () => {
    const current = performance.now();
    longest = Math.max(longest, current - previous);
    previous = current;
    ticks++;
  };
  const timer = setInterval(sample, 5);
  try {
    const reports = await Promise.all(Array.from({ length: 4 }, () =>
      cleanupRecent(root, "fixture", new URLSearchParams(), NOW, false)));
    for (const report of reports) {
      assert.ok("events" in report);
      assert.equal(report.events.length, 500);
      assert.equal(report.truncated, true);
    }
    sample();
    assert.ok(ticks > 1, "the timer must run during parsing");
    assert.ok(longest < 150, `event-loop delay was ${longest.toFixed(1)} ms`);
  } finally {
    clearInterval(timer);
  }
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
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver({ alice: {} }) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const url = CLEANUP_RECENT_PATH + "?path=/decoy&sinceMs=0";
  const headers: Record<string, string> = { authorization: `Bearer ${AGENT_TOKEN}` };
  assert.equal((await app.request(url)).status, 401);
  assert.equal((await app.request(url, { headers })).status, 403);
  headers[USER_HEADER] = signClaim({ kind: "sys", name: "alice", admin: true, epoch: 1, iat: Date.now() }, AGENT_TOKEN);
  const res = await app.request(url, { headers });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const report = await res.json();
  assert.equal(report.node, "fixture");
  assert.deepEqual(report.events, []);
  assert.ok(report.sources.every((s: { available: boolean; note: string }) => !s.available && s.note === "no cleanup record"));
  assert.equal((await app.request(CLEANUP_RECENT_PATH + "?limit=0", { headers })).status, 400);

  await fixture(root, LOG);
  let runAsAttestation: string | undefined;
  for (const grants of [[{ path: "/", write: false }], [{ path: "/team/a", write: true }], []]) {
    if (grants[0]?.path === "/") {
      headers[USER_HEADER] = signClaim({ kind: "virt", name: "reader", runAs: "alice", grants, epoch: 1, iat: Date.now(), runAsAttestation: null }, AGENT_TOKEN);
      runAsAttestation = bindingFrom(await app.request(url, { headers }));
      assert.ok(runAsAttestation);
    }
    headers[USER_HEADER] = signClaim({ kind: "virt", name: "reader", runAs: "alice", grants, epoch: 1, iat: Date.now(), runAsAttestation }, AGENT_TOKEN);
    const response = await app.request(url, { headers });
    if (grants[0]?.path === "/") {
      assert.equal(response.status, 200);
      assert.match(await response.text(), /\/cache\/new/);
    } else {
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: "no access to this machine" });
    }
  }
  headers[USER_HEADER] = signClaim({ kind: "sys", name: "unknown", epoch: 1, iat: Date.now() }, AGENT_TOKEN);
  const unknown = await app.request(url, { headers });
  assert.equal(unknown.status, 403);
  assert.deepEqual(await unknown.json(), { error: "no access to this machine" });
});

test("sign-in off still refuses cleanup from an older hub without a whole-node claim", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  const app = createAgent(loadConfig({
    FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"),
    FILEDECK_NODE: "fixture", FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
  }), () => {});
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const headers: Record<string, string> = { authorization: `Bearer ${AGENT_TOKEN}` };
  const request = () => app.request(CLEANUP_RECENT_PATH + "?sinceMs=0", { headers });
  const reader = { kind: "virt" as const, name: "reader", runAs: "alice", epoch: 1, iat: Date.now() };
  const sign = (claim: Parameters<typeof signClaim>[0], token = AGENT_TOKEN) => signClaim(claim, token);
  for (const wire of [
    undefined,
    sign({ ...reader, grants: [{ path: "/", write: false }] }, "wrong-key"),
    sign({ ...reader, grants: [{ path: "/team", write: false }] }),
    sign({ ...reader, grants: [{ path: "/", write: false }] }),
    sign({ ...reader, grants: [] }),
    sign({ kind: "sys", name: "unknown", epoch: 1, iat: Date.now() }),
  ]) {
    if (wire !== undefined) headers[USER_HEADER] = wire;
    const response = await request();
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "no access to this machine" });
  }
  headers[USER_HEADER] = sign({
    ...reader, grants: [{ path: "/", write: false }], runAsAttestation: "a".repeat(64),
  });
  assert.equal((await request()).status, 503);
});

test("agent cleanup requires a current local account for a whole-node virtual grant", async (t) => {
  const root = await rootDir(t);
  const local: Record<string, { uid: number }> = {};
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver(local) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const request = (runAsAttestation: string | null) => app.request(CLEANUP_RECENT_PATH, {
    headers: {
      authorization: `Bearer ${AGENT_TOKEN}`,
      [USER_HEADER]: signClaim({ kind: "virt", name: "reader", runAs: "alice", grants: [{ path: "/", write: false }], epoch: 1, iat: Date.now(), runAsAttestation }, AGENT_TOKEN),
    },
  });
  assert.equal((await request(null)).status, 403);
  local.alice = { uid: 1001 };
  const binding = bindingFrom(await request(null));
  assert.ok(binding);
  assert.equal((await request(binding)).status, 200);
  local.alice = { uid: 1002 };
  assert.equal((await request(binding)).status, 403);
  local.alice = { uid: 0 };
  assert.equal((await request(binding)).status, 403);
  delete local.alice;
  assert.equal((await request(binding)).status, 403);
});

test("agent cleanup keeps the bound UID across cache eviction and agent restart", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const root = await rootDir(t);
  const local = { alice: { uid: 1001 } };
  const state = path.join(root, "state");
  const cfg = loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: state, FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN });
  const start = () => createAgent(cfg, () => {}, { accounts: fakeResolver(local) });
  let app = start();
  const close = () => (app as unknown as { close(): Promise<void> }).close();
  t.after(close);
  const request = (claim: Parameters<typeof signClaim>[0], route = CLEANUP_RECENT_PATH) => app.request(route, {
    headers: {
      authorization: `Bearer ${AGENT_TOKEN}`,
      [USER_HEADER]: signClaim(claim, AGENT_TOKEN),
    },
  });
  const reader = (epoch: number, runAsAttestation: string | null | undefined, route?: string) => request({
    kind: "virt", name: "reader", runAs: "alice", grants: [{ path: "/", write: false }], epoch, iat: now, runAsAttestation,
  }, route);
  const bind = async (epoch: number, route?: string) => {
    const response = await reader(epoch, null, route);
    assert.equal(response.status, 204);
    assert.equal(await response.text(), "", "a probe claim cannot read cleanup");
    const binding = bindingFrom(response);
    assert.ok(binding);
    return binding;
  };
  const binding = await bind(1);
  const keyDir = path.join(state, "run-as");
  const files = (await fs.readdir(keyDir)).filter((file) => file.endsWith(".key"));
  assert.equal(files.length, 1);
  const keyFile = path.join(keyDir, files[0]!);
  assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
  assert.equal((await reader(1, binding)).status, 200);
  now += 66_000;
  for (let i = 0; i < MAX_ACCOUNTS; i++) {
    assert.equal((await request({ kind: "sys", name: `other-${i}`, epoch: 1, iat: now })).status, 403);
  }
  local.alice.uid = 1002;
  assert.equal((await reader(1, undefined)).status, 403, "an older hub cannot bypass the saved UID");
  assert.equal((await reader(1, binding)).status, 403);
  await close();
  app = start();
  for (const [route, method] of [
    ["/api/fs/stat?path=/", "GET"],
    ["/api/mounts", "GET"],
    ["/api/du?path=/", "GET"],
    ["/api/groups", "GET"],
    ["/api/jobs", "GET"],
    ["/api/jobs/old-job", "GET"],
    ["/api/jobs/old-job/cancel", "POST"],
    ["/api/jobs/old-job", "DELETE"],
    ["/api/jobs/compress", "POST"],
    ["/api/jobs/extract", "POST"],
  ] as const) {
    const claim = {
      kind: "virt" as const, name: "reader", runAs: "alice", grants: [{ path: "/", write: false }], epoch: 1, iat: now,
    };
    const response = await app.request(route, {
      method,
      headers: { authorization: `Bearer ${AGENT_TOKEN}`, [USER_HEADER]: signClaim(claim, AGENT_TOKEN) },
    });
    assert.equal(response.status, 403, `${method} ${route} must refuse the changed UID after restart`);
  }
  const denied = await reader(1, binding);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "no access to this machine" });
  local.alice.uid = 1001;
  assert.equal((await reader(1, binding)).status, 200, "restart keeps the same key");
  await fs.unlink(keyFile);
  assert.equal((await reader(1, binding)).status, 403, "key loss invalidates a binding before restart");
  await assert.rejects(fs.stat(keyFile), { code: "ENOENT" }, "a bound claim cannot regenerate the key");
  await close();
  app = start();
  assert.equal((await reader(1, binding)).status, 403, "losing the key cannot rebind the same epoch");
  local.alice.uid = 1002;
  assert.equal((await reader(2, await bind(2, RUN_AS_PROBE))).status, 200, "the next epoch can bind the new UID and key");
});

test("a hub with sign-in off still reads cleanup from an agent that requires a signed claim", async (t) => {
  const root = await rootDir(t);
  await fixture(root, LOG);
  const app = createAgent(loadConfig({
    FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
  }), () => {});
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const listening = serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch }, () => resolve(listening));
  });
  t.after(async () => {
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await (app as unknown as { close(): Promise<void> }).close();
  });
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
    NODES: `fixture=http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }), undefined, () => {});
  t.after(() => hub.close());
  const response = await hub.request(CLEANUP_RECENT_PATH + "?node=fixture&sinceMs=0");
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { node: string }).node, "fixture");
});

test("a binding probe does not reserve a UID the hub never saved", async (t) => {
  const root = await rootDir(t);
  const local = { alice: { uid: 1001 } };
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver(local) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const request = (runAsAttestation: string | null, route = CLEANUP_RECENT_PATH) => app.request(route, {
    headers: {
      authorization: `Bearer ${AGENT_TOKEN}`,
      [USER_HEADER]: signClaim({ kind: "virt", name: "reader", runAs: "alice", grants: [{ path: "/", write: false }], epoch: 1, iat: Date.now(), runAsAttestation }, AGENT_TOKEN),
    },
  });
  const lost = bindingFrom(await request(null));
  assert.ok(lost, "the hub failed to save this binding");
  local.alice.uid = 1002;
  const saved = bindingFrom(await request(null));
  assert.ok(saved);
  assert.notEqual(saved, lost);
  assert.equal((await request(saved)).status, 200);
  assert.equal((await request(lost)).status, 403);
  assert.equal((await request(saved, "/api/fs/stat?path=/")).status !== 403, true);
  local.alice.uid = 1001;
  assert.equal((await request(saved)).status, 403);
});

test("an account-change call reaches the job routes only, even when the local account is gone", async (t) => {
  const root = await rootDir(t);
  const local: Record<string, { uid: number }> = { alice: { uid: 1001 } };
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver(local) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const call = (route: string, method = "GET", extra: object = {}) => app.request(route, {
    method,
    headers: {
      authorization: `Bearer ${AGENT_TOKEN}`,
      [USER_HEADER]: signClaim({ kind: "virt", name: "reader", runAs: "alice", grants: [], epoch: 1, iat: Date.now(), accountChange: true, ...extra }, AGENT_TOKEN),
    },
  });
  delete local.alice;
  const listed = await call("/api/jobs");
  assert.equal(listed.status, 200, "root-owned jobs stay listed when the account is gone: " + await listed.clone().text());
  assert.equal((await call("/api/jobs/none/cancel", "POST")).status, 404);
  for (const [route, method] of [["/api/fs/stat?path=/", "GET"], ["/api/jobs/compress", "POST"], [CLEANUP_RECENT_PATH, "GET"]] as const) {
    assert.ok([401, 403].includes((await call(route, method)).status), `${method} ${route} must refuse an account-change claim`);
  }
  assert.equal(verifyClaim(signClaim({ kind: "virt", name: "reader", runAs: "alice", grants: [], epoch: 1, iat: Date.now(), accountChange: true, runAsAttestation: null }, AGENT_TOKEN), AGENT_TOKEN, Date.now()), null);
});

test("agent cleanup stops a read when a newer claim epoch arrives", { timeout: 5000 }, async (t) => {
  const root = await rootDir(t);
  const log = (process.platform === "darwin" ? "private/" : "") + LOG;
  await fixture(root, log);
  await fixture(root, log + ".1");
  const app = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN }),
    () => {}, { accounts: fakeResolver({ alice: {} }) });
  t.after(() => (app as unknown as { close(): Promise<void> }).close());
  const request = (url: string, epoch: number, runAsAttestation?: string | null) => app.request(url, {
    headers: {
      authorization: `Bearer ${AGENT_TOKEN}`,
      [USER_HEADER]: signClaim({ kind: "virt", name: "reader", runAs: "alice", grants: [{ path: "/", write: false }], epoch, iat: Date.now(), runAsAttestation }, AGENT_TOKEN),
    },
  });
  const binding = bindingFrom(await request(CLEANUP_RECENT_PATH, 1, null));
  assert.ok(binding);

  let opened!: () => void;
  let resume!: () => void;
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  const paused = new Promise<void>((resolve) => { resume = resolve; });
  let rotationOpens = 0;
  const open = fs.open;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const file = String(args[0]);
    if (file.endsWith("/events.jsonl")) {
      opened();
      await paused;
    } else if (file.endsWith("/events.jsonl.1")) {
      rotationOpens++;
    }
    return open(...args);
  });
  const reading = request(CLEANUP_RECENT_PATH + "?sinceMs=0", 1, binding);
  try {
    await opening;
    assert.equal((await request("/api/info", 2)).status, 200);
  } finally {
    resume();
  }
  const response = await reading;
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "no access to this machine" });
  assert.equal(rotationOpens, 0);
});

test("the hub keeps the first run-as binding across restarts and only needs writes for first use", async (t) => {
  const root = await rootDir(t);
  const local = { alice: { uid: 1001 }, bob: { uid: 1003 } };
  const app = createAgent(loadConfig({
    FILEDECK_ROOT: root, FILEDECK_INDEX_DIR: path.join(root, "agent-state"), FILEDECK_NODE: "fixture",
    FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
  }), () => {}, { accounts: fakeResolver(local) });
  let probes = 0;
  let reads = 0;
  let jobLists = 0;
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const listening = serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => {
      const { pathname } = new URL(req.url);
      const claim = verifyClaim(req.headers.get(USER_HEADER) ?? "", AGENT_TOKEN, Date.now());
      if (claim?.runAsAttestation === null) probes++;
      else if (pathname === CLEANUP_RECENT_PATH) reads++;
      if (pathname === "/api/jobs") {
        assert.equal(claim?.accountChange, true);
        jobLists++;
      }
      if (pathname === "/api/mounts" && typeof claim?.runAsAttestation === "string") {
        return Response.json({ mounts: [] });
      }
      return app.fetch(req);
    } }, () => resolve(listening));
  });
  t.after(async () => {
    server.close();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await (app as unknown as { close(): Promise<void> }).close();
  });
  const start = () => createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AUTH: "on", FILEDECK_AUTH_FILE: path.join(root, "auth.sqlite"),
    FILEDECK_AGENT_TOKEN: AGENT_TOKEN, NODES: `fixture=http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }), undefined, () => {});
  let hub = start();
  t.after(() => hub.close());
  const cookies = new Map<string, string>();
  for (const name of ["bound", "unbound", "mounts-first"]) {
    hub.auth!.accounts.create({ name, admin: false, nodes: { fixture: { runAs: "alice", grants: [{ path: "/", write: false }] } } });
    cookies.set(name, "__Host-filedeck=" + hub.auth!.sessions.create("virt", name));
  }
  const read = (name: string) => hub.request(CLEANUP_RECENT_PATH + "?node=fixture", {
    headers: { cookie: cookies.get(name)! },
  });
  const first = await read("bound");
  assert.equal(first.status, 200);
  assert.equal(first.headers.has(RUN_AS_HEADER), false);
  const binding = hub.auth!.accounts.runAsBinding("bound", "fixture", 0);
  assert.equal(typeof binding, "string");
  assert.deepEqual([probes, reads], [1, 1]);
  await hub.close();
  hub = start();
  assert.equal(hub.auth!.accounts.runAsBinding("bound", "fixture", 0), binding);
  hub.auth!.db.db.exec("PRAGMA query_only = ON");
  try {
    assert.equal((await read("bound")).status, 200);
    assert.equal((await read("unbound")).status, 503);
    assert.deepEqual([probes, reads], [2, 2], "the fenced hub can only dispatch the bound request");
    local.alice.uid = 1002;
    const denied = await read("bound");
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { error: "no access to this machine" });
    assert.equal(probes, 2, "a mismatch never asks for a replacement binding");
  } finally {
    hub.auth!.db.db.exec("PRAGMA query_only = OFF");
  }
  assert.equal((await read("unbound")).status, 200);

  const accounts = hub.auth!.accounts;
  const before = accounts.identity("virt", "bound")!;
  accounts.update("bound", { nodes: { fixture: { runAs: "bob", grants: [{ path: "/", write: false }] } } });
  await hub.accountChanged!(before);
  assert.equal(jobLists, 1);
  const epoch = accounts.epochOf("virt", "bound");
  assert.ok(epoch > before.epoch);
  assert.equal(accounts.runAsBinding("bound", "fixture", epoch), null, "revocation never binds the previous run-as account");
  cookies.set("bound", "__Host-filedeck=" + hub.auth!.sessions.create("virt", "bound"));
  assert.equal((await read("bound")).status, 200);
  const edited = accounts.identity("virt", "bound")!;
  accounts.remove("bound");
  await hub.accountChanged!(edited);
  assert.equal(jobLists, 2, "revocation reaches the agent even after deletion");

  const mounts = await hub.request("/api/nodes/fixture/api/mounts", {
    headers: { cookie: cookies.get("mounts-first")! },
  });
  assert.equal(mounts.status, 200);
  assert.deepEqual(await mounts.json(), { mounts: [] });
  assert.equal(typeof accounts.runAsBinding("mounts-first", "fixture", 0), "string");
});

test("the hub forwards only cleanup options, excludes scoped tokens and isolates an unreachable agent", async (t) => {
  const root = await rootDir(t);
  const seen: string[] = [];
  let proofFor: "missing" | "invalid" | "another node" | "another account" | "another epoch" = "missing";
  const agent = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => {
        if (new URL(req.url).pathname !== CLEANUP_RECENT_PATH) return new Response(null, { status: 404 });
        seen.push(new URL(req.url).search);
        assert.equal(req.headers.get("authorization"), `Bearer ${AGENT_TOKEN}`);
        if (proofFor === "missing") return Response.json({ node: "fixture" });
        const wire = req.headers.get(USER_HEADER)!;
        const claim = verifyClaim(wire, AGENT_TOKEN, Date.now())!;
        const binding = claim.runAsAttestation ?? "a".repeat(64);
        const headers = {
          [RUN_AS_HEADER]: proofFor === "invalid" ? `${binding}.${"b".repeat(64)}`
            : cleanupRunAsProof(AGENT_TOKEN, proofFor === "another node" ? "another" : "fixture", signClaim({
              ...claim,
              name: proofFor === "another account" ? "another" : claim.name,
              epoch: proofFor === "another epoch" ? claim.epoch + 1 : claim.epoch,
            }, AGENT_TOKEN), binding),
        };
        return claim.runAsAttestation === null ? new Response(null, { status: 204, headers })
          : Response.json({ node: "fixture" }, { headers });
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

  const signedHub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AUTH: "on", FILEDECK_AUTH_FILE: ":memory:",
    FILEDECK_AGENT_TOKEN: AGENT_TOKEN, NODES: `fixture=http://127.0.0.1:${(agent.address() as AddressInfo).port}`,
  }), undefined, () => {});
  t.after(() => signedHub.close());
  for (const [name, grants] of [
    ["folder", [{ path: "/team/a", write: true }]],
    ["whole", [{ path: "/", write: false }]],
  ] as const) {
    signedHub.auth!.accounts.create({ name, admin: false, nodes: { fixture: { runAs: "alice", grants: [...grants] } } });
  }
  for (const route of [url, "/api/nodes/fixture" + CLEANUP_RECENT_PATH]) {
    for (const name of ["folder", "pending"] as const) {
      const cookie = "__Host-filedeck=" + signedHub.auth!.sessions.create(name === "folder" ? "virt" : "sys", name);
      const response = await signedHub.request(route, { headers: { cookie } });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: "no access to this machine" });
    }
    const cookie = "__Host-filedeck=" + signedHub.auth!.sessions.create("virt", "whole");
    const response = await signedHub.request(route, { headers: { cookie } });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "10");
    assert.deepEqual(await response.json(), { error: "local account binding unavailable" });
  }
  assert.equal(signedHub.auth!.accounts.runAsBinding("whole", "fixture", 0), null);
  assert.deepEqual(seen, ["?sinceMs=10&limit=1", "?sinceMs=10&limit=1", ""]);
  const cookie = "__Host-filedeck=" + signedHub.auth!.sessions.create("virt", "whole");
  for (const badProof of ["invalid", "another node", "another account", "another epoch"] as const) {
    proofFor = badProof;
    assert.equal((await signedHub.request(url, { headers: { cookie } })).status, 503, badProof);
    assert.equal(signedHub.auth!.accounts.runAsBinding("whole", "fixture", 0), null, badProof);
  }
  signedHub.auth!.accounts.bindRunAs("whole", "fixture", 0, "a".repeat(64));
  for (const badProof of ["missing", "invalid", "another node", "another account", "another epoch"] as const) {
    proofFor = badProof;
    assert.equal((await signedHub.request(url, { headers: { cookie } })).status, 503, badProof);
  }
  await closeAgent();
  const unavailable = await hub.request(url);
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { error: "agent unreachable" });
});

test("the disks overview reads agent cleanup through the signed agent call and fails closed on a bad proof", async (t) => {
  const root = await rootDir(t);
  let proofFor: "missing" | "invalid" | "good" = "missing";
  const event = { ts: new Date(NOW - 3_600_000).toISOString(), source: "sweep", what: "/cache/old", bytesFreed: 42 };
  const agent = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname !== CLEANUP_RECENT_PATH) return new Response("offline", { status: 503 });
        assert.equal(req.headers.get("authorization"), `Bearer ${AGENT_TOKEN}`);
        if (proofFor === "missing") return Response.json({ node: "fixture", events: [event] });
        const wire = req.headers.get(USER_HEADER)!;
        const claim = verifyClaim(wire, AGENT_TOKEN, Date.now())!;
        const binding = claim.runAsAttestation ?? "a".repeat(64);
        const headers = {
          [RUN_AS_HEADER]: proofFor === "invalid" ? `${binding}.${"b".repeat(64)}`
            : cleanupRunAsProof(AGENT_TOKEN, "fixture", wire, binding),
        };
        return claim.runAsAttestation === null ? new Response(null, { status: 204, headers })
          : Response.json({ node: "fixture", events: [event] }, { headers });
      },
    }, () => resolve(server));
  });
  t.after(() => new Promise<void>((resolve) => agent.close(() => resolve())));
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AUTH: "on", FILEDECK_AUTH_FILE: ":memory:",
    FILEDECK_PUSH: "off", FILEDECK_DISK_AGENT_CLEANUP: "on", FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
    NODES: `fixture=http://127.0.0.1:${(agent.address() as AddressInfo).port}`,
  }), undefined, () => {}, { now: () => NOW });
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "whole", admin: false, nodes: { fixture: { runAs: "alice", grants: [{ path: "/", write: false }] } } });
  const cookie = "__Host-filedeck=" + hub.auth!.sessions.create("virt", "whole");
  const overview = async () => {
    const res = await hub.request("/api/disks", { headers: { cookie } });
    assert.equal(res.status, 200);
    return (await res.json() as { nodes: { cleanup: unknown[]; cleanupError?: string }[] }).nodes[0]!;
  };
  for (const bad of ["missing", "invalid"] as const) {
    proofFor = bad;
    const node = await overview();
    assert.deepEqual(node.cleanup, [], bad);
    assert.equal(node.cleanupError, "cleanup events unavailable", bad);
  }
  proofFor = "good";
  const node = await overview();
  assert.deepEqual(node.cleanup, [event]);
  assert.equal(node.cleanupError, undefined);
});

test("the generic node route gives cleanup the 8 s limit and forwards only the cleanup options", async (t) => {
  const root = await rootDir(t);
  const seen: string[] = [];
  const agent = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => {
        seen.push(new URL(req.url).pathname + new URL(req.url).search);
        return Response.json({ node: "fixture" });
      },
    }, () => resolve(server));
  });
  t.after(() => new Promise<void>((resolve) => agent.close(() => resolve())));
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_STATIC: root, FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
    NODES: `fixture=http://127.0.0.1:${(agent.address() as AddressInfo).port}`,
  }), undefined, () => {});
  t.after(() => hub.close());
  const timeout = t.mock.method(AbortSignal, "timeout");
  const limits = () => timeout.mock.calls.filter((call) => call.arguments[0] === 8000).length;
  const before = limits();
  const res = await hub.request("/api/nodes/fixture" + CLEANUP_RECENT_PATH + "?sinceMs=10&limit=1&path=/decoy&node=other");
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [CLEANUP_RECENT_PATH + "?sinceMs=10&limit=1"]);
  assert.equal(limits() - before, 1, "the generic route sets the 8 s limit");
  // Another path on the generic route keeps its query and gets no cleanup limit.
  const mark = limits();
  await hub.request("/api/nodes/fixture/api/other?keep=1");
  assert.equal(seen[1], "/api/other?keep=1");
  assert.equal(limits(), mark);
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
