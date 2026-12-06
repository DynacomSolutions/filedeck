import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { AuthDb, Accounts } from "../src/auth/store.ts";
import { Sessions } from "../src/auth/sessions.ts";
import { SourceGrants } from "../src/auth/source-grants.ts";
import { TailnetLinks } from "../src/auth/tailnet-links.ts";
import { loadPostgresConnection } from "../src/config.ts";
import { DiskHistoryStore } from "../src/disk-history.ts";
import { DAY } from "../src/disk-history-types.ts";
import { confirmDrained, placeFile, runTransfer, safeError, TransferError, type TransferIo } from "../src/hub-store-transfer.ts";
import { transferMappings } from "../src/hub-store-transfer-mappings.ts";
import { sqliteShareTokens } from "../src/hub-store/sharing.ts";
import { migrateHubStore } from "../src/hub-store/migrate.ts";
import { createPostgresDatabase, type PostgresDatabase } from "../src/hub-store/postgres.ts";
import { sqliteWriteFence } from "../src/readonly.ts";
import { JobStore } from "../src/job-store.ts";
import { PushStore } from "../src/push/store.ts";
import { Vault } from "../src/vault.ts";

const VAULT_KEY = "fixture-vault-key-0123456789abcdef";
// None of these may appear in any output of the tool or in a manifest.
const PLAINTEXT = ["vault-plain-alpha-71c4", "vault-plain-beta-9e02", "vault-plain-gamma-b83d", "vault-plain-delta-4a55"];
const PASSWORD_HASH = "scrypt$16384$8$1$c2VjcmV0c2FsdA==$c2VjcmV0aGFzaGZpeHR1cmU=";
const SSH_KEY = "ssh-ed25519 AAAAfixturekeysecret";
const SESSION_ONE = "session-cookie-hash-secret-1";
const SESSION_TWO = "session-cookie-hash-secret-2";
const VAPID_PRIVATE = "vapid-private-fixture-secret";
const PUSH_AUTH = "push-auth-fixture-secret";
const PUSH_P256DH = "push-p256dh-fixture-secret";
const PUSH_ENDPOINT = "https://push.example.test/endpoint-secret-token";
const TAILNET_LOGIN = "tailnet-login-secret@example.test";
const SECRETS = [
  ...PLAINTEXT, VAULT_KEY, PASSWORD_HASH, SSH_KEY, SESSION_ONE, SESSION_TWO, VAPID_PRIVATE, PUSH_AUTH, PUSH_P256DH, PUSH_ENDPOINT, TAILNET_LOGIN,
];

const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fd-transfer-"));

interface Fixture {
  dir: string;
  fence: string;
  files: Record<string, string>;
  counts: Record<string, number>;
}

