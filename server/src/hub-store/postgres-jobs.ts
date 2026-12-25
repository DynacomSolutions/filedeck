import type { HubJobStore, WriteGate } from "./jobs.ts";
import type { PostgresCallLimits, PostgresDatabase, PostgresSession } from "./postgres.ts";
import { SqliteWriteUnavailable } from "./sqlite-fence.ts";
import type { JobRow } from "../job-store.ts";

/** The database clock in milliseconds. Leases use it, so hubs with different clocks agree on when a lease ends. */
const DB_NOW = "(floor(extract(epoch FROM clock_timestamp()) * 1000))::bigint";
const LIVE = "state IN ('queued', 'running')";
const WEEK = 7 * 24 * 3600_000;
const COLUMNS = `id, scope, kind, title, params, view, state, owner, beat, cancel, created_at, finished_at, seen_at, "user", fence,
  coalesce(lease_until, 0) < ${DB_NOW} AS expired`;

type DbRow = Omit<JobRow, "beat" | "created_at" | "finished_at" | "seen_at"> &
  { beat: string; created_at: string; finished_at: string | null; seen_at: string; fence: string; expired: boolean };
/** A cached row: the stored columns, the fence of the owner's lease and whether the lease had ended when the row was read. */
type Row = JobRow & { fence: bigint; expired: boolean };
/** `create`: this hub made the job and has not stored it yet. Only such a write may insert, so a stale owner cannot bring back a pruned row. */
type Put = Omit<JobRow, "cancel"> & { fence: bigint; create: boolean };
/** `id`: the one job row that the statement changes, so the flush can lock the rows of a transaction in one order. */
type Op = { sql: string; values: unknown[]; id?: string };

const live = (state: string) => state === "queued" || state === "running";
const convert = (r: DbRow): Row => ({
  ...r, beat: Number(r.beat), created_at: Number(r.created_at), finished_at: r.finished_at === null ? null : Number(r.finished_at),
  seen_at: Number(r.seen_at), fence: BigInt(r.fence),
});
const plain = ({ fence: _fence, expired: _expired, ...row }: Row): JobRow => row;
/** SQLSTATE classes of a statement that fails the same way every time (data, constraint and syntax errors). A retry would only repeat it. */
const permanent = (error: unknown) => /^(22|23|42)/.test((error as { code?: string } | null)?.code ?? "");

export interface PostgresJobStoreOptions {
  /** How long a silent owner keeps its jobs. The queue passes the same value as `leaseMs` when it asks for orphans. */
  leaseMs?: number;
  gate?: WriteGate;
  /** How often an idle hub reads the table to learn of a peer's live job (a peer may die and leave it). */
  pollMs?: number;
  /** How long writes wait to join one transaction. */
  flushMs?: number;
  log?: (message: string) => void;
  /** The longest that one statement or transaction may take. A longer one is cancelled and counts as a failed write. Default 8 s. */
  queryMs?: number;
}

/** The time that a database call may take before the store gives up on it. The pool settings of the hub use the same value. */
export const HUB_QUERY_MS = 8000;

/**
 * Hub jobs in Postgres, shared by every hub. The operations queue reads the store without waiting, so this class keeps a copy of the table.
 * Reads come from the copy. The tick of the queue loads it again (`refresh`), after it writes the queued changes.
 * Writes change the copy at once and join a queue. One transaction writes the queue, newest state of each job only.
 *
 * Ownership is a lease on the row. Every write of an owner names the owner and the fence of its lease, and a write from a stale owner changes
 * nothing. A hub takes an expired job with a compare-and-set that raises the fence. The row lock skips a row that another hub is taking now.
 * A hub that cannot reach the database for most of a lease period must stop its jobs (`leaseHeld`), because another hub may own them.
 */
