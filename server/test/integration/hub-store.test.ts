import assert from "node:assert/strict";
import { test } from "node:test";
import type { QueryResultRow } from "pg";
import { loadPostgresConnection } from "../../src/config.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresDatabase, openPostgresRuntime, schemaVersions, type PostgresDatabase, type PostgresSession } from "../../src/hub-store/postgres.ts";
import { migrations, MIGRATION_LOCK } from "../../src/hub-store/schema.ts";

test("Postgres integration: concurrent migration and restricted runtime", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async () => {
  const env = process.env;
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  assert.ok(runtimeRole, "Set FILEDECK_POSTGRES_RUNTIME_ROLE");
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  try {
    let locks = 0;
    const observed: PostgresDatabase = {
      ...migrator,
      transaction: (run) => migrator.transaction((tx) => {
        const query: PostgresSession["query"] = async <Row extends QueryResultRow>(sql: string, values?: unknown[]) => {
          const result = await tx.query<Row>(sql, values);
          if (sql.includes("pg_advisory_xact_lock")) {
            const { rows } = await tx.query<{ held: boolean }>(`
              SELECT EXISTS (
                SELECT FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock'
                  AND pid = pg_backend_pid() AND granted AND classid = 0
                  AND objid::bigint = $1 AND objsubid = 1
              ) AS held
            `, [MIGRATION_LOCK]);
            assert.equal(rows[0]?.held, true);
            locks++;
          }
          return result;
        };
        return run({ query });
      }),
    };
    await Promise.all([migrateHubStore(observed, runtimeRole), migrateHubStore(observed, runtimeRole)]);
    assert.equal(locks, 2);
    const runtime = await openPostgresRuntime(loadPostgresConnection(env));
    try {
      assert.deepEqual(await schemaVersions(runtime), migrations.map(({ version }) => version));
      await assert.rejects(runtime.query("CREATE TABLE filedeck.runtime_ddl_probe (value integer)"), { code: "42501" });
      await assert.rejects(runtime.query("INSERT INTO filedeck.schema_migrations VALUES (999)"), { code: "42501" });
      await assert.rejects(runtime.query("ALTER TABLE filedeck.vault_entries ADD COLUMN runtime_ddl_probe integer"), { code: "42501" });
      await runtime.query("SELECT id FROM filedeck.vault_entries LIMIT 0");
    } finally {
      await runtime.close();
    }
  } finally {
    await migrator.close();
  }
});
