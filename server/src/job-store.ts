import type { JobOrigin, JobState } from "./jobs.ts";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openHubSqlite, SqliteWriteUnavailable, type SqliteStoreAccess } from "./hub-store/sqlite-fence.ts";
import { openDb } from "./index-cache.ts";

export interface JobRow {
  id: string;
  scope: string;
  kind: string;
  title: string;
  /** JSON of an explicit allowlist, null = the job cannot be rebuilt */
  params: string | null;
  /** JobView JSON */
  view: string;
  state: string;
  owner: string;
  beat: number;
  cancel: number;
  created_at: number;
  finished_at: number | null;
  /** when a client last waited on or polled the job through any process (0 = never recorded) */
  seen_at?: number;
  /**
   * JSON of the account that started the job (an Identity), as it was then; null with auth off and in stores of older
   * versions. Not to be confused with `owner`, the process that runs the job.
   */
  user?: string | null;
}

const LIVE = "state IN ('queued','running')";
const STORED_ORIGIN = "COALESCE(json_extract(view, '$.origin'), CASE WHEN kind='du' THEN 'cli' ELSE 'ui' END)";

/** A heartbeat from before a peer's promotion must preserve the promotion. */
const keepPromotion = (incoming: string) => `CASE
  WHEN ${STORED_ORIGIN}='ui' AND json_extract(${incoming}, '$.origin') IN ('groups','cli')
    OR ${STORED_ORIGIN}='cli' AND json_extract(${incoming}, '$.origin')='groups'
  THEN json_set(${incoming}, '$.origin', ${STORED_ORIGIN})
  ELSE ${incoming} END`;

const WEEK = 7 * 24 * 3600_000;

/**
 * Jobs in SQLite, shared by every process that opens the file (two pods overlap during a rollout). Every call is best effort:
 * a busy or failing database is skipped (never waited on), because a stalled disk once blocked /healthz.
 */
export class JobStore {
  private db: DatabaseSync | null = null;
  private writesFenced = false;
  private q = new Map<string, StatementSync>();

  constructor(private readonly file: string, access?: SqliteStoreAccess) {
    if (access?.readOnly) {
      this.db = openHubSqlite(file, access);
      return;
    }
    for (let attempt = 0; attempt < 2 && !this.db; attempt++) {
      let db: DatabaseSync | null = null;
      try {
        db = access ? openHubSqlite(file, access) : openDb(file, 1024);
        if (!db) return;
        db.exec("PRAGMA busy_timeout=100");
        if (access) db.exec("PRAGMA journal_mode = WAL");
        db.exec(`CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, scope TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
          params TEXT, view TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL, beat INTEGER NOT NULL,
          cancel INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER)`);
        // stores of older versions have no seen_at (they ignore it)
        const cols = db.prepare("PRAGMA table_info(jobs)").all();
        if (!cols.some((c) => c.name === "seen_at")) db.exec("ALTER TABLE jobs ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0");
        // and no user (their jobs have no owner account)
        if (!cols.some((c) => c.name === "user")) db.exec("ALTER TABLE jobs ADD COLUMN user TEXT");
        db.prepare("SELECT count(*) FROM jobs").get();
        this.db = db;
      } catch (e) {
        // A busy file belongs to another process (a surging pod) and is never touched; a damaged one is started afresh.
        const code = (e as { errcode?: number }).errcode;
        const contended = code === 5 || code === 6;
        console.error(contended ? "job store busy:" : "job store reset:", (e as Error).message);
        try {
          db?.close(); // its locks and mapping go before the files do
        } catch {
          /* already closed */
        }
        if (access) throw e;
        if (!contended && attempt === 0) for (const f of [file, file + "-wal", file + "-shm"]) fs.rmSync(f, { force: true });
        else return; // memory-only from here on
      }
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
    this.q.clear();
  }

  /** Whether this process can persist jobs. A store that failed to open stays in memory. */
  get available(): boolean {
    return this.db !== null;
  }

  fenceWrites(): void {
    this.writesFenced = true;
    this.db?.exec("PRAGMA query_only = ON");
  }

  private run<T>(sql: string, fn: (s: StatementSync) => T, fallback: T, reportFence = false): T {
    if (!this.db) return fallback;
    try {
      let s = this.q.get(sql);
      if (!s) this.q.set(sql, (s = this.db.prepare(sql)));
      return fn(s);
    } catch (error) {
      if (reportFence && error instanceof SqliteWriteUnavailable) throw error;
      // SQLite also checks cached statements when they execute.
      if (this.writesFenced) throw new Error("Job store is shutting down; retry", { cause: error });
      return fallback;
    }
  }

  /**
   * Insert, or update the row while `r.owner` still owns it. Returns false when someone else owns it (or the database is busy).
   * `user` is written only on insert: the account behind a job never changes.
   */
  put(r: Omit<JobRow, "cancel">): boolean {
    return this.run(
      `INSERT INTO jobs (id,scope,kind,title,params,view,state,owner,beat,created_at,finished_at,user) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET params=CASE excluded.params WHEN '' THEN NULL ELSE COALESCE(excluded.params, params) END, view=${keepPromotion("excluded.view")}, state=excluded.state, beat=excluded.beat, finished_at=excluded.finished_at WHERE owner=excluded.owner`,
      (s) => s.run(r.id, r.scope, r.kind, r.title, r.params, r.view, r.state, r.owner, r.beat, r.created_at, r.finished_at, r.user ?? null).changes > 0,
      false,
      true,
    );
  }

  /**
   * Heartbeat for all of the owner's live jobs in one transaction. Returns the ids that are no longer ours live,
   * or undefined when the database was busy (skip, no verdict).
   */
  beatAll(owner: string, items: { id: string; view: string }[], now: number): string[] | undefined {
    if (!items.length) return [];
    if (this.writesFenced) throw new Error("Job store is shutting down; retry");
    const db = this.db;
    if (!db) return undefined;
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch {
      return undefined;
    }
    try {
      const s = db.prepare(`WITH update_view(incoming) AS (VALUES (?))
        UPDATE jobs SET view=${keepPromotion("(SELECT incoming FROM update_view)")}, beat=? WHERE id=? AND owner=? AND ${LIVE}`);
      const lost = items.filter((i) => s.run(i.view, now, i.id, owner).changes === 0).map((i) => i.id);
      db.exec("COMMIT");
      return lost;
    } catch {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* nothing open */
      }
      return undefined;
    }
  }

