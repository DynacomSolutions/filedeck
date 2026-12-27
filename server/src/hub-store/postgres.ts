import pg from "pg";
import type { PoolClient, QueryResultRow } from "pg";
import type { PostgresConnection } from "./settings.ts";
import { migrations, MIN_COMPATIBLE_SCHEMA_VERSION, runtimeSequences, runtimeTablePrivilegesFor } from "./schema.ts";

export interface PostgresSession {
  query<Row extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}

/**
 * Server-side limits of one call. They apply to the transaction of the call only (`SET LOCAL`), so they work through a pooler in
 * transaction mode. A pooler refuses the same setting as a connection startup option.
 */
export interface PostgresCallLimits {
  /** Cancel a statement that runs longer than this. */
  statementMs?: number;
  /** Cancel a statement that waits longer than this for a lock. */
  lockMs?: number;
}

export interface PostgresDatabase extends PostgresSession {
  /** With `limits`, the statement runs in a short transaction of its own that sets them first. */
  query<Row extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[], limits?: PostgresCallLimits): Promise<{ rows: Row[]; rowCount: number | null }>;
  transaction<T>(run: (session: PostgresSession) => Promise<T>, signal?: AbortSignal, limits?: PostgresCallLimits): Promise<T>;
  close(): Promise<void>;
}

const wholeMs = (ms: number) => Math.max(1, Math.trunc(ms));
/** `SET LOCAL` statements for the limits (whole numbers only, so nothing from outside reaches the text). */
const setLocal = (limits: PostgresCallLimits) =>
  `${limits.statementMs ? `SET LOCAL statement_timeout = ${wholeMs(limits.statementMs)}; ` : ""}${limits.lockMs ? `SET LOCAL lock_timeout = ${wholeMs(limits.lockMs)}; ` : ""}`;

class PostgresError extends Error {
  readonly code?: string;

  constructor(error: unknown) {
    super("FileDeck Postgres operation failed");
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^[A-Z0-9]{5}$/.test(code)) this.code = code;
  }
}

export class PostgresCommitUnconfirmed extends Error {
  readonly retryable = true;

  constructor() {
    super("FileDeck Postgres revocation not confirmed by synchronous replication");
  }
}

export interface PostgresLimits {
  /** Give up waiting for a reply (client side) after this long. The server-side limit is `PostgresCallLimits`, set for each call. */
  queryTimeoutMs?: number;
}

