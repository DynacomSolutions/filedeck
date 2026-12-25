import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openHubSqlite, type SqliteStoreAccess } from "./hub-store/sqlite-fence.ts";
import { inTransaction } from "./auth/tx.ts";
import { Deadline } from "./deadline.ts";
import { DAY, MAX_HISTORY_POINTS, type DiskHistoryConfig } from "./disk-history-types.ts";
import type { Mount } from "./mounts.ts";
import { prometheusLabel } from "./size-gauges.ts";

export const HOUR = 3600_000;
const MAX_FILESYSTEMS_PER_NODE = 200;
const RUNTIME_PSEUDO_FILESYSTEMS = new Set([
  "tmpfs", "overlay", "nsfs", "shm", "ramfs", "proc", "sysfs", "cgroup", "cgroup2", "devtmpfs", "squashfs",
]);

export type Capacity = Pick<Mount, "mountpoint" | "device" | "total" | "used" | "free" | "unreachable" | "aliases"> &
  Partial<Pick<Mount, "network" | "fstype" | "runtime">>;
export type Reading = Pick<Capacity, "total" | "used" | "free"> & { time: number; high: number };
export type NodeSample = { node: string; mounts: Capacity[] };

type Identity = Pick<Mount, "mountpoint" | "device">;

export function overviewHistoryQuery(node: string, mounts: readonly Identity[], since: number, until: number) {
  const values = mounts.map((_, i) => `(${i}, CAST($${2 * i + 2} AS TEXT), CAST($${2 * i + 3} AS TEXT))`);
  const first = `$${values.length * 2 + 2}`;
  const last = `$${values.length * 2 + 3}`;
  const args = [node, ...mounts.flatMap(({ mountpoint, device }) => [mountpoint, device]), since, until];
  // The PostgreSQL integration test in PR 458 will check the plan when it lands.
  const sql = `
    WITH mounts(idx, mountpoint, device) AS (VALUES ${values.join(", ")}),
    selected AS MATERIALIZED (
      SELECT m.idx, (
        SELECT fs FROM disk_fs_lookup WHERE node = $1 AND mountpoint = m.mountpoint AND device = m.device
        ORDER BY seen DESC, canonical DESC, fs DESC LIMIT 1
      ) AS fs FROM mounts AS m
    )
    SELECT f.idx, d.time, d.total, d.used, d.free, d.high
    FROM selected AS f CROSS JOIN disk_hour AS d
    WHERE d.fs = f.fs AND d.hour = (
      SELECT hour FROM disk_hour WHERE fs = f.fs AND time < ${first} ORDER BY time DESC LIMIT 1
    )
    UNION ALL
    SELECT f.idx, d.time, d.total, d.used, d.free, d.high
    FROM selected AS f CROSS JOIN disk_hour AS d
    WHERE d.fs = f.fs AND d.time BETWEEN ${first} AND ${last}
    ORDER BY idx, time
  `;
  return { sql, bindings: Object.fromEntries(args.map((value, i) => [`$${i + 1}`, value])) };
}

function lookupRows(source: string) {
  return `
    SELECT f.node, f.mountpoint, f.device, f.seen, 1, f.id FROM ${source} AS f
    UNION
    SELECT f.node, a.value ->> 'mountpoint', a.value ->> 'device', f.seen, 0, f.id
    FROM ${source} AS f, json_each(f.aliases) AS a
  `;
}

