import pg from "pg";
import { DAY, MAX_HISTORY_POINTS, type DiskHistoryConfig } from "../disk-history-types.ts";
import { gaugeLines, highUsage, overviewWindows, rawCutoff, type GaugeReading, type historyRange, type NodeSample, type Reading } from "../disk-history.ts";
import type { Mount } from "../mounts.ts";
import type { HubDiskHistoryStore } from "./disk-history.ts";
import type { PostgresDatabase, PostgresSession } from "./postgres.ts";
import { DISK_CYCLE_LOCK } from "./schema.ts";
import type { PostgresConnection } from "./settings.ts";

const HOUR = 3600_000;
const MAX_BACKOFF_MS = 60_000;

type Range = NonNullable<ReturnType<typeof historyRange>>;

/** Keep the text of a database error away from logs: it can carry host names or settings. */
function sanitized(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  return new Error(`FileDeck Postgres disk sampler failed${typeof code === "string" && /^[A-Z0-9]{5}$/.test(code) ? ` (${code})` : ""}`);
}

/** The wait before the next try: the retry interval, doubled for each write failure of class 25 or 42 in a row, up to 60 s. */
export function lockBackoffMs(retryMs: number, faults: number): number {
  if (faults <= 0) return retryMs;
  return Math.min(Math.max(MAX_BACKOFF_MS, retryMs), retryMs * 2 ** Math.min(faults, 30));
}

class NotHeld extends Error {
  constructor() { super("The disk sampler lock is not held"); }
}

class Fenced extends Error {
  constructor() { super("Postgres writes are fenced"); }
}

export interface SessionLockOptions {
  /** Time between tries to take the lock, and between checks of a held lock. */
  retryMs?: number;
  /**
   * The server ends a lock session that stays silent this long. A live holder pings every retryMs, so only a dead or frozen
   * holder reaches it. It bounds the takeover time when a node loses power and no FIN or RST ever reaches Postgres.
   * Default: the larger of 3 x retryMs and 15 s.
   */
  idleTimeoutMs?: number;
  /** Test seam: skip the check that idleTimeoutMs is at least 2 x retryMs, to simulate a frozen holder. */
  skipTimeoutCheck?: boolean;
  /** The longest time one write transaction may run before the lock connection is dropped. Default 60 s. */
  writeTimeoutMs?: number;
  /** False while a durable write fence holds this hub read-only. A fenced hub never holds the lock. */
  allowed?: () => boolean;
  log?: (error: Error) => void;
}

/**
 * A session-level advisory lock held by one dedicated connection. The server drops the lock when this connection ends,
 * so a dead hub never blocks the other one. The holder runs its writes on this same connection: after a loss, no write can follow.
 *
 * The connection must be a session, not a transaction-pooled one: a pooler in transaction mode moves each statement to any
 * server connection and the lock then belongs to a random one. The ping compares the backend pid and drops the session when it changes.
 *
 * A dead holder: a TCP keep-alive on the client ends only the client's own view. The server side of a silent link can stay up for
 * about 2 h 11 min (Linux defaults), so the lock session sets idle_session_timeout and idle_in_transaction_session_timeout.
 * Postgres then ends a session that missed its pings, even behind a session-mode pooler.
 */
export class PostgresSessionLock {
  readonly #connection: PostgresConnection;
  readonly #key: number;
  readonly #retryMs: number;
  readonly #log: (error: Error) => void;
  readonly #idleTimeoutMs: number;
  readonly #writeTimeoutMs: number;
  readonly #allowed: () => boolean;
  #pid?: number;
  #client?: pg.Client;
  #held = false;
  #takeovers = 0;
  #running = false;
  #timer?: ReturnType<typeof setTimeout>;
  #chain: Promise<unknown> = Promise.resolve();
  #failing = false;
  /** Count of write failures of class 25 or 42 in a row, reset by a committed write. It sets the backoff. */
  #faults = 0;
  /** Count of all such faults, never reset. A tick compares it with its value from before, and a committed write does not hide a fault. */
  #faultTotal = 0;
  #lastFault?: string;

