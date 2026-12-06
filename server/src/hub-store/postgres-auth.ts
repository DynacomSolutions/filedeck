import type { ActiveRootSwitch, HubAuthStore, RootSwitchEnd } from "./auth.ts";
import { checkPostgresAuthDurability, type PostgresDatabase, type PostgresSession } from "./postgres.ts";
import { AUTH_CHANGE_LOCK } from "./schema.ts";

/** The longest wait for the change lock. A holder that waits for standbys must not queue every auth write of every hub behind it. */
export const AUTH_LOCK_TIMEOUT_MS = 3000;
/**
 * The longest time of one statement, the commit included. A commit that waits for a synchronous standby longer than this is cancelled by the server.
 * The server then reports a warning after the local commit. The database wrapper turns it into `PostgresCommitUnconfirmed`, so the call fails closed.
 */
export const AUTH_STATEMENT_TIMEOUT_MS = 8000;

/** Use for each auth transaction that publishes changes. This lock stays held through commit, but never for longer than the limits above. */
export async function authChangeTransaction<T>(db: PostgresDatabase, run: (tx: PostgresSession) => Promise<T>): Promise<T> {
  const result = await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await tx.query(`SET LOCAL lock_timeout = ${AUTH_LOCK_TIMEOUT_MS}`);
    await tx.query(`SET LOCAL statement_timeout = ${AUTH_STATEMENT_TIMEOUT_MS}`);
    await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [AUTH_CHANGE_LOCK]);
    await checkPostgresAuthDurability(tx);
    await tx.query("SET LOCAL synchronous_commit = on");
    const value = await run(tx);
    await checkPostgresAuthDurability(tx);
    await tx.query("SET LOCAL client_min_messages = warning");
    // A retry can find the revocation already applied on the primary.
    // Write a WAL record so even a no-op must wait for synchronous replication.
    await tx.query("SELECT pg_logical_emit_message(true, 'filedeck.auth_commit', ''::text)");
    return value;
  });
  await checkPostgresAuthDurability(db);
  return result;
}

type RootSession = { name: string; root_switch_id: string | null; as_root_until: string | null; now: string; created: string };

export async function endSwitch(tx: PostgresSession, key: string, switchId: string, now: string): Promise<void> {
  const change: RootSwitchEnd["end"] = { key, asRoot: true };
  await tx.query("INSERT INTO filedeck.auth_changes(event, switch_id, created) VALUES ($1, $2, $3)", [JSON.stringify(change), switchId, now]);
}

export function postgresRootSwitches(db: PostgresDatabase, options: {
  idleMs: number;
  maxMs: number;
  maxSwitchMs: number;
  isAdmin: (name: string) => boolean;
}): HubAuthStore["switches"] {
  const live = async (tx: PostgresSession, key: string): Promise<RootSession | undefined> => {
    const { rows } = await tx.query<RootSession>(`
      SELECT s.name, s.root_switch_id, s.as_root_until, s.created, t.now
      FROM filedeck.sessions s
      LEFT JOIN filedeck.sys_users a ON a.name = s.name
      CROSS JOIN (SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS now) t
      WHERE s.id = $1 AND s.kind = 'sys' AND s.epoch = coalesce(a.epoch, 0)
        AND t.now - s.last_used <= $2 AND t.now - s.created < $3
        AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
    `, [key, options.idleMs, options.maxMs]);
    const row = rows[0];
    return row && options.isAdmin(row.name) ? row : undefined;
  };
  const active = async (key: string): Promise<ActiveRootSwitch | undefined> => {
    await checkPostgresAuthDurability(db);
    const row = await live(db, key);
    if (!row?.root_switch_id || row.as_root_until === null) return undefined;
    const until = Number(row.as_root_until);
    return Number.isSafeInteger(until) && until > Number(row.now)
      ? { switchId: BigInt(row.root_switch_id), asRootUntil: until }
      : undefined;
  };
  return {
    active,
    async valid(key, id) { return (await active(key))?.switchId === id; },
    allocate(key, requestedUntil) {
      if (!Number.isSafeInteger(requestedUntil)) return Promise.resolve(undefined);
      return authChangeTransaction(db, async (tx) => {
        const session = await live(tx, key);
        if (!session) return undefined;
        await tx.query("INSERT INTO filedeck.sys_users(name) VALUES ($1) ON CONFLICT DO NOTHING", [session.name]);
        await tx.query("SELECT name FROM filedeck.sys_users WHERE name = $1 FOR UPDATE", [session.name]);
        const row = await live(tx, key);
        if (!row || row.name !== session.name) return undefined;
        const now = Number(row.now);
        const until = Math.min(requestedUntil, now + options.maxSwitchMs, Number(row.created) + options.maxMs);
        if (until <= now) return undefined;
        const { rows: allocated } = await tx.query<{ last_id: string }>(`
          INSERT INTO filedeck.root_switches(name, last_id) VALUES ($1, nextval('filedeck.root_switch_id_seq'))
          ON CONFLICT (name) DO UPDATE SET last_id = excluded.last_id RETURNING last_id
        `, [row.name]);
        const id = allocated[0]!.last_id;
        const { rows: ended } = await tx.query<{ id: string; root_switch_id: string }>(`
          SELECT id, root_switch_id FROM filedeck.sessions
          WHERE kind = 'sys' AND name = $1 AND root_switch_id IS NOT NULL
        `, [row.name]);
        await tx.query(`
          UPDATE filedeck.sessions SET root_switch_id = NULL, as_root_until = NULL
          WHERE kind = 'sys' AND name = $1 AND root_switch_id IS NOT NULL
        `, [row.name]);
        await tx.query("UPDATE filedeck.sessions SET root_switch_id = $1, as_root_until = $2 WHERE id = $3", [id, until, key]);
        for (const old of ended) await endSwitch(tx, old.id, old.root_switch_id, row.now);
        return BigInt(id);
      });
    },
    expire() {
      return authChangeTransaction(db, async (tx) => {
        // RETURNING shows the new row, so read the ended switch IDs first.
        const { rows } = await tx.query<{ id: string; root_switch_id: string; now: string }>(`
          WITH t AS (SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS now),
          due AS (
            SELECT s.id, s.root_switch_id, t.now FROM filedeck.sessions s CROSS JOIN t
            WHERE s.kind = 'sys' AND s.root_switch_id IS NOT NULL AND s.as_root_until <= t.now FOR UPDATE OF s
          ), cleared AS (
            UPDATE filedeck.sessions SET root_switch_id = NULL, as_root_until = NULL FROM due WHERE sessions.id = due.id RETURNING sessions.id
          )
          SELECT id, root_switch_id, now FROM due
        `);
        for (const row of rows) await endSwitch(tx, row.id, row.root_switch_id, row.now);
        return rows.length;
      });
    },
    clear(key, id) {
      return authChangeTransaction(db, async (tx) => {
        const { rows } = await tx.query<{ now: string }>(`
          UPDATE filedeck.sessions SET root_switch_id = NULL, as_root_until = NULL
          WHERE id = $1 AND kind = 'sys' AND root_switch_id = $2
          RETURNING floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS now
        `, [key, id.toString()]);
        if (!rows[0]) return false;
        await endSwitch(tx, key, id.toString(), rows[0].now);
        return true;
      });
    },
  };
}
