import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import pg from "pg";
import { createAgent } from "../src/agent.ts";
import { signClaim, USER_HEADER } from "../src/auth/identity.ts";
import { loadConfig } from "../src/config.ts";
import { AGENT_REPLY_LIMIT_BYTES } from "../src/disk-overview.ts";
import { MOUNT_SAMPLE_HEADER } from "../src/disk-history-types.ts";
import { createHub } from "../src/hub.ts";
import { LiveSampler, MemoryLiveStore, PostgresLiveStore, type LiveSnapshot } from "../src/hub-store/live-state.ts";
import type { PostgresDatabase } from "../src/hub-store/postgres.ts";
import { LIVE_SAMPLE_PATH } from "../src/node-status-types.ts";

const snapshot = { status: { sampledAt: 1, sizeStore: { available: true, damaged: false }, roots: [], watcher: {}, journal: {} }, sizes: null, jobs: { running: 0, queued: 0 }, pressure: { io: null, filesystems: [] } } as unknown as LiveSnapshot;

const tempDir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-live-state-")));

test("memory live state fences polls and reports stale rows", async () => {
  let now = 1000;
  const store = new MemoryLiveStore(() => now);
  const first = await store.claim(100);
  assert.equal(first, 1000);
  assert.equal(await store.claim(100), undefined);
  assert.equal(await store.publish(first!, [{ node: "n", state: "available", snapshot }]), true);
  assert.equal((await store.read(["n"], 50))[0]!.stale, false);
  now = 1100;
  assert.equal((await store.read(["n"], 50))[0]!.stale, true);
  assert.equal(await store.publish(999, [{ node: "n", state: "available", snapshot }]), false);
});

test("live sampler polls once and publishes an unavailable node without a queue", async () => {
  let calls = 0;
  const store = new MemoryLiveStore(() => 1000);
  const sampler = new LiveSampler({
    store, nodes: ["n"], intervalMs: 60_000, writable: () => true,
    fetch: async () => { calls++; return new Response("offline", { status: 503 }); },
    log: () => undefined,
  });
  sampler.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  await sampler.stop();
  assert.equal(calls, 1);
  const row = (await store.read(["n"], 60_000))[0]!;
  assert.equal(row.state, "unavailable");
  assert.equal(row.stale, false);
});