/** Real stores create the SQLite schemas, so a drift in a store DDL shows here. Raw SQL adds the rows. */
function fixture(): Fixture {
  const dir = temp();
  const file = (name: string) => path.join(dir, name);

  const vault = new Vault({ file: file("vault.sqlite"), secret: VAULT_KEY });
  vault.put("node-a", "/docs/one.pdf", PLAINTEXT[0]!, { remember: true, fid: "dev1:ino1:5" });
  vault.put("node-a", "/docs", PLAINTEXT[1]!, { scope: "folder", owner: "alice" });
  vault.put("node-b", "/srv/two.zip", PLAINTEXT[2]!, { owner: "bob", fid: "dev2:ino9:12" });
  vault.put("node-b", "/x/ünï.txt", PLAINTEXT[3]!, {});
  vault.close();

  const auth = new AuthDb(file("auth.sqlite"));
  const accounts = new Accounts(auth);
  new Sessions(auth, accounts, { idleMs: 1e9, maxMs: 1e9 });
  new SourceGrants(auth);
  new TailnetLinks(auth);
  const tokens = sqliteShareTokens(auth.db);
  assert.ok(tokens);
  const db = auth.db;
  const run = (sql: string, ...args: (string | number | bigint | Uint8Array | null)[]) => db.prepare(sql).run(...args);
  run("INSERT INTO accounts (name, password_hash, admin, epoch, nodes) VALUES (?, ?, 1, 2, '{}')", "alice", PASSWORD_HASH);
  run("INSERT INTO accounts (name, password_hash, admin, epoch, nodes) VALUES (?, NULL, 0, 0, ?)", "bob", '{"node-a":{"write":true}}');
  run("INSERT INTO account_keys (name, public_key) VALUES (?, ?)", "alice", SSH_KEY);
  run("INSERT INTO sys_users (name, epoch) VALUES ('root', 3)");
  run("INSERT INTO retired_accounts (name, epoch) VALUES ('carol', 5)");
  run("INSERT INTO hub_flags (name, value) VALUES ('bootstrap_used', '2026-12-06T00:00:00.000Z')");
  run("INSERT INTO source_grants (source, kind, name, write) VALUES ('nas', 'virt', 'bob', 1)");
  run("INSERT INTO source_grants (source, kind, name, write) VALUES ('nas', 'sys', 'daemon', 0)");
  run("INSERT INTO tailnet_links (subject, kind, account_kind, name, created) VALUES (?, 'login', 'virt', 'bob', 1700000000000)", TAILNET_LOGIN);
  run("INSERT INTO sessions (id, kind, name, created, last_used, epoch) VALUES (?, 'virt', 'alice', 1700000000000, 1700000100000, 2)", SESSION_ONE);
  run(`INSERT INTO sessions (id, kind, name, created, last_used, epoch, as_root_until, address, method, tailnet_subject, tailnet_login, tailnet_node, tailnet_source, tailnet_device)
       VALUES (?, 'sys', 'root', 1700000000000, 1700000200000, 3, 1700000900000, '2001:db8::1', 'tailscale', 'sub', ?, 'n1', 'src', 'dev')`, SESSION_TWO, TAILNET_LOGIN);
  run("INSERT INTO share_tokens (id, digest, kind, name, epoch, label, node, expiresAt) VALUES ('token-id-1', ?, 'virt', 'alice', 2, 'label one', NULL, 1800000000000)", Buffer.alloc(32, 7));
  run("INSERT INTO share_tokens (id, digest, kind, name, epoch, label, node, expiresAt) VALUES ('token-id-2', ?, 'sys', 'root', 3, 'label two', 'node-a', 1800000000001)", Buffer.alloc(32, 9));
  const hubId = (db.prepare("SELECT hub_id FROM meta").get() as { hub_id: string }).hub_id;
  assert.match(hubId, /^[0-9a-f]{32}$/);
  auth.close();

  const history = new DiskHistoryStore(file("disk-history.sqlite"), { intervalMs: 300_000, retentionMs: 90 * DAY, highPercent: 85, clearPercent: 80 });
  history.close();
  const hdb = new DatabaseSync(file("disk-history.sqlite"));
  hdb.exec(`
    INSERT INTO disk_cycle (id, time) VALUES (1, 1700000300000);
    INSERT INTO disk_fs (id, node, mountpoint, device, seen, aliases, time, total, used, free, high) VALUES
      (1, 'node-a', '/data', '/dev/sda1', 1700000300000, '[{"mountpoint":"/mnt/data","device":"/dev/sda1"}]', 1700000300000, 1000, 400, 600, 0),
      (2, 'node-a', '/bulk', '/dev/sdb1', 1700000300000, '[]', NULL, NULL, NULL, NULL, NULL),
      (5, 'node-b', '/', '/dev/"disk"', 1700000300000, '[]', 1700000300000, 9007199254740991, 9007199254740990, 1, 1);
    INSERT INTO disk_sample (fs, time, total, used, free, high) VALUES (1, 1700000000000, 1000, 390, 610, 0), (1, 1700000300000, 1000, 400, 600, 0), (5, 1700000300000, 100, 99, 1, 1);
    INSERT INTO disk_hour (fs, hour, time, total, used, free, high) VALUES (1, 472222, 1700000000000, 1000, 390, 610, 0), (5, 472222, 1700000300000, 100, 99, 1, 1);
  `);
  hdb.close();

  const jobs = new JobStore(file("jobs.sqlite"));
  jobs.close();
  const jdb = new DatabaseSync(file("jobs.sqlite"));
  jdb.exec(`
    INSERT INTO jobs (id, scope, kind, title, params, view, state, owner, beat, cancel, created_at, finished_at, seen_at, user) VALUES
      ('job-1', 'alice', 'copy', 'Copy ünï', '{"src":"/a"}', '{"pct":50}', 'running', 'hub-1', 1700000000500, 0, 1700000000000, NULL, 1700000000400, 'alice'),
      ('job-2', 'bob', 'size', 'Size', NULL, '{}', 'done', 'hub-1', 1700000000900, 1, 1700000000100, 1700000000800, 0, NULL);
  `);
  jdb.close();

  const push = new PushStore(file("push.sqlite"));
  push.close();
  const pdb = new DatabaseSync(file("push.sqlite"));
  pdb.prepare("INSERT INTO vapid (id, public, private) VALUES (1, 'vapid-public-fixture', ?)").run(VAPID_PRIVATE);
  pdb.prepare("INSERT INTO subs (endpoint, p256dh, auth, owner, session, until, created) VALUES (?, ?, ?, 'alice', ?, NULL, 1700000000000)")
    .run(PUSH_ENDPOINT, PUSH_P256DH, PUSH_AUTH, SESSION_ONE);
  pdb.prepare("INSERT INTO subs (endpoint, p256dh, auth, owner, session, until, created) VALUES (?, 'p', 'a', 'bob', NULL, 1700000500000, 1700000000001)")
    .run("https://push.example.test/second");
  pdb.exec("INSERT INTO sent (key, at) VALUES ('evt:1', 1700000000000), ('evt:2', 1700000000001)");
  pdb.close();

  const fence = path.join(dir, "fence");
  fs.writeFileSync(fence, "fenced\n");
  return {
    dir, fence,
    files: Object.fromEntries(transferMappings.map((m) => [m.store, file(m.file)])),
    counts: { "vault.entries": 4, "auth.accounts": 2, "history.disk_fs": 3, "jobs.jobs": 2, "push.subs": 2, "push.sent": 2 },
  };
}

const sourceFiles = (f: Fixture) => Object.values(f.files);
const hashes = (f: Fixture) => Object.fromEntries(sourceFiles(f).map((file) => [file, sha(file)]));
const sidecars = (dir: string) => fs.readdirSync(dir).filter((n) => /\.sqlite-(?:wal|shm|journal)$/.test(n));

interface Result { code: number; lines: string[]; text: string }

async function transfer(args: string[], io: Partial<TransferIo> & { env?: NodeJS.ProcessEnv }): Promise<Result> {
  const lines: string[] = [];
  const code = await runTransfer(args, { env: {}, out: (line) => lines.push(line), ...io });
  return { code, lines, text: lines.join("\n") };
}

function assertNoSecrets(...texts: string[]) {
  for (const text of texts) for (const secret of SECRETS) assert.ok(!text.includes(secret), "a secret reached the output");
}

/* ------------------------------------------------------------ no Postgres */

