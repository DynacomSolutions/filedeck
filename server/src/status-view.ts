import { createHmac, hkdfSync } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Context, Hono } from "hono";
import type { UserClaim } from "./auth/identity.ts";
import type { EventBus } from "./events/bus.ts";
import { Filter, filterFromParams } from "./events/filter.ts";
import type { PressureWatcher } from "./events/pressure.ts";
import { subscriberBody } from "./events/stream.ts";
import { CONTROL_KINDS } from "./events/types.ts";
import { mayOpenFor } from "./group-access.ts";
import type { NodeStatus } from "./node-status-types.ts";
import type { PressureCollector } from "./pressure/collector.ts";
import { parseStartTime } from "./pressure/procio.ts";
import { pressureQuery } from "./pressure/routes.ts";
import type { Consumer, DiskSnapshot, Snapshot } from "./pressure/types.ts";
import type { SizeAccess } from "./props.ts";

/**
 * The status views for an account that is not an administrator (sign-in on): node health, disk pressure and live events, each with only
 * what the account may open. The hub asks these routes, with the `storageView` claim, instead of the full ones; the agent decides, with the
 * same check as folder sizes (`mayOpenFor`: the account's own worker, and for a virtual account its grants).
 * - A drive (a disk, a mount point, a scan root) shows only when the account may open one of its mount points. Every other disk folds into
 *   one "No access" disk with its load only: no device, mount, folder or workload.
 * - A folder (a scan root, a mount, a folder that causes load) shows only when the account may open it.
 * - Every account sees every chart and list. A segment or row shows its name and detail only when the account has access; everything else
 *   is one neutral "No access" segment or row (one for each chart, so the number of hidden parts does not leak) that keeps its size or load,
 *   so the totals stay true, and has no name, path, process, cgroup or workload. The web app says "You do not have access to this" for it.
 * - A workload (a process or a cgroup) is the account's when its process runs as the account's user id, or, for a cgroup, when every one of its
 *   processes does or works in a folder the account may open (`workloadAccess`).
 * - An event shows only when the account may open the folder that holds the entry. The server drops the others (the web app is given one
 *   "No access" line for them, at most once a second): nothing is filtered in the browser.
 * The routes sit on paths that an older agent does not have, so an older agent never answers them unfiltered (the hub shows its node as unavailable).
 */
export const VIEW_PATHS = {
  nodeStatus: "/api/v1/view/node-status",
  changes: "/api/v1/view/changes",
  pressure: "/api/v1/view/pressure",
  diskPressure: "/api/v1/view/disk-pressure",
  diskPressureStream: "/api/v1/view/disk-pressure/stream",
} as const;

/** The full route of each view route, for the hub to choose between them. */
export const VIEW_OF: Record<string, string> = {
  "/api/node-status": VIEW_PATHS.nodeStatus,
  "/api/v1/changes": VIEW_PATHS.changes,
  "/api/v1/pressure": VIEW_PATHS.pressure,
  "/api/v1/disk-pressure": VIEW_PATHS.diskPressure,
  "/api/v1/disk-pressure/stream": VIEW_PATHS.diskPressureStream,
};

/** The name of every part the account has no access to: a disk, a root, a mount, a workload, a filesystem. */
export const RESTRICTED_DISK = "No access";

export type Open = (paths: string[]) => Promise<boolean[]>;

/** The folder check, with `everOpen`: whether the folder was ever answered as open (for the delete of an entry in a folder that is gone since). */
export type OpenCache = Open & {
  everOpen?: (p: string) => boolean;
  /** whether the folder no longer exists (ENOENT): a folder that cannot be opened now for another reason (a revoked mode) is not gone */
  gone?: (p: string) => Promise<boolean>;
};