function migrateOverviewLookup(db: DatabaseSync) {
  const exists = () => db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'disk_fs_lookup'").get();
  if (exists()) return;
  inTransaction(db, () => {
    if (exists()) return;
    // Triggers keep the lookup current when an older hub writes during a rollout.
    const updated = lookupRows(`(
      SELECT new.node AS node, new.mountpoint AS mountpoint, new.device AS device,
        new.seen AS seen, new.id AS id, new.aliases AS aliases
    )`);
    db.exec(`
      CREATE TABLE disk_fs_lookup (
        node TEXT NOT NULL, mountpoint TEXT NOT NULL, device TEXT NOT NULL,
        seen INTEGER NOT NULL, canonical INTEGER NOT NULL, fs INTEGER NOT NULL,
        PRIMARY KEY (node, mountpoint, device, seen DESC, canonical DESC, fs DESC)
      ) WITHOUT ROWID;
      CREATE INDEX disk_fs_lookup_fs ON disk_fs_lookup(fs);
      INSERT INTO disk_fs_lookup ${lookupRows("disk_fs")};
      CREATE TRIGGER disk_fs_lookup_insert AFTER INSERT ON disk_fs BEGIN
        INSERT INTO disk_fs_lookup ${updated};
      END;
      CREATE TRIGGER disk_fs_lookup_update AFTER UPDATE OF seen, aliases ON disk_fs
      WHEN old.seen != new.seen OR old.aliases != new.aliases BEGIN
        DELETE FROM disk_fs_lookup WHERE fs = old.id;
        INSERT INTO disk_fs_lookup ${updated};
      END;
      CREATE TRIGGER disk_fs_lookup_delete AFTER DELETE ON disk_fs BEGIN
        DELETE FROM disk_fs_lookup WHERE fs = old.id;
      END;
    `);
  });
}

export function readCapacities(input: unknown): Capacity[] {
  if (!input || typeof input !== "object" || !("mounts" in input) || !Array.isArray(input.mounts)) throw new Error("invalid mounts answer");
  return input.mounts.filter((m): m is Capacity =>
    typeof m?.mountpoint === "string" && m.mountpoint.startsWith("/") && typeof m.device === "string" &&
    m.group !== true && !(m.runtime === true && RUNTIME_PSEUDO_FILESYSTEMS.has(m.fstype)) &&
    [m.total, m.used, m.free].every((n) => Number.isSafeInteger(n) && n >= 0),
  ).map((m) => ({
    ...m,
    aliases: Array.isArray(m.aliases) ? m.aliases.filter((a) =>
      typeof a?.mountpoint === "string" && a.mountpoint.startsWith("/") && typeof a.device === "string",
    ) : [],
  }));
}

export function highUsage(m: Capacity, previous: boolean, cfg: DiskHistoryConfig): number {
  const percent = m.used / m.total * 100;
  return Number(percent >= cfg.highPercent || (previous && percent > cfg.clearPercent));
}

export function rawCutoff(at: number): number {
  return Math.floor((at - 7 * DAY) / HOUR) * HOUR;
}

