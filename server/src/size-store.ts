import { fillDirectory, type FillMountPolicy } from "./mounts.ts";
import type { TakeOptions } from "./fanwatch.ts";
import type { FillRun } from "./group-fill.ts";
import type { RepairEvidence } from "./mount-fill.ts";
import fs from "node:fs/promises";
import { closeSync, constants as fsc, fsyncSync, linkSync, mkdirSync, openSync, rmSync, type Dir, type Stats } from "node:fs";
import path from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { createHash, randomUUID } from "node:crypto";
import { loadSqlite, openDb } from "./index-cache.ts";
import { genFile, listGens, listGensSync, removeBelow, rwUri, type Gen } from "./size-gen.ts";
import { walkRelief } from "./memcg.ts";
import { cpuPacer, type Pacer } from "./cpu-pace.ts";
import { FsError } from "./fsops.ts";
import { isReservedName, resolveRead, virtualJoin } from "./paths.ts";
import type { JobCtl } from "./jobs.ts";
import type { SizeResult } from "./props.ts";

/**
 * Persistent per-node store of folder sizes: one row per folder (never per file) holding the
 * folder's own stats (direct children that are not folders) and the rolled-up totals of its subtree,
 * so a `du` of an unchanged tree is a few lookups instead of a walk.
 *
 * Freshness rules (the same as the compare index, see index-cache.ts):
 *  - a stored folder is reused while its inode and mtime match a fresh `stat` and it was scanned less
 *    than `ttlMs` ago: entries added, removed or renamed change the folder mtime, an in-place edit of a
 *    file does not. Without the change watcher (fanwatch.ts) the own stats can therefore be stale up to `ttlMs`;
 *  - everything else is re-read (opendir + lstat) and its row replaced; the stored child folders it no longer has are dropped
 *    (every row a walk writes or confirms is stamped `seen_at` = the walk's stamp (strictly increasing per store), so stale children are the ones with another stamp;
 *    `scanned_at` is left alone on a reused row, it is what the TTL counts from);
 *  - a scan is never cut short and never partial; its memory use follows the depth of the tree, not its size (see `walk`).
 *
 * Like `folderSize` before it: symlinks are not followed, other devices are not entered, the trash
 * store is skipped. Hard links are counted once per link (unlike du).
 */

const METRICS = ["bytes", "disk", "files", "symlinks", "other", "dirs", "mounts", "errors", "links", "link_checked"] as const;
type Metric = (typeof METRICS)[number];
type Sums = Record<Metric, number>;
const zero = (): Sums => ({ bytes: 0, disk: 0, files: 0, symlinks: 0, other: 0, dirs: 0, mounts: 0, errors: 0, links: 0, link_checked: 0 });
const addTo = (a: Sums, b: Sums, sign = 1) => {
  for (const m of METRICS) a[m] += sign * b[m];
};

/** Non-directory entries have the same accounting in a full walk and in a watcher batch. */
function countEntry(own: Sums, st: Stats) {
  if (st.isSymbolicLink()) own.symlinks++;
  else if (st.isFile()) {
    own.files++;
    own.link_checked++;
    if (st.nlink > 1) own.links++;
    own.bytes += Number(st.size);
  } else {
    own.other++;
    return;
  }
  own.disk += Number(st.blocks) * 512;
}

interface Row {
  path: string;
  parent: string;
  ino: number;
  dev: number;
  mtime_ms: number;
  scanned_at: number;
  /** start of the latest walk that wrote or confirmed this row (0 = unknown, rows of older versions) */
  seen_at: number;
  /** epoch of the writer lease that wrote the row (0 = a version without the lease: never vouched for) */
  ver: number;
  own: Sums;
  tot: Sums;
  /** at least one expected or stored child folder on the same device, when checked */
  hasKids?: boolean;
  /** when the folder was marked dirty (see `dirty` in SCHEMA), when the read that gave this row looked */
  dirty?: number;
}

/** One folder of an in-flight walk. `fixed` = a stored row taken as-is (its subtree is not walked). */
interface Node extends Row {
  reused: boolean;
  /** a re-read folder that had stored child rows: its commit drops the ones this walk did not see (none stored: nothing to look for) */
  purge?: boolean;
  /** Original totals, to elide a write when the entire row is unchanged. */
  previous?: Sums;
  /** only `seen_at` is refreshed (a stored child taken as-is); the row is not rewritten */
  touch?: boolean;
  /** the folder this one rolls up into */
  up?: Node;
  /** `tot` already holds `own` (a reused folder from the start, a read one once its last entry was counted) */
  ownIn?: boolean;
  /** child folders on another device found when the folder was read (path, device): written with its row */
  mnts?: [string, number][];
}

/** A child folder handed out by a frame; `stored` = its row when the frame already read it (null = not stored), undefined = not read yet. */
interface Child {
  virtual: string;
  real: string;
  s: Stats;
  stored?: Row | null;
}

/** One level of the walk: the folder and a cursor over its children (an open Dir, or pages of stored rows). */
interface Frame {
  node: Node;
  /** the next child folder to walk, null when there are no more */
  next(): Promise<Child | null>;
  close(): Promise<void>;
}

interface Walk {
  root: Row;
  /** every row of the walk is in the store (a nested scan only hands a change to the walk above it when it is) */
  stored: boolean;
  /** folders read from disk (not reused from the store) */
  read: number;
  /** a folder was reused on its age although the watcher is running: rows from before it, or from a version without the lease, may be out of date */
  untrusted: boolean;
}

/** `a` is a folder above `b` (not `b` itself). */
const above = (a: string, b: string) => a !== b && (a === "/" || b.startsWith(a + "/"));
/** `b` is `a` or a folder below it. */
const atOrBelow = (b: string, a: string) => b === a || a === "/" || b.startsWith(a + "/");

/**
 * A scan of a folder (`path`) below a walk that runs (`holder`) does not wait for that walk (see `SizeStore.lock`). Both sides keep to this claim:
 * the walk never enters `path` while the scan runs, and takes the change the scan made to the folder's totals when the walk had passed it already.
 */
interface Claim {
  path: string;
  holder: Held;
  /** the deepest open folder of the walk above `path` when the claim was made (the walk may have passed `path` already); null when the walk had not started */
  at: Node | null;
  /** the walk opened `path` or a folder above it since (it then reads the rows of the scan itself) */
  reached: boolean;
  /** the walk took the change of the scan into its totals */
  taken?: boolean;
  settled: boolean;
  /** the change in the totals of `path` made by the scan (null: none the walk could take) */
  delta: Sums | null;
  /** the change could not be measured (a failed read): the walk takes nothing and marks its folder stale */
  unknown?: boolean;
  /** the scan has ended and let go of its lock */
  done: Promise<void>;
  settle(delta: Sums | null, unknown?: boolean): void;
}

/** What a walk shows to the scans of folders below it, while it runs. */
interface WalkHook {
  /** the device of the walk's start folder */
  dev: number;
  /** is the walk in `p` or in a folder below it (open now, or being opened) */
  inside(p: string, probe?: boolean): boolean;
  /** the open folders, the outermost first */
  nodes(): Node[];
  /** writes what the walk has finished and waits until every write is committed */
  sync(): Promise<void>;
  /** resolves when the walk is no longer in `p` or below it */
  leave(p: string, probe?: boolean): Promise<void>;
}

class MountLayoutChanged extends FsError {
  constructor(readonly policy: FillMountPolicy | undefined, readonly affected: string[]) {
    super(409, "the mount layout changed during the size scan. Try again.");
  }
}

interface EntryPatch {
  patch: Node[];
  removed: string[];
  last: Node;
  mount?: string;
  subvolumes?: boolean;
}

interface AutomaticScan {
  policy: FillMountPolicy;
  denied: (path: string) => boolean;
  needed: () => Promise<boolean>;
  skipCurrent: boolean;
  coverageStart?: number;
  scanDeny?: string[];
  run?: FillRun;
  foregroundRunning: () => boolean;
}

interface Held {
  automatic?: boolean;
  path: string;
  aliases?: string[];
  probe?: boolean;
  done: Promise<void>;
  since: number;
  granted: boolean;
  /** taken by a scan: a scan of a folder below it need not wait for it (see `SizeStore.lock`) */
  scan?: boolean;
  /** a scan lock is "queued" until its walk starts, "walking" while it runs, "finishing" from the end of the walk until the lock is let go */
  phase: "queued" | "walking" | "finishing";
  walk?: WalkHook;
  /** claims of scans below this one */
  claims: Claim[];
  /** claims this lock made on walks above it */
  mine: Claim[];
  /** the stored row of the folder when the lock was granted beside a walk (null: none, "unknown": the read failed): the scan's change is measured from it (see `scanRead`) */
  prev?: Row | null | "unknown";
}

export interface DuEntry {
  path: string;
  /** "mount": a mount point below the folder, another filesystem: listed, never counted in the folder (sizes of its own scan, absent `scannedAt` = never scanned) */
  type: "dir" | "file" | "symlink" | "other" | "mount";
  bytes: number;
  diskBytes: number;
  files: number;
  dirs: number;
  /** folders only */
  scannedAt?: number;
  /** a folder a scan has entered and not finished (running, or stopped by a restart): its sizes are what it counted so far */
  partial?: boolean;
}

export interface DuCursor {
  v: string;
  d: number;
  p: string;
  t: DuEntry["type"];
}

export function encodeDuCursor(c: DuCursor): string {
  return Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
}

export function decodeDuCursor(raw: string, virtual: string, depth: number): DuCursor | undefined {
  if (!raw || raw.length > 4096) return undefined;
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<DuCursor>;
    if (typeof v?.v !== "string" || typeof v?.d !== "number" || typeof v?.p !== "string" || typeof v?.t !== "string") return undefined;
    if (v.v !== virtual || v.d !== depth) return undefined;
    if (!["dir", "file", "symlink", "other", "mount"].includes(v.t)) return undefined;
    return { v: v.v, d: v.d, p: v.p, t: v.t as DuEntry["type"] };
  } catch {
    return undefined;
  }
}

export interface TreePageOptions {
  limit?: number;
  cursor?: DuCursor;
}

export interface TreeResult {
  found: boolean;
  truncated: boolean;
  partial: boolean;
  nextCursor?: string;
}

/** folders written per transaction when a scan is stored */
/** rows kept in memory in total (all remembered walks) while the database is unusable, whatever `maxEntries` says: a big scan must not fill the heap */
const FALLBACK_ROWS = 20_000;
const COMMIT_CHUNK = 5000;
/** the writer truncates its WAL file once it is bigger than this */
const WAL_LIMIT = 64 << 20;
/** child entries lstat-ed at once, and stored child rows fetched at once */
const BATCH = 32;
const PAGE = 256;
/** deepest folder a size walk enters (one open Dir per level); deeper folders count as an error */
const DU_MAX_DEPTH = 256;
/** directory sizes grow with the entry count (ext4, xfs, btrfs, tmpfs), so a small one holds few names */
/** stored child rows (with their stats) kept from the reuse check for the walk that follows it */
const CACHED = 1024;
const STREAM_ABOVE = 256 * 1024;
/** Runs at most `n` async tasks at once (the rest wait in line, `queued` counts them). */
export function limiter(n: number) {
  let run = 0;
  const line: (() => void)[] = [];
  const pump = () => {
    while (run < n && line.length) {
      run++;
      line.shift()!();
    }
  };
  const lim = <T,>(f: () => Promise<T>) =>
    new Promise<T>((res, rej) => {
      line.push(() =>
        f().then(res, rej).finally(() => {
          run--;
          pump();
        }),
      );
      pump();
    });
  return Object.assign(lim, { get queued() { return line.length; } });
}
/** shared by all walks of the process */
const relief = walkRelief;
const RELIEF_PAUSES = 3;
/** a walk asks for relief only after this many steps: a re-read of one changed folder cannot fill the kernel's dentry cache (row 255) */
const RELIEF_AFTER_STEPS = 64;
const sleepMs = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  if (signal?.aborted) return r();
  const onAbort = () => {
    clearTimeout(t);
    r();
  };
  const t = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    r();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});
/** folders read ahead at once, and how many may wait before further read-ahead is dropped */
const AHEAD = 32;
const AHEAD_QUEUE = 256;
const AHEAD_NAMES = 64;
/** taken at load: read-ahead and watcher listings are not the walk's own reads (tests count those on `fs.readdir`) */
const openAhead = fs.opendir;
const readdirAhead = fs.readdir;
/** The first `n` names of a folder, never its whole listing (a folder can hold millions of names). */
async function firstNames(real: string, n: number, dirSize = 0, streamAbove = STREAM_ABOVE): Promise<string[]> {
  if (dirSize > 0 && dirSize <= Math.min(8_192, streamAbove)) {
    return readdirAhead(real);
  }
  const dir = await openAhead(real, { bufferSize: n });
  const out: string[] = [];
  try {
    for (let e; out.length < n && (e = await dir.read()); ) out.push(e.name);
  } finally {
    await dir.close().catch(() => undefined);
  }
  return out;
}
const tick = () => new Promise<void>((r) => setImmediate(r));
/** commits that may be in flight while the walk goes on (the walk waits for the oldest one only when this many are queued) */
const COMMITS_IN_FLIGHT = 2;
const SLOW_SEND_MS = 1000;
const SLOW_READ_MS = 200;
let lastSlowLog = 0;
/** One structured line for a slow store call, at most one every 5 s; no file names but the scan's own path. */
function slowLog(what: string, ms: number, path: string) {
  if (Date.now() - lastSlowLog < 5000) return;
  lastSlowLog = Date.now();
  console.error(JSON.stringify({ slow: what, ms: Math.round(ms), path }));
}
// Non-leaves already count and validate every child during keyset paging. For a
// reported leaf, check only for an unexpected first row (e.g. a partial purge).
const KIDS = "CASE WHEN s.own_dirs > s.own_mounts THEN 1 ELSE EXISTS (SELECT 1 FROM sizes k INDEXED BY sizes_parent WHERE k.parent = s.path AND k.dev = s.dev) END AS has_kids";
/** the dirty mark of a stored folder (null = none): such a row is never reused, see `dirty` in SCHEMA */
const DIRTY = "(SELECT d.at FROM dirty d WHERE d.path = s.path) AS dirty_at";
const SQL = {
  get: `SELECT s.*, ${DIRTY} FROM sizes s WHERE s.path = ?`,
  kidPage: `SELECT s.*, ${KIDS}, ${DIRTY} FROM sizes s INDEXED BY sizes_parent WHERE s.parent = ? AND s.dev = ? AND s.path > ? ORDER BY s.path LIMIT ?`,
  getKids: `SELECT s.*, ${KIDS}, ${DIRTY} FROM sizes s WHERE s.path = ?`,
  /** a page of rows of a subtree in path order for a streamed tree (no counts: nothing is decided on them): after a path, or from one (a jump) */
  treeAfter: "SELECT * FROM sizes WHERE path > ? AND path < ? ORDER BY path LIMIT ?",
  treeFrom: "SELECT * FROM sizes WHERE path >= ? AND path < ? ORDER BY path LIMIT ?",
  /** direct child folders in path order via the `sizes_parent` index (fast path for depth 1 and depth 2 reads) */
  treeChildrenAfter: "SELECT * FROM sizes INDEXED BY sizes_parent WHERE parent = ? AND path > ? ORDER BY path LIMIT ?",
  /** direct child folders with dirty marks for incremental watcher refresh */
  watchChildren: `SELECT s.*, ${DIRTY} FROM sizes s INDEXED BY sizes_parent WHERE s.parent = ? AND s.path > ? ORDER BY s.path LIMIT ?`,
  treeChildrenOf: (n: number) => `SELECT * FROM sizes INDEXED BY sizes_parent WHERE parent IN (${Array(n).fill("?").join(",")}) LIMIT ?`,
  /** the mount points below a folder, with the totals of their own scan when there is one */
  mountsOf: "SELECT m.path, s.scanned_at, s.tot_bytes, s.tot_disk, s.tot_files, s.tot_dirs FROM mountpoints m LEFT JOIN sizes s ON s.path = m.path AND s.dev = m.dev WHERE m.parent = ? ORDER BY m.path LIMIT ?",
  getMany: (n: number) => `SELECT s.*, ${KIDS}, ${DIRTY} FROM sizes s WHERE s.path IN (${Array(n).fill("?").join(",")})`,
};
const RANK_INDEX = "CREATE INDEX IF NOT EXISTS sizes_rank ON sizes(parent, dev, tot_disk DESC, path) WHERE scanned_at > 0";
const rankSQL = (where: string) => `
  SELECT path, tot_disk, scanned_at, mtime_ms, ino
  FROM sizes INDEXED BY sizes_rank
  WHERE parent = ? AND path <> ? AND dev = ? AND scanned_at > 0 ${where}
  ORDER BY tot_disk DESC, path LIMIT ?
`;
export const RANK_FIRST = rankSQL("");
export const RANK_TIES = rankSQL("AND tot_disk = ? AND path > ?");
export const RANK_SMALLER = rankSQL("AND tot_disk < ?");
const LINK_METRICS = ["links", "link_checked"] as const;
const metricColumn = (prefix: string, metric: Metric) =>
  `${prefix}_${metric} INTEGER NOT NULL${LINK_METRICS.some((m) => m === metric) ? " DEFAULT 0" : ""}`;