/** Answers are kept for 30 seconds, so a stream of events asks the account's worker once for each folder, not once for each event. */
export function cachedOpen(open: Open, now: () => number = Date.now, ttlMs = 30_000, cap = 20_000): OpenCache {
  const seen = new Map<string, { ok: boolean; at: number }>();
  const ever = new Set<string>();
  const check: OpenCache = async (paths) => {
    const t = now();
    const ask = [...new Set(paths.filter((p) => {
      const e = seen.get(p);
      return !e || t - e.at >= ttlMs;
    }))];
    if (ask.length) {
      const answers = await open(ask);
      if (seen.size + ask.length > cap) seen.clear();
      if (ever.size + ask.length > cap) ever.clear();
      ask.forEach((p, i) => {
        seen.set(p, { ok: answers[i] === true, at: t });
        if (answers[i] === true) ever.add(p);
      });
    }
    return paths.map((p) => seen.get(p)?.ok === true);
  };
  check.everOpen = (p) => ever.has(p);
  return check;
}

// ---- node health ----

/** The node's status without any scan root, mount or folder that the account may not open; the counts follow what is left. */
export async function viewNodeStatus(status: NodeStatus, open: Open): Promise<NodeStatus> {
  const folders = [...new Set([...status.roots.map((r) => r.path), ...status.watcher.coverage.map((m) => m.path), ...status.watcher.unwatchedPaths])];
  const answers = await open(folders);
  const ok = new Map(folders.map((p, i) => [p, answers[i] === true]));
  const roots: NodeStatus["roots"] = status.roots.filter((r) => ok.get(r.path));
  const coverage: NodeStatus["watcher"]["coverage"] = status.watcher.coverage.filter((m) => ok.get(m.path));
  const unwatchedPaths = status.watcher.unwatchedPaths.filter((p) => ok.get(p));
  const watched = coverage.filter((m) => m.state === "watched").length;
  const unwatched = coverage.filter((m) => m.state === "unwatched").length;
  // what is left out is said once for each list, as "No access", with nothing known about it and no count
  if (roots.length < status.roots.length) roots.push({ path: RESTRICTED_DISK, scannedAt: null, fullScan: false, state: "unknown", restricted: true });
  if (coverage.length < status.watcher.coverage.length) coverage.push({ path: RESTRICTED_DISK, state: "unknown", restricted: true });
  if (unwatchedPaths.length < status.watcher.unwatchedPaths.length) unwatchedPaths.push(RESTRICTED_DISK);
  return {
    ...status,
    roots,
    watcher: {
      ...status.watcher,
      // what the watcher is busy with and has lost would tell how much happened where the account has no access: it is not this account's to see
      backlog: 0, lostEvents: 0,
      mounts: coverage.filter((m) => !m.restricted).length, watched, covered: watched, unsupported: 0, aliases: 0, excluded: 0,
      unwatched,
      unresolved: null, unwatchedPaths, coverage,
    },
    // how many events there were, how old and how large the journal is, how many readers it has, and how far behind and how often it overflowed:
    // all of it counts events of other accounts' folders, so only whether the stream is served stays
    journal: {
      ...status.journal, oldestCursor: null, newestCursor: null, oldestAgeMs: 0, bytes: 0, subscribers: { socket: 0, http: 0, internal: 0 },
      lagMs: 0, overflows: 0, dropped: 0,
    },
  };
}

// ---- disk pressure ----

export interface WorkloadDeps {
  /** the system user id of the account (its own worker's); absent: no workload is the account's by user id */
  uid?: number;
  procRoot: string;
  cgroupRoot: string;
  /** the user id of a process (default: the owner of its folder under `procRoot`); a test gives its own */
  uidOf?: (pid: number) => Promise<number | undefined>;
}

/** Most processes of one cgroup that are looked at; a cgroup with more is not the account's. */
const MAX_CGROUP_PIDS = 256;

/**
 * Whether a workload (a pressure consumer of kind `process` or `cgroup`) is the account's, by the user id and by nothing else. A process is
 * when it runs as the account's user id. A cgroup is when it has processes and every one of them does. A folder that the account can list does
 * not make a workload its own (every account lists `/`, so a service of root with its working folder at `/` would be everyone's), and a virtual
 * account has no user id of its own (`uid` is undefined: it shares its `runAs` user with other accounts), so it owns no workload. Anything
 * that cannot be read is not the account's.
 */
