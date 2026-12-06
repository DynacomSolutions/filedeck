import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadPostgresConnection } from "../../src/config.ts";
import { DiskHistoryStore, DiskSampler, readCapacities, type NodeSample } from "../../src/disk-history.ts";
import { DAY } from "../../src/disk-history-types.ts";
import { migrateHubStore } from "../../src/hub-store/migrate.ts";
import { PostgresDiskHistoryStore } from "../../src/hub-store/postgres-disk-history.ts";
import { createPostgresDatabase, type PostgresDatabase } from "../../src/hub-store/postgres.ts";
import { DISK_CYCLE_LOCK } from "../../src/hub-store/schema.ts";

const THEN = Date.UTC(2026, 11, 5, 1, 0);
const cfg = { intervalMs: 300_000, retentionMs: 90 * DAY, highPercent: 85, clearPercent: 80 };
const RETRY = 100;
const mount = (used: number, extra: object = {}) => ({ mountpoint: "/data", device: "/dev/disk", total: 100, used, free: 100 - used, ...extra });
const one = (used: number): NodeSample[] => [{ node: "n1", mounts: [mount(used)] }];

async function until(check: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!await check()) {
    if (Date.now() > end) assert.fail("condition not met in time");
    await delay(10);
  }
}

test("Postgres disk history: advisory-lock sampler on the store contract", {
  skip: process.env.FILEDECK_TEST_POSTGRES !== "1" && "Set FILEDECK_TEST_POSTGRES=1 and supply dedicated test database credentials",
}, async (t) => {
  const env = process.env;
  const runtimeRole = env.FILEDECK_POSTGRES_RUNTIME_ROLE;
  assert.ok(runtimeRole, "Set FILEDECK_POSTGRES_RUNTIME_ROLE");
  const migrator = createPostgresDatabase(loadPostgresConnection(env, "FILEDECK_POSTGRES_MIGRATOR_URL"));
  const connection = loadPostgresConnection(env);
  const pools: PostgresDatabase[] = [];
  const stores: PostgresDiskHistoryStore[] = [];
  const runtime = createPostgresDatabase(connection);
  pools.push(runtime);

  // Each store is one hub: its own pool and its own lock connection.
  const hub = (options: { writable?: () => boolean; config?: typeof cfg; lock?: { retryMs?: number; idleTimeoutMs?: number; skipTimeoutCheck?: boolean; log?: (error: Error) => void } } = {}) => {
    const database = createPostgresDatabase(connection);
    pools.push(database);
    const store = new PostgresDiskHistoryStore({
      database, connection, cfg: options.config ?? cfg, writable: options.writable, lock: { retryMs: RETRY, log: () => {}, ...options.lock },
    });
    stores.push(store);
    return store;
  };
  const reset = async () => {
    for (const store of stores.splice(0)) await store.close();
    for (const table of ["disk_sample", "disk_hour", "disk_fs", "disk_cycle"]) await migrator.query(`DELETE FROM filedeck.${table}`);
  };
  const count = async (table: string) => Number((await runtime.query<{ n: string }>(`SELECT count(*) AS n FROM filedeck.${table}`)).rows[0]!.n);
  const holderPids = async () => (await runtime.query<{ pid: number }>(
    "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid::bigint = $1 AND objsubid = 1 AND granted", [DISK_CYCLE_LOCK],
  )).rows.map(({ pid }) => pid);
  const holder = async (candidates: PostgresDiskHistoryStore[]) => {
    await until(() => candidates.filter((s) => s.leadership().held).length === 1);
    return candidates.find((s) => s.leadership().held)!;
  };

  t.after(async () => {
    await reset();
    await Promise.all(pools.map((pool) => pool.close()));
    await migrator.close();
  });
  await migrateHubStore(migrator, runtimeRole);
  await reset();

  await t.test("the runtime login cannot change the schema and holds the lock on its own connection", async () => {
    await assert.rejects(runtime.query("DROP TABLE filedeck.disk_sample"), { code: "42501" });
    await assert.rejects(runtime.query("TRUNCATE filedeck.disk_fs"), { code: "42501" });
    await assert.rejects(runtime.query("DELETE FROM filedeck.disk_cycle"), { code: "42501" });
    const store = hub();
    store.activate();
    await until(() => store.leadership().held);
    const pids = await holderPids();
    assert.equal(pids.length, 1);
    const { rows } = await runtime.query<{ usename: string; ssl: boolean }>(
      "SELECT a.usename, s.ssl FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid) WHERE pid = $1", [pids[0]]);
    assert.deepEqual(rows, [{ usename: runtimeRole, ssl: true }]);
    await reset();
    assert.deepEqual(await holderPids(), []);
  });

  await t.test("history, alerts, gauges and pruning match SQLite and read the same on both hubs", async () => {
    for (const config of [cfg, { ...cfg, retentionMs: DAY }]) {
      const sqlite = new DiskHistoryStore(":memory:", config);
      const writer = hub({ config });
      const reader = hub({ config });
      try {
        writer.activate();
        await until(() => writer.leadership().held);
        const alias = { mountpoint: "/bind", device: "/dev/by-id" };
        const step = config.retentionMs === DAY ? 4 * 3600_000 : cfg.intervalMs;
        const cycles = config.retentionMs === DAY ? 12 : 8;
        const used = [70, 86, 83, 79, 90, 60, 75, 95, 81, 70, 88, 84];
        for (let i = 0; i < cycles; i++) {
          const batch: NodeSample[] = [
            { node: "n1", mounts: [mount(used[i]!, { aliases: [alias] }), { ...mount(92), mountpoint: "/remote", unreachable: i === 3 },
              ...(i < 5 ? [{ ...mount(10), mountpoint: "/gone" }] : [])] },
            { node: "n2", mounts: [{ ...mount(50), device: '/dev/"q"' }] },
          ];
          const at = THEN + i * step;
          sqlite.record(at, batch);
          assert.equal(await writer.sampleCycle(at, async () => batch), true);
        }
        const nodes = new Set(["n1", "n2"]);
        assert.equal(await reader.lastCycle(), sqlite.lastCycle());
        assert.deepEqual(await reader.metricLines(nodes), sqlite.metricLines(nodes));
        assert.deepEqual(await reader.metricLines(new Set(["n2"])), sqlite.metricLines(new Set(["n2"])));
        for (const [node, device] of [["n1", "/dev/disk"], ["n1", "/dev/by-id"], ["n2", '/dev/"q"'], ["n3", "/dev/disk"]] as const) {
          for (const mountpoint of ["/data", "/bind", "/remote", "/gone", "/nothing"]) {
            const target = { mountpoint, device };
            assert.equal(await reader.alert(node, target), sqlite.alert(node, target), `${node} ${mountpoint} ${device}`);
            assert.equal(await writer.alert(node, target), sqlite.alert(node, target));
          }
        }
        const until0 = THEN + (cycles - 1) * step;
        for (const rangeStep of [300_000, 3600_000, 7200_000]) {
          const range = { since: THEN, until: until0, step: rangeStep };
          for (const [node, mp] of [["n1", "/data"], ["n1", "/bind"], ["n1", "/remote"], ["n1", "/gone"], ["n2", "/data"], ["n9", "/data"]] as const) {
            const expected = sqlite.history(node, mp, range);
            if (node === "n1" && mp === "/data" && rangeStep === 300_000 && config === cfg) assert.ok(expected.points.length >= 5);
            assert.deepEqual(await reader.history(node, mp, range), expected, `${node} ${mp} ${rangeStep}`);
            assert.deepEqual(await writer.history(node, mp, range), expected);
          }
          const late = { since: THEN + step, until: until0 - step, step: rangeStep };
          assert.deepEqual(await reader.history("n1", "/data", late), sqlite.history("n1", "/data", late));
        }
        if (config.retentionMs === DAY) {
          // Retention removed the old rollups and the identity of the filesystem that disappeared.
          const kept = Number((await runtime.query<{ n: string }>("SELECT count(*) AS n FROM filedeck.disk_hour WHERE time < $1", [THEN + (cycles - 1) * step - DAY])).rows[0]!.n);
          assert.equal(kept, 0);
          assert.ok(await count("disk_hour") > 0);
          assert.equal(Number((await runtime.query<{ n: string }>("SELECT count(*) AS n FROM filedeck.disk_fs WHERE mountpoint = '/gone'")).rows[0]!.n), 0);
        }
      } finally {
        sqlite.close();
        await reset();
      }
    }
  });

  await t.test("two samplers elect one writer and report the lock metrics", async () => {
    const a = hub();
    const b = hub();
    a.activate();
    await until(() => a.leadership().held);
    b.activate();
    await delay(RETRY * 4);
    assert.deepEqual([a.leadership(), b.leadership()], [{ held: true, takeovers: 1 }, { held: false, takeovers: 0 }]);
    assert.equal((await holderPids()).length, 1);
    let at = THEN;
    for (let i = 0; i < 3; i++, at += cfg.intervalMs) {
      let collected = 0;
      const results = await Promise.all([a, b].map((s) => s.sampleCycle(at, async () => { collected++; return one(60 + i); })));
      assert.deepEqual(results, [true, false]);
      assert.equal(collected, 1);
    }
    assert.equal(await count("disk_sample"), 3);
    assert.equal(await count("disk_hour"), 1);
    const samplers = [a, b].map((store) => new DiskSampler({ store, intervalMs: cfg.intervalMs, nodes: ["n1"], now: () => at, writer: () => true, read: async () => undefined }));
    await Promise.all(samplers.map((s) => s.sample(at)));
    assert.equal(await count("disk_cycle"), 1);
    const [held, idle] = samplers.map((s) => s.metricLines());
    assert.ok(held!.includes("filedeck_disk_sampler_lock_held 1") && held!.includes("filedeck_disk_sampler_takeovers_total 1"), held!.join("\n"));
    assert.ok(idle!.includes("filedeck_disk_sampler_lock_held 0") && idle!.includes("filedeck_disk_sampler_takeovers_total 0"), idle!.join("\n"));
    await reset();
  });

  await t.test("a killed holder loses the lock, the other hub takes over in time and no cycle repeats", async () => {
    const a = hub();
    const b = hub();
    a.activate();
    b.activate();
    const first = await holder([a, b]);
    const second = first === a ? b : a;
    assert.equal(await first.sampleCycle(THEN, async () => one(70)), true);
    const [pid] = await holderPids();
    const started = Date.now();
    await runtime.query("SELECT pg_terminate_backend($1)", [pid]);
    await until(() => second.leadership().held, 3000);
    const took = Date.now() - started;
    assert.ok(took < 3000, `took ${took} ms`);
    assert.equal(second.leadership().takeovers, 1);
    await until(() => !first.leadership().held);
    // The first holder reconnects and keeps polling, without the lock.
    await delay(RETRY * 4);
    assert.equal(first.leadership().held, false);
    assert.equal((await holderPids()).length, 1);
    // The cycle that the dead holder committed is not due again. The survivor does not collect it.
    let collected = 0;
    assert.equal(await second.sampleCycle(THEN + 1000, async () => { collected++; return one(71); }), false);
    assert.equal(collected, 0);
    assert.equal(await first.sampleCycle(THEN + cfg.intervalMs, async () => { collected++; return one(72); }), false);
    assert.equal(await second.sampleCycle(THEN + cfg.intervalMs, async () => one(72)), true);
    assert.equal(await count("disk_sample"), 2);
    assert.equal(await count("disk_cycle"), 1);
    await reset();
  });

  await t.test("a holder killed during collection writes nothing and the survivor samples that cycle once", async () => {
    const a = hub();
    const b = hub();
    a.activate();
    b.activate();
    const first = await holder([a, b]);
    const second = first === a ? b : a;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = first.sampleCycle(THEN, async () => { await gate; return one(70); });
    const [pid] = await holderPids();
    await runtime.query("SELECT pg_terminate_backend($1)", [pid]);
    await until(() => second.leadership().held, 3000);
    assert.equal(await second.sampleCycle(THEN, async () => one(80)), true);
    release();
    assert.equal(await running, false);
    assert.equal(await count("disk_sample"), 1);
    assert.equal((await runtime.query<{ used: string }>("SELECT used FROM filedeck.disk_sample")).rows[0]!.used, "80");
    await reset();
  });

  await t.test("a silent holder session ends by the idle timeout and the other hub takes over without a terminate", async () => {
    // The first hub pings only every 60 s, like a frozen holder. The server ends its session after 600 ms of silence.
    const frozen = hub({ lock: { retryMs: 60_000, idleTimeoutMs: 600, skipTimeoutCheck: true } });
    frozen.activate();
    await until(() => frozen.leadership().held);
    const other = hub();
    other.activate();
    const started = Date.now();
    await until(() => other.leadership().held, 4000);
    assert.ok(Date.now() - started < 4000);
    assert.equal(other.leadership().takeovers, 1);
    assert.equal((await holderPids()).length, 1);
    // The ended session is seen as lost and the frozen hub writes nothing.
    assert.equal(await frozen.sampleCycle(THEN, async () => one(1)), false);
    assert.equal(await count("disk_sample"), 0);
    await reset();
  });

  await t.test("a persistent class 42 write error drops the lock, logs once per change and the sampler recovers after the repair", async () => {
    const logs: string[] = [];
    const a = hub({ lock: { log: (error) => logs.push(error.message) } });
    a.activate();
    await until(() => a.leadership().held);
    const broken = async (): Promise<NodeSample[]> => {
      // The write transaction then fails with 42P01 (undefined table), a class 42 error that repeats until the repair.
      await migrator.query("ALTER TABLE filedeck.disk_cycle RENAME TO disk_cycle_moved");
      return one(5);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      await until(() => a.leadership().held, 10_000);
      try {
        await assert.rejects(a.sampleCycle(THEN, broken), /disk sampler failed \(42P01\)/);
        assert.equal(a.leadership().held, false, "the failing hub drops the lock");
      } finally {
        await migrator.query("ALTER TABLE IF EXISTS filedeck.disk_cycle_moved RENAME TO disk_cycle");
      }
    }
    assert.equal(logs.filter((line) => /42P01/.test(line)).length, 1, "the same code is logged once");
    await until(() => a.leadership().held, 10_000);
    assert.equal(await a.sampleCycle(THEN, async () => one(6)), true, "a committed write ends the backoff");
    await reset();
  });

  await t.test("a fenced hub does not take the lock and releases a held one", async () => {
    let writable = true;
    const a = hub({ writable: () => writable });
    a.activate();
    await until(() => a.leadership().held);
    writable = false;
    await until(() => !a.leadership().held);
    await delay(RETRY * 4);
    assert.equal(a.leadership().held, false);
    assert.equal((await holderPids()).length, 0);
    const b = hub();
    b.activate();
    await until(() => b.leadership().held);
    assert.equal(a.leadership().held, false);
    await reset();
  });

  await t.test("a graceful stop hands the lock over at once", async () => {
    const a = hub();
    const b = hub();
    a.activate();
    b.activate();
    const first = await holder([a, b]);
    const second = first === a ? b : a;
    const started = Date.now();
    await first.deactivate();
    assert.equal(first.leadership().held, false);
    await until(() => second.leadership().held, 3000);
    assert.ok(Date.now() - started < 1500);
    // A stopped store never samples again.
    assert.equal(await first.sampleCycle(THEN, async () => one(1)), false);
    assert.equal(await count("disk_cycle"), 0);
    await reset();
  });

  await t.test("the write fence refuses a cycle before and during collection", async () => {
    let fenced = false;
    const store = hub({ writable: () => !fenced });
    store.activate();
    await until(() => store.leadership().held);
    fenced = true;
    let collected = 0;
    assert.equal(await store.sampleCycle(THEN, async () => { collected++; return one(70); }), false);
    assert.equal(collected, 0);
    fenced = false;
    // A fenced hub gives up the lock, so wait until this hub holds it again.
    await until(() => store.leadership().held);
    assert.equal(await store.sampleCycle(THEN, async () => { fenced = true; return one(70); }), false);
    assert.equal(await count("disk_sample"), 0);
    assert.equal(await store.lastCycle(), undefined);
    fenced = false;
    await until(() => store.leadership().held);
    assert.equal(await store.sampleCycle(THEN, async () => one(70)), true);
    assert.equal(await store.lastCycle(), THEN);
    await reset();
  });

  await t.test("two running samplers keep one cycle per interval, and the second takes over when the first drains", async () => {
    const config = { ...cfg, intervalMs: 400 };
    const a = hub({ config });
    const b = hub({ config });
    const make = (store: PostgresDiskHistoryStore) => new DiskSampler({
      store, intervalMs: config.intervalMs, nodes: ["n1"], writer: () => true,
      read: async () => readCapacities({ mounts: [mount(70)] }),
    });
    const first = make(a);
    const second = make(b);
    first.start();
    await until(() => a.leadership().held);
    second.start();
    const times = async () => (await runtime.query<{ time: string }>("SELECT time FROM filedeck.disk_sample ORDER BY time")).rows.map((r) => Number(r.time));
    await until(async () => (await times()).length >= 3, 8000);
    await first.stop();
    const stopped = Date.now();
    const seen = (await times()).length;
    await until(async () => (await times()).length >= seen + 3, 8000);
    assert.equal(b.leadership().held, true);
    assert.ok(Date.now() - stopped < 4000);
    await second.stop();
    const all = await times();
    for (let i = 1; i < all.length; i++) {
      assert.ok(all[i]! - all[i - 1]! >= config.intervalMs, `cycles ${all[i - 1]} and ${all[i]} are closer than the interval`);
      assert.ok(all[i]! - all[i - 1]! < config.intervalMs + 3000, `gap between ${all[i - 1]} and ${all[i]}`);
    }
    assert.equal(await count("disk_cycle"), 1);
    await reset();
  });
});
