import { randomUUID } from "node:crypto";
import type { StoreMethods } from "./index.ts";
import type { PostgresDatabase } from "./postgres.ts";
import {
  DEFAULT_MAX_MS, DEFAULT_TTL_MS, NotWriter, normPath, openVault, sealVault, vaultExpiry, vaultKey,
  type Owner, type PutOptions, type Scope, type Vault, type VaultEntryView, type VaultRawRow,
} from "../vault.ts";

export interface HubVaultStore extends StoreMethods<Pick<Vault,
  "hasNode" | "probe" | "countUnowned" | "put" | "touch" | "extend" |
  "forget" | "forgetPath" | "forgetAll" | "forgetUnowned" | "purge" | "close" | "rows"
>> {
  readonly persistent: boolean;
  readonly ttlMs: number;
  readonly maxMs: number;
  /** Check expiry without writing when touch is false. */
  get: StoreMethods<Pick<Vault, "get">>["get"];
  /** Read live entries without purging expired rows. */
  list: StoreMethods<Pick<Vault, "list">>["list"];
}

export interface PostgresVaultOptions {
  /** The secret the AES key comes from (at least 16 bytes). Every hub of one database must use the same one. */
  secret: string | Buffer;
  ttlMs?: number;
  maxMs?: number;
  now?: () => number;
  /**
   * False while a durable fence forbids writes. Every write method then throws `NotWriter`, and a read hides expired entries
   * instead of deleting them or recording a use.
   */
  canWrite?: () => boolean;
  /** Receives the one-line warning about rows this hub cannot decrypt (no secret in it). Default: the console. */
  warn?: (line: string) => void;
}

/** How many different rows may fail to decrypt before the hub says so: a wrong key fails every row, a damaged row only one. */
export const UNREADABLE_WARN_AFTER = 3;

interface Row {
  id: string;
  node: string;
  scope: Scope;
  path: string;
  fid: string | null;
  owner: string | null;
  remembered: boolean;
  created: string;
  last_used: string;
  blob: Buffer;
}

const COLUMNS = "id, node, scope, path, fid, owner, remembered, created, last_used, blob";
const UNIQUE_VIOLATION = "23505";

/**
 * The vault on the shared Postgres schema (`filedeck.vault_entries`). The row ids, the unique key and the ciphertext are those
 * of the SQLite vault, so a row copied between the two stays valid: the AES-GCM associated data is the row id alone.
 *
 * Two hubs use it at once. No state is local to a process: a put is one upsert on the unique key, a use is one update, a
 * delete of a bad row compares the ciphertext it read, and an extension locks its row.
 */
export class PostgresVault implements HubVaultStore {
  readonly persistent = true;
  readonly ttlMs: number;
  readonly maxMs: number;
  private readonly key: Buffer;
  private readonly now: () => number;
  private readonly canWrite: () => boolean;
  private readonly warn: (line: string) => void;
  private readonly unreadable = new Set<string>();

  constructor(private readonly db: PostgresDatabase, o: PostgresVaultOptions) {
    const secret = Buffer.from(o.secret);
    if (secret.length < 16) throw new Error("vault key must be at least 16 bytes");
    this.key = vaultKey(secret);
    this.ttlMs = o.ttlMs ?? DEFAULT_TTL_MS;
    this.maxMs = o.maxMs ?? DEFAULT_MAX_MS;
    this.now = o.now ?? Date.now;
    this.canWrite = o.canWrite ?? (() => true);
    this.warn = o.warn ?? ((line) => console.warn(line));
  }

  /**
   * A row this hub cannot decrypt is hidden, never removed: another hub with the right key (a rolling update, a bad Secret on one
   * pod) still reads it. Many such rows mean a wrong key, so the hub says so once. Expiry or a forget removes the row.
   */
  private noteUnreadable(id: string): void {
    if (this.unreadable.size > UNREADABLE_WARN_AFTER) return;
    this.unreadable.add(id);
    if (this.unreadable.size > UNREADABLE_WARN_AFTER) {
      this.warn(`vault: more than ${UNREADABLE_WARN_AFTER} saved passwords cannot be decrypted with this hub's vault key. Check that every hub of the database uses the same FILEDECK_VAULT_KEY. The rows are kept.`);
    }
  }

  private writing(what: string) {
    if (!this.canWrite()) throw new NotWriter(what);
  }

  private mine(owner: Owner, from: number): [string, unknown[]] {
    return owner === undefined ? ["", []] : [` AND owner = $${from}`, [owner]];
  }

