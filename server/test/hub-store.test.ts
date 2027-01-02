import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { rootCertificates, type PeerCertificate } from "node:tls";
import { inspect } from "node:util";
import pg from "pg";
import { loadConfig, loadPostgresConnection } from "../src/config.ts";
import { createHubStore } from "../src/hub-store/index.ts";
import { migrateHubStore } from "../src/hub-store/migrate.ts";
import { checkPostgresSchema, createPostgresDatabase, openPostgresRuntime, type PostgresDatabase, type PostgresSession } from "../src/hub-store/postgres.ts";
import { authChangeTransaction } from "../src/hub-store/postgres-auth.ts";
import { migrations, MIGRATION_LOCK } from "../src/hub-store/schema.ts";
import { createHub } from "./hub-fixture.ts";
import { COOKIE } from "../src/auth/routes.ts";
import { DiskHistoryStore } from "../src/disk-history.ts";
import { openHubSqlite, SqliteWriteUnavailable } from "../src/hub-store/sqlite-fence.ts";
import { readPostgresFile } from "../src/hub-store/settings.ts";
import { JobStore } from "../src/job-store.ts";
import { setTimeout as delay } from "node:timers/promises";
import { OpQueue } from "../src/ops-queue.ts";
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
  for (const fence of ["", "relative/path"]) {
    assert.throws(() => loadConfig({ FILEDECK_MODE: "hub", FILEDECK_SQLITE_FENCE_FILE: fence }), /absolute path/);
  }
});

test("Postgres accepts verified TLS from a URL file and rejects weaker settings", (t) => {
  const file = fixture(t);
  writeFileSync(file("ca.pem"), rootCertificates[0]!);
  writeFileSync(file("url"), postgresUrl + "\n", { mode: 0o600 });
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
    "?sslmode=verify-full&sslmode=require", "?sslmode=verify-full&sslrootcert=",
    "?sslmode=verify-full&sslrootcert=/a&sslrootcert=/b", "?sslmode=verify-full&host=other"]) {
    assert.throws(() => loadConfig({
      ...env, FILEDECK_POSTGRES_URL_FILE: undefined, FILEDECK_POSTGRES_URL: postgresUrl.split("?")[0] + query,
    }), (error: Error) => /sslmode=verify-full/.test(error.message) && !error.message.includes("example%21"));
  }
  const withRootCert = loadConfig({
    ...env, FILEDECK_POSTGRES_URL_FILE: undefined,
    FILEDECK_POSTGRES_URL: postgresUrl + "&sslrootcert=/etc/postgres-ca/ca.crt",
  });
  const withRootCertOpts = createHubStore(withRootCert.hubStore, { sqlite: () => assert.fail(), postgres: (value) => value }).poolOptions();
  assert.equal(withRootCertOpts.host, "pg.example.test");
  assert.equal(withRootCertOpts.port, 6432);
  assert.ok(withRootCertOpts.ssl && typeof withRootCertOpts.ssl === "object");
  assert.equal(withRootCertOpts.ssl.rejectUnauthorized, true);
  assert.deepEqual(withRootCertOpts.ssl.ca, Buffer.from(rootCertificates[0]!));
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_URL_FILE: undefined }), /requires a host/);
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_URL: postgresUrl }), /Set only one/);
  assert.throws(() => loadConfig({ ...env, FILEDECK_POSTGRES_CA_FILE: file("url") }), /PEM CA certificate/);
  assert.throws(() => createHub(config), /FILEDECK_HUB_STORE=postgres needs FILEDECK_VAULT_KEY/);
});

test("Postgres startup reports an unsupported major version before checking grants", async (t) => {
  const calls: string[] = [];
  t.mock.method(pg.Pool.prototype, "query", async (sql: string) => {
    calls.push(sql);
    return { rows: [{ major: 18 }] };
  });
  const file = fixture(t);
  writeFileSync(file("ca.pem"), rootCertificates[0]!);
  const connection = loadPostgresConnection({
    FILEDECK_POSTGRES_URL: postgresUrl, FILEDECK_POSTGRES_CA_FILE: file("ca.pem"),
  });
  await assert.rejects(openPostgresRuntime(connection), /PostgreSQL major version 18 is not supported, supported: 17/);
  assert.deepEqual(calls, ["SELECT current_setting('server_version_num')::integer / 10000 AS major"]);
});