  /** Change the origin of a live scan if it still has lower priority, or return its current view. */
  promote(id: string, scope: string, origin: "cli" | "ui"): JobRow | undefined {
    return this.run(
      `UPDATE jobs SET view=CASE
        WHEN ${STORED_ORIGIN}='groups' OR (${STORED_ORIGIN}='cli' AND ?='ui')
        THEN json_set(view, '$.origin', ?) ELSE view END
        WHERE id=? AND scope=? AND ${LIVE} RETURNING *`,
      (s) => s.get(origin, origin, id, scope) as unknown as JobRow | undefined,
      undefined,
    );
  }

  /** Drop a row only if its owner, lease, origin and last client contact still match. */
  dropLive(r: JobRow, origin: JobOrigin): boolean {
    return this.run(
      `DELETE FROM jobs WHERE id=? AND scope=? AND owner=? AND beat=? AND state=? AND ${LIVE}
        AND ${STORED_ORIGIN}=? AND seen_at=?`,
      (s) => s.run(r.id, r.scope, r.owner, r.beat, r.state, origin, r.seen_at ?? 0).changes > 0,
      false,
    );
  }

  /** A client waits on or polls this live job through any process: record it for the owner (best effort, a busy database skips it). */
  seen(id: string, scope: string, now: number) {
    this.run(`UPDATE jobs SET seen_at=? WHERE id=? AND scope=? AND seen_at<? AND ${LIVE}`, (s) => void s.run(now, id, scope, now), undefined);
  }

  /** When a client was last recorded for the job (0 = never, or unknown). */
  seenAt(id: string, scope: string): number {
    return this.run("SELECT seen_at FROM jobs WHERE id=? AND scope=?", (s) => Number((s.get(id, scope) as { seen_at?: number } | undefined)?.seen_at ?? 0), 0);
  }

  stateOf(id: string, scope: string): JobState | undefined | null {
    return this.run("SELECT state FROM jobs WHERE id=? AND scope=?",
      (s) => (s.get(id, scope) as { state: JobState } | undefined)?.state, null);
  }

  get(id: string, scope: string): JobRow | undefined {
    return this.run("SELECT * FROM jobs WHERE id=? AND scope=?", (s) => s.get(id, scope) as unknown as JobRow | undefined, undefined);
  }

  list(scope: string): JobRow[] {
    return this.run("SELECT * FROM jobs WHERE scope=?", (s) => s.all(scope) as unknown as JobRow[], []);
  }

  /** Ask the owner to cancel a live job. */
  setCancel(id: string, scope: string): boolean {
    return this.run(`UPDATE jobs SET cancel=1 WHERE id=? AND scope=? AND ${LIVE}`, (s) => s.run(id, scope).changes > 0, false);
  }

  /**
   * `setCancel` that tells why nothing was flagged: "flagged", "ended" (the row is gone or no longer live, nothing left to cancel) or
   * "busy" (the database did not answer; try again later).
   */
  flagCancel(id: string, scope: string): "flagged" | "ended" | "busy" {
    if (!this.db) return "ended"; // memory only: there is no shared row to flag
    const r = this.run(
      `UPDATE jobs SET cancel=1 WHERE id=? AND scope=? AND ${LIVE}`,
      (s): "flagged" | "ended" => (s.run(id, scope).changes > 0 ? "flagged" : "ended"),
      "busy" as const,
    );
    return r;
  }