export function workloadAccess(d: WorkloadDeps): (c: Consumer) => Promise<boolean> {
  const uidOf = d.uidOf ?? (async (pid: number): Promise<number | undefined> => fs.stat(path.join(d.procRoot, String(pid))).then((st) => st.uid, () => undefined));
  const mine = async (pid: number): Promise<boolean> => d.uid !== undefined && (await uidOf(pid)) === d.uid;
  return async (c) => {
    try {
      if (c.kind === "process") {
        const m = /^pid:(\d+):(\d+)$/.exec(c.id);
        if (!m || d.uid === undefined) return false;
        const pid = Number(m[1]);
        // the same process, not a later one with the same number
        const start = parseStartTime(await fs.readFile(path.join(d.procRoot, String(pid), "stat"), "utf8"));
        return start === m[2] && (await uidOf(pid)) === d.uid;
      }
      if (c.kind === "cgroup" && c.cgroup && !c.cgroup.split("/").includes("..")) {
        const text = await fs.readFile(path.join(d.cgroupRoot, c.cgroup, "cgroup.procs"), "utf8");
        const pids = text.split("\n").filter((x) => /^\d+$/.test(x)).map(Number);
        if (!pids.length || pids.length > MAX_CGROUP_PIDS) return false;
        for (const pid of pids) if (!(await mine(pid))) return false;
        return true;
      }
    } catch {
      /* unreadable: not the account's */
    }
    return false;
  };
}

/** The load of consumers that the account has no access to, as one consumer: the rates only. */
function foldConsumers(hidden: Consumer[]): Consumer {
  const sum = (key: "rIops" | "wIops" | "rBps" | "wBps") => hidden.reduce((total, c) => total + c[key], 0);
  const events = hidden.reduce((total, c) => total + (c.eventsPerSec ?? 0), 0);
  return {
    kind: "path", id: "restricted", label: RESTRICTED_DISK, restricted: true,
    rIops: sum("rIops"), wIops: sum("wIops"), rBps: sum("rBps"), wBps: sum("wBps"),
    ...(hidden.some((c) => c.eventsPerSec !== undefined) ? { eventsPerSec: events } : {}),
  };
}

/**
 * A pressure snapshot as one account may see it. A disk shows only when the account may open one of its mount points; the others are one
 * "No access" disk with its load. On a shown disk, a consumer shows when it is the account's (a folder it may open, or a workload by
 * `workload`); the others are one "No access" consumer with their load.
 */
export async function viewSnapshot(s: Snapshot, open: Open, o: { disk?: string; top: number; workload?: (c: Consumer) => Promise<boolean> }): Promise<Snapshot> {
  const folders = [...new Set(s.disks.flatMap((d) => [...d.mounts, ...d.consumers.flatMap((c) => (c.kind === "path" && c.path ? [c.path] : []))]))];
  const answers = folders.length ? await open(folders) : [];
  const ok = new Map(folders.map((p, i) => [p, answers[i] === true]));
  const kept: DiskSnapshot[] = [];
  const hidden: DiskSnapshot[] = [];
  for (const disk of s.disks) {
    if (!disk.mounts.some((m) => ok.get(m))) {
      hidden.push(disk);
      continue;
    }
    const own: Consumer[] = [];
    const rest: Consumer[] = [];
    for (const c of disk.consumers) {
      const mine = c.kind === "path" ? !!c.path && ok.get(c.path) === true : o.workload ? await o.workload(c) : false;
      (mine ? own : rest).push(c);
    }
    const consumers = own.slice(0, o.top);
    if (rest.length || own.length > consumers.length) consumers.push(foldConsumers([...rest, ...own.slice(o.top)]));
    kept.push({ ...disk, mounts: disk.mounts.filter((m) => ok.get(m)), consumers });
  }
  const disks = o.disk === undefined ? kept : kept.filter((d) => d.name === o.disk);
  if (hidden.length && o.disk === undefined) {
    const sum = (key: "rIops" | "wIops" | "rBps" | "wBps" | "queueDepth" | "inflight") => hidden.reduce((total, d) => total + d[key], 0);
    disks.push({
      name: RESTRICTED_DISK, dev: "", mounts: [], util: Math.max(...hidden.map((d) => d.util)),
      rIops: sum("rIops"), wIops: sum("wIops"), rBps: sum("rBps"), wBps: sum("wBps"), queueDepth: sum("queueDepth"),
      rAwaitMs: Math.max(...hidden.map((d) => d.rAwaitMs)), wAwaitMs: Math.max(...hidden.map((d) => d.wAwaitMs)), inflight: sum("inflight"),
      consumers: [], restricted: true,
    });
  }
  return { ...s, disks };
}

