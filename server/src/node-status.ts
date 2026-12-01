import type { Hono } from "hono";
import type { Config } from "./config.ts";
import type { UserClaim } from "./auth/identity.ts";
import type { HubNodeStatus, NodeStatus } from "./node-status-types.ts";
import { EventBus } from "./events/bus.ts";
import type { NewEvent } from "./events/types.ts";
import { FanWatch } from "./fanwatch.ts";
import { MacWatch } from "./macwatch.ts";
import { networkKind, parseMounts, readMountTable } from "./mounts.ts";
import type { SizeStore } from "./size-store.ts";

export const NODE_STATUS_PATH = "/api/node-status";
const SNAPSHOT_MS = 10_000;

/** Keep the coverage report that the native watcher already sends. */
export class StatusEventBus extends EventBus {
  private unwatched = new Set<string>();

  unwatchedPaths(): string[] {
    return [...this.unwatched].sort();
  }

  override publish(event: NewEvent): void {
    if (event.kind === "ready") this.unwatched = new Set(event.unwatched);
    if (event.scope === "filesystem" && event.path && event.kind === "reset" && !event.window?.to) {
      this.unwatched.add(event.path);
    }
    super.publish(event);
  }
}

function watcherSnapshot(fan: FanWatch | MacWatch, bus: StatusEventBus): Omit<NodeStatus["watcher"], "coverage"> {
  const status = fan.status() as ReturnType<FanWatch["status"]> & Partial<Pick<NodeStatus["watcher"], "covered" | "unsupported" | "aliases">>;
  const { running, ready, mounts, watched, unwatched, excluded, backlog, lostEvents } = status;
  const covered = status.covered ?? watched;
  const unsupported = status.unsupported ?? 0;
  const aliases = status.aliases ?? 0;
  return {
    kind: fan instanceof MacWatch ? "native" : "fanotify",
    running, ready, mounts, watched, covered, unsupported, aliases, unwatched, excluded, backlog, lostEvents,
    unresolved: fan instanceof FanWatch ? fan.status().helper.unresolved ?? 0 : null,
    unwatchedPaths: running ? bus.unwatchedPaths() : [],
  };
}

function journalSnapshot(bus: StatusEventBus) {
  const { head, oldest, epoch, oldestAgeMs, bytes } = bus.journal;
  return {
    serving: bus.serving,
    epoch: bus.serving ? epoch : null,
    oldestCursor: bus.serving && oldest <= head ? bus.cursorOf(oldest) : null,
    newestCursor: bus.serving && head > 0 ? bus.cursorOf(head) : null,
    oldestAgeMs, bytes,
    subscribers: bus.subscribers(),
    lagMs: bus.lagMs,
    overflows: bus.overflows,
    dropped: bus.droppedLagged,
  };
}

async function readStatus(cfg: Config, sizes: SizeStore, fan: FanWatch | MacWatch, bus: StatusEventBus): Promise<NodeStatus> {
  const table = await readMountTable(cfg.root, cfg.procMounts);
  const mounts = parseMounts(table);
  const nativeCoverage = fan instanceof MacWatch ? fan.mountCoverage() : undefined;
  const paths = [...new Set(["/", ...mounts.map((m) => m.mountpoint), ...(nativeCoverage ?? []).map((m) => m.path)])].sort();
  const roots: NodeStatus["roots"] = [];
  // Read indexed rows in sequence. This request never walks a folder or starts a job.
  for (const path of paths) {
    const row = await sizes.treeTop(path);
    const complete = !!row && !row.partial && row.scanned_at > 0 && row.tot.errors === 0;
    roots.push({
      path,
      scannedAt: row && !row.partial && row.scanned_at > 0 ? row.scanned_at : null,
      fullScan: complete,
      state: !row ? sizes.health().available ? "missing" : "unknown"
        : !complete ? "partial" : await sizes.vouches(path) ? "current" : "stale",
    } as const);
  }

  const watcher = watcherSnapshot(fan, bus);
  const coverage = nativeCoverage ?? mounts.map((m) => {
    return {
      path: m.mountpoint,
      state: !watcher.running || networkKind(m.fstype)
        ? "unwatched" : fan.covers(m.mountpoint) ? "watched" : "unknown",
    } as const;
  });

  return {
    sampledAt: Date.now(),
    sizeStore: sizes.health(),
    roots,
    watcher: { ...watcher, coverage },
    journal: journalSnapshot(bus),
  };
}

/** Registers the full route and returns the reader of the snapshot (the view routes of an account that is not an administrator use it too). */
export function registerNodeStatus(app: Hono, cfg: Config, sizes: SizeStore, fan: FanWatch | MacWatch, bus: StatusEventBus): () => Promise<NodeStatus> {
  let snapshot: NodeStatus | undefined;
  let pending: Promise<NodeStatus> | undefined;
  const read = async () => {
    if (!snapshot || Date.now() - snapshot.sampledAt >= SNAPSHOT_MS) {
      pending ??= readStatus(cfg, sizes, fan, bus).finally(() => { pending = undefined; });
      snapshot = await pending;
    }
    return snapshot;
  };
  app.get(NODE_STATUS_PATH, async (c) => {
    if (cfg.auth && (c.get("user") as UserClaim | undefined)?.admin !== true) {
      return c.json({ error: "administrators only" }, 403);
    }
    return c.json(await read(), 200, { "cache-control": "no-store" });
  });
  return read;
}

/**
 * `view`: the account is not an administrator, so each agent is asked for its view route (status-view.ts). An agent that does not have it
 * (404) or refuses (403) is older than the hub: its node is shown as unavailable, never answered unfiltered.
 */
export async function readHubNodeStatus(nodes: string[], call: (node: string, path: string, init?: RequestInit) => Promise<Response>, signal: AbortSignal, view?: string): Promise<HubNodeStatus[]> {
  return Promise.all(nodes.map(async (node): Promise<HubNodeStatus> => {
    try {
      const response = await call(node, view ?? NODE_STATUS_PATH, { signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) });
      if (view && (response.status === 404 || response.status === 403)) {
        await response.body?.cancel();
        return { node, state: "unavailable", reason: "This agent must be updated before your account can see its node health." };
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return { node, state: "unsupported" };
      }
      if (response.ok) return { node, state: "available", status: await response.json() as NodeStatus };
      await response.body?.cancel();
      return { node, state: "unavailable", reason: `The agent returned HTTP ${response.status}.` };
    } catch {
      return { node, state: "unavailable", reason: "The hub could not read the agent response." };
    }
  }));
}
