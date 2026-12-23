import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createAgent } from "../src/agent.ts";
import { createWorkerApp } from "../src/worker.ts";
import { createHub } from "../src/hub.ts";
import { loadConfig } from "../src/config.ts";
import { runAs } from "../src/auth/context.ts";
import type { Identity } from "../src/auth/identity.ts";
import type { SystemAuth } from "../src/auth/routes.ts";
import { AGENT_ROUTES, AGENT_UPGRADE_PENDING, decideNodeAccess, NOT_FORWARDED, routeClass, type Caller, type RouteClass } from "../src/node-access.ts";

/**
 * The contract of the shared node-access check (docs/node-access.md):
 *  1. every route of the agents is in the hub's route table (an unlisted route is denied);
 *  2. the outcome for each route class, caller and agent kind;
 *  3. the same through a real hub, with agents that do and do not confirm.
 */

// ---------------------------------------------------------------- 1. the routes

const here = path.dirname(fileURLToPath(import.meta.url));
const rustSources = path.resolve(here, "../../agent/crates/fd-http/src");
// (the Docker image build copies no Rust sources: the Rust checks run in the CI jobs that have the checkout)
const hasRust = fs.existsSync(rustSources);

/** Every route of the TypeScript agent (sign-in on, every optional route on) and of its account worker. */
interface Found { methods: string[]; path: string }
async function typescriptRoutes(): Promise<Found[]> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-node-access-")));
  const env = { FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_AGENT_TOKEN: "t", FILEDECK_AUTH: "on", FILEDECK_MOUNT_FILL: "off", FILEDECK_PRESSURE: "on", FILEDECK_PRESSURE_LEVELS: '{"/":{"warn":10}}', FILEDECK_DEBUG_PROFILING: "on", FILEDECK_INDEX_DIR: path.join(root, "state") };
  fs.mkdirSync(env.FILEDECK_INDEX_DIR);
  const cfg = loadConfig(env as never);
  const agent = createAgent(cfg) as unknown as Hono & { close(): Promise<void> };
  try {
    const out = new Map<string, Found>();
    for (const app of [agent, createWorkerApp(cfg)]) {
      for (const r of app.routes) {
        // (a route that answers every method is a check step: its handlers are listed on their own; HEAD is a GET)
        if (r.path.includes("*") || r.method === "ALL" || r.method === "HEAD") continue;
        out.set(`${r.method} ${r.path}`, { methods: [r.method], path: r.path });
      }
    }
    return [...out.values()];
  } finally {
    await agent.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * The routes of the Rust agent, read from its router: every `.route("path", get(..).delete(..))` with the methods it names (also over several lines),
 * and its list of change routes, which answer every method with 403.
 */
function rsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...rsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".rs")) out.push(full);
  }
  return out;
}