test("authenticated hub LiveSampler polls /api/live-sample and serves admins only", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "root");
  const staticDir = path.join(dir, "static");
  fs.mkdirSync(root);
  fs.mkdirSync(staticDir);
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>FileDeck</title>");
  const token = "agent-live-sample-token";
  const agent = createAgent(
    loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "n1", FILEDECK_AGENT_TOKEN: token, FILEDECK_AUTH: "on", FILEDECK_MOUNT_FILL: "off" } as never),
    () => {},
  );
  const srv = await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => res(s));
  });
  t.after(async () => {
    await agent.close();
    srv.close();
    (srv as unknown as { closeAllConnections?(): void }).closeAllConnections?.();
  });

  // Agent endpoint checks: token + MOUNT_SAMPLE_HEADER without USER_HEADER only.
  const authHeader = `Bearer ${token}`;
  const validClaim = signClaim({ kind: "sys", name: "admin1", admin: true, epoch: 0, iat: Date.now() }, token);
  assert.equal((await agent.request(LIVE_SAMPLE_PATH, { headers: { [MOUNT_SAMPLE_HEADER]: "1" } })).status, 401);
  assert.equal((await agent.request(LIVE_SAMPLE_PATH, { headers: { authorization: authHeader } })).status, 401);
  assert.equal((await agent.request(LIVE_SAMPLE_PATH, { headers: { authorization: authHeader, [MOUNT_SAMPLE_HEADER]: "1", [USER_HEADER]: validClaim } })).status, 404);
  const direct = await agent.request(LIVE_SAMPLE_PATH, { headers: { authorization: authHeader, [MOUNT_SAMPLE_HEADER]: "1" } });
  assert.equal(direct.status, 200);
  const directBody = await direct.json() as LiveSnapshot;
  assert.ok(Number.isFinite(directBody.status.sampledAt));

  const { port } = srv.address() as AddressInfo;
  const hubCfg = loadConfig({
    FILEDECK_MODE: "hub",
    FILEDECK_AUTH: "on",
    FILEDECK_ADMINS: "admin1",
    FILEDECK_AGENT_TOKEN: token,
    FILEDECK_STATIC: staticDir,
    FILEDECK_PUSH: "off",
    NODES: `n1=http://127.0.0.1:${port}`,
  } as never);
  hubCfg.liveStateIntervalMs = 40;
  const hub = createHub(hubCfg);
  t.after(() => hub.close());

  hub.auth!.accounts.create({ name: "viewer1", password: "pw-viewer1-123", admin: false, nodes: { n1: { runAs: "guest", grants: [{ path: "/", write: false }] } } });
  const adminCookie = `__Host-filedeck=${hub.auth!.sessions.create("sys", "admin1")}`;
  const viewerCookie = `__Host-filedeck=${hub.auth!.sessions.create("virt", "viewer1")}`;
  const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };

  // Readiness starts the background LiveSampler.
  assert.equal((await hub.request("http://localhost/readyz")).status, 200);

  // Wait for LiveSampler to populate live state from the authenticated agent.
  let populated: { nodes: Array<{ node: string; state: string; snapshot?: LiveSnapshot }> } | undefined;
  for (let i = 0; i < 40; i++) {
    const res = await hub.request("http://localhost/api/live-state", { headers: { cookie: adminCookie } }, peer as never);
    assert.equal(res.status, 200);
    const body = await res.json() as { nodes: Array<{ node: string; state: string; snapshot?: LiveSnapshot }> };
    if (body.nodes[0]?.state === "available") {
      populated = body;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(populated, "expected LiveSampler to populate /api/live-state with auth enabled");
  assert.equal(populated.nodes[0]?.node, "n1");
  assert.equal(populated.nodes[0]?.state, "available");
  assert.ok(Number.isFinite(populated.nodes[0]?.snapshot?.status?.sampledAt));

  // Non-admins and unauthenticated callers are denied.
  assert.equal((await hub.request("http://localhost/api/live-state", { headers: { cookie: viewerCookie } }, peer as never)).status, 403);
  assert.equal((await hub.request("http://localhost/api/live-state", {}, peer as never)).status, 401);

  // Proxy requests cannot smuggle MOUNT_SAMPLE_HEADER or reach /api/live-sample.
  const proxied = await hub.request(`http://localhost/api/nodes/n1${LIVE_SAMPLE_PATH}`, {
    headers: { cookie: adminCookie, [MOUNT_SAMPLE_HEADER]: "1" },
  }, peer as never);
  assert.equal(proxied.status, 404);
});