test("Postgres checks credential and CA descriptors and accepts projected Secret files", (t) => {
  const file = fixture(t);
  const url = file("url");
  const ca = file("ca");
  writeFileSync(url, "test", { mode: 0o400 });
  writeFileSync(ca, "test", { mode: 0o644 });
  assert.equal(readPostgresFile(url, true).toString(), "test");
  assert.equal(readPostgresFile(ca, false).toString(), "test");
  for (const mode of [0o440, 0o604, 0o660]) {
    chmodSync(url, mode);
    assert.throws(() => readPostgresFile(url, true), /permissions/);
  }
  for (const mode of [0o664, 0o646]) {
    chmodSync(ca, mode);
    assert.throws(() => readPostgresFile(ca, false), /permissions/);
  }

  mkdirSync(file("..version"));
  symlinkSync("..version", file("..data"));
  const leaf = file("..version/projected");
  writeFileSync(leaf, "test", { mode: 0o440 });
  symlinkSync("..data/projected", file("projected"));
  assert.equal(readPostgresFile(file("projected"), true).toString(), "test");
  chmodSync(leaf, 0o400);
  assert.equal(readPostgresFile(file("projected"), true).toString(), "test");
  chmodSync(leaf, 0o444);
  assert.throws(() => readPostgresFile(file("projected"), true), /permissions/);
  symlinkSync("..version/projected", file("ordinary-link"));
  assert.throws(() => readPostgresFile(file("ordinary-link"), true), { code: "ELOOP" });
  for (const credential of [true, false]) {
    assert.throws(() => readPostgresFile(file("..version"), credential), /type or permissions/);
  }
  if (process.getuid?.() === 0) {
    chmodSync(leaf, 0o440);
    chmodSync(ca, 0o644);
    chownSync(leaf, 12345, 12345);
    chownSync(ca, 12345, 12345);
    assert.throws(() => readPostgresFile(file("projected"), true), /ownership/);
    assert.throws(() => readPostgresFile(ca, false), /ownership/);
  }
});

function fenceFixture(t: Parameters<typeof fixture>[0]) {
  const file = fixture(t);
  const publish = (state: string) => {
    writeFileSync(file("next"), state);
    renameSync(file("next"), file("state"));
  };
  return { file, publish };
}

test("the cutover waits for a SQLite transaction paused across the fence", async (t) => {
  const { file, publish } = fenceFixture(t);
  const writer = sqliteWriteFence(file("state"));
  const controller = sqliteWriteFence(file("state"));
  assert.equal(writer.allowsWrites(), false);
  publish("sqlite-writable\n");
  const db = openHubSqlite(file("store"), { admission: writer.admission, readOnly: false });
  t.after(() => db.close());
  db.exec("CREATE TABLE data (value integer)");
  for (const finish of ["COMMIT", "ROLLBACK"]) {
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO data VALUES (1)").run();
    publish("fenced\n");
    assert.equal(controller.drained([file("store")]), false);
    db.exec(finish);
    while (!controller.drained([file("store")])) await delay(5, undefined, { signal: t.signal });
    assert.throws(() => db.prepare("INSERT INTO data VALUES (2)").run(), SqliteWriteUnavailable);
    assert.deepEqual(db.prepare("SELECT value FROM data").all().map(({ value }) => value), [1]);
    publish("sqlite-writable\n");
  }
  publish("unknown\n");
  assert.equal(controller.drained([file("store")]), false);
  assert.throws(() => db.exec("DELETE FROM data"), SqliteWriteUnavailable);
});

