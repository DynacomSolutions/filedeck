import { createDecipheriv, hkdfSync } from "node:crypto";

/**
 * Table mappings for the SQLite to Postgres transfer tool (`hub-store-transfer.ts`).
 *
 * Each store item (vault, auth, disk history, jobs, push) owns ONE entry in `transferMappings`.
 * To change a store, edit only its entry: columns, keys and the SQLite DDL used by the reverse export.
 * The tool needs no other change. A mapping lists only columns that exist on both sides.
 * Postgres-only columns (leases, fences, claims) keep their defaults on import and are not exported.
 */

export type Value = null | string | bigint | boolean | Uint8Array;
export type ColumnType = "text" | "int" | "bool" | "blob";

export interface TransferColumn {
  /** Postgres column name. */
  pg: string;
  /** SQLite column name. Defaults to the Postgres name. */
  sqlite?: string;
  type: ColumnType;
  nullable?: boolean;
  /** A legacy SQLite file can lack this column. Read this value for a missing column (null if undefined). */
  absent?: Value;
}

export interface TransferContext {
  /** Vault key material (FILEDECK_VAULT_KEY), never printed. */
  vaultSecret?: Buffer;
}

export interface TransferTable {
  /** Stable manifest name, `<store>.<table>`. Never rename it: manifests refer to it. */
  name: string;
  sqlite: string;
  pg: string;
  /** SQL source in SQLite (default: the quoted table name). */
  sqliteSource?: string;
  columns: TransferColumn[];
  /** Key columns (Postgres names). They must be unique in both databases. */
  key: string[];
  /** Postgres columns that exist only there, with the value written on import. Not in manifests or exports. */
  pgFixed?: Record<string, Value>;
  /** Postgres-side row filter, for rows that SQLite cannot represent (for example an unfinished push claim). */
  pgWhere?: string;
  /** Identity sequences to advance beyond the largest imported value. */
  sequences?: { sequence: string; column: string }[];
  /** A missing SQLite table counts as empty. */
  optional?: boolean;
  /** Return false for a row that fails an in-memory check (vault decryption). The row is never printed. */
  check?: (row: Record<string, Value>, context: TransferContext) => boolean;
}

export interface StoreMapping {
  /** Store name, used in manifests and by `--skip-store`. */
  store: string;
  /** Default SQLite file name inside the source directory. */
  file: string;
  /** SQLite DDL for the reverse export. It must match what the store creates. */
  ddl: string;
  /** Tables in import order (parents before children). */
  tables: TransferTable[];
}

/* ------------------------------------------------------------------ vault */

// Keep these constants in step with `Vault` in vault.ts (HKDF-SHA256, AES-256-GCM, row id as AAD).
// The test suite seals rows with the real Vault class, so drift fails there.
const VAULT_SALT = "filedeck-vault";
const VAULT_INFO = "aes-256-gcm key v1";

let derived: { secret: Buffer; key: Buffer } | undefined;
function vaultKey(secret: Buffer): Buffer {
  if (derived?.secret !== secret) {
    derived = { secret, key: Buffer.from(hkdfSync("sha256", secret, VAULT_SALT, VAULT_INFO, 32)) };
  }
  return derived.key;
}