export class PostgresJobStore implements HubJobStore {
  private rows = new Map<string, Row>();
  private loaded = false;
  private loadedAt = 0;
  /**
   * For each live job of this hub: when the last committed write that renewed its lease began (monotonic clock). The lease of the database
   * clock began at or after that moment, so a lease measured from here never outlives the real one. A read does not renew a lease, and nor
   * does a claim that took nothing. A new job starts here when it is made, before its insert. A hub with no live job has no entry, so an
   * idle hub does not hold an old time that would stop the next job.
   */
  private renewedAt = new Map<string, number>();
  /** Jobs that a write of this hub showed to be another hub's (the write changed no row). The hub must stop them. */
  private lostIds = new Set<string>();
  /** Rows that were in the copy and are gone from the table (pruned, deleted by a peer): a late write of a finished job must not bring one back. */
  private gone = new Set<string>();
  /** New jobs of this hub whose insert committed: id and the moment (monotonic) that the commit returned. A read that began before it may not show the row. */
  private inserted = new Map<string, number>();
  private puts = new Map<string, { row: Put; version: number }>();
  private ops: Op[] = [];
  private version = 0;
  private flushing?: Promise<boolean>;
  private refreshing?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly lastLog = new Map<string, number>();
  private readonly leaseMs: number;

  constructor(private readonly db: PostgresDatabase, private readonly o: PostgresJobStoreOptions = {}) {
    this.leaseMs = o.leaseMs ?? 30_000;
  }

  allowsWrites(): boolean {
    return !this.o.gate || this.o.gate.allowsWrites();
  }

  /** Writes that the fence refuses are skipped, as the SQLite store skips a write it cannot make. */
  private canWrite(): boolean {
    return !this.closed && this.allowsWrites();
  }

  /** The lease of one job. True for a job that this hub holds no live row of: a lease only matters while the hub holds a row. */
  leaseHeld(id: string): boolean {
    if (this.lostIds.has(id)) return false;
    const at = this.renewedAt.get(id);
    return at === undefined || performance.now() - at < this.leaseMs * 0.8;
  }

  /** Server-side limits for each call, a little under the client limit, so the server cancels first and the pool keeps its connection. */
  private limits(): PostgresCallLimits {
    const ms = this.o.queryMs ?? HUB_QUERY_MS;
    return { statementMs: Math.max(1, Math.floor(ms * 0.9)), lockMs: Math.max(1, Math.min(Math.floor(ms * 0.9), 2000)) };
  }

  private remember(set: Set<string>, id: string) {
    set.add(id);
    if (set.size > 10_000) set.delete(set.values().next().value!);
  }

  /** The write of a live job of this hub changed no row: the row is another hub's (or gone). Stop trusting it at once. */
  private lose(id: string, owner: string) {
    this.renewedAt.delete(id);
    this.remember(this.lostIds, id);
    const r = this.rows.get(id);
    if (r && r.owner === owner) r.owner = "";
  }

  /** A committed write of a live job changed its row: the lease began at `started` or later. */
  private renew(id: string, started: number) {
    const at = this.renewedAt.get(id);
    if (at !== undefined) this.renewedAt.set(id, Math.max(at, started));
  }

  // ------------------------------------------------------------------ reads (from the copy)

  get(id: string, scope: string): JobRow | undefined {
    const r = this.rows.get(id);
    return r && r.scope === scope ? plain(r) : undefined;
  }

  list(scope: string): JobRow[] {
    return [...this.rows.values()].filter((r) => r.scope === scope).map(plain);
  }

  liveCount(scope: string): number {
    if (!this.loaded) return -1;
    let n = 0;
    for (const r of this.rows.values()) if (r.scope === scope && live(r.state)) n++;
    return n;
  }

  paramsBytes(scope: string): number {
    let n = 0;
    for (const r of this.rows.values()) if (r.scope === scope && live(r.state)) n += r.params?.length ?? 0;
    return n;
  }