test("the fence rejects the first write of a deferred SQLite transaction", async (t) => {
  const { file, publish } = fenceFixture(t);
  const writer = sqliteWriteFence(file("state"));
  const controller = sqliteWriteFence(file("state"));
  publish("sqlite-writable\n");
  const db = openHubSqlite(file("store"), { admission: writer.admission, readOnly: false });
  t.after(() => db.close());
  db.exec("CREATE TABLE data (value integer)");
  const insert = db.prepare("INSERT INTO data VALUES (1)");
  db.exec("BEGIN");
  assert.deepEqual(db.prepare("SELECT * FROM data").all(), []);
  publish("fenced\n");
  assert.equal(controller.drained([file("store")]), false);
  assert.throws(() => insert.run(), SqliteWriteUnavailable);
  db.exec("COMMIT");
  while (!controller.drained([file("store")])) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual(db.prepare("SELECT * FROM data").all(), []);
});

function sqliteSnapshotHashes(store: string) {
  return ["", "-wal", "-shm", "-journal"].map((suffix) => {
    const file = store + suffix;
    return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : undefined;
  });
}

test("all SQLite store files stay unchanged after the final snapshot", { timeout: 5000 }, async (t) => {
  const { file, publish } = fenceFixture(t);
  const controller = sqliteWriteFence(file("state"));
  const access = { admission: sqliteWriteFence(file("state")).admission, readOnly: false };
  publish("sqlite-writable\n");
  const db = openHubSqlite(file("store"), access);
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE data (value integer); INSERT INTO data VALUES (1)");
  const read = db.prepare("SELECT value FROM data");
  assert.equal(existsSync(file("store-wal")), true);
  publish("fenced\n");
  assert.equal(controller.drained([file("store")]), false);
  while (!controller.drained([file("store")])) await delay(5, undefined, { signal: t.signal });
  const snapshot = sqliteSnapshotHashes(file("store"));
  assert.equal(read.get()?.value, 1);
  db.close();
  const restarted = openHubSqlite(file("store"), { ...access, readOnly: true });
  assert.equal(restarted.prepare("SELECT value FROM data").get()?.value, 1);
  restarted.close();
  assert.deepEqual(sqliteSnapshotHashes(file("store")), snapshot);
});

test("committed WAL frames with an index block SQLite drain and fenced reads", (t) => {
  const { file, publish } = fenceFixture(t);
  const store = file("store");
  const controller = sqliteWriteFence(file("state"));
  const access = { admission: controller.admission, readOnly: true };
  publish("sqlite-writable\n");
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE data (value integer); INSERT INTO data VALUES (1)");
    process.exit(0);
  `, store], { encoding: "utf8", timeout: 5000 });
  assert.ifError(crashed.error);
  assert.equal(crashed.status, 0, crashed.stderr);
  assert.ok(readFileSync(`${store}-wal`).length > 32);
  assert.equal(existsSync(`${store}-shm`), true);

  publish("fenced\n");
  const snapshot = sqliteSnapshotHashes(store);
  assert.equal(controller.drained([store]), false);
  assert.throws(() => openHubSqlite(store, access), /WAL requires a checkpoint/);
  assert.deepEqual(sqliteSnapshotHashes(store), snapshot);

  publish("sqlite-writable\n");
  const recovery = openHubSqlite(store, { ...access, readOnly: false });
  recovery.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  recovery.close();

  publish("fenced\n");
  assert.equal(controller.drained([store]), true);
  const recovered = sqliteSnapshotHashes(store);
  const reader = openHubSqlite(store, access);
  assert.equal(reader.prepare("SELECT value FROM data").get()?.value, 1);
  reader.close();
  assert.deepEqual(sqliteSnapshotHashes(store), recovered);
});

test("a hot rollback journal blocks SQLite drain and fenced reads", (t) => {
  const { file, publish } = fenceFixture(t);
  const store = file("store");
  const controller = sqliteWriteFence(file("state"));
  const access = { admission: controller.admission, readOnly: true };
  const clean = new DatabaseSync(store);
  clean.exec("CREATE TABLE data (value BLOB); INSERT INTO data VALUES (zeroblob(32768))");
  clean.close();

  publish("fenced\n");
  assert.equal(controller.drained([store]), true);
  openHubSqlite(store, access).close();

  publish("sqlite-writable\n");
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA cache_size = 1; BEGIN; UPDATE data SET value = randomblob(32768)");
    process.exit(0);
  `, store], { encoding: "utf8", timeout: 5000 });
  assert.ifError(crashed.error);
  assert.equal(crashed.status, 0, crashed.stderr);

  const journal = readFileSync(`${store}-journal`);
  assert.equal(journal.subarray(0, 8).toString("hex"), "d9d505f920a163d7");
  assert.equal(existsSync(`${store}-wal`), false);
  const database = readFileSync(store);
  publish("fenced\n");
  assert.equal(controller.drained([store]), false);
  assert.throws(() => openHubSqlite(store, access), /rollback journal requires recovery/);
  assert.deepEqual(readFileSync(store), database);
  assert.deepEqual(readFileSync(`${store}-journal`), journal);
});