test("manifest: reads the fenced fixture, records counts and checksums, never prints a secret", async () => {
  const f = fixture();
  try {
    const before = hashes(f);
    const manifest = path.join(f.dir, "out", "source.json");
    const r = await transfer(["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest], { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /table vault\.entries rows=4 checksum=[0-9a-f]{16}/);
    assert.match(r.text, /decryption source checked=4 failed=0 ok/);
    const parsed = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.deepEqual(parsed.stores, ["vault", "auth", "history", "jobs", "push"]);
    for (const [name, count] of Object.entries(f.counts)) assert.equal(parsed.tables[name].count, count, name);
    assert.equal(Object.keys(parsed.tables["vault.entries"].rows).length, 4);
    assert.equal(fs.statSync(manifest).mode & 0o777, 0o600);
    assertNoSecrets(r.text, fs.readFileSync(manifest, "utf8"));
    // Same source and same manifest again: nothing changes.
    const again = await transfer(["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest], { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
    assert.equal(again.code, 0);
    assert.match(again.text, /manifest unchanged/);
    assert.deepEqual(hashes(f), before, "the source files must not change");
    assert.deepEqual(sidecars(f.dir), [], "no SQLite sidecar may appear next to the source");
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("manifest: a wrong vault key fails decryption (exit 1) and a missing key is a usage error (exit 2)", async () => {
  const f = fixture();
  try {
    const args = ["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", path.join(f.dir, "m.json")];
    const wrong = await transfer(args, { env: { FILEDECK_VAULT_KEY: "another-vault-key-0123456789abcdef" } });
    assert.equal(wrong.code, 1);
    assert.match(wrong.text, /decryption source checked=4 failed=4 FAILED/);
    const missing = await transfer(args, { env: {} });
    assert.equal(missing.code, 2);
    assert.match(missing.text, /FILEDECK_VAULT_KEY/);
    assertNoSecrets(wrong.text, missing.text);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("fence: refuses an unpublished fence, a live writer, WAL frames and a hot journal, and never writes to the source", async () => {
  const f = fixture();
  try {
    const before = hashes(f);
    const args = ["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", path.join(f.dir, "m.json")];
    const io = { env: { FILEDECK_VAULT_KEY: VAULT_KEY } };

    fs.writeFileSync(f.fence, "sqlite-writable\n");
    let r = await transfer(args, io);
    assert.equal(r.code, 2, "writable fence");
    assert.match(r.text, /fence is not published/);

    fs.writeFileSync(f.fence, "garbage\n");
    assert.equal((await transfer(args, io)).code, 2, "unknown fence state");
    fs.rmSync(f.fence);
    assert.equal((await transfer(args, io)).code, 2, "missing fence file");

    // A writer registered while the fence allowed writes keeps the writer lock after the fence moves.
    fs.writeFileSync(f.fence, "sqlite-writable\n");
    const release = sqliteWriteFence(f.fence).admission.registerWriter();
    fs.writeFileSync(f.fence, "fenced\n");
    r = await transfer(args, io);
    assert.equal(r.code, 2, "active writer");
    release();

    fs.writeFileSync(`${f.files.vault}-wal`, Buffer.alloc(4096, 1));
    r = await transfer(args, io);
    assert.equal(r.code, 2, "WAL frames");
    fs.rmSync(`${f.files.vault}-wal`);

    fs.writeFileSync(`${f.files.auth}-journal`, Buffer.concat([Buffer.from("d9d505f920a163d7", "hex"), Buffer.alloc(512)]));
    r = await transfer(args, io);
    assert.equal(r.code, 2, "hot journal");
    fs.rmSync(`${f.files.auth}-journal`);

    // Fenced and quiet again: the tool runs.
    r = await transfer(args, io);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(hashes(f), before);
    assertNoSecrets(r.text);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("usage: unknown commands and missing options exit 2 with fixed text", async () => {
  assert.equal((await transfer(["nonsense"], {})).code, 2);
  assert.equal((await transfer(["manifest"], {})).code, 2);
  assert.equal((await transfer(["manifest", "--bogus"], {})).code, 2);
  assert.equal((await transfer(["verify", "--manifest", "/nonexistent/manifest.json"], {})).code, 2);
  assert.equal((await transfer(["--help"], {})).code, 0);
});

test("errors are sanitised: only fixed text and codes reach the output", () => {
  const leaky = Object.assign(new Error('duplicate key value violates constraint: Key (id)=(vault-plain-alpha-71c4) already exists'), { code: "23505" });
  const text = safeError(leaky);
  assert.ok(!text.includes("vault-plain"));
  assert.match(text, /^Unexpected Error \(23505\)$/);
  assert.equal(safeError(new TransferError("fixed text")), "fixed text");
  const pg = Object.assign(new Error("FileDeck Postgres operation failed"), { code: "23505" });
  assert.equal(safeError(pg), "Postgres operation failed (SQLSTATE 23505)");
});

test("mappings: every table is registered once with a key, and its columns exist in the Postgres schema", () => {
  const names = new Set<string>();
  for (const mapping of transferMappings) {
    for (const table of mapping.tables) {
      assert.ok(!names.has(table.name), `duplicate ${table.name}`);
      names.add(table.name);
      assert.ok(table.name.startsWith(`${mapping.store}.`));
      for (const key of table.key) assert.ok(table.columns.some((c) => c.pg === key), `${table.name} key ${key}`);
    }
  }
});

/* --------------------------------------------------------------- Postgres */

interface Provision {
  io: Pick<TransferIo, "env" | "postgres">;
  /** A migrator connection for test setup and for corrupting rows. */
  admin: PostgresDatabase;
  cleanup(): Promise<void>;
}

// A scratch module can supply another PostgreSQL 17 compatible database for local runs. CI uses real PostgreSQL.
const adapter = process.env.FILEDECK_TEST_TRANSFER_ADAPTER;
const postgresReason = adapter || (process.env.FILEDECK_TEST_POSTGRES === "1" && process.env.FILEDECK_POSTGRES_TEST_ADMIN_URL &&
  process.env.FILEDECK_POSTGRES_MIGRATOR_URL && process.env.FILEDECK_POSTGRES_URL)
  ? false : "Set FILEDECK_TEST_POSTGRES=1 and supply the Postgres test credentials";

/** Each test gets its own database, so tests never touch the tables of the integration suite. */
async function provision(): Promise<Provision> {
  if (adapter) return (await import(adapter)).create() as Promise<Provision>;
  const base = process.env;
  const name = `filedeck_transfer_${randomBytes(6).toString("hex")}`;
  const withDatabase = (url: string) => {
    const u = new URL(url);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const env = {
    ...base,
    FILEDECK_POSTGRES_MIGRATOR_URL: withDatabase(base.FILEDECK_POSTGRES_MIGRATOR_URL!),
    FILEDECK_POSTGRES_URL: withDatabase(base.FILEDECK_POSTGRES_URL!),
  };
  const administrator = createPostgresDatabase(loadPostgresConnection(base, "FILEDECK_POSTGRES_TEST_ADMIN_URL"));
  await administrator.query(`CREATE DATABASE "${name}" OWNER filedeck_migrator`);
  const admin = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  await migrateHubStore(admin, base.FILEDECK_POSTGRES_RUNTIME_ROLE!);
  return {
    io: { env },
    admin,
    async cleanup() {
      await admin.close();
      await administrator.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await administrator.close();
    },
  };
}

async function withDatabase(run: (pg: Provision, f: Fixture) => Promise<void>) {
  const f = fixture();
  const pg = await provision();
  try {
    await run(pg, f);
  } finally {
    await pg.cleanup();
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
}

const count = async (pg: Provision, table: string) =>
  Number((await pg.admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM filedeck.${table}`)).rows[0]!.n);

const importArgs = (f: Fixture, manifest = path.join(f.dir, "out", "source.json")) =>
  ["import", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest];

const sqliteRows = (file: string, sql: string) => {
  // Immutable, so reading a WAL-mode source creates no sidecar next to it.
  const url = pathToFileURL(file);
  url.searchParams.set("immutable", "1");
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};

test("round trip: SQLite to Postgres to SQLite keeps vault ciphertext byte for byte and the manifests equal", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const env = { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY };
    const io = { ...pg.io, env };
    const before = hashes(f);
    const out: string[] = [];

    const imported = await transfer(importArgs(f), io);
    out.push(imported.text);
    assert.equal(imported.code, 0, imported.text);
    assert.match(imported.text, /result: verified/);
    assert.match(imported.text, /decryption postgres checked=4 failed=0 ok/);
    assert.equal(await count(pg, "vault_entries"), 4);
    assert.equal(await count(pg, "hub_identity"), 1);
    assert.equal(await count(pg, "sessions"), 2);
    assert.equal(await count(pg, "sharing_tokens"), 2);
    assert.equal(await count(pg, "disk_sample"), 3);
    assert.equal(await count(pg, "push_sent"), 2);
    // The identity sequence moves past the largest imported disk_fs id (5).
    const next = await pg.admin.query<{ id: string }>("SELECT nextval('filedeck.disk_fs_id_seq')::text AS id");
    assert.ok(BigInt(next.rows[0]!.id) > 5n);

    // A repeat makes no duplicates and reports no diff.
    const again = await transfer(importArgs(f), io);
    out.push(again.text);
    assert.equal(again.code, 0, again.text);
    assert.match(again.text, /resumed: already imported per ledger/);
    assert.equal(await count(pg, "vault_entries"), 4);
    // Without the ledger the rows are skipped one by one.
    fs.rmSync(path.join(f.dir, "out", "source.json.ledger"));
    const noLedger = await transfer(importArgs(f), io);
    out.push(noLedger.text);
    assert.equal(noLedger.code, 0, noLedger.text);
    assert.match(noLedger.text, /table vault\.entries imported inserted=0/);
    assert.ok(!/MISMATCH/.test(noLedger.text));

    const verified = await transfer(["verify", "--manifest", path.join(f.dir, "out", "source.json")], io);
    out.push(verified.text);
    assert.equal(verified.code, 0, verified.text);

    // Reverse export, then verify the files against both manifests.
    const exportDir = temp();
    try {
      const exported = await transfer(["export", "--out-dir", exportDir, "--manifest-out", path.join(exportDir, "export.json"),
        "--compare", path.join(f.dir, "out", "source.json"), "--expect-unchanged"], io);
      out.push(exported.text);
      assert.equal(exported.code, 0, exported.text);
      assert.match(exported.text, /forward comparison: identical/);
      assert.deepEqual(fs.readdirSync(exportDir).sort(), ["auth.sqlite", "disk-history.sqlite", "export.json", "jobs.sqlite", "push.sqlite", "vault.sqlite"]);

      const forward = JSON.parse(fs.readFileSync(path.join(f.dir, "out", "source.json"), "utf8"));
      const reverse = JSON.parse(fs.readFileSync(path.join(exportDir, "export.json"), "utf8"));
      assert.deepEqual(reverse.tables, forward.tables, "canonical checksums and row counts match in both directions");
      assert.equal(reverse.origin, "postgres");

      const original = sqliteRows(f.files.vault!, "SELECT id, node, scope, path, fid, owner, remembered, created, last_used, hex(blob) AS blob FROM entries ORDER BY id");
      const copy = sqliteRows(path.join(exportDir, "vault.sqlite"), "SELECT id, node, scope, path, fid, owner, remembered, created, last_used, hex(blob) AS blob FROM entries ORDER BY id");
      assert.deepEqual(copy, original, "vault rows and ciphertext are byte-identical");

      // The exported schemas match what the stores create.
      for (const [store, file] of Object.entries(f.files)) {
        for (const table of transferMappings.find((m) => m.store === store)!.tables) {
          const info = (target: string) => sqliteRows(target, `PRAGMA table_info("${table.sqlite}")`)
            .map((c) => { const { cid: _cid, ...rest } = c as Record<string, unknown>; return rest; })
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
          assert.deepEqual(info(path.join(exportDir, path.basename(file!))), info(file!), table.name);
        }
      }

      const files = await transfer(["verify-files", "--dir", exportDir, "--manifest", path.join(exportDir, "export.json")], io);
      out.push(files.text);
      assert.equal(files.code, 0, files.text);
      assert.match(files.text, /integrity vault ok/);
      const forwardFiles = await transfer(["verify-files", "--dir", exportDir, "--manifest", path.join(f.dir, "out", "source.json")], io);
      assert.equal(forwardFiles.code, 0, forwardFiles.text);

      // A repeat export is a no-op. A different existing file is never replaced.
      const repeat = await transfer(["export", "--out-dir", exportDir, "--manifest-out", path.join(exportDir, "export.json")], io);
      out.push(repeat.text);
      assert.equal(repeat.code, 0, repeat.text);
      assert.match(repeat.text, /file vault unchanged/);
      assert.deepEqual(fs.readdirSync(exportDir).filter((n) => n.endsWith(".partial")), []);
      await pg.admin.query("UPDATE filedeck.hub_flags SET value = 'changed' WHERE name = 'bootstrap_used'");
      const refused = await transfer(["export", "--out-dir", exportDir, "--manifest-out", path.join(exportDir, "export2.json")], io);
      out.push(refused.text);
      assert.equal(refused.code, 2);
      assert.match(refused.text, /Refusing to replace/);
      const diverged = await transfer(["export", "--out-dir", temp(), "--manifest-out", path.join(exportDir, "export3.json"),
        "--compare", path.join(f.dir, "out", "source.json"), "--expect-unchanged"], io);
      out.push(diverged.text);
      assert.equal(diverged.code, 1, "an expected-unchanged export fails when Postgres has changed");
    } finally {
      fs.rmSync(exportDir, { recursive: true, force: true });
    }
    assert.deepEqual(hashes(f), before, "the source files never change");
    assert.deepEqual(sidecars(f.dir), []);
    assertNoSecrets(...out, fs.readFileSync(path.join(f.dir, "out", "source.json"), "utf8"));
  });
});

test("dry run writes nothing: no rows, no manifest, no ledger", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    const manifest = path.join(f.dir, "out", "source.json");
    const r = await transfer([...importArgs(f), "--dry-run"], io);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /table vault\.entries would import rows=4 existing=0 conflicts=0 unexpected=0/);
    assert.match(r.text, /dry run: nothing was written/);
    assert.equal(await count(pg, "vault_entries"), 0);
    assert.equal(fs.existsSync(manifest), false);
    assert.equal(fs.existsSync(`${manifest}.ledger`), false);
    assertNoSecrets(r.text);
  });
});

test("dry run exits with 1 when the target holds a conflicting or unexpected row, and writes nothing", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    assert.equal((await transfer(importArgs(f), io)).code, 0);
    const dry = () => transfer([...importArgs(f), "--dry-run"], io);
    assert.equal((await dry()).code, 0, "a target that equals the source has no conflict");
    await pg.admin.query("UPDATE filedeck.vault_entries SET path = path || '-edited' WHERE id = (SELECT min(id) FROM filedeck.vault_entries)");
    let r = await dry();
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /conflicts=1/);
    assert.match(r.text, /dry run: the target holds conflicting or unexpected rows. Nothing was written/);
    await pg.admin.query("UPDATE filedeck.vault_entries SET path = regexp_replace(path, '-edited$', '')");
    await pg.admin.query("INSERT INTO filedeck.push_sent (key, at) VALUES ('evt:extra', 5)");
    r = await dry();
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /table push\.sent would import rows=0 existing=2 conflicts=0 unexpected=1/);
  });
});

test("a fence that opens after the first table stops the import before that table is recorded in the ledger", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    const manifest = path.join(f.dir, "out", "source.json");
    let opened = false;
    const r = await transfer(importArgs(f), { ...io, hooks: { afterBatch: (table) => {
      if (table === "vault.entries" && !opened) { opened = true; fs.writeFileSync(f.fence, "sqlite-writable\n"); }
    } } });
    assert.equal(r.code, 2, r.text);
    assert.match(r.text, /fence or a source file changed/);
    assert.equal(fs.existsSync(`${manifest}.ledger`), false, "no table is recorded as done after the fence opened");
    assert.ok(!/result: verified/.test(r.text));
  });
});

test("an -shm file that appears during the import is not a change of the source", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    let changed = false;
    const r = await transfer(importArgs(f), { ...io, hooks: { afterBatch: (table) => {
      if (table === "push.sent" && !changed) { changed = true; fs.writeFileSync(`${f.files.auth}-shm`, "x"); }
    } } });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /result: verified/);
  });
});

test("a corrupt target row fails verification with exit 1 and a sanitised message", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    const manifest = path.join(f.dir, "out", "source.json");
    assert.equal((await transfer(importArgs(f), io)).code, 0);
    const verify = () => transfer(["verify", "--manifest", manifest], io);
    assert.equal((await verify()).code, 0);
    const out: string[] = [];

    // A changed metadata field.
    await pg.admin.query("UPDATE filedeck.vault_entries SET path = path || '-edited' WHERE id = (SELECT min(id) FROM filedeck.vault_entries)");
    let r = await verify();
    out.push(r.text);
    assert.equal(r.code, 1);
    assert.match(r.text, /table vault\.entries expected=4 actual=4 checksum=[0-9a-f]{16} missing=0 extra=0 changed=1 MISMATCH/);
    assert.match(r.text, /result: MISMATCH/);
    await pg.admin.query("UPDATE filedeck.vault_entries SET path = regexp_replace(path, '-edited$', '')");
    assert.equal((await verify()).code, 0);

    // Ciphertext with a flipped byte: the row differs and decryption fails.
    await pg.admin.query("UPDATE filedeck.vault_entries SET blob = set_byte(blob, 40, get_byte(blob, 40) # 255) WHERE id = (SELECT min(id) FROM filedeck.vault_entries)");
    r = await verify();
    out.push(r.text);
    assert.equal(r.code, 1);
    assert.match(r.text, /changed=1 MISMATCH/);
    assert.match(r.text, /decryption postgres checked=4 failed=1 FAILED/);

    // A missing and an extra row.
    await pg.admin.query("DELETE FROM filedeck.push_sent WHERE key = 'evt:1'");
    await pg.admin.query("INSERT INTO filedeck.push_sent (key, at) VALUES ('evt:extra', 5)");
    r = await verify();
    out.push(r.text);
    assert.equal(r.code, 1);
    assert.match(r.text, /table push\.sent expected=2 actual=2 checksum=[0-9a-f]{16} missing=1 extra=1 changed=0 MISMATCH/);
    assertNoSecrets(...out);
  });
});

test("import refuses a source whose vault rows do not decrypt, and a source that differs from the manifest", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const out: string[] = [];
    let r = await transfer(importArgs(f), { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: "another-vault-key-0123456789abcdef" } });
    out.push(r.text);
    assert.equal(r.code, 1);
    assert.match(r.text, /import refused: source vault rows fail decryption/);
    assert.equal(await count(pg, "vault_entries"), 0);
    assert.equal(await count(pg, "accounts"), 0);

    r = await transfer(importArgs(f), { ...pg.io, env: { ...pg.io.env } });
    out.push(r.text);
    assert.equal(r.code, 2);
    assert.match(r.text, /FILEDECK_VAULT_KEY/);

    // A manifest recorded from another source stops the import before any write.
    const other = fixture();
    try {
      const recorded = path.join(f.dir, "out", "other.json");
      const m = await transfer(["manifest", "--source-dir", other.dir, "--fence-file", other.fence, "--manifest", recorded], { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
      assert.equal(m.code, 0, m.text);
      r = await transfer(importArgs(f, recorded), { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } });
      out.push(r.text);
      assert.equal(r.code, 1);
      assert.match(r.text, /import refused: the source differs from the manifest/);
      assert.equal(await count(pg, "vault_entries"), 0);
    } finally {
      fs.rmSync(other.dir, { recursive: true, force: true });
    }
    assertNoSecrets(...out);
  });
});

test("an interrupted import resumes from the ledger without duplicates", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    const manifest = path.join(f.dir, "out", "source.json");
    const out: string[] = [];
    const failed = await transfer(importArgs(f), {
      ...io,
      hooks: { afterBatch: (table) => { if (table === "auth.accounts") throw new Error("simulated crash vault-plain-alpha-71c4"); } },
    });
    out.push(failed.text);
    assert.equal(failed.code, 2);
    assert.ok(!failed.text.includes("simulated crash"), "the error text is not echoed");
    assert.equal(await count(pg, "vault_entries"), 4);
    assert.equal(await count(pg, "accounts"), 2, "the interrupted table is committed up to the last batch");
    assert.equal(await count(pg, "sessions"), 0, "later tables have not started");
    const ledger = fs.readFileSync(`${manifest}.ledger`, "utf8").trim().split("\n").map((l) => JSON.parse(l).table);
    assert.deepEqual(ledger, ["vault.entries", "auth.meta"]);

    const resumed = await transfer(importArgs(f), io);
    out.push(resumed.text);
    assert.equal(resumed.code, 0, resumed.text);
    assert.match(resumed.text, /table vault\.entries resumed/);
    assert.match(resumed.text, /table auth\.accounts imported inserted=0/);
    assert.match(resumed.text, /table auth\.sessions imported inserted=2/);
    assert.equal(await count(pg, "accounts"), 2);
    assert.equal(await count(pg, "sessions"), 2);

    // A ledger of another manifest is refused.
    fs.writeFileSync(`${manifest}.ledger`, `${JSON.stringify({ manifest: "0".repeat(64), table: "vault.entries" })}\n`);
    const foreign = await transfer(importArgs(f), io);
    out.push(foreign.text);
    assert.equal(foreign.code, 2);
    assert.match(foreign.text, /ledger belongs to another manifest/);
    assertNoSecrets(...out);
  });
});

test("an existing conflicting row stops the import before any write and is never overwritten", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    await pg.admin.query("INSERT INTO filedeck.hub_flags (name, value) VALUES ('bootstrap_used', 'different')");
    const manifest = path.join(f.dir, "out", "source.json");
    const r = await transfer(importArgs(f), io);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /table auth\.hub_flags would import rows=0 existing=0 conflicts=1 unexpected=0/);
    assert.match(r.text, /import refused: the target holds conflicting or unexpected rows. Nothing was written/);
    assert.equal(await count(pg, "vault_entries"), 0, "no table was written");
    assert.equal(await count(pg, "accounts"), 0);
    assert.equal(fs.existsSync(manifest), false, "no manifest");
    assert.equal(fs.existsSync(`${manifest}.ledger`), false, "no ledger");
    assert.equal((await pg.admin.query<{ value: string }>("SELECT value FROM filedeck.hub_flags")).rows[0]!.value, "different");
    // An unexpected extra row refuses too.
    await pg.admin.query("DELETE FROM filedeck.hub_flags");
    await pg.admin.query("INSERT INTO filedeck.push_sent (key, at) VALUES ('evt:extra', 5)");
    const extra = await transfer(importArgs(f), io);
    assert.equal(extra.code, 1, extra.text);
    assert.match(extra.text, /table push\.sent would import rows=2 existing=0 conflicts=0 unexpected=1/);
    assert.equal(await count(pg, "vault_entries"), 0);
    assertNoSecrets(r.text, extra.text);
  });
});

test("a sequence is never lowered by an import", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    assert.equal((await transfer(importArgs(f), io)).code, 0);
    await pg.admin.query("SELECT setval('filedeck.disk_fs_id_seq', 1000, true)");
    // Replay without the ledger: every row exists, so only the sequence step runs again.
    fs.rmSync(path.join(f.dir, "out", "source.json.ledger"));
    const again = await transfer(importArgs(f), io);
    assert.equal(again.code, 0, again.text);
    const next = await pg.admin.query<{ id: string }>("SELECT nextval('filedeck.disk_fs_id_seq')::text AS id");
    assert.equal(next.rows[0]!.id, "1001", "a runtime advance past the imported maximum stays");
  });
});

test("an import fails with exit 2 when the fence, a sidecar or a source file changes during the run", { skip: postgresReason }, async () => {
  for (const [name, change, pattern] of [
    ["a sidecar appears", (f: Fixture) => fs.writeFileSync(`${f.files.vault}-wal`, ""), /fence or a source file changed/],
    ["a journal appears and changes", (f: Fixture) => fs.writeFileSync(`${f.files.auth}-journal`, "x"), /fence or a source file changed/],
    ["the fence opens", (f: Fixture) => fs.writeFileSync(f.fence, "sqlite-writable\n"), /fence or a source file changed/],
    ["a source file changes", (f: Fixture) => fs.appendFileSync(f.files.jobs!, Buffer.alloc(16)), /fence or a source file changed/],
  ] as const) {
    await withDatabase(async (pg, f) => {
      const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
      let changed = false;
      const r = await transfer(importArgs(f), { ...io, hooks: { afterBatch: (table) => {
        if (table === "push.sent" && !changed) { changed = true; change(f); }
      } } });
      assert.equal(r.code, 2, `${name}: ${r.text}`);
      assert.match(r.text, pattern, name);
      assert.ok(!/result: verified/.test(r.text), name);
    });
  }
});

test("a manifest records sidecar presence and a sidecar at fence time is refused or recorded", async () => {
  const f = fixture();
  try {
    const manifest = path.join(f.dir, "out", "source.json");
    // An empty WAL holds no frames, so the fence accepts it. The manifest must record it.
    fs.writeFileSync(`${f.files.vault}-wal`, "");
    const r = await transfer(["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest], { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
    assert.equal(r.code, 0, r.text);
    const files = JSON.parse(fs.readFileSync(manifest, "utf8")).files;
    assert.deepEqual(Object.keys(files.vault.sidecars), ["-wal", "-shm", "-journal"]);
    assert.equal(files.vault.sidecars["-wal"].bytes, 0);
    assert.equal(files.vault.sidecars["-shm"], null);
    assert.equal(files.vault.sidecars["-journal"], null);
    assert.equal(files.auth.sidecars["-wal"], null);
    assert.match(files.vault.sha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a legacy source with absent columns reads the default and a missing required column fails", async () => {
  const f = fixture();
  try {
    const db = new DatabaseSync(f.files.auth!);
    for (const column of ["as_root_until", "address", "method", "tailnet_subject", "tailnet_login", "tailnet_node", "tailnet_source", "tailnet_device"]) {
      db.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    }
    db.close();
    const manifest = path.join(f.dir, "out", "legacy.json");
    const args = ["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest];
    const r = await transfer(args, { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /table auth\.sessions rows=2/);

    const broken = new DatabaseSync(f.files.auth!);
    broken.exec("ALTER TABLE sessions DROP COLUMN last_used");
    broken.close();
    const bad = await transfer(["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", path.join(f.dir, "out", "bad.json")], { env: { FILEDECK_VAULT_KEY: VAULT_KEY } });
    assert.equal(bad.code, 2, bad.text);
    assert.match(bad.text, /SQLite column sessions\.last_used is missing/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("export files, the manifest and the ledger are never wider than 0600, and a new directory is 0700", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    const previous = process.umask(0);
    const parent = temp();
    try {
      const manifest = path.join(f.dir, "fresh", "source.json");
      assert.equal((await transfer(importArgs(f, manifest), io)).code, 0);
      const exportDir = path.join(parent, "export");
      const exported = await transfer(["export", "--out-dir", exportDir, "--manifest-out", path.join(exportDir, "export.json")], io);
      assert.equal(exported.code, 0, exported.text);
      const mode = (file: string) => fs.statSync(file).mode & 0o777;
      assert.equal(mode(exportDir), 0o700);
      for (const name of fs.readdirSync(exportDir)) assert.equal(mode(path.join(exportDir, name)), 0o600, name);
      assert.equal(mode(manifest), 0o600);
      assert.equal(mode(`${manifest}.ledger`), 0o600);
      assert.equal(mode(path.dirname(manifest)), 0o700);
    } finally {
      process.umask(previous);
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

test("export checks every target first: a different file leaves no other store in place", { skip: postgresReason }, async () => {
  await withDatabase(async (pg, f) => {
    const io = { ...pg.io, env: { ...pg.io.env, FILEDECK_VAULT_KEY: VAULT_KEY } };
    assert.equal((await transfer(importArgs(f), io)).code, 0);
    const first = temp();
    const second = temp();
    try {
      assert.equal((await transfer(["export", "--out-dir", first, "--manifest-out", path.join(first, "m.json")], io)).code, 0);
      // The last store in the mapping order already exists with other content.
      fs.copyFileSync(path.join(first, "push.sqlite"), path.join(second, "push.sqlite"));
      await pg.admin.query("INSERT INTO filedeck.push_sent (key, at) VALUES ('evt:new', 9)");
      const r = await transfer(["export", "--out-dir", second, "--manifest-out", path.join(second, "m.json")], io);
      assert.equal(r.code, 2, r.text);
      assert.match(r.text, /Refusing to replace the different file for store push/);
      assert.deepEqual(fs.readdirSync(second), ["push.sqlite"], "no earlier store, partial file or manifest remains");
    } finally {
      fs.rmSync(first, { recursive: true, force: true });
      fs.rmSync(second, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------ placing a file */

const eperm = () => Object.assign(new Error("operation not permitted"), { code: "EPERM" });

function placement() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-place-"));
  const partial = path.join(dir, "vault.sqlite.partial");
  const final = path.join(dir, "vault.sqlite");
  fs.writeFileSync(partial, "exported bytes", { mode: 0o600 });
  return { dir, partial, final, left: () => fs.readdirSync(dir).sort() };
}

test("placeFile: a hard link puts the file in place and keeps the partial for the caller to remove", () => {
  const p = placement();
  try {
    assert.equal(placeFile(p.partial, p.final, "vault"), "linked");
    assert.equal(fs.readFileSync(p.final, "utf8"), "exported bytes");
    assert.equal(fs.statSync(p.final).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("placeFile: without hard links it copies, syncs and renames, with mode 0600 and no temporary file left", () => {
  for (const code of ["EPERM", "ENOTSUP", "EXDEV", "EMLINK", "ENOSYS", "EOPNOTSUPP"]) {
    const p = placement();
    try {
      const attempts: string[] = [];
      const result = placeFile(p.partial, p.final, "vault", (from, to) => {
        attempts.push(`${path.basename(from)}>${path.basename(to)}`);
        throw Object.assign(new Error("no links"), { code });
      });
      assert.equal(result, "copied", code);
      assert.deepEqual(attempts, ["vault.sqlite.partial>vault.sqlite"]);
      assert.equal(fs.readFileSync(p.final, "utf8"), "exported bytes");
      assert.equal(fs.statSync(p.final).mode & 0o777, 0o600);
      assert.deepEqual(p.left(), ["vault.sqlite", "vault.sqlite.partial"], `${code}: no copy or claim file is left`);
    } finally {
      fs.rmSync(p.dir, { recursive: true, force: true });
    }
  }
});

test("placeFile: it never replaces a file that exists, with or without hard links", () => {
  for (const link of [undefined, () => { throw eperm(); }]) {
    const p = placement();
    try {
      fs.writeFileSync(p.final, "someone else");
      assert.throws(() => placeFile(p.partial, p.final, "vault", link), /Refusing to replace the different file for store vault/);
      assert.equal(fs.readFileSync(p.final, "utf8"), "someone else");
      assert.deepEqual(p.left(), ["vault.sqlite", "vault.sqlite.partial"]);
    } finally {
      fs.rmSync(p.dir, { recursive: true, force: true });
    }
  }
});

test("placeFile: a file that appears between the failed link and the claim is refused and kept", () => {
  const p = placement();
  try {
    // The link fails and, in the same moment, another process creates the final file.
    assert.throws(() => placeFile(p.partial, p.final, "vault", () => {
      fs.writeFileSync(p.final, "late file");
      throw eperm();
    }), /Refusing to replace/);
    assert.equal(fs.readFileSync(p.final, "utf8"), "late file");
    assert.deepEqual(p.left(), ["vault.sqlite", "vault.sqlite.partial"]);
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("placeFile: another link error is not hidden by the copy fallback", () => {
  const p = placement();
  try {
    assert.throws(() => placeFile(p.partial, p.final, "vault", () => { throw Object.assign(new Error("disk"), { code: "EIO" }); }), /disk/);
    assert.equal(fs.existsSync(p.final), false);
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("placeFile: a temporary copy of a crashed run is removed, and a final file is never removed", () => {
  const p = placement();
  try {
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid; // a process that has ended: its pid is free
    const stale = `${p.final}.copy-${dead}-0123456789abcdef`;
    const live = `${p.final}.copy-${process.pid}-fedcba9876543210`;
    const other = `${p.final}.copy-note`;
    for (const file of [stale, live, other]) fs.writeFileSync(file, "x");
    const link = () => { throw eperm(); };
    assert.equal(placeFile(p.partial, p.final, "vault", link), "copied");
    assert.equal(fs.readFileSync(p.final, "utf8"), "exported bytes");
    const kept = ["vault.sqlite", "vault.sqlite.copy-note", path.basename(live), "vault.sqlite.partial"].sort();
    assert.deepEqual(p.left(), kept, "only the stale copy of an ended process is removed");
    // A 0-byte or other final file (for example from an older run) is refused and kept, never removed.
    fs.writeFileSync(p.final, "");
    assert.throws(() => placeFile(p.partial, p.final, "vault", link), /Refusing to replace the different file for store vault/);
    assert.equal(fs.statSync(p.final).size, 0);
    assert.deepEqual(p.left(), kept, "the refusal leaves no temporary copy");
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
  }
});

test("manifest: a manifest that fails the read-back is removed, so the next run is not blocked", async () => {
  const f = fixture();
  try {
    const manifest = path.join(f.dir, "out", "source.json");
    const args = ["manifest", "--source-dir", f.dir, "--fence-file", f.fence, "--manifest", manifest];
    const env = { FILEDECK_VAULT_KEY: VAULT_KEY };
    const bad = await transfer(args, { env, hooks: { afterManifestWrite: (file) => fs.writeFileSync(file, "{ not a manifest") } });
    assert.notEqual(bad.code, 0, bad.text);
    assert.equal(fs.existsSync(manifest), false, "the bad file is gone");
    const again = await transfer(args, { env });
    assert.equal(again.code, 0, again.text);
    assert.match(again.text, /manifest written/);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
});

test("confirmDrained: a lock that is busy for a moment gives no false failure, and the wait is bounded", async () => {
  let calls = 0;
  assert.equal(await confirmDrained(() => ++calls >= 3, [1, 1]), true, "true on the third try");
  assert.equal(calls, 3);
  calls = 0;
  assert.equal(await confirmDrained(() => { calls++; return false; }, [1, 1]), false, "a fence that really changed still fails");
  assert.equal(calls, 3, "three tries and no more");
  calls = 0;
  assert.equal(await confirmDrained(() => { calls++; return true; }), true);
  assert.equal(calls, 1, "no wait when the first check holds");
});