  canceled(owner: string): string[] {
    return [...this.rows.values()].filter((r) => r.owner === owner && r.cancel === 1 && live(r.state)).map((r) => r.id);
  }

  flagged(owner: string): { id: string; cancel: number }[] {
    return [...this.rows.values()].filter((r) => r.owner === owner && (r.cancel === 2 || r.cancel === 3) && live(r.state)).map((r) => ({ id: r.id, cancel: r.cancel }));
  }

  /** Live jobs whose lease ended (or whose owner handed them over), and the live rows of `me`. The caller skips those it holds. */
  orphans(scope: string, me: string, _cutoff: number): JobRow[] {
    return [...this.rows.values()].filter((r) => r.scope === scope && live(r.state) && (r.owner === me || r.expired)).map(plain);
  }

  // ------------------------------------------------------------------ writes (the copy first, the database after)

  /** Insert, or update the row while `r.owner` still owns it. False when another hub owns it. The database decides at the flush. */
  put(r: Omit<JobRow, "cancel">): boolean {
    if (!this.canWrite()) throw new SqliteWriteUnavailable();
    const old = this.rows.get(r.id);
    if (old && old.owner !== r.owner) return false;
    if (old && live(old.state) && !this.leaseHeld(r.id)) {
      // This hub has not reached the database for most of a lease period, so another hub may own the job by now. Say that the job is
      // not ours (the queue stops it at this checkpoint). The next refresh shows the truth, and a hub that adopts the job reconciles it.
      old.owner = "";
      return false;
    }
    // a finished job that a peer pruned or dismissed stays gone: only the hub that makes a job inserts it, and it does that with a live state
    if (!old && !live(r.state) && this.gone.has(r.id)) return true;
    const params = r.params === "" ? null : (r.params ?? old?.params ?? null);
    const row: Row = {
      ...r, params, cancel: old?.cancel ?? 0, seen_at: old?.seen_at ?? 0, user: old ? old.user : (r.user ?? null),
      fence: old?.fence ?? 0n, expired: false,
    };
    this.rows.set(r.id, row);
    this.queuePut({ ...r, user: old ? old.user : (r.user ?? null), fence: row.fence, create: !old });
    if (!live(r.state)) this.renewedAt.delete(r.id);
    else if (!old) {
      // the lease of a new job runs from its own insert, which comes after this moment
      this.lostIds.delete(r.id);
      this.gone.delete(r.id);
      this.renewedAt.set(r.id, performance.now());
    } else if (!this.renewedAt.has(r.id)) this.renewedAt.set(r.id, performance.now());
    return true;
  }

  private queuePut(row: Put) {
    // A write that keeps the stored params (null) must not hide params that an earlier write of the same job has not stored yet.
    const before = this.puts.get(row.id)?.row;
    const earlier = before?.params ?? null;
    if (row.params === null && earlier !== null) row = { ...row, params: earlier };
    if (before?.create && !row.create) row = { ...row, create: true };
    this.puts.set(row.id, { row, version: ++this.version });
    this.schedule();
  }

  /** Heartbeat for the owner's live jobs. Returns the ids that are no longer ours live, or undefined when the store is closed to writes. */
  beatAll(owner: string, items: { id: string; view: string }[], now: number): string[] | undefined {
    if (!this.canWrite()) return undefined;
    const lost: string[] = [];
    for (const { id, view } of items) {
      const r = this.rows.get(id);
      if (!r || r.owner !== owner || !live(r.state)) {
        lost.push(id);
        continue;
      }
      r.view = view;
      r.beat = now;
      const { cancel: _cancel, seen_at: _seen, expired: _expired, ...put } = r;
      this.queuePut({ ...put, params: null, create: false });
    }
    return lost;
  }

  private op(sql: string, values: unknown[], id?: string) {
    this.ops.push({ sql, values, id });
    this.schedule();
  }