export function createPostgresDatabase(connection: PostgresConnection, limits: PostgresLimits = {}): PostgresDatabase {
  const pool = new pg.Pool({
    ...connection.poolOptions(),
    ...(limits.queryTimeoutMs ? { query_timeout: limits.queryTimeoutMs } : {}),
  });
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
  const poolSession = session(pool);
  const database: PostgresDatabase = {
    // Without values the call is one simple query of several statements, which Postgres runs as one implicit transaction: no extra round trips.
    query: (sql, values, limits) => !limits ? poolSession.query(sql, values)
      : values?.length ? database.transaction((tx) => tx.query(sql, values), undefined, limits)
        : poolSession.query(`${setLocal(limits)}${sql}`),
    async transaction(run, signal, limits) {
      signal?.throwIfAborted();
      let client: PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw new PostgresError(error);
      }
      const tx = session(client);
      let discard = false;
      let commitWarning = false;
      // PostgreSQL can report a cancelled replication wait as a warning after local commit.
      const onNotice = (notice: { code?: string }) => {
        if (notice.code === "01000" || notice.code === "57P01") commitWarning = true;
      };
      // A checked-out client can disconnect while the transaction awaits external work.
      const onError = () => { discard = true; };
      client.on("error", onError);
      // Remove the connection from the pool to interrupt an outstanding read.
      let released = false;
      const onAbort = () => {
        released = true;
        client.release(true);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        signal?.throwIfAborted();
        await tx.query("BEGIN");
        if (limits && setLocal(limits)) await tx.query(setLocal(limits));
        const result = await run(tx);
        signal?.throwIfAborted();
        client.on("notice", onNotice);
        await tx.query("COMMIT");
        if (commitWarning) throw new PostgresCommitUnconfirmed();
        return result;
      } catch (error) {
        if (commitWarning) {
          if (error instanceof PostgresCommitUnconfirmed) throw error;
          discard = true;
          throw new PostgresCommitUnconfirmed();
        }
        try {
          if (!signal?.aborted) await tx.query("ROLLBACK");
        } catch {
          discard = true;
        }
        throw error;
      } finally {
        client.removeListener("notice", onNotice);
        client.removeListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
        if (!released) client.release(discard || signal?.aborted === true);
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
  return database;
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

/** CNPG must verify the failover quorum before it exposes a promoted primary. */
export async function checkPostgresAuthDurability(session: PostgresSession): Promise<void> {
  const { rows } = await session.query<{ valid: boolean }>(`
    SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
      AND current_setting('synchronous_commit') IN ('on', 'remote_apply')
      AND current_setting('synchronous_standby_names') ~*
        '^ANY[[:space:]]+1[[:space:]]*\\([[:space:]]*"?[a-z0-9_-]+"?[[:space:]]*,[[:space:]]*"?[a-z0-9_-]+"?[[:space:]]*\\)[[:space:]]*$'
      AS valid
  `);
  if (rows[0]?.valid !== true) throw new Error("FileDeck Postgres cannot verify synchronous authentication commits");
}

/** Run at startup and during readiness checks through the writable pooler. Returns the applied schema version. */
export async function checkPostgresSchema(session: PostgresSession): Promise<number> {
  const { rows } = await session.query<{ valid: boolean }>(`
    SELECT current_user = session_user AND NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
      AND NOT has_database_privilege(current_user, current_database(), 'CREATE, TEMPORARY')
      AND NOT EXISTS (SELECT FROM pg_namespace n WHERE has_schema_privilege(current_user, n.oid, 'CREATE'))
      AS valid
  `);
  if (rows[0]?.valid !== true || !await runtimeRoleAllowed(session)) {
    throw new Error("FileDeck Postgres needs a restricted runtime login on a writable database");
  }
  await checkPostgresAuthDurability(session);
  await checkPostgresOwnership(session);
  const versions = await schemaVersions(session);
  if (
    versions.length < MIN_COMPATIBLE_SCHEMA_VERSION
    || versions.length > migrations.length
    || versions.some((version, i) => version !== migrations[i]?.version)
  ) {
    throw new Error("FileDeck Postgres schema version is incompatible");
  }
  return versions.at(-1)!;
}

// This is the routine ACL digest for an unprivileged login on the Postgres 17 image pinned in CI.
const postgres17RoutineGrants = "0c2afe1b015c54cc0564d47ae30a22c1748e5bbdb1c0ae8e7ce0868c802176b9";

const routineGrantDigest = `
  SELECT encode(sha256(convert_to(string_agg(routine, chr(10) ORDER BY routine COLLATE "C"), 'UTF8')), 'hex')
  FROM (
    SELECT jsonb_build_array(n.nspname, p.proname, oidvectortypes(p.proargtypes),
      CASE WHEN p.proacl IS NOT NULL THEN ARRAY(
        SELECT jsonb_build_array(
          CASE WHEN a.grantor = p.proowner THEN -1 ELSE a.grantor::bigint END,
          CASE WHEN a.grantee = p.proowner THEN -1 ELSE a.grantee::bigint END,
          a.privilege_type, a.is_grantable
        )::text COLLATE "C" AS acl_entry
        FROM aclexplode(p.proacl) a ORDER BY acl_entry
      ) END
    )::text AS routine
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('pg_catalog', 'information_schema') AND has_function_privilege(p.oid, 'EXECUTE')
  ) AS routines
`;

async function checkPostgresGrants(session: PostgresSession, schemaVersion: number): Promise<void> {
  const { rows } = await session.query<{ valid: boolean }>(`
    WITH expected AS (
      SELECT key AS name, false AS sequence, ARRAY(SELECT jsonb_array_elements_text(value)) AS privileges
      FROM jsonb_each($1::jsonb)
      UNION ALL
      SELECT unnest($2::text[]), true, ARRAY['USAGE']
    ), objects AS (
      SELECT c.oid, c.relname::text AS name, c.relkind = 'S' AS sequence
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'filedeck' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    ), system_namespaces AS (
      SELECT oid FROM pg_namespace WHERE nspname IN ('pg_catalog', 'information_schema')
    ), system_acls AS (
      SELECT 'pg_class'::regclass AS catalog, c.oid, 0 AS subid, c.relacl AS acl,
        CASE WHEN n.nspname = 'information_schema' THEN 'SELECT' END AS public_default
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relnamespace IN (SELECT oid FROM system_namespaces)
      UNION ALL
      SELECT 'pg_class'::regclass, c.oid, a.attnum, a.attacl, NULL
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      WHERE c.relnamespace IN (SELECT oid FROM system_namespaces) AND a.attacl IS NOT NULL
      UNION ALL
      SELECT 'pg_type'::regclass, t.oid, 0, coalesce(t.typacl, acldefault('T', t.typowner)), 'USAGE'
      FROM pg_type t WHERE t.typnamespace IN (SELECT oid FROM system_namespaces)
    )
    SELECT (${routineGrantDigest}) = $3
    AND has_schema_privilege('filedeck', 'USAGE') AND NOT EXISTS (
      SELECT FROM expected e FULL JOIN objects o USING (name, sequence)
      WHERE o.oid IS NULL OR CASE WHEN o.sequence THEN EXISTS (
        SELECT FROM unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) AS p
        WHERE has_sequence_privilege(o.oid, p) <> coalesce(p = ANY(e.privileges), false)
          OR has_sequence_privilege(o.oid, p || ' WITH GRANT OPTION')
      ) ELSE EXISTS (
        SELECT FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) AS p
        WHERE has_table_privilege(o.oid, p) <> coalesce(p = ANY(e.privileges), false)
          OR has_table_privilege(o.oid, p || ' WITH GRANT OPTION')
          OR CASE WHEN p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') THEN
            has_any_column_privilege(o.oid, p || ' WITH GRANT OPTION')
            OR (NOT coalesce(p = ANY(e.privileges), false) AND has_any_column_privilege(o.oid, p))
          ELSE false END
      ) END
    )
    AND NOT has_schema_privilege('filedeck', 'USAGE WITH GRANT OPTION')
    AND has_database_privilege(current_database(), 'CONNECT')
    AND NOT has_database_privilege(current_database(), 'CONNECT WITH GRANT OPTION')
    AND NOT EXISTS (
      SELECT FROM pg_namespace n
      WHERE n.nspname NOT IN ('filedeck', 'pg_catalog', 'information_schema')
        AND has_schema_privilege(n.oid, 'USAGE')
    )
    AND NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('filedeck', 'pg_catalog', 'information_schema')
        AND CASE
          WHEN c.relkind = 'S' THEN has_sequence_privilege(c.oid, 'USAGE, SELECT, UPDATE')
          WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
            has_table_privilege(c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
            OR has_any_column_privilege(c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
          ELSE false
        END
    )
    AND NOT EXISTS (
      SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_function_privilege(p.oid, 'EXECUTE')
    )
    AND NOT EXISTS (
      SELECT FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      LEFT JOIN pg_class c ON c.oid = t.typrelid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND (c.oid IS NULL OR c.relkind = 'c') AND NOT (t.typcategory = 'A' AND t.typelem <> 0)
        AND has_type_privilege(t.oid, 'USAGE')
    )
    AND NOT EXISTS (
      SELECT FROM system_acls s CROSS JOIN LATERAL aclexplode(s.acl) a
      LEFT JOIN pg_init_privs i ON i.classoid = s.catalog AND i.objoid = s.oid AND i.objsubid = s.subid
        AND i.privtype = 'i'
      WHERE a.grantee = 0 AND NOT (
        (s.oid < 16384 AND s.public_default IS NOT NULL AND a.privilege_type = s.public_default)
        OR EXISTS (
          SELECT FROM aclexplode(i.initprivs) initial WHERE initial.grantee = 0
            AND initial.privilege_type = a.privilege_type AND initial.is_grantable = a.is_grantable
        )
      )
    )
    AND NOT EXISTS (
      SELECT FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
      WHERE a.grantee IN (0, current_user::regrole)
    )
    AND NOT EXISTS (
      SELECT FROM pg_foreign_server s WHERE has_server_privilege(s.oid, 'USAGE')
    )
    AND NOT EXISTS (
      SELECT FROM pg_foreign_data_wrapper w WHERE has_foreign_data_wrapper_privilege(w.oid, 'USAGE')
    )
    AND NOT EXISTS (
      SELECT FROM pg_largeobject_metadata m CROSS JOIN LATERAL aclexplode(m.lomacl) a
      WHERE a.grantee = 0
    )
    AND NOT EXISTS (
      SELECT FROM pg_shdepend d CROSS JOIN pg_database b
      WHERE b.datname = current_database() AND d.dbid IN (0, b.oid)
        AND d.refclassid = 'pg_authid'::regclass AND d.refobjid = current_user::regrole
        AND d.deptype IN ('a', 'o')
        AND NOT (d.classid = 'pg_database'::regclass AND d.objid = b.oid)
        AND NOT (d.classid = 'pg_namespace'::regclass AND d.objid = 'filedeck'::regnamespace)
        AND NOT (d.classid = 'pg_class'::regclass AND d.objid IN (SELECT oid FROM objects))
    ) AS valid
  `, [JSON.stringify(runtimeTablePrivilegesFor(schemaVersion)), runtimeSequences, postgres17RoutineGrants]);
  if (rows[0]?.valid !== true) throw new Error("FileDeck Postgres runtime grants do not match the grant policy");
}

export async function openPostgresRuntime(connection: PostgresConnection): Promise<PostgresDatabase> {
  const database = createPostgresDatabase(connection);
  try {
    const supportedMajor = 17;
    const { rows: [version] } = await database.query<{ major: number }>(
      "SELECT current_setting('server_version_num')::integer / 10000 AS major",
    );
    if (version?.major !== supportedMajor) {
      throw new Error(`PostgreSQL major version ${version?.major ?? "unknown"} is not supported, supported: ${supportedMajor}`);
    }
    const schemaVersion = await checkPostgresSchema(database);
    await checkPostgresGrants(database, schemaVersion);
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}
