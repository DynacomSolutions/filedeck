import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rootCertificates, type PeerCertificate } from "node:tls";
import { inspect } from "node:util";
import pg from "pg";
import { loadConfig, loadPostgresConnection } from "../src/config.ts";
import { createHubStore } from "../src/hub-store/index.ts";
import { migrateHubStore } from "../src/hub-store/migrate.ts";
import { checkPostgresSchema, createPostgresDatabase, openPostgresRuntime, type PostgresDatabase, type PostgresSession } from "../src/hub-store/postgres.ts";
import { migrations, MIGRATION_LOCK } from "../src/hub-store/schema.ts";
import { createHub } from "../src/hub.ts";
import { sqliteWriteFence } from "../src/readonly.ts";

const postgresUrl = "postgresql://runtime:example%21@pg.example.test:6432/filedeck?sslmode=verify-full";

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "filedeck-hub-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name: string) => join(dir, name);
}

test("hub storage defaults to SQLite and skips inactive Postgres settings", () => {
  for (const kind of [undefined, "sqlite"]) {
    const cfg = loadConfig({ FILEDECK_MODE: "hub", FILEDECK_HUB_STORE: kind, FILEDECK_POSTGRES_URL: "invalid" });
    assert.deepEqual(cfg.hubStore, { kind: "sqlite" });
    assert.equal(createHubStore(cfg.hubStore, { sqlite: () => "sqlite", postgres: () => assert.fail() }), "sqlite");
  }
  assert.equal(loadConfig({ FILEDECK_MODE: "agent", FILEDECK_HUB_STORE: "postgres" }).hubStore, undefined);
  assert.throws(() => loadConfig({ FILEDECK_MODE: "hub", FILEDECK_HUB_STORE: "unknown" }), /must be sqlite or postgres/);
});

test("Postgres accepts verified TLS from a URL file and rejects weaker settings", (t) => {
  const file = fixture(t);
  writeFileSync(file("ca.pem"), rootCertificates[0]!);
  writeFileSync(file("url"), postgresUrl + "\n");
  const env = {
    FILEDECK_MODE: "hub", FILEDECK_HUB_STORE: "postgres",
    FILEDECK_POSTGRES_URL_FILE: file("url"), FILEDECK_POSTGRES_CA_FILE: file("ca.pem"),
  };
  const config = loadConfig(env);
  const connection = createHubStore(config.hubStore, { sqlite: () => assert.fail(), postgres: (value) => value });
  const options = connection.poolOptions();
  assert.equal(options.host, "pg.example.test");
  assert.equal(options.port, 6432);
  assert.ok(options.ssl && typeof options.ssl === "object");
  assert.equal(options.ssl.rejectUnauthorized, true);
  const checkHost = options.ssl.checkServerIdentity!;
  assert.equal(checkHost("different.example.test", { subjectaltname: "DNS:pg.example.test" } as PeerCertificate), undefined);
  assert.match(checkHost("different.example.test", { subjectaltname: "DNS:different.example.test" } as PeerCertificate)!.message, /pg\.example\.test/);
  assert.doesNotMatch(inspect(config, { showHidden: true }), /example%21|postgresql:\/\//);

  for (const query of ["", "?sslmode=disable", "?sslmode=prefer", "?sslmode=require", "?sslmode=verify-ca",
    "?sslmode=verify-full&sslmode=require", "?sslmode=verify-full&sslrootcert=other", "?sslmode=verify-full&host=other"]) {
    assert.throws(() => loadConfig({
      ...env, FILEDECK_POSTGRES_URL_FILE: undefined, FILEDECK_POSTGRES_URL: postgresUrl.split("?")[0] + query,
    }), (error: Error) => /sslmode=verify-full/.test(error.message) && !error.message.includes("example%21"));
  }
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_URL_FILE: undefined }), /requires a host/);
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_URL: postgresUrl }), /Set only one/);
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_CA_FILE: file("url") }), /PEM CA certificate/);
  assert.throws(() => createHub(config), /Postgres hub stores are not installed/);
});

test("the SQLite fence protects startup, mutations and writes during reads", async (t) => {
  const file = fixture(t);
  const fence = sqliteWriteFence(file("state"));
  let writes = 0;
  const read = () => {
    if (fence.allowsWrites()) writes++;
    return Response.json({ item: "present" });
  };
  const update = () => {
    const denied = fence.rejectWrite();
    if (denied) return denied;
    writes++;
    return new Response(null, { status: 204 });
  };
  const publish = (state: string) => {
    writeFileSync(file("next"), state);
    renameSync(file("next"), file("state"));
  };

  assert.equal(fence.allowsWrites(), false);
  publish("sqlite-writable\n");
  assert.equal(fence.allowsWrites(), true);
  assert.equal(update().status, 204);
  publish("fenced\n");
  assert.equal(sqliteWriteFence(file("state")).allowsWrites(), false);
  const denied = update();
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get("retry-after"), "5");
  assert.deepEqual(await read().json(), { item: "present" });
  assert.equal(writes, 1);
  publish("unknown\n");
  assert.equal(fence.allowsWrites(), false);
  publish("sqlite-writable\n");
  assert.equal(fence.allowsWrites(), true);
});