const LINK_COLUMNS = LINK_METRICS.flatMap((m) => [
  ["sizes", metricColumn("own", m)], ["sizes", metricColumn("tot", m)], ["partial", metricColumn("tot", m)],
]);
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sizes (
    path TEXT PRIMARY KEY, parent TEXT NOT NULL, ino REAL, dev REAL, mtime_ms REAL, scanned_at INTEGER, seen_at INTEGER NOT NULL DEFAULT 0,
    -- epoch of the writer lease that wrote the row; 0 = written by a version without the lease, never vouched for
    ver INTEGER NOT NULL DEFAULT 0,
    ${METRICS.map((m) => metricColumn("own", m)).join(", ")}, ${METRICS.map((m) => metricColumn("tot", m)).join(", ")}
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS sizes_parent ON sizes(parent);
  -- \`taker\`: set to the run time when a process takes the folder (SizeStore.takeDue) and cleared when it reports the re-read ended (noteRan)
  CREATE TABLE IF NOT EXISTS pending (path TEXT PRIMARY KEY, due_at INTEGER NOT NULL, last_run INTEGER, taker INTEGER) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS pending_due ON pending(due_at);
  CREATE INDEX IF NOT EXISTS pending_idle_run ON pending(due_at, last_run);
  -- recursive stale marks: the watcher lost events, nothing at or below the path is known to be current since \`at\`
  CREATE TABLE IF NOT EXISTS stale_trees (path TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
  -- folders known to have changed (a backlog the watcher could not apply): the row of the folder itself may be out of date since \`at\`
  CREATE TABLE IF NOT EXISTS dirty (path TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;
  -- A completed mount fill under a specific policy. A foreground scan alone
  -- cannot establish coverage because it can cross different mount boundaries.
  CREATE TABLE IF NOT EXISTS mount_coverage (path TEXT PRIMARY KEY, layout TEXT NOT NULL, started INTEGER NOT NULL, epoch INTEGER NOT NULL) WITHOUT ROWID;
  -- A full walk completed under the watcher. An earlier lease counts only inside a clean handover.
  CREATE TABLE IF NOT EXISTS validated (path TEXT PRIMARY KEY, started INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
  -- the one process that may write: \`epoch\` grows with every change of holder, every write transaction checks it (fencing)
  CREATE TABLE IF NOT EXISTS writer (id INTEGER PRIMARY KEY CHECK (id = 1), epoch INTEGER NOT NULL, owner TEXT NOT NULL, beat INTEGER NOT NULL, released INTEGER NOT NULL DEFAULT 0);
  -- a walk in progress (first chunk committed, root not yet): if its writer dies the subtree is marked stale by the next writer
  CREATE TABLE IF NOT EXISTS walking (path TEXT PRIMARY KEY, epoch INTEGER NOT NULL, started INTEGER NOT NULL) WITHOUT ROWID;
  -- one row per watcher run (see FanWatch): \`since\` is the time from which the changes of the watched filesystems were seen without a gap
  CREATE TABLE IF NOT EXISTS watch_sessions (id INTEGER PRIMARY KEY, mounts_hash TEXT NOT NULL, ready_at INTEGER NOT NULL, since INTEGER NOT NULL, beat INTEGER NOT NULL, ended_at INTEGER, clean INTEGER NOT NULL DEFAULT 0, min_epoch INTEGER);
  -- \`sessionTick\` asks every second whether a newer run over the same mounts exists
  CREATE INDEX IF NOT EXISTS watch_sessions_mounts ON watch_sessions(mounts_hash, id);
  -- the folders a running walk has entered and not finished (at most one per level): what it has counted so far, \`walk\` = the start folder.
  -- A folder's row here goes when its real row is written; the walk's rows go when it ends. Answers \`du --cached\` while a scan runs.
  CREATE TABLE IF NOT EXISTS partial (path TEXT PRIMARY KEY, parent TEXT NOT NULL, dev REAL, walk TEXT NOT NULL, at INTEGER NOT NULL, ${METRICS.map((m) => metricColumn("tot", m)).join(", ")}) WITHOUT ROWID;
  -- child folders on another device (mount points) of a folder that was read: never entered or counted, listed by \`tree\` as entries of their own
  CREATE TABLE IF NOT EXISTS mountpoints (path TEXT PRIMARY KEY, parent TEXT NOT NULL, dev REAL) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS mountpoints_parent ON mountpoints(parent);
`;
/** a scan job resumed within this time of its start keeps the rows it had written, whatever their age (see `walk`) */
const RESUME_MAX_MS = 24 * 3600_000;
/** mount points remembered per folder (a folder with more lists the first ones) */
const MOUNTS_PER_DIR = 256;
/** a running walk writes what it has finished (and its partial totals) at least this often, even before a chunk is full */
const FLUSH_MS = 5000;
export const WALK_TIMEOUT_MESSAGE = "size scan exceeded its time limit. Try again.";
const PARTIAL_COLS = ["path", "parent", "dev", "walk", "at", ...METRICS.map((m) => `tot_${m}`)];
const PUT_PARTIAL = `INSERT OR REPLACE INTO partial (${PARTIAL_COLS.join(",")}) VALUES (${PARTIAL_COLS.map(() => "?").join(",")})`;
/** subtree stale marks kept; past this they collapse into one mark on "/" */
const MARKS_MAX = 256;
/** dirty folders one walk remembers to clear when it ends (the rest stay dirty and are re-read once more by the next walk) */
const DIRTY_SEEN_MAX = 50_000;
/** A mark written again is always later than the one before (a walk that deletes "the mark it saw" must never delete a newer one made in the same millisecond). */
const MARK_SQL = "INSERT INTO stale_trees (path, at) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, ?2)";
/** params: folder, its parent, time. The folder's own row when stored, else its stored parent's. */
const DIRTY_SQL =
  "INSERT INTO dirty (path, at) SELECT path, ?3 FROM sizes WHERE path = CASE WHEN EXISTS (SELECT 1 FROM sizes WHERE path = ?1) THEN ?1 ELSE ?2 END ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, excluded.at)";
const ORPHAN_DIRTY = "DELETE FROM dirty WHERE NOT EXISTS (SELECT 1 FROM sizes WHERE sizes.path = dirty.path)";
const ADD_TAKER = "ALTER TABLE pending ADD COLUMN taker INTEGER";
/**
 * Compatibility with 0.3.31, which has no writer lease: removable once no such process can share the file.
 * Triggers, so that a process of an older version (which knows nothing of dirty marks) cannot lose a change unseen: it deletes pending rows that were still
 * waiting or taken (clearPending on an overflow), or takes a row without recording itself as the taker. Both leave a dirty mark for the folder.
 * The time is the clock of the writer, in the unit of Date.now().
 */
const NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const TRIGGERS = `
  CREATE TRIGGER IF NOT EXISTS pending_dropped AFTER DELETE ON pending WHEN old.due_at < 9007199254740991 OR old.taker IS NOT NULL
  BEGIN INSERT INTO dirty (path, at) VALUES (old.path, ${NOW_MS}) ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, excluded.at); END;
  CREATE TRIGGER IF NOT EXISTS pending_taken AFTER UPDATE OF due_at ON pending WHEN new.due_at = 9007199254740991 AND old.due_at < 9007199254740991 AND new.taker IS NOT new.last_run
  BEGIN INSERT INTO dirty (path, at) VALUES (new.path, ${NOW_MS}) ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, excluded.at); END;
`;
/** pending rows that are waiting (idle rows only remember their last run). Partial indexes, built by the writer off the main thread. */
const PENDING_LIVE = "due_at < 8640000000000000";
const BACKGROUND_DDL = [
  `CREATE INDEX IF NOT EXISTS pending_live ON pending(path) WHERE ${PENDING_LIVE}`,
  "CREATE INDEX IF NOT EXISTS pending_taker ON pending(path) WHERE taker IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS sizes_untrusted ON sizes(path) WHERE ver = 0 OR scanned_at = 0",
];
const UNTRUSTED = "(ver = 0 OR scanned_at = 0)";
const ADD_VER = "ALTER TABLE sizes ADD COLUMN ver INTEGER NOT NULL DEFAULT 0";
const ADD_VALIDATED_EPOCH = "ALTER TABLE validated ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0";
const ADD_SEEN_AT = "ALTER TABLE sizes ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0";
const noCtl = (): JobCtl => ({ signal: new AbortController().signal, progress: { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" } });
const parentOf = (p: string) => (p === "/" ? "" : path.posix.dirname(p));
/** Exclusive bounds of every path below `p` (the character after "/" is "0"). */
const below = (p: string) => {
  const pre = p === "/" ? "/" : p + "/";
  return [pre, pre.slice(0, -1) + "0"] as const;
};

const rowValues = (n: Row) => [n.path, n.parent, n.ino, n.dev, n.mtime_ms, n.scanned_at, n.seen_at, n.ver, ...METRICS.map((m) => n.own[m]), ...METRICS.map((m) => n.tot[m])];
const COLS = ["path", "parent", "ino", "dev", "mtime_ms", "scanned_at", "seen_at", "ver", ...METRICS.map((m) => `own_${m}`), ...METRICS.map((m) => `tot_${m}`)];

/**
 * Body of the writer worker (plain JavaScript, evaluated as a worker like index-cache.ts's trim worker). Stores of a
 * scan are synchronous SQLite work; on a busy disk one chunk blocks for seconds, which on the main thread starved
 * /healthz and got the agent killed by its liveness probe. Messages: {id, op: "commit", items, last} writes folder rows
 * (see SizeStore.commitInline for the same logic on an in-memory store) and {id, op: "exec", sql, params} runs one statement.
 */
const WRITER_WORKER = `
process.emitWarning = () => {};
const { workerData, parentPort } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { file, uri, COLS, METRICS, walLimit, reader, readDelayMs, schema, addSeenAt, addTaker, addVer, addValidatedEpoch, linkColumns, triggers, putPartial, vacuumMinFree } = workerData;
const fs = require("node:fs");
// \`uri\` opens the file only if it exists (mode=rw): a store file is never created here, so a deleted generation is never made again under its name (see size-gen.ts)
const db = new DatabaseSync(uri);
// NORMAL, not OFF: with WAL an OS crash or power cut then loses at most the last commits, never the file (OFF left a broken freelist after a node crash)
// A synchronous autocheckpoint makes the unlucky COMMIT copy thousands of pages, blocking
// every writer message behind it. A separate connection checkpoints at the same threshold.
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000; PRAGMA cache_size=-8192; PRAGMA wal_autocheckpoint=0; PRAGMA journal_size_limit=" + walLimit);
// the reader worker only runs "read" ops: a second connection, so a read never waits behind a commit (WAL) and the main thread never waits for the disk
const checkpointAt = Math.min(walLimit, 4000 * db.prepare("PRAGMA page_size").get().page_size);
let checkTimer;
const requestCheckpoint = () => {
  if (reader || checkTimer) return;
  // Run after a short burst too. Waiting for the *next* write leaves an idle WAL
  // pinned at its high-water mark after the last snapshot has been released.
  checkTimer = setTimeout(() => {
    checkTimer = undefined;
    try {
      if (fs.statSync(file + "-wal").size >= checkpointAt) parentPort.postMessage({ checkpoint: true });
    } catch {} // a new or empty store may not yet have a WAL
  }, 2000);
};
const checkpoint = () => {
  // A pinned snapshot must not stop either worker. PASSIVE copies only safe pages.
  // Reclaim an oversized file when possible, otherwise try on the next pass.
  db.exec("PRAGMA busy_timeout=0");
  const r = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
  if (!r.busy && r.log === r.checkpointed && fs.statSync(file + "-wal").size > walLimit)
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
};
// A file made with auto_vacuum=INCREMENTAL (every new generation) gives its free pages back: 8 MiB (at 4 KiB pages) at a time, at most every 2 s, by the lease holder only,
// once more than a tenth of the file and \`vacuumMinFree\` pages are free. A file without it (generation 0 of older versions) is never vacuumed here: see SizeStore.lookAtSpace.
let autoVac, lastVac = 0;
const vacuum = () => {
  if (!fence || Date.now() - lastVac < 2000) return;
  lastVac = Date.now();
  try {
    autoVac ??= Number(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum);
    if (autoVac !== 2) return;
    const free = Number(db.prepare("PRAGMA freelist_count").get().freelist_count);
    const pages = Number(db.prepare("PRAGMA page_count").get().page_count);
    if (free >= vacuumMinFree && free * 10 > pages) db.exec("PRAGMA incremental_vacuum(2048)");
  } catch {}
};
// prepared on first use too: a store of an older version has no \`ver\` column until the "schema" op has added it
let putStmt;
const put = { run: (...a) => (putStmt ??= db.prepare("INSERT OR REPLACE INTO sizes (" + COLS.join(",") + ") VALUES (" + COLS.map(() => "?").join(",") + ")")).run(...a) };
const stale = db.prepare("SELECT path FROM sizes INDEXED BY sizes_parent WHERE parent = ? AND (?2 IS NULL OR dev = ?2) AND seen_at <> ? AND path > ? ORDER BY path LIMIT 256");
const touch = db.prepare("UPDATE sizes SET seen_at = ? WHERE path = ?");
const get = db.prepare("SELECT * FROM sizes WHERE path = ?");
const delTreeRows = db.prepare("DELETE FROM sizes WHERE path = ? OR (path > ? AND path < ?)");
// prepared on first use: the table may not exist yet when this worker starts (the "schema" op creates it on a store of an older version)
let delDirty;
let delMounts, delPartials;
const delTree = { run: (p, lo, hi) => {
  delTreeRows.run(p, lo, hi);
  (delDirty ??= db.prepare("DELETE FROM dirty WHERE path = ? OR (path > ? AND path < ?)")).run(p, lo, hi);
  (delMounts ??= db.prepare("DELETE FROM mountpoints WHERE path = ? OR (path > ? AND path < ?)")).run(p, lo, hi);
  (delPartials ??= db.prepare("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)")).run(p, lo, hi);
} };
// (prepared on first use, like delDirty: the tables come with the "schema" op)
let mountsOfStmt, mountPutStmt, partialDelStmt, partialPutStmt;
const setMounts = (parent, list) => {
  (mountsOfStmt ??= db.prepare("DELETE FROM mountpoints WHERE parent = ?")).run(parent);
  for (const [p, dev] of list) (mountPutStmt ??= db.prepare("INSERT OR REPLACE INTO mountpoints (path, parent, dev) VALUES (?, ?, ?)")).run(p, parent, dev);
};
const partialDone = (p) => (partialDelStmt ??= db.prepare("DELETE FROM partial WHERE path = ?")).run(p);
const partialPut = (row) => (partialPutStmt ??= db.prepare(putPartial)).run(...row);
const parentOf = (p) => (p === "/" ? "" : p.slice(0, p.lastIndexOf("/")) || "/");
const below = (p) => { const pre = p === "/" ? "/" : p + "/"; return [pre, pre.slice(0, -1) + "0"]; };
// Fencing: every write transaction first checks that this connection still holds the writer lease (the same transaction, so a holder that was paused
// past its lease cannot commit after the next holder took over: SQLite serialises the two). \`fence\` is set by "acquire" and cleared when the lease is lost.
let fence = null;
let checkStmt; // (the writer table may not exist when this worker starts: the "schema" op creates it)
// (the check also refreshes the heartbeat: a writer that commits is alive, however long the commits keep the heartbeat message waiting)
const checkFence = { run: (e, o) => (checkStmt ??= db.prepare("UPDATE writer SET beat = ? WHERE id = 1 AND epoch = ? AND owner = ?")).run(Date.now(), e, o) };
const begin = () => {
  db.exec("BEGIN IMMEDIATE");
  if (!fence || checkFence.run(fence.epoch, fence.owner).changes === 0) { try { db.exec("ROLLBACK"); } catch {} fence = null; throw new Error("fenced: this process no longer holds the writer lease"); }
};
const inTx = (fn) => { begin(); try { fn(); db.exec("COMMIT"); } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; } };
// Index-only corruption: integrity_check (quick_check never compares an index with its table) names nothing but indexes. An index is derived data, so it is rebuilt from its
// table with REINDEX, in a fenced write transaction (only the lease holder repairs). Anything else in the report (table pages, the header), or an index with more entries
// than its table (the table lost rows: REINDEX would erase the evidence), leaves the file untouched.
const INDEX_ONLY = /^(?:wrong # of entries in index (\\S+)|row \\d+ missing from index (\\S+)|non-unique entry in index (\\S+)|row \\d+ values differ from index (\\S+))$/;
const problems = () => db.prepare("PRAGMA integrity_check(200)").all().map((r) => String(r.integrity_check)).filter((x) => x !== "ok");
const ident = (n) => '"' + n.replace(/"/g, '""') + '"';
const isCorruptE = (e) => !!e && (e.errcode === 11 || e.errcode === 26 || /malformed|not a database/i.test(String(e.message)));
// Runs on a separate read connection, so the writer keeps beating while a long check runs. Only damage (SQLITE_CORRUPT, SQLITE_NOTADB) becomes a \`problem\`: any other error
// (I/O, full disk, out of memory, interrupted, cannot open) is thrown, the file is kept and the check is tried again.
const check = () => {
  let first;
  try { first = problems(); } catch (e) { if (isCorruptE(e)) return { problem: "integrity_check failed: " + String(e && e.message || e) }; throw e; }
  if (!first.length) return { names: [] };
  const names = new Set();
  for (const p of first) { const m = INDEX_ONLY.exec(p); if (!m) return { problem: p }; names.add(m[1] || m[2] || m[3] || m[4]); }
  for (const n of names) {
    const ix = db.prepare("SELECT tbl_name t, sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(n);
    if (!ix || !ix.sql) return { problem: "unknown index " + n };
    const w = /\\sWHERE\\s([\\s\\S]+)$/i.exec(ix.sql);
    const where = w ? " WHERE " + w[1] : "";
    try {
      const viaIndex = Number(db.prepare("SELECT count(*) c FROM " + ident(ix.t) + " INDEXED BY " + ident(n) + where).get().c);
      const viaTable = Number(db.prepare("SELECT count(*) c FROM " + ident(ix.t) + " NOT INDEXED" + where).get().c);
      if (viaIndex > viaTable) return { problem: "index " + n + " has more entries than its table" };
    } catch (e) { if (isCorruptE(e)) return { problem: "index " + n + " cannot be read: " + String(e && e.message || e) }; throw e; }
  }
  return { names: [...names] };
};
// Runs on the WRITER worker: only the rebuild itself, in one fenced write transaction.
const repair = (names) => {
  begin();
  try {
    for (const n of names) db.exec("REINDEX " + ident(n));
    db.exec("COMMIT");
    return { rebuilt: names.join(", ") };
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
};
const acquire = ({ owner, leaseMs }) => {
  let epoch = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = Date.now();
    const r = db.prepare("SELECT epoch, owner, beat, released FROM writer WHERE id = 1").get();
    if (!r) { db.prepare("INSERT INTO writer (id, epoch, owner, beat, released) VALUES (1, 1, ?, ?, 0)").run(owner, now); epoch = 1; }
    else if (r.owner === owner && !r.released) epoch = Number(r.epoch);
    else if (r.released || Number(r.beat) < now - leaseMs) { epoch = Number(r.epoch) + 1; db.prepare("UPDATE writer SET epoch = ?, owner = ?, beat = ?, released = 0 WHERE id = 1").run(epoch, owner, now); }
    db.exec("COMMIT");
  } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
  fence = epoch ? { epoch, owner } : null;
  return epoch;
};
// Only one delta per ancestor, even for hundreds of siblings. The fence and the
// leaf writes share this transaction. A mount boundary stops propagation.
let ancestor, bump;
const rollUp = (changes) => {
  const sums = new Map();
  const devices = new Map();
  for (const { path, dev, mount, subvolumes, delta } of changes) {
    if (!delta.some(Boolean)) continue;
    for (let a = parentOf(path); a && (!mount || mount === "/" || a === mount || a.startsWith(mount + "/")); a = parentOf(a)) {
      if (!devices.has(a)) devices.set(a, (ancestor ??= db.prepare("SELECT dev FROM sizes WHERE path = ?")).get(a)?.dev);
      const device = devices.get(a);
      if (device === undefined) continue;
      if (!subvolumes && Number(device) !== dev) break;
      const sum = sums.get(a);
      if (!sum) sums.set(a, delta.slice());
      else for (let i = 0; i < delta.length; i++) sum[i] += delta[i];
    }
  }
  for (const [a, sum] of sums) if (sum.some(Boolean)) {
    (bump ??= db.prepare("UPDATE sizes SET " + METRICS.map(m => "tot_" + m + " = tot_" + m + " + ?").join(", ") + " WHERE path = ?")).run(...sum, a);
  }
};
const commit = (message) => {
  inTx(() => {
    if (message.parents) for (const part of message.parents) commitPart(part);
    else commitPart(message);
  });
};
const commitPart = ({ items, last, walkStart, walkEnd, spine, leaves, removed }) => {
    if (walkStart) db.prepare("INSERT OR REPLACE INTO walking (path, epoch, started) VALUES (?, ?, ?)").run(walkStart.path, fence.epoch, walkStart.started);
    const old = last ? get.get(last.path) : undefined;
    if (removed) for (const path of removed) delTree.run(path, ...below(path));
    for (const it of items) {
      if (it.touch != null) { touch.run(it.touch, it.path); continue; }
      if (it.purge != null) for (let after = "";;) { const r = stale.all(it.path, it.dev, it.purge, after); if (!r.length) break; for (const k of r) delTree.run(k.path, ...below(k.path)); after = r[r.length - 1].path; }
      put.run(...it.row);
      if (it.mounts) setMounts(it.path, it.mounts);
      partialDone(it.path);
    }
    if (spine) for (const row of spine) partialPut(row);
    if (old) rollUp([{ ...last, delta: METRICS.map(m => Math.trunc(last.tot[m] - Number(old["tot_" + m]))) }]);
    if (leaves) rollUp(items);
    if (walkEnd) {
      db.prepare("DELETE FROM walking WHERE path = ?").run(walkEnd);
      db.prepare("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)").run(walkEnd, ...below(walkEnd));
    }
};
const prepared = new Map();
const isBusy = (e) => !!e && (e.errcode === 5 || e.errcode === 6 || /database (table )?is locked/i.test(String(e.message)));
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const addLinkColumns = () => {
  for (const [table, column] of linkColumns) {
    if (db.prepare("PRAGMA table_info(" + table + ")").all().some((c) => c.name === column.split(" ")[0])) continue;
    try { db.exec("ALTER TABLE " + table + " ADD COLUMN " + column); }
    catch (err) { if (!/duplicate column name/i.test(String(err.message))) throw err; }
  }
};
parentPort.on("message", (m) => {
  // a busy database (another connection holds a lock past busy_timeout) is retried a few times with backoff; every op rolls back on failure, so a retry is safe
  for (let attempt = 0; ; attempt++) {
    try {
      if (m.op === "schema") { db.exec(schema); addLinkColumns(); if (!db.prepare("PRAGMA table_info(sizes)").all().some((c) => c.name === "seen_at")) db.exec(addSeenAt); if (!db.prepare("PRAGMA table_info(sizes)").all().some((c) => c.name === "ver")) db.exec(addVer); if (!db.prepare("PRAGMA table_info(validated)").all().some((c) => c.name === "epoch")) db.exec(addValidatedEpoch); if (!db.prepare("PRAGMA table_info(pending)").all().some((c) => c.name === "taker")) db.exec(addTaker); db.exec(triggers); }
      else if (m.op === "acquire") { parentPort.postMessage({ id: m.id, rows: [{ epoch: acquire(m) }] }); return; }
      else if (m.op === "checkpoint") checkpoint();
      else if (m.op === "beat") {
        requestCheckpoint();
        const r = fence && db.prepare("UPDATE writer SET beat = ? WHERE id = 1 AND epoch = ? AND owner = ?").run(Date.now(), fence.epoch, fence.owner);
        if (!r || r.changes === 0) fence = null;
        parentPort.postMessage({ id: m.id, rows: [{ epoch: fence ? fence.epoch : 0 }] });
        return;
      }
      else if (m.op === "check") { parentPort.postMessage({ id: m.id, rows: [check()] }); return; }
      else if (m.op === "repair") { parentPort.postMessage({ id: m.id, rows: [repair(m.names)] }); return; }
      else if (m.op === "close") { db.close(); parentPort.postMessage({ id: m.id }); process.exit(0); }
      else if (m.op === "release") { if (fence) db.prepare("UPDATE writer SET released = 1 WHERE id = 1 AND epoch = ? AND owner = ?").run(fence.epoch, fence.owner); fence = null; }
      else if (m.op === "meta") { const r = db.prepare(m.sql).run(...m.params); parentPort.postMessage({ id: m.id, rows: [{ id: Number(r.lastInsertRowid), changes: Number(r.changes) }] }); return; }
      else if (m.op === "read") { if (readDelayMs) nap(readDelayMs); let st = prepared.get(m.sql); if (!st) prepared.set(m.sql, st = db.prepare(m.sql)); parentPort.postMessage({ id: m.id, rows: st.all(...m.params) }); return; }
      else if (m.op === "commit") commit(m);
      else if (m.op === "tx") inTx(() => { for (const part of m.parts) { const st = db.prepare(part.sql); for (const r of part.rows) st.run(...r); } });
      else if (m.op === "many") inTx(() => { const st = db.prepare(m.sql); for (const r of m.rows) st.run(...r); });
      else inTx(() => void db.prepare(m.sql).run(...m.params));
      if (!reader) { vacuum(); requestCheckpoint(); }
      parentPort.postMessage({ id: m.id });
      return;
    } catch (e) {
      if (isBusy(e) && attempt < 3) { console.error(JSON.stringify({ slow: "size-writer-busy", op: m.op, attempt, retryMs: 250 << attempt })); nap(250 << attempt); continue; }
      parentPort.postMessage({ id: m.id, err: String(e && e.message || e), busy: isBusy(e) });
      return;
    }
  }
});
`;

/** `pending.due_at` of a folder that is not waiting but remembers its `last_run` */
const PENDING_IDLE = Number.MAX_SAFE_INTEGER;
const PENDING_BATCH = 10_000;
/** the writer lease: a holder whose heartbeat is older than this has lost it */
const LEASE_MS = 10_000;
/** a process starts a new generation at most this often (a failing disk must not make it loop) */
const HEAL_EVERY_MS = 10 * 60_000;
/** free pages above which a new generation's writer gives some back (see `vacuum` in the worker) */
const VACUUM_MIN_FREE = 4096;
/** a file without auto-vacuum that is more than half free pages, and has more than this free, is compacted into a new generation */
const COMPACT_MIN_FREE = 1 << 30;
/** a walk waits at most this long, before it opens a folder an answer is asked for, until the answer has been read (see `SizeStore.watchAnswer`) */
const ANSWER_HOLD_MS = 10_000;
const gb = (n: number) => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} GiB` : `${Math.round(n / (1 << 20))} MiB`);

export class SizeStore {
  /** null once the store is unusable: scans then walk without caching (same results, never `cached`) */
  private db: DatabaseSync | null = null;
  private q!: Record<"get" | "put" | "kidPage" | "getKids" | "touch" | "delTree" | "delDirty", StatementSync>;
  /** deepest frame stack of the latest walk (tests: memory follows depth, not width) */
  lastWalkFrames = 0;
  private held: Held[] = [];
  /** the lock entry behind the function `lock` returned */
  private entries = new WeakMap<() => void, Held>();
  private file = ":memory:";
  /** the name the store was given: generation 0, and the stem of every later generation (see size-gen.ts) */
  private base = ":memory:";
  /** the generation of `file` */
  private gen = 0;
  /** how many times this process moved to another generation: work begun before a move never writes after it */
  private switches = 0;
  private genTimer?: NodeJS.Timeout;
  private switching?: Promise<void>;
  private healing?: Promise<void>;
  /** no new generation before this time (see HEAL_EVERY_MS) */
  private healAt = 0;
  private healWaitNoted = 0;
  /** what was found wrong with the file, for the heal tried again later */
  private damageWhy = "";
  /** the space of this generation's file was looked at (once per file) */
  private spaceSeen = false;
  /** Set by the agent: the store is answering from a file again (back after an outage, or a new generation): the change watcher starts a new session in it. */
  onReopen: () => void = () => {};
  private writer?: Worker;
  private reader?: Worker;
  private checkpointer?: Worker;
  private inspector?: Worker;
  /** how long a walk waits to leave CPU headroom (see cpu-pace.ts); one budget for all walks of this store */
  readonly pace: Pacer;
  /** Automatic fill has a separate duty cycle even without a cgroup limit. */
  fillPacedMs = 0;
  private watchPolicy?: FillMountPolicy;
  private io = limiter(AHEAD);
  private pending = new Map<number, { w: Worker; res: (rows?: Record<string, unknown>[]) => void; rej: (e: Error) => void }>();
  private seq = 0;
  /** the latest `write`: a walk waits for it so it never reads rows a stale mark is about to change */
  private tail: Promise<void> = Promise.resolve();
  private warned = false;
  /** last `seen_at` stamp handed to a walk: strictly increasing, so a clock step back or two walks in one millisecond never share one */
  private stamp = 0;
  /**
   * Subtree stale marks: a row at or below `path` whose `scanned_at` is not after `at` is stale. One tiny row per mark instead of
   * rewriting `scanned_at` of every row of the subtree (millions of rows, one writer thread shared with the scans' commits).
   * Persisted in `stale_trees`; the map is the copy the walk consults (a few entries, set at once, before the write is queued).
   */
  private marks = new Map<string, number>();
  /** newest `validated.started` known (this file's, other processes' included): a new mark or walk time must be later, so a clock that stepped back cannot order them wrongly */
  private maxValidated = 0;
  /** validations older than this do not count: the store was unusable (changes may have been dropped) from before this time */
  private floor = 0;
  /** pending folders handed out by `takeDue` and not yet reported by `noteRan`: their change is being applied */
  private taken = new Set<string>();
  /** The writer lease (file-backed store): `epoch` > 0 while this process holds it. Only the holder writes; everyone reads. An in-memory store is its own writer. */
  private epoch = 0;
  private readonly owner = randomUUID();
  private leaseTimer?: NodeJS.Timeout;
  private firstLease: Promise<void> = Promise.resolve();
  private waiters: { res: () => void; rej: (e: Error) => void }[] = [];
  /** marks made while this process was not the writer: written when it becomes one */
  private unsaved = new Map<string, number>();
  /** the partial indexes exist (the fast path waits for them: without them its lookups scan the table) */
  private idxReady = false;
  /** nodes of the latest walks (up to maxEntries rows in total), kept only while the database is unusable so `tree` can still answer */
  private walks: Map<string, Row>[] = [];

  constructor(
    file: string,
    private o: { root: string; ttlMs: number; /** cap on rows `tree` returns and on rows remembered while uncached */ maxEntries: number; commitChunk?: number; /** tests: every read on the worker sleeps this long, to show the main thread is not held */ readDelayMs?: number; walLimitBytes?: number; /** folders whose own size is above this are streamed with opendir, smaller ones read with one readdir (tests set it) */ streamAbove?: number; /** the writer lease lapses after this long without a heartbeat */ leaseMs?: number; /** tests: a walk writes what it has (and its partial totals) at least this often */ flushMs?: number; /** a new generation at most this often (default 10 min) */ healEveryMs?: number; /** tests: see VACUUM_MIN_FREE */ vacuumMinFreePages?: number; /** tests: see COMPACT_MIN_FREE */ compactMinFreeBytes?: number; /** share of the container's CPU limit a walk may use (default 0.6, 0 = no pacing; see cpu-pace.ts) */ cpuShare?: number; walkTimeoutMs?: number; mountPolicy?: () => Promise<FillMountPolicy>; /** tests: the pacer to use */ pacer?: Pacer },
  ) {
    this.pace = o.pacer ?? cpuPacer({ share: o.cpuShare });
    this.base = this.file = file;
    if (file === ":memory:") this.epoch = 1;
    else {
      // the highest generation in use; none at all (a new install): generation 0, made here as before
      let l = listGensSync(file);
      // A listing of a big folder takes more than one read of it: one made while another process puts a new generation in place and deletes the old one
      // can miss both. Side files (-wal, -shm, a heal's temporary file) without any main file are a sign of that: list again before making generation 0.
      for (let i = 0; i < 5 && !l.gens.length && l.all.length; i++) l = listGensSync(file);
      let cur = l.gens[0];
      if (!cur) {
        try {
          mkdirSync(path.dirname(file), { recursive: true });
          // O_EXCL: never take over a file another process made a moment ago (it is then simply used)
          closeSync(openSync(file, fsc.O_RDWR | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600));
        } catch {
          /* made by another process, or the open below says what is wrong */
        }
        cur = listGensSync(file).gens[0] ?? { gen: 0, file };
      }
      this.gen = cur.gen;
      this.file = cur.file;
      this.genTimer = setInterval(() => void this.follow(), Math.max(20, Math.floor(this.leaseMs() / 3)));
      this.genTimer.unref();
      void this.follow();
    }
    // A file that cannot be opened is not given up: a busy one is opened later through the writer thread, a corrupt one is checked for index-only damage
    // (see repairIndexes) and otherwise replaced by a new generation (see heal), the store running uncached meanwhile.
    try {
      this.open(this.file);
    } catch (e) {
      this.db = null;
      if (this.isBusy(e)) {
        this.retryAt = Date.now() + 1000;
        return;
      }
      this.warn(e);
      this.retryAt = Date.now() + this.retryDelay;
      if (this.isCorrupt(e)) void this.repairIndexes();
      return;
    }
    if (!this.db) {
      this.warn(new Error("SQLite is unavailable"));
      this.retryAt = Date.now() + this.retryDelay;
    }
  }

  private open(file: string) {
    const db = openDb(file, 8192, false, true);
    if (!db) throw new Error("SQLite is unavailable");
    try {
      // a long wait here blocks the event loop (and /healthz); a miss only means a re-read from disk
      db.exec("PRAGMA busy_timeout=100");
      db.exec(SCHEMA);
      // stores of older versions have no seen_at
      if (!db.prepare("PRAGMA table_info(sizes)").all().some((c) => c.name === "seen_at")) db.exec(ADD_SEEN_AT);
      if (!db.prepare("PRAGMA table_info(sizes)").all().some((c) => c.name === "ver")) db.exec(ADD_VER);
      if (!db.prepare("PRAGMA table_info(validated)").all().some((c) => c.name === "epoch")) db.exec(ADD_VALIDATED_EPOCH);
      try {
        db.prepare("SELECT taker FROM pending LIMIT 0"); // stores of older versions have no taker
      } catch {
        db.exec(ADD_TAKER);
      }
      for (const [table, column] of LINK_COLUMNS) {
        if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column?.split(" ")[0])) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
        }
      }
      db.exec(TRIGGERS);
      // Never MAX(seen_at): that scans the whole table before the server listens. A stamp only has to differ from earlier walks' stamps;
      // a clock stepped back can only make a stale child look current until its next re-read, never purge a live one.
      this.stamp = Math.max(this.stamp, Date.now());
      for (const r of db.prepare("SELECT path, at FROM stale_trees").all()) this.marks.set(r.path as string, Math.max(this.marks.get(r.path as string) ?? 0, Number(r.at)));
      this.maxValidated = Math.max(this.maxValidated, Number((db.prepare("SELECT MAX(started) m FROM validated").get() as { m: number | null }).m ?? 0));
      this.q = {
        get: db.prepare(SQL.get),
        put: db.prepare(`INSERT OR REPLACE INTO sizes (${COLS.join(",")}) VALUES (${COLS.map(() => "?").join(",")})`),
        kidPage: db.prepare(SQL.kidPage),
        getKids: db.prepare(SQL.getKids),
        touch: db.prepare("UPDATE sizes SET seen_at = ? WHERE path = ?"),
        delTree: db.prepare("DELETE FROM sizes WHERE path = ? OR (path > ? AND path < ?)"),
        delDirty: db.prepare("DELETE FROM dirty WHERE path = ? OR (path > ? AND path < ?)"),
      };
    } catch (e) {
      db.close();
      throw e;
    }
    this.db = db;
    if (this.file !== ":memory:") this.startLease();
  }

  /** The file of the generation in use (tests, logs). */
  get storeFile(): string {
    return this.file;
  }
  /** Is this process the one that writes the store? (Reads are always allowed.) */
  get isWriter(): boolean {
    return !!this.db && this.epoch > 0;
  }
  /** May this process write what it shares with others (the event journal)? The lease holder, and any process without a usable store to share. */
  get mayWrite(): boolean {
    return !this.db || this.epoch > 0;
  }
  /** May this process scan? Yes when it holds the lease, and when there is no store to share (unusable: scans run uncached). Waits for the first lease attempt. */
  async mayScan(): Promise<boolean> {
    await this.firstLease;
    return !this.db || this.epoch > 0;
  }
  private leaseMs() {
    return this.o.leaseMs ?? LEASE_MS;
  }
  /** Take the lease now if it is free, then keep trying (when not held) or beating (when held). The first attempt is awaited by everything that writes. */
  private startLease() {
    if (this.leaseTimer || this.closed) return;
    this.firstLease = this.tryLease();
    this.leaseTimer = setInterval(() => void this.tryLease(), Math.max(20, Math.floor(this.leaseMs() / 3)));
    this.leaseTimer.unref();
  }
  private leaving = false;
  /** the first writer epoch this process held: validations of earlier epochs count only inside an unbroken clean watcher chain (`chainMin`) */
  private firstEpoch = 0;
  private async tryLease(): Promise<void> {
    if (this.closed || this.leaving || !this.db) return;
    const sw = this.switches;
    try {
      const op = this.epoch ? { op: "beat" } : { op: "acquire", owner: this.owner, leaseMs: this.leaseMs() };
      const e = Number((await this.post(op, false))?.[0]?.epoch ?? 0);
      if (this.closed || sw !== this.switches) return; // (an answer about a file this process has left)
      if (e && !this.epoch) await this.acquired(e);
      else if (!e && this.epoch) this.loseLease();
    } catch (err) {
      if (sw !== this.switches) return;
      // a busy database is a missed beat, not a lost lease: the next beat (or the next commit's fence check) says which
      if (!this.isBusy(err)) {
        if (this.epoch) this.loseLease();
        this.failed(err);
      }
    }
  }
  private loseLease() {
    this.epoch = 0;
    this.idxReady = false;
    this.collapsingPending = false;
  }
  /**
   * This process is the writer from now on. What the previous holder may have left half done is recorded as stale before anything is served as fresh:
   * walks that were running (their child rows are in, the totals above are not) and folders it took and did not report ended. Marks made meanwhile are written.
   */
  private acquiring = false;
  private async acquired(e: number) {
    const sw = this.switches;
    this.epoch = e;
    this.firstEpoch ||= e;
    this.acquiring = true; // (the first lease attempt is what is running: its own writes must not wait for it)
    try {
      // a read that failed (busy) must not look like "nothing to recover": the next tick tries again
      const w = await this.read("walking", "SELECT path, started FROM walking WHERE epoch < ?", [e], null);
      const t = await this.read("taken", "SELECT path FROM pending WHERE taker IS NOT NULL LIMIT ?", [PENDING_BATCH], null);
      if (sw !== this.switches) return;
      if (!w || !t || !(await this.refreshMarks())) return this.loseLease();
      const taken = t.map((r) => r.path as string);
      const at = this.nextAt();
      // A walk that died (the process was killed) wrote the folders it finished: each such row was complete when written, at or after the walk began. What it had
      // not finished (the folders it was in, the start folder, the totals above it) keeps rows from before it. So the subtree is stale from just before the walk
      // began, not from now: a scan that runs again keeps what the dead walk finished instead of starting from zero. (A walk of unknown start: from now.)
      const walking = w.map((r) => [r.path as string, Math.min(at, r.started == null ? at : Number(r.started) - 1)] as const);
      const parts: { sql: string; rows: (string | number)[][] }[] = [];
      const marks = new Map(this.unsaved);
      for (const [p, a] of walking) {
        if ((this.marks.get(p) ?? -1) >= a) continue; // a newer mark is there already
        this.marks.set(p, a);
        marks.set(p, Math.max(marks.get(p) ?? 0, a));
      }
      if (marks.size) parts.push({ sql: MARK_SQL, rows: [...marks] });
      if (walking.length) parts.push({ sql: "DELETE FROM walking WHERE epoch < ?", rows: [[e]] });
      // what the dead walks had counted of their unfinished folders: no longer being added to (a scan that runs again writes its own)
      for (const [p] of walking) parts.push({ sql: "DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)", rows: [[p, ...below(p)]] });
      if (taken.length) parts.push({ sql: DIRTY_SQL, rows: taken.map((p) => [p, parentOf(p), at]) }, { sql: "UPDATE pending SET taker = NULL WHERE taker IS NOT NULL", rows: [[]] });
      if (parts.length && !(await this.txn(parts))) return this.loseLease(); // (`unsaved` is kept for the next try)
      if (sw !== this.switches) return;
      this.unsaved.clear();
    } catch (err) {
      if (sw !== this.switches) return;
      this.failed(err);
      return this.loseLease();
    } finally {
      this.acquiring = false;
    }
    for (const w of this.waiters.splice(0)) w.res();
    this.background();
    void this.lookAtSpace();
  }
  /** Resolves when this process holds the lease; rejects when `signal` aborts. */
  async whenWriter(signal?: AbortSignal): Promise<void> {
    if (await this.mayScan()) return;
    if (this.leaving) throw new FsError(503, "this process is stopping");
    return new Promise((res, rej) => {
      const w = {
        res: () => {
          signal?.removeEventListener("abort", ab);
          res();
        },
        rej,
      };
      const ab = () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        rej(new FsError(400, "canceled"));
      };
      if (signal?.aborted) return ab();
      signal?.addEventListener("abort", ab, { once: true });
      this.waiters.push(w);
    });
  }
  /** This process is shutting down: it starts no more size work and will not take the lease. */
  get stopping(): boolean {
    return this.leaving;
  }
  /** Writes wait for the first lease attempt; false (nothing written) for a process that is not the writer. */
  private async canWrite(): Promise<boolean> {
    if (!this.acquiring) await this.firstLease;
    return this.isWriter;
  }

  /** Housekeeping the writer does off the main thread: the partial indexes, and dirty marks of folders that are not stored (nothing to re-read). */
  private background() {
    if (this.file === ":memory:" || this.closed || !this.isWriter) return;
    void (async () => {
      for (const sql of [...BACKGROUND_DDL, ORPHAN_DIRTY]) await this.post({ op: "exec", sql, params: [] }, false);
      this.idxReady = true;
    })().catch(() => undefined);
  }

  private warn(e: unknown) {
    if (this.warned) return;
    this.warned = true;
    console.error("size store unavailable, folder sizes are not cached:", (e as Error)?.message ?? e);
  }

  /** A write refused because another process holds the writer lease. Nothing is broken. */
  private isFenced(e: unknown): boolean {
    return /^fenced:/.test(String((e as Error)?.message ?? ""));
  }
  private isCorrupt(e: unknown): boolean {
    const x = e as { errcode?: number; message?: string } | null;
    return !!x && (x.errcode === 11 || x.errcode === 26 || /malformed|not a database/i.test(String(x.message)));
  }

  /** A locked database ("database is locked", SQLITE_BUSY / SQLITE_LOCKED): another connection holds it for a moment, nothing is broken. */
  private isBusy(e: unknown): boolean {
    const x = e as { busy?: boolean; errcode?: number; message?: string } | null;
    return !!x && (x.busy === true || x.errcode === 5 || x.errcode === 6 || /database (table )?is locked/i.test(String(x.message)));
  }

  private lastBusyNote = 0;
  private busyNote(e: unknown) {
    if (Date.now() - this.lastBusyNote < 60_000) return;
    this.lastBusyNote = Date.now();
    console.error("size store busy, answering without the cache:", (e as Error)?.message ?? e);
  }

  /** A failed database call: a busy database is a cache miss (noted at most once a minute), anything else gives the store up. */
  private failed(e: unknown) {
    if (this.isFenced(e)) this.loseLease();
    else if (this.isBusy(e)) this.busyNote(e);
    else this.giveUp(e);
  }

  /** Run a database operation; a busy database answers `dflt` for this call, any other failure gives the database up (logged once) and answers `dflt`. */
  private safe<T>(fn: () => T, dflt: T): T {
    if (!this.db) return dflt;
    try {
      return fn();
    } catch (e) {
      this.failed(e);
      return dflt;
    }
  }

  private retryAt = 0;
  private retryDelay = 30_000;
  /** After a real failure, open the store again (30 s, then doubling to 10 min between tries) so one bad moment does not last until restart. */
  private reopening?: Promise<void>;
  private reopen(): Promise<void> | undefined {
    // a file found damaged beyond repair is never opened again by this process: writes would spread the damage (a new generation replaces it, see heal)
    if (this.db || this.damaged || this.file === ":memory:" || this.closed || !this.retryAt || Date.now() < this.retryAt) return;
    return (this.reopening ??= (async () => {
      const sw = this.switches;
      try {
        // the schema is checked on the writer thread; the main handle is then only a liveness flag (an empty in-memory one): every read and write goes to the workers
        await this.post({ op: "schema" }, false);
        if (this.closed || sw !== this.switches) return;
        this.db = openDb(":memory:");
        this.stamp = Math.max(this.stamp, Date.now());
        await this.refreshMarks();
        // changes of the outage were not recorded: nothing validated before now counts, and every watched tree is re-read once
        this.floor = Date.now();
        this.markStale("/");
        this.startLease();
        this.warned = false;
        this.retryDelay = 30_000;
        this.damaged = false;
        console.error("size store back");
        this.onReopen();
      } catch (e) {
        if (sw !== this.switches) return;
        // a busy file (another process is making or opening it) is tried again in a second; a damaged one is looked at (and, beyond its indexes, replaced)
        if (this.isBusy(e)) {
          this.retryAt = Date.now() + 1000;
          return;
        }
        if (this.isCorrupt(e)) void this.repairIndexes();
        this.retryDelay = Math.min(this.retryDelay * 2, 600_000);
        this.retryAt = Date.now() + this.retryDelay;
      } finally {
        if (sw === this.switches) this.reopening = undefined;
      }
    })());
  }

  /**
   * A malformed database may be only its indexes (a crash left an index out of step with its table). The file is checked (integrity_check, on the reader).
   * If that names nothing but indexes, and none has more entries than its table, the lease holder rebuilds them from their tables inside one fenced write
   * transaction and the store opens again at its next use. Damage beyond the indexes, found by any process, is healed: the file is replaced by a new
   * generation (see heal). Tried again after an error until this process has checked once.
   */
  private repaired = false;
  private repairing?: Promise<void>;
  /** the worker holds the lease for a repair that has not been followed by a reopen (released at shutdown) */
  private repairLease = false;
  /** The file is damaged beyond its indexes (or not SQLite) and a new generation has not been made yet (see heal). */
  private damaged = false;
  private repairIndexes(): Promise<void> {
    if (this.repaired || this.closed || this.leaving || this.file === ":memory:") return Promise.resolve();
    return (this.repairing ??= (async () => {
      const sw = this.switches;
      const moved = () => sw !== this.switches || this.closed;
      let done = false;
      let beat: NodeJS.Timeout | undefined;
      try {
        // the normal acquire-then-acquired() path runs at the reopen: nothing here is main-thread lease state
        this.loseLease();
        // only the lease holder rebuilds indexes (the same single-writer rule as every write; for the current holder this returns its epoch)
        const holder = Number((await this.post({ op: "acquire", owner: this.owner, leaseMs: this.leaseMs() }, false))?.[0]?.epoch ?? 0) > 0;
        if (moved()) return;
        if (holder) {
          this.repairLease = true;
          // the check reads on the reader worker for as long as it takes: the lease is kept alive from here (the store's own beat is not running while it is unusable)
          beat = setInterval(() => void this.post({ op: "beat" }, false).catch(() => undefined), Math.max(20, Math.floor(this.leaseMs() / 3)));
        }
        // any process looks (read only): damage beyond the indexes is healed by whoever finds it, the lease lives in the damaged file
        const c = (await this.post({ op: "check" }, true))?.[0] as { names?: string[]; problem?: string } | undefined;
        if (!c || moved()) return;
        if (!c.problem && !holder) return; // index-only damage, or none: the lease holder rebuilds (tried again at the next failure)
        let r: { rebuilt?: string; problem?: string } = { rebuilt: "" };
        if (c.problem) r = { problem: c.problem };
        else if (c.names?.length) {
          r = (await this.post({ op: "repair", names: c.names }, false))?.[0] as { rebuilt?: string };
          // the rebuilt file must now be clean (a check on the reader, the writer is free again)
          const again = (await this.post({ op: "check" }, true))?.[0] as { names?: string[]; problem?: string } | undefined;
          if (again?.problem || again?.names?.length) r = { problem: again.problem ?? "still damaged after the rebuild: " + again.names!.join(", ") };
        }
        if (moved()) return;
        clearInterval(beat);
        beat = undefined;
        // the attempt counts only once the check and the repair have answered: a fenced one (the lease lapsed) is tried again
        this.repaired = true;
        if (r?.rebuilt) {
          done = true;
          console.error(`size store: rebuilt ${r.rebuilt.includes(",") ? "indexes" : "index"} ${r.rebuilt} from the table${r.rebuilt.includes(",") ? "s" : ""}`);
          this.retryAt = Date.now();
        } else if (r?.problem) this.markDamaged(r.problem);
        else this.retryAt = Date.now(); // (nothing wrong with the file now: the failure was a passing one)
      } catch (err) {
        if (moved()) return;
        // the store stays unavailable and is retried as before
        if (this.isFenced(err)) console.error("size store: repair not done, another process took the writer lease; it is tried again");
        // damage SQLite itself reported while taking the lease or checking (not SQLite, a damaged page) is final; anything else (I/O, memory, a full disk) keeps the file and the attempt
        else if (this.isCorrupt(err)) {
          this.repaired = true;
          this.markDamaged((err as Error).message);
        } else console.error(`size store: not repaired, the file is kept as it is: ${(err as Error)?.message ?? err}`);
      } finally {
        if (beat) clearInterval(beat);
        if (!done && this.repairLease && !moved()) {
          this.repairLease = false;
          await this.post({ op: "release" }, false).catch(() => undefined);
        }
        if (sw === this.switches) this.repairing = undefined;
      }
    })());
  }

  /** The file cannot be repaired in place: a new generation replaces it (see heal). Meanwhile folder sizes are not cached. */
  private markDamaged(why: string) {
    this.damaged = true;
    this.damageWhy = why;
    void this.heal(why);
  }

  /** One line, with at most the first three problems of a report that has one per line. */
  private brief(why: string): string {
    const parts = why.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return parts.slice(0, 3).join("; ") + (parts.length > 3 ? `; and ${parts.length - 3} more` : "");
  }

  /**
   * Replace the file by a new generation: `<base>.<N+1>`, built under a temporary name (incremental auto-vacuum, the schema) and put in place with link(),
   * which fails when the name exists, so only one process makes it. No lease is needed: the lease lives in the old file, which may not be readable. A process
   * that finds a higher generation already there follows it instead. Then the files of the lower generations are deleted. At most once per HEAL_EVERY_MS.
   * `compact`: the old file is sound but mostly free pages (see lookAtSpace).
   */
  private heal(why: string, compact = false): Promise<void> {
    if (this.file === ":memory:" || this.closed || this.leaving) return Promise.resolve();
    return (this.healing ??= (async () => {
      try {
        const l = await listGens(this.base);
        const top = l.gens[0];
        if (top && top.gen > this.gen) return await this.switchTo(top); // another process healed first
        if (Date.now() < this.healAt) {
          if (!compact && this.healWaitNoted !== this.healAt) {
            this.healWaitNoted = this.healAt;
            console.error(`size store: ${this.file} is damaged (${this.brief(why)}); a new store was made less than ${Math.round((this.o.healEveryMs ?? HEAL_EVERY_MS) / 60_000)} min ago, it is healed again after ${new Date(this.healAt).toISOString()}. Folder sizes are not cached until then.`);
          }
          return;
        }
        this.healAt = Date.now() + (this.o.healEveryMs ?? HEAL_EVERY_MS);
        // named now: once the new file is in place, this process's own follow timer may switch to it before the line below is logged
        const old = this.file;
        const g = Math.max(this.gen, top?.gen ?? 0) + 1;
        const next = genFile(this.base, g);
        const tmp = `${next}.tmp-${randomUUID()}`;
        try {
          closeSync(openSync(tmp, fsc.O_RDWR | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600));
          const sq = loadSqlite();
          if (!sq) throw new Error("SQLite is unavailable");
          const db = new sq.DatabaseSync(rwUri(tmp));
          try {
            // auto_vacuum while the file is still empty (any write, even of the journal mode, fixes it). No journal and no syncs while it is built (on the main
            // thread): a crash leaves a temporary file nobody uses, deleted later; only the finished file is put in place, and its first opener sets WAL.
            db.exec("PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;");
            db.exec(SCHEMA);
            db.exec(TRIGGERS);
          } finally {
            db.close();
          }
          // on disk before it gets its name: an OS crash must not leave a torn new generation (journal_mode=OFF above wrote it without syncs)
          const fd = openSync(tmp, fsc.O_RDONLY | fsc.O_NOFOLLOW);
          try {
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          linkSync(tmp, next);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EEXIST") {
            const now = (await listGens(this.base)).gens[0];
            if (now && now.gen > this.gen) await this.switchTo(now);
            return;
          }
          console.error(`size store: could not make a new store ${next}, tried again later: ${(e as Error)?.message ?? e}`);
          return;
        } finally {
          await fs.rm(tmp, { force: true }).catch(() => undefined);
          for (const x of ["-journal", "-wal", "-shm"]) await fs.rm(tmp + x, { force: true }).catch(() => undefined);
        }
        console.error(
          compact
            ? `size store: ${old} is ${why}; it is compacted: a new store ${next} is used and the old file is deleted. Folder sizes are measured again.`
            : `size store: ${old} was damaged (${this.brief(why)}); it is deleted and a new store ${next} is used. Folder sizes are measured again.`,
        );
        await this.switchTo({ gen: g, file: next });
      } finally {
        this.healing = undefined;
      }
    })());
  }

  /** On every lease tick, also while the store is unusable: move to a higher generation made by any process, delete what is left of lower ones, try a heal again. */
  private async follow(): Promise<void> {
    if (this.closed || this.leaving || this.switching || this.file === ":memory:") return;
    const l = await listGens(this.base);
    if (this.closed || this.leaving) return;
    const top = l.gens[0];
    if (top && top.gen > this.gen) return this.switchTo(top);
    if (l.all.some((f) => f.gen < this.gen || f.tmp)) await removeBelow(this.base, this.gen, l);
    if (this.damaged && !this.healing && Date.now() >= this.healAt) void this.heal(this.damageWhy);
    // an unusable store opens again when its retry time has come, also with no request asking (a process that followed a heal while the file was busy)
    else if (!this.db && !this.damaged) void this.reopen();
  }

  /**
   * Move this process to generation `to`: the worker connections to the old file are closed (requests still waiting fail as fenced, never as damage),
   * everything read from it is forgotten (the lease, the stale marks; nothing validated before now counts), and the new file is opened like a store that
   * comes back after an outage. Then the files of lower generations are deleted.
   */
  private switchTo(to: Gen): Promise<void> {
    return (this.switching ??= (async () => {
      // work that waits for the first lease attempt (a scan, a write) waits until the new file's first attempt has answered
      let ready = () => {};
      try {
        if (to.gen <= this.gen || this.closed) return;
        const gate = new Promise<void>((r) => (ready = r));
        // Everything up to the first await is synchronous: from here no call (a read, a mark, a walk, a reopen) can still see the old file, its lease or its
        // handles, and a worker started from now on (post starts them on demand) opens the new file. The old workers are stopped without waiting for them.
        this.switches++;
        if (this.leaseTimer) clearInterval(this.leaseTimer);
        this.leaseTimer = undefined;
        const ws = [this.writer, this.reader, this.checkpointer, this.inspector].filter((w): w is Worker => !!w);
        this.writer = this.reader = this.checkpointer = this.inspector = undefined;
        for (const [id, p] of this.pending)
          if (ws.includes(p.w)) {
            p.rej(new Error("fenced: the size store moved to a new file"));
            this.pending.delete(id);
          }
        for (const w of ws) void this.stopWorker(w);
        try {
          this.db?.close();
        } catch {
          /* already broken */
        }
        this.db = null;
        this.reopening = undefined;
        this.repairing = undefined;
        this.loseLease();
        this.firstEpoch = 0;
        this.firstLease = gate;
        this.marks.clear();
        this.unsaved.clear();
        this.repaired = this.damaged = this.warned = this.repairLease = this.spaceSeen = false;
        this.damageWhy = "";
        this.retryDelay = 30_000;
        this.retryAt = Date.now();
        this.gen = to.gen;
        this.file = to.file;
        await removeBelow(this.base, this.gen);
        await this.reopen();
        if (this.firstLease !== gate) await this.firstLease;
      } finally {
        ready();
        this.switching = undefined;
      }
    })());
  }

  /** Close a worker's connection (its last close may checkpoint), then stop it; a worker busy for long (a check of a big file) is stopped anyway. */
  private async stopWorker(w: Worker): Promise<void> {
    // (a timer that keeps the process alive: a worker that has exited already sends no "exit" again)
    const gone = new Promise<void>((r) => w.once("exit", () => r()));
    try {
      w.postMessage({ op: "close", id: 0 });
    } catch {
      /* gone already */
    }
    let t: NodeJS.Timeout | undefined;
    await Promise.race([gone, new Promise((r) => (t = setTimeout(r, 2000)))]);
    clearTimeout(t);
    // not awaited: a worker inside a long native step (an integrity check of a big file) ends only when the step ends; nobody waits for that
    void w.terminate().catch(() => undefined);
  }

  /**
   * Once per file, by the lease holder: how big is it and how much of it is free pages (cheap header reads). One line when more than a quarter is free.
   * A file without auto-vacuum (generation 0 of older versions) never gives free pages back: more than half free and over COMPACT_MIN_FREE is compacted.
   */
  private async lookAtSpace(): Promise<void> {
    if (this.spaceSeen || this.file === ":memory:" || !this.isWriter) return;
    this.spaceSeen = true;
    // one read for all four (a read is a round trip to the reader worker)
    const r = ((await this.read("space", "SELECT (SELECT page_count FROM pragma_page_count()) p, (SELECT freelist_count FROM pragma_freelist_count()) f, (SELECT page_size FROM pragma_page_size()) s, (SELECT auto_vacuum FROM pragma_auto_vacuum()) a", [], null))?.[0] ?? {}) as Record<string, unknown>;
    const [pages, free, size, av] = [r.p, r.f, r.s, r.a].map((x) => Number(x ?? NaN)) as [number, number, number, number];
    if (![pages, free, size, av].every(Number.isFinite) || !pages) return;
    if (free * 4 > pages && free * size > 64 << 20) console.error(`size store: ${this.file} is ${gb(pages * size)}, of which ${gb(free * size)} is free pages`);
    if (av !== 2 && free * 2 > pages && free * size > (this.o.compactMinFreeBytes ?? COMPACT_MIN_FREE)) await this.heal(`${gb(pages * size)} with ${gb(free * size)} of free pages that a file without auto-vacuum never gives back`, true);
  }

  /** For the metrics route: is the store answering from its file, and is its file damaged beyond repair. */
  /** Entries held by each in-memory structure (see FanWatch.entries). */
  structureEntries(): Record<string, number> {
    return { "sizes.marks": this.marks.size, "sizes.unsaved": this.unsaved.size, "sizes.taken": this.taken.size, "sizes.held": this.held.length, "sizes.pending": this.pending.size, "sizes.markWrites": this.markWrites.size, "sizes.answers": this.answers.size, "sizes.walks": this.walks.length };
  }

  health(): { available: boolean; damaged: boolean } {
    return { available: this.file === ":memory:" || !!this.db, damaged: this.damaged };
  }
  private isNotDb(e: unknown): boolean {
    const x = e as { errcode?: number; message?: string } | null;
    return !!x && (x.errcode === 26 || /not a database/i.test(String(x.message)));
  }

  private giveUp(e: unknown) {
    if (this.isCorrupt(e)) void this.repairIndexes();
    this.retryAt = Date.now() + this.retryDelay;
    this.warn(e);
    try {
      this.db?.close();
    } catch {
      /* already broken */
    }
    this.db = null;
  }

  /** Run one request on the writer worker (started on first use), or on the read worker; a file-backed store only. */
  private send(m: Record<string, unknown>): Promise<void> {
    return this.post(m, false).then(() => undefined);
  }
  private post(m: Record<string, unknown>, read: boolean): Promise<Record<string, unknown>[] | undefined> {
    if (this.closed) return Promise.resolve(undefined);
    let w = m.op === "checkpoint" ? this.checkpointer : m.op === "check" ? this.inspector : read ? this.reader : this.writer;
    if (!w) {
      const nw = (w = new Worker(WRITER_WORKER, { eval: true, workerData: { file: this.file, uri: rwUri(this.file), vacuumMinFree: this.o.vacuumMinFreePages ?? VACUUM_MIN_FREE, COLS, METRICS, walLimit: this.o.walLimitBytes ?? WAL_LIMIT, schema: SCHEMA, addSeenAt: ADD_SEEN_AT, addTaker: ADD_TAKER, addVer: ADD_VER, addValidatedEpoch: ADD_VALIDATED_EPOCH, linkColumns: LINK_COLUMNS, triggers: TRIGGERS, putPartial: PUT_PARTIAL, reader: read, readDelayMs: this.o.readDelayMs ?? 0 }, resourceLimits: { maxOldGenerationSizeMb: 128 }, stdout: false, stderr: false }));
      const fail = (e: Error) => {
        if (this.writer === nw) this.writer = undefined;
        if (this.reader === nw) this.reader = undefined;
        if (this.checkpointer === nw) this.checkpointer = undefined;
        if (this.inspector === nw) this.inspector = undefined;
        for (const [id, p] of this.pending) if (p.w === nw) { p.rej(e); this.pending.delete(id); }
      };
      nw.on("message", (r: { id: number; checkpoint?: boolean; err?: string; busy?: boolean; rows?: Record<string, unknown>[] }) => {
        if (r.checkpoint) {
          if (!this.closed && this.writer === nw && ![...this.pending.values()].some((q) => q.w === this.checkpointer)) {
            void this.post({ op: "checkpoint" }, true).catch(() => { /* the writer asks again */ });
          }
          return;
        }
        const p = this.pending.get(r.id);
        // Close settles pending requests before terminating the worker. A late reply must leave terminate's reference in place until exit.
        if (!p) return;
        this.pending.delete(r.id);
        if (![...this.pending.values()].some((q) => q.w === nw)) {
          if (this.inspector === nw) {
            // Integrity probes can scan the whole database. They never queue in
            // front of kidPage/getMany and their private page cache is transient.
            this.inspector = undefined;
            void this.stopWorker(nw);
          } else nw.unref();
        } // idle: an idle worker must not keep the process alive
        if (r.err) p.rej(Object.assign(new Error(r.err), { busy: r.busy }));
        else p.res(r.rows);
      });
      nw.once("error", fail);
      nw.once("exit", (code) => fail(new Error(`size writer exit ${code}`)));
      nw.unref(); // after the listeners (adding a 'message' listener re-refs the port); a request in flight refs it again, see below
      if (m.op === "checkpoint") this.checkpointer = nw;
      else if (m.op === "check") this.inspector = nw;
      else if (read) this.reader = nw;
      else this.writer = nw;
    }
    const ww = w;
    if (!read) this.writerOps.set(String(m.op), (this.writerOps.get(String(m.op)) ?? 0) + 1);
    if (!read && (m.op === "commit" || m.op === "tx" || m.op === "many" || m.op === "exec" || m.op === "meta")) this.writeTransactions++;
    return new Promise((res, rej) => {
      const id = ++this.seq;
      this.pending.set(id, { w: ww, res, rej });
      ww.ref(); // a request in flight keeps the process alive until it is answered
      ww.postMessage({ ...m, id });
    });
  }

  private closed = false;
  /** write transactions sent to the writer worker (each op is one transaction): for the load test and the metrics */
  writeTransactions = 0;
  readonly writerOps = new Map<string, number>();
  /** mark writes not yet committed: a shutdown waits for them (a mark lost at exit would let a change look fresh after the restart) */
  private markWrites = new Set<Promise<void>>();
  private markWrite(p: Promise<void>) {
    this.markWrites.add(p);
    void p.finally(() => this.markWrites.delete(p));
  }
  /** The returned promise settles once the worker threads are gone (their connections are closed then). A request still waiting is answered empty, not failed: this is a shutdown, not a fault. */
  close(): Promise<void> {
    if (this.markWrites.size && !this.closed) {
      const wait = Promise.race([Promise.all([...this.markWrites]), new Promise((r) => setTimeout(r, 2000))]);
      return wait.then(() => this.closeNow(), () => this.closeNow());
    }
    return this.closeNow();
  }
  /** Hand the lease over at once (the next process need not wait for it to lapse); a request still in flight on the writer thread goes first. Writes fail from here on. */
  async releaseLease(): Promise<void> {
    this.leaving = true;
    for (const w of this.waiters.splice(0)) w.rej(new FsError(503, "this process is stopping")); // (a job waiting for the lease is handed to the next process)
    if (this.genTimer) clearInterval(this.genTimer);
    this.genTimer = undefined;
    // a switch is short (its old workers are not waited for), but a shutdown never hangs on it: the lease lapses by itself
    if (this.switching) {
      let t: NodeJS.Timeout | undefined;
      await Promise.race([this.switching.catch(() => undefined), new Promise((r) => (t = setTimeout(r, 2000)))]);
      clearTimeout(t);
    }
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    this.leaseTimer = undefined;
    if ((this.epoch || this.repairLease) && this.file !== ":memory:") await Promise.race([this.post({ op: "release" }, false).catch(() => undefined), new Promise((r) => setTimeout(r, 2000))]);
    this.repairLease = false;
    this.loseLease();
  }
  private async closeNow(): Promise<void> {
    await this.releaseLease();
    this.closed = true;
    this.retryAt = 0;
    this.epoch = 0;
    for (const p of this.pending.values()) p.res();
    this.pending.clear();
    const ws = [this.writer?.terminate(), this.reader?.terminate(), this.checkpointer?.terminate(), this.inspector?.terminate()];
    this.writer = this.reader = this.checkpointer = this.inspector = undefined;
    const db = this.db;
    this.db = null;
    db?.close();
    await Promise.all(ws);
  }

  /**
   * Scans and changes of overlapping subtrees run one after the other, in the order they asked; unrelated subtrees do not wait.
   * Arrival order keeps a long scan from starving while small changes keep re-taking an overlapping lock.
   * The returned function releases the lock (more than once is harmless). A wait ends with an error when `signal` aborts.
   *
   * `nest` (scans, and the probe of a du answer; no other caller): a scan of a folder below a walk that runs does not wait for that walk.
   * A walk is a scan lock that is granted. The new lock waits for every other overlapping lock as before, then goes beside the deepest walks above it:
   *  - a walk that has not started (queued) will read the rows of the new scan when it comes to that folder;
   *  - a walk that runs waits for the new scan where it comes to the folder (and, when it has passed the folder already, takes the change in the totals
   *    at the end of the folder above, `Claim`); first the walk writes what it has finished, so the new scan changes rows that are final;
   *  - a walk that is in the folder now (or below it) is waited for, as before;
   *  - a walk that has ended but not let go is waited for, as before.
   * A probe makes no claim: it only waits until no walk is in its folder.
   */
  /** Locks asked for (counter, and the latest ones): an answer read without the lock can tell whether a walk of an overlapping folder came meanwhile (`lockedSince`). */
  private lockSeq = 0;
  private recentLocks: { seq: number; path: string; probe?: boolean }[] = [];
  /** the du answers that are being asked for or read, by folder: see `watchAnswer` */
  private answers = new Map<string, { path: string; count: number; /** answers whose probe has not passed */ pending: number; /** folders a walk opened at or below the path */ opens: number; waiters: (() => void)[] }>();
  lockMark(): number {
    return this.lockSeq;
  }
  /**
   * A du answer for `virtual` is asked for. A walk above `virtual` that goes on while the answer is read does not make it stale by itself (it does when it opens `virtual`
   * or a folder below it: `opens`). A walk waits (at most `ANSWER_HOLD_MS`) before it opens `virtual` or a folder below it until the answer has been read (`end`, or `passed` for a
   * caller that only needs the probe lock), so a scan that went beside the walk is answered before the walk goes into its folder again. Call before `lockMark`; `end` ends the watch (more than once is harmless).
   */
  watchAnswer(virtual: string): { passed: () => void; end: () => void; opens: () => number } {
    let w = this.answers.get(virtual);
    if (!w) this.answers.set(virtual, (w = { path: virtual, count: 0, pending: 0, opens: 0, waiters: [] }));
    const e = w;
    e.count++;
    e.pending++;
    let on = true;
    let held = true;
    const passed = () => {
      if (!held) return;
      held = false;
      if (--e.pending <= 0) for (const f of e.waiters.splice(0)) f();
    };
    return {
      passed,
      opens: () => e.opens,
      end: () => {
        passed();
        if (!on) return;
        on = false;
        if (--e.count <= 0 && this.answers.get(virtual) === e) this.answers.delete(virtual);
      },
    };
  }
  /** A scan lock's walk that started above an answer's folder is going to go into it (`c`): waits while an answer for `c` has not passed its lock (see `watchAnswer`). */
  private async answerHold(c: string, start: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new FsError(400, "canceled"); // (a cancel before the listener below is added would otherwise wait for the limit)
    for (const w of [...this.answers.values()]) {
      if (c !== w.path || !above(start, w.path) || w.pending <= 0) continue; // (only to go into the answer's folder; the scan that serves the answer starts at it: never held)
      await new Promise<void>((res) => {
        const t = setTimeout(done, ANSWER_HOLD_MS);
        t.unref();
        function done() {
          clearTimeout(t);
          signal.removeEventListener("abort", done);
          res();
        }
        signal.addEventListener("abort", done, { once: true });
        w.waiters.push(done);
      });
    }
  }
  /** A scan lock's walk opens `c`: the answers for `c` or a folder above it see it (`opens`). */
  private noteOpen(c: string) {
    for (const w of this.answers.values()) if (atOrBelow(c, w.path)) w.opens++;
  }
  /**
   * Is a lock overlapping `virtual` held or waited for now, or was one asked for since `mark` (or are there too many since to tell)? Probe locks (an answer
   * that only waits for walks ahead of it, then lets go) change nothing and do not count: two answers of one folder never make each other stale.
   * While an answer for `virtual` is watched (`watchAnswer`), a walk above `virtual` does not count either; `since` (the watch and its `opens()` at the mark) makes the
   * answer count a walk that opened `virtual` or a folder below it meanwhile.
   */
  lockedSince(virtual: string, mark: number, since?: { watch: { opens: () => number }; opens: number }): boolean {
    if (since && since.watch.opens() !== since.opens) return true;
    const overlaps = (p: string) => p === virtual || p === "/" || virtual === "/" || p.startsWith(virtual + "/") || virtual.startsWith(p + "/");
    const watched = !!since || this.answers.has(virtual);
    if (this.held.some((h) => !h.probe && overlaps(h.path) && !(watched && h.scan && above(h.path, virtual)))) return true;
    if (this.lockSeq - mark > this.recentLocks.length) return true;
    return this.recentLocks.some((l) => l.seq > mark && !l.probe && overlaps(l.path));
  }
  async lock(virtual: string, signal?: AbortSignal, /** only waits for the walks ahead (see `lockedSince`) */ probe = false, opts?: { nest?: boolean; aliases?: string[]; automatic?: boolean }): Promise<() => void> {
    const overlaps = (h: Held) => (h.aliases ?? [h.path]).some((p) =>
      (opts?.aliases ?? [virtual]).some((q) => atOrBelow(p, q) || atOrBelow(q, p)));
    const canceled = () => new FsError(400, "canceled");
    if (signal?.aborted) throw canceled();
    let release!: () => void;
    const h: Held = { path: virtual, aliases: opts?.aliases, automatic: opts?.automatic, probe, done: new Promise<void>((r) => (release = r)), since: Date.now(), granted: false, scan: !!opts?.nest && !probe, phase: "queued", claims: [], mine: [] };
    const ahead = this.held.filter(overlaps);
    h.granted = ahead.length === 0;
    this.held.push(h);
    this.recentLocks.push({ seq: ++this.lockSeq, path: virtual, ...(probe ? { probe } : {}) });
    if (this.recentLocks.length > 256) this.recentLocks.shift();
    const free = () => {
      const i = this.held.indexOf(h);
      if (i >= 0) this.held.splice(i, 1);
      for (const c of h.mine) c.settle(null); // (no-op for a claim settled already)
      release();
    };
    this.entries.set(free, h);
    if (ahead.length) {
      let off = () => {};
      const aborted = new Promise<never>((_, rej) => {
        const f = () => rej(canceled());
        signal?.addEventListener("abort", f, { once: true });
        off = () => signal?.removeEventListener("abort", f);
      });
      aborted.catch(() => undefined);
      try {
        if (opts?.nest) {
          await this.nestWait(h, ahead, aborted);
          // After the walks above wrote what they had (and before any scan below goes beside this one, which waits for the grant): the scan's change is measured from this row.
          if (h.mine.length) {
            await this.tail;
            const k = await this.getKnown(virtual);
            h.prev = k ? (k.row ?? null) : "unknown";
          }
          if (signal?.aborted) throw canceled(); // (the waits above end for a cancel only while they race it)
        } else await Promise.race([Promise.all(ahead.map((a) => a.done)), aborted]);
      } catch (e) {
        free();
        throw e;
      } finally {
        off();
      }
      h.granted = true;
    }
    return free;
  }

  /** `lock` with `nest`: waits for what must be waited for, and makes the claims on the walks above (see `lock`). `ahead` = the overlapping locks when `h` was queued. */
  private async nestWait(h: Held, ahead: Held[], aborted: Promise<never>): Promise<void> {
    const virtual = h.path;
    const wait = (ps: Promise<unknown>[]) => Promise.race([Promise.all(ps), aborted]);
    // the walks above: scan locks that were granted. Every other lock (below, the same folder, an ordinary lock, a probe, a lock still waiting) is waited for.
    const walks = new Set(ahead.filter((a) => a.scan && a.granted && above(a.path, virtual)));
    for (;;) {
      const live = ahead.filter((a) => this.held.includes(a));
      const block = live.filter((a) => !walks.has(a) || a.phase === "finishing");
      if (block.length) {
        await wait(block.map((a) => a.done));
        continue;
      }
      if (!live.length) return;
      // only the deepest walks (a claim on a shallower one would count a change twice): nothing awaited from here to the claims below, so what they see does not change
      const deepest = Math.max(...live.map((a) => a.path.length));
      const hold = live.filter((a) => a.path.length === deepest);
      const inside = hold.find((a) => a.phase === "walking" && a.walk!.inside(virtual, h.probe));
      if (inside) {
        await wait([inside.walk!.leave(virtual, h.probe)]);
        continue;
      }
      // (a probe makes no claim, but reads rows: what the walk has finished in its region is written first, so the answer is not a mix)
      // Known limit: a scan lock above this folder that is not granted yet (for example a second size scan of the walk's folder, queued behind it) is waited for, and
      // this scan waits for it too, because it is not a walk yet.
      const syncs: Promise<void>[] = [];
      if (h.probe) {
        for (const a of hold) if (a.phase === "walking" && a.walk!.nodes().some((n) => above(n.path, virtual))) syncs.push(a.walk!.sync());
        if (syncs.length) await wait(syncs);
        return;
      }
      for (const a of hold) {
        const w = a.phase === "walking" ? a.walk : undefined;
        const at = (w ? [...w.nodes()].reverse().find((n) => above(n.path, virtual)) : undefined) ?? null;
        let settle!: () => void;
        const c: Claim = {
          path: virtual,
          holder: a,
          at,
          reached: false,
          settled: false,
          delta: null,
          done: new Promise<void>((r) => (settle = r)),
          settle: (delta, unknown) => {
            if (c.settled) return;
            c.settled = true;
            c.delta = delta;
            c.unknown = unknown;
            settle();
          },
        };
        a.claims.push(c);
        h.mine.push(c);
        // (the walk has the folder's chain in its buffer: written before the scan changes those rows)
        if (at && w) syncs.push(w.sync());
      }
      if (syncs.length) await wait(syncs);
      return;
    }
  }

  /** Did the lock behind `release` go beside a walk above it (see `lock` with `nest`)? */
  nested(release: () => void): boolean {
    return !!this.entries.get(release)?.mine.length;
  }

  /**
   * The lock of `virtual` if no overlapping lock is held or waited for, else null. It never waits and holds nothing when it fails (the try is still counted in `recentLocks`),
   * so a caller that must not queue (the watcher) never blocks the answers that come after it.
   */
  tryLock(virtual: string): (() => void) | null {
    if (this.held.some(h => this.conflicts(h, virtual))) {
      // not held, but asked for: `lockedSince` tells an answer read without the lock that a change came meanwhile
      this.recentLocks.push({ seq: ++this.lockSeq, path: virtual });
      if (this.recentLocks.length > 256) this.recentLocks.shift();
      return null;
    }
    let release!: () => void;
    const h: Held = { path: virtual, probe: false, done: new Promise<void>((r) => (release = r)), since: Date.now(), granted: true, phase: "queued", claims: [], mine: [] };
    this.held.push(h);
    this.recentLocks.push({ seq: ++this.lockSeq, path: virtual });
    if (this.recentLocks.length > 256) this.recentLocks.shift();
    return () => {
      const i = this.held.indexOf(h);
      if (i >= 0) this.held.splice(i, 1);
      release();
    };
  }

  private conflicts(h: Held, target: string) {
    return (h.aliases ?? [h.path]).some(p => atOrBelow(target, p) || atOrBelow(p, target));
  }

  /** Only invalidations may pass this lock. A foreground root still blocks all work. */
  recoveringUnderFill(): boolean {
    return this.held.some(h => h.path === "/" && h.automatic && h.granted);
  }

  /** Subscribe to existing holders without enqueuing a new lock. */
  watchBlocker(paths?: string[]): Promise<void> | undefined {
    // Recheck at each root handover. A queued fill can permit recovery
    // long before the last waiter leaves.
    if (!paths) return this.held.find(h => h.path === "/")?.done;
    const holders = this.held.filter(h => paths.some(v => this.conflicts(h, parentOf(v) || v)));
    if (holders.length) return Promise.all(holders.map(h => h.done)).then(() => {});
  }

  /** Age in seconds of the oldest lock that waits and is not yet granted; 0 when none waits. */
  oldestLockWaitSeconds(now = Date.now()): number {
    let oldest = Infinity;
    for (const h of this.held) if (!h.granted && h.since < oldest) oldest = h.since;
    return oldest === Infinity ? 0 : Math.max(0, (now - oldest) / 1000);
  }

  private toRow(r: Record<string, unknown>): Row {
    const own = zero();
    const tot = zero();
    for (const m of METRICS) {
      own[m] = Number(r[`own_${m}`]);
      tot[m] = Number(r[`tot_${m}`]);
    }
    const row: Row = { path: r.path as string, parent: r.parent as string, ino: Number(r.ino), dev: Number(r.dev), mtime_ms: Number(r.mtime_ms), scanned_at: Number(r.scanned_at), seen_at: Number(r.seen_at), ver: Number(r.ver ?? 0), own, tot };
    if (r.has_kids !== undefined) row.hasKids = !!r.has_kids;
    if (r.dirty_at != null) row.dirty = Number(r.dirty_at);
    return row;
  }
  /**
   * One read statement: on the read worker for a file-backed store (the main thread never waits for the disk; the request is queued after
   * every commit acknowledged so far, so it sees them), else inline. A busy database answers `dflt`, any other failure gives the store up.
   */
  private async read(q: string, sql: string, params: (string | number)[], dflt: Record<string, unknown>[] | null): Promise<Record<string, unknown>[] | null> {
    if (!this.db) return dflt;
    const t0 = performance.now();
    try {
      return this.file === ":memory:" ? this.inline(q, sql, params) : ((await this.post({ op: "read", sql, params }, true)) ?? dflt);
    } catch (e) {
      this.failed(e);
      return dflt;
    } finally {
      if (performance.now() - t0 > SLOW_READ_MS) slowLog(`size-read-${q}`, performance.now() - t0, String(params[0]));
    }
  }
  /** The in-memory store reads on the main thread (no file, no disk wait). */
  private inline(q: string, sql: string, params: (string | number)[]): Record<string, unknown>[] {
    const st = (this.q as Record<string, StatementSync | undefined>)[q] ?? this.db!.prepare(sql);
    if (q === "get" || q === "getKids") {
      const r = st.get(...params);
      return r ? [r] : [];
    }
    return st.all(...params) as Record<string, unknown>[];
  }
  /** Same as `get` for the in-memory store only (inside a synchronous transaction). */
  private getInline(p: string): Row | undefined {
    return this.safe(() => {
      const r = this.q.get.get(p);
      return r && this.toRow(r);
    }, undefined);
  }
  private async get(p: string): Promise<Row | undefined> {
    const r = (await this.read("get", SQL.get, [p], []))?.[0];
    return r && this.toRow(r);
  }
  /** The stored row of `p` (`row` undefined: not stored); null when the read failed, which is not the same as "not stored". */
  private async getKnown(p: string): Promise<{ row: Row | undefined } | null> {
    const r = await this.read("get", SQL.get, [p], null);
    return r ? { row: r[0] ? this.toRow(r[0]) : undefined } : null;
  }
  /** Up to `PAGE` stored child folders on device `dev` after path `after` (keyset paging, so a folder with millions never loads at once). */
  /** null when the read failed (a busy database): not the same as "no more rows" */
  private async kidPage(p: string, dev: number, after: string): Promise<Row[] | null> {
    return (await this.read("kidPage", SQL.kidPage, [p, dev, after, PAGE], null))?.map((r) => this.toRow(r)) ?? null;
  }
  /** Is `p` stored? null when the read failed. */
  private async has(p: string): Promise<boolean | null> {
    const r = await this.read("get", SQL.get, [p], null);
    return r && r.length > 0;
  }
  /** A stored folder with its leaf check (one statement: this runs once per folder of every walk). */
  private async getWithKids(p: string): Promise<Row | undefined> {
    const r = (await this.read("getKids", SQL.getKids, [p], []))?.[0];
    return r && this.toRow(r);
  }
  /** Stored rows (with their leaf checks) of up to BATCH folders in one round trip; a folder that is not stored, or a failed read, has no entry. */
  private async getMany(ps: string[]): Promise<Map<string, Row>> {
    const out = new Map<string, Row>();
    for (const r of (await this.read("getMany", SQL.getMany(ps.length), ps, [])) ?? []) out.set(r.path as string, this.toRow(r));
    return out;
  }
  /** Up to 256 stored child folders (by path, after `after`) whose `seen_at` is not `stamp`; keyset paging keeps a purge linear. */
  private kidStale(p: string, dev: number | null, stamp: number, after: string): string[] {
    return this.db!.prepare("SELECT path FROM sizes INDEXED BY sizes_parent WHERE parent = ? AND (?2 IS NULL OR dev = ?2) AND seen_at <> ? AND path > ? ORDER BY path LIMIT 256").all(p, dev, stamp, after).map((r) => r.path as string);
  }
  private put(n: Row) {
    this.q.put.run(n.path, n.parent, n.ino, n.dev, n.mtime_ms, n.scanned_at, n.seen_at, n.ver, ...METRICS.map((m) => n.own[m]), ...METRICS.map((m) => n.tot[m]));
  }
  private delTree(p: string) {
    this.q.delTree.run(p, ...below(p));
    this.q.delDirty.run(p, ...below(p)); // a folder that is gone is not dirty
    this.db!.prepare("DELETE FROM mountpoints WHERE path = ? OR (path > ? AND path < ?)").run(p, ...below(p));
    this.db!.prepare("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)").run(p, ...below(p));
  }
  /** Add `d` to the stored ancestors within the owning mount. Btrfs subvolumes can use different device numbers. */
  private addToAncestors(p: string, d: Sums, dev: number, mount?: string, subvolumes = false) {
    const anc: string[] = [];
    for (let a = parentOf(p); a && (!mount || atOrBelow(a, mount)); a = parentOf(a)) {
      const row = this.getInline(a);
      if (!row) continue;
      if (!subvolumes && row.dev !== dev) break;
      anc.push(a);
    }
    if (!anc.length) return;
    this.db!
      .prepare(`UPDATE sizes SET ${METRICS.map((m) => `tot_${m} = tot_${m} + ${Math.trunc(d[m])}`).join(", ")} WHERE path IN (${anc.map(() => "?").join(",")})`)
      .run(...anc);
  }

  /**
   * Walk `virtual`, reusing stored folders (see the rules above) unless `fresh`, and store the result.
   * Memory follows the depth of the tree, never its width: the walk keeps one frame per level (the folder and a cursor: an
   * open directory read 64 names at a time, or a page of stored child rows), enters a child folder as soon as it is found,
   * and finishes a folder once its children are (its totals are then final): it is written and forgotten. Neither the names
   * of a folder, nor its pending sibling folders, nor its stored children are ever held in full. Rows go to the store
   * bottom-up in chunks (one transaction each, yielding between them); the start folder and the ancestors go in the last one.
   * A walk that fails after rows were written marks the subtree stale so the next scan re-reads it (parents above would
   * otherwise keep totals from before).
   */
  private async walk(virtual: string, real: string, st: Stats, ctl: JobCtl, mode: { fresh: boolean; /** when the scan (job) began: rows written since are its own and are kept when it runs again after a restart, whatever their age (a rescan keeps only those) */ since?: number; /** the scan lock this walk runs under: scans of folders below it go beside it (see `lock`) */ held?: Held; automatic?: AutomaticScan; policy?: FillMountPolicy; changedMounts?: ReadonlySet<string> }): Promise<Walk> {
    /** the generation it reads and writes, taken before anything it decides: after a move to another one it writes nothing more (its rows were checked against the old file) */
    let deadline = performance.now() + Math.min(this.o.walkTimeoutMs ?? 30 * 60_000, mode.automatic?.run?.budgetMs ?? Infinity);
    const initialMounts = mode.policy ?? mode.automatic?.policy;
    const resume = mode.automatic?.run?.resume;
    const layout = resume && initialMounts?.layout(virtual, !!mode.automatic);
    if (resume) {
      resume.mountRetry = false;
      if (resume.layout !== layout) {
        resume.stamps = [];
        resume.layout = layout;
      }
    }
    const sw = this.switches;
    await this.reopen();
    if (!(await this.mayScan()) || sw !== this.switches) throw new FsError(503, "another process holds the size store writer lease");
    // A job resumed long after it began (the agent was down for days) does not keep its own rows on that ground: changes made while nothing
    // watched could be in them. Then only the usual age and watcher checks apply.
    const since = mode.since !== undefined && Date.now() - mode.since < RESUME_MAX_MS ? mode.since : undefined;
    const dev = Number(st.dev);
    // A walk of a whole tree (not the watcher's re-read of one changed folder) begins at a barrier: every dirty mark and stale mark written before it is
    // committed and visible to the reads below, so what the walk clears at its end is only what it could see. (Marks of other processes are not merged
    // in here: only the writer writes them, and `acquired` loaded those of the writer before.)
    await this.barrier();
    if (sw !== this.switches) throw new FsError(503, "the size store moved to a new file; the scan is started again");
    /** the lease this walk writes under: rows get it as `ver`, even if a missed heartbeat clears `epoch` meanwhile */
    const epoch = this.epoch;
    // after every mark (few): rows this walk writes must count as fresh, even when a mark was made in this millisecond
    const now = this.nextAt();
    const ready0 = this.ready();
    const auto = mode.automatic;
    const coverageKey = auto?.skipCurrent ? this.coverageKey(virtual, auto) : undefined;
    const coverage = coverageKey && !mode.changedMounts && !resume?.mountRetry
      ? await this.coverage(virtual, coverageKey) : undefined;
    /** the lease moved on under this walk: nothing more can be written, the walk ends */
    let fenced = false;
    let walkStarted = false;
    let walkClosed = false;
    let startMarks = [...this.marks];
    let incomplete = false;
    const skip = (p: string, blocksValidation = true) => {
      incomplete ||= blocksValidation;
      if (startMarks.length) startMarks = startMarks.filter(([m]) => !(m === p || above(m, p) || above(p, m)));
    };
    /** dirty folders re-read by this walk (path, mark time seen): cleared when it ends cleanly */
    const seenDirty: [string, number][] = [];
    /** a stored folder was reused on the age rule alone, not because the watcher kept it current: the walk cannot vouch for the tree */
    let untrusted = false;
    /** a folder past DU_MAX_DEPTH was counted, not entered: marks below it were not looked at */
    let tooDeep = false;
    const stamp = (this.stamp = Math.max(now, this.stamp + 1));
    // Automatic scans stream directory entries without read-ahead. Keep at
    // most one smaller row batch live, including the writer's message copy.
    const chunk = this.o.commitChunk ?? (auto ? PAGE * 4 : COMMIT_CHUNK);
    let seen = 0;
    let bytes = 0;
    let read = 0;
    let root: Node | undefined;
    let buf: Node[] = [];
    let written = false;
    let dirty = false;
    /** commits sent to the writer and not yet answered; it runs them in order, so the walk need not wait for each one */
    const inflight: Promise<void>[] = [];
    const drain = async () => {
      while (inflight.length) await inflight.shift();
    };
    const frames: Frame[] = [];
    this.lastWalkFrames = 0;
    /** rows kept for `tree` while the database is unusable (bounded) */
    const rows = new Map<string, Row>();
    const timedOut = () => new FsError(504, WALK_TIMEOUT_MESSAGE);
    const interrupted = () => {
      if (ctl.signal.aborted) throw new FsError(400, "canceled");
      if (fenced) throw new FsError(503, "lost the size store writer lease");
    };
    const canceled = () => {
      interrupted();
      if (performance.now() >= deadline) throw timedOut();
    };

    let batchWork = 0;
    let batchStart = performance.now();
    const checkpoint = async (work = 1) => {
      batchWork += work;
      const elapsed = performance.now() - batchStart;
      if (batchWork < 128 && elapsed < 2) return;
      canceled();
      const pausedAt = performance.now();
      // Target 10 ms of active background work per second. Check between
      // small batches and keep the existing bound after a slow I/O operation.
      if (this.o.cpuShare !== 0) {
        await sleepMs(Math.min(2000, Math.max(50, elapsed * 99)), ctl.signal);
        this.fillPacedMs += performance.now() - pausedAt;
      }
      interrupted();
      while (mode.automatic?.foregroundRunning()) {
        await sleepMs(100, ctl.signal);
        interrupted();
      }
      batchStart = performance.now();
      deadline += batchStart - pausedAt;
      batchWork = 0;
    };
    let mountPolicy = initialMounts;
    let initialLayout = layout;
    let mountRefreshAt = -Infinity;
    const mountCheckStarted = performance.now();
    const knownDevices = new Map<string | undefined, Set<number>>([[initialMounts?.identity(virtual), new Set([dev])]]);
    const periodicRefreshMs = mode.automatic ? 10_000 : 1000;
    const refreshMounts = async (reason: "periodic" | "device" | "finish") => {
      if (!initialMounts) return;
      const at = performance.now();
      if (reason === "periodic" && (at - mountRefreshAt < periodicRefreshMs
        || at - mountCheckStarted < 1000)) return;
      if (reason === "device" && at - mountRefreshAt < 1000) return;
      const current = await mountPolicy!.refresh().catch(() => undefined);
      mountRefreshAt = performance.now();
      if (!current) {
        if (initialMounts.mountpoint(virtual) || [...initialMounts.points].some((p) => atOrBelow(p, virtual))) {
          throw new MountLayoutChanged(undefined, [virtual]);
        }
        return;
      }
      if (current !== mountPolicy) {
        initialLayout ??= initialMounts.layout(virtual, !!mode.automatic);
        if (current.layout(virtual, !!mode.automatic) !== initialLayout) {
          // The layout can affect completed folders as well as cursors and entries still in the queue.
          // Restart the walk at its root so no aggregate from the previous layout reaches the store.
          const changed = new Set([...initialMounts.points, ...current.points]);
          const affected = current.identity(virtual) !== initialMounts.identity(virtual)
            ? [virtual]
            : [...changed].filter((p) => atOrBelow(p, virtual) && initialMounts.identity(p) !== current.identity(p));
          throw new MountLayoutChanged(current, affected);
        }
        if (current.points !== mountPolicy!.points) mountPolicy = current;
      }
    };
    const boundary = (p: string) => {
      if (mode.automatic) return mode.automatic.denied(p) || mountPolicy!.boundary(p);
      return mountPolicy?.points.has(p) && (mode.changedMounts?.has(p) || mountPolicy.sameSubvolumeMount(p, p)
        || mountPolicy.sameSubvolumeMount(parentOf(p), parentOf(p)));
    };
    const sameSubvolumeMount = (parent: string, child: string) =>
      !!mountPolicy?.sameSubvolumeMount(parent, child);
    const confirmDevice = async (child: string, device: number) => {
      const id = mountPolicy!.identity(child);
      const devices = knownDevices.get(id);
      if (!devices?.has(device) && mountPolicy!.device(child) !== device) {
        await refreshMounts("device");
        if (devices) devices.add(device);
        else knownDevices.set(id, new Set([device]));
      }
    };

    let lastFlush = Date.now();
    const flushMs = this.o.flushMs ?? FLUSH_MS;
    /** time to write what is finished (and the partial totals of the open folders) although the chunk is not full: a slow disk still shows progress, a kill loses little */
    const due = () => buf.length >= chunk || Date.now() - lastFlush >= flushMs;
    /** The folders the walk is in, with what they have counted so far (rows of `partial`); none once the start folder is done. */
    const spine = (last: Node | null): (string | number)[][] | undefined => {
      if (last && !last.up) return undefined;
      const at = Date.now();
      return frames.map(({ node: n }) => {
        const t = n.ownIn ? n.tot : { ...n.tot };
        if (!n.ownIn) addTo(t, n.own);
        return [n.path, n.parent, n.dev, virtual, at, ...METRICS.map((m) => t[m])];
      });
    };
    const mount = initialMounts?.mountpoint(virtual);
    const subvolumes = sameSubvolumeMount(virtual, virtual);
    const flush = async (last: Node | null, afterTimeout = false) => {
      if (last) await drain();
      if (afterTimeout) interrupted();
      else canceled();
      const part = buf;
      buf = [];
      lastFlush = Date.now();
      if (this.db) {
        if (this.file === ":memory:") this.safe(() => this.commitInline(last, part, virtual, spine(last), mount, subvolumes, !!mode.automatic), false);
        else {
          // a file-backed store writes on the worker thread: the main thread only reads, so a stalled disk cannot hold the event loop
          const items = part.map((n) =>
            n.touch
              ? { path: n.path, dev: n.dev, touch: n.seen_at }
              : { path: n.path, dev: mode.automatic || subvolumes ? null : n.dev, purge: n.purge ? n.seen_at : null, mounts: n.reused ? undefined : (n.mnts ?? []), row: rowValues(n) },
          );
          const t0 = performance.now();
          const first = !walkStarted;
          walkStarted = true;
          if (sw !== this.switches) fenced = true;
          else inflight.push(
            this.send({ op: "commit", items, last: last ? { path: last.path, dev: last.dev, tot: last.tot, mount, subvolumes } : null, walkStart: first ? { path: virtual, started: now } : undefined, walkEnd: last && !last.up ? virtual : undefined, spine: spine(last) }).then(
              () => {
                if (last && !last.up) walkClosed = true;
                if (performance.now() - t0 > SLOW_SEND_MS) slowLog("size-commit", performance.now() - t0, virtual);
              },
              (e) => {
                if (this.isBusy(e)) dirty = true; // not stored: the subtree is marked stale at the end
                if (this.isFenced(e)) fenced = true;
                this.failed(e);
              },
            ),
          );
          const w0 = performance.now();
          if (last || auto) await drain();
          else if (inflight.length >= COMMITS_IN_FLIGHT) await inflight.shift();
          if (performance.now() - w0 > SLOW_SEND_MS) slowLog("size-flush-wait", performance.now() - w0, virtual);
        }
        written = true;
      }
      if (!this.db) for (const n of part) if (!n.touch && (rows.size < Math.min(this.o.maxEntries, FALLBACK_ROWS) || n === last)) rows.set(n.path, { path: n.path, parent: n.parent, ino: n.ino, dev: n.dev, mtime_ms: n.mtime_ms, scanned_at: n.scanned_at, seen_at: n.seen_at, ver: n.ver, own: n.own, tot: n.tot });
    };

    /**
     * Read-ahead: a walk of many small folders would otherwise wait for the disk twice per folder (read, then stat) one folder after
     * the other. Folders we are about to enter get their names read and their children stat-ed now, a few at a time, so the walk's
     * own calls find them in the kernel's cache. Dropped when the line is long; results are never kept, so memory stays flat.
     */
    /** first pages of stored children read ahead, taken (once) by the walk when it reaches the folder; cleared when it grows past a bound */
    const firstPages = new Map<string, Promise<Row[] | null>>();
    const ahead = (v: string, r: string, stored: Row | null | undefined) => {
      if (mode.automatic || this.io.queued >= AHEAD_QUEUE) return;
      const row = mode.fresh ? undefined : stored;
      if (row && row.own.dirs - row.own.mounts === 0) return; // reused leaf: nothing under it is stat-ed
      void this.io(async () => {
        let kids: Row[] | null = null;
        if (row) {
          // the walk reads these children's first page itself a moment later: share the read
          if (firstPages.has(v) || firstPages.size >= AHEAD_QUEUE) return;
          const p = this.kidPage(v, row.dev, "");
          firstPages.set(v, p);
          kids = await p;
        }
        const names = kids?.length ? kids.map((k) => path.posix.basename(k.path)) : await firstNames(r, AHEAD_NAMES);
        await Promise.all(names.filter((n) => !boundary(virtualJoin(v, n))).map((n) => fs.lstat(path.join(r, n)).catch(() => undefined)));
      }).catch(() => undefined);
    };

    // Scans of folders below this walk (see `lock` with `nest`) make claims on it. The walk keeps to them: it never enters a claimed folder while its scan
    // runs, and a scan that came after the walk passed its folder gives its change in the totals to the folder above.
    const nest = mode.held?.scan ? mode.held : undefined;
    /** the folder being opened (not in `frames` yet) */
    let opening: string | null = null;
    /** the walk waits to go into `opening` for an answer (see `answerHold`): it does not count as being in it */
    let holding = false;
    /** ends the hold: a scan lock of the folder waits for the walk to leave it (the answer for that folder, if any, may be of that scan, which would wait for the answer's end) */
    let stopHold: (() => void) | undefined;
    const leavers: { p: string; probe?: boolean; res: () => void }[] = [];
    // (a walk that is held for an answer is not in the folder for the answer's own lock, only: a scan lock of that folder still waits for the walk to leave it)
    const inside = (p: string, probe = false) => (opening !== null && !(probe && holding) && atOrBelow(opening, p)) || frames.some((f) => atOrBelow(f.node.path, p));
    const notifyLeavers = () => {
      for (let i = leavers.length - 1; i >= 0; i--) {
        if (inside(leavers[i]!.p, leavers[i]!.probe)) continue;
        leavers[i]!.res();
        leavers.splice(i, 1);
      }
    };
    /** waits for `p`, or ends with an error when the walk is canceled */
    const until = (p: Promise<void>) =>
      new Promise<void>((res, rej) => {
        canceled();
        const cleanup = () => {
          clearTimeout(timer);
          ctl.signal.removeEventListener("abort", off);
        };
        const off = () => {
          cleanup();
          rej(new FsError(400, "canceled"));
        };
        const timer = setTimeout(() => { cleanup(); rej(timedOut()); }, Math.ceil(deadline - performance.now()));
        ctl.signal.addEventListener("abort", off, { once: true });
        void p.then(() => { cleanup(); res(); });
      });
    /** the walk opens (or skips, too deep) `c`: a scan that claimed a folder at or below `c`, and came before this, is ahead of the walk, which reads its rows */
    const reach = (c: string) => {
      if (!nest) return;
      for (const r of nest.claims) if (!r.reached && atOrBelow(r.path, c) && (r.at === null || above(r.at.path, c))) r.reached = true;
    };
    /** a claim of the walk's folder `n` that the walk has to take into `n` before it ends (the scan came after the walk passed its folder) */
    const owed = (n: Node) => nest?.claims.find((r) => r.at === n && !r.reached && !r.taken);
    /** a claim is over for the walk: it has taken the change, or has opened the claimed folder (the scan has ended) */
    const retire = (r: Claim) => {
      const i = nest!.claims.indexOf(r);
      if (i >= 0) nest!.claims.splice(i, 1);
    };
    /** folders below DU_MAX_DEPTH that were counted and not entered: a scan below one is not in this walk's totals either (bounded: past it, the walk does not trust a correction) */
    const cuts: string[] = [];
    let cutsFull = false;
    /** takes the change of one claim into `n`, once its scan has ended */
    const take = async (r: Claim, n: Node) => {
      r.taken = true;
      await until(r.done);
      retire(r);
      // Only the folder the walk has open is marked, never the whole walk: the next scan reads that folder again and reuses the rest.
      if (cutsFull) return void this.markStale(n.path); // too many cuts to tell whether this scan is below one
      if (cuts.some((c) => atOrBelow(r.path, c))) return; // never part of this walk
      // not passed, but unreached: the folder is gone (or no longer a folder here) since the walk listed its parent, so the walk never counted it: nothing to add
      const here = await fs.lstat(resolveRead(this.o.root, r.path).real).then((x) => x.isDirectory() && (Number(x.dev) === dev || sameSubvolumeMount(virtual, r.path)), () => false);
      if (!here || r.unknown) return void this.markStale(n.path); // (or the change of the scan could not be measured)
      if (r.delta) addTo(n.tot, r.delta);
      // the scan rewrote the rows of its folder with its own stamp: the purge of its parent (this walk's `n`) must not drop them
      if (parentOf(r.path) === n.path) buf.push({ path: r.path, parent: n.path, ino: 0, dev, mtime_ms: 0, scanned_at: 0, seen_at: stamp, ver: 0, own: zero(), tot: zero(), reused: true, touch: true });
    };

    /** `n` has all its children: its totals are final. Store it and roll it into its parent. */
    const finish = async (n: Node) => {
      canceled();
      const up = n.up;
      if (!up) {
        await drain();
        await refreshMounts("finish");
      }
      // A reused parent never purges children. It needs their totals, but no
      // new seen_at. A re-read parent must still stamp every surviving child.
      if (!up || !n.previous || METRICS.some((m) => n.previous![m] !== n.tot[m])) buf.push(n);
      else if (up.purge) {
        n.touch = true;
        buf.push(n);
      }
      if (up) addTo(up.tot, n.tot);
      else root = n;
      if (!up || due()) {
        await flush(up ? null : n);
        if (up) await tick();
      }
    };

    /** Cursor over a folder read from disk: up to BATCH entries are lstat-ed at a time, files are tallied at once, child folders are handed out one by one. */
    const readFrame = (node: Node, src: { next(): Promise<string | null>; close(): Promise<void> }, vpath: string, rpath: string): Frame => {
      let batch: Child[] = [];
      let i = 0;
      let ended = false;
      let closed = false;
      const getMany = (ps: string[]) => this.getMany(ps);
      const close = async () => {
        if (closed) return;
        closed = true;
        await src.close();
      };
      const end = async () => {
        ended = true;
        addTo(node.tot, node.own);
        node.ownIn = true;
        await close();
      };
      return {
        node,
        close,
        async next() {
          while (i >= batch.length) {
            if (ended) return null;
            canceled();
            // each entry is lstat-ed as soon as it is read, so the read that finds the end and the close overlap with the lstats
            const pend: Promise<{ n: string; r: string; s: Stats } | { error: unknown } | null>[] = [];
            const stat1 = async (n: string) => {
              const v = virtualJoin(vpath, n);
              if (isReservedName(n)) {
                skip(v, false);
                return null;
              }
              const r = path.join(rpath, n);
              if (boundary(v)) {
                skip(v);
                node.own.dirs++;
                node.own.mounts++;
                buf.push({ ...node, path: v, seen_at: stamp, reused: true, touch: true });
                if (mountPolicy?.points.has(v) && (node.mnts ??= []).length < MOUNTS_PER_DIR) {
                  node.mnts.push([v, mountPolicy.device(v) ?? 0]);
                }
                return null;
              }
              try {
                return { n, r, s: await fs.lstat(r) };
              } catch (e) {
                if (mode.automatic && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
                skip(v);
                node.purge = false;
                node.own.errors++;
                return null;
              }
            };
            let eof = false;
            try {
              const limit = mode.automatic ? 16 : BATCH;
              for (let e; pend.length < limit && (e = await src.next()) !== null; ) pend.push(stat1(e).catch((error) => ({ error })));
              eof = pend.length < limit;
            } catch (e) {
              if (mode.automatic) {
                await Promise.allSettled(pend);
                throw e;
              }
              skip(vpath);
              node.purge = false;
              node.own.errors++;
              eof = true;
            }
            const closing = eof ? close() : undefined;
            const got = await Promise.all(pend);
            await closing;
            await refreshMounts("periodic");
            batch = [];
            i = 0;
            for (const g of got) {
              if (!g) continue;
              if ("error" in g) throw g.error;
              seen++;
              const disk = Number(g.s.blocks) * 512;
              if (g.s.isDirectory()) {
                node.own.dirs++;
                const v = virtualJoin(vpath, g.n);
                if (boundary(v) || (Number(g.s.dev) !== node.dev && !sameSubvolumeMount(vpath, v))) {
                  skip(v);
                  // a mount point: another filesystem, like du -x neither entered nor counted (not even its root folder); remembered to be listed on its own
                  node.own.mounts++;
                  if (subvolumes) buf.push({ ...node, path: v, seen_at: stamp, reused: true, touch: true });
                  if ((node.mnts ??= []).length < MOUNTS_PER_DIR) node.mnts.push([v, Number(g.s.dev)]);
                } else {
                  node.own.disk += disk;
                  batch.push({ virtual: v, real: g.r, s: g.s });
                }
              } else {
                countEntry(node.own, g.s);
                if (g.s.isFile()) bytes += Number(g.s.size);
              }
            }
            if (batch.length) {
              const rows = await getMany(batch.map((b) => b.virtual));
              for (const b of batch) b.stored = rows.get(b.virtual) ?? null;
            }
            for (const b of batch) ahead(b.virtual, b.real, b.stored);
            ctl.progress.entries = seen;
            ctl.progress.bytes = bytes;
            if (eof) await end(); // after the tally: the folder's totals are final
            if (due()) await flush(null);
            if (mode.automatic) await checkpoint(pend.length);
            await tick();
          }
          return batch[i++]!;
        },
      };
    };

    /** Cursor over the stored child rows of an unchanged folder, a page at a time; each child is lstat-ed again as it is handed out. */
    const storedFrame = (node: Node, rpath: string, first?: { page: Row[]; ks: (Stats | null)[]; complete: boolean }): Frame => {
      // the first pages (up to CACHED rows) were lstat-ed by the reuse check a moment ago: their stats are taken as they are, later pages are lstat-ed when handed out
      let page: Row[] = first?.page ?? [];
      let stats = first?.ks;
      let at = 0;
      let after = page.length ? page[page.length - 1]!.path : "";
      let done = node.own.dirs - node.own.mounts === 0 || (!!first && first.complete); // no stored children, or the cached pages were all of them
      const fetch = (a: string) => this.kidPage(node.path, node.dev, a);
      const want = node.own.dirs - node.own.mounts;
      let handed = 0;
      /** the end of the children: rows the store did not give (a busy read) are errors, and the subtree is marked stale */
      const end = () => {
        if (handed < want) {
          node.tot.errors += want - handed;
          dirty = true;
        }
        return null;
      };
      return {
        node,
        close: async () => undefined,
        async next() {
          for (;;) {
            if (at >= page.length) {
              if (done) return end();
              canceled();
              page = (await fetch(after)) ?? [];
              at = 0;
              if (page.length < PAGE) done = true;
              if (!page.length) return end();
              after = page[page.length - 1]!.path;
              // the whole page at once: one lstat after the other would make the walk wait for the disk once per child
              stats = await Promise.all(page.map((k) => boundary(k.path) ? null : fs.lstat(path.join(rpath, path.posix.basename(k.path))).catch(() => null)));
              page.forEach((k, j) => stats![j] && ahead(k.path, path.join(rpath, path.posix.basename(k.path)), k));
            }
            const k = page[at++]!;
            handed++;
            const real = path.join(rpath, path.posix.basename(k.path));
            const s = stats![at - 1];
            if (s?.isDirectory() && Number(s.dev) === node.dev && !boundary(k.path)) return { virtual: k.path, real, s, stored: k };
            skip(k.path);
            // gone since the check: counted as an unreadable folder, and the next scan re-reads this one
            node.own.errors++;
            node.tot.errors++;
          }
        },
      };
    };

    /** Decide reuse or re-read for one folder; null when it is finished already (a folder that cannot be read). */
    const open = async (t: Child & { root: boolean; up?: Node }): Promise<Frame | null> => {
      canceled();
      ctl.progress.current = t.virtual;
      if (nest) {
        reach(t.virtual);
        // Until no scan of this folder is left to wait for: a scan of the same folder that came while the walk was held for an answer waits for the walk to leave (it is
        // not granted beside the walk), but one that was granted before the hold began may have made a claim meanwhile.
        let again = false;
        for (let claimed = nest.claims.filter((r) => r.path === t.virtual); claimed.length; claimed = nest.claims.filter((r) => r.path === t.virtual)) {
          for (const r of claimed) {
            await until(r.done);
            retire(r);
          }
          // A du answer for this folder that waits for the scan is answered before the walk goes in again (the walk is not "in" the folder meanwhile, for the answer's lock).
          if (!leavers.some((l) => !l.probe && atOrBelow(t.virtual, l.p))) {
            holding = true;
            notifyLeavers();
            try {
              await Promise.race([this.answerHold(t.virtual, virtual, ctl.signal), new Promise<void>((res) => (stopHold = res))]);
            } finally {
              holding = false;
              stopHold = undefined;
            }
          }
          again = true;
          reach(t.virtual);
        }
        if (again) {
          // The scan wrote new rows for this folder: what was read before the wait is old.
          t = { ...t, stored: undefined };
          firstPages.delete(t.virtual);
        }
      }
      const s = t.s;
      const ino = Number(s.ino);
      const stored = t.stored === undefined ? await this.getWithKids(t.virtual) : t.stored ?? undefined;
      const expectedKids = stored ? stored.own.dirs - stored.own.mounts : 0;
      const marked = this.markAt(t.virtual);
      // The watcher keeps a folder current only if its row was written by this lease after the watcher was ready. Others are reused on their age as before
      // (a plain du stays cheap), but a walk that reused one cannot vouch for the tree when it ends.
      const watchedTrust = !!stored && stored.ver > 0 && stored.scanned_at >= this.ready() && this.covers(t.virtual);
      if (stored?.dirty !== undefined && seenDirty.length < DIRTY_SEEN_MAX) seenDirty.push([t.virtual, stored.dirty]);
      // The mount's previous scan may now have one dirty branch. Skip whole
      // clean branches, including their directory enumeration and stat calls.
      if (!t.root && coverage && stored && stored.dirty === undefined && stored.ver > 0
        && stored.scanned_at > 0 && !stored.tot.errors && !stored.tot.mounts
        && stored.ino === ino && stored.dev === Number(s.dev) && stored.mtime_ms === s.mtimeMs
        && await this.coveredBranch(t.virtual, coverage)) {
        seen += stored.tot.files + stored.tot.dirs + stored.tot.symlinks + stored.tot.other;
        bytes += stored.tot.bytes;
        ctl.progress.entries = seen;
        ctl.progress.bytes = bytes;
        await finish({ ...stored, seen_at: stamp, up: t.up, reused: true, touch: true, ownIn: true });
        return null;
      }
      if (!t.root && stored && resume?.stamps.includes(stored.scanned_at)
        && stored.ver === epoch && stored.dirty === undefined && stored.tot.errors === 0 && stored.tot.mounts === 0
        && stored.ino === ino && stored.dev === Number(s.dev) && stored.mtime_ms === s.mtimeMs
        && !this.markedSince(t.virtual, stored.scanned_at)) {
        const dirtyBelow = await this.read("resumeDirty", "SELECT 1 FROM dirty WHERE path > ? AND path < ? LIMIT 1", [...below(t.virtual)], null);
        if (dirtyBelow?.length === 0) {
          untrusted ||= !watchedTrust;
          seen += stored.tot.files + stored.tot.dirs + stored.tot.symlinks + stored.tot.other;
          bytes += stored.tot.bytes;
          ctl.progress.entries = seen;
          ctl.progress.bytes = bytes;
          await finish({ ...stored, seen_at: stamp, up: t.up, reused: true, touch: true, ownIn: true });
          return null;
        }
      }
      let reusable = !mode.automatic && (!mode.fresh || (!!stored && stored.scanned_at >= (since ?? Infinity))) && !!stored && stored.ino === ino && stored.dev === Number(s.dev) && stored.mtime_ms === s.mtimeMs && stored.own.mounts === 0 && stored.own.errors === 0 && stored.scanned_at > 0 && stored.dirty === undefined && stored.scanned_at > marked && (watchedTrust || now - stored.scanned_at < this.o.ttlMs || stored.scanned_at >= (since ?? Infinity)) && (expectedKids > 0 || !stored.hasKids);
      let first: { page: Row[]; ks: (Stats | null)[]; complete: boolean } | undefined;
      if (reusable) {
        // every stored child folder must still be a folder on this device, otherwise this folder's counts are stale
        let total = 0;
        for (let after = "", more = stored!.own.dirs - stored!.own.mounts > 0; reusable && more; ) {
          canceled();
          const early = after === "" ? firstPages.get(t.virtual) : undefined;
          firstPages.delete(t.virtual);
          const page = (early && (await early)) || (await this.kidPage(t.virtual, Number(s.dev), after));
          if (!page) {
            reusable = false; // could not read the stored children: re-read the folder
            break;
          }
          more = page.length === PAGE;
          if (page.length) after = page[page.length - 1]!.path;
          const ks = await Promise.all(page.map((k) => boundary(k.path) ? null : fs.lstat(path.join(t.real, path.posix.basename(k.path))).catch(() => null)));
          reusable = ks.every((k, i) => k && k.isDirectory() && Number(k.dev) === Number(s.dev) && !boundary(page[i]!.path));
          if (reusable) page.forEach((k) => ahead(k.path, path.join(t.real, path.posix.basename(k.path)), k));
          first ??= { page: [], ks: [], complete: false };
          if (first.page.length < CACHED) {
            first.page.push(...page);
            first.ks.push(...ks);
          }
          first.complete = !more && first.page.length === total + page.length; // every row so far was kept
          total += page.length;
        }
        reusable &&= total === expectedKids;
      }
      if (reusable) {
        if (!watchedTrust) untrusted = true;
        const node: Node = { ...stored!, previous: stored!.tot, tot: { ...stored!.own }, seen_at: stamp, reused: true, up: t.up, ownIn: true };
        seen += node.own.files + node.own.symlinks + node.own.other + node.own.dirs;
        bytes += node.own.bytes;
        ctl.progress.entries = seen;
        ctl.progress.bytes = bytes;
        return storedFrame(node, t.real, first);
      }
      if (t.up && Number(s.dev) !== t.up.dev) await confirmDevice(t.virtual, Number(s.dev));
      // (a folder that is read again, not one that is reused with the same rows: only that can change what an answer for it has read)
      if (nest) this.noteOpen(t.virtual);
      const node: Node = { path: t.virtual, parent: parentOf(t.virtual), ino, dev: Number(s.dev), mtime_ms: s.mtimeMs, scanned_at: now, seen_at: stamp, ver: epoch, own: zero(), tot: zero(), reused: false, up: t.up };
      read++;
      node.purge = !!mode.automatic || !!stored?.hasKids || !stored || stored.dev !== node.dev; // no stored row: children may still be stored (a scan of a child alone)
      let src: { next(): Promise<string | null>; close(): Promise<void> };
      try {
        // a folder whose own size says it is small is read at once (one call instead of open, read, read, close); only big ones are streamed
        // shortcut: a size of 0 (CIFS, FUSE) says nothing and is streamed; overlayfs reports the upper layer's size, so automatic walks cap at 32 KiB
        const readdirCap = mode.automatic ? Math.min(32_768, this.o.streamAbove ?? STREAM_ABOVE) : (this.o.streamAbove ?? STREAM_ABOVE);
        if (s.size > 0 && s.size <= readdirCap) {
          const names = (await fs.readdir(t.real)) as string[];
          let i = 0;
          src = { next: async () => names[i++] ?? null, close: async () => undefined };
        } else {
          const dir = await fs.opendir(t.real, { bufferSize: 64 });
          src = { next: async () => (await dir.read())?.name ?? null, close: () => dir.close().catch(() => undefined) };
        }
      } catch (e) {
        if (mode.automatic) throw e;
        skip(t.virtual);
        node.purge = false;
        node.own.errors++;
        node.tot = { ...node.own };
        // A scan went beside this walk in a folder below this one that cannot be read: its rows are not this walk's to drop (the purge of this folder would delete them while the scan
        // writes them). The walk waits for the scan and keeps the rows, and this folder is marked stale: the next scan reads it.
        const under = nest?.claims.filter((r) => above(t.virtual, r.path)) ?? [];
        if (under.length) {
          for (const r of under) await until(r.done);
          node.purge = false;
          this.markStale(t.virtual);
        }
        await finish(node);
        return null;
      }
      return readFrame(node, src, t.virtual, t.real);
    };

    /** `open`, and the frame is pushed before the folder counts as left (a scan below it waits while the walk is in it) */
    const openIn = async (t: Child & { root: boolean; up?: Node }) => {
      opening = t.virtual;
      try {
        const f = await open(t);
        if (f) frames.push(f);
        return f;
      } finally {
        opening = null;
        notifyLeavers();
      }
    };
    if (nest) {
      nest.walk = {
        dev,
        inside,
        nodes: () => frames.map((f) => f.node),
        sync: async () => {
          if (buf.length) await flush(null);
          await drain();
        },
        leave: (p, probe) => {
          if (!inside(p, probe)) return Promise.resolve();
          if (!probe) stopHold?.();
          return new Promise<void>((res) => leavers.push({ p, probe, res }));
        },
      };
      nest.phase = "walking";
    }
    try {
      canceled();
      await openIn({ virtual, real, root: true, s: st });
      let steps = 0;
      while (frames.length) {
        canceled();
        await refreshMounts("periodic");
        if (mode.automatic) await checkpoint();
        // the kernel's dentry and inode cache of what was stat-ed must not fill the cgroup (see memcg.ts); close to the limit the walk waits for the reclaim
        // (at most RELIEF_PAUSES short pauses per step; a cgroup that stays tight starts the shared back-off in memcg.ts, so the walks do not charge memory at every step)
        if (++steps > RELIEF_AFTER_STEPS) for (let n = 0; n < RELIEF_PAUSES && relief(); n++) await new Promise((r) => setTimeout(r, 25));
        // a container at its CPU limit is stopped by the kernel as a whole, /healthz with it: the walk leaves headroom (see cpu-pace.ts)
        const nap = this.pace();
        if (nap) await sleepMs(nap);
        const f = frames[frames.length - 1]!;
        const c = await f.next();
        if (c) {
          if (frames.length >= DU_MAX_DEPTH) {
            // too deep to enter: counted, not walked. A reused node's stored `own` must not carry it (it would pile up on every scan; the folder is read again anyway as the child has no row)
            if (!f.node.reused) f.node.own.errors++;
            f.node.tot.errors++;
            tooDeep = true;
            reach(c.virtual);
            if (cuts.length < 1000) cuts.push(c.virtual);
            else cutsFull = true;
            continue;
          }
          await openIn({ ...c, root: false, up: f.node });
          this.lastWalkFrames = Math.max(this.lastWalkFrames, frames.length);
        } else {
          await f.close();
          // the folder stays in `frames` while it waits for the scans that came after the walk passed their folders; checked and left in one step
          for (let r = owed(f.node); r; r = owed(f.node)) await take(r, f.node);
          canceled();
          frames.pop();
          await finish(f.node);
          notifyLeavers();
        }
      }
    } catch (e) {
      const mountFailure = e instanceof MountLayoutChanged ? e : undefined;
      const resumable = resume && !dirty && !fenced && (mountFailure?.policy
        || (e instanceof FsError && e.status === 504));
      if (resumable && !mountFailure && !root && buf.length) await flush(null, true).catch(() => undefined);
      await drain();
      if ((written || resume?.stamps.length) && !fenced && mountFailure?.affected.length) {
        const stamps = JSON.stringify([now, ...(resume?.stamps ?? [])]);
        const affected = mountFailure.affected.map((p) => {
          const ancestors = [p];
          for (let a = p; a !== virtual; ) {
            a = parentOf(a);
            ancestors.push(a);
          }
          return [...below(p), JSON.stringify(ancestors), stamps];
        });
        const where = "(path > ? AND path < ? OR path IN (SELECT value FROM json_each(?))) AND scanned_at IN (SELECT value FROM json_each(?))";
        // Drop checkpoints and mount records from the previous layout, including totals above the new mount.
        if (!(await this.txn([
          { sql: `DELETE FROM mountpoints WHERE parent IN (SELECT path FROM sizes WHERE ${where})`, rows: affected },
          { sql: `DELETE FROM sizes WHERE ${where}`, rows: affected },
        ]))) dirty = true;
      }
      if (written) {
        const keep = resumable && !dirty && !fenced ? (resume.stamps[0] ?? now) : since;
        this.markStale(virtual, keep !== undefined ? keep - 1 : Math.max(Date.now(), now));
      }
      if (resume) {
        resume.mountRetry = !!mountFailure;
        if (resumable && !dirty && !fenced) {
          if (mountFailure?.policy) resume.layout = mountFailure.policy.layout(virtual, true);
          if (written) {
            if (resume.stamps.length === 32) resume.stamps.shift();
            resume.stamps.push(now);
          }
        } else resume.stamps = [];
      }
      if (walkStarted && !fenced) await this.write("DELETE FROM walking WHERE path = ?", [virtual]); // marked stale above
      // (awaited: the caller reads right after the error, and a `partial` row still there would show counts of a walk that stopped; `write` never rejects)
      if (written && !fenced) await this.write("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)", [virtual, ...below(virtual)]); // counts of a walk that stopped
      throw e;
    } finally {
      if (nest) {
        // (a scan that comes now waits for the lock to be let go)
        nest.phase = "finishing";
        for (const l of leavers.splice(0)) l.res();
      }
      for (const f of frames) await f.close();
    }
    await drain();
    // the root commit failed (busy): its `walking` row is still there, and the tree is marked stale below
    if (walkStarted && !walkClosed && !fenced && this.db) {
      void this.write("DELETE FROM walking WHERE path = ?", [virtual]);
      void this.write("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)", [virtual, ...below(virtual)]); // else nothing would ever clear them
    }
    // the store moved to a new generation under the walk: its result is answered, nothing of it is written there (its reuse decisions read the old file)
    if (sw !== this.switches) fenced = true;
    if (sw !== this.switches) {
      /* nothing to write */
    } else if (dirty && this.db) this.markStale(virtual, Math.max(this.nextAt(), now));
    else if (this.db) {
      // The walk ended cleanly: every row is committed. What it re-read is no longer dirty (only the mark it saw: a newer one stays); marks it
      // knew about at the start and that are older than it are spent; and if the watcher kept the whole tree current throughout, it is vouched for.
      const parts: { sql: string; rows: (string | number)[][] }[] = [];
      if (seenDirty.length) parts.push({ sql: "DELETE FROM dirty WHERE path = ? AND at = ?", rows: seenDirty });
      const [lo, hi] = below(virtual);
      const spent = tooDeep ? [] : startMarks.filter(([m, at]) => (m === virtual || (m > lo && m < hi)) && at < now && this.marks.get(m) === at);
      for (const [m] of spent) this.marks.delete(m);
      if (spent.length) parts.push({ sql: "DELETE FROM stale_trees WHERE path = ? AND at = ?", rows: spent });
      // (a lease lost and taken again under the walk: others wrote meanwhile, what the walk read may be older than that)
      const vouch = !untrusted && !tooDeep && !incomplete && ready0 <= now && this.ready() === ready0 && this.covers(virtual) && this.epoch === epoch;
      // A nested scan cannot prune marks for the outer fill's buffered rows.
      if (virtual === "/" || !this.recoveringUnderFill()) parts.push({ sql: ORPHAN_DIRTY, rows: [[]] });
      if (coverageKey && !tooDeep && !untrusted && !root!.tot.errors && this.covers(virtual, false)
          && ready0 <= now && this.ready() === ready0 && this.epoch === epoch && (walkClosed || this.file === ":memory:")) {
        parts.push({ sql: "INSERT OR REPLACE INTO mount_coverage(path, layout, started, epoch) VALUES (?, ?, ?, ?)",
          rows: [[virtual, coverageKey, now, epoch]] });
      }
      if (vouch) {
        this.maxValidated = Math.max(this.maxValidated, now);
        parts.push({ sql: "DELETE FROM validated WHERE path > ? AND path < ? AND started < ?", rows: [[lo, hi, now]] }, { sql: "INSERT INTO validated (path, started, epoch) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO UPDATE SET epoch = CASE WHEN ?2 >= started THEN ?3 ELSE epoch END, started = MAX(started, ?2)", rows: [[virtual, now, epoch]] });
      }
      if (parts.length) await this.txn(parts);
    }
    if (resume) resume.stamps = [];
    if (!this.db) this.keep(rows);
    return { root: root!, read, untrusted: untrusted && this.covers(virtual), stored: !!this.db && !fenced && !dirty && sw === this.switches && (this.file === ":memory:" || walkClosed) };
  }

  /** The writer worker's `commit` (WRITER_WORKER) for a store that has no file: one transaction. `last` = the start folder, whose change is added to the ancestors. */
  private commitInline(last: Row | null, part: Node[], walk: string, spine?: (string | number)[][], mount?: string, subvolumes = false, automatic = false, removed: string[] = []): boolean {
    const db = this.db!;
    db.exec("BEGIN");
    try {
      const between = (sql: string, p: string) => db.prepare(sql).run(p, ...below(p));
      const old = last ? this.getInline(last.path) : undefined;
      for (const path of removed) this.delTree(path);
      for (const n of part) {
        if (n.touch) {
          this.q.touch.run(n.seen_at, n.path);
          continue;
        }
        if (n.purge) {
          // drop the stored child folders this walk did not see (same as the worker's `purge`)
          for (let after = "", r = this.kidStale(n.path, automatic || subvolumes ? null : n.dev, n.seen_at, after); r.length; r = this.kidStale(n.path, automatic || subvolumes ? null : n.dev, n.seen_at, after)) {
            for (const k of r) this.delTree(k);
            after = r[r.length - 1]!;
          }
        }
        this.put(n);
        if (!n.reused) {
          db.prepare("DELETE FROM mountpoints WHERE parent = ?").run(n.path);
          for (const [p, d] of n.mnts ?? []) db.prepare("INSERT OR REPLACE INTO mountpoints (path, parent, dev) VALUES (?, ?, ?)").run(p, n.path, d);
        }
        db.prepare("DELETE FROM partial WHERE path = ?").run(n.path);
      }
      for (const row of spine ?? []) db.prepare(PUT_PARTIAL).run(...row);
      if (last && old) {
        const d = { ...last.tot };
        addTo(d, old.tot, -1);
        this.addToAncestors(last.path, d, last.dev, mount, subvolumes);
      }
      if (last && !(last as Node).up) between("DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)", walk);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return true;
  }

  private keep(nodes: Map<string, Row>) {
    this.walks.push(nodes);
    // bounded by rows in total, oldest first; the newest walk is always kept
    let rows = 0;
    for (const w of this.walks) rows += w.size;
    while (this.walks.length > 1 && rows > Math.min(this.o.maxEntries, FALLBACK_ROWS)) rows -= this.walks.shift()!.size;
  }

  /** Validations and rows older than this are not believed: the watcher became ready then, the store was last unusable then. */
  private ready(): number {
    return Math.max(this.watchedSince(), this.floor);
  }

  /**
   * Set by the agent: the oldest writer epoch whose validations this process's watcher may vouch for. A run that continues a predecessor that ended clean has the
   * predecessor's value; any other run has none (null: its own first epoch), so a validation refused once is never counted again further down the chain.
   */
  chainMin: () => number | null = () => null;

  /** Set by the agent when a change watcher is running: true when it keeps the stored sizes of `virtual` current. */
  covers: (virtual: string, nested?: boolean) => boolean = () => false;
  /** Rows older than this were not watched all their life (the watcher started later): they keep the TTL rule. */
  watchedSince: () => number = () => Infinity;
  onStaleCachedSize?: (paths: ReadonlyMap<string, RepairEvidence>) => void;

  missedCoverage(virtual: string, scannedAt: number): boolean {
    const since = this.ready();
    return Number.isFinite(since) && this.covers(virtual, false) && scannedAt < since;
  }

  /** false once the database is unusable: nothing is cached any more */
  get persistent(): boolean {
    return this.db !== null;
  }

  private result(n: Pick<Row, "path" | "tot">): SizeResult {
    const t = n.tot;
    return { path: n.path, files: t.files, dirs: t.dirs, symlinks: t.symlinks, other: t.other, bytes: t.bytes, diskBytes: t.disk, truncated: false, mountsSkipped: t.mounts, errors: t.errors };
  }

  private coverageKey(p: string, auto: AutomaticScan) {
    return createHash("sha256").update(JSON.stringify([auto.policy.layout(p, true), auto.scanDeny])).digest("hex");
  }

  private async coverage(p: string, layout: string) {
    if (!this.isWriter || !Number.isFinite(this.ready()) || !this.covers(p, false)) return;
    const row = (await this.read("mountCoverage",
      "SELECT started FROM mount_coverage WHERE path = ? AND layout = ? AND epoch >= ? AND started >= ?",
      [p, layout, this.chainMin() ?? this.firstEpoch, this.ready()], null))?.[0];
    if (row) return Number(row.started);
  }

  /** Called under the scan lock. Its own lock does not count as a change.
   * A failed read, broken continuity or pending change always forces a walk. */
  private async coveredBranch(p: string, started: number) {
    const clean = () => this.isWriter && started >= this.ready() && this.covers(p, false)
      && this.quiet(p) && !this.markedSince(p, started)
      && ![...this.taken].some(v => atOrBelow(p, v) || atOrBelow(v, p));
    if (!clean()) return false;
    const chain: string[] = [];
    for (let a = p; a; a = parentOf(a)) chain.push(a);
    const cond = "(path IN (SELECT value FROM json_each(?)) OR (path > ? AND path < ?))";
    const params = [JSON.stringify(chain), ...below(p)];
    const changes = await this.read("mountChanges", `
      SELECT 1 FROM dirty WHERE ${cond}
      UNION ALL SELECT 1 FROM pending WHERE (${PENDING_LIVE} OR taker IS NOT NULL) AND ${cond}
      UNION ALL SELECT 1 FROM walking WHERE ${cond} AND epoch <> ?
      LIMIT 1`, [...params, ...params, ...params, this.epoch], null);
    return changes?.length === 0 && clean();
  }

  /** `du` of one folder through the store. A single file is answered directly and not stored. */
  async scan(virtual: string, ctl: JobCtl = noCtl(), fresh = false, release?: () => void): Promise<SizeResult> {
    return (await this.scanRead(virtual, ctl, fresh, release)).res;
  }

  /**
   * Like `scan`, also telling how many folders were read from disk (0 = answered from the store, only validated).
   * `release` is a lock from `lock(virtual)` the caller already holds; it is released when the scan ends.
   * `after` runs once the scan is stored, still under the lock, so it never sees a half-written scan.
   */
  async scanRead<T = undefined>(virtual: string, ctl: JobCtl = noCtl(), fresh: boolean | number = false, release?: () => void, after?: () => Promise<T>, /** when the scan's job began (see `walk`) */ since?: number, automatic?: AutomaticScan): Promise<{ res: SizeResult; read: number; untrusted: boolean; extra?: T }> {
    release ??= await this.lock(resolveRead(this.o.root, virtual).virtual, undefined, false, { nest: true, automatic: !!automatic });
    const held = this.entries.get(release);
    /** the change this scan makes to its folder's totals, for the walk above it (null = not known) */
    let delta: Sums | null = null;
    const r0 = automatic ? virtual : resolveRead(this.o.root, virtual).virtual;
    try {
      let autoStat: Stats | undefined;
      if (automatic) {
        await this.tail;
        const prev = await this.get(virtual);
        const unchanged = () => ({ res: this.result(prev ?? { path: virtual, tot: zero() }), read: 0, untrusted: true });
        if (!(await automatic.needed()) || automatic.denied(virtual)) return unchanged();
        autoStat = await fillDirectory(this.o.root, virtual, automatic.policy);
        if (!autoStat) return unchanged();
        if (automatic.skipCurrent && !automatic.run?.resume.mountRetry && prev && prev.scanned_at && prev.scanned_at >= (automatic.coverageStart ?? 0) && prev.dirty === undefined
          && prev.dev === autoStat.dev && prev.ino === autoStat.ino && prev.mtime_ms === autoStat.mtimeMs
          && !prev.tot.errors && !this.missedCoverage(virtual, prev.scanned_at)) {
          const started = await this.coverage(virtual, this.coverageKey(virtual, automatic));
          if (started && await this.coveredBranch(virtual, started)) {
            const current = await automatic.policy.refresh();
            if (current && current.layout(virtual, true) === automatic.policy.layout(virtual, true)
                && this.quiet(virtual) && !this.markedSince(virtual, started)) return unchanged();
          }
        }
      }
      const r = automatic ? { virtual, real: path.join(this.o.root, virtual) } : resolveRead(this.o.root, virtual);
      let st: Stats;
      try {
        st = autoStat ?? await fs.stat(r.real);
      } catch (e) {
        // The start folder is gone: its rows (and its share of the parent) are trimmed after this lock is released,
        // never while holding it, because that takes another lock and a job slot must not wait on one.
        release();
        if ((e as NodeJS.ErrnoException).code === "ENOENT") {
          // never queue for the parent's lock (it can be "/"): a waiting lock blocks every walk asked after it. A busy parent gets a stale mark instead.
          void this.applyChanged(r.virtual, undefined, { wait: false }).then(
            (done) => {
              if (!done) this.markStale(parentOf(r.virtual) || r.virtual);
            },
            () => undefined,
          );
        }
        throw e;
      }
      let policy = automatic?.policy ?? await this.o.mountPolicy?.();
      for (const c of held?.mine ?? []) {
        if (c.holder.walk && c.holder.walk.dev !== Number(st.dev)
          && !policy?.sameSubvolumeMount(c.holder.path, r.virtual)) c.settle(null);
      }
      if (!st.isDirectory()) return { res: { path: r.virtual, files: 1, dirs: 0, symlinks: 0, other: 0, bytes: st.size, diskBytes: Number(st.blocks) * 512, truncated: false, mountsSkipped: 0, errors: 0 }, read: 0, untrusted: false };
      await this.tail;
      // The previous scan is the expected total (progress and ETA); read before the walk replaces it.
      const prev = await this.get(r.virtual);
      if (prev && !ctl.progress.totalEntries) {
        ctl.progress.totalEntries = prev.tot.files + prev.tot.dirs + prev.tot.symlinks + prev.tot.other;
        ctl.progress.totalBytes = prev.tot.bytes;
      }
      let changedMounts: ReadonlySet<string> | undefined;
      for (let attempt = 0; ; attempt++) {
        let w: Walk;
        try {
          w = await this.walk(r.virtual, r.real, st, ctl, { fresh: !!fresh || attempt > 0, since: attempt ? undefined : typeof fresh === "number" ? fresh : since, held, automatic, policy, changedMounts });
        } catch (e) {
          if (!(e instanceof MountLayoutChanged) || !e.policy || automatic?.run || attempt > 0) throw e;
          policy = e.policy;
          changedMounts = new Set(e.affected);
          if (automatic && (!policy.eligible(r.virtual) || policy.identity(r.virtual) !== automatic.policy.identity(r.virtual))) throw e;
          const current = automatic ? await fillDirectory(this.o.root, r.virtual, policy) : await fs.stat(r.real);
          if (!current?.isDirectory()) throw e;
          st = current;
          continue;
        }
        return { res: this.result(w.root), read: w.read, untrusted: w.untrusted, ...(after ? { extra: await after() } : {}) };
      }
    } finally {
      if (held) {
        // Scans of folders below this one that went beside it end first (small and bounded): a walk that fails or is canceled never lets another in while one still writes.
        await Promise.all(held.claims.map((c) => c.done));
        // the walk above this scan goes on into its folder now, with the change this scan made
        // The change is what the store's row of this folder went through since the lock was granted: that is what reached the ancestors' stored rows, whether this scan
        // ended, failed or was canceled (its commits are all written when the walk returns or throws), and with it the changes of the scans below this one.
        let unknown = false;
        const before = held.prev;
        if (held.mine.length && before === "unknown") unknown = true;
        else if (held.mine.length && before && before !== "unknown") {
          const k = await this.tail.then(() => this.getKnown(r0)).catch(() => null);
          if (!k?.row) unknown = true; // (a row that was there and is gone, or a failed read)
          else {
            delta = zero();
            addTo(delta, k.row.tot);
            addTo(delta, before.tot, -1);
          }
        }
        for (const c of held.mine) c.settle(delta, unknown);
      }
      release();
    }
  }

  /**
   * Only read the direct entries of a changed folder. Reuse the totals of its
   * existing children, without touching their rows. A small insertion (including
   * a moved-in directory) may bring up to one stat batch of new entries with it.
   * Leave larger or ambiguous changes for an on-demand scan. Nothing is committed
   * until the whole patch and the mount layout have been checked.
   */
  private async readEntries(p: string, st: Stats, policy: FillMountPolicy | undefined, ctl: JobCtl, valid: () => boolean, limitOwn: number): Promise<EntryPatch | false> {
    const epoch = this.epoch;
    const stamp = this.stamp = Math.max(this.nextAt(), this.stamp + 1);
    const pending = [{ path: p, st, parent: undefined as Node | undefined }];
    const patch: Node[] = [];
    const removed: string[] = [];
    let budget = BATCH;
    for (let i = 0; i < pending.length; i++) {
      const { path: v, st: s, parent } = pending[i]!;
      if (ctl.signal.aborted || !valid() || !s.isDirectory() || (parent && policy?.boundary(v))) return false;
      const real = resolveRead(this.o.root, v);
      if (real.virtual !== v) return false;
      const limit = parent ? budget : limitOwn;
      const names = await firstNames(real.real, limit + 1, s.size, this.o.streamAbove ?? STREAM_ABOVE);
      if (names.length > limit) return false;
      if (parent) budget -= names.length;
      const node: Node = { path: v, parent: parentOf(v), ino: Number(s.ino), dev: Number(s.dev), mtime_ms: s.mtimeMs,
        scanned_at: stamp, seen_at: stamp, ver: epoch, reused: false, own: zero(), tot: zero(), up: parent };
      patch.push(node);
      const kids = await this.read("watchChildren", SQL.watchChildren, [v, "", CACHED + 1], null);
      if (!kids || kids.length > CACHED) return false;
      const prior = new Map(kids.map(r => [String(r.path), this.toRow(r)]));
      const isMountPoint = (key: string) => !!policy?.points.has(key);
      const vEligible = !!policy && policy.eligible(v);
      const isAutoBoundary = (key: string) => vEligible && !policy!.points.has(key) && policy!.boundary(key);
      const recordMount = (key: string, dev: number) => {
        node.own.dirs++;
        node.own.mounts++;
        prior.delete(key);
        if ((node.mnts ??= []).length < MOUNTS_PER_DIR) node.mnts.push([key, dev]);
      };
      for (let j = 0; j < names.length; j += BATCH) {
        const part = names.slice(j, j + BATCH).filter(n => !isReservedName(n));
        const toStat: { n: string; key: string }[] = [];
        for (const n of part) {
          const key = virtualJoin(v, n);
          if (isMountPoint(key)) {
            recordMount(key, policy!.device(key) ?? 0);
            continue;
          }
          if (isAutoBoundary(key) && !prior.has(key)) {
            node.own.dirs++;
            node.own.mounts++;
            continue;
          }
          toStat.push({ n, key });
        }
        const stats = await Promise.all(toStat.map(({ n }) => fs.lstat(path.join(real.real, n)).catch((e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return null;
          throw e;
        })));
        for (const [k, child] of stats.entries()) {
          if (!child) continue;
          const key = toStat[k]!.key;
          if (!child.isDirectory()) {
            countEntry(node.own, child);
            continue;
          }
          if (Number(child.dev) !== node.dev && !policy?.sameSubvolumeMount(v, key)) {
            recordMount(key, Number(child.dev));
            continue;
          }
          node.own.disk += Number(child.blocks) * 512;
          node.own.dirs++;
          const cached = prior.get(key);
          prior.delete(key);
          if (cached && cached.scanned_at > 0 && cached.dirty === undefined && cached.tot.errors === 0
              && !this.markedSince(key, cached.scanned_at)
              && cached.ino === Number(child.ino) && cached.dev === Number(child.dev) && cached.mtime_ms === child.mtimeMs) {
            addTo(node.tot, cached.tot);
          } else {
            if (cached && (cached.scanned_at === 0 || cached.dirty !== undefined || cached.tot.errors > 0 || this.markedSince(key, cached.scanned_at))) return false;
            if (--budget < 0) return false;
            pending.push({ path: key, st: child, parent: node });
          }
        }
      }
      for (const [key, row] of prior) {
        if (isMountPoint(key) || (row.dev !== node.dev && !policy?.sameSubvolumeMount(v, key))) continue;
        removed.push(key);
      }
      addTo(node.tot, node.own);
    }
    patch.reverse();
    for (const n of patch) if (n.up) addTo(n.up.tot, n.tot);
    return { patch, removed, last: patch.at(-1)!, mount: policy?.mountpoint(p), subvolumes: policy?.sameSubvolumeMount(p, p) };
  }

  /** Only disjoint trees can share this snapshot. Children must commit before
   * reading their ancestors, which reuse the committed child totals. */
  private async commitEntries(parts: EntryPatch[], policy: FillMountPolicy | undefined, valid: () => boolean) {
    if (!parts.length || !valid()) return [];
    const current = await policy?.refresh();
    if (current && this.watchPolicy === policy) this.watchPolicy = current;
    if (!valid() || !this.isWriter) return [];
    const ready = current === policy ? parts : parts.filter(({ last }) =>
      current?.layout(last.path, false) === policy?.layout(last.path, false));
    if (!ready.length) return [];
    if (this.file === ":memory:") {
      for (const { last, patch, mount, subvolumes, removed } of ready)
        this.commitInline(last, patch, last.path, undefined, mount, subvolumes, false, removed);
    } else {
      await this.send({ op: "commit", parents: ready.map(({ last, patch, mount, subvolumes, removed }) => ({
        removed, items: patch.map(n => ({ path: n.path, row: rowValues(n), mounts: n.mnts ?? [] })),
        last: { path: last.path, dev: last.dev, tot: last.tot, mount, subvolumes },
      })) });
    }
    return ready.map(({ last }) => last.path);
  }

  private async refreshEntries(p: string, st: Stats, policy: FillMountPolicy | undefined, ctl: JobCtl, valid: () => boolean) {
    const epoch = this.epoch, generation = this.switches;
    const part = await this.readEntries(p, st, policy, ctl, valid, CACHED);
    return !!part && (await this.commitEntries([part], policy,
      () => valid() && generation === this.switches && epoch === this.epoch)).length > 0;
  }

  /**
   * Reconcile one bounded watcher take. A directory removal reports both the
   * directory and its parent. Re-read the parent once for all vanished siblings.
   * File-only leaves need neither a subtree walk nor a transaction per path.
   * Return lock conflicts separately. Unresolved changes need a dirty mark, never an unbounded walk.
   */
  async applyBatch(paths: string[], stopping: () => boolean) {
    const done = new Set<string>(), busy = new Set<string>();
    const result = { done, busy };
    if (!this.isWriter || stopping()) return result;
    const epoch = this.epoch;
    const generation = this.switches;
    const valid = () => !stopping() && this.epoch === epoch && generation === this.switches;
    const locks = new Map<string, () => void>();
    try {
      // Take the same non-waiting locks as applyChanged, sharing one lock for
      // siblings and any descendants. A conflicting foreground scan always wins.
      const targets: string[] = [];
      for (const p of [...new Set(paths)].sort((a, b) => a.length - b.length)) {
        const parent = parentOf(p) || p;
        let covered = false;
        for (let a = parent; a; a = parentOf(a)) if (locks.has(a)) { covered = true; break; }
        if (!covered) {
          const release = this.tryLock(parent);
          if (!release) { busy.add(p); continue; }
          locks.set(parent, release);
        }
        targets.push(p);
      }
      if (!targets.length) return result;
      await this.tail;
      const known = await this.getMany([...new Set(targets.flatMap((p) => [p, parentOf(p)]))]);
      if (!valid()) return result;
      // Read the table when any target or parent is tracked in SQLite (policy is only
      // consulted for tracked entries). Reuse parsed indexes when raw bytes are unchanged.
      const policy = known.size
        ? (this.watchPolicy = this.watchPolicy ? await this.watchPolicy.refresh() : await this.o.mountPolicy?.())
        : this.watchPolicy;
      if (known.size && this.o.mountPolicy && !policy) return result;
      const now = this.stamp = this.nextAt();
      const parents = new Map<string, string[]>();
      const leaves: { row: Row; delta: number[] }[] = [];
      const staleRoots: string[] = [];
      const coveredByStale: string[] = [];
      await Promise.all(targets.map((p) => this.io(async () => {
        if (!valid()) return;
        const before = known.get(p);
        const parent = parentOf(p);
        if (!before && !known.has(parent)) {
          if (staleRoots.some((r) => atOrBelow(p, r))) {
            coveredByStale.push(p);
            return;
          }
          const belowRows = await this.read("below", "SELECT 1 FROM sizes WHERE path > ? AND path < ? LIMIT 1", [...below(p)], null);
          if (belowRows === null || belowRows.length) staleRoots.push(p);
          else done.add(p);
          return;
        }
        const r = resolveRead(this.o.root, p);
        if (r.virtual !== p) return; // alias: do not write under the wrong lock
        const st = await fs.lstat(r.real).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== "ENOENT") throw e;
          return null;
        });
        if ((!st || !before) && known.has(parent)) {
          const list = parents.get(parent) ?? [];
          list.push(p);
          parents.set(parent, list);
          return;
        }
        if (before && st?.isDirectory() && (before.hasKids || before.tot.mounts || this.file === ":memory:")) {
          if (!parents.has(p)) parents.set(p, []);
          return;
        }
        if (!before || !st?.isDirectory() || before.dirty !== undefined
            || before.tot.mounts || before.tot.errors || before.dev !== Number(st.dev)
            || before.ino !== Number(st.ino) || st.size <= 0 || st.size > (this.o.streamAbove ?? STREAM_ABOVE)) return;
        // Bound work per slot. Large or ambiguous changes stay dirty for a scan.
        const names = await firstNames(r.real, BATCH + 1, st.size, this.o.streamAbove ?? STREAM_ABOVE);
        if (names.length > BATCH) return;
        const own = zero();
        for (const name of names) {
          if (isReservedName(name)) continue;
          const s = await fs.lstat(path.join(r.real, name)).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return null;
            throw e;
          });
          if (!s) continue;
          if (s.isDirectory()) {
            if (!parents.has(p)) parents.set(p, []);
            return;
          }
          countEntry(own, s);
        }
        const row: Row = { ...before, own, tot: own, mtime_ms: st.mtimeMs, seen_at: now, scanned_at: now, ver: epoch };
        leaves.push({ row, delta: METRICS.map((m) => own[m] - before.tot[m]) });
      }).catch(() => { /* leave it unconfirmed */ })));
      if (staleRoots.length && valid()) {
        if (!(await this.markTrees(staleRoots))) {
          for (const p of staleRoots) this.markStale(p);
        }
        for (const p of staleRoots) done.add(p);
        for (const p of coveredByStale) done.add(p);
      }
      if (leaves.length && valid()) {
        const current = await policy?.refresh();
        if (current) this.watchPolicy = current;
        const items = leaves.filter(({ row }) => !parents.has(row.path) && (current === policy ||
          current?.layout(row.path, false) === policy?.layout(row.path, false))).map(({ row, delta }) => ({
          path: row.path, dev: row.dev, mount: policy?.mountpoint(row.path),
          subvolumes: policy?.sameSubvolumeMount(row.path, row.path), delta, row: rowValues(row),
        }));
        if (items.length && valid()) {
          await this.send({ op: "commit", leaves: true, items });
          for (const item of items) done.add(item.path);
        }
      }
      const requested = new Set(targets);
      // Group by dependency, not path length. Most takes need just one
      // mount recheck and one fenced transaction for all changed parents.
      const levels: string[][] = [];
      const height = new Map<string, number>();
      for (const p of [...parents.keys()].sort((a, b) => b.length - a.length)) {
        const level = height.get(p) ?? 0;
        (levels[level] ??= []).push(p);
        for (let a = parentOf(p); a; a = parentOf(a)) if (parents.has(a)) {
          height.set(a, Math.max(height.get(a) ?? 0, level + 1));
          break;
        }
      }
      for (const level of levels) {
        const parts: EntryPatch[] = [];
        for (const p of level) {
          if (!valid()) break;
          try {
            const r = resolveRead(this.o.root, p);
            if (r.virtual !== p) continue;
            const st = await fs.lstat(r.real);
            if (!st.isDirectory()) continue;
            const part = await this.readEntries(p, st, policy, noCtl(), valid, BATCH);
            if (part) parts.push(part);
          } catch (e) {
            if (this.isFenced(e) || this.isBusy(e)) throw e;
            // Only this path stays unconfirmed.
          }
        }
        for (const p of await this.commitEntries(parts, policy, valid)) {
          if (requested.has(p)) done.add(p);
          for (const child of parents.get(p)!) done.add(child);
        }
      }
    } catch (e) {
      if (this.isFenced(e) || this.isBusy(e)) this.failed(e);
      // Uncommitted paths stay in the taken set for durable invalidation.
    } finally {
      for (const release of locks.values()) release();
    }
    return result;
  }

  /**
   * Re-read one folder after a change inside it (for the file watcher): own stats are recomputed, new
   * child folders are walked, vanished ones are dropped with their subtrees, and the difference is added to
   * every ancestor. Other stored child folders are trusted. An unknown folder re-reads its parent when that is stored.
   */
  async applyChanged(virtual: string, ctl: JobCtl = noCtl(), opts?: { wait?: boolean }): Promise<boolean> {
    const wait = opts?.wait !== false;
    let v = resolveRead(this.o.root, virtual).virtual;
    // `wait: false` (the watcher): a busy lock takes nothing and changes nothing, the caller records the folder as dirty. It never queues, so it never blocks the walks after it.
    let release: (() => void) | null = wait ? await this.lock(parentOf(v) || v) : this.tryLock(parentOf(v) || v);
    if (!release) return false;
    try {
      const known = await this.has(v);
      if (known === null) {
        this.markStale(parentOf(v) || v); // busy: the event must not be lost, the next scan re-reads
        return true;
      }
      if (!known) {
        const p = parentOf(v);
        const pk = p ? await this.has(p) : false;
        if (pk === null) {
          this.markStale(p);
          return true;
        }
        if (!pk) {
          // neither it nor its parent is stored, but rows below it may be (a folder validated alone): those are no longer vouched for
          if ((await this.read("below", "SELECT 1 FROM sizes WHERE path > ? AND path < ? LIMIT 1", [...below(v)], null))?.length) this.markStale(v);
          return true;
        }
        v = p;
      }
      // a folder that is gone re-reads its parent: climb one level at a time, taking the lock of the level we climb to
      for (let up = await this.changed(v, ctl); up; up = await this.changed(v, ctl)) {
        release();
        release = null;
        v = up;
        const next: (() => void) | null = wait ? await this.lock(parentOf(v) || v) : this.tryLock(parentOf(v) || v);
        if (!next) {
          // the level above is busy: record it durably (the next walk that reaches it re-reads it), the event is not lost
          if (!(await this.markDirty([v]))) this.markStale(v);
          return true;
        }
        release = next;
      }
      return true;
    } finally {
      release?.();
    }
  }

  /** One write statement: on the worker for a file-backed store (one writer connection, never the main thread), else inline. */
  private write(sql: string, params: (string | number)[]): Promise<void> {
    return (this.tail = this.write1(sql, params));
  }
  private async write1(sql: string, params: (string | number)[]): Promise<void> {
    if (!this.db) return;
    if (this.file === ":memory:") return this.safe(() => void this.db!.prepare(sql).run(...params), undefined);
    if (!(await this.canWrite())) return;
    try {
      await this.send({ op: "exec", sql, params });
    } catch (e) {
      this.failed(e);
    }
  }

  /**
   * The watcher lost events for `virtual` and below: nothing there is known to be current since `at`, the next walk re-reads it and
   * `freshTree` refuses it until a walk that began later ended cleanly.
   * One mark row, not a rewrite of the subtree: O(1) whatever the tree holds. Rows written afterwards by a walk that began before the
   * mark count as stale too (their `scanned_at` is the walk's start). `at` is later than every mark known, so a clock that stepped back
   * cannot make a new mark look older than a persisted one.
   */
  markStale(virtual: string, at = this.nextAt()): void {
    if (!this.db || this.markAt(virtual) >= at) return;
    at = Math.max(at, (this.marks.get(virtual) ?? -1) + 1); // as the stored row does (MARK_SQL): a mark written again is later than the one before
    this.marks.set(virtual, at);
    let rows = [[virtual, at]];
    let parts: { sql: string; rows: (string | number)[][] }[] = [{ sql: MARK_SQL, rows }];
    if (this.marks.size > MARKS_MAX) {
      // too many to keep apart: one mark on "/" as new as the newest, replaced in one transaction
      const top = Math.max(...this.marks.values());
      this.marks.clear();
      this.marks.set("/", top);
      this.unsaved.clear();
      rows = [["/", top]];
      parts = [{ sql: "DELETE FROM stale_trees WHERE path <> '/'", rows: [[]] }, { sql: MARK_SQL, rows }];
    }
    // not the writer (yet): remembered, written by `acquired`
    if (this.file !== ":memory:" && !this.isWriter) {
      for (const [p, a] of rows) this.unsaved.set(p as string, Math.max(this.unsaved.get(p as string) ?? 0, a as number));
      return;
    }
    this.markWrite((this.tail = this.txn(parts).then(() => undefined)));
  }

  /** One fenced checkpoint per window, regardless of how many trees were hot.
   * Publish the in-memory marks before yielding so a concurrent read sees them. */
  async markTrees(roots: string[]): Promise<boolean> {
    if (!this.isWriter) return false;
    const at = this.nextAt();
    for (const p of roots) this.marks.set(p, at);
    const compact = this.marks.size > MARKS_MAX;
    if (compact) {
      this.marks.clear();
      this.marks.set("/", at);
      roots = ["/"];
    }
    const result = this.txn([
      ...(compact ? [{ sql: "DELETE FROM stale_trees WHERE path <> '/'", rows: [[]] }] : []),
      { sql: MARK_SQL, rows: roots.map(p => [p, at]) },
    ]);
    this.markWrite((this.tail = result.then(() => undefined)));
    return result;
  }

  /** Has a stale mark been made on `p`, above it or below it, at or after `t`? (An overflow or a helper exit leaves only marks: the pending rows it dropped are gone.) */
  markedSince(p: string, t: number): boolean {
    const [lo, hi] = below(p);
    for (const [m, at] of this.marks) if (at >= t && (m === p || p.startsWith(m === "/" ? "/" : m + "/") || (m > lo && m < hi))) return true;
    return false;
  }

  /** Newest mark on `p` or a folder above it (0 = none). */
  private markAt(p: string): number {
    if (!this.marks.size) return 0;
    let m = 0;
    for (let a = p; a; a = parentOf(a)) m = Math.max(m, this.marks.get(a) ?? 0);
    return m;
  }
  private nextAt(): number {
    let m = 0;
    for (const v of this.marks.values()) m = Math.max(m, v);
    return Math.max(Date.now(), m + 1, this.maxValidated + 1, this.stamp + 1);
  }

  /** Marks the previous writer wrote (the file is shared): merged in, never lowered. False when they could not be read. */
  private async refreshMarks(): Promise<boolean> {
    const m = await this.read("marks", "SELECT path, at FROM stale_trees", [], null);
    const v = await this.read("maxValidated", "SELECT MAX(started) m FROM validated", [], null);
    if (!m || !v) return false;
    for (const r of m) this.marks.set(r.path as string, Math.max(this.marks.get(r.path as string) ?? 0, Number(r.at)));
    if (v[0]?.m != null) this.maxValidated = Math.max(this.maxValidated, Number(v[0].m));
    return true;
  }

  /** Statements of one transaction, each run for every row of its list: on the writer worker for a file-backed store, else inline. False when the store is unusable. */
  private async txn(parts: { sql: string; rows: (string | number)[][] }[]): Promise<boolean> {
    if (!this.db) return false;
    if (this.file === ":memory:") {
      return this.safe(() => {
        this.db!.exec("BEGIN");
        try {
          for (const part of parts) {
            const st = this.db!.prepare(part.sql);
            for (const r of part.rows) st.run(...r);
          }
          this.db!.exec("COMMIT");
        } catch (e) {
          this.db!.exec("ROLLBACK");
          throw e;
        }
        return true;
      }, false);
    }
    if (!(await this.canWrite())) return false;
    try {
      await this.send({ op: "tx", parts });
      return true;
    } catch (e) {
      this.failed(e);
      return false;
    }
  }

  /** Every write queued before this call has been committed when it returns (the writer runs requests in order). */
  private async barrier(): Promise<void> {
    if (this.db && this.file !== ":memory:" && (await this.canWrite())) await this.post({ op: "exec", sql: "SELECT 1", params: [] }, false).catch((e) => this.failed(e));
  }

  /**
   * These folders changed and could not be applied one by one: their rows may be out of date. One transaction: the dirty mark of each stored folder
   * (or, for a folder with no row, of its stored parent), so a failure leaves nothing half done. `touch` is more of the same statements to run in it.
   * A dirty folder is never reused by a walk and never vouched for by `freshTree`; the walk that re-reads it and ends cleanly clears the mark.
   */
  async markDirty(paths: string[], also: { sql: string; rows: (string | number)[][] }[] = []): Promise<boolean> {
    const at = Date.now();
    // An automatic scan can have walked a folder whose row is still in its
    // uncommitted batch. Mark both the folder and its parent so the outdated
    // row cannot be reused or vouched for once committed; root commit prunes orphans.
    if (this.recoveringUnderFill()) {
      const targets = new Set<string>();
      for (const p of paths) {
        targets.add(p);
        targets.add(parentOf(p) || "/");
      }
      return this.txn([
        {
          sql: "INSERT INTO dirty(path, at) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, excluded.at)",
          rows: [...targets].map((p) => [p, at]),
        },
        ...also,
      ]);
    }
    return this.txn([{ sql: DIRTY_SQL, rows: paths.map((p) => [p, parentOf(p) || "/", at]) }, ...also]);
  }

  /** Many rows of one statement in one transaction: on the writer worker for a file-backed store, else inline. False when the store is unusable. */
  private async writeMany(sql: string, rows: (string | number)[][]): Promise<boolean> {
    if (!this.db) return false;
    if (this.file === ":memory:") {
      return this.safe(() => {
        const st = this.db!.prepare(sql);
        this.db!.exec("BEGIN");
        try {
          for (const r of rows) st.run(...r);
          this.db!.exec("COMMIT");
        } catch (e) {
          this.db!.exec("ROLLBACK");
          throw e;
        }
        return true;
      }, false);
    }
    if (!(await this.canWrite())) return false;
    try {
      await this.send({ op: "many", sql, rows });
      return true;
    } catch (e) {
      this.failed(e);
      return false;
    }
  }

  /**
   * Remember changed folders for the watcher (fanwatch.ts) on disk instead of in memory. A folder already waiting keeps its earlier
   * due time; a `modify` event is held back until `modifyMs` after the folder's last run. False when the store is unusable.
   */
  async notePending(items: { path: string; dueAt: number; modify: boolean }[], modifyMs: number): Promise<boolean> {
    if (!items.length) return true;
    // Mix modify and settle entries in one fenced transaction. Avoid updating
    // the due index at all if the existing entry will already run sooner.
    const due = "CASE WHEN ?3 = 0 THEN ?2 ELSE MAX(?2, COALESCE(last_run, 0) + ?3) END";
    return this.writeMany(
      `INSERT INTO pending(path, due_at) VALUES (?1, ?2)
       ON CONFLICT(path) DO UPDATE SET due_at = ${due} WHERE due_at > ${due}`,
      items.map((i) => [i.path, i.dueAt, i.modify ? modifyMs : 0]),
    );
  }

  private lastPrune = 0;
  /** Once over the bound, finish even when only a short tail remains. */
  private collapsingPending = false;
  /**
   * Up to `limit` folders whose due time has come, oldest first; they are marked run at `now` and not returned again until noted again.
   * A stale or oversized backlog becomes durable dirty marks instead. Inspect
   * only the leading due index entries, even for a multi-million row store.
   */
  async takeDue(now: number, limit: number, t: TakeOptions): Promise<string[] | null> {
    if (!this.db || !(await this.canWrite())) return [];
    const far = now + t.modifyMs + t.settleMs;
    const col = async (sql: string, ...a: number[]) => (await this.read("pending", sql, a, null))?.map((r) => r.path as string);
    if (t.adaptive && this.watchBlocker() && !this.recoveringUnderFill()) {
      t.wakeAt?.(now);
      return [];
    }
    if (t.adaptive && this.collapsingPending) {
      await this.staleBacklog(now, t);
      return null;
    }
    const maxAge = Math.max(10 * t.modifyMs, 2 * (t.commitMs ?? 0));
    const maxRows = t.adaptive ? 2 * (t.dirtyMax ?? 2000) : 0;
    const head = await this.read("pending", `SELECT
      (SELECT min(due_at) FROM pending WHERE due_at < ?) oldest,
      EXISTS(SELECT 1 FROM pending WHERE due_at < ? LIMIT 1 OFFSET ?) oversized`,
      [PENDING_IDLE, PENDING_IDLE, maxRows], null);
    if (!head) {
      t.wakeAt?.(now + t.settleMs);
      return [];
    }
    const oldest = head[0]?.oldest as number | null | undefined;
    if (oldest == null) return [];
    if (oldest < now - maxAge || (t.adaptive && head[0]?.oversized)) {
      if (t.adaptive) this.collapsingPending = true;
      await this.staleBacklog(now, t);
      return null;
    }
    // Wake on lock release or the first instant this row becomes stale.
    if (t.recoveryOnly) {
      t.wakeAt?.(oldest + maxAge + 1);
      return [];
    }
    if (t.adaptive && this.watchBlocker()) {
      t.wakeAt?.(now);
      return [];
    }
    let got = await col("SELECT path FROM pending WHERE due_at <= ? ORDER BY due_at LIMIT ?", now, limit);
    if (!got) {
      t.wakeAt?.(now + t.settleMs);
      return [];
    }
    if (got.length < limit) {
      const idle = await col("SELECT path FROM pending WHERE due_at > ? AND due_at < ? LIMIT ?", far, PENDING_IDLE, limit - got.length);
      if (!idle) {
        t.wakeAt?.(now + t.settleMs);
        return [];
      }
      got = [...got, ...idle];
    }
    // from here until noteRan the change is being applied: `freshTree` must not vouch for these folders (the rows go idle below, before the caller knows)
    for (const p of got) this.taken.add(p);
    // the run starts after the reads above (slow on a loaded disk), so stamp it now: a modify row then waits modifyMs from the run, not from before the reads
    const ran = Math.max(now, Date.now());
    // `taker` = the run time: other processes see the take until noteRan clears it, and the trigger of an older version's take (no taker) leaves a dirty mark
    if (got.length) await this.writeMany("UPDATE pending SET last_run = ?, due_at = ?, taker = ? WHERE path = ?", got.map((p) => [ran, PENDING_IDLE, ran, p]));
    // idle rows only remember the last run: drop them once it is older than the modify interval (or lies in the future), one bounded batch per call
    if (got.length && ran - this.lastPrune > 1000) {
      this.lastPrune = ran;
      await this.write1("DELETE FROM pending WHERE path IN (SELECT path FROM pending WHERE due_at = ? AND taker IS NULL AND (last_run < ? OR last_run > ?) LIMIT ?)", [PENDING_IDLE, ran - t.modifyMs, ran + t.modifyMs, PENDING_BATCH]);
    }
    if (t.adaptive && got.length < limit && t.wakeAt) {
      // The last inherited modify may still be settling. No periodic poll.
      const next = await this.read("pending", "SELECT min(due_at) d FROM pending WHERE due_at < ?", [PENDING_IDLE], null);
      if (!next) t.wakeAt(now + t.settleMs);
      else if (next[0]?.d != null) t.wakeAt(Number(next[0].d));
    }
    return got;
  }

  /**
   * Re-reads ended at `endedAt`: a folder's last run is now its end, so a modify event waits modifyMs from the end of a slow run.
   * `hold` also pushes a row that is waiting (a modify event arrived during the run) to endedAt + modifyMs; false when a settle event
   * arrived, which is not held back. The row is created if the prune removed it meanwhile.
   */
  async noteRan(runs: { path: string; endedAt: number; hold: boolean }[], modifyMs: number): Promise<void> {
    for (const r of runs) this.taken.delete(r.path);
    if (!this.db || !runs.length || !(await this.canWrite())) return;
    await this.writeMany(
      "INSERT INTO pending (path, due_at, last_run) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO UPDATE SET last_run = ?3, taker = NULL, due_at = CASE WHEN ?4 AND due_at < ?2 THEN MAX(due_at, ?3 + ?5) ELSE due_at END",
      runs.map((r) => [r.path, PENDING_IDLE, r.endedAt, r.hold ? 1 : 0, modifyMs]),
    );
  }

  /**
   * Instead of applying a backlog that is too old: every pending folder gets a durable dirty mark (its stored row, or the stored parent of a folder with
   * no row) in the same transaction that makes the pending row idle, a bounded batch at a time with a pause between. Either both happen or neither, so
   * a failure leaves the folder pending. A dirty folder is re-read by the next walk that reaches it, never reused, and `freshTree` refuses it, its
   * ancestors and everything above it until that walk ended cleanly; so a walk that is running, or that was killed, cannot make the change look applied.
   */
  private async staleBacklog(now: number, t: TakeOptions): Promise<void> {
    // Under an automatic scan only exchange pending rows for invalidations.
    // A concurrent walk clears only the exact dirty timestamp it read.
    const page = t.adaptive ? PAGE * 4 : PENDING_BATCH;
    while (this.db) {
      if (t.adaptive && this.watchBlocker() && !this.recoveringUnderFill()) {
        t.wakeAt?.(Date.now());
        return;
      }
      const start = performance.now();
      const rows = await this.read("pending", "SELECT path FROM pending WHERE due_at < ? ORDER BY due_at LIMIT ?", [PENDING_IDLE, page], null);
      if (!rows?.length) {
        if (!rows) t.wakeAt?.(Date.now() + t.settleMs);
        else if (t.adaptive) this.collapsingPending = false;
        return;
      }
      const ps = rows.map((r) => r.path as string);
      // Adaptive mode has no last-run throttle. Clear both timestamps together
      // so the compatibility triggers see an idle row, then prune by index.
      const ran = Math.max(now, Date.now());
      const ok = await this.markDirty(ps, t.adaptive ? [
        { sql: `UPDATE pending SET due_at = ${PENDING_IDLE}, last_run = NULL, taker = NULL WHERE path = ?`, rows: ps.map(p => [p]) },
        { sql: "DELETE FROM pending WHERE path IN (SELECT path FROM pending INDEXED BY pending_idle_run WHERE due_at = ? AND last_run IS NULL AND taker IS NULL LIMIT ?)", rows: [[PENDING_IDLE, page]] },
      ] : [
        { sql: "UPDATE pending SET last_run = ?, due_at = ?, taker = ? WHERE path = ?", rows: ps.map((p) => [ran, PENDING_IDLE, ran, p]) },
        { sql: "UPDATE pending SET taker = NULL WHERE path = ?", rows: ps.map((p) => [p]) },
      ]);
      if (!ok) {
        t.wakeAt?.(Date.now() + t.settleMs);
        return;
      }
      if (ps.length < page) {
        if (t.adaptive) this.collapsingPending = false;
        return;
      }
      const pause = t.adaptive ? Math.min(500, Math.max(5, (performance.now() - start) * 8)) : 5;
      // Give live changes a turn between recovery transactions. A caller
      // without a scheduler waits here until the entire backlog is safe.
      if (t.adaptive && t.wakeAt) {
        t.wakeAt(Date.now() + pause);
        return;
      }
      await sleepMs(pause);
    }
  }

  /** The watcher lost events: nothing pending is worth keeping, the stale marks cover it. */
  async clearPending(): Promise<void> {
    this.taken.clear();
    this.collapsingPending = false;
    // bounded batches (the writer never holds one huge transaction), a pause between them; not `write`: size walks wait on its tail
    while (this.db && (await this.canWrite()) && (await this.read("pending", "SELECT 1 FROM pending LIMIT 1", [], null))?.length) {
      await this.write1("DELETE FROM pending WHERE path IN (SELECT path FROM pending LIMIT ?)", [PENDING_BATCH]);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** Re-read `v`; when it is gone, the stored parent to re-read instead (undefined when done). */
  private async changed(v: string, ctl: JobCtl): Promise<string | undefined> {
    let real: string;
    let st: Stats;
    try {
      real = resolveRead(this.o.root, v).real;
      st = await fs.stat(real);
      if (!st.isDirectory()) throw new Error("gone");
    } catch {
      // The folder itself is gone: its parent's own counts change too, so re-read the parent when it is stored.
      const p = parentOf(v);
      const pk = p ? await this.has(p) : false;
      if (pk === null) {
        this.markStale(p);
        return undefined;
      }
      if (pk) return p;
      await (this.tail = this.txn([
        { sql: "DELETE FROM sizes WHERE path = ? OR (path > ? AND path < ?)", rows: [[v, ...below(v)]] },
        { sql: "DELETE FROM dirty WHERE path = ? OR (path > ? AND path < ?)", rows: [[v, ...below(v)]] },
      ]).then(() => undefined));
      return undefined;
    }
    await this.tail;
    const policy = this.watchPolicy ? await this.watchPolicy.refresh() : await this.o.mountPolicy?.();
    if (this.o.mountPolicy && !policy) {
      this.markStale(v);
      return undefined;
    }
    if (policy) this.watchPolicy = policy;
    const applied = await this.refreshEntries(v, st, policy, ctl, () => !this.stopping).catch(() => false);
    if (!applied) this.markStale(v);
    return undefined;
  }

  /**
   * Is a change of `virtual`, of a folder above it or of anything below it waiting: in the watcher (buffered, being handed to the store, held in memory, taken),
   * pending or dirty in the store, being applied or walked here (a lock held)? A finished du is repeated within a minute from its result, which is only right if not.
   * `nested`: a scan lock of a folder above `virtual` does not count (a scan of `virtual` does not wait for it; the watcher's own checks stay).
   */
  async changesWaiting(virtual: string, opts?: { nested?: boolean }): Promise<boolean> {
    const overlaps = (p: string) => p === "/" || virtual === "/" || p === virtual || p.startsWith(virtual + "/") || virtual.startsWith(p + "/");
    if (!this.quiet(virtual) || [...this.taken].some(overlaps) || this.held.some((h) => overlaps(h.path) && !(opts?.nested && h.scan && above(h.path, virtual)))) return true;
    if (!this.db) return false;
    const chain: string[] = [];
    for (let a = virtual; a; a = parentOf(a)) chain.push(a);
    const [lo, hi] = below(virtual);
    const ph = chain.map(() => "?").join(",");
    const none = async (q: string, sql: string) => {
      const r = await this.read(q, sql, [...chain, lo, hi], null);
      return !!r && r.length === 0;
    };
    return !(
      (await none("freshDirty", `SELECT 1 FROM dirty WHERE path IN (${ph}) OR (path > ? AND path < ?) LIMIT 1`)) &&
      (await none("freshPending", `SELECT 1 FROM pending WHERE ${PENDING_LIVE} AND (path IN (${ph}) OR (path > ? AND path < ?)) LIMIT 1`)) &&
      this.quiet(virtual) &&
      ![...this.taken].some(overlaps)
    );
  }

  /** Set by the agent: no change of `virtual` (its folder, the one above, or below) is waiting in the watcher (buffered, being handed to the store, or being applied). */
  quiet: (virtual: string) => boolean = () => false;

  /**
   * The answer of `tree` with no walk, or null when it cannot be vouched for. Only the writer vouches (a process that is not the writer cannot know what the writer
   * has not yet applied). It is vouched for only when ALL of these hold, none of them read from row timestamps alone:
   *  - the watcher covers the folder, holds no change of it (`quiet`), and no change of it is being applied (`taken`) or walked (a lock held, a `walking` row);
   *  - the folder is still the one stored (inode, device, mtime);
   *  - a walk that began at or after `ready()` (the watcher ready, the store not unusable since) and ended cleanly covers it (`validated`: the folder or an ancestor on the
   *    same device), and began after every stale mark on the folder, above it or below it;
   *  - nothing is pending or dirty on the folder, below it, or on any folder above it, and no row of the chain or the subtree was written by a version without the
   *    lease (`ver = 0`) or zeroed (`scanned_at = 0`).
   * Checked before and after the stored rows are read; each check is a few key lookups whatever the size of the store. `all` (every file listed from disk) is not answered here.
   */
  async freshTree(virtual: string, depth: number, all: boolean): Promise<{ entries: DuEntry[]; truncated: boolean } | null> {
    if (all || !(await this.vouches(virtual))) return null;
    const t = await this.tree(virtual, depth, all);
    return t.entries.length && (await this.vouches(virtual)) ? t : null;
  }

  /** The test of `freshTree` alone (no rows read): may the stored rows of `virtual` be answered as current? A streamed answer checks it before and after. */
  async vouches(virtual: string): Promise<boolean> {
    if (!this.db || !this.isWriter || !this.idxReady || !this.covers(virtual)) return false;
    const chain: string[] = [];
    for (let a = virtual; a; a = parentOf(a)) chain.push(a);
    const [lo, hi] = below(virtual);
    const ph = chain.map(() => "?").join(",");
    const overlaps = (p: string) => p === "/" || virtual === "/" || p === virtual || p.startsWith(virtual + "/") || virtual.startsWith(p + "/");
    const none = async (q: string, sql: string, extra: (string | number)[] = []) => {
      const r = await this.read(q, sql, [...extra, ...chain, lo, hi], null);
      return !!r && r.length === 0;
    };
    const ok = async (): Promise<boolean> => {
      if (!this.isWriter || (await this.changesWaiting(virtual))) return false;
      // the folder is still the one that was stored: a replaced folder (rename over it, an event nobody applied because its parent is not stored) differs in inode or mtime
      const top = await this.get(virtual);
      if (!top || top.scanned_at === 0) return false;
      try {
        const st = await fs.lstat(resolveRead(this.o.root, virtual).real);
        if (!st.isDirectory() || Number(st.ino) !== top.ino || Number(st.dev) !== top.dev || st.mtimeMs !== top.mtime_ms) return false;
      } catch {
        return false;
      }
      // a validation counts only from a folder of the same device: a walk of an ancestor never entered a mount point below it
      // (a validation of an earlier lease counts only when the watcher's time was carried over from a run that ended clean: otherwise the walk may have reused a row whose change
      // the earlier process never got to the store)
      const v = await this.read("freshV", `SELECT v.started FROM validated v JOIN sizes s ON s.path = v.path WHERE v.path IN (${ph}) AND s.dev = ? AND v.epoch >= ?`, [...chain, top.dev, this.chainMin() ?? this.firstEpoch], null);
      if (!v) return false;
      const best = Math.max(0, ...v.map((r) => Number(r.started)));
      if (best === 0 || best < this.ready()) return false;
      for (const [m, at] of this.marks) if ((chain.includes(m) || (m > lo && m < hi)) && best <= at) return false;
      return (
        // (rows of another device are mount points the walks never enter: they are no part of this tree)
        !(await this.read("freshUntrusted", `SELECT 1 FROM sizes WHERE ${UNTRUSTED} AND (path IN (${ph}) OR (path > ? AND path < ?)) AND (dev = ? OR path IN (${ph})) LIMIT 1`, [...chain, lo, hi, top.dev, ...chain], null).then((r) => r ?? [1])).length &&
        !(await this.changesWaiting(virtual))
      );
    };
    return ok();
  }

  /** The folder and its folder descendants down to `depth`; with `all`, also the files of the folders above that depth. (Collected from `treeEach`: for tests and small answers.) */
  async tree(virtual: string, depth: number, all: boolean): Promise<{ entries: DuEntry[]; truncated: boolean; partial?: boolean }> {
    const entries: DuEntry[] = [];
    const r = await this.treeEach(virtual, depth, all, (e) => void entries.push(e));
    return { entries, truncated: r.truncated, ...(r.partial ? { partial: true } : {}) };
  }

  /** The stored row of `virtual`, else what a running (or killed) walk has counted of it so far (`partial`), else undefined. */
  async treeTop(virtual: string, preferPartial = false): Promise<(Row & { partial?: boolean }) | undefined> {
    await this.reopen();
    if (!this.db) return [...this.walks].reverse().find((w) => w.has(virtual))?.get(virtual);
    const row = await this.get(virtual);
    if (row && !preferPartial) return row;
    const p = (await this.read("partialRow", "SELECT * FROM partial WHERE path = ?", [virtual], null))?.[0];
    return p ? this.partialRow(p) : row;
  }

  /**
   * The hub needs a snapshot, never a walk. Both queue counters and the size
   * projection come from the reader. No subtree counts, directory opens or
   * fresh-tree checks per child. A busy reader is unknown, not an empty tree.
   */
  async liveSummary(roots: string[]) {
    const activeScans = this.held.filter((h) => h.phase === "walking").length;
    const counters = await this.read("liveQueue", `
      SELECT (SELECT count(*) FROM dirty) AS dirty,
             (SELECT count(*) FROM stale_trees) AS stale,
             (SELECT count(*) FROM pending WHERE due_at < ${PENDING_IDLE}) AS queued,
             (SELECT min(due_at) FROM pending WHERE due_at < ${PENDING_IDLE}) AS oldest`, [], null);
    const row = counters?.[0];
    if (!row) return null;
    const columns = "path, scanned_at, tot_bytes, tot_disk, tot_files, tot_dirs, tot_errors";
    const rows = await this.read("liveFolders", `
      WITH roots(path) AS (SELECT value FROM json_each(?))
      SELECT ${columns} FROM sizes WHERE path IN (SELECT path FROM roots)
      UNION ALL
      SELECT ${columns} FROM sizes INDEXED BY sizes_parent
        WHERE parent = '/' AND path NOT IN (SELECT path FROM roots)`, [JSON.stringify(roots)], null);
    if (!rows) return null;
    return {
      activeScans, dirtyFolders: Number(row.dirty), staleTrees: Number(row.stale),
      queued: Number(row.queued), lagMs: row.oldest === null ? 0 : Math.max(0, Date.now() - Number(row.oldest)),
      folders: rows.map((r) => ({
        path: String(r.path), scannedAt: Number(r.scanned_at) || null,
        pending: !this.quiet(String(r.path)) || this.markedSince(String(r.path), Number(r.scanned_at)),
        bytes: Number(r.tot_bytes), diskBytes: Number(r.tot_disk), files: Number(r.tot_files),
        dirs: Number(r.tot_dirs), errors: Number(r.tot_errors),
      })),
    };
  }

  /** A cold ancestor has no totals of its own. Read the known parts without taking a walk lock. */
  async partialTreeEach(
    virtual: string, dev: number, depth: number, all: boolean, oneFileSystem: boolean,
    walks: ReadonlyMap<string, string>, emit: (entry: DuEntry) => Promise<void>, page?: TreePageOptions,
  ): Promise<{ truncated: boolean; partial: true; nextCursor?: string }> {
    const limit = page?.limit;
    const cursor = page?.cursor;
    let remaining = this.o.maxEntries;
    let pageRemaining = limit;
    let skipping = cursor !== undefined;
    let lastEmitted: DuEntry | undefined;
    let hasMore = false;
    let readBudget = Math.max(1, Math.min(this.o.maxEntries, 20_000));
    let truncated = false;
    const PAGE_DONE = Symbol("page_done");
    const send = async (e: DuEntry) => {
      if (skipping) {
        if (e.path === cursor!.p && e.type === cursor!.t) skipping = false;
        return;
      }
      if (pageRemaining !== undefined && pageRemaining <= 0) {
        hasMore = true;
        throw PAGE_DONE;
      }
      if (remaining-- > 0) {
        lastEmitted = e;
        if (pageRemaining !== undefined) pageRemaining--;
        await emit(e);
      } else {
        truncated = true;
      }
    };
    const make = async (p: string, d: number, parentDev: number): Promise<{ top: DuEntry; read: () => Promise<void> }> => {
      const source = walks.get(p);
      // Rebuild the chain to a live walk instead of adding it to an older ancestor total.
      const branches = [...walks.keys()].filter((k) => above(p, k));
      if (p !== virtual && !branches.length) {
        const row = await this.treeTop(source ?? p, !!source);
        const mount = row !== undefined && row.dev !== parentDev;
        const top: DuEntry = { path: p, type: mount ? "mount" : "dir", bytes: row?.tot.bytes ?? 0, diskBytes: row?.tot.disk ?? 0,
          files: row?.tot.files ?? 0, dirs: row?.tot.dirs ?? 0, scannedAt: row?.scanned_at,
          ...(source || row?.partial ? { partial: true } : {}) };
        return { top, read: async () => {
          if (d < 0 || (mount && oneFileSystem)) return;
          await send(top);
          if (d > 0 && row && !mount) {
            const from = source ?? p;
            const result = await this.treeEach(from, d, all, async (e) => {
              if (e.path !== from && remaining > 0) await send({ ...e, path: p + e.path.slice(from.length) });
            }, oneFileSystem);
            truncated ||= result.truncated || remaining <= 0;
          }
        } };
      }
      const stat = p === virtual ? undefined : await fs.stat(resolveRead(this.o.root, p).real).catch(() => undefined);
      const currentDev = stat?.dev ?? parentDev;
      const mount = currentDev !== parentDev;
      const limit = Math.min(readBudget, 5000);
      const rows = (await this.read("partialChildren", "SELECT path FROM sizes WHERE parent = ? AND path != ? ORDER BY path LIMIT ?", [p, p, limit + 1], [])) ?? [];
      truncated ||= rows.length > limit;
      readBudget -= Math.min(limit, rows.length);
      const prefix = p === "/" ? "" : p;
      // Always include the path to a live scan, even before it has flushed a row.
      const paths = new Set(branches.map((k) => prefix + "/" + k.slice(prefix.length + 1).split("/")[0]));
      for (const r of rows.slice(0, limit)) paths.add(String(r.path));
      const children: Awaited<ReturnType<typeof make>>[] = [];
      for (const child of paths) children.push(await make(child, d - 1, currentDev));
      const top: DuEntry = { path: p, type: mount ? "mount" : "dir", bytes: 0, diskBytes: 0, files: 0, dirs: 0, partial: true };
      for (const { top: child } of children) {
        if (child.type === "mount") continue;
        top.bytes += child.bytes;
        top.diskBytes += child.diskBytes;
        top.files += child.files;
        top.dirs += child.dirs + 1;
      }
      return { top, read: async () => {
        if (d < 0 || (mount && oneFileSystem)) return;
        await send(top);
        if (!mount) for (const child of children) await child.read();
      } };
    };
    await this.reopen();
    try {
      await (await make(virtual, depth, dev)).read();
    } catch (e) {
      if (e !== PAGE_DONE) throw e;
    }
    return {
      truncated,
      partial: true,
      ...(hasMore && lastEmitted ? { nextCursor: encodeDuCursor({ v: virtual, d: depth, p: lastEmitted.path, t: lastEmitted.type }) } : {}),
    };
  }

  /** Completed direct children, including independently scanned folders and mounts. */
  async cachedChildren(virtual: string, canList?: (paths: string[]) => Promise<boolean[]>) {
    const deadline = performance.now() + 2000;
    await this.reopen();
    const limit = 5000;
    const pageSize = 512;
    const entries: { path: string; bytes: number; scannedAt: number }[] = [];
    let after = "";
    // Read up to 20,000 stored rows in 40 pages. Stop after 2 seconds at the next page boundary.
    for (let remaining = 20_000; remaining > 0 && performance.now() < deadline;) {
      const take = Math.min(pageSize, remaining);
      const rows = (await this.read("cachedChildren",
        "SELECT path, tot_bytes, scanned_at FROM sizes INDEXED BY sizes_parent WHERE parent = ? AND path > ? ORDER BY path LIMIT ?",
        [virtual, after, take], [])) ?? [];
      const completed = rows.filter((r) => r.path !== virtual && Number(r.scanned_at) > 0);
      const paths = completed.map((r) => String(r.path));
      const allowed = paths.length ? await canList?.(paths) : undefined;
      for (const [i, r] of completed.entries()) {
        if (allowed && !allowed[i]) continue;
        if (entries.length === limit) return { entries, truncated: true };
        entries.push({ path: paths[i]!, bytes: Number(r.tot_bytes), scannedAt: Number(r.scanned_at) });
      }
      if (rows.length < take) return { entries, truncated: false };
      remaining -= rows.length;
      after = String(rows.at(-1)!.path);
    }
    return { entries, truncated: true };
  }

  /** Read the completed row for a consumer query. Null means the store did not answer. */
  async consumerRoot(virtual: string) {
    await this.reopen();
    const result = await this.getKnown(virtual);
    return result === null ? null : result.row;
  }

  private rankingIndex?: { generation: number; ready: Promise<boolean> };

  private rankIndex(): Promise<boolean> {
    const generation = this.switches;
    if (this.rankingIndex?.generation === generation) return this.rankingIndex.ready;
    // The writer builds the index on first use. A large existing store never builds it on the request thread.
    const build = async () => {
      try {
        if (this.file === ":memory:") this.db!.exec(RANK_INDEX);
        else await this.post({ op: "meta", sql: RANK_INDEX, params: [] }, false);
        return this.switches === generation;
      } catch {
        if (this.rankingIndex?.generation === generation) this.rankingIndex = undefined;
        return false;
      }
    };
    const ready = Promise.resolve().then(build);
    this.rankingIndex = { generation, ready };
    return ready;
  }

  /** Rank completed directory rows on the mount's device. The permission check runs before any row is returned. */
  async largestStoredChildren(virtual: string, dev: number, canList?: (paths: string[]) => Promise<boolean[]>) {
    await this.reopen();
    if (!this.db || !(await this.rankIndex())) return null;
    const entries: { path: string; bytes: number; scannedAt: number; mtime: number; ino: number }[] = [];
    const pageSize = canList ? 512 : 15;
    const limit = 20_000;
    const deadline = performance.now() + 2000;
    const scope = [virtual, virtual, dev];
    let cursor: { bytes: number; path: string } | undefined;
    for (let seen = 0; seen < limit && performance.now() < deadline;) {
      const take = Math.min(pageSize, limit - seen);
      let rows;
      if (!cursor) {
        rows = await this.read("rankFirst", RANK_FIRST, [...scope, take], null);
      } else {
        // Equal sizes use a path seek. The second seek starts below that size.
        rows = await this.read("rankTies", RANK_TIES, [...scope, cursor.bytes, cursor.path, take], null);
        if (rows && rows.length < take) {
          const smaller = await this.read("rankSmaller", RANK_SMALLER, [...scope, cursor.bytes, take - rows.length], null);
          rows = smaller && [...rows, ...smaller];
        }
      }
      if (!rows) return null;
      if (!rows.length) return { entries, truncated: false };
      const last = rows.at(-1)!;
      cursor = { bytes: Number(last.tot_disk), path: String(last.path) };
      seen += rows.length;
      const allowed = await canList?.(rows.map((r) => String(r.path)));
      for (const [i, row] of rows.entries()) {
        if (allowed && !allowed[i]) continue;
        entries.push({
          path: String(row.path), bytes: Number(row.tot_disk), scannedAt: Number(row.scanned_at),
          mtime: Number(row.mtime_ms), ino: Number(row.ino),
        });
        if (entries.length === 15) break;
      }
      if (entries.length === 15 || rows.length < take) return { entries, truncated: false };
    }
    return { entries, truncated: true };
  }

  /** Group totals use completed directory rows only. */
  async groupSize(virtual: string) {
    const row = await this.treeTop(virtual);
    if (!row || row.partial || !row.scanned_at) return null;
    const { disk, files, links, link_checked, errors } = row.tot;
    return {
      dev: row.dev, bytes: disk, files, links, linkChecked: link_checked, errors, scannedAt: row.scanned_at,
      stale: errors > 0 || !(await this.vouches(virtual)),
    };
  }

  private partialRow(r: Record<string, unknown>): Row & { partial: true } {
    const tot = zero();
    for (const m of METRICS) tot[m] = Number(r[`tot_${m}`]);
    return { path: r.path as string, parent: r.parent as string, ino: 0, dev: Number(r.dev), mtime_ms: 0, scanned_at: Number(r.at), seen_at: 0, ver: 0, own: zero(), tot, partial: true };
  }

  /**
   * `tree`, streamed: the folder, then depth first each folder followed by its files (with `all`), its mount points and its child folders, down to `depth`; at most
   * `maxEntries` entries (then `truncated`). Memory is one page of rows per level whatever the size of the answer: rows are read a page at a time (keyset on the
   * parent index) and handed to `emit` (awaited: a slow reader holds the walk, not a buffer). Folders a running walk has entered and not finished have no row yet:
   * what it counted so far stands in for them (`partial: true` on the entry and in the result). Mount points are entries of type "mount" with the size of their own
   * scan when there is one; they are never part of a folder's totals.
   */
  async treeEach(virtual: string, depth: number, all: boolean, emit: (e: DuEntry) => void | Promise<void>, oneFileSystem = false, policy?: FillMountPolicy, page?: TreePageOptions): Promise<TreeResult> {
    const top = await this.treeTop(virtual);
    if (!top) return { found: false, truncated: false, partial: false };
    const limit = page?.limit;
    const cursor = page?.cursor;
    let budget = this.o.maxEntries;
    let remaining = limit;
    let lastEmitted: DuEntry | undefined;
    let partial = false;
    let skipping = cursor !== undefined;
    const FULL = Symbol("full");
    const PAGE_DONE = Symbol("page_done");
    const out = async (e: DuEntry) => {
      if (skipping) {
        if (e.path === cursor!.p && e.type === cursor!.t) skipping = false;
        return;
      }
      if (remaining !== undefined && remaining <= 0) throw PAGE_DONE;
      if (budget-- <= 0) throw FULL;
      if (e.partial) partial = true;
      lastEmitted = e;
      if (remaining !== undefined) remaining--;
      await emit(e);
    };
    const sameMount = (parent: Row, child: Row) =>
      parent.dev === child.dev || policy?.sameSubvolumeMount(parent.path, child.path);
    const asEntry = (r: Row & { partial?: boolean }): DuEntry => ({ path: r.path, type: "dir", bytes: r.tot.bytes, diskBytes: r.tot.disk, files: r.tot.files, dirs: r.tot.dirs, scannedAt: r.scanned_at, ...(r.partial ? { partial: true } : {}) });
    const isIncluded = async (up: Row & { partial?: boolean }, r: Row & { partial?: boolean }): Promise<boolean> => {
      let included = !!sameMount(up, r);
      if (included && (up.own.mounts || up.partial) && (up.dev !== r.dev || policy?.points.has(r.path))) {
        const mount = await this.read("treeMount", "SELECT 1 FROM mountpoints WHERE path = ?", [r.path], null);
        if (!mount) throw new FsError(503, "the size store is busy; try again");
        included = mount.length === 0;
      }
      return included;
    };
    const finish = (truncated: boolean, more: boolean): TreeResult => ({
      found: true,
      truncated,
      partial,
      ...(more && lastEmitted ? { nextCursor: encodeDuCursor({ v: virtual, d: depth, p: lastEmitted.path, t: lastEmitted.type }) } : {}),
    });
    try {
      const base = virtual === "/" ? 0 : virtual.split("/").length - 1;
      const levels = (p: string) => p.split("/").length - 1 - base;
      const extras = async (r: Row & { partial?: boolean }) => {
        if (all) await this.filesEach(r.path, out);
        if (!oneFileSystem && (r.partial || r.own.mounts > 0)) {
          const ms = (await this.read("mountsOf", SQL.mountsOf, [r.path, MOUNTS_PER_DIR], [])) ?? [];
          for (const m of ms)
            await out({
              path: m.path as string,
              type: "mount",
              bytes: Number(m.tot_bytes ?? 0),
              diskBytes: Number(m.tot_disk ?? 0),
              files: Number(m.tot_files ?? 0),
              dirs: Number(m.tot_dirs ?? 0),
              ...(m.scanned_at != null ? { scannedAt: Number(m.scanned_at) } : {}),
            });
        }
      };
      if (this.db && (depth === 1 || depth === 2)) {
        // Fast path for depth 1 and depth 2 using the `sizes_parent` index.
        // Avoids scanning/jumping over deep subtrees (2,418 depth-1 children = ~10 queries instead of ~2,418).
        const [lo, hi] = below(virtual);
        const unfinished = ((await this.read("partialBelow", "SELECT * FROM partial WHERE path > ? AND path < ? ORDER BY path LIMIT 4096", [lo, hi], [])) ?? []).map((r) => this.partialRow(r));
        const unfinishedByParent = new Map<string, (Row & { partial?: boolean })[]>();
        for (const row of unfinished) {
          const list = unfinishedByParent.get(row.parent);
          if (list) list.push(row);
          else unfinishedByParent.set(row.parent, [row]);
        }
        const mergeUnfinished = (parent: string, stored: (Row & { partial?: boolean })[], afterPath = ""): (Row & { partial?: boolean })[] => {
          const part = unfinishedByParent.get(parent);
          if (!part?.length) return stored;
          const seen = new Set(stored.map((x) => x.path));
          const extra = part.filter((x) => !seen.has(x.path) && x.path !== parent && x.path > afterPath);
          if (!extra.length) return stored;
          return [...stored, ...extra].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        };
        const BATCH_PARENTS = 32;
        const BATCH_LIMIT = 4096;
        const batchChildren = async (parents: (Row & { partial?: boolean })[]): Promise<Map<string, (Row & { partial?: boolean })[]>> => {
          const result = new Map<string, (Row & { partial?: boolean })[]>();
          if (!parents.length) return result;
          const paths = parents.map((p) => p.path);
          const rows = await this.read("treeChildrenOf", SQL.treeChildrenOf(paths.length), [...paths, BATCH_LIMIT], null);
          if (!rows) throw new FsError(503, "the size store is busy; try again");
          if (rows.length < BATCH_LIMIT) {
            for (const p of paths) result.set(p, []);
            for (const x of rows) {
              const row = this.toRow(x);
              if (row.path === row.parent) continue;
              const list = result.get(row.parent);
              if (list) list.push(row);
            }
            for (const p of paths) {
              const list = result.get(p)!;
              list.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
              result.set(p, mergeUnfinished(p, list));
            }
            return result;
          }
          // Fallback: at least one parent in this batch is very wide; stream per parent.
          return result;
        };

        // For depth === 1, a dir cursor can seek directly with `topAfter = cursor.p` because direct children never interleave.
        // For depth === 2, odd names (e.g. "x-1" between "x" and "x/in") can interleave with grandchildren, so we keep the
        // fast batched parent-index scan and skip entries in exact byte-by-byte path order until the cursor is reached.
        let topAfter = "";
        let startFromTop = true;
        let startTopExtras = true;
        if (cursor) {
          if (cursor.p === virtual && cursor.t === "dir") {
            skipping = false;
            startFromTop = false;
          } else if (depth === 1 && levels(cursor.p) === 1 && cursor.t === "dir") {
            skipping = false;
            startFromTop = false;
            startTopExtras = false;
            topAfter = cursor.p;
          }
        }

        if (startFromTop) await out(asEntry(top));
        if (startTopExtras) await extras(top);

        // Emit depth-1 children (and for depth=2, merge grandchildren in exact byte-by-byte path order).
        const pathCmp = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
        let pendingUnfinished = (unfinishedByParent.get(top.path) ?? []).filter((x) => x.path !== top.path && x.path > topAfter);
        let uIdx = 0;
        const pendingGrand: { parent: Row & { partial?: boolean }; row: Row & { partial?: boolean } }[] = [];
        const flushGrandBefore = async (limitPath: string | undefined) => {
          if (!pendingGrand.length) return;
          pendingGrand.sort((a, b) => pathCmp(a.row.path, b.row.path));
          let k = 0;
          while (k < pendingGrand.length) {
            const item = pendingGrand[k]!;
            if (limitPath !== undefined && pathCmp(item.row.path, limitPath) >= 0) break;
            if (await isIncluded(item.parent, item.row)) await out(asEntry(item.row));
            k++;
          }
          if (k > 0) pendingGrand.splice(0, k);
        };
        const enqueueGrand = async (c: Row & { partial?: boolean }, preloaded?: (Row & { partial?: boolean })[]) => {
          if (preloaded) {
            for (const g of preloaded) pendingGrand.push({ parent: c, row: g });
            return;
          }
          let gCur = "";
          const gUnf = (unfinishedByParent.get(c.path) ?? []).filter((x) => x.path !== c.path);
          let gu = 0;
          for (;;) {
            const gRows = await this.read("treeChildrenAfter", SQL.treeChildrenAfter, [c.path, gCur, PAGE], null);
            if (!gRows) throw new FsError(503, "the size store is busy; try again");
            for (const gx of gRows) {
              const gp = gx.path as string;
              for (; gu < gUnf.length && gUnf[gu]!.path <= gp; gu++) {
                if (gUnf[gu]!.path < gp) pendingGrand.push({ parent: c, row: gUnf[gu]! });
              }
              if (gp !== c.path) pendingGrand.push({ parent: c, row: this.toRow(gx) });
              gCur = gp;
            }
            if (gRows.length < PAGE) break;
          }
          for (; gu < gUnf.length; gu++) pendingGrand.push({ parent: c, row: gUnf[gu]! });
        };

        let cur = topAfter;
        for (;;) {
          const rows = await this.read("treeChildrenAfter", SQL.treeChildrenAfter, [top.path, cur, PAGE], null);
          if (!rows) throw new FsError(503, "the size store is busy; try again");
          const pageRows: (Row & { partial?: boolean })[] = [];
          for (const x of rows) {
            const p = x.path as string;
            for (; uIdx < pendingUnfinished.length && pendingUnfinished[uIdx]!.path <= p; uIdx++) {
              if (pendingUnfinished[uIdx]!.path < p) pageRows.push(pendingUnfinished[uIdx]!);
            }
            if (p !== top.path) pageRows.push(this.toRow(x));
            cur = p;
          }
          if (rows.length < PAGE) {
            for (; uIdx < pendingUnfinished.length; uIdx++) pageRows.push(pendingUnfinished[uIdx]!);
          }
          const included: (Row & { partial?: boolean })[] = [];
          for (const r of pageRows) {
            if (await isIncluded(top, r)) included.push(r);
          }
          if (depth === 1) {
            for (const c of included) await out(asEntry(c));
          } else {
            for (let i = 0; i < included.length; i += BATCH_PARENTS) {
              const chunk = included.slice(i, i + BATCH_PARENTS);
              const preloaded = await batchChildren(chunk);
              for (const c of chunk) {
                await flushGrandBefore(c.path);
                await out(asEntry(c));
                await extras(c);
                await enqueueGrand(c, preloaded.get(c.path));
              }
            }
          }
          if (rows.length < PAGE) break;
        }
        if (depth === 2) await flushGrandBefore(undefined);
        return finish(false, false);
      }
      await out(asEntry(top));
      if (!this.db) {
        // the store is unusable: the rows remembered from the latest walks (bounded, see FALLBACK_ROWS)
        const walk = [...this.walks].reverse().find((w) => w.has(virtual))!;
        let level: Row[] = [top];
        for (let d = 0; d < depth && level.length; d++) {
          const next: Row[] = [];
          for (const r of level) {
            if (all) await this.filesEach(r.path, out);
            for (const k of walk.values()) if (k.parent === r.path && sameMount(r, k)) next.push(k);
          }
          for (const k of next) await out(asEntry(k));
          level = next;
        }
        return finish(false, false);
      }
      // One range scan of the subtree in path order (the table's key), a page at a time: a folder comes before everything below it, but not always right before
      // it (names such as "x-1" sort between "x" and "x/..."). A row is part of the answer when its parent was taken, it belongs to the same mount, and it is no deeper than `depth`. `open` holds the folders taken whose subtree, [p + "/", p + "0"), is
      // still ahead of the scan: a few per level.
      const [lo, hi] = below(virtual);
      const open = new Map<string, Row & { partial?: boolean }>([[top.path, top]]);
      // unfinished folders of running walks (at most one per level of each walk) take part in the same order; a stored row of the same path wins
      const unfinished = ((await this.read("partialBelow", "SELECT * FROM partial WHERE path > ? AND path < ? ORDER BY path LIMIT 4096", [lo, hi], [])) ?? []).map((r) => this.partialRow(r));
      let u = 0;
      // Jumps only save reading; what is taken is decided row by row. The subtree of a row that is not taken is jumped over when the scan reaches it
      // (`skips`, innermost last); the subtree of a folder at the deepest level asked for, as soon as a row below it comes.
      const skips: string[] = [];
      let jump: string | undefined;
      let swept = "";
      const take = async (r: Row & { partial?: boolean }) => {
        // folders whose subtree the scan has passed can have no more children
        if (open.size > 8 && r.path > swept) {
          for (const k of open.keys()) if (k !== top.path && r.path >= k + "0") open.delete(k);
          swept = r.path;
        }
        const d = levels(r.path);
        if (d > depth) {
          const a = r.path.split("/").slice(0, base + depth + 1).join("/");
          if (open.has(a)) jump = a + "0";
          return;
        }
        const up = open.get(r.parent);
        const included = up ? await isIncluded(up, r) : false;
        if (!included) {
          if (skips.length < 64) skips.push(r.path);
          return;
        }
        open.set(r.path, r); // (one at the deepest level is kept too: the rows below it are jumped over)
        await out(asEntry(r));
        if (d < depth) await extras(r);
      };
      if (depth > 0) await extras(top);
      /** where the next page starts: after the last row read, or from a jump target */
      let after = lo;
      let from: string | undefined;
      for (let more = depth > 0; more; ) {
        const rows = await this.read(from ? "treeFrom" : "treeAfter", from ? SQL.treeFrom : SQL.treeAfter, [from ?? after, hi, PAGE], null);
        if (!rows) throw new FsError(503, "the size store is busy; try again"); // never a silently short answer
        more = rows.length === PAGE;
        from = undefined;
        for (const x of rows) {
          const p = x.path as string;
          if (jump !== undefined) {
            if (p < jump) {
              after = p;
              continue;
            }
            // jump target reached inside this page: skip unfinished folders inside the jumped subtree without re-querying
            while (u < unfinished.length && unfinished[u]!.path < jump) u++;
            jump = undefined;
          }
          for (; u < unfinished.length && unfinished[u]!.path <= p; u++) if (unfinished[u]!.path < p) await take(unfinished[u]!);
          while (skips.length && p >= skips[skips.length - 1]! + "0") skips.pop();
          if (skips.length && p.startsWith(skips[skips.length - 1]! + "/")) jump = skips.pop()! + "0";
          else await take(this.toRow(x));
          after = p;
        }
        if (jump !== undefined) {
          const j = jump;
          jump = undefined;
          if (j > after) {
            // everything up to the target is inside the subtree jumped over: the unfinished folders there too
            while (u < unfinished.length && unfinished[u]!.path < j) u++;
            if (more) from = j;
          }
        }
      }
      for (; u < unfinished.length; u++) await take(unfinished[u]!);
      return finish(false, false);
    } catch (e) {
      if (e === PAGE_DONE) return finish(false, true);
      if (e === FULL) return finish(true, false);
      throw e;
    }
  }

  // ---- watcher sessions (see FanWatch): a rolling deploy hands the watched time over without a gap, so nothing has to be re-read ----

  /** A watcher became ready: record the run. `since` starts at `readyAt`; `sessionTick` moves it back when the run before ended cleanly after this one was ready. Null when the store cannot say. */
  async sessionStart(mountsHash: string, readyAt: number): Promise<number | null> {
    if (!this.db || this.file === ":memory:") return null;
    try {
      const r = (await this.post({ op: "meta", sql: "INSERT INTO watch_sessions (mounts_hash, ready_at, since, beat) VALUES (?, ?, ?, ?)", params: [mountsHash, readyAt, readyAt, Date.now()] }, false))?.[0];
      return r ? Number(r.id) : null;
    } catch {
      return null;
    }
  }
  /**
   * Heartbeat of session `id`, and the two facts a watcher needs: the `since` it may use (the run before it must have ended cleanly, after this one was ready, over the same
   * mounts), never earlier than a gap (events lost, the store unusable), and whether a newer run over the same mounts is ready (the older may stop then).
   */
  async sessionTick(id: number, mountsHash: string, readyAt: number, lostAt = 0): Promise<{ since: number; newer: boolean; minEpoch: number | null } | null> {
    if (!this.db || this.file === ":memory:") return null;
    try {
      // One indexed snapshot. Only a change of continuity needs a write. The
      // writer lease has its own heartbeat and never uses watch_sessions.beat.
      const row = (await this.read("session", `
        SELECT me.since, me.min_epoch, prev.mounts_hash AS hash, prev.since AS prior,
          prev.ended_at, prev.clean, prev.min_epoch AS oldest,
          EXISTS(SELECT 1 FROM watch_sessions WHERE mounts_hash = ? AND id > me.id) AS newer
        FROM watch_sessions me LEFT JOIN watch_sessions prev ON prev.id =
          (SELECT MAX(id) FROM watch_sessions WHERE id < me.id)
        WHERE me.id = ? AND me.ended_at IS NULL`, [mountsHash, id], null))?.[0];
      if (!row) return null;
      const carried = row.hash === mountsHash && row.ended_at != null && Number(row.ended_at) >= readyAt && row.clean === 1;
      const since = Math.max(carried ? Math.min(readyAt, Number(row.prior)) : readyAt, lostAt, this.floor);
      const minEpoch = carried && row.oldest != null ? Number(row.oldest) : null;
      const mine = minEpoch ?? (this.firstEpoch || null);
      if (since !== row.since || mine !== row.min_epoch) {
        await this.post({ op: "meta", sql: "UPDATE watch_sessions SET beat = ?, since = ?, min_epoch = ? WHERE id = ? AND ended_at IS NULL", params: [Date.now(), since, mine, id] }, false);
      }
      return { since, newer: !!row.newer, minEpoch };
    } catch {
      return null;
    }
  }
  /** The watcher stops. `clean`: it saw every change until now and has handed them all to the store (see FanWatch.handover). */
  async sessionEnd(id: number, clean: boolean, lostAt = 0): Promise<void> {
    if (!this.db || this.file === ":memory:") return;
    await this.post({ op: "meta", sql: "UPDATE watch_sessions SET ended_at = ?, clean = ?, since = MAX(since, ?, ?), min_epoch = COALESCE(min_epoch, ?) WHERE id = ?", params: [Date.now(), clean ? 1 : 0, lostAt, this.floor, this.firstEpoch || null, id] }, false).catch(() => undefined);
  }

  /** Non-folder children of one folder, straight from disk (rows are per folder, not per file). */
  /** The entries of `virtual` that are not folders, one at a time (a folder can hold millions). */
  private async filesEach(virtual: string, out: (e: DuEntry) => Promise<void>): Promise<void> {
    const real = resolveRead(this.o.root, virtual).real;
    let dir: Dir;
    try {
      dir = await fs.opendir(real, { bufferSize: 64 });
    } catch {
      return;
    }
    try {
      for (let e = await dir.read().catch(() => null); e; e = await dir.read().catch(() => null)) {
        const n = e.name;
        if (isReservedName(n)) continue;
        let s;
        try {
          s = await fs.lstat(path.join(real, n));
        } catch {
          continue;
        }
        if (s.isDirectory()) continue;
        const type = s.isSymbolicLink() ? "symlink" : s.isFile() ? "file" : "other";
        await out({ path: virtualJoin(virtual, n), type, bytes: type === "file" ? Number(s.size) : 0, diskBytes: Number(s.blocks) * 512, files: type === "file" ? 1 : 0, dirs: 0 });
      }
    } finally {
      await dir.close().catch(() => undefined);
    }
  }

}
