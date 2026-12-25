import type { Awaitable } from "./hub-store/index.ts";
import { SqliteWriteUnavailable, sqliteWriteUnavailable } from "./hub-store/sqlite-fence.ts";
import type { Hono } from "hono";
import { OpQueue, OpError, type OpQueueDeps, type Choice, type ConflictPolicy, type Loc, type OpSpec, type SyncStep } from "./ops-queue.ts";
import type { Target } from "./hub.ts";
import { currentUser } from "./auth/context.ts";
import { SOURCE_READ_ONLY } from "./auth/source-grants.ts";

const MAX_ITEMS = 10_000;
const POLICIES = new Set(["ask", "skip", "overwrite", "rename"]);

/**
 * Hub job queue API for bulk operations:
 *   POST   /api/ops/jobs                {op, items|steps, dst?, conflict?}
 *   GET    /api/ops/jobs                summaries
 *   GET    /api/ops/jobs/:id            with per-item progress
 *   POST   /api/ops/jobs/:id/{pause,resume,cancel}
 *   POST   /api/ops/jobs/:id/resolve    {action: skip|overwrite|rename, all?}
 *   DELETE /api/ops/jobs/:id            forget a finished job
 *
 * With auth on, a job belongs to the account that started it: it runs as that account, and only that account and admins see
 * or steer it (a job someone else may not see answers 404, as if it did not exist). `mayUse` says whether the caller may use
 * a node; a job naming one it may not is refused with 403 before it starts. `mayChange` says whether the caller may change things
 * there (false for a network source it has read-only): a job that would remove from such a source (a move's items, trash, delete, a
 * sync's trash step) is refused with 403 before it starts, so a move out of it copies nothing.
 */
