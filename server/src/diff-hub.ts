import type { Awaitable } from "./hub-store/index.ts";
import { Deadline } from "./deadline.ts";
import type { Hono } from "hono";
import { FsError } from "./fsops.ts";
import { Jobs, type JobView } from "./jobs.ts";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { spillPath } from "./index-cache.ts";
import path from "node:path";
import { normalizeOptions, DIFF_STATUSES, type DiffOptions, type Status } from "./folderdiff.ts";
import { CompareSession, type DirSource, type LsEntry } from "./cmp-engine.ts";
import type { Target } from "./hub.ts";
import { currentUser } from "./auth/context.ts";
import type { Identity } from "./auth/identity.ts";
import { asOwner, seesJob } from "./auth/job-owner.ts";

async function agentError(r: Response, what: string): Promise<FsError> {
  let msg = r.statusText;
  try {
    msg = ((await r.json()) as { error?: string }).error ?? msg;
  } catch {
    /* not json */
  }
  const status = r.status === 404 ? 404 : r.status === 403 ? 403 : r.status === 400 ? 400 : 500;
  return new FsError(status as 400, `${what}: ${msg}`);
}

/**
 * Run one request under its own AbortController that follows `parent`. fetch() and Request attach an abort listener
 * to whatever signal they are given and only drop it when garbage collected, so handing every request the long-lived
 * job signal piles up listeners (MaxListenersExceededWarning past 1 600). Here the parent only ever carries one
 * listener per request in flight, removed as soon as the request settles.
 */
export async function withAbort<T>(parent: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (parent.aborted) throw parent.reason ?? new DOMException("aborted", "AbortError");
  const ac = new AbortController();
  const onAbort = () => ac.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  try {
    return await fn(ac.signal);
  } finally {
    parent.removeEventListener("abort", onAbort);
    ac.abort(); // frees fetch's listener and any unread body
  }
}

/** DirSource that talks to one agent (or network source) over HTTP; listings and hashes run next to the data. */
export function agentSource(base: Target, vpath: string, label: string): DirSource {
  const at = (rel: string) => (rel ? (vpath === "/" ? "" : vpath) + "/" + rel : vpath);
  return {
    list: (rel, signal) =>
      withAbort(signal, async (s) => {
        const r = await base.fetch(`/api/fs/lsdir?path=${encodeURIComponent(at(rel))}`, { signal: s });
        if (!r.ok) throw await agentError(r, `${label} folder`);
        const j = (await r.json()) as { entries: LsEntry[]; cached?: boolean };
        return { entries: j.entries, cached: j.cached === true };
      }),
    hash: (rel, signal) =>
      withAbort(signal, async (s) => {
        const r = await base.fetch(`/api/fs/hash?path=${encodeURIComponent(at(rel))}`, { signal: s });
        if (!r.ok) throw await agentError(r, "hash");
        return ((await r.json()) as { sha256: string }).sha256;
      }),
    changes: (since, signal, holdMs) =>
      withAbort(signal, async (s) => {
        const r = await base.fetch(`/api/fs/index-changes?since=${since}${holdMs ? `&wait=${Math.ceil(holdMs / 1000)}` : ""}`, { signal: s });
        if (!r.ok) throw await agentError(r, `${label} changes`);
        const j = (await r.json()) as { seq: number; dirs: string[]; reset: boolean; held?: boolean };
        const pre = vpath === "/" ? "" : vpath;
        const dirs: string[] = [];
        for (const d of j.dirs) {
          if (d === vpath) dirs.push("");
          else if (d.startsWith(pre + "/")) dirs.push(d.slice(pre.length + 1));
        }
        return { seq: j.seq, dirs, reset: j.reset, held: j.held === true };
      }),
  };
}

interface Loc {
  node: string;
  path: string;
}

export interface HubDiffOptions {
  /** a compare nobody has read for this long is cancelled and its session removed */
  graceMs?: number;
  /** a running compare counts as big (stops holding an interactive slot) after this long or this many entries */
  bigAfterMs?: number;
  bigEntries?: number;
  /** whether the caller may use a node (auth on); a compare naming one it may not is refused with 403 */
  mayUse?: (node: string) => Awaitable<boolean>;
}

/**
 * A target that always calls as `owner`. A compare reaches its agents from the job, from its live change feed (a timer)
 * and from other people's requests (an admin reading the rows moves the focus), so the owner is bound to every call
 * rather than taken from whatever context the call happens to start in.
 */