test("WAL frames without an index block SQLite drain and fenced reads", (t) => {
  const { file, publish } = fenceFixture(t);
  const store = file("store");
  const controller = sqliteWriteFence(file("state"));
  const access = { admission: controller.admission, readOnly: true };
  const writer = new DatabaseSync(store);
  writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE data (value integer)");
  const wal = readFileSync(`${store}-wal`);
  writer.close();

  writeFileSync(`${store}-wal`, wal);
  assert.equal(existsSync(`${store}-shm`), false);
  publish("fenced\n");
  assert.equal(controller.drained([store]), false);
  assert.throws(() => openHubSqlite(store, access), /WAL requires a checkpoint/);
  assert.deepEqual(readFileSync(`${store}-wal`), wal);
});

test("drain waits for a running delete and its durable checkpoint", { timeout: 5000 }, async (t) => {
  const { file, publish } = fenceFixture(t);
  publish("sqlite-writable\n");
  for (const name of ["first", "second"]) writeFileSync(file(name), "");
  const access = { readOnly: false, admission: sqliteWriteFence(file("state")).admission };
  const controller = sqliteWriteFence(file("state"));
  const store = new JobStore(file("jobs.sqlite"), access);
  let start!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const result = new Promise<void>((resolve) => { finish = resolve; });
  let calls = 0;
  const queue = new OpQueue({
    agents: new Map([["a", { async fetch(route, init) {
      assert.equal(route, "/api/fs/delete");
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] };
      if (++calls === 1) {
        start();
        await result;
      }
      unlinkSync(paths[0]!);
      return Response.json({});
    } }]]),
    isSource: () => false,
    access,
    shared: { store },
  });
  t.after(async () => {
    finish();
    await queue.interrupt();
    store.close();
  });
  const { id } = queue.create({ op: "delete", items: ["first", "second"].map((name) => ({ node: "a", path: file(name) })) });
  await started;
  assert.equal(store.get(id, "ops")?.state, "running");
  const checkpoint = () => JSON.parse(store.get(id, "ops")!.view);
  assert.equal(checkpoint()._p.c, "rp");
  publish("fenced\n");
  assert.equal(controller.drained([file("jobs.sqlite")]), false);
  assert.equal(existsSync(file("first")), true);
  assert.throws(() => store.put(store.get(id, "ops")!), SqliteWriteUnavailable);
  finish();

  while (!controller.drained([file("jobs.sqlite")])) await delay(5, undefined, { signal: t.signal });
  assert.equal(queue.get(id)?.state, "paused");
  assert.equal(checkpoint()._p.c, "dp");
  assert.equal(checkpoint().progress.entries, 1);
  assert.equal(calls, 1);
  assert.equal(existsSync(file("first")), false);
  assert.equal(existsSync(file("second")), true);

  publish("sqlite-writable\n");
  while (queue.get(id)?.state !== "done") await delay(5, undefined, { signal: t.signal });
  assert.equal(calls, 2);
  assert.equal(existsSync(file("second")), false);
});

