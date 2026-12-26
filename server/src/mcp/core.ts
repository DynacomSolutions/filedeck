import path from "node:path";
import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { Filter } from "../events/filter.ts";
import { CONTROL_KINDS } from "../events/types.ts";
import { FsError } from "../fsops.ts";
import { CONTRACT, LIST_URI, changeIdOf, type McpEvent, type McpEventSink, type McpModule, type McpRelease, type McpSession } from "./events.ts";
import { normalizeAclPath, type Scope } from "./grants.ts";
import type { McpMetrics } from "./metrics.ts";
import { failure, ToolError, type HubCaller } from "./hub-call.ts";
import { readTool } from "./tool.ts";
import { RevisionBook } from "./revisions.ts";
import { rootsDigest, SCAN_KINDS, SourceWatch, statusDigest, summarise, TERMINAL, type JobSummary, type StatusView, type WatchEvent } from "./watch.ts";

/**
 * The core module: the read-only tools and the `filedeck://` resources of nodes, scans, jobs, status, storage groups and change events, and the
 * shared watches that turn agent state changes into notifications. Resource URIs:
 *
 *   filedeck://nodes                      the nodes and whether each answers
 *   filedeck://nodes/{node}/status        the node status (watcher, journal, size store, scanned roots)
 *   filedeck://nodes/{node}/scans         the scan jobs of the node and its scanned roots
 *   filedeck://nodes/{node}/jobs          every job of the node
 *   filedeck://hub/jobs                   the hub's own operations (copy, move, trash, sync)
 *   filedeck://jobs/{id}                  one job
 */

export const HUB_KEY = "hub";
export const URI = {
  nodes: "filedeck://nodes",
  hubJobs: "filedeck://hub/jobs",
  status: (node: string) => `filedeck://nodes/${encodeURIComponent(node)}/status`,
  scans: (node: string) => `filedeck://nodes/${encodeURIComponent(node)}/scans`,
  jobs: (node: string) => `filedeck://nodes/${encodeURIComponent(node)}/jobs`,
  job: (id: string) => `filedeck://jobs/${encodeURIComponent(id)}`,
} as const;

const NODE_URI = /^filedeck:\/\/nodes\/([^/]+)\/(status|scans|jobs)$/;
const JOB_URI = /^filedeck:\/\/jobs\/([^/]+)$/;
/** A job id as the agents make it. The id goes into a request path, so nothing else is asked. */
const JOB_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_LISTED_JOBS = 200;
const MAX_SYMLINK_HOPS = 40;
/** Hard cap on total agent `stat` calls across a single `verifyPathScope` check (guards against symlink cycles and deep path amplification). */
const MAX_VERIFY_STAT_CALLS = 64;
/** Maximum wall-clock time for a single `verifyPathScope` check (ms). */
const VERIFY_PATH_TIMEOUT_MS = 10_000;

/** Whether `rawPath` is equal to or a strict ancestor of any path in `allowed` (or global `/`). */
function isAncestorOfAllowed(rawPath: string, allowed: readonly string[]): boolean {
  const norm = normalizeAclPath(rawPath);
  if (!norm) return false;
  if (norm === "/") return true;
  return allowed.some((a) => a === norm || a.startsWith(`${norm}/`));
}

/** Filters/clamps a node's virtual account `roots` to only paths within `scope.allowedPaths` (never revealing outside roots). */
function filterNodeForScope<T extends { name: string; roots?: unknown }>(node: T, scope: Scope): T {
  const allowed = scope.allowedPaths;
  if (!allowed || !Array.isArray(node.roots)) return node;
  const out: string[] = [];
  const push = (p: string) => {
    if (!out.includes(p)) out.push(p);
  };
  for (const r of node.roots) {
    if (typeof r !== "string") continue;
    const norm = normalizeAclPath(r);
    if (!norm) continue;
    if (scope.allowsPath(norm)) {
      push(norm);
    } else if (norm === "/") {
      for (const a of allowed) push(a);
    } else {
      for (const a of allowed) {
        if (a.startsWith(`${norm}/`)) push(a);
      }
    }
  }
  return { ...node, roots: out };
}

/**
 * Filters a single change event against `scope.allowedPaths`, matching `viewChangeLines` semantics:
 * - Move events with one endpoint outside `grant.paths` redact the outside endpoint (move-in drops `from`/`fromLabels`;
 *   move-out becomes a `delete` at `from` with `fromLabels` promoted to `labels`).
 * - Events with neither endpoint inside `grant.paths` are dropped.
 * - Control (`overflow`, `reset`, `lagged`) and `pressure` events affecting an ancestor of any allowed path are kept
 *   with the outside `path` redacted so `needsRescan` stays accurate without leaking outside paths.
 */
function filterChangeEvent(ev: Record<string, unknown>, scope: Scope): Record<string, unknown> | null {
  const allowed = scope.allowedPaths;
  if (!allowed) return ev;
  const kind = typeof ev.kind === "string" ? ev.kind : "";
  const p = typeof ev.path === "string" ? ev.path : undefined;
  if (CONTROL_KINDS.has(kind)) {
    if (kind === "lagged") {
      if (p !== undefined && !scope.allowsPath(p)) {
        const { path: _p, ...rest } = ev;
        return rest;
      }
      return ev;
    }
    if (kind === "overflow" || kind === "reset") {
      if (p === undefined || scope.allowsPath(p)) return ev;
      if (isAncestorOfAllowed(p, allowed)) {
        const { path: _p, ...rest } = ev;
        return rest;
      }
      return null;
    }
    if (p !== undefined && !scope.allowsPath(p)) return null;
    if (Array.isArray(ev.unwatched)) {
      return { ...ev, unwatched: ev.unwatched.filter((x) => typeof x === "string" && scope.allowsPath(x)) };
    }
    return ev;
  }
  if (kind === "pressure") {
    if (p === undefined) return null;
    if (scope.allowsPath(p)) return ev;
    if (isAncestorOfAllowed(p, allowed)) {
      const { path: _p, ...rest } = ev;
      return rest;
    }
    return null;
  }
  if (p === undefined) return null;
  const from = typeof ev.from === "string" ? ev.from : undefined;
  const here = scope.allowsPath(p);
  const there = from !== undefined ? scope.allowsPath(from) : false;
  if (here && (from === undefined || there)) return ev;
  if (here) {
    const { from: _from, fromLabels: _fromLabels, ...rest } = ev;
    return rest;
  }
  if (there && from !== undefined) {
    const { from: _from, fromLabels, labels: _labels, ...rest } = ev;
    return { ...rest, kind: "delete", path: from, ...(fromLabels ? { labels: fromLabels } : {}) };
  }
  return null;
}

export interface CoreOptions {
  nodes: readonly string[];
  pollMs: number;
}

interface AudienceOptions extends CoreOptions {
  call: HubCaller;
  audience: string;
  metrics: McpMetrics;
  sink: () => McpEventSink | undefined;
}

