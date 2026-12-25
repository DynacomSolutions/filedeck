import type { DatabaseSync } from "node:sqlite";
import { openHubSqlite, SqliteWriteUnavailable, type SqliteStoreAccess } from "./hub-store/sqlite-fence.ts";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Password vault (hub). A password someone
 * typed for an encrypted archive or PDF is kept on the server, encrypted at
 * rest, and handed to the agent only when a request for that file needs it.
 * Clients can list entries (location, scope, expiry) and forget them, but the
 * password itself is never part of any response.
 *
 * Owners: with sign-in on, each entry belongs to the account that saved it
 * (`kind:name`), and every call that names an owner sees only that owner's
 * entries. Entries saved with sign-in off have no owner; they serve calls that
 * name no owner (sign-in off) and nobody else.
 *
 * Lifetime: by default an entry has a sliding TTL (each use pushes the expiry
 * out by `ttlMs`) capped at `maxMs` after it was created, then it must be
 * typed again. A "remembered" entry never expires until forgotten.
 *
 * At rest: AES-256-GCM with a fresh 96-bit IV per row. Format v2 prefixes each
 * blob with `VAULT_V2_MAGIC` and binds the row id, owner, node, scope and path
 * as canonical length-prefixed additional authenticated data (tampering with or
 * swapping any metadata field or moving ciphertext between rows fails GCM auth).
 * Format v1 rows (no prefix, row id only as AAD) remain readable for backward
 * compatibility and can be upgraded to v2 or reverted to v1. The key is derived
 * (HKDF-SHA256) from a secret supplied out of band; with no secret the vault is
 * memory only under a throw-away key and says so (`persistent: false`).
 */

export interface VaultOptions {
  /** sqlite file; ":memory:" or undefined keeps everything in memory */
  file?: string;
  /** secret the AES key is derived from (any length >= 16 bytes); undefined = ephemeral random key */
  secret?: string | Buffer;
  ttlMs?: number;
  maxMs?: number;
  now?: () => number;
  /**
   * Whether this process holds the writer role (vault-switch.ts). Default: always. Without it every write method throws `NotWriter`,
   * the open does not migrate or purge, and reads hide expired entries instead of deleting them.
   */
  canWrite?: () => boolean;
  access?: SqliteStoreAccess;
  /** Receives the one-line warning about rows this hub cannot decrypt (no secret in it). Default: the console. */
  warn?: (line: string) => void;
}

/** A write was asked of a process that does not hold the writer role: the caller goes through the switch, which forwards it. */
/**
 * A save found a row for the same file or folder that this hub cannot decrypt (a wrong or new `FILEDECK_VAULT_KEY`). The save
 * is refused so that the good row is not overwritten. Fix the key, or forget the entry, then save again.
 */
export class VaultKeyMismatch extends Error {
  /** The id of the row that could not be decrypted (never the path, the key or the password). Absent when the error came from a peer. */
  constructor(readonly rowId?: string) {
    super("vault: a saved password for this path exists that this hub cannot decrypt (check FILEDECK_VAULT_KEY); it was not replaced");
    this.name = "VaultKeyMismatch";
  }
}

export class NotWriter extends Error {
  constructor(what: string) {
    super(`vault: ${what} needs the writer role`);
    this.name = "NotWriter";
  }
}

export type Scope = "file" | "folder";

/** What a client may see: never the password. */
export interface VaultEntryView {
  id: string;
  node: string;
  scope: Scope;
  path: string;
  remembered: boolean;
  createdAt: number;
  lastUsed: number;
  /** null when remembered */
  expiresAt: number | null;
  /** Present and true for a row this hub cannot decrypt (a wrong or new vault key). The row is kept; forget it to save a new one. */
  undecryptable?: true;
}

export interface PutOptions {
  remember?: boolean;
  scope?: Scope;
  /** device:inode:size identity of the file, used when the path no longer matches (older entries hold inode:size and simply stop matching by identity) */
  fid?: string;
  /** the account that saves it (`kind:name`); none with sign-in off */
  owner?: string;
}

/**
 * Whose entries a call may see: an account (`kind:name`), or undefined for every entry (sign-in off, as before).
 * An entry without an owner never matches an account.
 */
export type Owner = string | undefined;

interface Row {
  id: string;
  node: string;
  scope: Scope;
  path: string;
  fid: string | null;
  owner: string | null;
  remembered: number;
  created: number;
  last_used: number;
  blob: Uint8Array;
}