test("the fence aborts a paused cross-node upload before drain", { timeout: 5000 }, async (t) => {
  const { file, publish } = fenceFixture(t);
  publish("sqlite-writable\n");
  const access = { readOnly: false, admission: sqliteWriteFence(file("state")).admission };
  const controller = sqliteWriteFence(file("state"));
  const store = new JobStore(file("jobs.sqlite"), access);
  let start!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => { start = resolve; });
  const queue = new OpQueue({
    agents: new Map([
      ["a", { async fetch(route) {
        if (route.startsWith("/api/fs/stat?")) return Response.json({ type: "file", size: 1 });
        assert.match(route, /^\/api\/fs\/download/);
        return new Response("x");
      } }],
      ["b", { async fetch(route, init) {
        if (route.startsWith("/api/fs/stat?")) return new Response(null, { status: 404 });
        assert.match(route, /^\/api\/fs\/upload/);
        const reader = (init!.body as ReadableStream).getReader();
        const signal = init!.signal!;
        start(signal);
        try {
          while (!(await reader.read()).done) { /* Wait for the upload. */ }
          assert.fail("The paused upload completed");
        } finally {
          reader.releaseLock();
        }
      } }],
    ]),
    isSource: () => false,
    access,
    shared: { store, tickMs: 10 },
  });
  t.after(async () => {
    await queue.interrupt();
    store.close();
  });
  const { id } = queue.create({ op: "copy", items: [{ node: "a", path: "/file" }], dst: { node: "b", dir: "/out" }, conflict: "overwrite" });
  const signal = await started;
  assert.equal(queue.pause(id)?.state, "paused");
  assert.equal(signal.aborted, false);
  publish("fenced\n");
  assert.equal(controller.drained([file("jobs.sqlite")]), false);
  while (!controller.drained([file("jobs.sqlite")])) await delay(5, undefined, { signal: t.signal });
  assert.equal(signal.aborted, true);
  assert.equal(store.get(id, "ops")?.state, "failed");
  assert.match(queue.get(id)?.error ?? "", /Retry after cutover/);
});

test("a hub with persistent auth and an in-memory vault stays ready after a fenced restart", async (t) => {
  const { file, publish } = fenceFixture(t);
  publish("sqlite-writable\n");
  writeFileSync(file("index.html"), "<!doctype html><title>FileDeck</title>");
  const cfg = loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "test-agent-token",
    FILEDECK_STATIC: file("."), FILEDECK_VAULT_FILE: file("vault.sqlite"),
    FILEDECK_SQLITE_FENCE_FILE: file("state"),
  });
  let hub = createHub(cfg);
  t.after(() => hub.close());
  assert.equal((await hub.request("/readyz")).status, 200);
  hub.auth!.db.db.exec("DROP TABLE share_tokens");
  publish("fenced\n");
  await hub.close();
  hub = createHub(cfg);
  assert.equal(hub.vault.persistent, false);
  assert.equal((await hub.request("/readyz")).status, 200);
});