export interface FsEntry {
  path: string;
  level: string;
  availBytes?: number;
  sizeBytes?: number;
  freePercent?: number;
  loss1h?: number;
  loss6h?: number;
  growthBreach?: boolean;
  at?: number;
  restricted?: true;
}

/** The filesystem levels of the mount points that the account may open, and the rest as one "No access" filesystem with the summed sizes. */
export async function viewFilesystems<T extends FsEntry>(list: T[], open: Open): Promise<T[]> {
  const answers = list.length ? await open(list.map((f) => f.path)) : [];
  const shown = list.filter((_, i) => answers[i] === true);
  const hidden = list.filter((_, i) => answers[i] !== true);
  if (!hidden.length) return shown;
  const sum = (key: "availBytes" | "sizeBytes" | "loss1h" | "loss6h") => hidden.reduce((total, f) => total + (f[key] ?? 0), 0);
  const size = sum("sizeBytes");
  const avail = sum("availBytes");
  const rank = { ok: 0, reserve: 1, critical: 2 } as Record<string, number>;
  const level = hidden.map((f) => f.level).sort((a, b) => (rank[b] ?? 0) - (rank[a] ?? 0))[0]!;
  return [...shown, {
    path: RESTRICTED_DISK, level, availBytes: avail, sizeBytes: size, freePercent: size ? Math.round((avail / size) * 1000) / 10 : 0,
    loss1h: sum("loss1h"), loss6h: sum("loss6h"), growthBreach: hidden.some((f) => f.growthBreach), at: Math.max(...hidden.map((f) => f.at ?? 0)), restricted: true,
  } as unknown as T];
}

// ---- opaque cursors ----

/**
 * The cursors of the view stream. The agent's own cursor is a global counter, so the gaps between the cursors an account sees would tell how
 * many events it was not shown. Each account's stream therefore carries its own cursors: the sequence number is put through a keyed
 * permutation (a Feistel network on 50 bits, walked until it fits the 15 digits the hub accepts, key from the agent token and the account),
 * so a cursor keeps the shape `<node>:<epoch>:<digits>` and the hub can pass it back as `since`, but its digits say nothing about the count.
 */
const SEQ_LIMIT = 1_000_000_000_000_000n;
const HALF_MASK = (1n << 25n) - 1n;
const FEISTEL_ROUNDS = 12;

/** The key of an account's cursors. Without the agent token there is no secret, and no key: there is no public fallback. */
export function viewCursorKey(token: string | undefined, claim: Pick<UserClaim, "kind" | "name">): Buffer {
  if (!token) throw new Error("the view cursors need the agent token");
  return Buffer.from(hkdfSync("sha256", token, "", `filedeck-view-cursor-v1:${claim.kind}:${claim.name}`, 32));
}

const feistel = (key: Buffer, round: number, x: bigint): bigint =>
  BigInt(createHmac("sha256", key).update(`${round}:${x}`).digest().readUInt32BE(0)) & HALF_MASK;