  setCancel(id: string, scope: string): boolean {
    const r = this.rows.get(id);
    if (!this.canWrite() || !r || r.scope !== scope || !live(r.state)) return false;
    r.cancel = 1;
    this.op(`UPDATE filedeck.hub_jobs SET cancel = 1 WHERE id = $1 AND scope = $2 AND ${LIVE}`, [id, scope], id);
    return true;
  }

  flagCancel(id: string, scope: string): "flagged" | "ended" | "busy" {
    return this.setCancel(id, scope) ? "flagged" : "ended";
  }

  /** Ask the owner for pause (2) or resume (3); a pending cancel is never overwritten. */
  setFlag(id: string, scope: string, flag: 2 | 3): boolean {
    const r = this.rows.get(id);
    if (!this.canWrite() || !r || r.scope !== scope || r.cancel === 1 || !live(r.state)) return false;
    r.cancel = flag;
    this.op(`UPDATE filedeck.hub_jobs SET cancel = $1 WHERE id = $2 AND scope = $3 AND cancel <> 1 AND ${LIVE}`, [flag, id, scope], id);
    return true;
  }

  /** Clear the request that was read, so one that arrived since (a resume after a pause) is kept. */
  clearFlag(id: string, flag: number) {
    if (!this.canWrite()) return;
    const r = this.rows.get(id);
    if (!r) return;
    if (r.cancel === flag) r.cancel = 0;
    // only the owner clears a request, and only under the fence that it holds
    this.op("UPDATE filedeck.hub_jobs SET cancel = 0 WHERE id = $1 AND cancel = $2 AND owner = $3 AND fence = $4", [id, flag, r.owner, r.fence.toString()], id);
  }

  /** The owner is stopping: let another hub adopt its live jobs at once. */
  release(owner: string) {
    if (!this.canWrite()) return;
    // one statement for each row, under the fence of the owner, so a row that another hub took is left alone.
    // The queued writes of the owner go first (the flush runs the puts before the other statements, and locks the rows in id order).
    for (const r of this.rows.values()) if (r.owner === owner && live(r.state)) {
      r.beat = 0;
      r.expired = true;
      this.op(`UPDATE filedeck.hub_jobs SET beat = 0, lease_until = 0 WHERE id = $1 AND owner = $2 AND fence = $3 AND ${LIVE}`, [r.id, owner, r.fence.toString()], r.id);
    }
  }

  delete(id: string, scope: string) {
    if (!this.canWrite()) return;
    const r = this.rows.get(id);
    if (r && r.scope === scope) {
      this.rows.delete(id);
      this.puts.delete(id);
      this.remember(this.gone, id);
      this.renewedAt.delete(id);
      this.inserted.delete(id);
    }
    this.op("DELETE FROM filedeck.hub_jobs WHERE id = $1 AND scope = $2", [id, scope], id);
  }

  /** Keep the newest `keep` finished rows of the scope; drop anything finished over a week ago. */
  prune(scope: string, keep: number, now: number) {
    if (!this.canWrite()) return;
    const finished = [...this.rows.values()].filter((r) => r.scope === scope && r.finished_at !== null)
      .sort((a, b) => b.finished_at! - a.finished_at! || (a.id < b.id ? -1 : 1));
    finished.forEach((r, i) => {
      if (i >= keep || r.finished_at! < now - WEEK) {
        this.rows.delete(r.id);
        this.puts.delete(r.id);
        this.remember(this.gone, r.id);
        // the row leaves the copy: its clock entry (a job that stopStale dropped, or that a peer took and finished) leaves with it
        this.renewedAt.delete(r.id);
        this.lostIds.delete(r.id);
        this.inserted.delete(r.id);
      }
    });
    this.op(`DELETE FROM filedeck.hub_jobs WHERE scope = $1 AND finished_at IS NOT NULL AND (finished_at < $2 OR id NOT IN
      (SELECT id FROM filedeck.hub_jobs WHERE scope = $1 AND finished_at IS NOT NULL ORDER BY finished_at DESC, id LIMIT $3))`,
    [scope, now - WEEK, keep]);
  }

