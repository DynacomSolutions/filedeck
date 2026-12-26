import { Hono } from "hono";
import { serve } from "@hono/node-server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceListChangedNotificationSchema, ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";
import { DISK_ACCESS_HEADER } from "../src/disk-history-types.ts";
import { createMcp, type McpOptions } from "../src/mcp/index.ts";
import { USER_HEADER, verifyClaim } from "../src/auth/identity.ts";
import { restrictGroups, withGroupPaths } from "../src/group-access.ts";
import { parseGroupRules } from "../src/group-rules.ts";
import { filterNdjson, viewChangeLine, viewFilesystems, viewNodeStatus } from "../src/status-view.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const until = async (f: () => boolean, ms = 8000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await sleep(10);
  if (!f()) throw new Error("condition not met in time");
};

export interface FakeJob { id: string; kind: string; title: string; state: string; origin: string; progress: { entries: number }; createdAt: number; finishedAt?: number; error?: string; result?: unknown }

/** An agent whose state a test changes by hand: jobs, node status, stored sizes and a change journal. */
export function fakeAgent() {
  const state = {
    jobs: [] as FakeJob[],
    scannedAt: 1000 as number | null,
    watcherRunning: true,
    stored: new Set(["/data"]),
    duAccess: "1" as string | undefined,
    changes: [] as Record<string, unknown>[],
    hits: new Map<string, number>(),
    pressureQueries: [] as string[],
    delay: new Map<string, number>(),
    hold: new Map<string, Promise<void>>(),
    /** paths that answer 500 */
    fail: new Set<string>(),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    const p = new URL(c.req.url).pathname;
    state.hits.set(p, (state.hits.get(p) ?? 0) + 1);
    const d = state.delay.get(p);
    if (d) await sleep(d);
    await state.hold.get(p);
    if (state.fail.has(p)) return c.json({ error: "broken" }, 500);
    await next();
  });
  app.get("/healthz", (c) => c.text("ok"));
  app.get("/api/info", (c) => c.json({ node: "test" }));
  app.get("/api/jobs", (c) => c.json({ jobs: state.jobs }));
  app.get("/api/jobs/:id", (c) => {
    const j = state.jobs.find((x) => x.id === c.req.param("id"));
    return j ? c.json(j) : c.json({ error: "not found" }, 404);
  });
  app.get("/api/node-status", (c) =>
    c.json({
      sampledAt: Date.now(),
      sizeStore: { available: true, damaged: false },
      roots: [{ path: "/", scannedAt: state.scannedAt, fullScan: state.scannedAt !== null, state: state.scannedAt ? "current" : "missing" }],
      watcher: { kind: "fanotify", running: state.watcherRunning, ready: true, mounts: 1, watched: 1, covered: 1, unsupported: 0, aliases: 0, unwatched: 0, excluded: 0, backlog: 0, lostEvents: 0, unresolved: 0, unwatchedPaths: [], coverage: [] },
      journal: { serving: true, epoch: "e1", oldestCursor: "n:e1:1", newestCursor: `n:e1:${state.changes.length}`, oldestAgeMs: Date.now() % 1000, bytes: Date.now() % 100000, subscribers: { socket: 0, http: 0, internal: 0 }, lagMs: 0, overflows: 0, dropped: 0 },
    }),
  );
  app.get("/api/du", (c) => {
    if (state.duAccess !== undefined && c.req.header(USER_HEADER)) c.header(DISK_ACCESS_HEADER, state.duAccess);
    const path = c.req.query("path") ?? "/";
    if (!state.stored.has(path)) return c.body(null, 204);
    return c.json({ path, entries: [{ path, type: "dir", bytes: 100, diskBytes: 4096, scannedAt: 1000 }, { path: path + "/a", type: "dir", bytes: 60, diskBytes: 4096 }], cached: true, truncated: false, watched: true });
  });
  app.get("/api/fs/list", (c) => c.json({ path: c.req.query("path") ?? "/", entries: [{ name: "a", path: "/data/a", type: "dir", size: 0, mtime: 1, mode: 493 }, { name: "b.txt", path: "/data/b.txt", type: "file", size: 5, mtime: 1, mode: 420 }], truncated: false }));
  app.get("/api/fs/stat", (c) => (c.req.query("path") === "/missing" ? c.json({ error: "not found" }, 404) : c.json({ name: "b.txt", path: c.req.query("path"), type: "file", size: 5, mtime: 1, mode: 420 })));
  app.get("/api/v1/disk-pressure", (c) => {
    state.pressureQueries.push(c.req.url.split("?")[1] ?? "");
    return c.json({ source: "fake", at: 1, psi: { full: { avg10: 2.5 } }, disks: [{ name: "sda", util: 40, consumers: [] }, { name: "sdb", util: 5, consumers: [] }].filter((d) => !c.req.query("disk") || d.name === c.req.query("disk")) });
  });
  app.get("/api/v1/pressure", (c) => c.json({ filesystems: [{ path: "/data", level: "ok", freePercent: 40 }] }));
  const rules = parseGroupRules(JSON.stringify({ n: [{ name: "Open", paths: ["/data/open"] }, { name: "Payroll", paths: ["/data/payroll"] }] }), "n");
  app.get("/api/groups", async (c) => {
    const header = c.req.header(USER_HEADER);
    const claim = header ? verifyClaim(header, "agent-secret", Date.now()) : null;
    const group = (name: string, bytes: number) => ({ name, bytes, scannedAt: 1, stale: false, notStored: false, errors: 0, hardLinks: "normal" as const });
    const report = { node: "n", labels: [], drives: [{ id: "d", devices: [{ name: "d", model: null }], mounts: ["/data"], usedBytes: 30, capacityBytes: 100, overageBytes: 0, groups: [group("Open", 10), group("Payroll", 20)] }] };
    if (claim?.storageView) return c.json(await restrictGroups(report, rules, async (paths) => paths.map((p) => p === "/data/open" || p === "/data")), 200, { [DISK_ACCESS_HEADER]: "1" });
    return c.json(withGroupPaths(report, rules));
  });
  // the view routes (status-view.ts) for an account that is not an administrator: only what it may open (here: /data/open and what is below it)
  const may = async (paths: string[]) => paths.map((p) => p === "/data/open" || p.startsWith("/data/open/") || p === "/data");
  app.get("/api/v1/view/node-status", async (c) => {
    const status = { sampledAt: 1, sizeStore: { available: true, damaged: false }, roots: [{ path: "/", scannedAt: 1, fullScan: true, state: "current" }, { path: "/data/open", scannedAt: 1, fullScan: true, state: "current" }, { path: "/data/payroll", scannedAt: 1, fullScan: true, state: "current" }],
      watcher: { kind: "fanotify", running: true, ready: true, mounts: 0, watched: 0, covered: 0, unsupported: 0, aliases: 0, unwatched: 0, excluded: 0, backlog: 0, lostEvents: 0, unresolved: 0, unwatchedPaths: [], coverage: [] },
      journal: { serving: true, epoch: "e", oldestCursor: null, newestCursor: null, oldestAgeMs: 0, bytes: 5, subscribers: { socket: 0, http: 1, internal: 0 }, lagMs: 0, overflows: 0, dropped: 0 } };
    return c.json(await viewNodeStatus(status as never, may));
  });
  app.get("/api/v1/view/pressure", async (c) => c.json({ filesystems: await viewFilesystems([{ path: "/data", level: "ok", freePercent: 40 }, { path: "/data/payroll", level: "critical", freePercent: 1 }], may) }));
  app.get("/api/v1/view/disk-pressure", (c) => c.json({ source: "fake", at: 1, psi: { full: { avg10: 2.5 } }, disks: [{ name: "sda", util: 40, consumers: [] }, { name: "No access", util: 5, consumers: [], restricted: true }] }));
  app.get("/api/v1/view/changes", (c) => {
    const lines = state.changes;
    const body = filterNdjson(new ReadableStream<Uint8Array>({ start(ctl) { for (const l of lines) ctl.enqueue(new TextEncoder().encode(JSON.stringify(l) + "\n")); ctl.close(); } }), (l) => viewChangeLine(l, may));
    return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
  });
  app.get("/api/v1/changes", (c) => {
    const since = c.req.query("since");
    const from = since ? Number(since.split(":")[2]) : 0;
    const enc = new TextEncoder();
    const lines = state.changes.filter((e) => Number(String(e.cursor).split(":")[2]) > from);
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        for (const l of lines) ctl.enqueue(enc.encode(JSON.stringify(l) + "\n"));
        c.req.raw.signal.addEventListener("abort", () => { try { ctl.close(); } catch { /* closed */ } });
      },
    });
    return new Response(body, { headers: { "content-type": "application/x-ndjson" } });
  });
  return { app, state };
}