test("signed-in reads use all five SQLite stores during the fence and after restart", async (t) => {
  const { file, publish } = fenceFixture(t);
  publish("sqlite-writable\n");
  const cfg = loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "test-agent-token",
    FILEDECK_VAULT_KEY: "test-vault-key-at-least-16-bytes", FILEDECK_STATIC: file("static"),
    FILEDECK_VAULT_FILE: file("vault.sqlite"), FILEDECK_SQLITE_FENCE_FILE: file("state"),
    NODES: "a=http://127.0.0.1:9",
  });
  mkdirSync(file("static"));
  writeFileSync(file("static/index.html"), "<!doctype html><title>FileDeck</title>");
  const tick = Date.now();
  let now = tick;
  const open = () => createHub(cfg, undefined, () => {}, { now: () => now });
  const disk = new DiskHistoryStore(cfg.diskHistoryFile!, cfg.diskHistory);
  disk.record(tick, [{ node: "a", mounts: [{ mountpoint: "/data", device: "dev", used: 20, free: 80, total: 100 }] }]);
  disk.close();
  const jobs = new JobStore(cfg.jobsFile!);
  assert.equal(jobs.put({
    id: "fixture", scope: "ops", kind: "copy", title: "Fixture", params: null, view: JSON.stringify({ id: "fixture" }),
    owner: "fixture", state: "done", beat: 0, created_at: tick, finished_at: tick, user: "virt:alice",
  }), true);
  jobs.close();
  let hub = open();
  t.after(() => hub.close());
  hub.auth!.accounts.create({ name: "alice", admin: true, nodes: { a: { runAs: "filedeck", grants: [{ path: "/data", write: false }] } } });
  const raw = hub.auth!.sessions.create("virt", "alice");
  const stale = hub.auth!.sessions.create("virt", "alice");
  const sessionKey = hub.auth!.sessions.keyOf(raw);
  hub.auth!.db.db.prepare("UPDATE sessions SET last_used = 0 WHERE id = ?").run(hub.auth!.sessions.keyOf(stale));
  const saved = hub.vault.put("a", "/data/present", "test-password", { owner: "virt:alice" });
  const expired = hub.vault.put("a", "/data/expired", "test-password", { owner: "virt:alice" });
  const vault = new DatabaseSync(cfg.vaultFile!);
  vault.prepare("UPDATE entries SET last_used = 0 WHERE id = ?").run(expired.id);
  vault.close();
  const request = (route: string, method = "GET", cookie = raw) => hub.request(route, {
    method, headers: { cookie: `${COOKIE}=${cookie}` },
  });
  const keyResponse = await request("/api/push/key");
  assert.equal(keyResponse.status, 200);
  const { publicKey } = await keyResponse.json();
  assert.ok(publicKey);
  const shareResponse = await hub.request("/api/connections/share-tokens", {
    method: "POST",
    headers: { cookie: `${COOKIE}=${raw}`, "content-type": "application/json" },
    body: JSON.stringify({ label: "Read during cutover" }),
  });
  assert.equal(shareResponse.status, 201);
  const share = await shareResponse.json();

  now += 65_000;
  publish("fenced\n");
  const controller = sqliteWriteFence(file("state"));
  while (!controller.drained([cfg.vaultFile!, cfg.authFile, cfg.diskHistoryFile!, cfg.jobsFile!, cfg.pushFile])) await delay(5, undefined, { signal: t.signal });
  const read = async () => {
    assert.equal((await request("/readyz")).status, 200);
    const me = await request("/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal((await me.json()).name, "alice");
    assert.equal((await request("/api/auth/me", "GET", stale)).status, 401);
    assert.equal(hub.auth!.db.db.prepare("SELECT last_used FROM sessions WHERE id = ?").get(sessionKey)?.last_used, tick);
    assert.equal(hub.auth!.db.db.prepare("SELECT count(*) AS n FROM sessions").get()?.n, 2);
    assert.deepEqual((await (await request("/api/vault")).json()).entries.map((entry: { path: string }) => entry.path), ["/data/present"]);
    assert.equal(hub.vault.get("a", "/data/present", undefined, true, "virt:alice")?.password, "test-password");
    const observer = openHubSqlite(cfg.vaultFile!, { admission: controller.admission, readOnly: true });
    try {
      const entry = observer.prepare("SELECT last_used FROM entries WHERE id = ?");
      assert.equal(entry.get(expired.id)?.last_used, 0);
      assert.equal(entry.get(saved.id)?.last_used, saved.lastUsed);
    } finally {
      observer.close();
    }
    assert.equal((await (await request("/api/ops/jobs")).json()).jobs[0]?.id, "fixture");
    const query = new URLSearchParams({ node: "a", mount: "/data", since: String(tick - 1000), until: String(tick + 1000) });
    assert.equal((await (await request("/api/v1/disk-history?" + query)).json()).points[0]?.used, 20);
    assert.equal((await (await request("/api/push/key")).json()).publicKey, publicKey);
    const shared = await hub.request("/api/auth/me", { headers: { "x-filedeck-token": share.token } });
    assert.equal(shared.status, 200);
    assert.equal((await shared.json()).shared, true);
    const tokens = await request("/api/connections/share-tokens");
    assert.equal(tokens.status, 200);
    assert.deepEqual((await tokens.json()).tokens.map((entry: { id: string }) => entry.id), [share.id]);
    assert.equal((await request(`/api/connections/share-tokens/${share.id}`, "DELETE")).status, 503);
    const denied = await request("/api/auth/logout", "POST");
    assert.equal(denied.status, 503);
    assert.equal(denied.headers.get("Retry-After"), "5");
  };
  await read();
  await hub.close();
  hub = open();
  await read();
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
  assert.equal(await checkPostgresSchema(stub.db), 5);
  // Rolling-upgrade compatibility: v4 is accepted while v3, gaps, and future versions are rejected.
  stub.versions.splice(0, stub.versions.length, 1, 2, 3, 4);
  assert.equal(await checkPostgresSchema(stub.db), 4);
  stub.versions.splice(0, stub.versions.length, 1, 2, 3);
  await assert.rejects(checkPostgresSchema(stub.db), /version is incompatible/);
  stub.versions.splice(0, stub.versions.length, 1, 2, 3, 5);
  await assert.rejects(checkPostgresSchema(stub.db), /version is incompatible/);
  stub.versions.splice(0, stub.versions.length, ...migrations.map(({ version }) => version), 999);
  await assert.rejects(checkPostgresSchema(stub.db), /version is incompatible/);
  await assert.rejects(migrateHubStore(stub.db, "runtime"), /version is incompatible/);
  assert.equal(stub.sql.at(-1), "ROLLBACK");
});

