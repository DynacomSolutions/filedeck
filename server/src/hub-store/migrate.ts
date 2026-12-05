import { escapeIdentifier } from "pg";
import { checkPostgresOwnership, runtimeRoleAllowed, schemaVersions, type PostgresDatabase } from "./postgres.ts";
import { migrations, MIGRATION_LOCK, runtimeSequences, runtimeTablePrivileges } from "./schema.ts";

/** Connect as the dedicated database owner. The runtime role must already exist. */
export async function migrateHubStore(database: PostgresDatabase, runtimeRole: string): Promise<void> {
  if (!runtimeRole || Buffer.byteLength(runtimeRole) > 63 || runtimeRole.includes("\0")) {
    throw new Error("Set FILEDECK_POSTGRES_RUNTIME_ROLE to the runtime login name");
  }
  const role = escapeIdentifier(runtimeRole);
  await database.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await tx.query("SET LOCAL search_path = pg_catalog");
    await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [MIGRATION_LOCK]);
    const { rows } = await tx.query<{ valid: boolean }>(`
      SELECT d.datdba = r.oid AND r.rolcanlogin AND NOT r.rolsuper
        AND NOT r.rolcreaterole AND NOT r.rolcreatedb
        AND NOT pg_is_in_recovery() AS valid
      FROM pg_database d JOIN pg_roles r ON r.rolname = session_user
      WHERE d.datname = current_database() AND current_user = session_user
    `);
    if (rows[0]?.valid !== true) throw new Error("FileDeck migrations require the dedicated database owner");
    if (!await runtimeRoleAllowed(tx, runtimeRole)) throw new Error("FileDeck requires a separate restricted runtime login");
    await checkPostgresOwnership(tx);

    const { rows: names } = await tx.query<{ name: string }>("SELECT current_database() AS name");
    const db = escapeIdentifier(names[0]!.name);
    await tx.query(`
      REVOKE CREATE, TEMPORARY ON DATABASE ${db} FROM PUBLIC, ${role};
      GRANT CONNECT ON DATABASE ${db} TO ${role};
      REVOKE CREATE ON SCHEMA public FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC, ${role};
      CREATE SCHEMA IF NOT EXISTS filedeck;
      REVOKE ALL ON SCHEMA filedeck FROM PUBLIC, ${role};
      GRANT USAGE ON SCHEMA filedeck TO ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA filedeck REVOKE ALL ON TABLES FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA filedeck REVOKE ALL ON SEQUENCES FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA filedeck REVOKE ALL ON FUNCTIONS FROM PUBLIC, ${role};
      ALTER DEFAULT PRIVILEGES IN SCHEMA filedeck REVOKE ALL ON TYPES FROM PUBLIC, ${role};
      CREATE TABLE IF NOT EXISTS filedeck.schema_migrations (version integer PRIMARY KEY CHECK (version > 0));
    `);
    const applied = await schemaVersions(tx);
    if (applied.some((version, i) => version !== migrations[i]?.version)) {
      throw new Error("FileDeck Postgres schema version is incompatible");
    }
    for (const migration of migrations.slice(applied.length)) {
      await tx.query(migration.sql);
      await tx.query("INSERT INTO filedeck.schema_migrations (version) VALUES ($1)", [migration.version]);
    }

    const sequences = runtimeSequences.map((sequence) => `filedeck.${sequence}`).join(", ");
    const tables = Object.entries(runtimeTablePrivileges).map(([table, privileges]) => `
      REVOKE ALL ON TABLE filedeck.${table} FROM PUBLIC, ${role};
      GRANT ${privileges.join(", ")} ON TABLE filedeck.${table} TO ${role};
    `).join("\n");
    await tx.query(`
      ${tables}
      REVOKE ALL ON SEQUENCE ${sequences} FROM PUBLIC, ${role};
      GRANT USAGE ON SEQUENCE ${sequences} TO ${role};
    `);
  });
}