export interface GrantDef {
  id: string;
  token: string;
  resources: string[];
  tools: string[];
  paths?: string[];
  account?: string;
}

export const ALL_TOKEN = "mcp-token-" + "z".repeat(30);
export const everything = (over: Partial<GrantDef> = {}): GrantDef => ({ id: "all", token: ALL_TOKEN, resources: ["filedeck://"], tools: ["*"], ...over });

/**
 * A copy of a checked-in test certificate in `dir` (`tls` or `renewed`). They are self-signed, valid for 100 years, for localhost and 127.0.0.1.
 * The tests need no openssl program: `test/fixtures/mcp-tls/make.sh` made them. A copy, because a test may overwrite the files.
 */
export function makeCert(dir: string, name: "tls" | "renewed" = "tls"): { cert: string; key: string } {
  const from = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-tls");
  const cert = path.join(dir, `${name}.crt`);
  const key = path.join(dir, `${name}.key`);
  fs.copyFileSync(path.join(from, `${name}.crt`), cert);
  fs.copyFileSync(path.join(from, `${name}.key`), key);
  return { cert, key };
}

export interface Boot {
  agent: ReturnType<typeof fakeAgent>;
  hub: ReturnType<typeof createHub>;
  mcp: NonNullable<Awaited<ReturnType<typeof createMcp>>>;
  url: string;
  /** the token of the first grant */
  token: string;
  /** a private folder for this boot: grants, tokens and certificates */
  dir: string;
  /** writes the grants file and the token files again (the hub reads them again by itself) */
  setGrants(defs: GrantDef[]): void;
  tls?: { cert: string; key: string };
  /** a connected client with notification counters */
  connect(o?: { token?: string }): Promise<Conn>;
  close(): Promise<void>;
}
export interface Conn {
  client: Client;
  updated: { uri: string; _meta?: { filedeck?: { eventId: string; revision: number; uri: string } } }[];
  listChanged: { n: number; metas: unknown[] };
  transport: StreamableHTTPClientTransport;
  close(): Promise<void>;
}