test("PostgresLiveStore degrades to memory on missing v5 tables (42P01) and uses Postgres when ready", async () => {
  let pgQueries = 0;
  let tableExists = false;
  const rows = new Map<string, { node: string; state: string; snapshot: LiveSnapshot | null; observed_at: string; updated_at: string; stale: boolean }>();
  let startedAt: number | undefined;
  let publishedAt: number | undefined;
  const db: PostgresDatabase = {
    async query(sql, values) {
      pgQueries++;
      if (!tableExists) {
        const err = new Error("relation does not exist") as Error & { code: string };
        err.code = "42P01";
        throw err;
      }
      if (sql.includes("INSERT INTO filedeck.live_cycle")) {
        const now = 2000;
        const interval = Number(values?.[0] ?? 0);
        if (startedAt !== undefined && now - startedAt < interval) return { rows: [], rowCount: 0 };
        startedAt = now;
        return { rows: [{ started_at: String(now) }] as never, rowCount: 1 };
      }
      if (sql.includes("INSERT INTO filedeck.live_nodes")) {
        const at = Number(values?.[0]);
        if (startedAt !== at) return { rows: [{ published: false }] as never, rowCount: 1 };
        const batch = JSON.parse(String(values?.[1])) as Array<{ node: string; state: string; snapshot: LiveSnapshot | null }>;
        publishedAt = at;
        rows.clear();
        for (const item of batch) {
          rows.set(item.node, { ...item, observed_at: String(at), updated_at: String(at), stale: false });
        }
        return { rows: [{ published: true }] as never, rowCount: 1 };
      }
      if (sql.includes("LEFT JOIN filedeck.live_nodes")) {
        const published = publishedAt !== undefined;
        const wanted = (values?.[0] as string[]) ?? [];
        const matched = wanted.flatMap((n) => rows.has(n) ? [{ published, ...rows.get(n)! }] : []);
        const out = matched.length ? matched : [{ published, node: null, state: null, snapshot: null, observed_at: null, updated_at: null, stale: null }];
        return { rows: out as never, rowCount: out.length };
      }
      return { rows: [], rowCount: 0 };
    },
    async transaction() { throw new Error("unexpected"); },
    async close() {},
  };

  let ready = false;
  const store = new PostgresLiveStore(db, { ready: () => ready, fallback: new MemoryLiveStore(() => 1000) });

  // While ready() is false (v4 schema), claim/publish skip Postgres and read degrades on 42P01.
  const atV4 = await store.claim(100);
  assert.equal(atV4, 1000);
  assert.equal(await store.publish(atV4!, [{ node: "n", state: "available", snapshot }]), true);
  assert.equal(pgQueries, 0);
  assert.equal((await store.read(["n"], 500))[0]?.state, "available");
  assert.equal(pgQueries, 1);

  // Even if ready() is true before v5 tables exist, 42P01 degrades cleanly without throwing.
  ready = true;
  const at42P01 = await store.claim(0);
  assert.equal(at42P01, 1000);
  assert.equal(await store.publish(at42P01!, [{ node: "n", state: "available", snapshot }]), true);
  assert.equal((await store.read(["n"], 500))[0]?.state, "available");
  assert.ok(pgQueries >= 3);

  // Once v5 tables exist, PostgresLiveStore uses Postgres directly.
  tableExists = true;
  const atV5 = await store.claim(100);
  assert.equal(atV5, 2000);
  assert.equal(await store.publish(atV5!, [{ node: "n", state: "available", snapshot }]), true);
  const pgRead = await store.read(["n"], 500);
  assert.equal(pgRead.length, 1);
  assert.equal(pgRead[0]?.observedAt, 2000);
});

