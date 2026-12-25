import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import { createHub } from "../src/hub.ts";
import type { PostgresCallLimits, PostgresDatabase, PostgresSession } from "../src/hub-store/postgres.ts";
import { PostgresDiskHistoryStore } from "../src/hub-store/postgres-disk-history.ts";
import { PostgresJobStore } from "../src/hub-store/postgres-jobs.ts";
import { PostgresPushStore } from "../src/hub-store/postgres-push.ts";
import { PostgresConnection } from "../src/hub-store/settings.ts";
import { PostgresVault } from "../src/hub-store/vault.ts";
import { SqliteWriteUnavailable } from "../src/hub-store/sqlite-fence.ts";
import { NotWriter } from "../src/vault.ts";
import fs from "node:fs";

const TEST_SECRET = "test-vault-secret-at-least-16-bytes";

function findTestCaFile(): string | undefined {
  const candidates = [
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
  ];
  return candidates.find((p) => fs.existsSync(p));
}

function makeFakeDb(handler: (sql: string, values?: unknown[], limits?: PostgresCallLimits) => Promise<{ rows: unknown[]; rowCount: number | null }>): PostgresDatabase & { closed: boolean; calls: { sql: string; values?: unknown[]; limits?: PostgresCallLimits }[] } {
  const calls: { sql: string; values?: unknown[]; limits?: PostgresCallLimits }[] = [];
  const session: PostgresSession = {
    async query(sql, values) {
      calls.push({ sql, values });
      return (await handler(sql, values)) as never;
    },
  };
  return {
    closed: false,
    calls,
    async query(sql, values, limits) {
      calls.push({ sql, values, limits });
      return (await handler(sql, values, limits)) as never;
    },
    async transaction(run, _signal, limits) {
      calls.push({ sql: "BEGIN", limits });
      try {
        const result = await run(session);
        calls.push({ sql: "COMMIT", limits });
        return result;
      } catch (err) {
        calls.push({ sql: "ROLLBACK", limits });
        throw err;
      }
    },
    async close() {
      this.closed = true;
    },
  };
}