  /** Compare and swap on the lease. Only one hub wins a given (owner, beat), and only once the lease has ended. */
  async claim(id: string, from: string, beat: number, me: string, now: number): Promise<boolean> {
    if (!this.canWrite()) return false;
    const started = performance.now();
    const { rows: [r] } = await this.bounded(() => this.db.query<DbRow>(`
      UPDATE filedeck.hub_jobs SET owner = $4, beat = $5, fence = fence + 1, lease_until = ${DB_NOW} + $6
      WHERE id = (SELECT id FROM filedeck.hub_jobs
        WHERE id = $1 AND owner = $2 AND beat = $3 AND ${LIVE} AND coalesce(lease_until, 0) < ${DB_NOW} FOR UPDATE SKIP LOCKED)
      RETURNING ${COLUMNS}
    `, [id, from, beat, me, now, this.leaseMs], this.limits()));
    // the statement ran in one transaction of its own: a row that it took holds a lease of the database clock from a moment after `started`
    if (r) {
      // the copy is the row that the claim took, whole: the caller adopts it, and a read taken before the claim must not replace it
      this.rows.set(id, { ...convert(r), expired: false });
      this.lostIds.delete(id);
      this.gone.delete(id);
      this.renewedAt.set(id, Math.max(this.renewedAt.get(id) ?? 0, started));
    }
    return r !== undefined;
  }

  // ------------------------------------------------------------------ the database