test("Postgres hub passes readiness on v4 schema without live tables and switches to PostgresLiveStore on v5", async (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const staticDir = path.join(dir, "static");
  fs.mkdirSync(staticDir);
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><title>FileDeck</title>");
  const caFile = path.join(dir, "ca.pem");
  fs.writeFileSync(caFile, rootCertificates[0]!);

  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: root, FILEDECK_NODE: "n1", FILEDECK_MOUNT_FILL: "off" } as never), () => {});
  const srv = await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: agent.fetch, hostname: "127.0.0.1", port: 0 }, () => res(s));
  });
  t.after(async () => {
    await agent.close();
    srv.close();
    (srv as unknown as { closeAllConnections?(): void }).closeAllConnections?.();
  });

  let schemaVersions = [1, 2, 3, 4];
  let liveWriteSqlCount = 0;
  let pgStartedAt: number | undefined;
  let pgPublishedAt: number | undefined;
  const pgLiveRows = new Map<string, { node: string; state: string; snapshot: LiveSnapshot | null; observed_at: string; updated_at: string; stale: boolean }>();

  const runSql = async (sql: string, values?: unknown[]) => {
    if (sql.includes("filedeck.schema_migrations")) {
      return { rows: schemaVersions.map((version) => ({ version })), rowCount: schemaVersions.length };
    }
    if (sql.includes("filedeck.live_cycle") || sql.includes("filedeck.live_nodes")) {
      if (sql.includes("INSERT INTO filedeck.live_")) liveWriteSqlCount++;
      if (!schemaVersions.includes(5)) {
        const err = new Error("relation does not exist") as Error & { code: string };
        err.code = "42P01";
        throw err;
      }
      if (sql.includes("INSERT INTO filedeck.live_cycle")) {
        const now = Date.now();
        const interval = Number(values?.[0] ?? 0);
        if (pgStartedAt !== undefined && now - pgStartedAt < interval) return { rows: [], rowCount: 0 };
        pgStartedAt = now;
        return { rows: [{ started_at: String(now) }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO filedeck.live_nodes")) {
        const at = Number(values?.[0]);
        if (pgStartedAt !== at) return { rows: [{ published: false }], rowCount: 1 };
        const batch = JSON.parse(String(values?.[1])) as Array<{ node: string; state: string; snapshot: LiveSnapshot | null }>;
        pgPublishedAt = at;
        pgLiveRows.clear();
        for (const item of batch) {
          pgLiveRows.set(item.node, { ...item, observed_at: String(at), updated_at: String(at), stale: false });
        }
        return { rows: [{ published: true }], rowCount: 1 };
      }
      if (sql.includes("LEFT JOIN filedeck.live_nodes")) {
        const published = pgPublishedAt !== undefined;
        const wanted = (values?.[0] as string[]) ?? [];
        const matched = wanted.flatMap((n) => pgLiveRows.has(n) ? [{ published, ...pgLiveRows.get(n)! }] : []);
        const out = matched.length ? matched : [{ published, node: null, state: null, snapshot: null, observed_at: null, updated_at: null, stale: null }];
        return { rows: out, rowCount: out.length };
      }
    }
    if (sql.includes("FROM filedeck.vault_entries")) return { rows: [], rowCount: 0 };
    if (sql.includes("AS valid")) return { rows: [{ valid: true }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };

  t.mock.method(pg.Pool.prototype, "query", async (sql: string, values?: unknown[]) => runSql(sql, values));
  t.mock.method(pg.Pool.prototype, "connect", async () => ({
    query: (sql: string, values?: unknown[]) => runSql(sql, values),
    on() {},
    removeListener() {},
    release() {},
  }));
  t.mock.method(pg.Pool.prototype, "end", async () => {});

  const { port } = srv.address() as AddressInfo;
  const pgHubCfg = loadConfig({
    FILEDECK_MODE: "hub",
    FILEDECK_HUB_STORE: "postgres",
    FILEDECK_POSTGRES_URL: "postgresql://runtime:secret@pg.internal:5432/filedeck?sslmode=verify-full",
    FILEDECK_POSTGRES_CA_FILE: caFile,
    FILEDECK_VAULT_KEY: "0123456789abcdef0123456789abcdef",
    FILEDECK_STATIC: staticDir,
    FILEDECK_PUSH: "off",
    NODES: `n1=http://127.0.0.1:${port}`,
  } as never);
  pgHubCfg.liveStateIntervalMs = 40;
  const hub = createHub(pgHubCfg);
  t.after(() => hub.close());

  // (a) On v4 schema: readiness passes, LiveSampler + /api/live-state work cleanly without touching v5 tables.
  assert.equal((await hub.request("http://localhost/readyz")).status, 200);
  let v4Ready = false;
  for (let i = 0; i < 40; i++) {
    const res = await hub.request("http://localhost/api/live-state");
    assert.equal(res.status, 200);
    const body = await res.json() as { nodes: Array<{ node: string; state: string }> };
    if (body.nodes[0]?.state === "available") {
      v4Ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(v4Ready, true, "expected /api/live-state to serve live data on v4 schema");
  assert.equal(liveWriteSqlCount, 0, "expected no writes against v5 live tables while schema is v4");

  // (b) After v5 migration runs: next readiness check enables PostgresLiveStore cleanly.
  schemaVersions = [1, 2, 3, 4, 5];
  assert.equal((await hub.request("http://localhost/readyz")).status, 200);
  let v5Ready = false;
  for (let i = 0; i < 40; i++) {
    const res = await hub.request("http://localhost/api/live-state");
    assert.equal(res.status, 200);
    const body = await res.json() as { nodes: Array<{ node: string; state: string }> };
    if (liveWriteSqlCount > 0 && pgLiveRows.has("n1") && body.nodes[0]?.state === "available") {
      v5Ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(v5Ready, true, "expected hub to switch to PostgresLiveStore once schema reaches v5");
});

test("live sampler rejects oversized /api/live-sample responses as unavailable without affecting sibling nodes", async () => {
  let oversizedCancelled = false;
  const store = new MemoryLiveStore(() => 1000);
  const sampler = new LiveSampler({
    store,
    nodes: ["big", "ok"],
    intervalMs: 60_000,
    writable: () => true,
    fetch: async (node) => {
      if (node === "big") {
        const chunk = new Uint8Array(1024 * 1024);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent > AGENT_REPLY_LIMIT_BYTES + 1024 * 1024) {
              controller.close();
              return;
            }
            sent += chunk.byteLength;
            controller.enqueue(chunk);
          },
          cancel() {
            oversizedCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify(snapshot), { status: 200, headers: { "content-type": "application/json" } });
    },
    log: () => undefined,
  });
  await sampler.poll();
  const rows = await store.read(["big", "ok"], 60_000);
  assert.equal(oversizedCancelled, true, "expected oversized stream to be cancelled");
  assert.equal(rows[0]?.node, "big");
  assert.equal(rows[0]?.state, "unavailable");
  assert.equal(rows[0]?.snapshot, null);
  assert.equal(rows[1]?.node, "ok");
  assert.equal(rows[1]?.state, "available");
  assert.equal(rows[1]?.snapshot?.status.sampledAt, 1);
});

test("PostgresLiveStore shares publication state across replicas with staggered readiness during v4->v5 transition", async () => {
  const pgRows = new Map<string, { node: string; state: string; snapshot: LiveSnapshot | null; observed_at: string; updated_at: string; stale: boolean }>();
  let v5TablesExist = false;
  let pgStartedAt: number | undefined;
  let pgPublishedAt: number | undefined;
  let pgReads = 0;
  const db: PostgresDatabase = {
    async query(sql, values) {
      if (!v5TablesExist) {
        const err = new Error("relation does not exist") as Error & { code: string };
        err.code = "42P01";
        throw err;
      }
      if (sql.includes("INSERT INTO filedeck.live_cycle")) {
        pgStartedAt = 2000;
        return { rows: [{ started_at: "2000" }] as never, rowCount: 1 };
      }
      if (sql.includes("INSERT INTO filedeck.live_nodes")) {
        const at = Number(values?.[0]);
        if (pgStartedAt !== at) return { rows: [{ published: false }] as never, rowCount: 1 };
        const batch = JSON.parse(String(values?.[1])) as Array<{ node: string; state: string; snapshot: LiveSnapshot | null }>;
        pgPublishedAt = at;
        pgRows.clear();
        for (const item of batch) {
          pgRows.set(item.node, { ...item, observed_at: String(at), updated_at: String(at), stale: false });
        }
        return { rows: [{ published: true }] as never, rowCount: 1 };
      }
      if (sql.includes("LEFT JOIN filedeck.live_nodes")) {
        pgReads++;
        const published = pgPublishedAt !== undefined;
        const wanted = (values?.[0] as string[]) ?? [];
        const matched = wanted.flatMap((n) => pgRows.has(n) ? [{ published, ...pgRows.get(n)! }] : []);
        const out = matched.length ? matched : [{ published, node: null, state: null, snapshot: null, observed_at: null, updated_at: null, stale: null }];
        return { rows: out as never, rowCount: out.length };
      }
      return { rows: [], rowCount: 0 };
    },
    async transaction() { throw new Error("unexpected"); },
    async close() {},
  };

  let ready1 = false;
  let ready2 = false;
  const replica1 = new PostgresLiveStore(db, { ready: () => ready1, fallback: new MemoryLiveStore(() => 1000) });
  const replica2 = new PostgresLiveStore(db, { ready: () => ready2, fallback: new MemoryLiveStore(() => 1000) });

  // Populate memory fallback on both replicas while on v4 (with n1 and soon-to-be-retired n2).
  for (const store of [replica1, replica2]) {
    const atV4 = await store.claim(100);
    assert.equal(atV4, 1000);
    assert.equal(await store.publish(atV4!, [
      { node: "n1", state: "available", snapshot },
      { node: "n2", state: "available", snapshot },
    ]), true);
    const v4Rows = await store.read(["n1", "n2"], 500);
    assert.equal(v4Rows.length, 2);
    assert.equal(v4Rows[0]?.observedAt, 1000);
  }

  // Migration v5 lands; only replica1 has completed its readiness probe (ready2 stays false).
  // Replica1 claims v5 (first publish still in flight): both replicas keep serving v4 snapshots.
  v5TablesExist = true;
  ready1 = true;
  const atV5 = await replica1.claim(100);
  assert.equal(atV5, 2000);
  for (const store of [replica1, replica2]) {
    const duringTransition = await store.read(["n1", "n2"], 500);
    assert.equal(duringTransition.length, 2);
    assert.equal(duringTransition[0]?.state, "available");
    assert.equal(duringTransition[0]?.observedAt, 1000);
    assert.equal(duringTransition[1]?.node, "n2");
  }
  assert.equal(pgReads, 2);

  // Replica1 commits the first v5 publication with n2 retired (only n1 remains).
  // Replica2's readiness probe has STILL not run (ready2 === false), yet replica2 MUST
  // read the committed v5 snapshot from Postgres immediately and NOT return stale v4 n1 or retired n2.
  const v5Snapshot = { ...snapshot, status: { ...snapshot.status, sampledAt: 2 } } as LiveSnapshot;
  assert.equal(await replica1.publish(atV5!, [{ node: "n1", state: "available", snapshot: v5Snapshot }]), true);
  assert.equal(ready2, false);
  for (const store of [replica1, replica2]) {
    const afterPublish = await store.read(["n1", "n2"], 500);
    assert.equal(afterPublish.length, 1);
    assert.equal(afterPublish[0]?.node, "n1");
    assert.equal(afterPublish[0]?.observedAt, 2000);
    assert.equal(afterPublish[0]?.snapshot?.status.sampledAt, 2);
    assert.deepEqual(await store.read(["n2"], 500), []);
  }
});

test("live publication sends only changed folders and retries from a complete projection after a replica change", async () => {
  const sent: { base?: number; snapshot: { sizes: { folders: unknown[] } } }[] = [];
  let previous = 0;
  const db = {
    async query(sql: string, args: unknown[]) {
      assert.match(sql, /n\.observed_at = i\.base/);
      assert.match(sql, /started_at = \$1 AND NOT EXISTS/);
      const [sample] = JSON.parse(String(args[1]));
      sent.push(sample);
      const missed = sample.base !== undefined && sample.base !== previous;
      if (!missed) previous = Number(args[0]);
      return { rows: [{ published: !missed, missed }] };
    },
  } as unknown as PostgresDatabase;
  const hub = new PostgresLiveStore(db);
  const put = (store: PostgresLiveStore, at: number) => store.publish(at, [{
    node: "east", state: "available",
    snapshot: { ...snapshot, sizes: { folders: [{ path: "/a", bytes: 3 }, { path: "/b", bytes: at }] } } as LiveSnapshot,
  }]);
  assert.ok(await put(hub, 1));
  assert.ok(await put(hub, 2));
  assert.equal(sent[1]?.base, 1);
  assert.deepEqual(sent[1]?.snapshot.sizes.folders, [0, { path: "/b", bytes: 2 }]);
  assert.ok(await put(new PostgresLiveStore(db), 3));
  assert.ok(await put(hub, 4));
  assert.equal(sent.length, 5);
  assert.equal(sent[3]?.base, 2);
  assert.equal(sent[4]?.base, undefined);
  assert.deepEqual(sent[4]?.snapshot.sizes.folders, [{ path: "/a", bytes: 3 }, { path: "/b", bytes: 4 }]);
});