export function registerOps(app: Hono, agents: Map<string, Target>, isSource: (node: string) => boolean, shared?: OpQueueDeps["shared"], mayUse: (node: string) => Awaitable<boolean> = () => true, mayChange: (node: string) => Awaitable<boolean> = () => true, access?: OpQueueDeps["access"]): OpQueue {
  const queue = new OpQueue({ agents, isSource, shared, access });

  const abs = (p: unknown, what: string): string => {
    if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0")) throw new OpError(400, `${what} must be an absolute path`);
    return p;
  };
  const node = async (n: unknown): Promise<string> => {
    // a node the caller may not use and one that does not exist look the same, so hidden node names stay hidden
    if (typeof n === "string" && !(await mayUse(n))) throw new OpError(403, "no access to this machine");
    if (typeof n !== "string" || !agents.has(n)) throw new OpError(404, `unknown node ${String(n)}`);
    return n;
  };
  const loc = async (v: unknown, what: string): Promise<Loc> => {
    const o = v as Partial<Loc> | null;
    const p = abs(o?.path, what);
    if (p === "/") throw new OpError(400, `${what} cannot be the root`);
    return { node: await node(o?.node), path: p };
  };
  /** A destination folder: a job that writes into a node the caller may only read (or an object store) is refused before it starts. */
  const dest = async (v: unknown) => {
    const o = v as { node?: unknown; dir?: unknown } | null;
    return changes({ node: await node(o?.node), dir: abs(o?.dir, "dst.dir") });
  };
  const list = async <T,>(v: unknown, what: string, f: (x: unknown) => Awaitable<T>): Promise<T[]> => {
    if (!Array.isArray(v) || v.length === 0 || v.length > MAX_ITEMS) throw new OpError(400, `${what} must be a list of 1 to ${MAX_ITEMS} entries`);
    const out: T[] = [];
    for (const item of v) out.push(await f(item));
    return out;
  };

  /** A location the job removes from, renames on or writes into: refused when the caller has that network source read-only. */
  const changes = async <T extends { node: string }>(l: T): Promise<T> => {
    if (!(await mayChange(l.node))) throw new OpError(403, SOURCE_READ_ONLY);
    return l;
  };

  async function parseCleanupTrash(o: Record<string, unknown>): Promise<OpSpec> {
    if (o.items !== undefined) {
      return { op: "trash", items: await list(o.items, "items", async (x) => changes(await loc(x, "item"))) };
    }
    const n = await node(o.node);
    const items = await list(o.paths, "paths", async (p) => changes(await loc({ node: n, path: p }, "path")));
    return { op: "trash", items };
  }

  async function parse(b: unknown): Promise<OpSpec> {
    const o = b as Record<string, unknown> | null;
    if (!o || typeof o !== "object") throw new OpError(400, "invalid JSON body");
    if (o.op === undefined && o.kind === "trash") return parseCleanupTrash(o);
    switch (o.op) {
      case "copy":
      case "move": {
        const conflict = (o.conflict ?? "ask") as string;
        if (!POLICIES.has(conflict)) throw new OpError(400, "conflict must be ask, skip, overwrite or rename");
        const items = await list(o.items, "items", (x) => loc(x, "item"));
        // a move removes its items at the end
        if (o.op === "move") for (const item of items) await changes(item);
        return { op: o.op, items, dst: await dest(o.dst), conflict: conflict as ConflictPolicy, preserveTimes: o.preserveTimes === true };
      }
      case "trash":
      case "delete":
        return { op: o.op, items: await list(o.items, "items", async (x) => changes(await loc(x, "item"))) };
      case "sync": {
        const steps = await list(o.steps, "steps", async (x): Promise<SyncStep> => {
          const s = x as Record<string, unknown> | null;
          if (s?.kind === "mkdir" || s?.kind === "trash") {
            const step: SyncStep & { node: string } = { kind: s.kind, node: await node(s.node), path: abs(s.path, "path") };
            // a trash step removes from its node, a mkdir step writes into it
            return changes(step);
          }
          if (s?.kind === "copy") {
            const bytes = typeof s.bytes === "number" && s.bytes >= 0 ? s.bytes : undefined;
            return { kind: "copy", src: await loc(s.src, "src"), dst: await dest(s.dst), ...(bytes !== undefined ? { bytes } : {}) };
          }
          throw new OpError(400, "unknown sync step");
        });
        return { op: "sync", steps, ...(typeof o.title === "string" ? { title: o.title.slice(0, 200) } : {}) };
      }
    }
    throw new OpError(400, "op must be copy, move, trash, delete or sync");
  }

  const fail = (e: unknown) => {
    if (e instanceof SqliteWriteUnavailable) return sqliteWriteUnavailable();
    const m = e instanceof OpError ? e : new OpError(400, "bad request");
    return Response.json({ error: m.message }, { status: m.status });
  };

  app.post("/api/ops/jobs", async (c) => {
    try {
      const spec = await parse(await c.req.json().catch(() => null));
      return c.json(queue.create(spec, currentUser()), 202);
    } catch (e) {
      return fail(e);
    }
  });
  app.post("/api/cleanup", async (c) => {
    try {
      const b = await c.req.json().catch(() => null);
      if (!b || typeof b !== "object") throw new OpError(400, "invalid JSON body");
      const spec = await parseCleanupTrash(b as Record<string, unknown>);
      return c.json(queue.create(spec, currentUser()), 202);
    } catch (e) {
      return fail(e);
    }
  });
  const storeBusy = (c: import("hono").Context) => {
    c.header("retry-after", "2");
    return c.json({ error: "The shared job store does not answer yet; try again in a few seconds." }, 503);
  };
  app.get("/api/ops/jobs", async (c) => {
    // the store answers within a limit; a late database leaves the copy that this hub holds
    if (!(await queue.fresh(250)) && !queue.hasCopy()) return storeBusy(c);
    return c.json({ jobs: queue.list(currentUser()) });
  });
  // every route on one job: a job the caller may not see is not found
  const own = async (c: import("hono").Context, next: () => Promise<void>) => {
    const id = c.req.param("id") ?? "";
    // a job that another hub made a moment ago is not in the shared copy yet: an unknown id reads the store at once
    const known = queue.has(id);
    // an id that the copy does not know cannot be called missing while the store does not answer
    if (!(await queue.fresh(known ? 250 : 0)) && !known) return storeBusy(c);
    return queue.visible(id, currentUser()) ? next() : c.json({ error: "not found" }, 404);
  };
  app.use("/api/ops/jobs/:id", own);
  app.use("/api/ops/jobs/:id/*", own);
  const one = (fn: (id: string) => unknown) => (c: import("hono").Context) => {
    const v = fn(c.req.param("id") ?? "");
    return v ? c.json(v) : c.json({ error: "not found" }, 404);
  };
  app.get("/api/ops/jobs/:id", one((id) => queue.get(id)));
  app.post("/api/ops/jobs/:id/pause", one((id) => queue.pause(id)));
  app.post("/api/ops/jobs/:id/resume", one((id) => queue.resume(id)));
  app.post("/api/ops/jobs/:id/cancel", one((id) => queue.cancel(id)));
  app.post("/api/ops/jobs/:id/resolve", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { action?: string; all?: boolean } | null;
    if (!b || !["skip", "overwrite", "rename"].includes(b.action ?? "")) return c.json({ error: "action must be skip, overwrite or rename" }, 400);
    if (!queue.writable()) return sqliteWriteUnavailable();
    const r = queue.resolve(c.req.param("id"), b.action as Choice, b.all === true);
    if (r === undefined) return c.json({ error: "not found" }, 404);
    if (r === "moving") return c.json({ error: "The job is moving to a new server; answer again in a few seconds." }, 409);
    if (r === "none") return c.json({ error: "job is not waiting for an answer" }, 409);
    return c.json(r);
  });
  app.delete("/api/ops/jobs/:id", (c) => (queue.dismiss(c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "not found or still active" }, 404)));
  return queue;
}
