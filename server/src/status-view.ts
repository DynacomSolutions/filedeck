import path from "node:path";
import type { Context, Hono } from "hono";
import type { UserClaim } from "./auth/identity.ts";
import type { EventBus } from "./events/bus.ts";
import { filterFromParams } from "./events/filter.ts";
import type { PressureWatcher } from "./events/pressure.ts";
import { subscriberBody } from "./events/stream.ts";
import { CONTROL_KINDS } from "./events/types.ts";
import { mayOpenFor } from "./group-access.ts";
import type { NodeStatus } from "./node-status-types.ts";
import type { PressureCollector } from "./pressure/collector.ts";
import { pressureQuery } from "./pressure/routes.ts";
import type { Consumer, DiskSnapshot, Snapshot } from "./pressure/types.ts";
import type { SizeAccess } from "./props.ts";

/**
 * The status views for an account that is not an administrator (sign-in on): node health, disk pressure and live events, each with only
 * what the account may open. The hub asks these routes, with the `storageView` claim, instead of the full ones; the agent decides, with the
 * same check as folder sizes (`mayOpenFor`: the account's own worker, and for a virtual account its grants).
 * - A drive (a disk, a mount point, a scan root) shows only when the account may open one of its mount points. Every other disk folds into
 *   one "Other (no access)" disk with its load only: no device, mount, folder or workload.
 * - A folder (a scan root, a mount, a folder that causes load) shows only when the account may open it.
 * - Workloads (cgroups and processes) are not drives or folders, and they name other accounts' work: only administrators see them.
 * - An event shows only when the account may open the folder that holds the entry. The server drops the others: nothing is filtered in the browser.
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

export const RESTRICTED_DISK = "Other (no access)";

export type Open = (paths: string[]) => Promise<boolean[]>;

/** Answers are kept for 30 seconds, so a stream of events asks the account's worker once for each folder, not once for each event. */
export function cachedOpen(open: Open, now: () => number = Date.now, ttlMs = 30_000, cap = 20_000): Open {
  const seen = new Map<string, { ok: boolean; at: number }>();
  return async (paths) => {
    const t = now();
    const ask = [...new Set(paths.filter((p) => {
      const e = seen.get(p);
      return !e || t - e.at >= ttlMs;
    }))];
    if (ask.length) {
      const answers = await open(ask);
      if (seen.size + ask.length > cap) seen.clear();
      ask.forEach((p, i) => seen.set(p, { ok: answers[i] === true, at: t }));
    }
    return paths.map((p) => seen.get(p)?.ok === true);
  };
}

// ---- node health ----

/** The node's status without any scan root, mount or folder that the account may not open; the counts follow what is left. */
export async function viewNodeStatus(status: NodeStatus, open: Open): Promise<NodeStatus> {
  const folders = [...new Set([...status.roots.map((r) => r.path), ...status.watcher.coverage.map((m) => m.path), ...status.watcher.unwatchedPaths])];
  const answers = await open(folders);
  const ok = new Map(folders.map((p, i) => [p, answers[i] === true]));
  const roots = status.roots.filter((r) => ok.get(r.path));
  const coverage = status.watcher.coverage.filter((m) => ok.get(m.path));
  const unwatchedPaths = status.watcher.unwatchedPaths.filter((p) => ok.get(p));
  const watched = coverage.filter((m) => m.state === "watched").length;
  return {
    ...status,
    roots,
    watcher: {
      ...status.watcher,
      mounts: coverage.length, watched, covered: watched, unsupported: 0, aliases: 0, excluded: 0,
      unwatched: coverage.filter((m) => m.state === "unwatched").length,
      unresolved: null, unwatchedPaths, coverage,
    },
    // what other accounts do (how many readers, how large the journal) is not this account's to see
    journal: { ...status.journal, bytes: 0, subscribers: { socket: 0, http: 0, internal: 0 } },
  };
}

// ---- disk pressure ----