  private expiresAt(r: Row): number | null {
    return vaultExpiry({ remembered: r.remembered, created: Number(r.created), last_used: Number(r.last_used) }, this.ttlMs, this.maxMs);
  }
  private alive(r: Row): boolean {
    const e = this.expiresAt(r);
    return e === null || e > this.now();
  }
  private view(r: Row): VaultEntryView {
    return {
      id: r.id, node: r.node, scope: r.scope, path: r.path, remembered: r.remembered,
      createdAt: Number(r.created), lastUsed: Number(r.last_used), expiresAt: this.expiresAt(r),
    };
  }

  async close(): Promise<void> {
    await this.db.close();
  }

  /** The vault answers a read. It writes and purges nothing (the readiness check calls it), and it throws when the database cannot be read. */
  async probe(): Promise<void> {
    await this.db.query("SELECT 1 FROM filedeck.vault_entries LIMIT 1");
  }

  /** Deletes every expired entry; returns how many. A fenced process deletes nothing: it hides expired entries instead. */
  async purge(): Promise<number> {
    if (!this.canWrite()) return 0;
    const { rowCount } = await this.db.query(
      "DELETE FROM filedeck.vault_entries WHERE NOT remembered AND least(last_used + $1::bigint, created + $2::bigint) <= $3::bigint",
      [this.ttlMs, this.maxMs, this.now()],
    );
    return rowCount ?? 0;
  }