function permute(key: Buffer, v: bigint, forward: boolean): bigint {
  let x = v;
  do {
    let l = x >> 25n;
    let r = x & HALF_MASK;
    if (forward) for (let i = 0; i < FEISTEL_ROUNDS; i++) [l, r] = [r, l ^ feistel(key, i, r)];
    else for (let i = FEISTEL_ROUNDS - 1; i >= 0; i--) [l, r] = [r ^ feistel(key, i, l), l];
    x = (l << 25n) | r;
  } while (x >= SEQ_LIMIT);
  return x;
}

const CURSOR = /^(.+):([0-9a-z]{1,16}):(\d{1,15})$/;

/** `<node>:<epoch>:<seq>` with its sequence number made opaque for this account; other text is returned as it is. */
export function sealCursor(cursor: string, key: Buffer): string {
  const m = CURSOR.exec(cursor);
  return m ? `${m[1]}:${m[2]}:${permute(key, BigInt(m[3]!), true)}` : cursor;
}

/** The agent's cursor of a sealed one, or undefined when it is not one of this account's. */
export function openCursor(sealed: string, key: Buffer): string | undefined {
  const m = CURSOR.exec(sealed);
  return m ? `${m[1]}:${m[2]}:${permute(key, BigInt(m[3]!), false)}` : undefined;
}

// ---- live events ----

/** Whether the account may see the entry `p`: it may open the folder that holds it (or, for a folder, the folder itself). */
async function entryVisible(open: OpenCache, p: string, dir: boolean, kind: string): Promise<boolean> {
  const parent = path.posix.dirname(p);
  const [inParent, itself] = await open(dir && parent !== p ? [parent, p] : [parent]);
  if (inParent === true || (dir && itself === true)) return true;
  // a delete after its folder is gone (and only then: not after a revoked mode): the folder cannot be opened now, but the account could before
  if (kind !== "delete") return false;
  if (open.everOpen?.(parent) === true && (await open.gone?.(parent)) === true) return true;
  return dir && open.everOpen?.(p) === true && (await open.gone?.(p)) === true;
}

/** The folders a change line makes `viewChangeLines` ask about: the stream asks for all of a chunk at once. */
export function changePaths(line: string): string[] {
  try {
    const e = JSON.parse(line) as Record<string, unknown>;
    const kind = typeof e.kind === "string" ? e.kind : "";
    const p = typeof e.path === "string" ? e.path : undefined;
    if (CONTROL_KINDS.has(kind)) return kind === "ready" && Array.isArray(e.unwatched) ? e.unwatched.filter((x): x is string => typeof x === "string") : e.scope === "filesystem" && p ? [p] : [];
    if (kind === "pressure") return p ? [p] : [];
    return [p, typeof e.from === "string" ? e.from : undefined].flatMap((x) => (x ? [path.posix.dirname(x), x] : []));
  } catch {
    return [];
  }
}

/**
 * One line of the change stream for one account (`key`: its cursor key): the line as it is (with its cursor made opaque), a changed copy, or
 * null (dropped; `hidden` says it was an event the account has no access to). Control lines that name no path pass. A control line for a
 * filesystem that the account may not open is dropped, and `ready` lists only the mounts it may open. A move keeps what the account may see:
 * both ends, or a delete of the old place, or only the new place. Nothing the account may not see is kept.
 */