/** A pressure snapshot with only the disks, and the folders that load them, that the account may open. */
export async function viewSnapshot(s: Snapshot, open: Open, o: { disk?: string; top: number }): Promise<Snapshot> {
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
    const consumers = disk.consumers.filter((c): c is Consumer => c.kind === "path" && !!c.path && ok.get(c.path) === true);
    kept.push({ ...disk, mounts: disk.mounts.filter((m) => ok.get(m)), consumers: consumers.slice(0, o.top) });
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

/** The filesystem levels of the mount points that the account may open. */
export async function viewFilesystems<T extends { path: string }>(list: T[], open: Open): Promise<T[]> {
  const answers = list.length ? await open(list.map((f) => f.path)) : [];
  return list.filter((_, i) => answers[i] === true);
}

// ---- live events ----

/** Whether the account may see the entry `p`: it may open the folder that holds it (or, for a folder, the folder itself). */
async function entryVisible(open: Open, p: string, dir: boolean): Promise<boolean> {
  const parent = path.posix.dirname(p);
  const [inParent, itself] = await open(dir && parent !== p ? [parent, p] : [parent]);
  return inParent === true || (dir && itself === true);
}

/**
 * One line of the change stream for one account: the line as it is, a changed copy, or null (the line is dropped). Control lines that name
 * no path pass. A control line for a filesystem that the account may not open is dropped, and `ready` lists only the mounts it may open.
 * A move keeps what the account may see: both ends, or a delete of the old place, or only the new place. Nothing the account may not see is kept.
 */
export async function viewChangeLine(line: string, open: Open): Promise<string | null> {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!e || typeof e !== "object") return null;
  const kind = typeof e.kind === "string" ? e.kind : "";
  const p = typeof e.path === "string" ? e.path : undefined;
  if (CONTROL_KINDS.has(kind)) {
    if (kind === "ready" && Array.isArray(e.unwatched)) {
      const mounts = e.unwatched.filter((x): x is string => typeof x === "string");
      const answers = mounts.length ? await open(mounts) : [];
      return JSON.stringify({ ...e, unwatched: mounts.filter((_, i) => answers[i] === true) });
    }
    if (e.scope === "filesystem" && p !== undefined) return (await open([p]))[0] === true ? line : null;
    return line;
  }
  if (kind === "pressure") return p !== undefined && (await open([p]))[0] === true ? line : null;
  if (p === undefined) return kind === "ping" || kind === "lagged" ? line : null;
  const dir = e.dir === true;
  const from = typeof e.from === "string" ? e.from : undefined;
  const here = await entryVisible(open, p, dir);
  const there = from !== undefined ? await entryVisible(open, from, dir) : false;
  if (here && (from === undefined || there)) return line;
  if (here) {
    const { from: _from, fromLabels: _labels, ...rest } = e;
    return JSON.stringify(rest);
  }
  if (there && from !== undefined) {
    // moved out of view: the account sees the entry go away, and not where it went
    const { from: _from, fromLabels, labels: _l, ...rest } = e;
    return JSON.stringify({ ...rest, kind: "delete", path: from, ...(fromLabels ? { labels: fromLabels } : {}) });
  }
  return null;
}

/** An NDJSON body with `keep` applied to each line: it gives the line to send, or null to drop it. A line that fails ends the stream. */
export function filterNdjson(body: ReadableStream<Uint8Array>, keep: (line: string) => Promise<string | null>): ReadableStream<Uint8Array> {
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
          let out = "";
          for (const l of lines) {
            if (!l.trim()) continue;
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
  access: Pick<SizeAccess, "canList" | "inside"> | undefined;
  /** the node's status, as the full route reads it */
  status: () => Promise<NodeStatus>;
  bus: EventBus;
  collector?: PressureCollector;
  fsPressure?: PressureWatcher;
}

/**
 * The view routes of an agent (`VIEW_PATHS`). Each needs the `storageView` claim, which only the hub sends, for an account that is not an
 * administrator. With sign-in off every folder is open and the routes answer the whole view.
 */
export function registerStatusViewRoutes(app: Hono, o: StatusViewDeps): void {
  const gate = (c: Context): Response | null => {
    if (o.auth && (c.get("user") as UserClaim | undefined)?.storageView !== true) return c.json({ error: "no storage view for this caller" }, 403);
    return null;
  };
  const openFor = (c: Context): Open => (o.auth ? cachedOpen(mayOpenFor(c, o.access)) : async (paths) => paths.map(() => true));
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
    const sub = await o.bus.subscribe(filterFromParams(q), q.get("since") || undefined, "http");
    return new Response(filterNdjson(subscriberBody(sub, c.req.raw.signal), (line) => viewChangeLine(line, open)), { headers: NDJSON });
  });

  const fsPressure = o.fsPressure;
  if (fsPressure) {
    app.get(VIEW_PATHS.pressure, async (c) => {
      const no = gate(c);
      if (no) return no;
      const list = await viewFilesystems(await fsPressure.current(), openFor(c));
      return c.json({
        node: o.node, at: Date.now(),
        filesystems: list.map(({ path: p, level, availBytes, sizeBytes, freePercent, loss1h, loss6h, growthBreach, at }) => ({ path: p, level, availBytes, sizeBytes, freePercent, loss1h, loss6h, growthBreach, at })),
      }, 200, JSON_HEAD);
    });
  }

  const collector = o.collector;
  if (collector) {
    /** the snapshot as the full route would write it for everything, then this account's part of it */
    const shown = async (s: Snapshot, open: Open, q: { disk?: string; top: number }) =>
      JSON.stringify(await viewSnapshot(JSON.parse(collector.format(s, undefined, 100)) as Snapshot, open, q));
    app.get(VIEW_PATHS.diskPressure, async (c) => {
      const no = gate(c);
      if (no) return no;
      const q = pressureQuery(new URL(c.req.url).searchParams);
      if ("error" in q) return c.json({ error: q.error }, 400);
      const s = await collector.read(c.req.raw.signal);
      if (!s) return c.json({ error: "no sample yet" }, 503);
      return new Response(await shown(s, openFor(c), q), { headers: { "content-type": "application/json", ...JSON_HEAD } });
    });
    let open = 0;
    app.get(VIEW_PATHS.diskPressureStream, (c) => {
      const no = gate(c);
      if (no) return no;
      const q = pressureQuery(new URL(c.req.url).searchParams);
      if ("error" in q) return c.json({ error: q.error }, 400);
      if (open >= 32) return c.json({ error: "too many pressure streams" }, 429);
      const may = openFor(c);
      const signal = c.req.raw.signal;
      let leave: (() => void) | undefined;
      let wake: (() => void) | undefined;
      let latest: Snapshot | undefined;
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        open--;
        leave?.();
        wake?.();
      };
      open++;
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
              ctl.enqueue(enc.encode((await shown(s, may, q)) + "\n"));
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
