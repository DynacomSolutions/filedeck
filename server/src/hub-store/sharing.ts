import type { DatabaseSync } from "node:sqlite";
import type { Identity } from "../auth/identity.ts";
import type { Awaitable } from "./index.ts";
import { authChangeTransaction } from "./postgres-auth.ts";
import { checkPostgresAuthDurability, type PostgresDatabase, type PostgresSession } from "./postgres.ts";
import type { SqliteStoreAccess } from "./sqlite-fence.ts";

type ShareOwner = Pick<Identity, "kind" | "name" | "epoch">;
export type ShareSummary = { id: string; label: string; node: string | null; expiresAt: number };
type StoredShare = ShareSummary & ShareOwner & { digest: Uint8Array };

export interface ShareTokenStore {
  insert(share: StoredShare, now: number): Awaitable<boolean>;
  list(owner: ShareOwner): Awaitable<ShareSummary[]>;
  revoke(owner: ShareOwner, id: string): Awaitable<boolean>;
  find(id: string | undefined, digest: Buffer, now: number): Awaitable<StoredShare | undefined>;
  live(id: string, now: number, signal?: AbortSignal): Awaitable<boolean>;
  prune?: (before: number) => Awaitable<unknown>;
}

const SHARE_LIMIT = 20;
const SAFE_INTEGER_RANGE = `BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}`;
const VALID_SHARE_EXPIRY = `typeof(expiresAt) = 'integer' AND expiresAt ${SAFE_INTEGER_RANGE}`;