/** The stable content of a resource, as a string: a read and a notification make the same string for the same state, so they give the same revision. */
const jobKey = (jobs: Iterable<JobSummary>) => JSON.stringify([...jobs].map((j) => [j.id, j.state]).sort());
const nodesKey = (nodes: { name: string; online: boolean }[], sources: { name: string; online?: boolean }[] = []) => JSON.stringify([nodes.map((n) => [n.name, n.online]), sources.map((x) => [x.name, x.online === true])]);
const scansKey = (state: string, view: StatusView | undefined, scans: Iterable<JobSummary>) => JSON.stringify([state, view ? rootsDigest(view) : "", jobKey(scans)]);
const jobOneKey = (j: JobSummary) => JSON.stringify([j.state, j.error ?? null]);
export { LIST_URI };

/** JSON-RPC code of the MCP specification for a resource that does not exist (`resources/read`). */
export const RESOURCE_NOT_FOUND = -32002;
const notFound = (what: string) => new McpError(RESOURCE_NOT_FOUND, `not found: ${what}`);

/** A part of a resource URI with its percent escapes undone. A bad escape (`%E0`) names nothing that exists: `-32002`, never an internal error. */
const decodePart = (v: string | string[] | undefined): string => {
  try {
    return decodeURIComponent(String(v));
  } catch {
    throw notFound(`resource ${String(v)}`);
  }
};

const denied = (what: string) => new McpError(ErrorCode.InvalidParams, `forbidden: ${what} is outside the grant`);

const record = z.record(z.string(), z.unknown());
const job = z.object({
  id: z.string(), kind: z.string(), title: z.string(), state: z.string(), node: z.string().describe("the node that runs the job, or `hub` for a hub operation"),
  origin: z.string().optional(), createdAt: z.number().optional(), startedAt: z.number().optional(), finishedAt: z.number().optional(), error: z.string().optional(), progress: z.unknown().optional(),
}).passthrough();
export { CONTRACT };

/** The core of one audience (an account, or the open hub): its own watches, revisions and tools. */
class AudienceCore {
  private readonly watches = new Map<string, SourceWatch>();
  private readonly o: AudienceOptions;
  private readonly book = new RevisionBook();
  /** Counts the notices that had no key to compare (see `revisionOf`). */
  private unknownSeq = 0;
  /** The nodes and network sources the account sees (`GET /api/nodes`), as the last read or follow saw them. The key of `filedeck://nodes` is made from these. */
  private visible?: { nodes: Map<string, boolean>; sources: { name: string; online?: boolean }[] };

  constructor(o: AudienceOptions) {
    this.o = o;
    for (const node of o.nodes) this.watches.set(node, this.makeWatch(node, node, `/api/nodes/${encodeURIComponent(node)}/api/jobs`, node));
    this.watches.set(HUB_KEY, this.makeWatch(HUB_KEY, HUB_KEY, "/api/ops/jobs", undefined));
  }

  /** Whether the account sees this node in `filedeck://nodes`. Until the list was read, every node counts. */
  private sees(node: string): boolean {
    return !this.visible || this.visible.nodes.has(node);
  }

  /** Sources with a running loop (a gauge). */
  get running(): number {
    return [...this.watches.values()].filter((w) => w.running).length;
  }

  private makeWatch(key: string, name: string, jobsPath: string, statusNode: string | undefined): SourceWatch {
    return new SourceWatch({ key, statusNode, jobsPath, call: this.o.call, pollMs: this.o.pollMs, metrics: this.o.metrics, emit: (events) => this.translate(name, events) });
  }

  async stop(): Promise<void> {
    await Promise.all([...this.watches.values()].map((w) => w.stop()));
  }

  // ---- events ----

  /** The updates one poll of a source causes. Updates of the same resource in one poll are sent as one notification. */
  private translate(key: string, events: WatchEvent[]): void {
    const sink = this.o.sink();
    if (!sink) return;
    const hub = key === HUB_KEY;
    const batch = new Map<string, McpEvent[]>();
    const add = (uri: string, e: McpEvent) => {
      const list = batch.get(uri);
      if (list) list.push(e);
      else batch.set(uri, [e]);
    };
    let listChanged = false;
    const listUri = hub ? URI.hubJobs : URI.jobs(key);
    for (const ev of events) {
      if (ev.kind === "job.created" || ev.kind === "job.state" || ev.kind === "job.removed") {
        const j = ev.job;
        const base = { node: key, jobId: j.id, jobKind: j.kind, state: j.state };
        const named: McpEvent = { kind: ev.kind, ...base, ...(ev.kind === "job.state" ? { previous: ev.previous } : {}), ...(j.error ? { error: j.error } : {}) };
        add(URI.job(j.id), named);
        add(listUri, named);
        if (ev.kind !== "job.state") listChanged = true;
        if (!hub && SCAN_KINDS.has(j.kind)) {
          const ended = TERMINAL.has(j.state);
          if (ev.kind === "job.created") add(URI.scans(key), { kind: "scan.started", ...base });
          if (ended && ev.kind !== "job.removed") add(URI.scans(key), { kind: "scan.finished", ...base, outcome: j.state, ...(j.error ? { error: j.error } : {}) });
          else if (ev.kind === "job.state") add(URI.scans(key), { kind: "scan.state", ...base, previous: ev.previous });
        }
      } else if (ev.kind === "reachable") {
        if (this.sees(key)) add(URI.nodes, { kind: "node.reachable", node: key, reachable: ev.reachable });
        add(URI.status(key), { kind: "node.reachable", node: key, reachable: ev.reachable });
      } else {
        add(URI.status(key), { kind: "node.status", node: key, state: ev.status.state });
        if (ev.stateChanged && this.sees(key)) add(URI.nodes, { kind: "node.state", node: key, state: ev.status.state });
        if (ev.rootsChanged) add(URI.scans(key), { kind: "scan.roots", node: key });
      }
    }
    const audience = this.o.audience;
    const notices = [...batch].map(([uri, list]) => ({ uri, revision: this.revisionOf(uri), events: list }));
    const listRevision = listChanged ? this.revisionOf(LIST_URI) : undefined;
    // one notice for each resource, each with its own event id; the notices of this one change share a change id
    const changeId = changeIdOf([...notices.map((n) => `${n.uri}@${n.revision}`), ...(listRevision === undefined ? [] : [`${LIST_URI}@${listRevision}`])]);
    for (const n of notices) sink.updated({ ...n, audience, changeId });
    // only a session that may see this source hears that its list of jobs changed
    if (listRevision !== undefined) sink.listChanged({ revision: listRevision, audience, changeId, allows: (s) => this.allowed(s).includes(key) });
  }

  // ---- interest ----

  /** The sources a session may see: the nodes of its grant, and the hub's operations when the grant names them. */
  private allowed(s: McpSession): string[] {
    return [...this.o.nodes.filter((n) => s.scope.allowsNode(n)), ...(s.scope.allowsHubJobs ? [HUB_KEY] : [])];
  }

  followList(s: McpSession): McpRelease {
    const releases = this.allowed(s).map((k) => this.watches.get(k)!.acquire());
    return () => releases.forEach((r) => r());
  }

