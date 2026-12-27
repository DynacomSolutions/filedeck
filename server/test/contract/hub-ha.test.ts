import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { sessionKey } from "../../src/auth/sessions.ts";
import { loadPostgresConnection } from "../../src/config.ts";
import { DAY, type DiskHistoryConfig } from "../../src/disk-history-types.ts";
import type { NodeSample } from "../../src/disk-history.ts";
import type { AuthChange, SignInProof } from "../../src/hub-store/auth.ts";
import { AuthChangeReader } from "../../src/hub-store/auth-changes.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { createPostgresAuthStore, type PostgresAuthOptions } from "../../src/hub-store/postgres-auth-store.ts";
import { PostgresDiskHistoryStore } from "../../src/hub-store/postgres-disk-history.ts";
import { PostgresLiveStore, type LiveSnapshot, type NodeSample as LiveNodeSample } from "../../src/hub-store/live-state.ts";
import { createPostgresDatabase, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { DISK_CYCLE_LOCK } from "../../src/hub-store/schema.ts";
import { PostgresVault } from "../../src/hub-store/vault.ts";
import { NotWriter, VaultKeyMismatch } from "../../src/vault.ts";
import { openRuntime, until } from "../hub-store-helpers.ts";
import { KEY } from "../vault-store-cases.ts";

// Hub HA item 9 (docs/hub-ha.md, docs/contract-tests.md). Two hubs, "A" and "B", share one Postgres 17 database. Each hub has its own
// pools, as two pods do. These cases assert what only two hubs can show. The per-store cases are in test/integration/.
// `createHub` cannot use the Postgres store yet, so the cases drive the stores through their public interfaces.
// The job `contract-ha` of .github/workflows/ci.yml sets FILEDECK_HA_CONTRACT=1 and the database settings; elsewhere the file skips.

const skip = process.env.FILEDECK_HA_CONTRACT !== "1" && "hub HA contract: skipped (FILEDECK_HA_CONTRACT not set)";
const hash = (tag: string) => `scrypt$15$8$1$${ tag }salt$${ tag }hash`;
const authOptions: PostgresAuthOptions = { idleMs: 120_000, maxMs: 240_000, maxSwitchMs: 60_000, admins: [], tailscale: "socket" };
const THEN = Date.UTC(2026, 11, 5, 1, 0);
const config: DiskHistoryConfig = { intervalMs: 300_000, retentionMs: 90 * DAY, highPercent: 85, clearPercent: 80 };
const RETRY = 100;
const sample = (used: number): NodeSample[] => [{ node: "ha9", mounts: [{ mountpoint: "/data", device: "/dev/ha9", total: 100, used, free: 100 - used }] }];
const BAD_KEY = "a-different-vault-key-of-length";

test("two hubs on one Postgres", { skip }, async (t) => {
  const env = process.env;
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  assert.ok(runtimeRole, "Set FILEDECK_POSTGRES_RUNTIME_ROLE");
  const connection = loadPostgresConnection(env);
  const pools: PostgresDatabase[] = [];
  const closers: Array<() => Promise<unknown>> = [];
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  await migrateHubStore(migrator, runtimeRole);

  const pool = async () => {
    const db = await openRuntime(env);
    pools.push(db);
    return db;
  };
  const clean = async () => {
    for (const close of closers.splice(0)) await close();
    await migrator.query(`
      DELETE FROM filedeck.sessions WHERE name LIKE 'ha9-%';
      DELETE FROM filedeck.accounts WHERE name LIKE 'ha9-%';
      DELETE FROM filedeck.auth_change_cursors WHERE reader LIKE 'ha9-%';
      DELETE FROM filedeck.auth_challenges WHERE name LIKE 'ha9-%';
      DELETE FROM filedeck.rate_reservations WHERE name_subject LIKE 'ha9-%' OR address_subject LIKE '198.51.100.%';
      DELETE FROM filedeck.rate_limits WHERE subject LIKE 'ha9-%' OR subject LIKE '198.51.100.%';
      DELETE FROM filedeck.vault_entries WHERE node LIKE 'ha9-%';
      DELETE FROM filedeck.disk_sample; DELETE FROM filedeck.disk_hour; DELETE FROM filedeck.disk_fs; DELETE FROM filedeck.disk_cycle;
      DELETE FROM filedeck.live_nodes; DELETE FROM filedeck.live_cycle;
    `);
  };
  t.after(async () => {
    await clean();
    await Promise.all(pools.map((db) => db.close()));
    await migrator.close();
  });
  await clean();
  /** Each case removes its rows and stops its hubs, also when it fails, so one failure does not hide the next case. */
  const check = (name: string, run: () => Promise<void>) =>
    t.test(name, async () => { try { await run(); } finally { await clean(); } });

  /** One hub's auth store on its own pool. */
  const authHub = async () => createPostgresAuthStore(await pool(), authOptions);
  const proof = (name: string): Extract<SignInProof, { kind: "virt"; method: "password" }> =>
    ({ kind: "virt", name, epoch: 0, method: "password", passwordHash: hash("pw") });
  const account = (name: string) => migrator.query(
    "INSERT INTO filedeck.accounts(name, password_hash, admin, epoch, nodes) VALUES ($1, $2, false, 0, '{}') ON CONFLICT DO NOTHING", [name, hash("pw")]);

  await check("requirement 2: a session made on A is valid on B, and B rejects it within 5 s of a revocation on A", async () => {
    const [a, b] = [await authHub(), await authHub()];
    await account("ha9-user");
    const raw = (await a.sessions.issue(proof("ha9-user"), "198.51.100.1", { method: "password" }))!;
    assert.ok(raw);
    assert.equal((await b.sessions.lookup(raw, { touch: false }))?.name, "ha9-user");
    assert.equal(await b.sessions.touch(raw), true);

    // The change reader of B closes the streams that depend on the session. Its poll alone meets the limit.
    const closed: bigint[] = [];
    const reader = new AuthChangeReader({
      store: b.changes, reader: `ha9-${randomBytes(4).toString("hex")}`,
      apply: (change: AuthChange) => { closed.push(change.id); }, onStale: () => {},
    });
    reader.start();
    closers.push(async () => reader.stop());
    await until(() => reader.current(), 5000, "the reader of B to confirm");

    const revoked = Date.now();
    await a.sessions.endKey(sessionKey(raw));
    assert.equal(await b.sessions.lookup(raw, { touch: false }), undefined, "zero grace on the writable primary");
    assert.equal(await b.sessions.touch(raw), false);
    await until(() => closed.length > 0, 5000, "the change to reach B");
    assert.ok(Date.now() - revoked < 5000);
    assert.equal(await a.sessions.issue({ ...proof("ha9-user"), epoch: 7 }), undefined, "a stale proof gets no session on either hub");
    assert.equal(await b.sessions.issue({ ...proof("ha9-user"), epoch: 7 }), undefined);
  });

  await check("requirement 9: a challenge is used once, and the limits and blocks are counted across both hubs", async () => {
    const [a, b] = [await authHub(), await authHub()];
    const challenge = await a.challenges.issue("ha9-user", "ha9-addr");
    assert.equal(await b.challenges.consume("ha9-user", challenge), true);
    assert.equal(await a.challenges.consume("ha9-user", challenge), false, "a replay on the other hub fails");

    // 20 challenge requests per address and window, counted over both hubs.
    const takes = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? a : b).limits.take("challenge", "198.51.100.20")));
    assert.equal(takes.filter((r) => r.ok).length, 20);
    assert.equal((await a.limits.take("challenge", "198.51.100.20")).ok, false);
    assert.equal((await b.limits.take("challenge", "198.51.100.20")).ok, false);

    // Failed sign-ins: five counted attempts from alternating hubs block the name and the address on both.
    for (let i = 0; i < 5; i++) assert.equal((await (i % 2 ? a : b).limits.reserve("ha9-guess", "198.51.100.30", "name")).ok, true, `attempt ${i}`);
    assert.equal((await a.limits.reserve("ha9-guess", "198.51.100.31", "name")).ok, false, "the name is blocked on A");
    assert.equal((await b.limits.reserve("ha9-other", "198.51.100.30", "name")).ok, false, "the address is blocked on B");
  });

  await check("vault wrong-key rule: an entry written on A is read on B, and a hub with the wrong key cannot read it", async () => {
    const warnings: string[] = [];
    const a = new PostgresVault(await pool(), { secret: KEY });
    const b = new PostgresVault(await pool(), { secret: KEY });
    const wrong = new PostgresVault(await pool(), { secret: BAD_KEY, warn: (line) => warnings.push(line) });
    for (let i = 0; i < 5; i++) await a.put("ha9-n", `/f${i}.zip`, `pw-${i}`, { remember: true });
    for (let i = 0; i < 5; i++) assert.equal((await b.get("ha9-n", `/f${i}.zip`, undefined, false))?.password, `pw-${i}`, "B reads what A wrote");
    const before = await b.rows();
    assert.equal(before.length, 5);

    for (let i = 0; i < 5; i++) assert.equal(await wrong.get("ha9-n", `/f${i}.zip`), undefined, "the wrong key reads nothing");
    assert.equal(warnings.length, 1, "one log line, after more than three rows failed");
    assert.doesNotMatch(warnings[0]!, /pw-|different|f\d\.zip/);
    // The wrong-key hub neither deletes nor changes a row it cannot decrypt.
    assert.deepEqual(await wrong.rows(), before);
  });

  await check("vault wrong-key rule: a hub with the wrong key cannot replace an entry it cannot read", async () => {
    const good = new PostgresVault(await pool(), { secret: KEY });
    const wrong = new PostgresVault(await pool(), { secret: BAD_KEY, warn: () => {} });
    await good.put("ha9-n", "/keep.zip", "pw-keep", { remember: true });
    const before = await good.rows();
    await assert.rejects(wrong.put("ha9-n", "/keep.zip", "overwrite"), VaultKeyMismatch);
    assert.deepEqual(await good.rows(), before, "the refused save leaves the row as it was");
    assert.equal((await good.get("ha9-n", "/keep.zip", undefined, false))?.password, "pw-keep");
  });

  /** A disk history store on its own pool and lock connection: one hub. */
  const diskHub = (options: { writable?: () => boolean; retryMs?: number } = {}) => {
    const database = createPostgresDatabase(connection);
    pools.push(database);
    const store = new PostgresDiskHistoryStore({
      database, connection, cfg: config, writable: options.writable, lock: { retryMs: options.retryMs ?? RETRY, log: () => {} },
    });
    closers.push(() => store.close());
    return store;
  };
  const holderPids = async () => (await migrator.query<{ pid: number }>(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid::bigint = $1 AND objsubid = 1 AND granted", [DISK_CYCLE_LOCK],
  )).rows.map(({ pid }) => pid);
  const monitor = await pool();
  const cycles = async () => Number((await migrator.query<{ n: string }>("SELECT count(*) AS n FROM filedeck.disk_sample")).rows[0]!.n);
  const only = async (hubs: PostgresDiskHistoryStore[]) => {
    await until(() => hubs.filter((h) => h.leadership().held).length === 1, 5000, "one hub to hold the sampler lock");
    const first = hubs.find((h) => h.leadership().held)!;
    return { first, second: hubs.find((h) => h !== first)! };
  };

  await check("item 4: exactly one hub holds the sampler lock, and the other takes it when the holder stops", async () => {
    const [a, b] = [diskHub(), diskHub()];
    a.activate();
    b.activate();
    const { first, second } = await only([a, b]);
    await delay(RETRY * 4);
    assert.deepEqual([a, b].map((h) => h.leadership().held).toSorted(), [false, true]);
    assert.equal((await holderPids()).length, 1);
    let collected = 0;
    const results = await Promise.all([first, second].map((h) => h.sampleCycle(THEN, async () => { collected++; return sample(60); })));
    assert.deepEqual(results, [true, false], "only the holder collects and writes the cycle");
    assert.equal(collected, 1);
    assert.equal(await cycles(), 1);

    const stopped = Date.now();
    await first.deactivate();
    await until(() => second.leadership().held, 3000, "the other hub to take the lock");
    assert.ok(Date.now() - stopped < 3000);
    assert.equal(second.leadership().takeovers, 1);
    assert.equal(await first.sampleCycle(THEN + config.intervalMs, async () => sample(61)), false, "a stopped hub writes nothing");
    assert.equal(await second.sampleCycle(THEN + config.intervalMs, async () => sample(62)), true);
    assert.equal(await cycles(), 2);
  });

  await check("item 4: after the holder loses its database session, exactly one hub holds the lock and one cycle is written", async () => {
    const [a, b] = [diskHub(), diskHub()];
    a.activate();
    b.activate();
    const { first } = await only([a, b]);
    assert.equal(await first.sampleCycle(THEN, async () => sample(70)), true);
    const [pid] = await holderPids();
    await monitor.query("SELECT pg_terminate_backend($1)", [pid]);
    // The killed hub may reconnect first, so either hub may hold the lock now. Exactly one does, on a new backend.
    await until(async () => {
      const pids = await holderPids();
      return pids.length === 1 && pids[0] !== pid && [a, b].filter((h) => h.leadership().held).length === 1;
    }, 5000, "exactly one hub to hold the lock on a new backend");
    await delay(RETRY * 4);
    assert.equal((await holderPids()).length, 1, "still exactly one holder");
    const holder = [a, b].find((h) => h.leadership().held)!;
    const other = holder === a ? b : a;
    // The cycle that the first holder committed is not due again. Neither hub writes it a second time.
    assert.equal(await holder.sampleCycle(THEN, async () => sample(72)), false);
    assert.equal(await other.sampleCycle(THEN, async () => sample(72)), false);
    assert.equal(await cycles(), 1);
    // The next cycle is written once, by the holder. The other hub writes nothing.
    assert.equal(await other.sampleCycle(THEN + config.intervalMs, async () => sample(71)), false);
    assert.equal(await holder.sampleCycle(THEN + config.intervalMs, async () => sample(73)), true);
    assert.equal(await holder.sampleCycle(THEN + config.intervalMs, async () => sample(74)), false);
    assert.equal(await cycles(), 2);
  });

  await check("requirement 10: a fenced hub writes nothing to the sampler store, the vault, and the other hub keeps writing", async () => {
    let fenced = false;
    const a = diskHub({ writable: () => !fenced });
    const b = diskHub();
    a.activate();
    await until(() => a.leadership().held, 5000, "A to hold the lock");
    b.activate();
    fenced = true;
    await until(() => !a.leadership().held, 3000, "the fenced hub to release the lock");
    let collected = 0;
    assert.equal(await a.sampleCycle(THEN, async () => { collected++; return sample(80); }), false);
    assert.equal(collected, 0, "a fenced hub does not even collect");
    assert.equal(await cycles(), 0);
    await until(() => b.leadership().held, 3000, "the unfenced hub to take the lock");
    assert.equal(await b.sampleCycle(THEN, async () => sample(81)), true);

    const writer = new PostgresVault(await pool(), { secret: KEY });
    const fencedVault = new PostgresVault(await pool(), { secret: KEY, canWrite: () => !fenced });
    await writer.put("ha9-n", "/keep.zip", "pw-keep", { remember: true });
    const before = await writer.rows();
    await assert.rejects(fencedVault.put("ha9-n", "/new.zip", "pw-new"), NotWriter);
    await assert.rejects(fencedVault.put("ha9-n", "/keep.zip", "pw-changed"), NotWriter);
    assert.equal(await fencedVault.purge(), 0);
    assert.equal((await fencedVault.get("ha9-n", "/keep.zip", undefined, true))?.password, "pw-keep", "a fenced read still works");
    assert.deepEqual(await writer.rows(), before, "the rows are unchanged, a use is not recorded");
  });

  await check("live state: PostgresLiveStore delta-expansion CTE expands unchanged folders and falls back on base miss", async () => {
    const [a, b] = [new PostgresLiveStore(await pool()), new PostgresLiveStore(await pool())];
    const makeSnapshot = (sampledAt: number, folders: Array<{ path: string; bytes: number; pending?: boolean }>): LiveSnapshot => ({
      status: { sampledAt, sizeStore: { available: true, damaged: false }, roots: [], watcher: {}, journal: {} },
      sizes: {
        activeScans: 0, dirtyFolders: 0, staleTrees: 0, queued: 0, lagMs: 0,
        folders: folders.map((f) => ({
          path: f.path, scannedAt: sampledAt, pending: f.pending ?? false,
          bytes: f.bytes, diskBytes: f.bytes, files: 1, dirs: 0, errors: 0,
        })),
      },
      jobs: { running: 0, queued: 0 },
      pressure: { io: null, filesystems: [] },
    }) as unknown as LiveSnapshot;

    const claimNext = async (store: PostgresLiveStore, intervalMs = 1): Promise<number> => {
      for (let i = 0; i < 40; i++) {
        const at = await store.claim(intervalMs);
        if (at !== undefined) return at;
        await delay(5);
      }
      assert.fail("timed out claiming live cycle");
    };

    // Initial full snapshot published by replica A.
    const t1 = await claimNext(a, 100);
    assert.equal(await b.claim(100), undefined, "second replica cannot claim inside the interval");
    const snap1 = makeSnapshot(t1, [
      { path: "/", bytes: 1000 },
      { path: "/home", bytes: 400 },
      { path: "/var", bytes: 600 },
    ]);
    const batch1: LiveNodeSample[] = [{ node: "ha9-live", state: "available", snapshot: snap1 }];
    assert.equal(await a.publish(t1, batch1), true);

    const row1 = (await migrator.query<{ snapshot: LiveSnapshot }>("SELECT snapshot FROM filedeck.live_nodes WHERE node = 'ha9-live'")).rows[0];
    assert.deepEqual(row1?.snapshot, snap1);

    // Delta publish by replica A: /home unchanged (integer slot), / and /var updated (object slots).
    const t2 = await claimNext(a, 1);
    const snap2 = makeSnapshot(t2, [
      { path: "/", bytes: 1200 },
      { path: "/home", bytes: 400 },
      { path: "/var", bytes: 800 },
    ]);
    // Keep /home identical to snap1 so PostgresLiveStore encodes slot 1 as integer 1.
    snap2.sizes!.folders[1] = snap1.sizes!.folders[1]!;
    assert.equal(await a.publish(t2, [{ node: "ha9-live", state: "available", snapshot: snap2 }]), true);

    const row2 = (await migrator.query<{ snapshot: LiveSnapshot }>("SELECT snapshot FROM filedeck.live_nodes WHERE node = 'ha9-live'")).rows[0];
    assert.deepEqual(row2?.snapshot, snap2, "CTE must expand integer slots to full folder objects in filedeck.live_nodes");
    const read2 = await b.read(["ha9-live"], 60_000);
    assert.equal(read2.length, 1);
    assert.equal(read2[0]!.state, "available");
    assert.deepEqual(read2[0]!.snapshot, snap2);

    // Second replica B publishes a newer snapshot, advancing observed_at so A's cached base misses.
    const t3 = await claimNext(b, 1);
    const snap3 = makeSnapshot(t3, [
      { path: "/", bytes: 1500 },
      { path: "/home", bytes: 500 },
      { path: "/var", bytes: 1000 },
    ]);
    assert.equal(await b.publish(t3, [{ node: "ha9-live", state: "available", snapshot: snap3 }]), true);

    // Replica A now publishes with a delta against its stale base t2; CTE signals missed and A retries full snapshot.
    const t4 = await claimNext(a, 1);
    const snap4 = makeSnapshot(t4, [
      { path: "/", bytes: 1600 },
      { path: "/home", bytes: 400 },
      { path: "/var", bytes: 1200 },
    ]);
    snap4.sizes!.folders[1] = snap2.sizes!.folders[1]!;
    assert.equal(await a.publish(t4, [{ node: "ha9-live", state: "available", snapshot: snap4 }]), true);

    const row4 = (await migrator.query<{ snapshot: LiveSnapshot; observed_at: string }>(
      "SELECT snapshot, observed_at FROM filedeck.live_nodes WHERE node = 'ha9-live'",
    )).rows[0];
    assert.equal(Number(row4?.observed_at), t4);
    assert.deepEqual(row4?.snapshot, snap4, "base miss must fall back to full snapshot and persist expanded JSONB");
    const read4 = await a.read(["ha9-live"], 60_000);
    assert.equal(read4.length, 1);
    assert.deepEqual(read4[0]!.snapshot, snap4);
  });
});

// Hub HA item 5 (jobs and push stores, PR 470) is not merged. These cases need its lease and fence code.
// Replace each with a test of two hubs on one jobs table when item 5 is on main.
test.todo("jobs: a lease held by A is not claimed by B until it expires (item 5, PR 470)");
test.todo("create a job after idle longer than 0.8 x lease");
test.todo("a rejected heartbeat while another job renews");