  /** Ask the owner for pause (2) or resume (3); a pending cancel is never overwritten. */
  setFlag(id: string, scope: string, flag: 2 | 3): boolean {
    return this.run(`UPDATE jobs SET cancel=? WHERE id=? AND scope=? AND cancel<>1 AND ${LIVE}`, (s) => s.run(flag, id, scope).changes > 0, false);
  }

  /** This owner's live jobs with a pause (2) or resume (3) request. */
  flagged(owner: string): { id: string; cancel: number }[] {
    return this.run(`SELECT id, cancel FROM jobs WHERE owner=? AND cancel IN (2,3) AND ${LIVE}`, (s) => s.all(owner) as { id: string; cancel: number }[], []);
  }

  /** Clear the request that was read, so one that arrived since (a resume after a pause) is kept. */
  clearFlag(id: string, flag: number) {
    this.run("UPDATE jobs SET cancel=0 WHERE id=? AND cancel=?", (s) => s.run(id, flag), undefined);
  }

  /** Bytes of params held by live jobs of the scope. */
  paramsBytes(scope: string): number {
    return this.run(`SELECT COALESCE(SUM(length(params)),0) AS n FROM jobs WHERE scope=? AND ${LIVE}`, (s) => (s.get(scope) as { n: number }).n, 0);
  }

  /** Ids of this owner's live jobs that others asked to cancel. */
  canceled(owner: string): string[] {
    return this.run(`SELECT id FROM jobs WHERE owner=? AND cancel=1 AND ${LIVE}`, (s) => (s.all(owner) as { id: string }[]).map((r) => r.id), []);
  }

  /** Live jobs whose owner's lease ran out (or who handed over with beat 0), and live rows of `me` (the caller skips those it holds). */
  orphans(scope: string, me: string, cutoff: number): JobRow[] {
    return this.run(`SELECT * FROM jobs WHERE scope=? AND ${LIVE} AND (owner=? OR beat<?)`, (s) => s.all(scope, me, cutoff) as unknown as JobRow[], []);
  }

  /**
   * `onChange` runs when another process (or this one) writes the store's files: the kernel tells (inotify), nothing polls. Returns the function that stops it.
   * A process with no live job uses it to wake its tick when a peer's row appears, since that peer may die and leave the row to adopt.
   */
  watch(onChange: () => void): () => void {
    try {
      const base = path.basename(this.file);
      const w = fs.watch(path.dirname(this.file), { persistent: false }, (_e, name) => {
        if (name && String(name).startsWith(base)) onChange();
      });
      w.on("error", () => {});
      return () => w.close();
    } catch {
      return () => {};
    }
  }

  /** How many live rows of the scope the store holds (any owner), or -1 when it cannot say (busy or no database). */
  liveCount(scope: string): number {
    return this.run(`SELECT count(*) AS n FROM jobs WHERE scope=? AND ${LIVE}`, (s) => (s.get(scope) as { n: number }).n, -1);
  }

  /** Claim and fail in one swap, so a busy database cannot leave a claimed row nobody runs. */
  failClaim(r: JobRow, me: string, view: string, now: number): boolean {
    return this.run(
      "UPDATE jobs SET owner=?, beat=?, state='failed', view=?, finished_at=? WHERE id=? AND owner=? AND beat=?",
      (s) => s.run(me, now, view, now, r.id, r.owner, r.beat).changes > 0,
      false,
    );
  }

  /** Compare and swap: only one process wins a given (owner, beat). */
  claim(id: string, from: string, beat: number, me: string, now: number): boolean {
    return this.run("UPDATE jobs SET owner=?, beat=? WHERE id=? AND owner=? AND beat=?", (s) => s.run(me, now, id, from, beat).changes > 0, false);
  }

  /** The owner is stopping: let another process adopt its live jobs at once. */
  release(owner: string) {
    this.run(`UPDATE jobs SET beat=0 WHERE owner=? AND ${LIVE}`, (s) => s.run(owner), undefined);
  }

  delete(id: string, scope: string) {
    this.run("DELETE FROM jobs WHERE id=? AND scope=?", (s) => s.run(id, scope), undefined);
  }

  /** Keep the newest `keep` finished rows of the scope; drop anything finished over a week ago. */
  prune(scope: string, keep: number, now: number) {
    this.run(
      `DELETE FROM jobs WHERE scope=? AND finished_at IS NOT NULL AND (finished_at<? OR id NOT IN
        (SELECT id FROM jobs WHERE scope=? AND finished_at IS NOT NULL ORDER BY finished_at DESC, id LIMIT ?))`,
      (s) => s.run(scope, now - WEEK, scope, keep),
      undefined,
    );
  }
}