function rustRoutes(): Found[] {
  const out: Found[] = [];
  for (const file of rsFiles(rustSources)) {
    const text = fs.readFileSync(file, "utf8");
    const calls = [...text.matchAll(/\.route\(\s*"([^"]+)"\s*,/g)];
    calls.forEach((m, i) => {
      const body = text.slice(m.index! + m[0].length, calls[i + 1]?.index ?? m.index! + m[0].length + 400).split(/\.merge\(|\.fallback\(|\.layer\(/)[0]!;
      const methods = [...body.matchAll(/\b(get|post|put|delete|patch)\(/g)].map((x) => x[1]!.toUpperCase());
      if (methods.length) out.push({ methods, path: m[1]!.replace(/\{[a-z_]+\}/g, ":id") });
    });
    const write = /const WRITE: &\[&str\] = &\[([^\]]*)\]/.exec(text);
    for (const m of write?.[1]?.matchAll(/"([^"]+)"/g) ?? []) out.push({ methods: ["POST", "PUT", "PATCH", "DELETE"], path: m[1]! });
  }
  return out;
}

/** A route is in the table when one of its methods has an entry of exactly that method (a route that answers all of them: at least one). */
const listed = (r: Found, all = false) => (all ? r.methods.every : r.methods.some).call(r.methods, (m: string) => routeClass(m, r.path) !== undefined);

test("every route of the TypeScript agent and its worker is in the hub route table", async () => {
  const routes = await typescriptRoutes();
  assert.ok(routes.length > 80, `only ${routes.length} routes found: the enumeration is broken`);
  const missing = routes.filter((r) => !NOT_FORWARDED.some((re) => re.test(r.path)) && !listed(r, true));
  assert.deepEqual(missing, [], "add these routes to AGENT_ROUTES in src/node-access.ts, with a class and a reason");
});

test("every route of the Rust agent is in the hub route table", { skip: !hasRust && "no Rust sources in this build" }, () => {
  const routes = rustRoutes();
  assert.ok(routes.length > 25, `only ${routes.length} routes found: the enumeration is broken`);
  // every method the router names is an entry of that method (the change routes, which answer every method with 403, need one entry)
  const missing = routes.filter((r) => !NOT_FORWARDED.some((re) => re.test(r.path)) && !listed(r, r.methods.length < 4));
  assert.deepEqual(missing, [], "add these routes to AGENT_ROUTES in src/node-access.ts, with a class and a reason");
  assert.ok(routes.some((r) => r.path === "/api/jobs/:id" && r.methods.includes("DELETE")), "the scan reads a route over several lines and a method other than get and post");
});

test("both agents have the account lookup route the hub calls (POST /api/auth/lookup, not forwarded to callers)", { skip: !hasRust && "no Rust sources in this build" }, async () => {
  const has = (rs: Found[]) => rs.some((r) => r.path === "/api/auth/lookup" && r.methods.includes("POST"));
  assert.ok(has(rustRoutes()), "the Rust agent has no /api/auth/lookup");
  assert.ok(has(await typescriptRoutes()), "the TypeScript agent has no /api/auth/lookup");
});

test("every entry of the route table is a route of an agent (no stale entry)", { skip: !hasRust && "no Rust sources in this build" }, async () => {
  const known = [...(await typescriptRoutes()), ...rustRoutes()];
  const stale = AGENT_ROUTES.filter((e) => !known.some((r) => e.path === r.path && r.methods.includes(e.method)));
  // (entries that name a route no agent registers on this platform are listed here, with the reason)
  const allowed = new Set(["/api/fs/zip-ticket"]);
  assert.deepEqual(stale.filter((e) => !allowed.has(e.path)).map((e) => e.path), []);
});

test("every entry has a reason and a class, and no path is listed twice for one method kind", () => {
  const seen = new Set<string>();
  for (const e of AGENT_ROUTES) {
    assert.ok(e.why.length > 3, e.path);
    const key = `${e.method}:${e.path}`;
    assert.ok(!seen.has(key), `listed twice: ${key}`);
    seen.add(key);
  }
});

test("a route that is not in the table has no class, whatever the method, and paths are read like the agent reads them", () => {
  for (const m of ["GET", "POST", "PUT", "DELETE"]) assert.equal(routeClass(m, "/api/brand-new"), undefined);
  assert.equal(routeClass("POST", "/api/fs/list"), undefined, "a write method on a read route is not listed");
  assert.equal(routeClass("GET", "/api/fs/write"), undefined, "a read method on a write route is not listed");
  assert.equal(routeClass("GET", "/api/fs/list/"), "folder-read");
  assert.equal(routeClass("GET", "/api/fs/../debug/heap"), "admin", "dot segments are resolved before the class is read");
  assert.equal(routeClass("GET", "/api/%66s/list"), "folder-read", "escapes of plain characters are resolved");
  assert.equal(routeClass("GET", "/%68ealthz"), undefined, "a route is public only by its plain name");
  assert.equal(routeClass("GET", "/api/jobs/../healthz"), undefined, "a path that resolves to a public route is not public");
  assert.equal(routeClass("GET", "/api/jobs/size"), "own-jobs");
  assert.equal(routeClass("POST", "/api/jobs/size"), "own-jobs");
  assert.equal(routeClass("POST", "/api/jobs/abc/cancel"), "own-jobs");
  assert.equal(routeClass("DELETE", "/api/jobs/abc"), "own-jobs");
  assert.equal(routeClass("GET", "/api/jobs/a/b"), undefined);
  // L4: one entry per method, so a new method on a known path is not absorbed
  for (const m of ["PUT", "PATCH", "POST", "DELETE2"]) assert.equal(routeClass(m, "/api/jobs/abc"), undefined, `${m} /api/jobs/:id`);
  assert.equal(routeClass("GET", "/api/jobs/abc"), "own-jobs");
  assert.equal(routeClass("HEAD", "/api/jobs/abc"), "own-jobs", "HEAD is a GET");
  assert.equal(routeClass("PUT", "/api/fs/write"), "folder-write");
  for (const m of ["POST", "PATCH", "DELETE", "GET"]) assert.equal(routeClass(m, "/api/fs/write"), undefined, `${m} /api/fs/write`);
  assert.equal(routeClass("PATCH", "/api/upload/chunk"), "folder-write");
  assert.equal(routeClass("POST", "/api/upload/chunk"), undefined);
  assert.equal(routeClass("PATCH", "/api/jobs/abc/cancel"), undefined);
  assert.equal(routeClass("GET", "/api/auth/lookup"), undefined, "the sign-in routes are not forwarded");
});

test("M1: an escaped slash, backslash, question mark, hash or percent sign never makes a path public or listed", () => {
  const probes = [
    "/api/jobs/x%2F..%2F..%2F..%2Fhealthz", "/healthz%3Fx", "/api/v1/changes%2F..%2F..%2F..%2Fmetrics", "/api/jobs/x%2f..%2fhealthz", "/healthz%23x",
    "/api/jobs/x%5C..%5Chealthz", "/api/fs/list%25", "/api/info%2F", "/api/jobs/x/%2e%2e/%2e%2e/healthz",
  ];
  for (const p of probes) for (const m of ["GET", "POST"]) assert.equal(routeClass(m, p), undefined, `${m} ${p}`);
  // a query string may hold anything: it is not part of the route
  assert.equal(routeClass("GET", "/api/fs/list?path=%2Fsrv%2Fshare%3F%23%25"), "folder-read");
  assert.equal(routeClass("GET", "/healthz?x=1"), "public");
  assert.equal(routeClass("GET", "/HEALTHZ"), "public", "the case is the agent's own business: the class is the same either way");
});

test("M2: /metrics is for administrators, healthz and readyz stay public", () => {
  assert.equal(routeClass("GET", "/metrics"), "admin");
  assert.equal(routeClass("GET", "/healthz"), "public");
  assert.equal(routeClass("GET", "/readyz"), "public");
  assert.equal(decideNodeAccess({ caller: { signInOff: false, rootActing: false, admin: false, grants: [{ path: "/", write: true }] }, agentConfirms: true, route: routeClass("GET", "/metrics") }).kind, "deny");
});

// ---------------------------------------------------------------- 2. the matrix

const grant = (p: string) => ({ path: p, write: true });
const callers: Record<string, Caller> = {
  "sign-in off": { signInOff: true, rootActing: false, admin: false },
  "system account": { signInOff: false, rootActing: false, admin: false },
  "administrator, Act as root off": { signInOff: false, rootActing: false, admin: true },
  "administrator, Act as root on": { signInOff: false, rootActing: true, admin: true },
  "virtual account, folder grant": { signInOff: false, rootActing: false, admin: false, grants: [grant("/team")] },
  "virtual account, grant /": { signInOff: false, rootActing: false, admin: false, grants: [grant("/")] },
  "virtual administrator, folder grant": { signInOff: false, rootActing: false, admin: true, grants: [grant("/team")] },
  "scoped API token of a system account": { signInOff: false, rootActing: false, admin: false },
  "share link of a virtual account": { signInOff: false, rootActing: false, admin: false, grants: [grant("/team")] },
};
type Out = "allow" | "allow-folder-only" | "deny" | "pending";
const classes: RouteClass[] = ["public", "cleanup-log", "whole-node-read", "whole-node-view", "folder-read", "folder-write", "own-jobs", "admin"];

/** [class] -> expected outcome on [agent that does not confirm, agent that confirms], per caller */
const expected: Record<string, Partial<Record<RouteClass, [Out, Out]>>> = {
  "sign-in off": Object.fromEntries(classes.map((c) => [c, ["allow", "allow"]])),
  "administrator, Act as root on": Object.fromEntries(classes.map((c) => [c, ["allow", "allow"]])),
  "system account": {
    public: ["allow", "allow"], "cleanup-log": ["deny", "deny"], "whole-node-read": ["deny", "deny"], "whole-node-view": ["pending", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["deny", "deny"],
  },
  "administrator, Act as root off": {
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["allow", "allow"], "whole-node-view": ["allow", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["pending", "allow"],
  },
  "virtual account, folder grant": {
    public: ["allow", "allow"], "cleanup-log": ["deny", "deny"], "whole-node-read": ["deny", "deny"], "whole-node-view": ["pending", "allow-folder-only"], "folder-read": ["pending", "allow-folder-only"],
    "folder-write": ["pending", "allow-folder-only"], "own-jobs": ["pending", "allow-folder-only"], admin: ["deny", "deny"],
  },
  "virtual account, grant /": {
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["allow", "allow"], "whole-node-view": ["allow", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["deny", "deny"],
  },
  "virtual administrator, folder grant": {
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["allow", "allow"], "whole-node-view": ["allow", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["pending", "allow"],
  },
};
// in decideNodeAccess, a token or a share link is judged as the account behind it (after api-token.ts enforces its scope filter)
expected["scoped API token of a system account"] = expected["system account"]!;
expected["share link of a virtual account"] = expected["virtual account, folder grant"]!;

for (const [who, caller] of Object.entries(callers)) {
  test(`matrix: ${who}`, () => {
    for (const cls of classes) {
      const [old, confirming] = expected[who]![cls]!;
      assert.equal(decideNodeAccess({ caller, agentConfirms: false, route: cls }).kind, old, `${cls} on an agent that does not confirm`);
      assert.equal(decideNodeAccess({ caller, agentConfirms: true, route: cls }).kind, confirming, `${cls} on an agent that confirms`);
    }
    // an unlisted route: only a caller that acts as root, or a hub with sign-in off
    const open = caller.signInOff || caller.rootActing;
    for (const confirms of [false, true]) assert.equal(decideNodeAccess({ caller, agentConfirms: confirms, route: undefined }).kind, open ? "allow" : "deny");
  });
}

// ---------------------------------------------------------------- 3. through a real hub

const T = "agent-secret-node-access";
const RIGHT = "right-password-123";
const SECRET = "AGENT-DATA-MUST-NOT-LEAK";
let tmp = "";
type Server = ReturnType<typeof serve>;
const servers: Server[] = [];
const closers: { close(): Promise<void> }[] = [];
type Hub = ReturnType<typeof createHub>;
interface Fake {
  url: string;
  /** the paths asked, `/api/info` apart */
  asked: string[];
}

/** An agent that answers every route with data, and says in `/api/info` whether it confirms (`accessHeader`). */
async function fake(confirms: boolean | undefined): Promise<Fake> {
  const f: Fake = { url: "", asked: [] };
  const app = new Hono();
  app.get("/api/info", (c) => c.json(confirms === undefined ? { node: "n" } : { node: "n", accessHeader: confirms }));
  app.all("*", (c) => {
    const p = new URL(c.req.url).pathname;
    if (!p.startsWith("/api/auth/")) f.asked.push(`${c.req.method} ${p}`); // (the hub's account lookups are its own)
    // an agent that confirms says so on the disk routes, as the TypeScript agent does
    return c.json({ secret: SECRET, mounts: [], entries: [] }, 200, confirms ? { "x-filedeck-disk-access": "1" } : {});
  });
  const srv = await new Promise<Server>((res) => {
    const s: Server = serve({ fetch: app.fetch, port: 0 }, () => res(s));
  });
  servers.push(srv);
  f.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return f;
}

/** An agent whose `/api/info` and answers are set by the test, to see what the hub keeps and for how long. */
interface Flaky extends Fake {
  info: "confirms" | "no" | "401" | "500" | "garbage";
  /** the answer to a call that is not the probe: 200, or the agent's own 401 */
  call: 200 | 401;
  probes: number;
}
async function flaky(): Promise<Flaky> {
  const f: Flaky = { url: "", asked: [], info: "confirms", call: 200, probes: 0 };
  const app = new Hono();
  app.get("/api/info", (c) => {
    f.probes++;
    if (f.info === "401") return c.json({ error: "account changed" }, 401);
    if (f.info === "500") return c.json({ error: "busy" }, 500);
    if (f.info === "garbage") return c.text("<html>not json</html>");
    return c.json({ node: "n", accessHeader: f.info === "confirms" });
  });
  app.all("*", (c) => {
    const p = new URL(c.req.url).pathname;
    if (!p.startsWith("/api/auth/")) f.asked.push(`${c.req.method} ${p}`);
    return f.call === 401 ? c.json({ error: "no user" }, 401) : c.json({ secret: SECRET, mounts: [], entries: [] });
  });
  const srv = await new Promise<Server>((res) => {
    const s: Server = serve({ fetch: app.fetch, port: 0 }, () => res(s));
  });
  servers.push(srv);
  f.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return f;
}

const system: SystemAuth = {
  async password(name, pw) {
    return name === "alice" && pw === RIGHT;
  },
  async key() {
    return false;
  },
};
const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };

let OLD: Fake; // Rust agent or TypeScript agent with sign-in off: no `accessHeader`
let OFF: Fake; // says `accessHeader: false`
let NEW: Fake; // TypeScript agent with sign-in on
let FLAKY: Flaky;
let hub: Hub;
const clock = Date.now();

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-node-access-hub-")));
  fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>t</title>");
  [OLD, OFF, NEW] = [await fake(undefined), await fake(false), await fake(true)];
  FLAKY = await flaky();
  hub = createHub(
    loadConfig({
      FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_STATIC: tmp, FILEDECK_ADMINS: "alice",
      NODES: `old=${OLD.url},off=${OFF.url},new=${NEW.url},flaky=${FLAKY.url}`, FILEDECK_API_TOKEN: "scoped-token-node-access", FILEDECK_API_TOKEN_SCOPES: "fs-read", FILEDECK_API_TOKEN_ACCOUNT: "bob", FILEDECK_AUTH_FILE: path.join(tmp, "auth.db"), FILEDECK_DIFF_DIR: path.join(tmp, "diff"),
    } as never),
    undefined,
    () => {},
    { now: () => clock, system },
  );
  closers.push(hub);
  const nodes = Object.fromEntries(["old", "off", "new", "flaky"].map((n) => [n, { runAs: "guest", grants: [{ path: "/team", write: true }] }]));
  hub.auth!.accounts.create({ name: "vfolder", password: "pw-vfolder-123", admin: false, nodes });
  hub.auth!.accounts.create({ name: "vroot", password: "pw-vroot-1234", admin: false, nodes: Object.fromEntries(Object.keys(nodes).map((n) => [n, { runAs: "guest", grants: [{ path: "/", write: true }] }])) });
});
after(async () => {
  for (const h of closers) await h.close().catch(() => {});
  for (const s of servers) {
    s.close();
    (s as unknown as { closeAllConnections?(): void }).closeAllConnections?.();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const cookie = (kind: "sys" | "virt", name: string) => `__Host-filedeck=${hub.auth!.sessions.create(kind, name)}`;
const go = (c: string, p: string, init: RequestInit = {}) =>
  hub.request("http://localhost" + p, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: c } }, peer as never);

const asRoot = async (c: string) => {
  const r = await go(c, "/api/auth/as-root", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: RIGHT }) });
  assert.equal(r.status, 200, await r.clone().text());
  return c;
};

const reads = ["GET /api/nodes/N/api/fs/list?path=/team", "GET /api/nodes/N/api/jobs", "GET /api/nodes/N/api/mounts"];
const writes = ["PUT /api/nodes/N/api/fs/write?path=/team/x", "POST /api/nodes/N/api/jobs/size"];
const request = (line: string, node: string) => {
  const [method, p] = line.split(" ") as [string, string];
  return { method, p: p.replace("/N/", `/${node}/`) };
};

async function expectPending(c: string, node: string, fake: Fake, lines: string[]) {
  for (const line of lines) {
    const { method, p } = request(line, node);
    const before = fake.asked.length;
    const res = await go(c, p, { method, ...(method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json" } }) });
    const text = await res.text();
    assert.equal(res.status, 503, `${line} on ${node}: ${text}`);
    assert.deepEqual(JSON.parse(text), { error: AGENT_UPGRADE_PENDING });
    assert.equal(res.headers.get("retry-after"), "10");
    assert.ok(!text.includes(SECRET));
    assert.equal(fake.asked.length, before, `${line}: the agent was not asked at all`);
  }
}
async function expectServed(c: string, node: string, lines: string[]) {
  for (const line of lines) {
    const { method, p } = request(line, node);
    const res = await go(c, p, { method, ...(method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json" } }) });
    assert.equal(res.status, 200, `${line} on ${node}: ${await res.text()}`);
  }
}

test("hub: a system account gets 'agent upgrade pending' on agents that do not confirm, for reads and changes, and the agent is not asked", async () => {
  const bob = cookie("sys", "bob");
  await expectPending(bob, "old", OLD, [...reads, ...writes]);
  await expectPending(bob, "off", OFF, [...reads, ...writes]);
});

test("hub: the jobs list of a bearer-only agent is 503 for a system account, never a list", async () => {
  const res = await go(cookie("sys", "bob"), "/api/nodes/old/api/jobs");
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: AGENT_UPGRADE_PENDING });
});

test("hub: a system account is served by an agent that confirms", async () => {
  await expectServed(cookie("sys", "bob"), "new", [...reads, ...writes]);
});

test("hub: an administrator with Act as root off is treated as any account for files and jobs, and still reads the machine-wide views", async () => {
  const alice = cookie("sys", "alice");
  await expectPending(alice, "old", OLD, [...reads, ...writes]);
  // decision G3 (relaxed): the machine-wide views stay open to administrators on every agent: the agents apply no account rule to them, the hub's check is the guard
  await expectServed(alice, "old", ["GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status"]);
  // (the disk routes, groups included, keep their own rule for mixed-version agents: docs/disks-api.md)
  // the administrators-only routes still need an agent that confirms
  await expectPending(alice, "old", OLD, ["GET /api/nodes/N/api/v1/holders"]);
  await expectServed(alice, "new", [...reads, ...writes, "GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status", "GET /api/nodes/N/api/v1/holders"]);
});

test("hub: Act as root keeps the access it has today on every agent", async () => {
  const alice = await asRoot(cookie("sys", "alice"));
  await expectServed(alice, "old", [...reads, ...writes, "GET /api/nodes/N/api/v1/changes"]);
  await expectServed(alice, "off", [...reads, ...writes]);
  await expectServed(alice, "new", [...reads, ...writes]);
});

test("hub: a route that is not in the table is denied for an account and open to Act as root", async () => {
  const unlisted = ["GET /api/nodes/N/api/brand-new"];
  for (const node of ["old", "new"]) {
    const bob = await go(cookie("sys", "bob"), `/api/nodes/${node}/api/brand-new`);
    assert.equal(bob.status, 403, node);
    assert.ok(!(await bob.text()).includes(SECRET));
    assert.equal((await go(cookie("sys", "alice"), `/api/nodes/${node}/api/brand-new`)).status, 403, "an administrator without Act as root");
  }
  await expectServed(await asRoot(cookie("sys", "alice")), "old", unlisted);
});

test("hub: virtual accounts are served only by an agent that confirms, a grant for / included", async () => {
  for (const name of ["vfolder", "vroot"]) {
    const c = cookie("virt", name);
    await expectPending(c, "old", OLD, [...reads, ...writes]);
    await expectServed(c, "new", ["GET /api/nodes/N/api/fs/list?path=/team", "GET /api/nodes/N/api/jobs"]);
  }
});

test("hub: the public routes are served by every agent to every account", async () => {
  for (const node of ["old", "off", "new"]) {
    assert.equal((await go(cookie("sys", "bob"), `/api/nodes/${node}/api/info`)).status, 200, node);
    assert.equal((await go(cookie("virt", "vfolder"), `/api/nodes/${node}/api/info`)).status, 200, node);
  }
});

test("hub: the checks of the hub's own agent calls (jobs list, push, account change) use the same rule", async () => {
  const targets = hub.nodeTargets!;
  const sys = (name: string): Identity => ({ kind: "sys", name, admin: false, epoch: hub.auth!.accounts.epochOf("sys", name) });
  const old = await runAs(sys("bob"), () => targets.get("old")!.fetch("/api/jobs"));
  assert.equal(old.status, 503);
  assert.deepEqual(await old.json(), { error: AGENT_UPGRADE_PENDING });
  const confirming = await runAs(sys("bob"), () => targets.get("new")!.fetch("/api/jobs"));
  assert.equal(confirming.status, 200);
  await confirming.body?.cancel();
});

test("hub: a client's own copy of a confirmation header does not make an agent confirm", async () => {
  const res = await go(cookie("sys", "bob"), "/api/nodes/old/api/fs/list?path=/", { headers: { "x-filedeck-disk-access": "1", "x-filedeck-access": "1" } });
  assert.equal(res.status, 503);
});

test("O5: an agent without the confirmation, and an administrator with Act as root off: no file, job or admin route; the machine-wide views are the hub's check", async () => {
  const alice = cookie("sys", "alice");
  const closed = ["GET /api/nodes/N/api/v1/holders", "GET /api/nodes/N/api/fs/list?path=/", "GET /api/nodes/N/api/jobs", "PUT /api/nodes/N/api/fs/write?path=/x"];
  await expectPending(alice, "old", OLD, closed);
  await expectPending(alice, "off", OFF, closed);
  await expectServed(await asRoot(cookie("sys", "alice")), "old", closed);
  // a caller that is not a whole-node caller gets the filtered view of these routes, and only from an agent that confirms
  const full = ["GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status", "GET /api/nodes/N/api/v1/disk-pressure"];
  await expectPending(cookie("sys", "bob"), "old", OLD, full);
  await expectPending(cookie("virt", "vfolder"), "old", OLD, [...full, "GET /api/nodes/N/api/groups"]);
  // and the whole-node-read routes that have no view (holders, the cleanup log) are refused outright
  assert.equal((await go(cookie("sys", "bob"), "/api/nodes/old/api/v1/holders")).status, 403);
  assert.equal((await go(cookie("virt", "vfolder"), "/api/nodes/old/api/cleanup/recent")).status, 403);
});

test("L3: the hub asks the agent unless it is told otherwise: the default is no confirmation", async () => {
  // this file's hub is made without `agentsConfirm`, and the bearer-only fake gives 503 although NODE_TEST_CONTEXT is set (the test runner sets it)
  assert.ok(process.env.NODE_TEST_CONTEXT);
  assert.equal((await go(cookie("sys", "bob"), "/api/nodes/old/api/fs/list?path=/")).status, 503);
});

test("M1: an escaped path that the agent reads another way is refused with 403, and the agent is not asked", async () => {
  const probes = ["api/jobs/x%2F..%2F..%2F..%2Fhealthz", "healthz%3Fx", "api/v1/changes%2F..%2F..%2F..%2Fmetrics", "api/fs/list%23x", "api/jobs%5Cx"];
  for (const [who, c] of [["a system account", cookie("sys", "bob")], ["an administrator", cookie("sys", "alice")], ["a virtual account", cookie("virt", "vroot")]] as const) {
    for (const node of ["old", "new"]) {
      const fake = node === "old" ? OLD : NEW;
      for (const p of probes) {
        const before = fake.asked.length;
        const res = await go(c, `/api/nodes/${node}/${p}`);
        assert.equal(res.status, 403, `${who} ${node} ${p}`);
        assert.equal(fake.asked.length, before, `${who} ${node} ${p}: the agent was not asked`);
      }
    }
  }
});

test("M2: the agent's metrics are for administrators only, and healthz and readyz stay open", async () => {
  for (const [who, c] of [["a system account", cookie("sys", "bob")], ["a folder account", cookie("virt", "vfolder")], ["a grant on /", cookie("virt", "vroot")]] as const) {
    for (const node of ["old", "new"]) {
      const before = (node === "old" ? OLD : NEW).asked.length;
      assert.equal((await go(c, `/api/nodes/${node}/metrics`)).status, 403, `${who} ${node}`);
      assert.equal((node === "old" ? OLD : NEW).asked.length, before, "the agent was not asked");
      assert.equal((await go(c, `/api/nodes/${node}/healthz`)).status, 200, `${who} ${node} healthz`);
      assert.equal((await go(c, `/api/nodes/${node}/readyz`)).status, 200, `${who} ${node} readyz`);
    }
  }
  assert.equal((await go(await asRoot(cookie("sys", "alice")), "/api/nodes/old/metrics")).status, 200, "Act as root");
  assert.equal((await go(cookie("sys", "alice"), "/api/nodes/new/metrics")).status, 200, "an administrator, from an agent that confirms");
});

test("O1: a caller that does not act as root learns the version and health from /api/info, never a path, host or node id", async () => {
  for (const node of ["old", "new"]) {
    const body = await (await go(cookie("sys", "bob"), `/api/nodes/${node}/api/info`)).json() as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.deepEqual(Object.keys(body).filter((k) => !["ok", "version", "accessHeader"].includes(k)), []);
  }
});

// ---------------------------------------------------------------- the view-stream cache (O2)

import { cachedOpen } from "../src/status-view.ts";

test("O2: the 30 s folder cache of a view is made for one caller and never shared", async () => {
  const root = cachedOpen(async (paths) => paths.map(() => true));
  const plain = cachedOpen(async (paths) => paths.map((p) => p === "/team"));
  assert.deepEqual(await root(["/home/bob", "/team"]), [true, true]);
  assert.deepEqual(await plain(["/home/bob", "/team"]), [false, true], "a root answer is not served to another caller");
  assert.equal(plain.everOpen?.("/home/bob"), false);
  // the routes make a new cache for each request: the factory is the only place that calls cachedOpen
  const source = fs.readFileSync(path.resolve(here, "../src/status-view.ts"), "utf8");
  const uses = source.split("\n").filter((l) => /cachedOpen\(/.test(l) && !/export function cachedOpen|^\s*\/\//.test(l));
  assert.equal(uses.length, 1, uses.join("\n"));
  assert.match(uses[0]!, /const open = cachedOpen\(mayOpenFor\(c, o\.access\)\)/, "the key is the caller's own claim (c)");
});

// ---------------------------------------------------------------- the probe (L1, L2)

test("L1: one bad answer of the probe is given to that caller only, and nothing is kept: the next caller is served", async () => {
  FLAKY.info = "401";
  const bob = cookie("sys", "bob");
  const one = await go(bob, "/api/nodes/flaky/api/fs/list?path=/");
  assert.equal(one.status, 401, "the agent's own 401, for this caller");
  for (const info of ["500", "garbage"] as const) {
    FLAKY.info = info;
    const bad = await go(bob, "/api/nodes/flaky/api/fs/list?path=/");
    assert.equal(bad.status, 502, info);
    assert.ok(!(await bad.text()).includes(SECRET));
  }
  const asked = FLAKY.asked.length;
  FLAKY.info = "confirms";
  const ok = await go(cookie("sys", "carol"), "/api/nodes/flaky/api/fs/list?path=/");
  assert.equal(ok.status, 200, "no 503 is kept from the bad answers");
  assert.equal(FLAKY.asked.length, asked + 1);
});

test("L2: an agent that stops confirming is not trusted for more than a short time, and a 401 from it makes the hub ask again at once", async () => {
  const bob = cookie("sys", "bob");
  FLAKY.info = "confirms";
  assert.equal((await go(bob, "/api/nodes/flaky/api/fs/list?path=/")).status, 200);
  // the agent restarts with sign-in off, but the hub kept "confirms": a 401 of any call ends what it kept
  FLAKY.info = "no";
  FLAKY.call = 401;
  assert.equal((await go(bob, "/api/nodes/flaky/api/fs/list?path=/")).status, 401);
  FLAKY.call = 200;
  const asked = FLAKY.asked.length;
  const res = await go(bob, "/api/nodes/flaky/api/fs/list?path=/");
  assert.equal(res.status, 503, "asked again, and the agent now says no");
  assert.equal(FLAKY.asked.length, asked, "the agent was not asked for data");
  FLAKY.info = "confirms";
});

// ---------------------------------------------------------------- a token and a share link (doubt 7)

test("a scoped API token is judged as its account: a bearer-only agent gives 503, an agent that confirms serves it", async () => {
  const headers = { "x-filedeck-token": "scoped-token-node-access" };
  const old = await hub.request("http://localhost/api/nodes/old/api/fs/list?path=/", { headers }, peer as never);
  assert.equal(old.status, 503);
  assert.deepEqual(await old.json(), { error: AGENT_UPGRADE_PENDING });
  assert.equal((await hub.request("http://localhost/api/nodes/new/api/fs/list?path=/", { headers }, peer as never)).status, 200);
  assert.equal((await hub.request("http://localhost/api/nodes/new/api/brand-new", { headers }, peer as never)).status, 403, "an unlisted route is refused for the token too");
});

test("a share link is judged as the account behind it: a bearer-only agent gives 503, an agent that confirms serves it", async () => {
  const owner = cookie("virt", "vfolder");
  const mint = async (node: string) => {
    const res = await go(owner, "/api/connections/share-tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "x", node }) });
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { token: string }).token;
  };
  const read = (token: string, node: string) => hub.request(`http://localhost/api/nodes/${node}/api/fs/list?path=/team`, { headers: { "x-filedeck-token": token } }, peer as never);
  const oldRead = await read(await mint("old"), "old");
  assert.equal(oldRead.status, 503);
  assert.deepEqual(await oldRead.json(), { error: AGENT_UPGRADE_PENDING });
  assert.equal((await read(await mint("new"), "new")).status, 200);
});

test("an administrator's API token (holders, changes scopes) on a non-confirming agent: holders is 503, changes is served", async () => {
  // a second hub, whose token acts as the administrator (alice) and may read holders and changes
  const adminHub = createHub(
    loadConfig({
      FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_STATIC: tmp, FILEDECK_ADMINS: "alice",
      NODES: `old=${OLD.url},new=${NEW.url}`, FILEDECK_API_TOKEN: "admin-token-node-access", FILEDECK_API_TOKEN_SCOPES: "holders,changes", FILEDECK_API_TOKEN_ACCOUNT: "alice",
      FILEDECK_AUTH_FILE: path.join(tmp, "auth-admin.db"), FILEDECK_DIFF_DIR: path.join(tmp, "diff-admin"),
    } as never),
    undefined,
    () => {},
    { now: () => clock, system },
  );
  closers.push(adminHub);
  const headers = { "x-filedeck-token": "admin-token-node-access" };
  const call = (node: string, p: string) => adminHub.request(`http://localhost/api/nodes/${node}${p}`, { headers }, peer as never);
  // the holders list is an admin-only route: it needs an agent that confirms
  const asked = OLD.asked.length;
  const holders = await call("old", "/api/v1/holders");
  assert.equal(holders.status, 503);
  assert.deepEqual(await holders.json(), { error: AGENT_UPGRADE_PENDING });
  assert.equal(OLD.asked.length, asked, "the agent was not asked for data");
  assert.equal((await call("new", "/api/v1/holders")).status, 200, "an agent that confirms serves it");
  // /api/v1/changes is a whole-node-view route: open to an administrator's changes-scoped token on every agent (non-root, decided by the account's class)
  assert.equal((await call("old", "/api/v1/changes")).status, 200);
});

test("a share link is refused by the token scope filter on whole-node routes of confirming and non-confirming agents, and neither agent is asked", async () => {
  const owner = cookie("virt", "vfolder");
  for (const [node, fakeAgent] of [["old", OLD], ["new", NEW]] as const) {
    const res = await go(owner, "/api/connections/share-tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label: "x", node }) });
    assert.equal(res.status, 201, await res.clone().text());
    const { token } = (await res.json()) as { token: string };
    const asked = fakeAgent.asked.length;
    for (const p of ["/api/v1/holders", "/api/v1/changes", "/api/node-status", "/api/cleanup/recent"]) {
      const r = await hub.request(`http://localhost/api/nodes/${node}${p}`, { headers: { "x-filedeck-token": token } }, peer as never);
      assert.equal(r.status, 403, `${node} ${p}`);
      assert.deepEqual(await r.json(), { error: "forbidden: this token may only read file reads" }, `${node} ${p}`);
    }
    assert.equal(fakeAgent.asked.length, asked, `${node}: the agent was not asked`);
  }
});