test("PostgresVault.drain stops new writes and waits for in-flight writes without closing shared db", async () => {
  let releaseWrite!: () => void;
  let writeStarted!: () => void;
  const started = new Promise<void>((r) => { writeStarted = r; });
  const gate = new Promise<void>((r) => { releaseWrite = r; });

  const db = makeFakeDb(async (sql) => {
    if (sql.includes("DELETE FROM filedeck.vault_entries WHERE id =")) {
      writeStarted();
      await gate;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const vault = new PostgresVault(db, { secret: TEST_SECRET, closeDb: false });
  const inFlight = vault.forget("row-1");
  await started;

  let drained = false;
  const draining = vault.drain().then(() => { drained = true; });

  // New writes are rejected immediately once draining starts.
  await assert.rejects(() => vault.forget("row-2"), NotWriter);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drained, false, "drain must wait for in-flight write");

  releaseWrite();
  assert.equal(await inFlight, true);
  await draining;
  assert.equal(drained, true);

  await vault.close();
  assert.equal(db.closed, false, "closeDb: false must leave shared pool open");
});

test("PostgresPushStore sends per-call limits and respects closed write gate", async () => {
  let allow = true;
  const db = makeFakeDb(async (sql) => {
    if (sql.includes("SELECT DISTINCT owner")) return { rows: [{ owner: "alice" }], rowCount: 1 };
    if (sql.includes("SELECT public, private")) return { rows: [{ public: "pub", private: "priv" }], rowCount: 1 };
    if (sql.includes("INSERT INTO filedeck.push_sent")) return { rows: [{ claim: "c1" }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });

  const store = new PostgresPushStore(db, { allowsWrites: () => allow });
  assert.deepEqual(await store.owners(), ["alice"]);
  assert.equal(await store.claimSend("k1", 5000), "c1");
  assert.equal(await store.markSent("k1", "c1"), true);
  assert.equal(await store.releaseSend("k1", "c1"), true);
  await store.prune();

  for (const call of db.calls) {
    assert.ok(call.limits?.statementMs && call.limits.statementMs > 0, `expected statementMs limit on: ${call.sql}`);
    assert.ok(call.limits?.lockMs && call.limits.lockMs > 0, `expected lockMs limit on: ${call.sql}`);
  }

  allow = false;
  await assert.rejects(() => store.claimSend("k2", 5000), SqliteWriteUnavailable);
  await assert.rejects(() => store.markSent("k2", "c1"), SqliteWriteUnavailable);
  await assert.rejects(() => store.releaseSend("k2", "c1"), SqliteWriteUnavailable);
  await assert.rejects(() => store.prune(), SqliteWriteUnavailable);
});

test("PostgresJobStore fallback stops when write gate closes and close() drains in-flight flush", async () => {
  let allow = true;
  let txCount = 0;
  const db = makeFakeDb(async (sql) => {
    if (sql.includes("INSERT INTO filedeck.hub_jobs") || sql.includes("UPDATE filedeck.hub_jobs")) {
      txCount++;
      if (txCount === 1) {
        const err = new Error("bad data") as Error & { code: string };
        err.code = "22P02";
        throw err;
      }
      // Close the gate during the first fallback write so the next fallback transaction must not run.
      allow = false;
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const store = new PostgresJobStore(db, { gate: { allowsWrites: () => allow }, flushMs: 60_000 });
  const base = { scope: "ops", kind: "copy", title: "copy", params: "{}", view: "{}", state: "queued" as const, owner: "h1", beat: 1, created_at: 1, finished_at: null, seen_at: 1, user: null };
  store.put({ ...base, id: "j1" });
  store.put({ ...base, id: "j2" });
  store.put({ ...base, id: "j3" });

  assert.equal(await store.settle(), false);
  assert.equal(txCount, 2, "must stop fallback loop as soon as gate closes");
  await store.close();
});

test("PostgresDiskHistoryStore.overviewHistories returns day and week windows", async () => {
  const now = 1_700_000_000_000;
  const hour = 3600_000;
  const caFile = findTestCaFile();
  if (!caFile) return;
  const conn = new PostgresConnection("postgres://user:pass@localhost:5432/filedeck?sslmode=verify-full", caFile, "FILEDECK_POSTGRES_URL");

  const db = makeFakeDb(async (sql, values) => {
    assert.ok(sql.includes("filedeck.disk_hour"));
    assert.ok(sql.includes("filedeck.disk_fs"));
    const mountCount = ((values?.length ?? 3) - 3) / 2;
    const allRows = [
      { idx: 0, time: String(now - 2 * hour), total: "1000", used: "400", free: "600", high: false },
      { idx: 0, time: String(now - hour), total: "1000", used: "550", free: "450", high: true },
      { idx: 1, time: String(now - 8 * 86_400_000), total: "2000", used: "1000", free: "1000", high: false },
      { idx: 1, time: String(now - hour), total: "2000", used: "1200", free: "800", high: false },
    ].filter((r) => r.idx < mountCount);
    return { rows: allRows, rowCount: allRows.length };
  });

  const store = new PostgresDiskHistoryStore({ database: db, connection: conn, cfg: { intervalMs: 60_000, retentionMs: 30 * 86_400_000, highPercent: 85, clearPercent: 80 } });
  const result = await store.overviewHistories("n1", [
    { mountpoint: "/data", device: "/dev/sda1" },
    { mountpoint: "/backup", device: "/dev/sdb1" },
  ], now);

  assert.equal(result.length, 2);
  assert.equal(result[0]!.alert, "high");
  assert.equal(result[0]!.day.points.length, 2);
  assert.equal(result[1]!.alert, null);
  assert.equal(result[1]!.week.changeBytes, 200);

  const single = await store.overviewHistory("n1", { mountpoint: "/data", device: "/dev/sda1" }, now);
  assert.equal(single.alert, "high");
});

test("createHub selects SQLite by default and Postgres when configured, with async metrics and fence", async () => {
  const caFile = findTestCaFile();
  if (!caFile) return;

  const baseCfg = loadConfig({
    FILEDECK_MODE: "hub",
    FILEDECK_VAULT_FILE: ":memory:",
    FILEDECK_VAULT_KEY: TEST_SECRET,
    FILEDECK_NODES: "n1=http://127.0.0.1:19999",
    FILEDECK_AUTH: "off",
    FILEDECK_PUSH: "off",
  });

  // Default SQLite hub
  const sqliteHub = createHub(baseCfg);
  try {
    assert.equal(sqliteHub.hubStoreKind, "sqlite");
    assert.ok(sqliteHub.vaultSwitch, "SQLite hub should expose vaultSwitch");
    sqliteHub.addMetrics(async () => ["test_async_metric 1"]);
    const res = await sqliteHub.metrics.request("/metrics");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /test_async_metric 1/);
  } finally {
    await sqliteHub.leave();
    await sqliteHub.close();
  }

  // Postgres hub
  const conn = new PostgresConnection("postgres://user:pass@127.0.0.1:1/filedeck?sslmode=verify-full", caFile, "FILEDECK_POSTGRES_URL");
  const pgCfg = {
    ...baseCfg,
    hubStore: { kind: "postgres" as const, connection: conn },
  };
  const pgAuthHub = createHub({ ...pgCfg, auth: true, agentToken: "tok" });
  try {
    assert.equal(pgAuthHub.hubStoreKind, "postgres");
    assert.ok(pgAuthHub.pgAuth, "Postgres hub with auth enabled must wire pgAuth");
    assert.ok(pgAuthHub.authChangeReader, "Postgres hub with auth enabled must wire authChangeReader");
  } finally {
    await pgAuthHub.leave();
    await pgAuthHub.close();
  }

  const pgHub = createHub(pgCfg);
  try {
    assert.equal(pgHub.hubStoreKind, "postgres");
    assert.equal(pgHub.vaultSwitch, undefined, "Postgres hub must not enable SQLite vault writer switch");
    pgHub.fenceWrites();
    const writeRes = await pgHub.request("/api/vault", { method: "DELETE" });
    assert.equal(writeRes.status, 503, "fenced Postgres hub must reject writes with 503");
  } finally {
    await pgHub.leave();
    await pgHub.close();
  }
});