  private schedule(delay = this.o.flushMs ?? 25) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // flush() writes nothing while the fence is closed: the queue stays and the next try finds the gate open
      void this.flush().then((ok) => ok || this.schedule(1000));
    }, delay);
    this.timer.unref();
  }

  private pending(): boolean {
    return this.puts.size > 0 || this.ops.length > 0;
  }

  /** Run a database call with a time limit. The signal ends a transaction at the limit, and the pool drops its connection. */
  private bounded<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const control = new AbortController();
    const limit = this.o.queryMs ?? HUB_QUERY_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        control.abort();
        reject(new Error("FileDeck Postgres operation timed out"));
      }, limit);
      timer.unref();
    });
    const call = run(control.signal);
    call.catch(() => undefined); // a call that ends after the limit must not raise an unhandled rejection
    return Promise.race([call, expired]).finally(() => clearTimeout(timer));
  }

  /** The write of one job. Only a job that this hub made and has not stored yet is inserted; every other write changes the row it owns. */
  private upsert(tx: PostgresSession, r: Put) {
    const values = [r.id, r.scope, r.kind, r.title, r.params, r.view, r.state, r.owner, r.beat, r.created_at, r.finished_at, r.user ?? null, this.leaseMs, r.fence.toString()];
    if (!r.create) {
      return tx.query(`
        UPDATE filedeck.hub_jobs SET
          params = CASE $2::text WHEN '' THEN NULL ELSE coalesce($2::text, params) END,
          view = $3, state = $4, beat = $6, finished_at = $7, lease_until = ${DB_NOW} + $8
        WHERE id = $1 AND owner = $5 AND fence = $9
      `, [r.id, r.params, r.view, r.state, r.owner, r.beat, r.finished_at, this.leaseMs, r.fence.toString()]);
    }
    return tx.query(`
      INSERT INTO filedeck.hub_jobs AS j (id, scope, kind, title, params, view, state, owner, beat, created_at, finished_at, "user", lease_until)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, ${DB_NOW} + $13)
      ON CONFLICT (id) DO UPDATE SET
        params = CASE excluded.params WHEN '' THEN NULL ELSE coalesce(excluded.params, j.params) END,
        view = excluded.view, state = excluded.state, beat = excluded.beat, finished_at = excluded.finished_at, lease_until = excluded.lease_until
        WHERE j.owner = excluded.owner AND j.fence = $14
    `, values);
  }

  /** One transaction: the newest put of each job, then the other statements in order. A statement that fails for good is dropped. */
  private async flushOnce(): Promise<boolean> {
    const puts = [...this.puts];
    const ops = this.ops.slice();
    if (!puts.length && !ops.length) return true;
    // The fence closed: what is queued stays queued, and it goes out when the gate opens.
    if (!this.canWrite()) return false;
    const done = (written: Map<string, number>, count: number) => {
      const committed = performance.now();
      for (const [id, version] of written) {
        const sent = puts.find(([pid]) => pid === id)?.[1].row;
        if (sent?.create && live(sent.state)) this.inserted.set(id, committed);
        const kept = this.puts.get(id);
        if (!kept) continue;
        // the job is stored now: a later write of it only updates
        if (kept.version === version) this.puts.delete(id);
        else this.puts.set(id, { ...kept, row: { ...kept.row, create: false } });
      }
      this.ops.splice(0, count);
    };
    const versions = new Map(puts.map(([id, p]) => [id, p.version]));
    // before the statements run: the lease that they write began after this moment
    const started = performance.now();
    try {
      let renewed: string[] = [];
      let lost: [string, string][] = [];
      await this.bounded((signal) => this.db.transaction(async (tx) => {
        renewed = [];
        lost = [];
        // Two hubs write rows of each other (a cancel, a resume) while they write their own. Every transaction takes its row locks in the
        // order of the ids, so two of them never wait for each other: a wait of that kind would last until the deadlock check, 1 s.
        const ids = [...new Set([...puts.map(([id]) => id), ...ops.flatMap((o) => (o.id ? [o.id] : []))])].sort();
        if (ids.length > 1) await tx.query("SELECT id FROM filedeck.hub_jobs WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [ids]);
        for (const [, { row }] of puts) {
          const result = await this.upsert(tx, row);
          if (!live(row.state)) continue;
          if ((result.rowCount ?? 0) > 0) renewed.push(row.id);
          else if (!row.create) lost.push([row.id, row.owner]); // the owner or the fence changed under us
        }
        for (const op of ops) await tx.query(op.sql, op.values);
      }, signal, this.limits()));
      done(versions, ops.length);
      // only a committed write that took or renewed a live row renews the lease of that job
      for (const id of renewed) this.renew(id, started);
      // a live write that changed no row: the job is not ours. The queue stops it at once, and `leaseHeld` refuses it from now on.
      for (const [id, owner] of lost) this.lose(id, owner);
      return true;
    } catch (error) {
      if (!permanent(error)) return this.failed(error);
      // one bad statement must not hold the rest: write them one at a time and drop the ones that fail for good
      for (const [id, { row, version }] of puts) {
        if (!this.canWrite()) return false;
        const began = performance.now();
        try {
          const result = await this.bounded((signal) => this.db.transaction((tx) => this.upsert(tx, row), signal, this.limits()));
          if (live(row.state)) {
            if ((result.rowCount ?? 0) > 0) this.renew(id, began);
            else if (!row.create) this.lose(id, row.owner);
          }
        } catch (e) {
          if (!permanent(e)) return this.failed(e);
          this.log("dropped-put", "jobs: dropped a job write that the shared store refuses");
        }
        if (this.puts.get(id)?.version === version) this.puts.delete(id);
      }
      for (const op of ops) {
        if (!this.canWrite()) return false;
        try {
          await this.bounded(() => this.db.query(op.sql, op.values, this.limits()));
        } catch (e) {
          if (!permanent(e)) return this.failed(e);
          this.log("dropped-op", "jobs: dropped a statement that the shared store refuses");
        }
        this.ops.shift();
      }
      return true;
    }
  }

  private failed(error: unknown): false {
    const code = (error as { code?: string } | null)?.code;
    this.log("retry", `jobs: the shared store did not take the writes${code ? ` (${code})` : ""}; they are tried again`);
    return false;
  }

  /** One limit for each kind of message, so a retry message never hides a dropped write. */
  private log(kind: string, message: string) {
    const now = Date.now();
    if (now - (this.lastLog.get(kind) ?? 0) < 60_000) return;
    this.lastLog.set(kind, now);
    (this.o.log ?? console.error)(message);
  }

  /** Write what is queued. One flush runs at a time and the next one starts after it. Returns false when the database refused or was unreachable, or the fence is closed. */
  flush(): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      for (let i = 0; i < 5 && this.pending(); i++) if (!(await this.flushOnce())) return false;
      return true;
    };
    const next = (this.flushing ?? Promise.resolve(true)).then(run, run);
    const tracked = next.finally(() => { if (this.flushing === tracked) this.flushing = undefined; });
    return (this.flushing = tracked);
  }

  /** Wait for the queued writes. True when the database holds all of them (a closed fence or an unreachable database gives false). */
  async settle(): Promise<boolean> {
    await this.flush();
    return !this.pending();
  }

  /** Load the table, after the queued writes. A pending write that did not reach the database stays on top of what was loaded. */
  refresh(maxAgeMs = 0): Promise<void> {
    if (this.loaded && Date.now() - this.loadedAt < maxAgeMs) return Promise.resolve();
    return (this.refreshing ??= (async () => {
      await this.flush();
      const began = performance.now();
      const { rows } = await this.bounded(() => this.db.query<DbRow>(`SELECT ${COLUMNS} FROM filedeck.hub_jobs`, undefined, this.limits()));
      const next = new Map<string, Row>();
      for (const r of rows) {
        const read = convert(r);
        // a claim of this hub that committed after the read began has a higher fence: the copy is newer than the read
        const cur = this.rows.get(r.id);
        next.set(r.id, cur && cur.fence > read.fence ? cur : read);
      }
      // a row we still have to write, and the rows we deleted, are what we know best
      for (const [id, { row }] of this.puts) {
        const db = next.get(id);
        if (!db || db.owner === row.owner) next.set(id, { ...(db ?? { cancel: 0, seen_at: 0, expired: false }), ...row, params: row.params ?? db?.params ?? null });
      }
      for (const [id, at] of this.inserted) if (at < began) this.inserted.delete(id);
      for (const [id, old] of this.rows) {
        if (next.has(id)) continue;
        // A new job of this hub whose insert committed after this read began is not in the read yet: it is not gone.
        // A finished write of it must still reach the table (else the row stays running, and a peer runs the job again).
        if (live(old.state) && this.inserted.has(id)) continue;
        this.remember(this.gone, id);
      }
      // a clock entry of a job that left the copy, or that is no longer live in the table, is of no use
      for (const id of this.renewedAt.keys()) {
        const row = next.get(id);
        if (row ? !live(row.state) : !this.inserted.has(id)) this.renewedAt.delete(id);
      }
      this.rows = next;
      this.loaded = true;
      // a read shows the table; it does not renew a lease
      this.loadedAt = Date.now();
    })().finally(() => { this.refreshing = undefined; }));
  }

  /** Read the table now and then while the queue sleeps, so a hub learns of a live job of a peer (it may need to adopt it). */
  watch(onChange: () => void): () => void {
    const timer = setInterval(() => {
      void this.refresh().then(() => this.liveAny() && onChange(), () => undefined);
    }, this.o.pollMs ?? 5000);
    timer.unref();
    return () => clearInterval(timer);
  }

  private liveAny(): boolean {
    for (const r of this.rows.values()) if (live(r.state)) return true;
    return false;
  }

  /** Write what is queued and stop. Wait for any in-flight flush to drain. The database pool belongs to the hub. */
  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.canWrite()) await this.flush().catch(() => false);
    this.closed = true;
    await this.flushing?.catch(() => false);
  }
}