test("migration adds sharing tokens to a database at version 1", async () => {
  const stub = migrationStub();
  stub.versions.push(1);
  await migrateHubStore(stub.db, "runtime");
  assert.equal(stub.runs(), 0);
  assert.deepEqual(stub.versions, migrations.map(({ version }) => version));
  assert.ok(stub.sql.some((sql) => sql.includes("CREATE INDEX sharing_tokens_expiry")));
  assert.ok(stub.sql.some((sql) => sql.includes("GRANT SELECT, INSERT, DELETE ON TABLE filedeck.sharing_tokens")));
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

test("a synchronous replication warning prevents auth commit acknowledgement", async (t) => {
  const file = fixture(t);
  writeFileSync(file("ca.pem"), rootCertificates[0]!);
  const connection = loadPostgresConnection({
    FILEDECK_POSTGRES_URL: postgresUrl, FILEDECK_POSTGRES_CA_FILE: file("ca.pem"),
  });
  const calls: string[] = [];
  let warn = true;
  const client = Object.assign(new EventEmitter(), {
    async query(sql: string) {
      calls.push(sql);
      if (sql === "COMMIT" && warn) {
        client.emit("notice", { code: "01000", message: "canceling wait for synchronous replication due to user request" });
      }
      return { rows: [{ valid: true }], rowCount: 1 };
    },
    release() {},
  });
  t.mock.method(pg.Pool.prototype, "connect", async () => client);
  t.mock.method(pg.Pool.prototype, "query", client.query);
  const db = createPostgresDatabase(connection);
  try {
    await assert.rejects(authChangeTransaction(db, async () => true), {
      message: /revocation not confirmed/,
      retryable: true,
    });
    assert.equal(calls.at(-1), "COMMIT");
    assert.equal(client.listenerCount("notice"), 0);

    warn = false;
    assert.equal(await authChangeTransaction(db, async () => true), true);
    assert.equal(client.listenerCount("notice"), 0);
  } finally {
    await db.close();
  }
});