/** Decrypt in memory and discard the plaintext. Return only whether the tag verifies. */
export function vaultRowDecrypts(id: string, blob: Uint8Array, secret: Buffer): boolean {
  try {
    const b = Buffer.from(blob);
    const decipher = createDecipheriv("aes-256-gcm", vaultKey(secret), b.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(b.subarray(12, 28));
    decipher.update(b.subarray(28));
    decipher.final();
    return b.length >= 28;
  } catch {
    return false;
  }
}

const vault: StoreMapping = {
  store: "vault",
  file: "vault.sqlite",
  ddl: `
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY, node TEXT NOT NULL, scope TEXT NOT NULL, path TEXT NOT NULL, fid TEXT, owner TEXT,
      remembered INTEGER NOT NULL, created INTEGER NOT NULL, last_used INTEGER NOT NULL, blob BLOB NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS entries_key ON entries (ifnull(owner, ''), node, scope, path);
    CREATE INDEX IF NOT EXISTS entries_fid ON entries (node, fid);
  `,
  tables: [{
    name: "vault.entries",
    sqlite: "entries",
    pg: "vault_entries",
    columns: [
      { pg: "id", type: "text" }, { pg: "node", type: "text" }, { pg: "scope", type: "text" },
      { pg: "path", type: "text" }, { pg: "fid", type: "text", nullable: true },
      { pg: "owner", type: "text", nullable: true }, { pg: "remembered", type: "bool" },
      { pg: "created", type: "int" }, { pg: "last_used", type: "int" }, { pg: "blob", type: "blob" },
    ],
    key: ["id"],
    check: (row, { vaultSecret }) => {
      if (!vaultSecret) throw new Error("vault key missing");
      return vaultRowDecrypts(row.id as string, row.blob as Uint8Array, vaultSecret);
    },
  }],
};

/* ------------------------------------------------------------------- auth */

const auth: StoreMapping = {
  store: "auth",
  file: "auth.sqlite",
  ddl: `
    CREATE TABLE IF NOT EXISTS meta (hub_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts (
      name TEXT PRIMARY KEY, password_hash TEXT, admin INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 0, nodes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_keys (name TEXT NOT NULL, public_key TEXT NOT NULL, PRIMARY KEY (name, public_key));
    CREATE TABLE IF NOT EXISTS sys_users (name TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS retired_accounts (name TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS hub_flags (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS source_grants (
      source TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, write INTEGER NOT NULL, PRIMARY KEY (source, kind, name)
    );
    CREATE INDEX IF NOT EXISTS source_grants_account ON source_grants (kind, name);
    CREATE TABLE IF NOT EXISTS tailnet_links (
      subject TEXT PRIMARY KEY, kind TEXT NOT NULL, account_kind TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS tailnet_links_account ON tailnet_links (account_kind, name);
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER NOT NULL,
      epoch INTEGER NOT NULL, as_root_until INTEGER, address TEXT, method TEXT, tailnet_subject TEXT,
      tailnet_login TEXT, tailnet_node TEXT, tailnet_source TEXT, tailnet_device TEXT
    );
    CREATE INDEX IF NOT EXISTS sessions_account ON sessions (kind, name);
    CREATE TABLE IF NOT EXISTS share_tokens (
      id TEXT PRIMARY KEY, digest BLOB NOT NULL UNIQUE CHECK (length(digest) = 32),
      kind TEXT NOT NULL, name TEXT NOT NULL, epoch INTEGER NOT NULL,
      label TEXT NOT NULL, node TEXT, expiresAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS share_tokens_owner ON share_tokens(kind, name);
    CREATE INDEX IF NOT EXISTS share_tokens_expiry ON share_tokens(expiresAt);
    CREATE INDEX IF NOT EXISTS share_tokens_legacy_lookup
      ON share_tokens(substr(hex(digest), 1, 24)) WHERE length(id) = 36;
  `,
  tables: [
    {
      name: "auth.meta", sqlite: "meta", pg: "hub_identity",
      // The store reads the first row only.
      sqliteSource: "(SELECT hub_id FROM meta ORDER BY rowid LIMIT 1)",
      columns: [{ pg: "hub_id", type: "text" }], key: ["hub_id"], pgFixed: { id: 1n },
    },
    {
      name: "auth.accounts", sqlite: "accounts", pg: "accounts",
      columns: [
        { pg: "name", type: "text" }, { pg: "password_hash", type: "text", nullable: true },
        { pg: "admin", type: "bool" }, { pg: "epoch", type: "int" }, { pg: "nodes", type: "text" },
      ],
      key: ["name"],
    },
    {
      name: "auth.account_keys", sqlite: "account_keys", pg: "account_keys",
      columns: [{ pg: "name", type: "text" }, { pg: "public_key", type: "text" }], key: ["name", "public_key"],
    },
    { name: "auth.sys_users", sqlite: "sys_users", pg: "sys_users", columns: [{ pg: "name", type: "text" }, { pg: "epoch", type: "int" }], key: ["name"] },
    { name: "auth.retired_accounts", sqlite: "retired_accounts", pg: "retired_accounts", columns: [{ pg: "name", type: "text" }, { pg: "epoch", type: "int" }], key: ["name"] },
    { name: "auth.hub_flags", sqlite: "hub_flags", pg: "hub_flags", columns: [{ pg: "name", type: "text" }, { pg: "value", type: "text" }], key: ["name"] },
    {
      name: "auth.source_grants", sqlite: "source_grants", pg: "source_grants",
      columns: [{ pg: "source", type: "text" }, { pg: "kind", type: "text" }, { pg: "name", type: "text" }, { pg: "write", type: "bool" }],
      key: ["source", "kind", "name"],
    },
    {
      name: "auth.tailnet_links", sqlite: "tailnet_links", pg: "tailnet_links",
      columns: [
        { pg: "subject", type: "text" }, { pg: "kind", type: "text" }, { pg: "account_kind", type: "text" },
        { pg: "name", type: "text" }, { pg: "created", type: "int" },
      ],
      key: ["subject"],
    },
    {
      // root_switch_id exists only in Postgres. Item 3 decides how a live root switch maps across the cutover.
      name: "auth.sessions", sqlite: "sessions", pg: "sessions",
      columns: [
        { pg: "id", type: "text" }, { pg: "kind", type: "text" }, { pg: "name", type: "text" },
        { pg: "created", type: "int" }, { pg: "last_used", type: "int" }, { pg: "epoch", type: "int" },
        { pg: "as_root_until", type: "int", nullable: true, absent: null },
        { pg: "address", type: "text", nullable: true, absent: null },
        { pg: "method", type: "text", nullable: true, absent: null },
        { pg: "tailnet_subject", type: "text", nullable: true, absent: null },
        { pg: "tailnet_login", type: "text", nullable: true, absent: null },
        { pg: "tailnet_node", type: "text", nullable: true, absent: null },
        { pg: "tailnet_source", type: "text", nullable: true, absent: null },
        { pg: "tailnet_device", type: "text", nullable: true, absent: null },
      ],
      key: ["id"],
    },
    {
      name: "auth.share_tokens", sqlite: "share_tokens", pg: "sharing_tokens", optional: true,
      columns: [
        { pg: "digest", type: "blob" }, { pg: "id", type: "text" }, { pg: "kind", type: "text" },
        { pg: "name", type: "text" }, { pg: "epoch", type: "int" }, { pg: "label", type: "text" },
        { pg: "node", type: "text", nullable: true }, { pg: "expires_at", sqlite: "expiresAt", type: "int" },
      ],
      key: ["id"],
    },
  ],
};

/* ----------------------------------------------------------- disk history */

const diskHistory: StoreMapping = {
  store: "history",
  file: "disk-history.sqlite",
  ddl: `
    CREATE TABLE IF NOT EXISTS disk_cycle (id INTEGER PRIMARY KEY CHECK (id = 1), time INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS disk_fs (
      id INTEGER PRIMARY KEY, node TEXT NOT NULL, mountpoint TEXT NOT NULL, device TEXT NOT NULL,
      seen INTEGER NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', time INTEGER, total INTEGER, used INTEGER, free INTEGER, high INTEGER,
      UNIQUE(node, mountpoint, device)
    );
    CREATE INDEX IF NOT EXISTS disk_fs_seen ON disk_fs(seen);
    CREATE TABLE IF NOT EXISTS disk_sample (
      fs INTEGER NOT NULL REFERENCES disk_fs(id) ON DELETE CASCADE, time INTEGER NOT NULL,
      total INTEGER NOT NULL, used INTEGER NOT NULL, free INTEGER NOT NULL, high INTEGER NOT NULL,
      PRIMARY KEY (fs, time)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS disk_sample_time ON disk_sample(time);
    CREATE TABLE IF NOT EXISTS disk_hour (
      fs INTEGER NOT NULL REFERENCES disk_fs(id) ON DELETE CASCADE, hour INTEGER NOT NULL, time INTEGER NOT NULL,
      total INTEGER NOT NULL, used INTEGER NOT NULL, free INTEGER NOT NULL, high INTEGER NOT NULL,
      PRIMARY KEY (fs, hour)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS disk_hour_time ON disk_hour(time);
  `,
  tables: [
    { name: "history.disk_cycle", sqlite: "disk_cycle", pg: "disk_cycle", columns: [{ pg: "id", type: "int" }, { pg: "time", type: "int" }], key: ["id"] },
    {
      name: "history.disk_fs", sqlite: "disk_fs", pg: "disk_fs",
      columns: [
        { pg: "id", type: "int" }, { pg: "node", type: "text" }, { pg: "mountpoint", type: "text" }, { pg: "device", type: "text" },
        { pg: "seen", type: "int" }, { pg: "aliases", type: "text" }, { pg: "time", type: "int", nullable: true },
        { pg: "total", type: "int", nullable: true }, { pg: "used", type: "int", nullable: true },
        { pg: "free", type: "int", nullable: true }, { pg: "high", type: "bool", nullable: true },
      ],
      key: ["id"],
      sequences: [{ sequence: "disk_fs_id_seq", column: "id" }],
    },
    {
      name: "history.disk_sample", sqlite: "disk_sample", pg: "disk_sample",
      columns: [
        { pg: "fs", type: "int" }, { pg: "time", type: "int" }, { pg: "total", type: "int" },
        { pg: "used", type: "int" }, { pg: "free", type: "int" }, { pg: "high", type: "bool" },
      ],
      key: ["fs", "time"],
    },
    {
      name: "history.disk_hour", sqlite: "disk_hour", pg: "disk_hour",
      columns: [
        { pg: "fs", type: "int" }, { pg: "hour", type: "int" }, { pg: "time", type: "int" }, { pg: "total", type: "int" },
        { pg: "used", type: "int" }, { pg: "free", type: "int" }, { pg: "high", type: "bool" },
      ],
      key: ["fs", "hour"],
    },
  ],
};

/* ------------------------------------------------------------------- jobs */

const jobs: StoreMapping = {
  store: "jobs",
  file: "jobs.sqlite",
  ddl: `
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
      params TEXT, view TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL, beat INTEGER NOT NULL,
      cancel INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER,
      seen_at INTEGER NOT NULL DEFAULT 0, user TEXT);
  `,
  tables: [{
    // lease_until, fence and checkpoint exist only in Postgres. A reverse export drops them.
    name: "jobs.jobs", sqlite: "jobs", pg: "hub_jobs",
    columns: [
      { pg: "id", type: "text" }, { pg: "scope", type: "text" }, { pg: "kind", type: "text" }, { pg: "title", type: "text" },
      { pg: "params", type: "text", nullable: true }, { pg: "view", type: "text" }, { pg: "state", type: "text" },
      { pg: "owner", type: "text" }, { pg: "beat", type: "int" }, { pg: "cancel", type: "int" },
      { pg: "created_at", type: "int" }, { pg: "finished_at", type: "int", nullable: true },
      { pg: "seen_at", type: "int", absent: 0n }, { pg: "user", type: "text", nullable: true, absent: null },
    ],
    key: ["id"],
  }],
};

/* ------------------------------------------------------------------- push */

const push: StoreMapping = {
  store: "push",
  file: "push.sqlite",
  ddl: `
    CREATE TABLE IF NOT EXISTS vapid (id INTEGER PRIMARY KEY CHECK (id = 1), public TEXT NOT NULL, private TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, owner TEXT NOT NULL, session TEXT, until INTEGER, created INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS subs_owner ON subs(owner);
    CREATE INDEX IF NOT EXISTS subs_session ON subs(session);
    CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
  `,
  tables: [
    { name: "push.vapid", sqlite: "vapid", pg: "push_vapid", columns: [{ pg: "id", type: "int" }, { pg: "public", type: "text" }, { pg: "private", type: "text" }], key: ["id"] },
    {
      name: "push.subs", sqlite: "subs", pg: "push_subs",
      columns: [
        { pg: "endpoint", type: "text" }, { pg: "p256dh", type: "text" }, { pg: "auth", type: "text" }, { pg: "owner", type: "text" },
        { pg: "session", type: "text", nullable: true }, { pg: "until", type: "int", nullable: true }, { pg: "created", type: "int" },
      ],
      key: ["endpoint"],
    },
    {
      // A Postgres row with a claim and no `at` is an unfinished delivery. SQLite has no such state.
      name: "push.sent", sqlite: "sent", pg: "push_sent", pgWhere: "at IS NOT NULL",
      columns: [{ pg: "key", type: "text" }, { pg: "at", type: "int" }], key: ["key"],
    },
  ],
};

/** Register a store here. The order is the import order. */
export const transferMappings: StoreMapping[] = [vault, auth, diskHistory, jobs, push];