export function sqliteShareTokens(db: DatabaseSync, access?: SqliteStoreAccess): ShareTokenStore {
  if (!access?.readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS share_tokens (
      id TEXT PRIMARY KEY, digest BLOB NOT NULL UNIQUE CHECK (length(digest) = 32),
      kind TEXT NOT NULL, name TEXT NOT NULL, epoch INTEGER NOT NULL,
      label TEXT NOT NULL, node TEXT, expiresAt INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS share_tokens_owner ON share_tokens(kind, name);
    CREATE INDEX IF NOT EXISTS share_tokens_expiry ON share_tokens(expiresAt);
    CREATE INDEX IF NOT EXISTS share_tokens_legacy_lookup
      ON share_tokens(substr(hex(digest), 1, 24)) WHERE length(id) = 36;
  `);
  const live = db.prepare("SELECT 1 FROM share_tokens WHERE id = ? AND expiresAt > ?");
  return {
    insert({ id, digest, kind, name, epoch, label, node, expiresAt }, now) {
      // SQLite serialises the count and insertion in one write statement.
      return db.prepare(`
        INSERT INTO share_tokens
        SELECT ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT count(*) FROM share_tokens WHERE kind = ? AND name = ? AND epoch = ? AND expiresAt > ?) < ?
      `).run(id, digest, kind, name, epoch, label, node, expiresAt, kind, name, epoch, now, SHARE_LIMIT).changes !== 0;
    },
    list({ kind, name, epoch }) {
      return db.prepare(`
        SELECT id, label, node, expiresAt FROM share_tokens
        WHERE kind = ? AND name = ? AND epoch = ? AND ${VALID_SHARE_EXPIRY} ORDER BY expiresAt DESC, id LIMIT ?
      `).all(kind, name, epoch, SHARE_LIMIT) as ShareSummary[];
    },
    revoke({ kind, name, epoch }, id) {
      return db.prepare("DELETE FROM share_tokens WHERE id = ? AND kind = ? AND name = ? AND epoch = ?")
        .run(id, kind, name, epoch).changes !== 0;
    },
    find(id, digest, now) {
      // Old tokens have no public ID. Use the indexed digest prefix.
      const filter = id ? "id = ?" : "length(id) = 36 AND substr(hex(digest), 1, 24) = ?";
      const key = id ?? digest.subarray(0, 12).toString("hex").toUpperCase();
      return db.prepare(`
        SELECT id, digest, kind, name, epoch, label, node, expiresAt FROM share_tokens
        WHERE ${filter} AND digest = ? AND expiresAt > ?
          AND typeof(epoch) = 'integer' AND epoch ${SAFE_INTEGER_RANGE} AND ${VALID_SHARE_EXPIRY}
      `).get(key, digest, now) as StoredShare | undefined;
    },
    live: (id, now) => !!live.get(id, now),
    prune: access?.readOnly ? undefined : (before) => {
      const remove = () => db.prepare("DELETE FROM share_tokens WHERE expiresAt <= ?").run(before);
      if (access) access.admission.optional(remove);
      else remove();
    },
  };
}

type PostgresShare = Omit<StoredShare, "epoch" | "expiresAt"> & { epoch: string; expiresAt: string };
type PostgresSummary = Pick<PostgresShare, "id" | "label" | "node" | "expiresAt">;

export function postgresShareTokens(db: PostgresDatabase): ShareTokenStore {
  const read = <T>(run: (tx: PostgresSession) => Promise<T>, signal?: AbortSignal) => db.transaction(async (tx) => {
    if (signal) await tx.query("SET LOCAL statement_timeout = '2s'");
    await checkPostgresAuthDurability(tx);
    return run(tx);
  }, signal);
  return {
    insert({ id, digest, kind, name, epoch, label, node, expiresAt }, now) {
      // The auth transaction lock serialises the count and insertion across hubs.
      return authChangeTransaction(db, async (tx) => {
        const { rowCount } = await tx.query(`
          INSERT INTO filedeck.sharing_tokens (id, digest, kind, name, epoch, label, node, expires_at)
          SELECT $1, $2, $3, $4, $5, $6, $7, $8
          WHERE (SELECT count(*) FROM filedeck.sharing_tokens
            WHERE kind = $3 AND name = $4 AND epoch = $5 AND expires_at > $9) < $10
        `, [id, digest, kind, name, epoch, label, node, expiresAt, now, SHARE_LIMIT]);
        return rowCount === 1;
      });
    },
    list: ({ kind, name, epoch }) => read(async (tx) => {
      const { rows } = await tx.query<PostgresSummary>(`
        SELECT id, label, node, expires_at AS "expiresAt" FROM filedeck.sharing_tokens
        WHERE kind = $1 AND name = $2 AND epoch = $3 ORDER BY expires_at DESC, id LIMIT $4
      `, [kind, name, epoch, SHARE_LIMIT]);
      return rows.map((row) => ({ ...row, expiresAt: Number(row.expiresAt) }));
    }),
    revoke: ({ kind, name, epoch }, id) => authChangeTransaction(db, async (tx) => {
      const { rowCount } = await tx.query("DELETE FROM filedeck.sharing_tokens WHERE id = $1 AND kind = $2 AND name = $3 AND epoch = $4",
        [id, kind, name, epoch]);
      return rowCount === 1;
    }),
    find: (id, digest, now) => read(async (tx) => {
      const { rows: [row] } = await tx.query<PostgresShare>(`
        SELECT id, digest, kind, name, epoch, label, node, expires_at AS "expiresAt"
        FROM filedeck.sharing_tokens WHERE digest = $1 AND expires_at > $2
          AND CASE WHEN $3::text IS NULL THEN length(id) = 36 ELSE id = $3 END
      `, [digest, now, id ?? null]);
      return row && { ...row, epoch: Number(row.epoch), expiresAt: Number(row.expiresAt) };
    }),
    live: (id, now, signal) => read(async (tx) => {
      const { rowCount } = await tx.query("SELECT 1 FROM filedeck.sharing_tokens WHERE id = $1 AND expires_at > $2", [id, now]);
      return rowCount === 1;
    }, signal),
    prune: (before) => authChangeTransaction(db, (tx) => tx.query("DELETE FROM filedeck.sharing_tokens WHERE expires_at <= $1", [before])),
  };
}