export function historyTime(value: string | undefined): number {
  if (!value) return NaN;
  // Numeric times are Unix milliseconds. Text timestamps must specify their zone.
  if (/^\d+$/.test(value)) return Number(value);
  if (!/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  return Date.parse(value);
}

export function historyRange(q: Record<string, string>, defaultStep: number) {
  const since = historyTime(q.since);
  const until = historyTime(q.until);
  const seconds = q.step === undefined ? defaultStep / 1000 : /^\d+$/.test(q.step) ? Number(q.step) : NaN;
  const step = seconds * 1000;
  if (![since, until, step].every(Number.isSafeInteger) || since < 0 || since > until || until - since > 365 * DAY || step < 1000) return undefined;
  if (Math.floor((until - since) / step) >= MAX_HISTORY_POINTS) return undefined;
  return { since, until, step };
}

export function overviewWindows(rows: Reading[], until: number) {
  const day = until - DAY;
  const week = until - 7 * DAY;
  const window = (since: number, step: number, limit: number) => {
    const points = new Map<number, { time: number; total: number; used: number; free: number }>();
    let start: Reading | undefined;
    for (const { time, total, used, free, high } of rows) {
      if (time <= since) start = { time, total, used, free, high };
      if (time >= since) points.set(Math.min(limit - 1, Math.floor((time - since) / step)), { time, total, used, free });
    }
    const last = rows.at(-1);
    return { points: [...points.values()], changeBytes: points.size && start && last ? last.used - start.used : null };
  };
  return {
    day: window(day, HOUR, 48),
    week: window(week, 3 * HOUR, 56),
    alert: rows.at(-1)?.high === 1 ? "high" as const : null,
  };
}

export class DiskHistoryStore {
  private readonly db: DatabaseSync;

  constructor(file: string, private readonly cfg: DiskHistoryConfig, access?: SqliteStoreAccess) {
    if (!access?.readOnly && file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = openHubSqlite(file, access);
    if (!access?.readOnly && file !== ":memory:") fs.chmodSync(file, 0o600);
    if (!access?.readOnly) this.db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS disk_cycle (id INTEGER PRIMARY KEY CHECK (id = 1), time INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS disk_fs (
        id INTEGER PRIMARY KEY, node TEXT NOT NULL, mountpoint TEXT NOT NULL, device TEXT NOT NULL,
        seen INTEGER NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', time INTEGER, total INTEGER, used INTEGER, free INTEGER, high INTEGER,
        UNIQUE(node, mountpoint, device)
      );
      CREATE INDEX IF NOT EXISTS disk_fs_seen ON disk_fs(seen);
      CREATE TABLE IF NOT EXISTS disk_sample (
        fs INTEGER NOT NULL REFERENCES disk_fs(id) ON DELETE CASCADE, time INTEGER NOT NULL,
        total INTEGER NOT NULL, used INTEGER NOT NULL, free INTEGER NOT NULL, high INTEGER NOT NULL,
        PRIMARY KEY (fs, time)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS disk_sample_time ON disk_sample(time);
      CREATE TABLE IF NOT EXISTS disk_hour (
        fs INTEGER NOT NULL REFERENCES disk_fs(id) ON DELETE CASCADE, hour INTEGER NOT NULL, time INTEGER NOT NULL,
        total INTEGER NOT NULL, used INTEGER NOT NULL, free INTEGER NOT NULL, high INTEGER NOT NULL,
        PRIMARY KEY (fs, hour)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS disk_hour_time ON disk_hour(time);
      CREATE INDEX IF NOT EXISTS disk_hour_fs_time ON disk_hour(fs, time);
    `);
    migrateOverviewLookup(this.db);
  }

  fenceWrites(): void { this.db.exec("PRAGMA query_only = ON"); }

  close() { this.db.close(); }

  lastCycle(): number | undefined {
    const row = this.db.prepare("SELECT time FROM disk_cycle WHERE id = 1").get();
    return row?.time as number | undefined;
  }

  private rawCutoff(at: number): number {
    return rawCutoff(at);
  }

  /** Collect and record one cycle if it is due. This store has one local writer, so no claim is needed. */
  async sampleCycle(at: number, collect: () => Promise<NodeSample[]>): Promise<boolean> {
    const last = this.lastCycle();
    if (last !== undefined && at - last < this.cfg.intervalMs) return false;
    this.record(at, await collect());
    return this.lastCycle() === at;
  }

  record(at: number, batch: NodeSample[]) {
    inTransaction(this.db, () => {
      // A restarted hub or another replica may already have committed this interval.
      const previous = this.lastCycle();
      if (previous !== undefined && at - previous < this.cfg.intervalMs) return;
      const seen = this.db.prepare(`INSERT INTO disk_fs (node, mountpoint, device, seen, aliases) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(node,mountpoint,device) DO UPDATE SET seen = excluded.seen, aliases = excluded.aliases
        RETURNING id, high`);
      const unreachable = this.db.prepare("UPDATE disk_fs SET seen = ? WHERE node = ? AND mountpoint = ? AND device = ?");
      const latest = this.db.prepare("UPDATE disk_fs SET time = ?, total = ?, used = ?, free = ?, high = ? WHERE id = ?");
      const point = this.db.prepare("INSERT OR REPLACE INTO disk_sample VALUES (?, ?, ?, ?, ?, ?)");
      const hour = this.db.prepare(`INSERT INTO disk_hour VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(fs,hour) DO UPDATE SET time = excluded.time, total = excluded.total,
        used = excluded.used, free = excluded.free, high = excluded.high`);
      const removed = this.db.prepare("UPDATE disk_fs SET time = NULL, high = NULL WHERE node = ? AND seen < ? AND time IS NOT NULL");
      for (const { node, mounts } of batch) {
        for (const m of mounts) {
          const key = [node, m.mountpoint, m.device] as const;
          if (m.unreachable || m.total <= 0) {
            unreachable.run(at, ...key);
            continue;
          }
          const { id, high } = seen.get(...key, at, JSON.stringify(m.aliases ?? [])) as { id: number; high: number | null };
          const values = [at, m.total, m.used, m.free, highUsage(m, high === 1, this.cfg)] as const;
          latest.run(...values, id);
          point.run(id, ...values);
          hour.run(id, Math.floor(at / HOUR), ...values);
        }
        // A successful listing can confirm a removal. A failed listing leaves the last gauges intact.
        removed.run(node, at);
      }
      const expires = at - this.cfg.retentionMs;
      this.db.prepare("DELETE FROM disk_sample WHERE time < ?").run(Math.max(expires, this.rawCutoff(at)));
      this.db.prepare("DELETE FROM disk_hour WHERE time < ?").run(expires);
      // Expire old filesystem identities as well as samples to bound growth from mount churn.
      this.db.prepare("DELETE FROM disk_fs WHERE seen < ? AND NOT EXISTS (SELECT 1 FROM disk_hour WHERE fs = disk_fs.id)").run(expires);
      this.db.prepare("INSERT OR REPLACE INTO disk_cycle VALUES (1, ?)").run(at);
    });
  }

  alert(node: string, m: Pick<Mount, "mountpoint" | "device">): "high" | undefined {
    const row = this.db.prepare(`
      SELECT high FROM disk_fs WHERE node = ? AND time IS NOT NULL AND (
        (mountpoint = ? AND device = ?) OR EXISTS (
          SELECT 1 FROM json_each(aliases) WHERE value ->> 'mountpoint' = ? AND value ->> 'device' = ?
        )
      ) ORDER BY time DESC LIMIT 1
    `).get(node, m.mountpoint, m.device, m.mountpoint, m.device);
    return row?.high === 1 ? "high" : undefined;
  }

  overviewHistory(node: string, mount: Identity, until: number) {
    return this.overviewHistories(node, [mount], until)[0]!;
  }

  overviewHistories(node: string, mounts: readonly Identity[], until: number) {
    if (!mounts.length) return [];
    const { sql, bindings } = overviewHistoryQuery(node, mounts, until - 7 * DAY, until);
    const rows = this.db.prepare(sql).all(bindings) as unknown as (Reading & { idx: number })[];
    const grouped = mounts.map((): Reading[] => []);
    for (const { idx, ...row } of rows) grouped[idx]!.push(row);
    return grouped.map((group) => overviewWindows(group, until));
  }

  history(node: string, mount: string, range: NonNullable<ReturnType<typeof historyRange>>) {
    // Keep the bounds and the buckets on the same snapshot during a hub rollout.
    this.db.exec("BEGIN");
    try {
      return this.readHistory(node, mount, range);
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private readHistory(node: string, mount: string, { since, until, step }: NonNullable<ReturnType<typeof historyRange>>) {
    const cutoff = this.rawCutoff(this.lastCycle() ?? until);
    const alias = this.db.prepare(`
      SELECT mountpoint FROM disk_fs
      WHERE node = ? AND (mountpoint = ? OR EXISTS (SELECT 1 FROM json_each(aliases) WHERE value ->> 'mountpoint' = ?))
      ORDER BY seen DESC, mountpoint = ? DESC LIMIT 1
    `).get(node, mount, mount, mount);
    const canonical = (alias?.mountpoint as string | undefined) ?? mount;
    // Old rows use the last observed value of each UTC hour, with its original time.
    const data = `
      SELECT s.time, s.total, s.used, s.free, s.high, f.device
      FROM disk_fs AS f JOIN disk_sample AS s ON f.id = s.fs
      WHERE f.node = ? AND f.mountpoint = ? AND s.time BETWEEN ? AND ?
      UNION ALL
      SELECT s.time, s.total, s.used, s.free, s.high, f.device
      FROM disk_fs AS f JOIN disk_hour AS s ON f.id = s.fs
      WHERE f.node = ? AND f.mountpoint = ? AND s.time BETWEEN ? AND ?`;
    const params = (from: number, to: number) => [node, canonical, from, to, node, canonical, from, Math.min(to, cutoff - 1)] as const;
    const bounds = this.db.prepare(`SELECT used, high, device FROM (${data}) ORDER BY time DESC LIMIT 1`);
    const end = bounds.get(...params(0, until));
    const start = bounds.get(...params(0, since));
    const rows = this.db.prepare(`
      SELECT time, total, used, free, high FROM (
        SELECT *, row_number() OVER (PARTITION BY CAST((time - ?) / ? AS INTEGER) ORDER BY time DESC) AS pos
        FROM (${data})
      ) WHERE pos = 1 ORDER BY time LIMIT ${MAX_HISTORY_POINTS}
    `).all(since, step, ...params(since, until)) as unknown as Reading[];
    return {
      points: rows.map(({ time, total, used, free, high }) => ({ time, total, used, free, ...(high ? { alert: "high" as const } : {}) })),
      delta: rows.length && start && end && start.device === end.device ? Number(end.used) - Number(start.used) : null,
      ...(end?.high === 1 ? { alert: "high" as const } : {}),
    };
  }

  metricLines(nodes: ReadonlySet<string>): string[] {
    const rows = (this.db.prepare("SELECT node, mountpoint, device, total, used, high FROM disk_fs WHERE time IS NOT NULL ORDER BY node, mountpoint").all() as unknown as GaugeReading[]);
    return gaugeLines(rows.filter((r) => nodes.has(r.node)));
  }
}

export type GaugeReading = Pick<Capacity, "mountpoint" | "device" | "total" | "used"> & { node: string; high: number };

/** Render the filesystem gauges. Both store backends share this, so their metrics stay identical. */
export function gaugeLines(rows: GaugeReading[]): string[] {
  const gauges: [string, string, (r: GaugeReading) => number][] = [
    ["used_bytes", "Used bytes on the filesystem", (r) => r.used],
    ["total_bytes", "Total bytes on the filesystem", (r) => r.total],
    ["used_ratio", "Share of the filesystem used", (r) => r.used / r.total],
    ["alert", "1 while filesystem use is high, else 0", (r) => r.high],
  ];
  return gauges.flatMap(([name, help, value]) => {
    const metric = `filedeck_fs_${name}`;
    const label = prometheusLabel;
    return [`# HELP ${metric} ${help}`, `# TYPE ${metric} gauge`, ...rows.map((r) =>
      `${metric}{node="${label(r.node)}",mount="${label(r.mountpoint)}",device="${label(r.device)}"} ${value(r)}`,
    )];
  });
}

/** What the sampler needs from a store. The SQLite and Postgres stores both fit. */
export interface SamplerStore {
  lastCycle(): number | undefined | Promise<number | undefined>;
  sampleCycle(at: number, collect: () => Promise<NodeSample[]>): boolean | Promise<boolean>;
  /** Start any background work the store needs to sample (the Postgres lock loop). */
  activate?(): void;
  /** Stop that work and release what it holds. Call this before the store closes. */
  deactivate?(): Promise<void>;
  /** The state of the advisory lock, for stores that elect one sampler. */
  leadership?(): { held: boolean; takeovers: number };
}

interface SamplerOptions {
  store: SamplerStore;
  intervalMs: number;
  nodes: string[];
  read: (node: string, signal: AbortSignal) => Promise<Capacity[] | undefined>;
  writer: () => boolean;
  now?: () => number;
  log?: (reason: unknown) => void;
}

class SkipCycle extends Error {}

/** Wait this long after a failed store read, before the next try. */
const STORE_RETRY_MS = 5000;

export class DiskSampler {
  private readonly timer = new Deadline(() => this.run());
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private readonly started: number;
  private pending?: Promise<void>;
  private arming = false;
  private seen?: number;

  constructor(private readonly o: SamplerOptions) {
    this.now = o.now ?? Date.now;
    this.started = this.now();
  }

  start() {
    if (this.pending || this.arming || this.timer.due !== undefined || this.abort.signal.aborted) return;
    this.o.store.activate?.();
    this.schedule(0);
  }

  private schedule(minDelay: number) {
    const arm = (last: number | undefined) => {
      this.arming = false;
      if (this.abort.signal.aborted) return;
      if (last !== undefined) this.seen = last;
      const delay = Math.max(minDelay, (last ?? -Infinity) + this.o.intervalMs - this.now());
      this.timer.set(Date.now() + delay);
    };
    this.arming = true;
    let last: ReturnType<SamplerStore["lastCycle"]>;
    try {
      last = this.o.store.lastCycle();
    } catch (e) {
      last = Promise.reject(e);
    }
    // Keep a synchronous store synchronous: a caller can rely on the timer being set when start returns.
    if (!(last instanceof Promise)) return arm(last);
    last.then(arm, (e) => {
      this.o.log?.(e);
      this.arming = false;
      if (!this.abort.signal.aborted) this.timer.set(Date.now() + STORE_RETRY_MS);
    });
  }

  private run() {
    const at = this.now();
    this.pending = this.sample(at).catch((e) => this.o.log?.(e)).finally(() => {
      this.pending = undefined;
      if (!this.abort.signal.aborted) this.schedule(1000);
    });
  }

  async sample(at = this.now()) {
    const { signal } = this.abort;
    if (signal.aborted || !this.o.writer()) return;
    const limited: string[] = [];
    try {
      const done = await this.o.store.sampleCycle(at, async () => {
        const replies = await Promise.all(this.o.nodes.map(async (node) => {
          try {
            const mounts = await this.o.read(node, signal);
            return mounts ? { node, mounts } : null;
          } catch {
            // Offline, timed out or unusable answer. Continue sampling the other nodes.
            return null;
          }
        }));
        if (signal.aborted || !this.o.writer()) throw new SkipCycle();
        return replies.filter((r): r is NodeSample => r !== null).map(({ node, mounts }) => {
          if (mounts.length <= MAX_FILESYSTEMS_PER_NODE) return { node, mounts };
          limited.push(`${node} (${mounts.length})`);
          const ordered = [...mounts].sort((a, b) => a.mountpoint.localeCompare(b.mountpoint) || a.device.localeCompare(b.device));
          return { node, mounts: ordered.slice(0, MAX_FILESYSTEMS_PER_NODE) };
        });
      });
      if (done) this.seen = at;
    } catch (e) {
      if (!(e instanceof SkipCycle)) throw e;
      return;
    }
    if (limited.length) this.o.log?.(`capped at ${MAX_FILESYSTEMS_PER_NODE} filesystems per node: ${limited.join(", ")}`);
  }

  /** Sampler metrics: the lock state (Postgres only) and the seconds since the last committed cycle on any hub. */
  metricLines(): string[] {
    const lines: string[] = [];
    const lock = this.o.store.leadership?.();
    if (lock) {
      lines.push(
        "# HELP filedeck_disk_sampler_lock_held 1 while this hub holds the disk sampler lock, else 0", "# TYPE filedeck_disk_sampler_lock_held gauge",
        `filedeck_disk_sampler_lock_held ${lock.held ? 1 : 0}`,
        "# HELP filedeck_disk_sampler_takeovers_total Times this hub took the disk sampler lock", "# TYPE filedeck_disk_sampler_takeovers_total counter",
        `filedeck_disk_sampler_takeovers_total ${lock.takeovers}`,
      );
    }
    const gap = Math.max(0, this.now() - (this.seen ?? this.started)) / 1000;
    lines.push(
      "# HELP filedeck_disk_sampler_gap_seconds Seconds since the last committed disk sample cycle (on any hub)", "# TYPE filedeck_disk_sampler_gap_seconds gauge",
      `filedeck_disk_sampler_gap_seconds ${gap}`,
    );
    return lines;
  }

  async stop() {
    this.abort.abort();
    this.timer.clear();
    await this.pending;
    try {
      await this.o.store.deactivate?.();
    } catch (e) {
      this.o.log?.(e);
    }
  }
}