  constructor(connection: PostgresConnection, key: number, options: SessionLockOptions = {}) {
    this.#connection = connection;
    this.#key = key;
    this.#retryMs = options.retryMs ?? 5000;
    if (!Number.isFinite(this.#retryMs) || this.#retryMs <= 0) throw new Error(`The disk sampler retryMs (${this.#retryMs}) must be a finite number above 0`);
    this.#log = options.log ?? ((error) => console.error(error.message));
    this.#idleTimeoutMs = options.idleTimeoutMs ?? Math.max(this.#retryMs * 3, 15_000);
    if (!Number.isFinite(this.#idleTimeoutMs) || this.#idleTimeoutMs <= 0) {
      throw new Error(`The disk sampler idleTimeoutMs (${this.#idleTimeoutMs}) must be a finite number above 0`);
    }
    this.#writeTimeoutMs = options.writeTimeoutMs ?? 60_000;
    this.#allowed = options.allowed ?? (() => true);
    // A live holder pings every retryMs. With less than two intervals of slack, one late ping ends its session and moves the lock.
    if (!options.skipTimeoutCheck && !(this.#idleTimeoutMs >= 2 * this.#retryMs)) {
      throw new Error(`The disk sampler idleTimeoutMs (${this.#idleTimeoutMs}) must be at least 2 x retryMs (${this.#retryMs})`);
    }
  }

  get held(): boolean { return this.#held; }
  get takeovers(): number { return this.#takeovers; }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.#schedule(0);
  }

  async stop() {
    this.#running = false;
    clearTimeout(this.#timer);
    await this.#chain.catch(() => {});
    const client = this.#client;
    if (client && this.#held) {
      // Release at once, so the other hub takes over without waiting for the connection to close.
      try {
        await this.#bounded(client.query("SELECT pg_advisory_unlock($1::bigint)", [this.#key]));
      } catch { /* The connection closes next and the server drops the lock. */ }
    }
    this.#held = false;
    this.#drop();
  }

  /** Run a transaction on the lock connection. It refuses to start without the lock, and re-checks the lock inside. */
  run<T>(work: (tx: PostgresSession) => Promise<T>): Promise<T> {
    return this.#serial(async () => {
      const client = this.#client;
      if (!client || !this.#held) throw new NotHeld();
      const tx: PostgresSession = {
        query: async <Row extends pg.QueryResultRow>(sql: string, values?: unknown[]) => {
          const result = await client.query<Row>(sql, values);
          return Array.isArray(result) ? (result.at(-1) ?? { rows: [], rowCount: null }) : result;
        },
      };
      const attempt = async () => {
        await tx.query("BEGIN");
        const { rows } = await tx.query<{ held: boolean }>(`
          SELECT EXISTS (
            SELECT FROM pg_locks WHERE locktype = 'advisory' AND mode = 'ExclusiveLock' AND pid = pg_backend_pid() AND granted
              AND classid = 0 AND objid::bigint = $1 AND objsubid = 1
          ) AS held`, [this.#key]);
        if (rows[0]?.held !== true) throw new NotHeld();
        const result = await work(tx);
        await tx.query("COMMIT");
        return result;
      };
      try {
        // A write on a dead path must not hang: on a timeout the connection is dropped, which rolls back and releases the lock.
        const result = await this.#bounded(attempt(), this.#writeTimeoutMs, () => this.#drop());
        this.#faults = 0;
        this.#lastFault = undefined;
        return result;
      } catch (error) {
        try {
          await this.#bounded(client.query("ROLLBACK"));
        } catch {
          // The connection is unusable. Dropping it also drops the lock.
          this.#drop();
        }
        if (error instanceof NotHeld) this.#held = false;
        // A read-only or privilege failure (classes 25 and 42) will repeat: leave the lock for the other hub.
        // Only a five-character code is logged: any other text could carry host names or settings.
        const code = String((error as { code?: unknown } | null)?.code ?? "");
        if (/^(25|42)[A-Z0-9]{3}$/.test(code)) {
          this.#drop();
          // Back off, so the same fault does not move the lock between the hubs every retry. Say it once per change of code.
          this.#faults++;
          this.#faultTotal++;
          // The next tick was set while this hub held the lock, at the short ping interval. Replace it, or this hub would take the lock again at once.
          this.#schedule(lockBackoffMs(this.#retryMs, this.#faults));
          if (code !== this.#lastFault) {
            this.#lastFault = code;
            this.#log(new Error(`FileDeck Postgres disk sampler write failed (${code}); the sampler backs off up to ${MAX_BACKOFF_MS / 1000} s`));
          }
        }
        throw error instanceof NotHeld || error instanceof Fenced ? error : sanitized(error);
      }
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#chain.catch(() => {}).then(work);
    this.#chain = result.catch(() => {});
    return result;
  }

  #schedule(delay: number) {
    if (!this.#running) return;
    // One timer chain only: a second one would run for the life of the process.
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#tick(), delay);
    this.#timer.unref();
  }

  async #tick() {
    try {
      // A write fault while this tick waits behind it moves the lock away and sets the backoff. This tick then skips its step, or it would retake the lock at once.
      const faultsBefore = this.#faultTotal;
      await this.#serial(() => (this.#faultTotal > faultsBefore ? Promise.resolve() : this.#step()));
      this.#failing = false;
    } catch (error) {
      this.#held = false;
      this.#drop();
      if (!this.#failing) this.#log(sanitized(error));
      this.#failing = true;
    }
    this.#schedule(this.#delay());
  }

  /**
   * The holder pings every retryMs, always: a longer wait would pass the idle timeout of the session and move the lock. Only a hub that
   * does not hold the lock backs off after faults.
   */
  #delay(): number {
    return this.#held ? this.#retryMs : lockBackoffMs(this.#retryMs, this.#faults);
  }

  async #step() {
    if (!this.#running) return;
    // A fenced hub keeps no lock and takes none: the other hub samples.
    if (!this.#allowed()) {
      this.#drop();
      return;
    }
    if (!this.#client) {
      const options = this.#connection.poolOptions();
      // Keep the startup parameters the pool uses: the pooler accepts these. Keep-alive lets a silent network drop end the session.
      const client = new pg.Client({ ...options, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });
      client.on("error", () => {
        if (this.#client === client) {
          this.#held = false;
          this.#drop();
        }
      });
      await this.#bounded(client.connect(), undefined, () => this.#destroy(client));
      if (!this.#running) {
        await client.end().catch(() => {});
        return;
      }
      this.#client = client;
      try {
        // Settings of this session only. The server ends a session that goes silent, so a dead holder cannot keep the lock.
        const ms = String(Math.max(1, Math.floor(this.#idleTimeoutMs)));
        await this.#bounded(client.query(
          "SELECT set_config('idle_session_timeout', $1, false), set_config('idle_in_transaction_session_timeout', $1, false)", [`${ms}ms`]));
      } catch (error) {
        // Without the timeouts a dead holder could block sampling for hours: fail closed.
        this.#drop();
        throw error;
      }
    }
    const client = this.#client;
    if (!this.#held) {
      const { rows } = await this.#bounded(client.query<{ ok: boolean; pid: number }>(
        "SELECT pg_try_advisory_lock($1::bigint) AS ok, pg_backend_pid() AS pid", [this.#key]));
      if (rows[0]?.ok === true) {
        this.#held = true;
        this.#pid = rows[0].pid;
        this.#takeovers++;
      }
    } else {
      // This ping also keeps the session out of the idle timeout. A new backend pid means a transaction-mode pooler: drop the lock.
      const { rows } = await this.#bounded(client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"));
      if (rows[0]?.pid !== this.#pid) {
        this.#drop();
        throw new Error("The pooler must use session pooling for the disk sampler lock");
      }
    }
  }

  async #bounded<T>(query: Promise<T>, ms = Math.max(this.#retryMs * 3, 10_000), onTimeout?: () => void): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        query,
        new Promise<never>((_, reject) => { timer = setTimeout(() => { onTimeout?.(); reject(new Error("timeout")); }, ms); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #drop() {
    const client = this.#client;
    this.#client = undefined;
    this.#held = false;
    if (client) this.#destroy(client);
  }

  #destroy(client: pg.Client) {
    client.on("error", () => {});
    // Destroy the socket first: a graceful end waits for a server that may never answer.
    (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
    client.end().catch(() => {});
  }
}

export interface PostgresDiskHistoryOptions {
  /** The runtime pool for reads. The caller closes it. */
  database: PostgresDatabase;
  /** The runtime login for the dedicated lock connection. */
  connection: PostgresConnection;
  cfg: DiskHistoryConfig;
  /** False while a durable write fence holds this hub read-only (requirement 10). */
  writable?: () => boolean;
  lock?: SessionLockOptions;
}

type Gauge = { node: string; mountpoint: string; device: string; total: string; used: string; high: boolean };
type Row = { time: string; total: string; used: string; free: string; high: boolean };

export class PostgresDiskHistoryStore implements HubDiskHistoryStore {
  readonly #db: PostgresDatabase;
  readonly #cfg: DiskHistoryConfig;
  readonly #writable: () => boolean;
  readonly #lock: PostgresSessionLock;

  constructor(o: PostgresDiskHistoryOptions) {
    this.#db = o.database;
    this.#cfg = o.cfg;
    this.#writable = o.writable ?? (() => true);
    this.#lock = new PostgresSessionLock(o.connection, DISK_CYCLE_LOCK, { allowed: this.#writable, ...o.lock });
  }

  /** Start taking part in the sampler election. */
  activate() { this.#lock.start(); }

  /** Stop the election and release the lock. Call it before the connections close. */
  deactivate(): Promise<void> { return this.#lock.stop(); }

  leadership() { return { held: this.#lock.held, takeovers: this.#lock.takeovers }; }

  async close() { await this.deactivate(); }

  async lastCycle(): Promise<number | undefined> {
    const { rows } = await this.#db.query<{ time: string }>("SELECT time FROM filedeck.disk_cycle WHERE id = 1");
    return rows[0] ? Number(rows[0].time) : undefined;
  }

  /**
   * Run one cycle if this hub holds the lock, the cycle is due and writes are allowed. The lock holder collects first,
   * then writes the samples, rollups, retention and cycle marker in one transaction on the lock connection.
   */
  async sampleCycle(at: number, collect: () => Promise<NodeSample[]>): Promise<boolean> {
    if (!this.#lock.held || !this.#writable()) return false;
    // Read after taking the lock: a holder that lost it cannot have committed after this read.
    const last = await this.lastCycle();
    if (last !== undefined && at - last < this.#cfg.intervalMs) return false;
    const batch = await collect();
    try {
      return await this.#lock.run(async (tx) => {
        if (!this.#writable()) throw new Fenced();
        const { rows } = await tx.query<{ time: string }>("SELECT time FROM filedeck.disk_cycle WHERE id = 1");
        // Another holder may have committed this interval before it lost the lock.
        if (rows[0] && at - Number(rows[0].time) < this.#cfg.intervalMs) return false;
        await this.#write(tx, at, batch);
        if (!this.#writable()) throw new Fenced();
        return true;
      });
    } catch (error) {
      // A lost lock or a fence skips the cycle. The next holder samples it.
      if (error instanceof NotHeld || error instanceof Fenced) return false;
      throw error;
    }
  }

  async #write(tx: PostgresSession, at: number, batch: NodeSample[]) {
    const cfg = this.#cfg;
    for (const { node, mounts } of batch) {
      for (const m of mounts) {
        if (m.unreachable || m.total <= 0) {
          await tx.query("UPDATE filedeck.disk_fs SET seen = $1 WHERE node = $2 AND mountpoint = $3 AND device = $4", [at, node, m.mountpoint, m.device]);
          continue;
        }
        const { rows: [fs] } = await tx.query<{ id: string; high: boolean | null }>(`
          INSERT INTO filedeck.disk_fs (node, mountpoint, device, seen, aliases) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (node, mountpoint, device) DO UPDATE SET seen = excluded.seen, aliases = excluded.aliases
          RETURNING id, high`, [node, m.mountpoint, m.device, at, JSON.stringify(m.aliases ?? [])]);
        const high = highUsage(m, fs!.high === true, cfg) === 1;
        await tx.query(`
          WITH latest AS (
            UPDATE filedeck.disk_fs SET time = $2, total = $3, used = $4, free = $5, high = $6 WHERE id = $1
          ), point AS (
            INSERT INTO filedeck.disk_sample (fs, time, total, used, free, high) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (fs, time) DO UPDATE SET total = excluded.total, used = excluded.used, free = excluded.free, high = excluded.high
          )
          INSERT INTO filedeck.disk_hour (fs, hour, time, total, used, free, high) VALUES ($1, $7, $2, $3, $4, $5, $6)
          ON CONFLICT (fs, hour) DO UPDATE SET time = excluded.time, total = excluded.total, used = excluded.used,
            free = excluded.free, high = excluded.high`,
        [fs!.id, at, m.total, m.used, m.free, high, Math.floor(at / HOUR)]);
      }
      // A successful listing can confirm a removal. A failed listing leaves the last gauges intact.
      await tx.query("UPDATE filedeck.disk_fs SET time = NULL, high = NULL WHERE node = $1 AND seen < $2 AND time IS NOT NULL", [node, at]);
    }
    const expires = at - cfg.retentionMs;
    await tx.query("DELETE FROM filedeck.disk_sample WHERE time < $1", [Math.max(expires, rawCutoff(at))]);
    await tx.query("DELETE FROM filedeck.disk_hour WHERE time < $1", [expires]);
    await tx.query(`DELETE FROM filedeck.disk_fs WHERE seen < $1 AND NOT EXISTS (SELECT FROM filedeck.disk_hour WHERE fs = disk_fs.id)`, [expires]);
    await tx.query(`INSERT INTO filedeck.disk_cycle (id, time) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET time = excluded.time`, [at]);
  }

  async alert(node: string, m: Pick<Mount, "mountpoint" | "device">): Promise<"high" | undefined> {
    const { rows } = await this.#db.query<{ high: boolean | null }>(`
      SELECT high FROM filedeck.disk_fs WHERE node = $1 AND time IS NOT NULL AND (
        (mountpoint = $2 AND device = $3) OR EXISTS (
          SELECT FROM jsonb_array_elements(aliases::jsonb) AS a(value) WHERE a.value ->> 'mountpoint' = $2 AND a.value ->> 'device' = $3
        )
      ) ORDER BY time DESC LIMIT 1`, [node, m.mountpoint, m.device]);
    return rows[0]?.high === true ? "high" : undefined;
  }

  async overviewHistory(node: string, mount: Pick<Mount, "mountpoint" | "device">, until: number) {
    return (await this.overviewHistories(node, [mount], until))[0]!;
  }

  async overviewHistories(node: string, mounts: readonly Pick<Mount, "mountpoint" | "device">[], until: number) {
    if (!mounts.length) return [];
    const since = until - 7 * DAY;
    const values = mounts.map((_, i) => `(${i}, $${2 * i + 2}::text, $${2 * i + 3}::text)`);
    const first = `$${values.length * 2 + 2}::bigint`;
    const last = `$${values.length * 2 + 3}::bigint`;
    const args: unknown[] = [node, ...mounts.flatMap(({ mountpoint, device }) => [mountpoint, device]), since, until];
    const { rows } = await this.#db.query<{ idx: number; time: string; total: string; used: string; free: string; high: boolean }>(`
      WITH mounts(idx, mountpoint, device) AS (VALUES ${values.join(", ")}),
      selected AS MATERIALIZED (
        SELECT m.idx, (
          SELECT f.id FROM filedeck.disk_fs AS f
          WHERE f.node = $1 AND (
            (f.mountpoint = m.mountpoint AND f.device = m.device) OR EXISTS (
              SELECT FROM jsonb_array_elements(f.aliases::jsonb) AS a(value)
              WHERE a.value ->> 'mountpoint' = m.mountpoint AND a.value ->> 'device' = m.device
            )
          )
          ORDER BY f.seen DESC, (f.mountpoint = m.mountpoint AND f.device = m.device) DESC, f.id DESC LIMIT 1
        ) AS fs FROM mounts AS m
      )
      SELECT f.idx, d.time, d.total, d.used, d.free, d.high
      FROM selected AS f JOIN filedeck.disk_hour AS d ON d.fs = f.fs
      WHERE d.hour = (
        SELECT hour FROM filedeck.disk_hour WHERE fs = f.fs AND time < ${first} ORDER BY time DESC LIMIT 1
      )
      UNION ALL
      SELECT f.idx, d.time, d.total, d.used, d.free, d.high
      FROM selected AS f JOIN filedeck.disk_hour AS d ON d.fs = f.fs
      WHERE d.time BETWEEN ${first} AND ${last}
      ORDER BY idx, time`, args);
    const grouped = mounts.map((): Reading[] => []);
    for (const r of rows) {
      grouped[Number(r.idx)]!.push({
        time: Number(r.time),
        total: Number(r.total),
        used: Number(r.used),
        free: Number(r.free),
        high: r.high === true ? 1 : 0,
      });
    }
    return grouped.map((group) => overviewWindows(group, until));
  }

  history(node: string, mount: string, range: Range) {
    // Keep the bounds and the buckets on one snapshot, and on either hub.
    return this.#db.transaction(async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      return this.#readHistory(tx, node, mount, range);
    });
  }

  async #readHistory(tx: PostgresSession, node: string, mount: string, { since, until, step }: Range) {
    const last = await tx.query<{ time: string }>("SELECT time FROM filedeck.disk_cycle WHERE id = 1");
    const cutoff = rawCutoff(last.rows[0] ? Number(last.rows[0].time) : until);
    const { rows: [alias] } = await tx.query<{ mountpoint: string }>(`
      SELECT mountpoint FROM filedeck.disk_fs
      WHERE node = $1 AND (mountpoint = $2 OR EXISTS (SELECT FROM jsonb_array_elements(aliases::jsonb) AS a(value) WHERE a.value ->> 'mountpoint' = $2))
      ORDER BY seen DESC, (mountpoint = $2) DESC LIMIT 1`, [node, mount]);
    const canonical = alias?.mountpoint ?? mount;
    // Old rows use the last observed value of each UTC hour, with its original time.
    const data = `
      SELECT s.time, s.total, s.used, s.free, s.high, f.device
      FROM filedeck.disk_fs AS f JOIN filedeck.disk_sample AS s ON f.id = s.fs
      WHERE f.node = $1 AND f.mountpoint = $2 AND s.time BETWEEN $3 AND $4
      UNION ALL
      SELECT s.time, s.total, s.used, s.free, s.high, f.device
      FROM filedeck.disk_fs AS f JOIN filedeck.disk_hour AS s ON f.id = s.fs
      WHERE f.node = $1 AND f.mountpoint = $2 AND s.time BETWEEN $3 AND $5`;
    const bounds = async (to: number) => (await tx.query<{ used: string; high: boolean; device: string }>(
      `SELECT used, high, device FROM (${data}) AS d ORDER BY time DESC LIMIT 1`,
      [node, canonical, 0, to, Math.min(to, cutoff - 1)])).rows[0];
    const end = await bounds(until);
    const start = await bounds(since);
    const { rows } = await tx.query<Row>(`
      SELECT time, total, used, free, high FROM (
        SELECT *, row_number() OVER (PARTITION BY ((time - $6::bigint) / $7::bigint) ORDER BY time DESC) AS pos
        FROM (${data}) AS d
      ) AS ranked WHERE pos = 1 ORDER BY time LIMIT ${MAX_HISTORY_POINTS}`,
    [node, canonical, since, until, Math.min(until, cutoff - 1), since, step]);
    return {
      points: rows.map(({ time, total, used, free, high }) => ({
        time: Number(time), total: Number(total), used: Number(used), free: Number(free), ...(high ? { alert: "high" as const } : {}),
      })),
      delta: rows.length && start && end && start.device === end.device ? Number(end.used) - Number(start.used) : null,
      ...(end?.high === true ? { alert: "high" as const } : {}),
    };
  }

  async metricLines(nodes: ReadonlySet<string>): Promise<string[]> {
    const { rows } = await this.#db.query<Gauge>(`
      SELECT node, mountpoint, device, total, used, high FROM filedeck.disk_fs WHERE time IS NOT NULL
      ORDER BY node COLLATE "C", mountpoint COLLATE "C", device COLLATE "C"`);
    const readings: GaugeReading[] = rows.filter((r) => nodes.has(r.node)).map((r) => ({
      node: r.node, mountpoint: r.mountpoint, device: r.device, total: Number(r.total), used: Number(r.used), high: Number(r.high === true),
    }));
    return gaugeLines(readings);
  }
}