function boundTo(t: Target, owner: Identity | undefined): Target {
  return { fetch: (rest, init) => asOwner(owner, () => t.fetch(rest, init)) };
}

export function registerHubDiff(app: Hono, agents: Map<string, Target>, diffDir = "", o: HubDiffOptions = {}) {
  const envGrace = Number(process.env.FILEDECK_DIFF_GRACE_MS);
  const graceMs = o.graceMs ?? (envGrace > 0 ? envGrace : 120_000);
  const bigAfterMs = o.bigAfterMs ?? 8_000;
  const bigEntries = o.bigEntries ?? 10_000;
  // Two interactive slots; a compare that runs long or scans a lot stops counting, so small ones start beside it. At most 4 run at once.
  const jobs = new Jobs(
    2,
    20,
    (e) => {
      if (e instanceof FsError) return e.message;
      if ((e as Error)?.name === "AbortError") return "canceled";
      return "agent unreachable";
    },
    { isBig: (j) => (j.startedAt !== undefined && Date.now() - j.startedAt > bigAfterMs) || j.progress.entries > bigEntries, maxTotal: 4, checkMs: Math.min(1000, Math.max(20, bigAfterMs / 4)) },
  );
  /** last time a client read each compare; unread ones are cleaned up after graceMs */
  const seen = new Map<string, number>();
  const touch = (id: string) => {
    if (jobs.get(id)) seen.set(id, Date.now());
  };
  const meta = new Map<string, { left: Loc; right: Loc; options: DiffOptions }>();
  /** the account that started each compare (none with auth off); only it and admins see the compare */
  const owners = new Map<string, Identity>();
  const mayUse = o.mayUse ?? (() => true);
  /** compares whose account changed: closed and hidden from everyone at once, dismissed as soon as each has settled */
  const revoked = new Set<string>();
  const sees = (id: string) => !revoked.has(id) && seesJob(currentUser(), owners.get(id));
  /** live sessions (rows spill to one SQLite file each under diffDir); closed when their job is dismissed or evicted */
  const sessions = new Map<string, CompareSession>();
  const active = new Set<Promise<void>>();
  if (diffDir) {
    fs.rmSync(diffDir, { recursive: true, force: true }); // leftovers of a previous process
    fs.mkdirSync(diffDir, { recursive: true });
  }
  const prune = () => {
    for (const id of revoked) if (!jobs.get(id)) revoked.delete(id);
    for (const id of meta.keys()) if (!jobs.get(id)) meta.delete(id);
    for (const id of owners.keys()) if (!jobs.get(id)) owners.delete(id);
    for (const id of seen.keys()) if (!jobs.get(id)) seen.delete(id);
    for (const [id, s] of sessions) if (!jobs.get(id)) (s.close(), sessions.delete(id));
  };

  // One one-shot timer, set for the nearest time an idle compare is due. A new compare sets it; a request only moves a compare's own deadline later, so the
  // timer fires early, finds nothing due, and sets itself again. No compare, no timer.
  const retryMs = Math.max(20, Math.min(10_000, graceMs / 2));
  const sweepAt = new Deadline(() => sweep());
  const sweep = () => {
    const now = Date.now();
    let next = Infinity;
    for (const j of jobs.list()) {
      const due = (seen.get(j.id) ?? j.createdAt) + graceMs;
      if (now < due) {
        next = Math.min(next, due);
        continue;
      }
      jobs.cancel(j.id); // a running one settles shortly; the next sweep dismisses it
      if (jobs.dismiss(j.id)) {
        sessions.get(j.id)?.close();
        sessions.delete(j.id);
      } else next = Math.min(next, now + retryMs);
    }
    prune();
    sweepAt.set(next);
  };

  const loc = async (v: unknown, what: string): Promise<Loc> => {
    const o = v as Partial<Loc> | null;
    if (!o || typeof o.node !== "string" || typeof o.path !== "string" || !o.path.startsWith("/")) {
      throw new FsError(400, `${what} must be {node, path} with an absolute path`);
    }
    // a node the caller may not use and one that does not exist look the same, so hidden node names stay hidden
    if (!(await mayUse(o.node))) throw new FsError(403, "no access to this machine");
    if (!agents.has(o.node)) throw new FsError(404, `unknown node ${o.node}`);
    return { node: o.node, path: o.path };
  };
  const strip = (j: JobView) => {
    const { result: _r, ...rest } = j;
    const s = sessions.get(j.id);
    return { ...rest, ...(meta.get(j.id) ?? {}), ...(s ? { stats: { ...s.stats, warnings: s.warnings, incomplete: s.incomplete, skipped: s.skipped }, ...s.counts() } : {}) };
  };
  const session = (id: string) => {
    const s = sessions.get(id);
    if (!s) throw new FsError(404, "not found");
    return s;
  };
  const fail = (e: unknown) => {
    const m = e instanceof FsError ? { status: e.status, message: e.message } : { status: 400, message: "bad request" };
    return Response.json({ error: m.message }, { status: m.status });
  };

  // every route on one compare: one the caller may not see is not found (and reading it does not keep it alive)
  const own = async (c: import("hono").Context, next: () => Promise<void>) => {
    const id = c.req.param("id") ?? "";
    if (!sees(id)) return c.json({ error: "not found" }, 404);
    touch(id);
    return next();
  };
  app.use("/api/diff/jobs/:id", own);
  app.use("/api/diff/jobs/:id/*", own);
  app.post("/api/diff/jobs", async (c) => {
    try {
      const b = (await c.req.json().catch(() => null)) as { left?: unknown; right?: unknown; options?: unknown } | null;
      c.get("hubDrainSignal")?.throwIfAborted();
      if (!b) throw new FsError(400, "invalid JSON body");
      const left = await loc(b.left, "left");
      const right = await loc(b.right, "right");
      const options = normalizeOptions(b.options);
      const owner = currentUser();
      const ls = agentSource(boundTo(agents.get(left.node) as Target, owner), left.path, "left");
      const rs = agentSource(boundTo(agents.get(right.node) as Target, owner), right.path, "right");
      const t0 = Date.now();
      const sess = new CompareSession(ls, rs, options, diffDir ? path.join(diffDir, `${randomUUID()}.db`) : spillPath("diff"));
      let done!: () => void;
      const finished = new Promise<void>((resolve) => { done = resolve; });
      active.add(finished);
      const job = jobs.create("folderdiff", `Compare ${left.node}:${left.path} with ${right.node}:${right.path}`, async (ctl) => {
        const s = sess;
        await s.run(ctl.signal, ctl.progress);
        return { left, right, options, ...s.counts(), hashedFiles: s.stats.hashed, hashedBytes: s.stats.hashedBytes, warnings: s.warnings, skipped: s.skipped, incomplete: s.incomplete, durationMs: Date.now() - t0 };
      }, undefined, undefined, { onEnd: () => {
        active.delete(finished);
        done();
      } });
      sessions.set(job.id, sess);
      if (owner) owners.set(job.id, owner);
      seen.set(job.id, Date.now());
      sweepAt.arm(Date.now() + graceMs);
      sess.startLive(); // follow both agents' change feeds while the compare is open
      meta.set(job.id, { left, right, options });
      prune();
      return c.json(strip(job), 202);
    } catch (e) {
      return fail(e);
    }
  });
  app.get("/api/diff/jobs", (c) => c.json({ jobs: jobs.list().filter((j) => sees(j.id)).map(strip) }));
  app.get("/api/diff/jobs/:id", (c) => {
    const j = jobs.get(c.req.param("id"));
    return j ? c.json(strip(j)) : c.json({ error: "not found" }, 404);
  });
  // Legacy whole result (every row at once); kept bounded. The SPA reads rows per folder instead.
  app.get("/api/diff/jobs/:id/result", (c) => {
    const j = jobs.get(c.req.param("id"));
    if (!j) return c.json({ error: "not found" }, 404);
    if (j.state !== "done") return c.json({ error: `job is ${j.state}` }, 409);
    const s = sessions.get(j.id);
    return c.json({ ...(j.result as object), rows: s ? s.rows(500_000) : [] });
  });
  // One folder of a running or finished compare: its rows with their current (possibly pending) status.
  app.get("/api/diff/jobs/:id/rows", (c) => {
    try {
      const f = session(c.req.param("id")).folder(c.req.query("rel") ?? "");
      return f ? c.json(f) : c.json({ error: "no such folder in this compare" }, 404);
    } catch (e) {
      return fail(e);
    }
  });
  // Folders the UI shows right now: listed and hashed before anything else.
  app.post("/api/diff/jobs/:id/focus", async (c) => {
    try {
      const b = (await c.req.json().catch(() => null)) as { rels?: unknown } | null;
      const rels = Array.isArray(b?.rels) ? (b!.rels as unknown[]).filter((x): x is string => typeof x === "string") : [];
      session(c.req.param("id")).setFocus(rels);
      return c.json({ ok: true });
    } catch (e) {
      return fail(e);
    }
  });
  // Every row under the given folders (NDJSON), for planning a sync of a selection.
  app.post("/api/diff/jobs/:id/subtree", async (c) => {
    try {
      const b = (await c.req.json().catch(() => null)) as { rels?: unknown } | null;
      const rels = Array.isArray(b?.rels) ? (b!.rels as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 10_000) : [];
      return ndjson(session(c.req.param("id")).subtree(rels));
    } catch (e) {
      return fail(e);
    }
  });
  // Paths of every final row with the given statuses (NDJSON), for "select differing".
  app.get("/api/diff/jobs/:id/paths", (c) => {
    try {
      const want = (c.req.query("status") ?? "").split(",").filter((x): x is Status => (DIFF_STATUSES as readonly string[]).includes(x));
      return ndjson(session(c.req.param("id")).withStatus(want));
    } catch (e) {
      return fail(e);
    }
  });
  app.post("/api/diff/jobs/:id/cancel", (c) => {
    const j = jobs.cancel(c.req.param("id"));
    return j ? c.json(strip(j)) : c.json({ error: "not found" }, 404);
  });
  app.delete("/api/diff/jobs/:id", (c) => {
    const id = c.req.param("id");
    const ok = jobs.dismiss(id);
    if (ok) {
      meta.delete(id);
      sessions.get(id)?.close();
      sessions.delete(id);
    }
    return ok ? c.json({ ok: true }) : c.json({ error: "not found or still active" }, 404);
  });
  /** Dismisses the revoked compares that have settled; while one is still running down, it tries again shortly. */
  let dropTimer: NodeJS.Timeout | undefined;
  const dropRevoked = () => {
    dropTimer = undefined;
    for (const id of revoked) if (jobs.dismiss(id) || !jobs.get(id)) revoked.delete(id);
    prune();
    if (revoked.size > 0) (dropTimer = setTimeout(dropRevoked, 100)).unref();
  };
  /**
   * Ends every compare the account `kind:name` started, whatever its state (its account changed): a live one is cancelled, its session
   * is closed at once (which stops its live follow of the change feeds, made with the old claim), and each is hidden from everyone and
   * dismissed as soon as it has settled. Returns how many.
   */
  const cancelOwner = (kind: "sys" | "virt", name: string): number => {
    let count = 0;
    for (const j of jobs.list()) {
      const owner = owners.get(j.id);
      if (!owner || owner.kind !== kind || owner.name !== name || revoked.has(j.id)) continue;
      revoked.add(j.id);
      jobs.cancel(j.id);
      sessions.get(j.id)?.close();
      sessions.delete(j.id);
      count++;
    }
    if (count > 0 && !dropTimer) dropRevoked();
    return count;
  };
  // the compares the current account may see (the hub's push watch asks as each account)
  const visible = () => jobs.list().filter((j) => sees(j.id));
  const finishWork = async (signal: AbortSignal) => {
    const cancel = () => {
      for (const job of jobs.list()) jobs.cancel(job.id);
    };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      await Promise.all([...active, ...Array.from(sessions.values(), (compare) => compare.stopLive())]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };
  const closeSessions = () => {
    sweepAt.set(Infinity);
    clearTimeout(dropTimer);
    for (const [id, compare] of sessions) {
      jobs.cancel(id);
      compare.close();
    }
    sessions.clear();
  };
  return Object.assign(jobs, { cancelOwner, visible, finishWork, closeSessions });
}

/** Stream a generator as NDJSON, a few hundred items per chunk, so big subtrees never sit in memory at once. */
function ndjson(gen: Generator<unknown>): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      let out = "";
      for (let i = 0; i < 500; i++) {
        const r = gen.next();
        if (r.done) {
          if (out) ctl.enqueue(enc.encode(out));
          ctl.close();
          return;
        }
        out += JSON.stringify(r.value) + "\n";
      }
      ctl.enqueue(enc.encode(out));
    },
    cancel() {
      gen.return(undefined);
    },
  });
  return new Response(body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
