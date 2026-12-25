import { randomUUID } from "node:crypto";
import type { StoreMethods } from "./index.ts";
import type { PostgresDatabase } from "./postgres.ts";
import {
  DEFAULT_MAX_MS, DEFAULT_TTL_MS, NotWriter, UNREADABLE_WARN_AFTER, UnreadableRows, VaultKeyMismatch, normPath,
  openVault, openVaultV1, openVaultV2, sealVaultV1, sealVaultV2, vaultBlobVersion, vaultExpiry, vaultKey,
  type Owner, type PutOptions, type Scope, type Vault, type VaultAuthMeta, type VaultDowngradeResult,
  type VaultEntryView, type VaultRawRow, type VaultUpgradeResult,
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
  /** Whether close() also closes the database pool. Default true; pass false when the hub owns the shared pool. */
  closeDb?: boolean;
}

export { UNREADABLE_WARN_AFTER };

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

/** Another hub saved a row for the same key between the read and the upsert. */
class RaceRetry extends Error {}

/**
 * The vault on the shared Postgres schema (`filedeck.vault_entries`). The row ids, the unique key and the ciphertext are those
 * of the SQLite vault (format v2 binds row id, owner, node, scope and path as AES-GCM AAD; format v1 rows remain readable).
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
  private readonly unreadable: UnreadableRows;
  private readonly closeDb: boolean;
  private readonly inFlight = new Set<Promise<unknown>>();
  private fenced = false;

  constructor(private readonly db: PostgresDatabase, o: PostgresVaultOptions) {
    const secret = Buffer.from(o.secret);
    if (secret.length < 16) throw new Error("vault key must be at least 16 bytes");
    this.key = vaultKey(secret);
    this.ttlMs = o.ttlMs ?? DEFAULT_TTL_MS;
    this.maxMs = o.maxMs ?? DEFAULT_MAX_MS;
    this.now = o.now ?? Date.now;
    this.canWrite = o.canWrite ?? (() => true);
    this.closeDb = o.closeDb ?? true;
    this.unreadable = new UnreadableRows(o.warn ?? ((line) => console.warn(line)));
  }

  /**
   * A row this hub cannot decrypt is hidden from a lookup, never removed: another hub with the right key (a rolling update, a bad Secret on one
   * pod) still reads it. Many such rows mean a wrong key, so the hub says so once. Expiry or a forget removes the row.
   */
  private noteUnreadable(id: string): void {
    this.unreadable.note(id);
  }

  private writable(): boolean {
    return !this.fenced && this.canWrite();
  }

  private writing(what: string) {
    if (!this.writable()) throw new NotWriter(what);
  }

  private trackWrite<T>(what: string, run: () => Promise<T>): Promise<T> {
    if (!this.writable()) return Promise.reject(new NotWriter(what));
    const work = run();
    this.inFlight.add(work);
    const cleanup = () => { this.inFlight.delete(work); };
    work.then(cleanup, cleanup);
    return work;
  }

  fenceWrites(): void {
    this.fenced = true;
  }

  /** Stop new vault writes and wait for in-flight writes to settle (requirement 10). */
  async drain(): Promise<void> {
    this.fenced = true;
    while (this.inFlight.size) {
      await Promise.allSettled([...this.inFlight]);
    }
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
    await this.drain();
    if (this.closeDb) await this.db.close();
  }

  /** The vault answers a read. It writes and purges nothing (the readiness check calls it), and it throws when the database cannot be read. */
  async probe(): Promise<void> {
    await this.db.query("SELECT 1 FROM filedeck.vault_entries LIMIT 1");
  }

  /** Deletes every expired entry; returns how many. A fenced process deletes nothing: it hides expired entries instead. */
  async purge(): Promise<number> {
    if (!this.writable()) return 0;
    return this.trackWrite("purge", async () => {
      const { rowCount } = await this.db.query(
        "DELETE FROM filedeck.vault_entries WHERE NOT remembered AND least(last_used + $1::bigint, created + $2::bigint) <= $3::bigint",
        [this.ttlMs, this.maxMs, this.now()],
      );
      return rowCount ?? 0;
    });
  }

  put(node: string, p: string, password: string, o: PutOptions = {}): Promise<VaultEntryView> {
    return this.trackWrite("put", async () => {
      await this.purge();
      const scope: Scope = o.scope === "folder" ? "folder" : "file";
      const pth = normPath(p);
      const t = this.now();
      const owner = o.owner ?? null;
      const remembered = !!o.remember;
      // Only a file entry keeps the file id (device, inode and size). It lets a renamed or moved file find its entry; a folder entry has none.
      const fid = scope === "file" ? o.fid ?? null : null;
      // A row another hub adds between the read of the old id and the insert is replaced by the upsert, not a unique error. The id
      // goes with the blob (it is the blob's associated data) and changes only when such a row came in between. Another hub
      // can also delete the row and add a row with the same id again; one retry then settles it.
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.db.transaction(async (tx) => {
            const { rows: [prev] } = await tx.query<{ id: string; node: string; scope: Scope; path: string; owner: string | null; blob: Buffer }>(
              "SELECT id, node, scope, path, owner, blob FROM filedeck.vault_entries WHERE node = $1 AND scope = $2 AND path = $3 AND owner IS NOT DISTINCT FROM $4 FOR UPDATE",
              [node, scope, pth, owner],
            );
            // A row this hub cannot decrypt may be a good row under another hub's key: never replace it. Forget it first to start again.
            if (prev) {
              const prevMeta: VaultAuthMeta = {
                id: prev.id,
                owner: prev.owner ?? owner,
                node: prev.node ?? node,
                scope: prev.scope ?? scope,
                path: prev.path ?? pth,
              };
              if (openVault(this.key, prev.id, prev.blob, prevMeta) === undefined) {
                this.noteUnreadable(prev.id);
                throw new VaultKeyMismatch(prev.id);
              }
            }
            const id = prev?.id ?? randomUUID();
            const blob = sealVaultV2(this.key, { id, owner, node, scope, path: pth }, password);
            // The update applies only to the ciphertext read above. When another hub saved a row for this key in between, nothing is
            // written and the next attempt reads that row (and refuses to replace it if this hub cannot decrypt it).
            const { rowCount } = await tx.query(`
              INSERT INTO filedeck.vault_entries (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
              ON CONFLICT ((coalesce(owner, '')), node, scope, path) DO UPDATE SET id = excluded.id, fid = excluded.fid,
                remembered = excluded.remembered, created = excluded.created, last_used = excluded.last_used, blob = excluded.blob
                WHERE filedeck.vault_entries.blob = $11::bytea
            `, [id, node, scope, pth, fid, owner, remembered, t, t, blob, prev?.blob ?? null]);
            if (!rowCount) throw new RaceRetry();
            return { id, node, scope, path: pth, remembered, createdAt: t, lastUsed: t, expiresAt: vaultExpiry({ remembered, created: t, last_used: t }, this.ttlMs, this.maxMs) };
          });
        } catch (e) {
          if (attempt < 2 && (e instanceof RaceRetry || (e as { code?: unknown }).code === UNIQUE_VIOLATION)) continue;
          if (e instanceof RaceRetry) throw new Error("vault: the saved password changed on another hub while saving; try again");
          throw e;
        }
      }
    });
  }

  async get(node: string, p: string, fid?: string, touch = true, owner?: Owner) {
    await this.purge();
    const pth = normPath(p);
    const [w, a] = this.mine(owner, 3);
    const one = async (where: string, arg: string) => {
      const { rows } = await this.db.query<Row>(
        `SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE node = $1 AND ${where}${w} ORDER BY last_used DESC`,
        [node, arg, ...a],
      );
      return rows;
    };
    // Rows that expired or do not decrypt are skipped, so a hidden row never blocks the next candidate (the fid match or a folder entry).
    let found: { row: Row; password: string } | undefined;
    const first = (rows: Row[]) => rows.some((r) => {
      if (!this.alive(r)) return false;
      const pw = openVault(this.key, r.id, r.blob, { id: r.id, owner: r.owner, node: r.node, scope: r.scope, path: r.path });
      if (pw === undefined) {
        this.noteUnreadable(r.id);
        return false;
      }
      found = { row: r, password: pw };
      return true;
    });
    if (!first(await one("scope = 'file' AND path = $2", pth)) && !(fid && first(await one("scope = 'file' AND fid = $2", fid)))) {
      for (let dir = parentOf(pth); ; dir = parentOf(dir)) {
        if (first(await one("scope = 'folder' AND path = $2", dir)) || dir === "/") break;
      }
    }
    if (!found) return undefined;
    const { row, password } = found as { row: Row; password: string };
    if (touch && this.writable()) await this.touch(row.id).catch(() => undefined);
    return { password, id: row.id, remembered: row.remembered, scope: row.scope, created: Number(row.created) };
  }

  touch(id: string): Promise<void> {
    return this.trackWrite("touch", async () => {
      // Never move a use backwards: two hubs with a small clock difference keep the later one. An entry that expired meanwhile
      // (a long proxied request) is not revived.
      await this.db.query(
        `UPDATE filedeck.vault_entries SET last_used = greatest(last_used, $1::bigint)
         WHERE id = $2 AND (remembered OR (last_used + $3::bigint > $1::bigint AND created + $4::bigint > $1::bigint))`,
        [this.now(), id, this.ttlMs, this.maxMs],
      );
    });
  }

  extend(id: string, owner?: Owner): Promise<VaultEntryView | undefined> {
    return this.trackWrite("extend", async () => {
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
    });
  }

  async hasNode(node: string, owner?: Owner): Promise<boolean> {
    const [w, a] = this.mine(owner, 2);
    const { rowCount } = await this.db.query(`SELECT 1 FROM filedeck.vault_entries WHERE node = $1${w} LIMIT 1`, [node, ...a]);
    return rowCount === 1;
  }

  /** Rows this hub cannot decrypt are listed with `undecryptable`, so they can be seen and forgotten. They stay in the table until expiry or a forget. */
  async list(owner?: Owner): Promise<VaultEntryView[]> {
    await this.purge();
    const [w, a] = this.mine(owner, 1);
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE true${w} ORDER BY last_used DESC`, a);
    return rows.filter((r) => this.alive(r)).map((r) => {
      const v = this.view(r);
      if (openVault(this.key, r.id, r.blob, { id: r.id, owner: r.owner, node: r.node, scope: r.scope, path: r.path }) !== undefined) return v;
      this.noteUnreadable(r.id);
      return { ...v, undecryptable: true as const };
    });
  }

  /** `ifCreated` limits the removal to the row saved at that time: a password saved again since (same id) stays. */
  forget(id: string, owner?: Owner, ifCreated?: number): Promise<boolean> {
    return this.trackWrite("forget", async () => {
      const [w, a] = this.mine(owner, 2);
      const c = ifCreated === undefined ? "" : ` AND created = $${a.length + 2}::bigint`;
      const { rowCount } = await this.db.query(`DELETE FROM filedeck.vault_entries WHERE id = $1${w}${c}`, [id, ...a, ...(ifCreated === undefined ? [] : [ifCreated])]);
      return (rowCount ?? 0) > 0;
    });
  }

  /** "Forget saved password" for a file or folder: its own entry, every entry below it, and any folder entry above it that would still unlock it. */
  forgetPath(node: string, p: string, owner?: Owner): Promise<number> {
    return this.trackWrite("forgetPath", async () => {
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
    });
  }

  forgetAll(owner?: Owner): Promise<number> {
    return this.trackWrite("forgetAll", async () => {
      const [w, a] = this.mine(owner, 1);
      const { rowCount } = await this.db.query(`DELETE FROM filedeck.vault_entries WHERE true${w}`, a);
      return rowCount ?? 0;
    });
  }

  /** How many live entries have no owner: saved with sign-in off. */
  async countUnowned(): Promise<number> {
    await this.purge();
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries WHERE owner IS NULL`);
    return rows.filter((r) => this.alive(r)).length;
  }

  forgetUnowned(): Promise<number> {
    return this.trackWrite("forgetUnowned", async () => {
      const { rowCount } = await this.db.query("DELETE FROM filedeck.vault_entries WHERE owner IS NULL");
      return rowCount ?? 0;
    });
  }

  /** Every stored row with its ciphertext, in id order. For the transfer tool and the tests; it neither purges nor writes. */
  async rows(): Promise<VaultRawRow[]> {
    const { rows } = await this.db.query<Row>(`SELECT ${COLUMNS} FROM filedeck.vault_entries ORDER BY id COLLATE "C"`);
    return rows.map((r) => ({
      id: r.id, node: r.node, scope: r.scope, path: r.path, fid: r.fid, owner: r.owner, remembered: r.remembered,
      created: Number(r.created), lastUsed: Number(r.last_used), blob: Buffer.from(r.blob),
    }));
  }

  /**
   * Re-seals every readable v1 row to v2 (authenticated metadata AAD) using compare-and-swap on the previous blob.
   * Rows already at v2 are left untouched. Unreadable rows are kept and counted as `skipped`.
   */
  upgradeToV2(): Promise<VaultUpgradeResult> {
    return this.trackWrite("upgradeToV2", async () => {
      let upgraded = 0;
      let alreadyV2 = 0;
      let skipped = 0;
      await this.db.transaction(async (tx) => {
        const { rows } = await tx.query<Pick<Row, "id" | "node" | "scope" | "path" | "owner" | "blob">>(
          "SELECT id, node, scope, path, owner, blob FROM filedeck.vault_entries FOR UPDATE",
        );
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
          const { rowCount } = await tx.query(
            "UPDATE filedeck.vault_entries SET blob = $1 WHERE id = $2 AND blob = $3::bytea",
            [v2Blob, r.id, r.blob],
          );
          if (rowCount) upgraded++;
          else skipped++;
        }
      });
      return { upgraded, alreadyV2, skipped };
    });
  }

  /**
   * Re-seals every readable v2 row back to v1 (row id only as AAD) using compare-and-swap on the previous blob.
   * Rows already at v1 are left untouched. Unreadable rows are kept and counted as `skipped`.
   */
  downgradeToV1(): Promise<VaultDowngradeResult> {
    return this.trackWrite("downgradeToV1", async () => {
      let downgraded = 0;
      let alreadyV1 = 0;
      let skipped = 0;
      await this.db.transaction(async (tx) => {
        const { rows } = await tx.query<Pick<Row, "id" | "node" | "scope" | "path" | "owner" | "blob">>(
          "SELECT id, node, scope, path, owner, blob FROM filedeck.vault_entries FOR UPDATE",
        );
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
          const { rowCount } = await tx.query(
            "UPDATE filedeck.vault_entries SET blob = $1 WHERE id = $2 AND blob = $3::bytea",
            [v1Blob, r.id, r.blob],
          );
          if (rowCount) downgraded++;
          else skipped++;
        }
      });
      return { downgraded, alreadyV1, skipped };
    });
  }
}

const parentOf = (p: string) => normPath(p.slice(0, Math.max(0, p.lastIndexOf("/"))));