export async function boot(o: { agentUrl?: string; auth?: boolean; account?: string; admin?: boolean; grants?: GrantDef[]; tls?: boolean; env?: Record<string, string>; mcp?: McpOptions } = {}): Promise<Boot> {
  // What is made so far is closed again when a later step fails: a failed boot must leave no server, timer or folder, or the test file never ends.
  const cleanups: (() => Promise<void> | void)[] = [];
  const unwind = async () => {
    for (const f of cleanups.reverse()) await Promise.resolve(f()).catch(() => undefined);
  };
  try {
    return await bootSteps(o, cleanups);
  } catch (e) {
    await unwind();
    throw e;
  }
}

async function bootSteps(o: Parameters<typeof boot>[0] & {}, cleanups: (() => Promise<void> | void)[]): Promise<Boot> {
  const agent = fakeAgent();
  const agentServer = o.agentUrl ? undefined : await new Promise<ReturnType<typeof serve>>((res) => {
    const s = serve({ fetch: agent.app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s));
  });
  cleanups.push(() => {
    agentServer?.close();
    (agentServer as unknown as { closeAllConnections?(): void } | undefined)?.closeAllConnections?.();
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mcp-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const grantsFile = path.join(dir, "grants.json");
  const setGrants = (defs: GrantDef[]) => {
    const list = defs.map((d) => {
      const tokenFile = path.join(dir, `token-${d.id}`);
      fs.writeFileSync(tokenFile, d.token + "\n");
      return { id: d.id, tokenFile, resources: d.resources, tools: d.tools, ...(d.paths ? { paths: d.paths } : {}), ...(d.account ? { account: d.account } : {}) };
    });
    fs.writeFileSync(grantsFile + ".tmp", JSON.stringify(list));
    fs.renameSync(grantsFile + ".tmp", grantsFile);
  };
  const defs = o.grants ?? [everything()];
  setGrants(defs);
  const tls = o.tls ? makeCert(dir) : undefined;
  const base = loadConfig({
    FILEDECK_MODE: "hub",
    FILEDECK_STATIC: "/nonexistent",
    NODES: `n=${o.agentUrl ?? `http://127.0.0.1:${(agentServer!.address() as AddressInfo).port}`}`,
    FILEDECK_MCP_PORT: "9092",
    FILEDECK_MCP_GRANTS_FILE: grantsFile,
    ...(tls ? { FILEDECK_MCP_TLS_CERT: tls.cert, FILEDECK_MCP_TLS_KEY: tls.key } : { FILEDECK_MCP_ALLOW_PLAINTEXT: "1" }),
    ...(o.auth ? { FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-secret" } : {}),
    ...(o.account ? { FILEDECK_MCP_ACCOUNT: o.account } : {}),
    ...o.env,
  } as never);
  const cfg = { ...base, mcpPollMs: 100 };
  const hub = createHub(cfg);
  cleanups.push(() => hub.close());
  if (o.auth) {
    const names = new Set([o.account, ...defs.map((d) => d.account)].filter((n): n is string => !!n && n !== "root"));
    for (const name of names) hub.auth!.accounts.create({ name, password: "pw-long-enough-1", admin: o.admin ?? true, nodes: { n: { runAs: "svc", grants: [{ path: "/", write: false }] } } });
  }
  const mcp = await createMcp(cfg, hub as never, { log: () => undefined, keepAliveMs: 0, ...o.mcp });
  if (!mcp) throw new Error("boot: createMcp returned no server");
  cleanups.push(async () => {
    await mcp.stop();
    mcp.server.closeAllConnections();
    if (mcp.server.listening) await new Promise<void>((r) => mcp.server.close(() => r()));
  });
  await new Promise<void>((r) => mcp.server.listen(0, "127.0.0.1", r));
  const url = `${tls ? "https" : "http"}://127.0.0.1:${(mcp.server.address() as AddressInfo).port}`;
  const conns: Conn[] = [];
  const b: Boot = {
    agent, hub, mcp, url, dir, setGrants, tls, token: defs[0]?.token ?? ALL_TOKEN,
    async connect(c = {}) {
      const client = new Client({ name: "test", version: "1" });
      const transport = new StreamableHTTPClientTransport(new URL(url + "/mcp"), { requestInit: { headers: { authorization: `Bearer ${c.token ?? b.token}` } } });
      // a clean goodbye ends the session on the server (DELETE); closing the client alone leaves it to the idle sweep
      const conn: Conn = { client, transport, updated: [], listChanged: { n: 0, metas: [] }, close: async () => { await transport.terminateSession().catch(() => undefined); await client.close(); } };
      client.setNotificationHandler(ResourceUpdatedNotificationSchema, (n) => void conn.updated.push(n.params as never));
      client.setNotificationHandler(ResourceListChangedNotificationSchema, (n) => {
        conn.listChanged.metas.push((n.params as { _meta?: unknown } | undefined)?._meta);
        conn.listChanged.n++;
      });
      // a client is closed by close() even when its connect fails
      conns.push(conn);
      await client.connect(transport);
      return conn;
    },
    async close() {
      for (const c of conns) await c.close().catch(() => undefined);
      conns.length = 0;
      await unwindAll();
    },
  };
  const unwindAll = async () => {
    for (const f of cleanups.splice(0).reverse()) await Promise.resolve(f()).catch(() => undefined);
  };
  return b;
}

export const job = (id: string, kind: string, state: string, extra: Partial<FakeJob> = {}): FakeJob => ({ id, kind, title: `${kind} ${id}`, state, origin: "cli", progress: { entries: 1 }, createdAt: Date.now(), ...extra });
export const bodyOf = (r: { contents: unknown[] }) => JSON.parse(String((r.contents[0] as { text?: unknown }).text)) as Record<string, any>;

/** Two fake agents that a test serves itself, for hubs with more than one node. */
export async function twoAgents() {
  const make = async () => {
    const agent = fakeAgent();
    const server = await new Promise<ReturnType<typeof serve>>((res) => {
      const s = serve({ fetch: agent.app.fetch, port: 0, hostname: "127.0.0.1" }, () => res(s));
    });
    return { agent, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.close(); (server as unknown as { closeAllConnections?(): void }).closeAllConnections?.(); } };
  };
  const n = await make();
  const m = await make();
  return { n, m, nodes: `n=${n.url},m=${m.url}`, close: () => { n.close(); m.close(); } };
}