/** How many different rows may fail to decrypt before the hub says so: a wrong key fails every row, a damaged row only one. */
export const UNREADABLE_WARN_AFTER = 3;

/** Counts the rows a hub cannot decrypt, by id, and says once (per process) when many fail. Both vault backends use it. */
export class UnreadableRows {
  private readonly ids = new Set<string>();
  constructor(private readonly warn: (line: string) => void) {}
  note(id: string): void {
    if (this.ids.size > UNREADABLE_WARN_AFTER) return;
    this.ids.add(id);
    if (this.ids.size > UNREADABLE_WARN_AFTER) {
      this.warn(`vault: more than ${UNREADABLE_WARN_AFTER} saved passwords cannot be decrypted with this hub's vault key. Check that every hub of the database uses the same FILEDECK_VAULT_KEY. The rows are kept.`);
    }
  }
}

const HOUR = 3600_000;
export const DEFAULT_TTL_MS = 30 * 60_000;
export const DEFAULT_MAX_MS = 24 * HOUR;

/** Normalise a virtual path: leading slash, no trailing slash, no empty or dot segments. */
export function normPath(p: string): string {
  const out: string[] = [];
  for (const s of p.split("/")) if (s && s !== ".") out.push(s);
  return "/" + out.join("/");
}
const parentOf = (p: string) => normPath(p.slice(0, Math.max(0, p.lastIndexOf("/"))));

/** The AES key of the vault, derived (HKDF-SHA256) from the out of band secret. Both backends use it. */
export function vaultKey(secret: Buffer | undefined): Buffer {
  return Buffer.from(hkdfSync("sha256", secret ?? randomBytes(32), "filedeck-vault", "aes-256-gcm key v1", 32));
}

/** Authenticated metadata fields bound by vault format v2 AES-GCM AAD. */
export interface VaultAuthMeta {
  id: string;
  owner: string | null;
  node: string;
  scope: Scope;
  path: string;
}

/** Magic header identifying a v2 vault blob (8 bytes: collision probability with random IV is 2^-64). */
export const VAULT_V2_MAGIC = Buffer.from("FDVLT\0\x02\0", "binary");
/** The shortest sealed v1 row: a 12 byte IV, a 16 byte tag and no text. */
export const VAULT_MIN_BLOB = 28;
/** The shortest sealed v2 row: 8 byte magic, 12 byte IV, 16 byte tag and no text. */
export const VAULT_V2_MIN_BLOB = VAULT_V2_MAGIC.length + VAULT_MIN_BLOB;

