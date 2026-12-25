import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { loadPostgresConnection } from "../../src/config.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresDatabase, openPostgresRuntime, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { PostgresVault } from "../../src/hub-store/vault.ts";
import { Vault, exportVaultToV1Sqlite, openVaultV1, sealVaultV1, vaultFormatStats, vaultKey, type VaultRawRow } from "../../src/vault.ts";
import { clock, KEY, SECRET, vaultStoreCases, type Backend } from "../vault-store-cases.ts";

const skip = process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials";
const env = process.env;
let admin: PostgresDatabase;

before(async () => {
  if (skip) return;
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  assert.ok(runtimeRole, "Set FILEDECK_POSTGRES_RUNTIME_ROLE");
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  try {
    await migrateHubStore(migrator, runtimeRole);
  } finally {
    await migrator.close();
  }
  admin = await openPostgresRuntime(loadPostgresConnection(env));
});
after(async () => {
  if (!skip) await admin.close();
});

/** Each hub opens its own pool through the restricted runtime login, as two pods do. */
const postgresBackend: Backend = {
  name: "postgres",
  async fresh() {
    await admin.query("DELETE FROM filedeck.vault_entries");
    return {
      async open(o = {}) {
        return new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: o.secret ?? KEY, ...o });
      },
      async rawBlobs() {
        const { rows } = await admin.query<{ id: string; blob: Buffer }>("SELECT id, blob FROM filedeck.vault_entries");
        return new Map(rows.map((r) => [r.id, Buffer.from(r.blob)]));
      },
      async cleanup() {
        await admin.query("DELETE FROM filedeck.vault_entries");
      },
    };
  },
};


if (!skip) vaultStoreCases(postgresBackend);

// The manifest of a transfer: every field of every row, the ciphertext bytes included.
const manifest = (rows: VaultRawRow[]) => rows.map((r) => ({ ...r, blob: r.blob.toString("hex") }));

test("a row copied from SQLite to Postgres and back keeps its id and ciphertext and decrypts", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-copy-"));
  const { c, now } = clock();
  const file = path.join(dir, "vault.sqlite");
  const sqlite = new Vault({ file, secret: KEY, now });
  const store = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: KEY, now });
  try {
    await admin.query("DELETE FROM filedeck.vault_entries");
    sqlite.put("n", "/a.zip", "pw-a", { owner: "virt:a", remember: true, fid: "1:2:3" });
    sqlite.put("n", "/dir", "pw-dir", { scope: "folder" });
    sqlite.put("m", "/ünï/b.zip", "pw-ü");
    c.t += 7 * 60_000;
    sqlite.get("n", "/a.zip", undefined, true, "virt:a");
    const source = sqlite.rows();
    assert.equal(source.length, 3);

    for (const r of source) {
      await admin.query(
        "INSERT INTO filedeck.vault_entries (id, node, scope, path, fid, owner, remembered, created, last_used, blob) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [r.id, r.node, r.scope, r.path, r.fid, r.owner, r.remembered, r.created, r.lastUsed, r.blob],
      );
    }
    assert.deepEqual(manifest(await store.rows()), manifest(source), "the destination equals the source manifest");
    assert.equal((await store.get("n", "/a.zip", undefined, false, "virt:a"))?.password, "pw-a");
    assert.equal((await store.get("n", "/dir/x.zip", undefined, false))?.password, "pw-dir");
    assert.equal((await store.get("m", "/ünï/b.zip", undefined, false))?.password, "pw-ü");

    // and back: a new SQLite file gets the Postgres rows unchanged
    const back = path.join(dir, "back.sqlite");
    new Vault({ file: back, secret: KEY, now }).close();
    const db = new DatabaseSync(back);
    for (const r of await store.rows()) {
      db.prepare("INSERT INTO entries (id, node, scope, path, fid, owner, remembered, created, last_used, blob) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(r.id, r.node, r.scope, r.path, r.fid, r.owner, r.remembered ? 1 : 0, r.created, r.lastUsed, r.blob);
    }
    db.close();
    const reopened = new Vault({ file: back, secret: KEY, now });
    assert.deepEqual(manifest(reopened.rows()), manifest(source));
    assert.equal(reopened.get("n", "/a.zip", undefined, false, "virt:a")?.password, "pw-a");
    reopened.close();

    // a changed field or ciphertext shows in the manifest
    await admin.query("UPDATE filedeck.vault_entries SET path = '/moved.zip' WHERE node = 'm'");
    assert.notDeepEqual(manifest(await store.rows()), manifest(source));
  } finally {
    await store.close();
    sqlite.close();
    await admin.query("DELETE FROM filedeck.vault_entries");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a row whose id or metadata changed no longer decrypts (v2 AAD binds id, owner, node, scope and path)", { skip }, async () => {
  const { now } = clock();
  const store = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: KEY, now });
  try {
    const cases: { label: string; sql: string; node: string; path: string; owner?: string }[] = [
      { label: "id", sql: "UPDATE filedeck.vault_entries SET id = 'other-id' WHERE id = $1", node: "n", path: "/a.zip", owner: "virt:a" },
      { label: "owner", sql: "UPDATE filedeck.vault_entries SET owner = 'virt:other' WHERE id = $1", node: "n", path: "/a.zip", owner: "virt:other" },
      { label: "node", sql: "UPDATE filedeck.vault_entries SET node = 'other-node' WHERE id = $1", node: "other-node", path: "/a.zip", owner: "virt:a" },
      { label: "scope", sql: "UPDATE filedeck.vault_entries SET scope = 'folder' WHERE id = $1", node: "n", path: "/a.zip/child", owner: "virt:a" },
      { label: "path", sql: "UPDATE filedeck.vault_entries SET path = '/moved.zip' WHERE id = $1", node: "n", path: "/moved.zip", owner: "virt:a" },
    ];
    for (const tc of cases) {
      await admin.query("DELETE FROM filedeck.vault_entries");
      const e = await store.put("n", "/a.zip", SECRET, { owner: "virt:a" });
      await admin.query(tc.sql, [e.id]);
      assert.equal(await store.get(tc.node, tc.path, undefined, false, tc.owner), undefined, `tampered ${tc.label} must not decrypt`);
      assert.equal((await store.rows()).length, 1, `the damaged ${tc.label} row is kept, only hidden`);
    }
  } finally {
    await store.close();
    await admin.query("DELETE FROM filedeck.vault_entries");
  }
});