  /** The stable content of a resource now, from what the watches know. Undefined while a watch has not answered yet. */
  private snapKey(uri: string): string | undefined {
    if (uri === URI.nodes) {
      const v = this.visible;
      if (!v) return undefined;
      // the same nodes and the same fields as a read: the nodes of the account; a node that a watch answers for takes its answer, the others the last read
      const nodes = [...v.nodes].map(([name, online]) => ({ name, online: this.watches.get(name)?.snapshot.reachable ?? online }));
      return nodesKey(nodes, v.sources);
    }
    if (uri === LIST_URI) return jobKey([...this.watches.values()].flatMap((w) => [...(w.snapshot.jobs?.values() ?? [])]));
    if (uri === URI.hubJobs) {
      const j = this.watches.get(HUB_KEY)!.snapshot.jobs;
      return j && jobKey(j.values());
    }
    const n = NODE_URI.exec(uri);
    if (n) {
      const snap = this.watches.get(decodeURIComponent(n[1]!))?.snapshot;
      // the status of a node does not depend on its job list: a node whose job list never answers still has a status key
      if (n[2] === "status") return snap?.status && statusDigest(snap.status);
      if (!snap?.jobs) return undefined;
      if (n[2] === "jobs") return jobKey(snap.jobs.values());
      if (!snap.status) return undefined;
      return scansKey(snap.status.state, snap.status, [...snap.jobs.values()].filter((j) => SCAN_KINDS.has(j.kind)));
    }
    const j = JOB_URI.exec(uri);
    if (j) {
      const id = decodeURIComponent(j[1]!);
      for (const w of this.watches.values()) {
        const hit = w.snapshot.jobs?.get(id);
        if (hit) return jobOneKey(hit);
      }
      return "gone";
    }
    return undefined;
  }

  /** The revision of a resource after a change: stamped from the watches' state, as a read stamps it from its own. */
  private revisionOf(uri: string): number {
    // a notice announces a change: with no key to compare, it gets a new unique key, so it never repeats the revision (and the event id) of an earlier notice
    return this.book.stamp(uri, this.snapKey(uri) ?? `unknown:${++this.unknownSeq}`).revision;
  }

  async follow(uri: string, s: McpSession): Promise<McpRelease | null> {
    let watches: SourceWatch[];
    if (uri === URI.nodes) {
      // only the nodes that the account sees and the grant names are watched
      const v = await this.readVisible(undefined);
      watches = [...v.nodes.keys()].filter((n) => s.scope.allowsNode(n) && this.watches.has(n)).map((n) => this.watches.get(n)!);
    } else if (uri === URI.hubJobs) {
      if (!s.scope.allowsHubJobs) throw denied(uri);
      watches = [this.watches.get(HUB_KEY)!];
    } else {
      const n = NODE_URI.exec(uri);
      const j = JOB_URI.exec(uri);
      if (n) {
        // the grant names this URI (the server checked it), and it names this one node
        const node = decodeURIComponent(n[1]!);
        const w = this.watches.get(node);
        if (!w || node === HUB_KEY) throw new ToolError(`unknown node: ${node}`);
        if (!s.scope.allowsResource(uri)) throw denied(uri);
        watches = [w];
      } else if (j) {
        // only the sources of the grant are searched: a job of another node is "unknown", as if it did not exist, and no watch of it starts
        const id = decodeURIComponent(j[1]!);
        const found = await this.findJob(id, undefined, undefined, this.allowed(s));
        if (!found) throw new ToolError(`unknown job: ${id}`);
        watches = [this.watches.get(found.node)!];
      } else return null;
    }
    const releases = watches.map((w) => w.acquire());
    await Promise.all(watches.map((w) => w.ready()));
    return () => releases.forEach((r) => r());
  }

  // ---- reads ----

  /** Reads the nodes and sources of the account and keeps them for the key of `filedeck://nodes`. */
  private async readVisible(signal: AbortSignal | undefined): Promise<{ nodes: Map<string, boolean>; sources: { name: string; online?: boolean }[]; body: { nodes: { name: string; online: boolean }[]; sources: unknown[] } }> {
    const r = await this.o.call.json("/api/nodes", signal);
    if (r.status !== 200) throw failure("nodes", r.status, r.body);
    const b = r.body as { nodes?: { name: string; online: boolean }[]; sources?: { name: string; online?: boolean }[] };
    const body = { nodes: b.nodes ?? [], sources: b.sources ?? [] };
    this.visible = { nodes: new Map(body.nodes.map((n) => [n.name, n.online === true])), sources: body.sources.map((x) => ({ name: x.name, online: x.online })) };
    return { ...this.visible, body };
  }

  /** A job by id: from the running watches first, else asked of every source (`among`: only these sources, the sources of a grant). */
  async findJob(id: string, only?: string, signal?: AbortSignal, among?: readonly string[]): Promise<JobSummary | undefined> {
    if (!JOB_ID.test(id)) return undefined;
    const keys = (only ? [only] : [...this.watches.keys()]).filter((k) => !among || among.includes(k));
    for (const k of keys) {
      const hit = this.watches.get(k)?.snapshot.jobs?.get(id);
      if (hit) return hit;
    }
    for (const k of keys) {
      const path = k === HUB_KEY ? `/api/ops/jobs/${encodeURIComponent(id)}` : `/api/nodes/${encodeURIComponent(k)}/api/jobs/${encodeURIComponent(id)}`;
      const r = await this.o.call.json(path, signal).catch(() => undefined);
      if (r?.status === 200 && r.body && typeof r.body === "object") {
        const s = summarise(k, r.body as Record<string, unknown>);
        if (s) return s;
      }
    }
    return undefined;
  }

  private async nodeJobs(node: string, signal?: AbortSignal): Promise<JobSummary[]> {
    const path = node === HUB_KEY ? "/api/ops/jobs" : `/api/nodes/${encodeURIComponent(node)}/api/jobs`;
    const r = await this.o.call.json(path, signal);
    if (r.status !== 200) throw failure(`jobs of ${node}`, r.status, r.body);
    const list = (r.body as { jobs?: unknown[] } | undefined)?.jobs;
    return (Array.isArray(list) ? list : []).flatMap((j) => (j && typeof j === "object" ? [summarise(node, j as Record<string, unknown>)] : [])).filter((j): j is JobSummary => !!j);
  }

  private knownNode(node: string): string {
    if (!this.o.nodes.includes(node)) throw new ToolError(`unknown node: ${node}`);
    return node;
  }

  private async status(node: string | undefined, signal?: AbortSignal): Promise<StatusView[]> {
    if (node !== undefined) this.knownNode(node);
    const r = await this.o.call.json(`/api/status${node ? `?node=${encodeURIComponent(node)}` : ""}`, signal);
    if (r.status !== 200) throw failure("node status", r.status, r.body);
    return ((r.body as { nodes?: StatusView[] }).nodes ?? []) as StatusView[];
  }

  private async scansOf(node: string, signal?: AbortSignal): Promise<{ key: string; body: { node: string; state: string; roots: unknown[]; scans: JobSummary[] } }> {
    // node status holds, for an account that is not an administrator, only the roots it may open; an older agent shows as unavailable
    const [status] = await this.status(node, signal).catch((e: unknown) => (e instanceof ToolError && /^forbidden/.test(e.message) ? [{ node, state: "forbidden" as const, reason: "The account may not read node status." }] : Promise.reject(e)));
    const jobs = (await this.nodeJobs(node, signal).catch(() => [] as JobSummary[])).filter((j) => SCAN_KINDS.has(j.kind));
    const state = status?.state ?? "unavailable";
    return { key: scansKey(state, status, jobs), body: { node, state, roots: status?.state === "available" ? status.status.roots : [], scans: jobs } };
  }