export async function viewChangeLines(line: string, open: OpenCache, key?: Buffer): Promise<{ out: string | null; hidden: boolean }> {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { out: null, hidden: false };
  }
  if (!e || typeof e !== "object") return { out: null, hidden: false };
  const seal = (v: Record<string, unknown>): string => {
    if (key && typeof v.cursor === "string") v = { ...v, cursor: sealCursor(v.cursor, key) };
    if (key && v.cursors && typeof v.cursors === "object") {
      v = { ...v, cursors: Object.fromEntries(Object.entries(v.cursors as Record<string, unknown>).map(([n, c]) => [n, typeof c === "string" ? sealCursor(c, key) : c])) };
    }
    return JSON.stringify(v);
  };
  const kind = typeof e.kind === "string" ? e.kind : "";
  const p = typeof e.path === "string" ? e.path : undefined;
  if (CONTROL_KINDS.has(kind)) {
    if (kind === "ready" && Array.isArray(e.unwatched)) {
      const mounts = e.unwatched.filter((x): x is string => typeof x === "string");
      const answers = mounts.length ? await open(mounts) : [];
      return { out: seal({ ...e, unwatched: mounts.filter((_, i) => answers[i] === true) }), hidden: false };
    }
    if (e.scope === "filesystem" && p !== undefined) return (await open([p]))[0] === true ? { out: seal(e), hidden: false } : { out: null, hidden: true };
    return { out: seal(e), hidden: false };
  }
  if (kind === "pressure") return p !== undefined && (await open([p]))[0] === true ? { out: seal(e), hidden: false } : { out: null, hidden: true };
  if (p === undefined) return kind === "ping" || kind === "lagged" ? { out: seal(e), hidden: false } : { out: null, hidden: false };
  const dir = e.dir === true;
  const from = typeof e.from === "string" ? e.from : undefined;
  const here = await entryVisible(open, p, dir, kind);
  const there = from !== undefined ? await entryVisible(open, from, dir, kind) : false;
  if (here && (from === undefined || there)) return { out: seal(e), hidden: false };
  if (here) {
    const { from: _from, fromLabels: _labels, ...rest } = e;
    return { out: seal(rest), hidden: false };
  }
  if (there && from !== undefined) {
    // moved out of view: the account sees the entry go away, and not where it went (`labels` describe the hidden new place: only `fromLabels` stay)
    const { from: _from, fromLabels, labels: _l, ...rest } = e;
    return { out: seal({ ...rest, kind: "delete", path: from, ...(fromLabels ? { labels: fromLabels } : {}) }), hidden: false };
  }
  return { out: null, hidden: true };
}

/** A visible line, kept when it passes the account's own filter (prefix, glob, labels, kind, type); a ping and a `lagged` line always pass. */
export function matchesWanted(line: string, wanted: Filter): string | null {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const kind = typeof e.kind === "string" ? e.kind : "";
  if (kind === "ping" || kind === "lagged") return line;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const labels = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, string>) : undefined);
  return wanted.match({ kind: kind as never, dir: e.dir === true, path: str(e.path), from: str(e.from), labels: labels(e.labels), fromLabels: labels(e.fromLabels) }) ? line : null;
}

/** `viewChangeLines` without the account's cursor key (cursors stay the agent's): the line to send, or null. */
export async function viewChangeLine(line: string, open: OpenCache): Promise<string | null> {
  return (await viewChangeLines(line, open)).out;
}

/**
 * An NDJSON body with `keep` applied to each line: it gives the line to send, or null to drop it. `prepare` is given all the lines of a chunk
 * first (so the folder checks of the chunk go out as one call). A line that is too long ends the stream.
 */
