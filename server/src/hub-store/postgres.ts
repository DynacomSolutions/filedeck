import pg from "pg";
import type { PoolClient, QueryResultRow } from "pg";
import type { PostgresConnection } from "./settings.ts";
import { migrations } from "./schema.ts";

export interface PostgresSession {
  query<Row extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface PostgresDatabase extends PostgresSession {
  transaction<T>(run: (session: PostgresSession) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PostgresError extends Error {
  readonly code?: string;

  constructor(error: unknown) {
    super("FileDeck Postgres operation failed");
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)) this.code = code;
  }
}

export function createPostgresDatabase(connection: PostgresConnection): PostgresDatabase {
  const pool = new pg.Pool(connection.poolOptions());
  // pg evicts an idle client on an error. A later query checks the current connection.
  pool.on("error", () => {});
  const session = (client: PoolClient | pg.Pool): PostgresSession => ({
    async query<Row extends QueryResultRow>(sql: string, values?: unknown[]) {
      try {
        // Normalise pg's array result for statements that run several SQL commands.
        const result = await client.query<Row>(sql, values);
        return Array.isArray(result) ? (result.at(-1) ?? { rows: [], rowCount: null }) : result;
      } catch (error) {
        throw new PostgresError(error);
      }
    },
  });
  return {
    ...session(pool),
    async transaction(run) {
      let client: PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw new PostgresError(error);
      }
      const tx = session(client);
      let discard = false;
      // A checked-out client can disconnect while the transaction awaits external work.
      const onError = () => { discard = true; };
      client.on("error", onError);
      try {
        await tx.query("BEGIN");
        const result = await run(tx);
        await tx.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await tx.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.removeListener("error", onError);
        client.release(discard);
      }
    },
    async close() {
      try {
        await pool.end();
      } catch (error) {
        throw new PostgresError(error);
      }
    },
  };
}

export async function schemaVersions(session: PostgresSession): Promise<number[]> {
  const { rows } = await session.query<{ version: number }>("SELECT version FROM filedeck.schema_migrations ORDER BY version");
  return rows.map(({ version }) => version);
}

export async function runtimeRoleAllowed(session: PostgresSession, login?: string): Promise<boolean> {
  const { rows } = await session.query<{ valid: boolean }>(`
    SELECT r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
      AND r.oid <> d.datdba
      AND NOT EXISTS (SELECT FROM pg_roles p WHERE p.oid <> r.oid AND pg_has_role(r.oid, p.oid, 'MEMBER'))
      AND NOT EXISTS (
        SELECT FROM pg_namespace n WHERE n.nspowner = r.oid AND n.nspname !~ '^pg_temp_'
      ) AS valid
    FROM pg_roles r CROSS JOIN pg_database d
    WHERE r.rolname = coalesce($1::name, current_user) AND d.datname = current_database()
  `, [login ?? null]);
  return rows[0]?.valid === true;
}

/** The database owner is the migrator. Check the schema before granting access to any existing object. */
export async function checkPostgresOwnership(session: PostgresSession): Promise<void> {
  const { rows } = await session.query<{ valid: boolean }>(`
    SELECT NOT EXISTS (
      SELECT FROM pg_namespace n CROSS JOIN pg_database d
      WHERE n.nspname = 'filedeck' AND d.datname = current_database() AND (
        n.nspowner <> d.datdba
        OR EXISTS (SELECT FROM pg_class c WHERE c.relnamespace = n.oid AND c.relowner <> d.datdba)
        OR EXISTS (SELECT FROM pg_proc p WHERE p.pronamespace = n.oid AND p.proowner <> d.datdba)
        OR EXISTS (SELECT FROM pg_type t WHERE t.typnamespace = n.oid AND t.typowner <> d.datdba)
      )
    ) AS valid
  `);
  if (rows[0]?.valid !== true) throw new Error("FileDeck Postgres objects must belong to the migrator");
}

/** Run at startup and during readiness checks through the writable pooler. */
export async function checkPostgresSchema(session: PostgresSession): Promise<void> {
  const { rows } = await session.query<{ valid: boolean }>(`
    SELECT current_user = session_user AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
      AND NOT has_database_privilege(current_user, current_database(), 'CREATE, TEMPORARY')
      AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(current_user, n.oid, 'CREATE'))
      AS valid
  `);
  if (rows[0]?.valid !== true || !await runtimeRoleAllowed(session)) {
    throw new Error("FileDeck Postgres needs a restricted runtime login on a writable database");
  }
  await checkPostgresOwnership(session);
  const versions = await schemaVersions(session);
  if (versions.length !== migrations.length || versions.some((version, i) => version !== migrations[i]?.version)) {
    throw new Error("FileDeck Postgres schema version is incompatible");
  }
}

export async function openPostgresRuntime(connection: PostgresConnection): Promise<PostgresDatabase> {
  const database = createPostgresDatabase(connection);
  try {
    await checkPostgresSchema(database);
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}