  /** A resource body: the contract, the URI, the revision and the data. `key` is the stable content that decides a new revision. */
  private body(uri: string, key: string, data: Record<string, unknown>) {
    return { contract: CONTRACT, uri, ...this.book.stamp(uri, key), ...data };
  }

  private resource(uri: string, key: string, data: Record<string, unknown>) {
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(this.body(uri, key, data)) }] };
  }

  // ---- tools and resources ----

  register(server: McpServer, session: McpSession): void {
    const { call } = this.o;
    const ctx = session;
    const scope = session.scope;
    const nodeOk = (node: string): string => {
      this.knownNode(node);
      if (!scope.allowsNode(node)) throw new ToolError(`forbidden: node ${node} is outside the grant`);
      return node;
    };
    const pathDenied = () => new ToolError("forbidden: path is outside the grant scope");
    const pathOk = (rawPath: string): string => {
      if (!scope.allowsPath(rawPath)) throw pathDenied();
      return rawPath;
    };
    const verifyPathScope = async (
      node: string,
      rawPath: string,
      signal: AbortSignal,
    ): Promise<{ status: number; body: unknown }> => {
      const norm = normalizeAclPath(rawPath);
      if (!norm || !scope.allowsPath(norm)) throw pathDenied();
      const timeoutSignal = AbortSignal.timeout(VERIFY_PATH_TIMEOUT_MS);
      const checkSignal = AbortSignal.any([signal, timeoutSignal]);
      const state = { hops: 0, statCalls: 0, visited: new Set<string>() };
      const statOne = async (p: string): Promise<{ status: number; body: unknown }> => {
        if (timeoutSignal.aborted) throw pathDenied();
        if (signal.aborted) throw signal.reason ?? new Error("aborted");
        if (++state.statCalls > MAX_VERIFY_STAT_CALLS) throw pathDenied();
        try {
          return await call.json(`/api/nodes/${encodeURIComponent(node)}/api/fs/stat?${new URLSearchParams({ path: p })}`, checkSignal);
        } catch (e) {
          if (timeoutSignal.aborted && !signal.aborted) throw pathDenied();
          throw e;
        }
      };
      // Resolves an intermediate path segment before a `..` pop so `s/../file` follows `s` (matching POSIX/agent semantics)
      // instead of collapsing `s/..` as text. Fails closed on missing, non-dir, escaping, cyclic, or budget-exhausted paths.
      const resolveCanonicalDir = async (dirPath: string): Promise<string> => {
        if (!scope.allowsPath(dirPath)) throw pathDenied();
        const r = await statOne(dirPath);
        if (r.status === 200 && r.body && typeof r.body === "object") {
          const e = r.body as Record<string, unknown>;
          if (typeof e.path !== "string" || !scope.allowsPath(e.path)) throw pathDenied();
          if (e.type === "symlink") {
            if (state.visited.has(e.path) || ++state.hops > MAX_SYMLINK_HOPS) throw pathDenied();
            state.visited.add(e.path);
            const target = typeof e.target === "string" ? await resolveSymlinkTargetChecked(e.path, e.target) : undefined;
            if (!target) throw pathDenied();
            return resolveCanonicalDir(target);
          }
          if (e.type === "dir") return e.path;
          throw pathDenied();
        }
        throw pathDenied();
      };
      const resolveSymlinkTargetChecked = async (linkPath: string, target: string): Promise<string | undefined> => {
        if (!target || target.includes("\0")) return undefined;
        const parent = path.posix.dirname(linkPath);
        const isAbs = target.startsWith("/");
        const base = isAbs || parent === "/" ? [] : parent.slice(1).split("/").filter(Boolean);
        // `linkPath` comes from canonical `entry.path`, so its parent segments are already symlink-free real directories.
        let verifiedLen = isAbs ? 0 : base.length;
        for (const seg of target.split("/")) {
          if (seg === "" || seg === ".") continue;
          if (seg === "..") {
            if (base.length === 0) continue;
            if (base.length > verifiedLen) {
              const resolved = await resolveCanonicalDir("/" + base.join("/"));
              base.length = 0;
              if (resolved !== "/") base.push(...resolved.slice(1).split("/"));
              verifiedLen = base.length;
            }
            if (base.length > 0) {
              base.pop();
              verifiedLen = Math.min(verifiedLen, base.length);
            }
            continue;
          }
          base.push(seg);
        }
        return "/" + base.join("/");
      };

      let current = norm;
      let firstResult: { status: number; body: unknown } | undefined;
      for (;;) {
        if (!scope.allowsPath(current)) throw pathDenied();
        const r = await statOne(current);
        if (!firstResult) firstResult = r;
        if (r.status === 404 || r.status === 400) {
          // Binary search over allowed strict ancestor prefixes: O(log N) stat calls instead of O(N).
          const parts = current === "/" ? [] : current.slice(1).split("/");
          const ancestors: string[] = [];
          if (current !== "/" && scope.allowsPath("/")) ancestors.push("/");
          for (let i = 1; i < parts.length; i++) {
            const p = "/" + parts.slice(0, i).join("/");
            if (scope.allowsPath(p)) ancestors.push(p);
          }
          let lo = 0;
          let hi = ancestors.length - 1;
          let bestIdx = -1;
          let bestEntry: Record<string, unknown> | undefined;
          while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const pr = await statOne(ancestors[mid]!);
            if (pr.status === 200 && pr.body && typeof pr.body === "object") {
              const pe = pr.body as Record<string, unknown>;
              if (typeof pe.path !== "string" || !scope.allowsPath(pe.path)) throw pathDenied();
              bestIdx = mid;
              bestEntry = pe;
              lo = mid + 1;
            } else if (pr.status === 403) {
              throw pathDenied();
            } else if (pr.status === 404 || pr.status === 400) {
              hi = mid - 1;
            } else {
              throw failure(`${node}:${rawPath}`, pr.status, pr.body);
            }
          }
          if (bestEntry && bestEntry.type === "symlink") {
            const linkPath = bestEntry.path as string;
            if (state.visited.has(linkPath) || ++state.hops > MAX_SYMLINK_HOPS) throw pathDenied();
            state.visited.add(linkPath);
            const target = typeof bestEntry.target === "string" ? await resolveSymlinkTargetChecked(linkPath, bestEntry.target) : undefined;
            if (!target || !scope.allowsPath(target)) throw pathDenied();
            const anc = ancestors[bestIdx]!;
            const suffix = anc === "/" ? current : current.slice(anc.length);
            current = (target === "/" ? "" : target) + suffix;
            continue;
          }
          return firstResult;
        }
        if (r.status === 403) throw pathDenied();
        if (r.status !== 200) throw failure(`${node}:${rawPath}`, r.status, r.body);
        const entry = r.body as Record<string, unknown> | undefined;
        if (!entry || typeof entry.path !== "string" || !scope.allowsPath(entry.path)) throw pathDenied();
        if (entry.type !== "symlink") return firstResult;
        if (state.visited.has(entry.path) || ++state.hops > MAX_SYMLINK_HOPS) throw pathDenied();
        state.visited.add(entry.path);
        const next = typeof entry.target === "string" ? await resolveSymlinkTargetChecked(entry.path, entry.target) : undefined;
        if (!next || !scope.allowsPath(next)) throw pathDenied();
        current = next;
      }
    };
    const names = (node: string | undefined): string[] => (node !== undefined ? [nodeOk(node)] : this.o.nodes.filter((n) => scope.allowsNode(n)));
    const nodeArg = z.string().min(1).describe("node name (see filedeck_nodes)");
    const pathArg = z.string().min(1).describe("absolute path on the node, for example /srv");

    readTool(server, ctx, "filedeck_nodes", {
      title: "List nodes",
      description: "Lists the nodes and network sources the account may use, and whether each answers.",
      input: {},
      output: { nodes: z.array(record), sources: z.array(record) },
    }, async (_a, signal) => {
      const r = await call.json("/api/nodes", signal);
      if (r.status !== 200) throw failure("nodes", r.status, r.body);
      const b = r.body as { nodes?: { name: string; roots?: unknown }[]; sources?: unknown[] };
      // a grant sees the nodes it names; the network sources only when it names the node list itself
      const nodes = (b.nodes ?? []).filter((n) => scope.allowsNode(n.name)).map((n) => filterNodeForScope(n, scope));
      return { nodes, sources: scope.allowsResource(URI.nodes) ? b.sources ?? [] : [] };
    });

    readTool(server, ctx, "filedeck_du", {
      title: "Folder sizes from stored scans",
      description: "Sizes of a folder and the folders below it, as `filedeck du` shows them. Answers only from stored scans: it never starts a scan. `stored` is false when the folder has no stored size.",
      input: { node: nodeArg, path: pathArg, depth: z.number().int().min(0).max(64).default(1).describe("levels below the folder"), all: z.boolean().default(false).describe("also list files") },
      output: { node: z.string(), path: z.string(), stored: z.boolean(), entries: z.array(record), cached: z.boolean().optional(), truncated: z.boolean().optional(), watched: z.boolean().optional(), stale: z.boolean().optional(), partial: z.boolean().optional(), error: z.string().optional() },
    }, async (a, signal) => {
      nodeOk(a.node);
      pathOk(a.path);
      if (scope.allowedPaths) await verifyPathScope(a.node, a.path, signal);
      const q = new URLSearchParams({ path: a.path, depth: String(a.depth), cachedOnly: "1", ...(a.all ? { all: "1" } : {}) });
      const r = await call.json(`/api/nodes/${encodeURIComponent(a.node)}/api/du?${q}`, signal);
      if (r.status === 204) return { node: a.node, path: a.path, stored: false, entries: [] };
      if (r.status !== 200) throw failure(`${a.node}:${a.path}`, r.status, r.body);
      const body = { ...(r.body as Record<string, unknown>) };
      if (scope.allowedPaths) {
        if (typeof body.path !== "string" || !scope.allowsPath(body.path)) throw pathDenied();
        if (Array.isArray(body.entries)) {
          body.entries = body.entries.filter(
            (e) => e && typeof e === "object" && typeof (e as Record<string, unknown>).path === "string" && scope.allowsPath((e as Record<string, unknown>).path as string),
          );
        }
      }
      return { node: a.node, stored: true, ...body };
    });

    readTool(server, ctx, "filedeck_list", {
      title: "List a folder",
      description: "Lists the entries of a folder, folders first.",
      input: { node: nodeArg, path: pathArg, hidden: z.boolean().default(false).describe("also list names that start with a dot"), limit: z.number().int().min(1).max(5000).default(500) },
      output: { node: z.string(), path: z.string(), entries: z.array(record), total: z.number(), truncated: z.boolean() },
    }, async (a, signal) => {
      nodeOk(a.node);
      pathOk(a.path);
      if (scope.allowedPaths) await verifyPathScope(a.node, a.path, signal);
      const q = new URLSearchParams({ path: a.path, ...(a.hidden ? { hidden: "1" } : {}) });
      const r = await call.json(`/api/nodes/${encodeURIComponent(a.node)}/api/fs/list?${q}`, signal);
      if (r.status !== 200) throw failure(`${a.node}:${a.path}`, r.status, r.body);
      const b = r.body as { path: string; entries: Record<string, unknown>[]; truncated?: boolean };
      if (scope.allowedPaths && (typeof b.path !== "string" || !scope.allowsPath(b.path))) throw pathDenied();
      let entries = b.entries;
      if (scope.allowedPaths) {
        entries = entries
          .filter((e) => typeof e.path !== "string" || scope.allowsPath(e.path))
          .map((e) => {
            // A directory listing cannot prove a symlink (or chained symlink) stays inside grant.paths,
            // so strip linkDir and broken to avoid leaking outside target existence/type.
            if (e.type === "symlink") {
              const { linkDir: _ld, broken: _br, ...safe } = e;
              return safe;
            }
            return e;
          });
      }
      return { node: a.node, path: b.path, entries: entries.slice(0, a.limit), total: entries.length, truncated: entries.length > a.limit || b.truncated === true };
    });

    readTool(server, ctx, "filedeck_stat", {
      title: "Stat a path",
      description: "Gives the type, size, modification time and mode of one path.",
      input: { node: nodeArg, path: pathArg },
      output: { node: z.string(), entry: record },
    }, async (a, signal) => {
      nodeOk(a.node);
      pathOk(a.path);
      const r = scope.allowedPaths
        ? await verifyPathScope(a.node, a.path, signal)
        : await call.json(`/api/nodes/${encodeURIComponent(a.node)}/api/fs/stat?${new URLSearchParams({ path: a.path })}`, signal);
      if (r.status !== 200) throw failure(`${a.node}:${a.path}`, r.status, r.body);
      const entry = r.body as Record<string, unknown>;
      if (scope.allowedPaths && (typeof entry.path !== "string" || !scope.allowsPath(entry.path))) throw pathDenied();
      return { node: a.node, entry };
    });

    const rootsShape = z.array(record);
    readTool(server, ctx, "filedeck_scan_status", {
      title: "Scan status",
      description: "For each node: the scanned roots (when each was scanned and whether the stored sizes are current) and the scan jobs now or lately. `state` is available, unsupported, unavailable or forbidden; the roots need an administrator account when sign-in is on, and then `state` is forbidden and `roots` is empty.",
      input: { node: z.string().optional().describe("one node; all nodes when left out") },
      output: { nodes: z.array(z.object({ node: z.string(), state: z.string(), roots: rootsShape, scans: z.array(job) })) },
    }, async (a, signal) => {
      return { nodes: (await Promise.all(names(a.node).map((n) => this.scansOf(n, signal)))).map((x) => x.body) };
    });

    readTool(server, ctx, "filedeck_node_status", {
      title: "Node status",
      description: "The status of each node: size store, change watcher, event journal and scanned roots. `state` is available, unsupported or unavailable. With sign-in on, an account sees only what it may open (an administrator sees all).",
      input: { node: z.string().optional().describe("one node; all nodes when left out") },
      output: { nodes: z.array(record) },
    }, async (a, signal) => {
      const list = names(a.node);
      const all = list.length === this.o.nodes.length && a.node === undefined;
      const views = all ? await this.status(undefined, signal) : (await Promise.all(list.map((n) => this.status(n, signal)))).flat();
      return { nodes: views as unknown as Record<string, unknown>[] };
    });

    // ---- disk pressure (docs/disk-pressure.md): one-shot reads, no timer, no stream ----
    readTool(server, ctx, "filedeck_disk_pressure_nodes", {
      title: "Nodes with disk pressure",
      description: "A summary of disk load for each node: `state` (ok, unsupported or unavailable) and, for each disk, `util` and `psiFull10`. With sign-in on, an account sees only what it may open (an administrator sees all).",
      input: { node: z.string().optional().describe("one node; every node of the grant when left out") },
      output: { nodes: z.array(record) },
    }, async (a, signal) => {
      const list = names(a.node);
      if (!list.length) return { nodes: [] };
      // only the nodes of the grant are asked
      const q = list.map((n) => `node=${encodeURIComponent(n)}`).join("&");
      const r = await call.json(`/api/v1/disk-pressure/nodes?${q}`, signal);
      if (r.status !== 200) throw failure("disk pressure", r.status, r.body);
      return { nodes: (Array.isArray(r.body) ? r.body : []) as Record<string, unknown>[] };
    });

    readTool(server, ctx, "filedeck_disk_pressure", {
      title: "Disk pressure of a node",
      description: "One read of the disk load of a node: the rates of each disk, the pressure stall figures, and the top consumers (cgroups, services, processes and folders). With sign-in on, an account sees only what it may open (an administrator sees all).",
      input: {
        node: nodeArg,
        disk: z.string().min(1).optional().describe("one disk name; every disk when left out"),
        top: z.number().int().min(0).max(100).optional().describe("consumers for each disk, 0 to 100 (default 20)"),
      },
      output: { node: z.string(), snapshot: record },
    }, async (a, signal) => {
      const node = nodeOk(a.node);
      const q = new URLSearchParams({ node, ...(a.disk !== undefined ? { disk: a.disk } : {}), ...(a.top !== undefined ? { top: String(a.top) } : {}) });
      const r = await call.json(`/api/v1/disk-pressure?${q}`, signal);
      if (r.status !== 200) throw failure(`disk pressure of ${node}`, r.status, r.body);
      return { node, snapshot: (r.body ?? {}) as Record<string, unknown> };
    });

    readTool(server, ctx, "filedeck_pressure_levels", {
      title: "Filesystem levels of a node",
      description: "The free-space level of each local filesystem of a node now (one `statfs` for each). With sign-in on, an account sees only what it may open (an administrator sees all).",
      input: { node: nodeArg },
      output: { node: z.string(), levels: record },
    }, async (a, signal) => {
      const node = nodeOk(a.node);
      const r = await call.json(`/api/nodes/${encodeURIComponent(node)}/api/v1/pressure`, signal);
      if (r.status !== 200) throw failure(`filesystem levels of ${node}`, r.status, r.body);
      return { node, levels: (r.body ?? {}) as Record<string, unknown> };
    });

    // ---- disk verification (drive-test runs, results, stages and alerts; row 29.210) ----
    readTool(server, ctx, "filedeck_disk_verify_list", {
      title: "List disk verification runs",
      description: "Non-destructive drive verification runs (`drive-test` jobs) across allowed nodes, newest first, with state, stage progress and error.",
      input: {
        node: z.string().optional().describe("one node; every node of the grant when left out"),
        state: z.string().optional().describe("for example running, done or failed"),
        limit: z.number().int().min(1).max(200).default(50),
      },
      output: { runs: z.array(job), total: z.number(), truncated: z.boolean(), unavailable: z.array(z.string()) },
    }, async (a, signal) => {
      const keys = a.node ? [nodeOk(a.node)] : names(undefined);
      const unavailable: string[] = [];
      const lists = await Promise.all(keys.map((k) => this.nodeJobs(k, signal).catch(() => (unavailable.push(k), [] as JobSummary[]))));
      if (a.node && unavailable.length) throw new ToolError(`unavailable: disk verification runs of ${a.node}`);
      const all = lists
        .flat()
        .filter((j) => j.kind === "drive-test" && (!a.state || j.state === a.state))
        .sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0));
      return { runs: all.slice(0, a.limit), total: all.length, truncated: all.length > a.limit, unavailable };
    });

    readTool(server, ctx, "filedeck_disk_verify_get", {
      title: "Get a disk verification run",
      description: "One drive verification run by node and job id: state, stage progress, speed and legitimacy result, and disk alerts.",
      input: {
        node: nodeArg,
        id: z.string().min(1).describe("job id from filedeck_disk_verify_list"),
      },
      output: {
        node: z.string(),
        run: record,
        alerts: z.array(z.string()),
      },
    }, async (a, signal) => {
      const node = nodeOk(a.node);
      const r = await call.json(`/api/nodes/${encodeURIComponent(node)}/api/jobs/${encodeURIComponent(a.id)}`, signal);
      if (r.status === 404) throw new ToolError(`not found: disk verification run ${a.id}`);
      if (r.status !== 200) throw failure(`disk verification run ${a.id}`, r.status, r.body);
      const body = (r.body ?? {}) as Record<string, unknown>;
      if (body.kind !== "drive-test") throw new ToolError(`not found: job ${a.id} is not a disk verification run`);
      const alerts: string[] = [];
      const res = body.result as Record<string, unknown> | undefined;
      if (res) {
        if (res.legitimate === false) alerts.push("drive_legitimacy_failed");
        if (typeof res.corruptBlocks === "number" && res.corruptBlocks > 0) alerts.push(`corrupt_blocks:${res.corruptBlocks}`);
      }
      if (body.state === "failed" && typeof body.error === "string" && body.error) alerts.push(`run_failed:${body.error}`);
      return { node, run: body, alerts };
    });

    const jobFilter = { node: z.string().optional().describe("a node, or `hub` for hub operations; all when left out"), state: z.string().optional().describe("for example running or done"), kind: z.string().optional().describe("for example size, du, compress") };
    readTool(server, ctx, "filedeck_jobs_list", {
      title: "List jobs",
      description: "Jobs of the nodes and of the hub's own operations that the account can see, newest first. The job result is not included.",
      input: { ...jobFilter, limit: z.number().int().min(1).max(1000).default(100) },
      output: { jobs: z.array(job), total: z.number(), truncated: z.boolean(), unavailable: z.array(z.string()) },
    }, async (a, signal) => {
      if (a.node === HUB_KEY && !scope.allowsHubJobs) throw new ToolError("forbidden: the hub's operations are outside the grant");
      const keys = a.node ? [a.node === HUB_KEY ? HUB_KEY : nodeOk(a.node)] : [...names(undefined), ...(scope.allowsHubJobs ? [HUB_KEY] : [])];
      const unavailable: string[] = [];
      const lists = await Promise.all(keys.map((k) => this.nodeJobs(k, signal).catch(() => (unavailable.push(k), [] as JobSummary[]))));
      if (a.node && unavailable.length) throw new ToolError(`unavailable: jobs of ${a.node}`);
      const all = lists.flat().filter((j) => (!a.state || j.state === a.state) && (!a.kind || j.kind === a.kind)).sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0));
      return { jobs: all.slice(0, a.limit), total: all.length, truncated: all.length > a.limit, unavailable };
    });

    readTool(server, ctx, "filedeck_job_get", {
      title: "Get a job",
      description: "One job by id: state, progress and error. The job result is not included.",
      input: { id: z.string().min(1), node: z.string().optional().describe("the node, or `hub`; found by asking every source when left out") },
      output: { job },
    }, async (a, signal) => {
      if (a.node !== undefined && a.node !== HUB_KEY) nodeOk(a.node);
      const j = await this.findJob(a.id, a.node, signal, this.allowed(session));
      // a job of a source that the grant does not name is reported as not found
      if (!j || (j.node === HUB_KEY ? !scope.allowsHubJobs : !scope.allowsNode(j.node))) throw new ToolError(`not found: job ${a.id}`);
      return { job: j as unknown as Record<string, unknown> };
    });

    readTool(server, ctx, "filedeck_storage_groups", {
      title: "Storage groups",
      description: "Grouped storage totals for the nodes and groups the account can view.",
      input: { node: z.string().optional().describe("one node; all nodes when left out") },
      output: { groups: record },
    }, async (a, signal) => {
      if (a.node) nodeOk(a.node);
      else if (names(undefined).length !== this.o.nodes.length) throw new ToolError("forbidden: this grant names some nodes only: give a node");
      const r = await call.json(`/api/groups${a.node ? `?node=${encodeURIComponent(a.node)}` : ""}`, signal);
      if (r.status !== 200) throw failure("storage groups", r.status, r.body);
      return { groups: r.body as Record<string, unknown> };
    });

    readTool(server, ctx, "filedeck_change_events", {
      title: "Recent change events",
      description:
        "Reads change events of one node from its journal (docs/change-events.md). Give `since` (a cursor from an earlier answer) to continue. Without it the read starts at the oldest event the journal keeps. " +
        "It ends at `limit` events, after `idleMs` with no event, or after `maxMs`. `nextCursor` is the place to continue from. With sign-in on, an account sees only what it may open (an administrator sees all).",
      input: {
        node: nodeArg,
        since: z.string().optional().describe("cursor <node>:<epoch>:<seq>"),
        kind: z.array(z.enum(["create", "delete", "modify", "close_write", "attrib", "move"])).optional(),
        prefix: z.array(z.string()).optional().describe("absolute path prefixes"),
        glob: z.array(z.string()).optional(),
        type: z.enum(["file", "dir"]).optional(),
        label: z.array(z.string()).optional().describe("key:value"),
        limit: z.number().int().min(1).max(1000).default(100),
        idleMs: z.number().int().min(50).max(5000).default(750),
        maxMs: z.number().int().min(100).max(20_000).default(5000),
      },
      output: { node: z.string(), events: z.array(record), count: z.number(), nextCursor: z.string().optional(), needsRescan: z.boolean().describe("true when the answer holds a reset or overflow event: scan what you follow again"), ended: z.enum(["limit", "idle", "timeout", "lagged", "closed"]) },
    }, async (a, signal) => {
      nodeOk(a.node);
      let prefixes = a.prefix;
      if (scope.allowedPaths) {
        if (prefixes?.length) {
          for (const p of prefixes) pathOk(p);
        } else {
          prefixes = [...scope.allowedPaths];
        }
      }
      let since = a.since;
      if (!since) {
        const [st] = await this.status(a.node, signal);
        // `since` is exclusive: the place just before the oldest event makes the read start at that event
        const oldest = st?.state === "available" ? /^(.*:)(\d+)$/.exec(st.status.journal.oldestCursor ?? "") : null;
        if (oldest) since = `${oldest[1]}${Math.max(0, Number(oldest[2]) - 1)}`;
      }
      let postFilter: Filter | undefined;
      if (scope.allowedPaths && (a.glob?.length || a.label?.length || a.kind?.length)) {
        try {
          postFilter = new Filter({
            ...(a.glob?.length ? { glob: a.glob } : {}),
            ...(a.label?.length ? { label: a.label } : {}),
            ...(a.kind?.length ? { kind: a.kind } : {}),
            ...(a.type ? { type: a.type } : {}),
          });
        } catch (e) {
          if (e instanceof FsError) throw new ToolError(e.message);
          throw e;
        }
      }
      const q = new URLSearchParams();
      for (const v of prefixes ?? []) q.append("prefix", v);
      // When grant.paths is set, never forward glob/label/kind to the agent: apply them after redacting
      // moves so hidden endpoints and labels cannot be probed as an oracle.
      if (!scope.allowedPaths) {
        for (const k of ["kind", "glob", "label"] as const) for (const v of a[k] ?? []) q.append(k, v);
      }
      if (a.type) q.set("type", a.type);
      if (since) q.set("since", since);
      const stop = new AbortController();
      const res = await call.stream(`/api/nodes/${encodeURIComponent(a.node)}/api/v1/changes?${q}`, AbortSignal.any([signal, stop.signal]));
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw failure(`change events of ${a.node}`, res.status, undefined);
      }
      const events: Record<string, unknown>[] = [];
      let nextCursor = since;
      let ended: "limit" | "idle" | "timeout" | "lagged" | "closed" = "closed";
      let needsRescan = false;
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      const deadline = Date.now() + a.maxMs;
      try {
        read: for (;;) {
          const wait = Math.min(a.idleMs, deadline - Date.now());
          if (wait <= 0) {
            ended = "timeout";
            break;
          }
          let idle: NodeJS.Timeout | undefined;
          const got = await Promise.race([reader.read(), new Promise<"idle">((r) => (idle = setTimeout(() => r("idle"), wait)))]).finally(() => clearTimeout(idle));
          if (got === "idle") {
            ended = Date.now() >= deadline ? "timeout" : "idle";
            break;
          }
          if (got.done) break;
          buf += dec.decode(got.value, { stream: true });
          for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line) continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (typeof ev.cursor === "string") nextCursor = ev.cursor;
            if (ev.kind === "ping" || ev.kind === "ready") continue;
            const filtered = filterChangeEvent(ev, scope);
            if (!filtered) continue;
            if (postFilter) {
              const kind = typeof filtered.kind === "string" ? filtered.kind : "";
              if (kind !== "lagged") {
                const ok = postFilter.match({
                  kind: kind as never,
                  dir: filtered.dir === true,
                  path: typeof filtered.path === "string" ? filtered.path : undefined,
                  from: typeof filtered.from === "string" ? filtered.from : undefined,
                  labels: filtered.labels && typeof filtered.labels === "object" ? (filtered.labels as Record<string, string>) : undefined,
                  fromLabels: filtered.fromLabels && typeof filtered.fromLabels === "object" ? (filtered.fromLabels as Record<string, string>) : undefined,
                });
                if (!ok) continue;
              }
            }
            if (filtered.kind === "reset" || filtered.kind === "overflow") needsRescan = true;
            events.push(filtered);
            if (filtered.kind === "lagged") {
              ended = "lagged"; // too slow: the stream ends, and `cursor` is the place to continue from
              break read;
            }
            if (events.length >= a.limit) {
              ended = "limit";
              break read;
            }
          }
        }
      } finally {
        stop.abort();
        await reader.cancel().catch(() => undefined);
      }
      return { node: a.node, events, count: events.length, ...(nextCursor ? { nextCursor } : {}), needsRescan, ended };
    });

    // ---- resources ----
    // A resource outside the grant is not registered (a template that no URI of the grant can match), and a read of a URI outside it is refused.
    const guard = (uri: string) => {
      if (!scope.allowsResource(uri)) throw denied(uri);
    };
    const nodeList = (what: string, make: (n: string) => string) => async () => ({
      resources: this.o.nodes.map((n) => ({ uri: make(n), name: `${n} ${what}`, mimeType: "application/json" })).filter((r) => scope.allowsResource(r.uri)),
    });
    const complete = { node: async (v: string) => this.o.nodes.filter((n) => n.startsWith(v) && scope.allowsNode(n)) };
    // an unknown node in a resource URI is "resource not found" (-32002), not an internal error
    const nodeOfUri = (v: string | string[] | undefined) => {
      const node = decodePart(v);
      if (!this.o.nodes.includes(node)) throw notFound(`node ${node}`);
      return node;
    };
    const template = (pattern: string, list: ResourceTemplate extends never ? never : ConstructorParameters<typeof ResourceTemplate>[1]) => new ResourceTemplate(pattern, list);

    if (scope.allowsResource(URI.nodes))
      server.registerResource("nodes", URI.nodes, { title: "Nodes", description: "The nodes and network sources, and whether each answers.", mimeType: "application/json" }, async (uri, extra) => {
        guard(uri.href);
        const v = await this.readVisible(extra.signal);
        const nodes = v.body.nodes.filter((n) => scope.allowsNode(n.name)).map((n) => filterNodeForScope(n as { name: string; online: boolean; roots?: unknown }, scope));
        // the key has the nodes and sources of the account, with the answer of a running watch where there is one: a notice makes the same key
        return this.resource(uri.href, this.snapKey(URI.nodes) ?? nodesKey(v.body.nodes, v.sources), { nodes, sources: v.body.sources });
      });
    if (scope.allowsHubJobs)
      server.registerResource("hub-jobs", URI.hubJobs, { title: "Hub operations", description: "The hub's own jobs: copy, move, trash and sync.", mimeType: "application/json" }, async (uri, extra) => {
        guard(uri.href);
        const jobs = await this.nodeJobs(HUB_KEY, extra.signal);
        return this.resource(uri.href, jobKey(jobs), { node: HUB_KEY, jobs });
      });
    if (scope.allowsTemplate("filedeck://nodes/{node}/status"))
      server.registerResource("node-status", template("filedeck://nodes/{node}/status", { list: nodeList("status", URI.status), complete }), { title: "Node status", mimeType: "application/json" }, async (uri, v, extra) => {
        guard(uri.href);
        const [st] = await this.status(nodeOfUri(v.node), extra.signal);
        return this.resource(uri.href, st ? statusDigest(st) : "none", { ...(st as unknown as Record<string, unknown>) });
      });
    if (scope.allowsTemplate("filedeck://nodes/{node}/scans"))
      server.registerResource("node-scans", template("filedeck://nodes/{node}/scans", { list: nodeList("scans", URI.scans), complete }), { title: "Node scans", mimeType: "application/json" }, async (uri, v, extra) => {
        guard(uri.href);
        const scans = await this.scansOf(nodeOfUri(v.node), extra.signal);
        return this.resource(uri.href, scans.key, scans.body);
      });
    if (scope.allowsTemplate("filedeck://nodes/{node}/jobs"))
      server.registerResource("node-jobs", template("filedeck://nodes/{node}/jobs", { list: nodeList("jobs", URI.jobs), complete }), { title: "Node jobs", mimeType: "application/json" }, async (uri, v, extra) => {
        guard(uri.href);
        const node = nodeOfUri(v.node);
        const jobs = await this.nodeJobs(node, extra.signal);
        return this.resource(uri.href, jobKey(jobs), { node, jobs });
      });
    if (scope.allowsTemplate("filedeck://jobs/{id}"))
      server.registerResource("job", template("filedeck://jobs/{id}", {
        list: async () => {
          // the first listing of a session starts the watches (server.ts); it waits here for their first answer
          const mine = this.allowed(session).map((k) => this.watches.get(k)!);
          await Promise.all(mine.map((w) => w.ready(5000)));
          const jobs = mine.flatMap((w) => [...(w.snapshot.jobs?.values() ?? [])]).filter((j) => scope.allowsResource(URI.job(j.id))).slice(0, MAX_LISTED_JOBS);
          return { resources: jobs.map((j) => ({ uri: URI.job(j.id), name: `${j.title} (${j.node})`, mimeType: "application/json" })) };
        },
      }), { title: "Job", mimeType: "application/json" }, async (uri, v, extra) => {
        guard(uri.href);
        const id = decodePart(v.id);
        const j = await this.findJob(id, undefined, extra.signal, this.allowed(session));
        if (!j) throw notFound(`job ${id}`);
        return this.resource(uri.href, jobOneKey(j), { job: j });
      });
  }
}