export function filterNdjson(
  body: ReadableStream<Uint8Array>,
  keep: (line: string) => Promise<string | null>,
  prepare?: (lines: string[]) => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let rest = "";
  return new ReadableStream<Uint8Array>(
    {
      async pull(ctl) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            const tail = rest;
            rest = "";
            const last = tail.trim() ? await keep(tail) : null;
            if (last !== null) ctl.enqueue(encoder.encode(last + "\n"));
            ctl.close();
            return;
          }
          rest += decoder.decode(value, { stream: true });
          if (rest.length > 4 * 1024 * 1024) {
            // a line that long is not an event: end the stream rather than hold it
            await reader.cancel().catch(() => undefined);
            ctl.error(new Error("line too long"));
            return;
          }
          const lines = rest.split("\n");
          rest = lines.pop() ?? "";
          const whole = lines.filter((l) => l.trim());
          await prepare?.(whole);
          let out = "";
          for (const l of whole) {
            const kept = await keep(l);
            if (kept !== null) out += kept + "\n";
          }
          if (out) {
            ctl.enqueue(encoder.encode(out));
            return;
          }
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

// ---- routes ----

export interface StatusViewDeps {
  auth: boolean;
  node: string;
  /** the agent token: the cursors of an account's event stream are made opaque with a key from it */
  token?: string;
  access: Pick<SizeAccess, "canList" | "inside" | "uid"> | undefined;
  /** whether a folder (an agent path) no longer exists: ENOENT, and nothing else */
  gone?: (p: string) => Promise<boolean>;
  /** where the processes and the cgroups are (the pressure collector's roots), to tell which workloads are the account's */
  procRoot?: string;
  cgroupRoot?: string;
  /** the node's status, as the full route reads it */
  status: () => Promise<NodeStatus>;
  bus: EventBus;
  collector?: PressureCollector;
  fsPressure?: PressureWatcher;
}

/** At most this many pressure streams are open for one account (one account cannot use up the others' share). */
const MAX_STREAMS_PER_ACCOUNT = 32;
/** The "No access" line of an event stream is sent at most this often: it says that events were hidden, never how many. */
const NO_ACCESS_EVERY_MS = 1000;

/**
 * The view routes of an agent (`VIEW_PATHS`). Each needs the `storageView` claim, which only the hub sends, for an account that is not an
 * administrator. With sign-in off there is no account whose folders could be checked: the routes refuse (fail closed), and the hub shows the
 * node as unavailable to an account that is not an administrator.
 */
export function registerStatusViewRoutes(app: Hono, o: StatusViewDeps): void {
  const gate = (c: Context): Response | null => {
    if (!o.auth) return c.json({ error: "sign-in is off on this agent: no view for an account" }, 403);
    if ((c.get("user") as UserClaim | undefined)?.storageView !== true) return c.json({ error: "no storage view for this caller" }, 403);
    return null;
  };
  const openFor = (c: Context): OpenCache => {
    const open = cachedOpen(mayOpenFor(c, o.access));
    open.gone = o.gone;
    return open;
  };
  const claimOf = (c: Context) => c.get("user") as UserClaim;
  const NDJSON = { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" };
  const JSON_HEAD = { "cache-control": "no-store" };

  app.get(VIEW_PATHS.nodeStatus, async (c) => {
    const no = gate(c);
    if (no) return no;
    return c.json(await viewNodeStatus(await o.status(), openFor(c)), 200, JSON_HEAD);
  });

  app.get(VIEW_PATHS.changes, async (c) => {
    const no = gate(c);
    if (no) return no;
    const q = new URL(c.req.url).searchParams;
    const open = openFor(c);
    // no secret, no cursors: fail closed
    if (!o.token) return c.json({ error: "the view stream needs the agent token" }, 503);
    const key = viewCursorKey(o.token, claimOf(c));
    const sealed = q.get("since");
    const since = sealed ? openCursor(sealed, key) : undefined;
    if (sealed && !since) return c.json({ error: "since is a cursor from this stream" }, 400);
    // The bus is asked with the kind and the type only. The prefix, the glob and the labels are applied below, to what the account may see: a
    // filter on a folder the account has no access to would otherwise decide when a "No access" line or a ping comes, and tell when a
    // hidden file that matches it changes.
    const wanted = filterFromParams(q);
    const wide = new Filter({ ...(wanted.spec.kind ? { kind: wanted.spec.kind } : {}), ...(wanted.spec.type ? { type: wanted.spec.type } : {}) });
    const sub = await o.bus.subscribe(wide, since, "http");
    let lastNoAccess = 0;
    const keep = async (line: string) => {
      const r = await viewChangeLines(line, open, key);
      if (r.out === null) {
        // (what is hidden does not depend on the filter, so neither does this line; it has no time: the moment is the line's place in the stream)
        if (r.hidden && Date.now() - lastNoAccess >= NO_ACCESS_EVERY_MS) {
          lastNoAccess = Date.now();
          return JSON.stringify({ kind: "noaccess" });
        }
        return null;
      }
      return matchesWanted(r.out, wanted);
    };
    const prepare = async (lines: string[]) => {
      const paths = [...new Set(lines.flatMap(changePaths))];
      if (paths.length) await open(paths);
    };
    return new Response(filterNdjson(subscriberBody(sub, c.req.raw.signal), keep, prepare), { headers: NDJSON });
  });

  const fsPressure = o.fsPressure;
  if (fsPressure) {
    app.get(VIEW_PATHS.pressure, async (c) => {
      const no = gate(c);
      if (no) return no;
      const list: FsEntry[] = await viewFilesystems<FsEntry>(await fsPressure.current(), openFor(c));
      return c.json({
        node: o.node, at: Date.now(),
        filesystems: list.map(({ path: p, level, availBytes, sizeBytes, freePercent, loss1h, loss6h, growthBreach, at, restricted }) => ({ path: p, level, availBytes, sizeBytes, freePercent, loss1h, loss6h, growthBreach, at, ...(restricted ? { restricted } : {}) })),
      }, 200, JSON_HEAD);
    });
  }

  const collector = o.collector;
  if (collector) {
    /** the snapshot as the full route would write it for everything, then this account's part of it */
    const shown = async (c: Context, s: Snapshot, open: OpenCache, q: { disk?: string; top: number }) => {
      const uid = await o.access?.uid?.(c);
      const workload = workloadAccess({ uid, procRoot: o.procRoot ?? "/proc", cgroupRoot: o.cgroupRoot ?? "/sys/fs/cgroup" });
      return JSON.stringify(await viewSnapshot(JSON.parse(collector.format(s, undefined, 100)) as Snapshot, open, { ...q, workload }));
    };
    app.get(VIEW_PATHS.diskPressure, async (c) => {
      const no = gate(c);
      if (no) return no;
      const q = pressureQuery(new URL(c.req.url).searchParams);
      if ("error" in q) return c.json({ error: q.error }, 400);
      const s = await collector.read(c.req.raw.signal);
      if (!s) return c.json({ error: "no sample yet" }, 503);
      return new Response(await shown(c, s, openFor(c), q), { headers: { "content-type": "application/json", ...JSON_HEAD } });
    });
    const openStreams = new Map<string, number>();
    app.get(VIEW_PATHS.diskPressureStream, (c) => {
      const no = gate(c);
      if (no) return no;
      const q = pressureQuery(new URL(c.req.url).searchParams);
      if ("error" in q) return c.json({ error: q.error }, 400);
      const who = `${claimOf(c).kind}:${claimOf(c).name}`;
      if ((openStreams.get(who) ?? 0) >= MAX_STREAMS_PER_ACCOUNT) return c.json({ error: "too many pressure streams" }, 429);
      const may = openFor(c);
      const signal = c.req.raw.signal;
      let leave: (() => void) | undefined;
      let wake: (() => void) | undefined;
      let latest: Snapshot | undefined;
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        const n = (openStreams.get(who) ?? 1) - 1;
        if (n > 0) openStreams.set(who, n);
        else openStreams.delete(who);
        leave?.();
        wake?.();
      };
      openStreams.set(who, (openStreams.get(who) ?? 0) + 1);
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>(
        {
          start(ctl) {
            ctl.enqueue(enc.encode('{"type":"ready"}\n'));
            signal.addEventListener("abort", end, { once: true });
            leave = collector.subscribe((s) => {
              latest = s;
              wake?.();
            });
          },
          async pull(ctl) {
            while (!latest && !closed) await new Promise<void>((r) => (wake = r));
            wake = undefined;
            const s = latest;
            latest = undefined;
            if (!s || closed) {
              end();
              try {
                ctl.close();
              } catch {
                /* already closed */
              }
              return;
            }
            try {
              ctl.enqueue(enc.encode((await shown(c, s, may, q)) + "\n"));
            } catch (e) {
              end();
              ctl.error(e);
            }
          },
          cancel: end,
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { headers: NDJSON });
    });
  }
}