function migrationStub() {
  const sql: string[] = [];
  const versions: number[] = [];
  let schemaRuns = 0;
  let failInsert = false;
  const query: PostgresSession["query"] = async (statement, args) => {
    sql.push(statement);
    if (statement.includes("pg_advisory_xact_lock")) assert.deepEqual(args, [MIGRATION_LOCK]);
    if (statement.includes("INSERT INTO filedeck.schema_migrations")) {
      if (failInsert) throw new Error("insert failed");
      versions.push(Number(args?.[0]));
    }
    if (statement.includes("CREATE TABLE filedeck.vault_entries")) schemaRuns++;
    const rows = statement.startsWith("SELECT version") ? versions.map((version) => ({ version }))
      : statement.includes("AS name") ? [{ name: "filedeck" }] : [{ valid: true }];
    return { rows: rows as never, rowCount: rows.length };
  };
  const db: PostgresDatabase = {
    query,
    async transaction(run) {
      const prior = versions.slice();
      const previousSchemaRuns = schemaRuns;
      sql.push("BEGIN");
      try {
        const result = await run({ query });
        sql.push("COMMIT");
        return result;
      } catch (error) {
        versions.splice(0, versions.length, ...prior);
        schemaRuns = previousSchemaRuns;
        sql.push("ROLLBACK");
        throw error;
      }
    },
    close: async () => {},
  };
  return { db, sql, versions, runs: () => schemaRuns, failInsert: () => { failInsert = true; } };
}

test("migration locks before DDL and applies each version once", async () => {
  const stub = migrationStub();
  await migrateHubStore(stub.db, "runtime");
  await migrateHubStore(stub.db, "runtime");
  assert.equal(stub.runs(), 1);
  assert.deepEqual(stub.versions, migrations.map(({ version }) => version));
  assert.ok(stub.sql.findIndex((sql) => sql.includes("pg_advisory_xact_lock")) <
    stub.sql.findIndex((sql) => sql.includes("CREATE SCHEMA")));
  assert.equal(stub.sql.filter((sql) => sql === "COMMIT").length, 2);
  await checkPostgresSchema(stub.db);
  stub.versions.push(999);
  await assert.rejects(checkPostgresSchema(stub.db), /version is incompatible/);
  await assert.rejects(migrateHubStore(stub.db, "runtime"), /version is incompatible/);
  assert.equal(stub.sql.at(-1), "ROLLBACK");
});

test("migration rolls back schema changes if the version cannot be recorded", async () => {
  const stub = migrationStub();
  stub.failInsert();
  await assert.rejects(migrateHubStore(stub.db, "runtime"), /insert failed/);
  assert.equal(stub.sql.at(-1), "ROLLBACK");
  assert.equal(stub.runs(), 0);
  assert.deepEqual(stub.versions, []);
});

test("a checked-out Postgres client can disconnect without an unhandled error", async (t) => {
  const file = fixture(t);
  writeFileSync(file("ca.pem"), rootCertificates[0]!);
  const connection = loadPostgresConnection({
    FILEDECK_POSTGRES_URL: postgresUrl, FILEDECK_POSTGRES_CA_FILE: file("ca.pem"),
  });
  let disconnected = false;
  const calls: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (disconnected) throw new Error(postgresUrl);
      return { rows: [], rowCount: null };
    },
    release(discard: boolean) { assert.equal(discard, true); },
  });
  t.mock.method(pg.Pool.prototype, "connect", async () => client);
  const db = createPostgresDatabase(connection);
  try {
    await assert.rejects(db.transaction(async () => {
      disconnected = true;
      client.emit("error", new Error(postgresUrl));
    }), { message: "FileDeck Postgres operation failed" });
    assert.deepEqual(calls, ["BEGIN", "COMMIT", "ROLLBACK"]);
    assert.equal(client.listenerCount("error"), 0);
  } finally {
    await db.close();
  }
});

test("Postgres integration: concurrent migration and restricted runtime", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async () => {
  const env = process.env;
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  assert.ok(runtimeRole, "Set FILEDECK_POSTGRES_RUNTIME_ROLE");
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  try {
    await Promise.all([migrateHubStore(migrator, runtimeRole), migrateHubStore(migrator, runtimeRole)]);
    const runtime = await openPostgresRuntime(loadPostgresConnection(env));
    try {
      await assert.rejects(runtime.query("CREATE TABLE filedeck.runtime_ddl_probe (value integer)"), { code: "42501" });
      await assert.rejects(runtime.query("INSERT INTO filedeck.schema_migrations VALUES (999)"), { code: "42501" });
      await assert.rejects(runtime.query("ALTER TABLE filedeck.vault_entries ADD COLUMN runtime_ddl_probe integer"), { code: "42501" });
      await runtime.query("SELECT id FROM filedeck.vault_entries LIMIT 0");
    } finally {
      await runtime.close();
    }
  } finally {
    await migrator.close();
  }
});
