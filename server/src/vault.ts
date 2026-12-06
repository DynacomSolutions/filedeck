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
 * At rest: AES-256-GCM, a fresh 96-bit IV per row, the row id as additional
 * authenticated data (a ciphertext cannot be moved to another row). The key is
 * derived (HKDF-SHA256) from a secret supplied out of band; with no secret the
 * vault is memory only under a throw-away key and says so (`persistent: false`).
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

/** Seals a password: IV, tag and ciphertext. The row id is the only associated data, so a copied row stays valid under its id. */
export function sealVault(key: Buffer, id: string, password: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(id));
  const ct = Buffer.concat([c.update(password, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

/** The shortest sealed row: a 12 byte IV, a 16 byte tag and no text. */
export const VAULT_MIN_BLOB = 28;

/** The password of a sealed row, or undefined for a wrong key (rotated secret), a short row or a tampered row. */
export function openVault(key: Buffer, id: string, blob: Uint8Array): string | undefined {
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

  private seal(id: string, password: string): Buffer {
    return sealVault(this.key, id, password);
  }
  private open(id: string, blob: Uint8Array): string | undefined {
    return openVault(this.key, id, blob); // wrong key (rotated secret) or tampered row: treated as absent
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
    const prev = this.db.prepare("SELECT id, blob FROM entries WHERE node = ? AND scope = ? AND path = ? AND owner IS ?").get(node, scope, pth, owner) as Pick<Row, "id" | "blob"> | undefined;
    // A row this hub cannot decrypt may be a good row under another key: never replace it. Forget it first to start again.
    if (prev && this.open(prev.id, prev.blob) === undefined) {
      this.unreadable.note(prev.id);
      throw new VaultKeyMismatch(prev.id);
    }
    const id = prev?.id ?? randomUUID();
    const remembered = o.remember ? 1 : 0;
    const created = t; // typing a password again starts a fresh lifetime (and replaces a remembered one when Remember is off)
    const blob = this.seal(id, password);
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
      const password = this.open(row.id, row.blob);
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
      if (this.open(r.id, r.blob) !== undefined) return v;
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
}