function encodeField(value: string): Buffer {
  const data = Buffer.from(value, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(data.length, 0);
  return Buffer.concat([header, data]);
}

function encodeNullableField(value: string | null): Buffer {
  if (value === null) {
    const tag = Buffer.allocUnsafe(5);
    tag.writeUInt8(0, 0);
    tag.writeUInt32BE(0, 1);
    return tag;
  }
  const data = Buffer.from(value, "utf8");
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(1, 0);
  header.writeUInt32BE(data.length, 1);
  return Buffer.concat([header, data]);
}

/**
 * Deterministic canonical AAD for vault format v2.
 * Binds format version, row id, owner (distinguishing null from ""), node, scope and path.
 * Uses length-prefixed UTF-8 so no field boundary or delimiter collision is possible.
 */
export function vaultV2Aad(meta: VaultAuthMeta): Buffer {
  return Buffer.concat([
    VAULT_V2_MAGIC,
    encodeField(meta.id),
    encodeNullableField(meta.owner),
    encodeField(meta.node),
    encodeField(meta.scope),
    encodeField(meta.path),
  ]);
}

/** Returns 2 when the blob begins with the v2 magic prefix, otherwise 1. */
export function vaultBlobVersion(blob: Uint8Array): 1 | 2 {
  const b = Buffer.from(blob);
  if (b.length >= VAULT_V2_MAGIC.length && b.subarray(0, VAULT_V2_MAGIC.length).equals(VAULT_V2_MAGIC)) {
    return 2;
  }
  return 1;
}

/** Seals a password in legacy v1 format: IV, tag and ciphertext. The row id is the only associated data. */
export function sealVaultV1(key: Buffer, id: string, password: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(id));
  const ct = Buffer.concat([c.update(password, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

/** Seals a password in v2 format: magic prefix, IV, tag and ciphertext with canonical metadata AAD. */
export function sealVaultV2(key: Buffer, meta: VaultAuthMeta, password: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(vaultV2Aad(meta));
  const ct = Buffer.concat([c.update(password, "utf8"), c.final()]);
  return Buffer.concat([VAULT_V2_MAGIC, iv, c.getAuthTag(), ct]);
}

/** Seals a password in legacy v1 format (kept for compatibility with v1 callers and tests). */
export function sealVault(key: Buffer, id: string, password: string): Buffer {
  return sealVaultV1(key, id, password);
}

/** Opens a v1 sealed row using only the row id as AAD. */
export function openVaultV1(key: Buffer, id: string, blob: Uint8Array): string | undefined {
  try {
    const b = Buffer.from(blob);
    if (b.length < VAULT_MIN_BLOB) return undefined;
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from(id));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/** Opens a v2 sealed row using canonical metadata AAD. Fails closed if the magic header is missing. */
export function openVaultV2(key: Buffer, meta: VaultAuthMeta, blob: Uint8Array): string | undefined {
  try {
    const b = Buffer.from(blob);
    if (b.length < VAULT_V2_MIN_BLOB || vaultBlobVersion(b) !== 2) return undefined;
    const offset = VAULT_V2_MAGIC.length;
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(offset, offset + 12), { authTagLength: 16 });
    d.setAAD(vaultV2Aad(meta));
    d.setAuthTag(b.subarray(offset + 12, offset + 28));
    return Buffer.concat([d.update(b.subarray(offset + 28)), d.final()]).toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * The password of a sealed row (v1 or v2), or undefined for a wrong key, a short row,
 * missing metadata for a v2 row, or tampered metadata/ciphertext.
 * v2 rows never fall back to v1 decryption.
 */
export function openVault(key: Buffer, id: string, blob: Uint8Array, meta?: VaultAuthMeta): string | undefined {
  if (vaultBlobVersion(blob) === 2) {
    if (!meta || meta.id !== id) return undefined;
    return openVaultV2(key, meta, blob);
  }
  return openVaultV1(key, id, blob);
}

/** Counts v1 and v2 rows in a snapshot. */
export function vaultFormatStats(rows: Pick<VaultRawRow, "blob">[]): { total: number; v1: number; v2: number } {
  let v1 = 0;
  let v2 = 0;
  for (const r of rows) {
    if (vaultBlobVersion(r.blob) === 2) v2++;
    else v1++;
  }
  return { total: rows.length, v1, v2 };
}

/** Result of upgrading v1 rows to v2 in place. */
export interface VaultUpgradeResult {
  upgraded: number;
  alreadyV2: number;
  skipped: number;
}

/** Result of downgrading v2 rows to v1 in place. */
export interface VaultDowngradeResult {
  downgraded: number;
  alreadyV1: number;
  skipped: number;
}

/**
 * Verified reverse migration: writes `sourceRows` (from SQLite or Postgres, v1 or v2)
 * into a fresh SQLite vault file using the current schema and v1 ciphertext format
 * (row id as the only AAD). Every migrated row is immediately re-read from the written
 * SQLite file and verified with `openVaultV1` against its original plaintext.
 * Throws if any row fails to decrypt under `secret` or fails post-write verification.
 */
export function exportVaultToV1Sqlite(
  sourceRows: VaultRawRow[],
  destFile: string,
  secret: string | Buffer,
): { exported: number; downgradedFromV2: number; keptV1: number } {
  const secretBuf = Buffer.from(secret);
  if (secretBuf.length < 16) throw new Error("vault key must be at least 16 bytes");
  const key = vaultKey(secretBuf);
  const prepared: { row: VaultRawRow; v1Blob: Buffer; plaintext: string; wasV2: boolean }[] = [];
  for (const row of sourceRows) {
    const meta: VaultAuthMeta = { id: row.id, owner: row.owner, node: row.node, scope: row.scope, path: row.path };
    const plaintext = openVault(key, row.id, row.blob, meta);
    if (plaintext === undefined) {
      throw new Error(`vault reverse migration: row ${row.id} cannot be decrypted with the supplied vault key`);
    }
    const wasV2 = vaultBlobVersion(row.blob) === 2;
    const v1Blob = wasV2 ? sealVaultV1(key, row.id, plaintext) : Buffer.from(row.blob);
    prepared.push({ row, v1Blob, plaintext, wasV2 });
  }
  const dest = new Vault({ file: destFile, secret: secretBuf });
  let downgradedFromV2 = 0;
  let keptV1 = 0;
  try {
    const db = (dest as unknown as { db: DatabaseSync }).db;
    db.exec("BEGIN IMMEDIATE");
    try {
      const insert = db.prepare(
        "INSERT INTO entries (id, node, scope, path, fid, owner, remembered, created, last_used, blob) VALUES (?,?,?,?,?,?,?,?,?,?)",
      );
      for (const { row, v1Blob, wasV2 } of prepared) {
        insert.run(row.id, row.node, row.scope, row.path, row.fid, row.owner, row.remembered ? 1 : 0, row.created, row.lastUsed, v1Blob);
        if (wasV2) downgradedFromV2++;
        else keptV1++;
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    const written = dest.rows();
    if (written.length !== prepared.length) {
      throw new Error(`vault reverse migration: expected ${prepared.length} rows in output, found ${written.length}`);
    }
    const writtenById = new Map(written.map((r) => [r.id, r]));
    for (const { row, plaintext } of prepared) {
      const got = writtenById.get(row.id);
      if (!got) throw new Error(`vault reverse migration: row ${row.id} missing from output`);
      if (vaultBlobVersion(got.blob) !== 1) {
        throw new Error(`vault reverse migration: row ${row.id} is not in v1 format`);
      }
      if (
        got.node !== row.node ||
        got.scope !== row.scope ||
        got.path !== row.path ||
        got.fid !== row.fid ||
        got.owner !== row.owner ||
        got.remembered !== row.remembered ||
        got.created !== row.created ||
        got.lastUsed !== row.lastUsed
      ) {
        throw new Error(`vault reverse migration: metadata mismatch for row ${row.id}`);
      }
      if (openVaultV1(key, got.id, got.blob) !== plaintext) {
        throw new Error(`vault reverse migration: post-write v1 verification failed for row ${row.id}`);
      }
    }
    return { exported: prepared.length, downgradedFromV2, keptV1 };
  } finally {
    dest.close();
  }
}

/** One stored row as the transfer tool and the tests see it, the ciphertext included. */
export interface VaultRawRow {
  id: string;
  node: string;
  scope: Scope;
  path: string;
  fid: string | null;
  owner: string | null;
  remembered: boolean;
  created: number;
  lastUsed: number;
  blob: Buffer;
}

/** The expiry of a row (null when remembered): the sliding window, never past the absolute cap. */
export function vaultExpiry(r: { remembered: boolean | number; created: number; last_used: number }, ttlMs: number, maxMs: number): number | null {
  return r.remembered ? null : Math.min(r.last_used + ttlMs, r.created + maxMs);
}

export class Vault {
  readonly persistent: boolean;
  readonly ttlMs: number;
  readonly maxMs: number;
  private db: DatabaseSync;
  private key: Buffer;
  private now: () => number;
  private canWrite: () => boolean;
  private readonly access?: SqliteStoreAccess;
  private readonly unreadable: UnreadableRows;
  private readonly warn: (line: string) => void;
  /** false while the table is missing or too old and this process may not fix it: reads then see an empty vault */
  private schemaOk = false;

  constructor(o: VaultOptions = {}) {
    const { access } = o;
    this.ttlMs = o.ttlMs ?? DEFAULT_TTL_MS;
    this.maxMs = o.maxMs ?? DEFAULT_MAX_MS;
    this.now = o.now ?? Date.now;
    this.canWrite = o.canWrite ?? (() => true);
    this.warn = o.warn ?? ((line) => console.warn(line));
    this.unreadable = new UnreadableRows(this.warn);
    const secret = o.secret === undefined ? undefined : Buffer.from(o.secret);
    if (secret && secret.length < 16) throw new Error("vault key must be at least 16 bytes");
    this.persistent = !!(secret && o.file && o.file !== ":memory:");
    this.key = vaultKey(secret);
    const file = this.persistent ? o.file! : ":memory:";
    this.access = this.persistent ? access : undefined;
    if (!access?.readOnly && file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = openHubSqlite(file, this.access);
    if (!access?.readOnly && file !== ":memory:") {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* a volume that does not support modes */
      }
    }
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (!this.persistent) {
      this.migrate();
      this.schemaOk = true;
    } else if (access?.readOnly) this.tableReady();
    else if (this.canWrite()) this.becameWriter();
    else this.becameFollower();
  }

  /**
   * Called at the open and each time this process takes the writer role: the follower of a hand-over has not written anything yet, so the
   * table is made or moved over (once, by the one writer) and the expired entries go.
   */
  becameWriter() {
    this.db.exec("PRAGMA query_only = OFF");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
    this.schemaOk = true;
    this.purge();
  }

  /**
   * Called before this process lets go of the writer role (and at the open of a pod that does not hold it): the log is flushed into the file
   * (best effort: a reader may hold part of it), and the connection is made read only, so that a write by mistake fails here and never reaches the file.
   */
  becameFollower() {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      /* busy: the log stays and the next writer's checkpoint takes it */
    }
    try {
      this.db.exec("PRAGMA query_only = ON");
      this.tableReady();
    } catch (error) {
      // Under the SQLite fence the store is read only already, and a reader may have to wait for an idle writer of another store to let go.
      // The role and the lock must still go, so this is not an error here.
      if (!(error instanceof SqliteWriteUnavailable)) throw error;
      // "Writers are still draining" is the normal case. A checkpoint or recovery wait must leave a trace: the message holds no file content.
      if (error.message !== "SQLite writers are still draining") this.warn(`vault: the hand-over to read-only left the table unchecked (${error.message})`);
    }
  }

  /** A follower reads only a table the writer has made (and moved over to the current columns); until then it sees an empty vault. */
  private tableReady(): boolean {
    if (this.schemaOk) return true;
    const cols = (this.db.prepare("PRAGMA table_info(entries)").all() as { name: string }[]).map((c) => c.name);
    return (this.schemaOk = cols.includes("owner"));
  }

  /** The writer's own call: throws `NotWriter` otherwise. Every method that changes the file starts with it. */
  private writing(what: string) {
    if (!this.canWrite()) throw new NotWriter(what);
  }

  fenceWrites(): void { this.db.exec("PRAGMA query_only = ON"); }

  close() {
    this.db.close();
  }

  /**
   * Creates the table, or moves a table from before owners existed over to the current one. The old table allowed
   * one entry per node, scope and path; now each owner may have one, so the table is copied rather than altered.
   * Old entries keep their ids (the ciphertext is bound to the id) and get no owner.
   */
  private migrate() {
    const table = (name: string) => `
      CREATE TABLE ${name} (
        id TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        scope TEXT NOT NULL,
        path TEXT NOT NULL,
        fid TEXT,
        owner TEXT,
        remembered INTEGER NOT NULL,
        created INTEGER NOT NULL,
        last_used INTEGER NOT NULL,
        blob BLOB NOT NULL
      )`;
    const indexes = `
      CREATE UNIQUE INDEX IF NOT EXISTS entries_key ON entries (ifnull(owner, ''), node, scope, path);
      CREATE INDEX IF NOT EXISTS entries_fid ON entries (node, fid);
    `;
    const columns = () => (this.db.prepare("PRAGMA table_info(entries)").all() as { name: string }[]).map((c) => c.name);
    const cols = columns();
    if (cols.length === 0) {
      this.db.exec(table("entries") + ";" + indexes);
      return;
    }
    if (cols.includes("owner")) {
      this.db.exec(indexes);
      return;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have moved the table over while this one waited for the lock; copying again would drop
      // the owners of the entries saved since.
      if (columns().includes("owner")) {
        this.db.exec("COMMIT");
        this.db.exec(indexes);
        return;
      }
      this.db.exec(`
        ${table("entries_new")};
        INSERT INTO entries_new (id, node, scope, path, fid, owner, remembered, created, last_used, blob)
          SELECT id, node, scope, path, fid, NULL, remembered, created, last_used, blob FROM entries;
        DROP TABLE entries;
        ALTER TABLE entries_new RENAME TO entries;
        ${indexes}
      `);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** SQL and arguments that limit a query to one owner's entries (nothing for undefined). */
  private mine(owner: Owner): [string, string[]] {
    return owner === undefined ? ["", []] : [" AND owner = ?", [owner]];
  }

  /* ---------------------------------------------------------------- crypto */

  private seal(meta: VaultAuthMeta, password: string): Buffer {
    return sealVaultV2(this.key, meta, password);
  }
  private open(row: Pick<Row, "id" | "owner" | "node" | "scope" | "path">, blob: Uint8Array): string | undefined {
    return openVault(this.key, row.id, blob, { id: row.id, owner: row.owner, node: row.node, scope: row.scope, path: row.path });
  }

  /* ---------------------------------------------------------------- expiry */

  private expiresAt(r: Pick<Row, "remembered" | "created" | "last_used">): number | null {
    return vaultExpiry(r, this.ttlMs, this.maxMs);
  }
  private alive(r: Row): boolean {
    const e = this.expiresAt(r);
    return e === null || e > this.now();
  }
  /** Delete every expired entry; returns how many. */
  purge(): number {
    if (!this.canWrite()) return 0; // a follower hides expired entries (alive) and leaves the deleting to the writer
    const remove = () => Number(this.db
      .prepare("DELETE FROM entries WHERE remembered = 0 AND MIN(last_used + ?, created + ?) <= ?")
      .run(this.ttlMs, this.maxMs, this.now()).changes);
    return this.access ? this.access.admission.optional(remove) ?? 0 : remove();
  }

  private view(r: Row): VaultEntryView {
    return { id: r.id, node: r.node, scope: r.scope, path: r.path, remembered: !!r.remembered, createdAt: r.created, lastUsed: r.last_used, expiresAt: this.expiresAt(r) };
  }

  /* ------------------------------------------------------------------- API */

  /**
   * Save (or replace) the password for a file, or for a folder and everything
   * below it. For `scope: "folder"`, `path` is the folder.
   */
  put(node: string, p: string, password: string, o: PutOptions = {}): VaultEntryView {
    this.writing("put");
    this.purge();
    const scope: Scope = o.scope === "folder" ? "folder" : "file";
    const pth = normPath(p);
    const t = this.now();
    const owner = o.owner ?? null;
    const prev = this.db.prepare("SELECT id, node, scope, path, owner, blob FROM entries WHERE node = ? AND scope = ? AND path = ? AND owner IS ?").get(node, scope, pth, owner) as Pick<Row, "id" | "node" | "scope" | "path" | "owner" | "blob"> | undefined;
    // A row this hub cannot decrypt may be a good row under another key: never replace it. Forget it first to start again.
    if (prev && this.open(prev, prev.blob) === undefined) {
      this.unreadable.note(prev.id);
      throw new VaultKeyMismatch(prev.id);
    }
    const id = prev?.id ?? randomUUID();
    const remembered = o.remember ? 1 : 0;
    const created = t; // typing a password again starts a fresh lifetime (and replaces a remembered one when Remember is off)
    const blob = this.seal({ id, owner, node, scope, path: pth }, password);
    const fid = scope === "file" ? o.fid ?? null : null;
    // One statement, so a row another process added meanwhile is replaced, not a UNIQUE error. The id goes with the
    // blob (it is the blob's authenticated data); it changes only when such a row came in between.
    this.db
      .prepare(
        `INSERT INTO entries (id, node, scope, path, fid, owner, remembered, created, last_used, blob) VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (ifnull(owner, ''), node, scope, path) DO UPDATE SET id = excluded.id, fid = excluded.fid, remembered = excluded.remembered, created = excluded.created, last_used = excluded.last_used, blob = excluded.blob`,
      )
      .run(id, node, scope, pth, fid, owner, remembered, created, t, blob);
    return this.view({ id, node, scope, path: pth, fid, owner, remembered, created, last_used: t, blob });
  }

  /**
   * The password for this file: its own entry, else the same device+inode+size under
   * another path (renamed or moved), else the nearest folder entry above it.
   * A use refreshes the sliding TTL (never past the absolute cap); `touch: false` peeks without counting as a use.
   * Only `owner`'s entries are looked at.
   */
  get(node: string, p: string, fid?: string, touch = true, owner?: Owner): { password: string; id: string; remembered: boolean; scope: Scope; created: number } | undefined {
    this.purge();
    if (!this.tableReady()) return undefined;
    const pth = normPath(p);
    const [w, a] = this.mine(owner);
    // Rows that expired or do not decrypt are skipped, so a hidden row never blocks the next candidate (the fid match or a folder entry).
    let found: { row: Row; password: string } | undefined;
    const usable = (row: Row | undefined) => {
      if (!row || !this.alive(row)) return false;
      const password = this.open(row, row.blob);
      if (password === undefined) {
        this.unreadable.note(row.id);
        return false; // hidden, never deleted: the key may be the wrong one, and a row that fails here may be good
      }
      found = { row, password };
      return true;
    };
    const one = (where: string, arg: string) => this.db.prepare(`SELECT * FROM entries WHERE node = ? AND ${where}${w} ORDER BY last_used DESC`).all(node, arg, ...a) as unknown as Row[];
    const first = (rows: Row[]) => rows.some((r) => usable(r));
    if (!first(one("scope = 'file' AND path = ?", pth)) && !(fid && first(one("scope = 'file' AND fid = ?", fid)))) {
      for (let dir = parentOf(pth); ; dir = parentOf(dir)) {
        if (first(one("scope = 'folder' AND path = ?", dir)) || dir === "/") break;
      }
    }
    if (!found) return undefined;
    const { row, password } = found as { row: Row; password: string };
    if (touch) {
      const id = row.id;
      if (this.access) {
        if (this.canWrite()) this.access.admission.optional(() => this.touch(id));
      } else this.touch(id);
    }
    return { password, id: row.id, remembered: !!row.remembered, scope: row.scope, created: row.created };
  }

  /**
   * Record a use: pushes the sliding expiry out (never past the absolute cap). An entry that has expired meanwhile
   * (a long proxied request) is not revived: the update then changes nothing.
   */
  touch(id: string) {
    this.writing("touch");
    const t = this.now();
    this.db
      .prepare("UPDATE entries SET last_used = ? WHERE id = ? AND (remembered = 1 OR (last_used + ? > ? AND created + ? > ?))")
      .run(t, id, this.ttlMs, t, this.maxMs, t);
  }

  /** Extend an entry from the settings page, while preserving its absolute lifetime cap. */
  extend(id: string, owner?: Owner): VaultEntryView | undefined {
    this.writing("extend");
    this.purge();
    const [w, a] = this.mine(owner);
    const row = this.db.prepare(`SELECT * FROM entries WHERE id = ?${w}`).get(id, ...a) as Row | undefined;
    if (!row || !this.alive(row)) return undefined;
    this.touch(id);
    const updated = this.db.prepare("SELECT * FROM entries WHERE id = ?").get(id) as Row | undefined;
    return updated ? this.view(updated) : undefined;
  }

  /** Every stored row with its ciphertext, in id order. For the transfer tool and the tests; it neither purges nor writes. */
  rows(): VaultRawRow[] {
    if (!this.tableReady()) return [];
    return (this.db.prepare("SELECT * FROM entries ORDER BY id").all() as unknown as Row[]).map((r) => ({
      id: r.id, node: r.node, scope: r.scope, path: r.path, fid: r.fid, owner: r.owner, remembered: !!r.remembered,
      created: r.created, lastUsed: r.last_used, blob: Buffer.from(r.blob),
    }));
  }

  /** True if any entry exists for the node (lets the hub skip an inode lookup when there is nothing to find). */
  hasNode(node: string, owner?: Owner): boolean {
    if (!this.tableReady()) return false;
    const [w, a] = this.mine(owner);
    return this.db.prepare(`SELECT 1 FROM entries WHERE node = ?${w} LIMIT 1`).get(node, ...a) !== undefined;
  }

  /**
   * The vault answers a read: one row of the file is read. It writes nothing and purges nothing (the readiness check calls it every few seconds), and it throws when
   * the file cannot be read.
   */
  probe(): void {
    this.db.prepare("SELECT 1 FROM entries LIMIT 1").get();
  }

  list(owner?: Owner): VaultEntryView[] {
    this.purge();
    if (!this.tableReady()) return [];
    const [w, a] = this.mine(owner);
    // A row this hub cannot decrypt is listed with `undecryptable`, so it can be seen and forgotten. The list never returns the plaintext.
    return (this.db.prepare(`SELECT * FROM entries WHERE 1${w} ORDER BY last_used DESC`).all(...a) as unknown as Row[]).filter((r) => this.alive(r)).map((r) => {
      const v = this.view(r);
      if (this.open(r, r.blob) !== undefined) return v;
      this.unreadable.note(r.id);
      return { ...v, undecryptable: true as const };
    });
  }

  /** `ifCreated` limits the delete to the row saved at that time: a password saved again since (same id) stays. */
  forget(id: string, owner?: Owner, ifCreated?: number): boolean {
    this.writing("forget");
    const [w, a] = this.mine(owner);
    const c = ifCreated === undefined ? "" : " AND created = ?";
    return Number(this.db.prepare(`DELETE FROM entries WHERE id = ?${w}${c}`).run(id, ...a, ...(ifCreated === undefined ? [] : [ifCreated])).changes) > 0;
  }

  /**
   * "Forget saved password" for a file or folder: removes its own entry, every
   * entry beneath it, and any folder entry above it that would still unlock it.
   */
  forgetPath(node: string, p: string, owner?: Owner): number {
    this.writing("forgetPath");
    const pth = normPath(p);
    const [w, a] = this.mine(owner);
    const rows = this.db.prepare(`SELECT id, scope, path FROM entries WHERE node = ?${w}`).all(node, ...a) as unknown as Pick<Row, "id" | "scope" | "path">[];
    let n = 0;
    for (const r of rows) {
      const below = r.path === pth || r.path.startsWith(pth === "/" ? "/" : pth + "/");
      const covers = r.scope === "folder" && (r.path === "/" || pth.startsWith(r.path + "/"));
      if ((below || covers) && this.forget(r.id)) n++;
    }
    return n;
  }

  forgetAll(owner?: Owner): number {
    this.writing("forgetAll");
    const [w, a] = this.mine(owner);
    return Number(this.db.prepare(`DELETE FROM entries WHERE 1${w}`).run(...a).changes);
  }

  /**
   * How many live entries have no owner: saved with sign-in off. With sign-in on they serve nobody; the hub says how many at start and
   * an administrator can forget them (`forgetUnowned`).
   */
  countUnowned(): number {
    this.purge();
    if (!this.tableReady()) return 0;
    const rows = this.db.prepare("SELECT * FROM entries WHERE owner IS NULL").all() as unknown as Row[];
    return rows.filter((r) => this.alive(r)).length;
  }

  /** Deletes every entry without an owner (saved with sign-in off); returns how many. Entries of accounts stay. */
  forgetUnowned(): number {
    this.writing("forgetUnowned");
    return Number(this.db.prepare("DELETE FROM entries WHERE owner IS NULL").run().changes);
  }

  /**
   * Re-seals every readable v1 row to v2 (authenticated metadata AAD) inside one transaction.
   * Rows already at v2 are left untouched. Unreadable rows (e.g. encrypted under another key) are kept and counted as `skipped`.
   */
  upgradeToV2(): VaultUpgradeResult {
    this.writing("upgradeToV2");
    let upgraded = 0;
    let alreadyV2 = 0;
    let skipped = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT id, node, scope, path, owner, blob FROM entries").all() as unknown as Pick<Row, "id" | "node" | "scope" | "path" | "owner" | "blob">[];
      const update = this.db.prepare("UPDATE entries SET blob = ? WHERE id = ? AND blob = ?");
      for (const r of rows) {
        if (vaultBlobVersion(r.blob) === 2) {
          alreadyV2++;
          continue;
        }
        const meta: VaultAuthMeta = { id: r.id, owner: r.owner, node: r.node, scope: r.scope, path: r.path };
        const pw = openVaultV1(this.key, r.id, r.blob);
        if (pw === undefined) {
          skipped++;
          continue;
        }
        const v2Blob = sealVaultV2(this.key, meta, pw);
        update.run(v2Blob, r.id, r.blob);
        upgraded++;
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { upgraded, alreadyV2, skipped };
  }

  /**
   * Re-seals every readable v2 row back to v1 (row id only as AAD) inside one transaction.
   * Rows already at v1 are left untouched. Unreadable rows are kept and counted as `skipped`.
   */
  downgradeToV1(): VaultDowngradeResult {
    this.writing("downgradeToV1");
    let downgraded = 0;
    let alreadyV1 = 0;
    let skipped = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare("SELECT id, node, scope, path, owner, blob FROM entries").all() as unknown as Pick<Row, "id" | "node" | "scope" | "path" | "owner" | "blob">[];
      const update = this.db.prepare("UPDATE entries SET blob = ? WHERE id = ? AND blob = ?");
      for (const r of rows) {
        if (vaultBlobVersion(r.blob) === 1) {
          alreadyV1++;
          continue;
        }
        const meta: VaultAuthMeta = { id: r.id, owner: r.owner, node: r.node, scope: r.scope, path: r.path };
        const pw = openVaultV2(this.key, meta, r.blob);
        if (pw === undefined) {
          skipped++;
          continue;
        }
        const v1Blob = sealVaultV1(this.key, r.id, pw);
        update.run(v1Blob, r.id, r.blob);
        downgraded++;
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { downgraded, alreadyV1, skipped };
  }
}