  async put(node: string, p: string, password: string, o: PutOptions = {}): Promise<VaultEntryView> {
    this.writing("put");
    await this.purge();
    const scope: Scope = o.scope === "folder" ? "folder" : "file";
    const pth = normPath(p);
    const t = this.now();
    const owner = o.owner ?? null;
    const remembered = !!o.remember;
    const fid = scope === "file" ? o.fid ?? null : null;
    // A row another hub adds between the read of the old id and the insert is replaced by the upsert, not a unique error. The id
    // goes with the blob (it is the blob's associated data) and changes only when such a row came in between. Another hub
    // can also delete the row and add a row with the same id again; one retry then settles it.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          const { rows: [prev] } = await tx.query<{ id: string }>(
            "SELECT id FROM filedeck.vault_entries WHERE node = $1 AND scope = $2 AND path = $3 AND owner IS NOT DISTINCT FROM $4",
            [node, scope, pth, owner],
          );
          const id = prev?.id ?? randomUUID();
          const blob = sealVault(this.key, id, password);
          await tx.query(`
            INSERT INTO filedeck.vault_entries (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT ((coalesce(owner, '')), node, scope, path) DO UPDATE SET id = excluded.id, fid = excluded.fid,
              remembered = excluded.remembered, created = excluded.created, last_used = excluded.last_used, blob = excluded.blob
          `, [id, node, scope, pth, fid, owner, remembered, t, t, blob]);
          return { id, node, scope, path: pth, remembered, createdAt: t, lastUsed: t, expiresAt: vaultExpiry({ remembered, created: t, last_used: t }, this.ttlMs, this.maxMs) };
        });
      } catch (e) {
        if (attempt < 2 && (e as { code?: unknown }).code === UNIQUE_VIOLATION) continue;
        throw e;
      }
    }
  }

  async get(node: string, p: string, fid?: string, touch = true, owner?: Owner) {
    await this.purge();
    const pth = normPath(p);
    const [w, a] = this.mine(owner, 3);
    const one = async (where: string, arg: string) => {
      const { rows: [row] } = await this.db.query<Row>(
        `SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE node = $1 AND ${where}${w} ORDER BY last_used DESC LIMIT 1`,
        [node, arg, ...a],
      );
      return row;
    };
    let row = await one("scope = 'file' AND path = $2", pth);
    if (!row && fid) row = await one("scope = 'file' AND fid = $2", fid);
    for (let dir = parentOf(pth); !row; dir = parentOf(dir)) {
      row = await one("scope = 'folder' AND path = $2", dir);
      if (dir === "/") break;
    }
    if (!row || !this.alive(row)) return undefined;
    const password = openVault(this.key, row.id, row.blob);
    if (password === undefined) {
      this.noteUnreadable(row.id);
      return undefined;
    }
    if (touch && this.canWrite()) await this.touch(row.id).catch(() => undefined);
    return { password, id: row.id, remembered: row.remembered, scope: row.scope, created: Number(row.created) };
  }

  async touch(id: string): Promise<void> {
    this.writing("touch");
    // Never move a use backwards: two hubs with a small clock difference keep the later one. An entry that expired meanwhile
    // (a long proxied request) is not revived.
    await this.db.query(
      `UPDATE filedeck.vault_entries SET last_used = greatest(last_used, $1::bigint)
       WHERE id = $2 AND (remembered OR (last_used + $3::bigint > $1::bigint AND created + $4::bigint > $1::bigint))`,
      [this.now(), id, this.ttlMs, this.maxMs],
    );
  }

  async extend(id: string, owner?: Owner): Promise<VaultEntryView | undefined> {
    this.writing("extend");
    await this.purge();
    const [w, a] = this.mine(owner, 2);
    return this.db.transaction(async (tx) => {
      const { rows: [row] } = await tx.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE id = $1${w} FOR UPDATE`, [id, ...a]);
      if (!row || !this.alive(row)) return undefined;
      const { rows: [updated] } = await tx.query<Row>(
        `UPDATE filedeck.vault_entries SET last_used = greatest(last_used, $1::bigint) WHERE id = $2 RETURNING ${COLUMNS}`,
        [this.now(), id],
      );
      return updated && this.view(updated);
    });
  }

  async hasNode(node: string, owner?: Owner): Promise<boolean> {
    const [w, a] = this.mine(owner, 2);
    const { rowCount } = await this.db.query(`SELECT 1 FROM filedeck.vault_entries WHERE node = $1${w} LIMIT 1`, [node, ...a]);
    return rowCount === 1;
  }

  async list(owner?: Owner): Promise<VaultEntryView[]> {
    await this.purge();
    const [w, a] = this.mine(owner, 1);
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE true${w} ORDER BY last_used DESC`, a);
    return rows.filter((r) => this.alive(r)).map((r) => this.view(r));
  }

  /** `ifCreated` limits the removal to the row saved at that time: a password saved again since (same id) stays. */
  async forget(id: string, owner?: Owner, ifCreated?: number): Promise<boolean> {
    this.writing("forget");
    const [w, a] = this.mine(owner, 2);
    const c = ifCreated === undefined ? "" : ` AND created = $${a.length + 2}::bigint`;
    const { rowCount } = await this.db.query(`DELETE FROM filedeck.vault_entries WHERE id = $1${w}${c}`, [id, ...a, ...(ifCreated === undefined ? [] : [ifCreated])]);
    return (rowCount ?? 0) > 0;
  }

  /** "Forget saved password" for a file or folder: its own entry, every entry below it, and any folder entry above it that would still unlock it. */
  async forgetPath(node: string, p: string, owner?: Owner): Promise<number> {
    this.writing("forgetPath");
    const pth = normPath(p);
    const below = pth === "/" ? "/" : pth + "/";
    const [w, a] = this.mine(owner, 4);
    const { rowCount } = await this.db.query(`
      DELETE FROM filedeck.vault_entries WHERE node = $1${w} AND (
        path = $2 OR starts_with(path, $3)
        OR (scope = 'folder' AND (path = '/' OR starts_with($2, path || '/')))
      )
    `, [node, pth, below, ...a]);
    return rowCount ?? 0;
  }

  async forgetAll(owner?: Owner): Promise<number> {
    this.writing("forgetAll");
    const [w, a] = this.mine(owner, 1);
    const { rowCount } = await this.db.query(`DELETE FROM filedeck.vault_entries WHERE true${w}`, a);
    return rowCount ?? 0;
  }

  /** How many live entries have no owner: saved with sign-in off. */
  async countUnowned(): Promise<number> {
    await this.purge();
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE owner IS NULL`);
    return rows.filter((r) => this.alive(r)).length;
  }

  async forgetUnowned(): Promise<number> {
    this.writing("forgetUnowned");
    const { rowCount } = await this.db.query("DELETE FROM filedeck.vault_entries WHERE owner IS NULL");
    return rowCount ?? 0;
  }

  /** Every stored row with its ciphertext, in id order. For the transfer tool and the tests; it neither purges nor writes. */
  async rows(): Promise<VaultRawRow[]> {
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries ORDER BY id COLLATE "C"`);
    return rows.map((r) => ({
      id: r.id, node: r.node, scope: r.scope, path: r.path, fid: r.fid, owner: r.owner, remembered: r.remembered,
      created: Number(r.created), lastUsed: Number(r.last_used), blob: Buffer.from(r.blob),
    }));
  }
}

const parentOf = (p: string) => normPath(p.slice(0, Math.max(0, p.lastIndexOf("/"))));