test("postgres v1 backward compat, upgradeToV2, downgradeToV1, and verified reverse export to SQLite v1", { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-pg-mig-"));
  const { now } = clock();
  const key = vaultKey(Buffer.from(KEY));
  const store = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: KEY, now });
  try {
    await admin.query("DELETE FROM filedeck.vault_entries");
    await store.put("n", "/v2.zip", "pw-v2", { owner: "virt:a", remember: true });
    await admin.query(
      "INSERT INTO filedeck.vault_entries (id, node, scope, path, fid, owner, remembered, created, last_used, blob) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
      ["pg-v1-id", "n", "file", "/v1.zip", null, "virt:a", true, now(), now(), sealVaultV1(key, "pg-v1-id", "pw-v1")],
    );
    assert.deepEqual(vaultFormatStats(await store.rows()), { total: 2, v1: 1, v2: 1 });
    assert.equal((await store.get("n", "/v1.zip", undefined, false, "virt:a"))?.password, "pw-v1");
    assert.equal((await store.get("n", "/v2.zip", undefined, false, "virt:a"))?.password, "pw-v2");

    assert.deepEqual(await store.upgradeToV2(), { upgraded: 1, alreadyV2: 1, skipped: 0 });
    assert.deepEqual(vaultFormatStats(await store.rows()), { total: 2, v1: 0, v2: 2 });

    // Verified reverse migration from Postgres v2 to a fresh SQLite v1 file
    const dest = path.join(dir, "pg-back-to-v1.sqlite");
    const summary = exportVaultToV1Sqlite(await store.rows(), dest, KEY);
    assert.deepEqual(summary, { exported: 2, downgradedFromV2: 2, keptV1: 0 });
    const sqlite = new Vault({ file: dest, secret: KEY, now });
    assert.deepEqual(vaultFormatStats(sqlite.rows()), { total: 2, v1: 2, v2: 0 });
    assert.equal(sqlite.get("n", "/v1.zip", undefined, false, "virt:a")?.password, "pw-v1");
    assert.equal(sqlite.get("n", "/v2.zip", undefined, false, "virt:a")?.password, "pw-v2");
    sqlite.close();

    // In-place Postgres downgrade back to v1
    assert.deepEqual(await store.downgradeToV1(), { downgraded: 2, alreadyV1: 0, skipped: 0 });
    assert.deepEqual(vaultFormatStats(await store.rows()), { total: 2, v1: 2, v2: 0 });
    for (const r of await store.rows()) {
      assert.ok(openVaultV1(key, r.id, r.blob) !== undefined);
    }
  } finally {
    await store.close();
    await admin.query("DELETE FROM filedeck.vault_entries");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("two hubs with two keys: the wrong-key hub reads absent and the row survives for the right-key hub", { skip }, async () => {
  const { now } = clock();
  const warnings: string[] = [];
  const good = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: KEY, now });
  const bad = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: "a-different-vault-key-of-length", now, warn: (l) => warnings.push(l) });
  try {
    await admin.query("DELETE FROM filedeck.vault_entries");
    for (let i = 0; i < 5; i++) await good.put("n", `/f${i}.zip`, `pw-${i}`, { remember: i === 0 });
    for (let i = 0; i < 5; i++) assert.equal(await bad.get("n", `/f${i}.zip`), undefined, "the wrong key reads absent");
    assert.equal((await good.rows()).length, 5, "no row was removed");
    for (let i = 0; i < 5; i++) assert.equal((await good.get("n", `/f${i}.zip`, undefined, false))?.password, `pw-${i}`);
    assert.equal(warnings.length, 1, "one warning, after more than three rows failed");
    assert.doesNotMatch(warnings[0]!, /pw-|a-different|f\d\.zip/);
    await bad.get("n", "/f0.zip");
    assert.equal(warnings.length, 1, "the warning is not repeated");
  } finally {
    await good.close();
    await bad.close();
    await admin.query("DELETE FROM filedeck.vault_entries");
  }
});

test("the runtime login cannot truncate or alter the vault table", { skip }, async () => {
  await assert.rejects(admin.query("TRUNCATE filedeck.vault_entries"), { code: "42501" });
  await assert.rejects(admin.query("ALTER TABLE filedeck.vault_entries DROP COLUMN blob"), { code: "42501" });
});

test("a database error from the vault never shows the path, the password or the connection", { skip }, async () => {
  const store = new PostgresVault(await openPostgresRuntime(loadPostgresConnection(env)), { secret: KEY });
  try {
    // a NUL byte is not valid in Postgres text: the database refuses the statement
    const bad = await store.put("n", "/leak-marker\0", "pw-marker").then(() => undefined, (e: unknown) => e as Error);
    assert.ok(bad, "the database refused the value");
    const text = [String(bad), JSON.stringify(bad, Object.getOwnPropertyNames(bad))].join("\n");
    assert.doesNotMatch(text, /leak-marker|pw-marker|postgres(ql)?:\/\/|filedeck_runtime|127\.0\.0\.1|@/);
    assert.equal(bad.message, "FileDeck Postgres operation failed");
  } finally {
    await store.close();
  }
});
