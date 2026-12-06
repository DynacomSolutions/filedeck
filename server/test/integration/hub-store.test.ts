import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { escapeIdentifier, escapeLiteral, type QueryResultRow } from "pg";
import { ShareTokens } from "../../src/api-token.ts";
import { loadPostgresConnection } from "../../src/config.ts";
import { authChangeTransaction, postgresRootSwitches } from "../../src/hub-store/postgres-auth.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresDatabase, openPostgresRuntime, schemaVersions, type PostgresDatabase, type PostgresSession } from "../../src/hub-store/postgres.ts";
import { postgresShareTokens } from "../../src/hub-store/sharing.ts";
import { migrations, MIGRATION_LOCK, runtimeSequences, runtimeTablePrivileges } from "../../src/hub-store/schema.ts";

test("Postgres integration: concurrent migration and restricted runtime", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async (t) => {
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

      await t.test("the runtime login has only the required grants", async () => {
        const { rows } = await runtime.query<{ name: string; privileges: string[] }>(`
          SELECT c.relname AS name, ARRAY(
            SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) p
            WHERE has_table_privilege(c.oid, p) ORDER BY p
          ) AS privileges
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'filedeck' AND c.relkind = 'r'
        `);
        assert.deepEqual(Object.fromEntries(rows.map(({ name, privileges }) => [name, privileges])),
          Object.fromEntries(Object.entries(runtimeTablePrivileges).map(([name, privileges]) => [name, [...privileges].sort()])));
        const { rows: sequences } = await runtime.query<{ name: string; privileges: string[] }>(`
          SELECT c.relname AS name, ARRAY(
            SELECT p FROM unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) p
            WHERE has_sequence_privilege(c.oid, p) ORDER BY p
          ) AS privileges
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'filedeck' AND c.relkind = 'S'
        `);
        assert.deepEqual(Object.fromEntries(sequences.map(({ name, privileges }) => [name, privileges])),
          Object.fromEntries(runtimeSequences.map((name) => [name, ["USAGE"]])));
        await migrator.transaction(async (tx) => {
          await tx.query(`
            CREATE TABLE filedeck.default_table_probe (id integer);
            CREATE SEQUENCE filedeck.default_sequence_probe;
            CREATE FUNCTION filedeck.default_function_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
            CREATE TYPE filedeck.default_type_probe AS ENUM ('probe');
          `);
          const { rows: [grants] } = await tx.query(`
            SELECT has_table_privilege($1, 'filedeck.default_table_probe', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') AS table_grant,
              has_sequence_privilege($1, 'filedeck.default_sequence_probe', 'SELECT,UPDATE,USAGE') AS sequence_grant,
              has_function_privilege($1, 'filedeck.default_function_probe()', 'EXECUTE') AS function_grant,
              has_type_privilege($1, 'filedeck.default_type_probe', 'USAGE') AS type_grant
          `, [runtimeRole]);
          assert.deepEqual(grants, { table_grant: false, sequence_grant: false, function_grant: false, type_grant: false });
          await tx.query(`
            DROP TABLE filedeck.default_table_probe;
            DROP SEQUENCE filedeck.default_sequence_probe;
            DROP FUNCTION filedeck.default_function_probe();
            DROP TYPE filedeck.default_type_probe;
          `);
        });
      });

      await t.test("runtime startup rejects excess table, column and sequence grants", async () => {
        for (const [privilege, object, grantee] of [
          ["UPDATE", "TABLE filedeck.auth_changes", escapeIdentifier(runtimeRole)],
          ["DELETE", "TABLE filedeck.auth_changes", "PUBLIC"],
          ["UPDATE (event)", "TABLE filedeck.auth_changes", escapeIdentifier(runtimeRole)],
          ["UPDATE", "SEQUENCE filedeck.auth_changes_id_seq", "PUBLIC"],
        ]) {
          await migrator.query(`GRANT ${privilege} ON ${object} TO ${grantee}`);
          try {
            await assert.rejects(openPostgresRuntime(loadPostgresConnection(env)), /runtime grants do not match/);
          } finally {
            await migrator.query(`REVOKE ${privilege} ON ${object} FROM ${grantee}`);
          }
        }
      });

      await t.test("runtime startup refuses privileges outside FileDeck and default grants", async () => {
        const role = escapeIdentifier(runtimeRole);
        await migrator.query(`
          CREATE TABLE public.runtime_grant_probe (id integer);
          CREATE SEQUENCE public.runtime_sequence_probe;
          CREATE FUNCTION public.runtime_routine_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
        `);
        try {
          for (const [grant, revoke] of [
            [`GRANT UPDATE ON public.runtime_grant_probe TO ${role}`, `REVOKE UPDATE ON public.runtime_grant_probe FROM ${role}`],
            ["GRANT USAGE ON SEQUENCE public.runtime_sequence_probe TO PUBLIC", "REVOKE USAGE ON SEQUENCE public.runtime_sequence_probe FROM PUBLIC"],
            ["GRANT EXECUTE ON FUNCTION public.runtime_routine_probe() TO PUBLIC", "REVOKE EXECUTE ON FUNCTION public.runtime_routine_probe() FROM PUBLIC"],
            [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT UPDATE ON TABLES TO ${role}`,
              `ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE UPDATE ON TABLES FROM ${role}`],
          ]) {
            await migrator.query(grant!);
            try {
              await assert.rejects(openPostgresRuntime(loadPostgresConnection(env)), /runtime grants do not match/);
            } finally {
              await migrator.query(revoke!);
            }
          }
        } finally {
          await migrator.query(`
            DROP FUNCTION public.runtime_routine_probe();
            DROP SEQUENCE public.runtime_sequence_probe;
            DROP TABLE public.runtime_grant_probe;
          `);
        }
      });

      await t.test("runtime startup rejects excess catalogue function grants", async () => {
        const admin = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_TEST_ADMIN_URL"));
        const connection = loadPostgresConnection(env);
        try {
          for (const routine of [
            "pg_ls_logdir()", "pg_ls_waldir()", "pg_read_file(text)", "pg_read_binary_file(text)",
            "pg_stat_file(text)", "lo_import(text)", "lo_export(oid, text)",
          ]) {
            for (const grantee of ["PUBLIC", escapeIdentifier(runtimeRole)]) {
              await admin.query(`GRANT EXECUTE ON FUNCTION pg_catalog.${routine} TO ${grantee}`);
              try {
                await assert.rejects(openPostgresRuntime(connection), /runtime grants do not match/);
              } finally {
                await admin.query(`REVOKE EXECUTE ON FUNCTION pg_catalog.${routine} FROM ${grantee}`);
              }
            }
          }

          await admin.transaction(async (tx) => {
            await tx.query("SET LOCAL allow_system_table_mods = on");
            await tx.query("CREATE EXTENSION dblink WITH SCHEMA pg_catalog");
          });
          try {
            await assert.rejects(openPostgresRuntime(connection), /runtime grants do not match/);
          } finally {
            await admin.transaction(async (tx) => {
              await tx.query("SET LOCAL allow_system_table_mods = on");
              await tx.query("DROP EXTENSION dblink");
            });
          }
          await (await openPostgresRuntime(connection)).close();
        } finally {
          await admin.close();
        }
      });

      await t.test("both startups reject an existing runtime-owned table", async () => {
        const role = escapeIdentifier(runtimeRole);
        await migrator.query(`GRANT CREATE ON SCHEMA filedeck TO ${role}`);
        try {
          await runtime.query("CREATE TABLE filedeck.runtime_owner_probe (id integer)");
        } finally {
          await migrator.query(`REVOKE CREATE ON SCHEMA filedeck FROM ${role}`);
        }
        try {
          await assert.rejects(migrateHubStore(migrator, runtimeRole), /objects must belong to the migrator/);
          await assert.rejects(openPostgresRuntime(loadPostgresConnection(env)), /objects must belong to the migrator/);
        } finally {
          await runtime.query("DROP TABLE filedeck.runtime_owner_probe");
        }
      });

      await t.test("Postgres sharing tokens expire, revoke across hubs and enforce the owner limit", async () => {
        const owner = { kind: "sys", name: "sharing-probe", epoch: 1, admin: false } as const;
        let epoch = owner.epoch as number;
        let now = Date.now();
        const identity = () => ({ ...owner, epoch });
        const peer = await openPostgresRuntime(loadPostgresConnection(env));
        const first = new ShareTokens(postgresShareTokens(runtime), "test-agent-key", identity, () => now);
        const second = new ShareTokens(postgresShareTokens(peer), "test-agent-key", identity, () => now);
        try {
          assert.match((await runtime.query("SELECT to_regclass('filedeck.sharing_tokens_expiry') AS name")).rows[0]?.name, /sharing_tokens_expiry/);
          await assert.rejects(runtime.query("UPDATE filedeck.sharing_tokens SET label = 'forbidden'"), { code: "42501" });
          const share = await first.mint(owner, "Probe", "node-a", 1);
          assert.ok(share);
          const authenticated = await second.authenticate(share.token);
          assert.equal(authenticated?.share.node, "node-a");
          assert.equal(authenticated?.id.epoch, 1);
          epoch++;
          assert.equal(await second.authenticate(share.token), undefined);
          epoch--;
          assert.equal(await first.revoke({ ...owner, epoch: 2 }, share.id), false);
          assert.equal(await first.revoke(owner, share.id), true);
          assert.equal(await second.authenticate(share.token), undefined);
          assert.equal(await second.startRead(authenticated!.share), undefined);

          const expired = await second.mint(owner, "Expires", null, 1);
          assert.ok(expired);
          now = expired.expiresAt;
          assert.equal(await first.authenticate(expired.token), undefined);
          assert.equal(await first.startRead(expired), undefined);

          const results = await Promise.all(Array.from({ length: 24 }, (_, i) =>
            (i % 2 ? first : second).mint(owner, "Concurrent", null, 1)));
          assert.equal(results.filter(Boolean).length, 20);
        } finally {
          first.close();
          second.close();
          await runtime.query("DELETE FROM filedeck.sharing_tokens WHERE kind = $1 AND name = $2", [owner.kind, owner.name]);
          await peer.close();
        }
      });

      await t.test("Postgres revocation stops pending sharing reads", async (t) => {
        const owner = { kind: "sys", name: "sharing-race-probe", epoch: 1, admin: false } as const;
        const peer = await openPostgresRuntime(loadPostgresConnection(env));
        const revoker = new ShareTokens(postgresShareTokens(peer), "test-agent-key", () => owner);
        try {
          for (const remote of [false, true]) {
            await t.test(remote ? "revocation on a peer hub" : "revocation on the reader hub", { timeout: 10_000 }, async (t) => {
              t.mock.timers.enable({ apis: ["setInterval"] });
              const store = postgresShareTokens(runtime);
              const reader = new ShareTokens(store, "test-agent-key", () => owner);
              let release!: () => void;
              const blocked = new Promise<void>((resolve) => { release = resolve; });
              try {
                const share = await reader.mint(owner, "Pending", null, 1);
                assert.ok(share);
                const active = remote ? undefined : await reader.startRead(share);
                if (!remote) assert.ok(active);
                const live = store.live;
                const checks: Promise<boolean>[] = [];
                t.mock.method(store, "live", async (...args: Parameters<typeof live>) => {
                  const check = Promise.resolve(live(...args));
                  checks.push(check);
                  if (checks.length > 2) return check;
                  const snapshot = await check;
                  await blocked;
                  return snapshot;
                });
                const pending = [reader.startRead(share), reader.startRead(share)];
                assert.deepEqual(await Promise.all(checks), [true, true]);
                assert.equal(await (remote ? revoker : reader).revoke(owner, share.id), true);
                if (remote) {
                  t.mock.timers.tick(1000);
                  assert.equal(checks.length, 3);
                  assert.equal(await checks[2], false);
                  await new Promise<void>((resolve) => setImmediate(resolve));
                } else {
                  assert.equal(active?.signal.aborted, true);
                }
                release();
                assert.deepEqual(await Promise.all(pending), [undefined, undefined]);
              } finally {
                release();
                reader.close();
              }
            });
          }
        } finally {
          revoker.close();
          await peer.close();
          await runtime.query("DELETE FROM filedeck.sharing_tokens WHERE kind = $1 AND name = $2", [owner.kind, owner.name]);
        }
      });

      await t.test("unsafe synchronous commit closes startup and root revocation", async () => {
        const runtimeConnection = loadPostgresConnection(env);
        const { rows: [db] } = await migrator.query<{ name: string }>("SELECT current_database() AS name");
        const database = escapeIdentifier(db!.name);
        await migrator.query(`ALTER DATABASE ${database} SET synchronous_commit = off`);
        try {
          await assert.rejects(openPostgresRuntime(runtimeConnection), /cannot verify synchronous authentication commits/);
        } finally {
          await migrator.query(`ALTER DATABASE ${database} RESET synchronous_commit`);
        }
        const unsafe: PostgresDatabase = {
          ...runtime,
          transaction: (run) => runtime.transaction(async (tx) => {
            await tx.query("SET LOCAL synchronous_commit = off");
            return run(tx);
          }),
        };
        const switches = postgresRootSwitches(unsafe, { idleMs: 1, maxMs: 1, maxSwitchMs: 1, isAdmin: () => true });
        await assert.rejects(switches.clear("unsafe", 1n), /cannot verify synchronous authentication commits/);
        await authChangeTransaction(runtime, async (tx) => {
          const { rows } = await tx.query("SHOW synchronous_commit");
          assert.deepEqual(rows, [{ synchronous_commit: "on" }]);
        });
      });

      await t.test("a cancelled no-op auth commit retries and reaches a quorum standby", async () => {
        const admin = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_TEST_ADMIN_URL"));
        try {
          const { rows: [settings] } = await admin.query<{ synchronous_standby_names: string }>("SHOW synchronous_standby_names");
          const standbyNames = escapeLiteral(settings!.synchronous_standby_names);
          const offline = "ANY 1 (filedeck_missing_one, filedeck_missing_two)";
          const wait = { signal: AbortSignal.timeout(10_000) };
          let attempt: Promise<void> | undefined;
          try {
            await admin.query(`ALTER SYSTEM SET synchronous_standby_names = ${escapeLiteral(offline)}`);
            await admin.query("SELECT pg_reload_conf()");
            while ((await admin.query("SHOW synchronous_standby_names")).rows[0]?.synchronous_standby_names !== offline) {
              await delay(25, undefined, wait);
            }
            let pid: number | undefined;
            attempt = assert.rejects(authChangeTransaction(runtime, async (tx) => {
              const { rows } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
              pid = rows[0]!.pid;
              return false;
            }), { message: /revocation not confirmed/, retryable: true });
            void attempt.catch(() => {});

            while (true) {
              const { rows: [backend] } = await admin.query(
                "SELECT wait_event FROM pg_stat_activity WHERE pid = $1", [pid ?? null],
              );
              if (backend?.wait_event === "SyncRep") break;
              await delay(25, undefined, wait);
            }
            assert.equal((await admin.query("SELECT pg_cancel_backend($1) AS cancelled", [pid])).rows[0]?.cancelled, true);
            await attempt;
          } finally {
            await admin.query(`ALTER SYSTEM SET synchronous_standby_names = ${standbyNames}`);
            await admin.query("SELECT pg_reload_conf()");
            await attempt;
          }

          let retryLsn: string | undefined;
          const observed: PostgresDatabase = {
            ...runtime,
            transaction: (run) => runtime.transaction((tx) => run({
              async query<Row extends QueryResultRow>(sql: string, values?: unknown[]) {
                const result = await tx.query<Row>(sql, values);
                if (sql.includes("pg_logical_emit_message")) retryLsn = result.rows[0]?.pg_logical_emit_message;
                return result;
              },
            })),
          };
          assert.equal(await authChangeTransaction(observed, async () => false), false);
          assert.ok(retryLsn, "The retry must write a WAL record");
          const { rows: [replica] } = await admin.query<{ flush_lsn: string }>(`
            SELECT flush_lsn FROM pg_stat_replication
            WHERE state = 'streaming' AND sync_state = 'quorum' AND flush_lsn >= $1::pg_lsn
            LIMIT 1
          `, [retryLsn]);
          assert.ok(replica, `A quorum standby must flush retry WAL through ${retryLsn}`);
        } finally {
          await admin.close();
        }
      });

      await t.test("two hubs recover the root switch and delayed revocation preserves its replacement", async () => {
        const peer = await openPostgresRuntime(loadPostgresConnection(env));
        const name = "switch-probe";
        const key = "switch-session-probe";
        let admin = true;
        const options = { idleMs: 120_000, maxMs: 240_000, maxSwitchMs: 60_000, isAdmin: (user: string) => user === name && admin };
        const a = postgresRootSwitches(runtime, options);
        const b = postgresRootSwitches(peer, options);
        try {
          const until = Date.now() + 30_000;
          await runtime.query("INSERT INTO filedeck.sessions(id, kind, name, created, last_used, epoch) VALUES ($1, 'sys', $2, $3, $3, 0)", [key, name, Date.now()]);
          const first = await a.allocate(key, until);
          assert.ok(first);
          assert.deepEqual(await b.active(key), { switchId: first, asRootUntil: until });
          assert.equal(await b.valid(key, first), true);

          const second = await b.allocate(key, until);
          assert.ok(second && second > first);
          const { rows: [event] } = await runtime.query<{ event: { key: string; asRoot: true }; switch_id: string }>(
            "SELECT event, switch_id FROM filedeck.auth_changes WHERE event->>'key' = $1 ORDER BY id", [key],
          );
          assert.deepEqual(event, { event: { key, asRoot: true }, switch_id: first.toString() });
          assert.equal(await a.clear(event!.event.key, BigInt(event!.switch_id)), false);
          assert.equal(await a.valid(key, first), false);
          assert.equal(await a.valid(key, second), true);
          admin = false;
          assert.equal(await a.valid(key, second), false);
          admin = true;
          await runtime.query("UPDATE filedeck.sys_users SET epoch = epoch + 1 WHERE name = $1", [name]);
          assert.equal(await b.valid(key, second), false);
          assert.equal(await a.clear(key, second), true);
        } finally {
          await runtime.query("DELETE FROM filedeck.sessions WHERE id = $1", [key]);
          await migrator.query("DELETE FROM filedeck.auth_changes WHERE event->>'key' = $1", [key]);
          await migrator.query("DELETE FROM filedeck.root_switches WHERE name = $1", [name]);
          await migrator.query("DELETE FROM filedeck.sys_users WHERE name = $1", [name]);
          await peer.close();
        }
      });

      await t.test("auth changes and the epoch roll back with related account changes", async () => {
        const name = "auth-rollback-probe";
        await assert.rejects(authChangeTransaction(runtime, async (tx) => {
          await tx.query("INSERT INTO filedeck.accounts VALUES ($1, NULL, false, 1, '{}')", [name]);
          await tx.query("INSERT INTO filedeck.source_grants VALUES ('probe', 'virt', $1, false)", [name]);
          await tx.query("INSERT INTO filedeck.auth_changes(event, created) VALUES ($1, 0)", [JSON.stringify({ kind: "virt", name })]);
          throw new Error("reject the change");
        }), /reject the change/);
        for (const table of ["accounts", "source_grants"]) {
          assert.equal((await runtime.query(`SELECT FROM filedeck.${table} WHERE name = $1`, [name])).rowCount, 0);
        }
        assert.equal((await runtime.query("SELECT FROM filedeck.auth_changes WHERE event->>'name' = $1", [name])).rowCount, 0);
      });
    } finally {
      await runtime.close();
    }
  } finally {
    await migrator.close();
  }
});