/**
 * The core module: the read-only tools and the `filedeck://` resources of nodes, scans, jobs, status, storage groups and change events, and the
 * shared watches that turn agent state changes into notifications. Everything is kept for each audience (an account, or the open hub), because
 * what an account may read differs from one account to the next. Sessions of one audience share one watch for each node.
 */
export class CoreModule implements McpModule {
  readonly name = "core";
  private sink?: McpEventSink;
  private readonly audiences = new Map<string, AudienceCore>();

  constructor(private readonly o: CoreOptions) {}

  private of(s: McpSession): AudienceCore {
    let a = this.audiences.get(s.audience);
    if (!a) this.audiences.set(s.audience, (a = new AudienceCore({ ...this.o, call: s.call, audience: s.audience, metrics: s.metrics, sink: () => this.sink })));
    return a;
  }

  /** Sources with a running loop (a gauge). */
  get running(): number {
    return [...this.audiences.values()].reduce((n, a) => n + a.running, 0);
  }

  start(sink: McpEventSink): void {
    this.sink = sink;
  }

  register(server: McpServer, s: McpSession): void {
    this.of(s).register(server, s);
  }

  follow(uri: string, s: McpSession): Promise<McpRelease | null> {
    return this.of(s).follow(uri, s);
  }

  followList(s: McpSession): McpRelease {
    return this.of(s).followList(s);
  }

  /** The URI of a subscription as it is built from its decoded parts, so `hq%30` and `hq0` are one resource. Undefined when it is not a URI of this module. */
  canonical(uri: string): string | undefined {
    const n = NODE_URI.exec(uri);
    const j = JOB_URI.exec(uri);
    try {
      if (n) {
        const node = decodeURIComponent(n[1]!);
        return n[2] === "status" ? URI.status(node) : n[2] === "scans" ? URI.scans(node) : URI.jobs(node);
      }
      if (j) return URI.job(decodeURIComponent(j[1]!));
    } catch {
      return undefined; // a bad escape: `follow` refuses it
    }
    return undefined;
  }

  async stop(): Promise<void> {
    await Promise.all([...this.audiences.values()].map((a) => a.stop()));
  }
}
