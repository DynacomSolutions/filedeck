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
import { AGENT_ROUTES, AGENT_UPGRADE_PENDING, decideNodeAccess, testAssumeAgentsConfirm, NOT_FORWARDED, routeClass, type Caller, type RouteClass } from "../src/node-access.ts";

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
async function typescriptRoutes(): Promise<{ method: string; path: string }[]> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-node-access-")));
  const env = { FILEDECK_ROOT: root, FILEDECK_NODE: "t", FILEDECK_AGENT_TOKEN: "t", FILEDECK_AUTH: "on", FILEDECK_MOUNT_FILL: "off", FILEDECK_PRESSURE: "on", FILEDECK_PRESSURE_LEVELS: '{"/":{"warn":10}}', FILEDECK_DEBUG_PROFILING: "on", FILEDECK_INDEX_DIR: path.join(root, "state") };
  fs.mkdirSync(env.FILEDECK_INDEX_DIR);
  const cfg = loadConfig(env as never);
  const agent = createAgent(cfg) as unknown as Hono & { close(): Promise<void> };
  try {
    const out = new Map<string, { method: string; path: string }>();
    for (const app of [agent, createWorkerApp(cfg)]) {
      for (const r of app.routes) {
        if (r.path.includes("*")) continue;
        // (a route that answers every method is a check step or a catch-all: asked as GET)
        const method = r.method === "ALL" ? "GET" : r.method;
        out.set(`${method} ${r.path}`, { method, path: r.path });
      }
    }
    return [...out.values()];
  } finally {
    await agent.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The routes of the Rust agent, read from its router (`.route("...")`) and from its list of change routes. */
function rustRoutes(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  for (const f of fs.readdirSync(rustSources).filter((n) => n.endsWith(".rs"))) {
    const text = fs.readFileSync(path.join(rustSources, f), "utf8");
    for (const m of text.matchAll(/\.route\(\s*"([^"]+)"\s*,\s*(get|post|any)\(/g)) out.push({ method: m[2] === "post" ? "POST" : "GET", path: m[1]!.replace(/\{[a-z_]+\}/g, ":id") });
    const write = /const WRITE: &\[&str\] = &\[([^\]]*)\]/.exec(text);
    for (const m of write?.[1]?.matchAll(/"([^"]+)"/g) ?? []) out.push({ method: "POST", path: m[1]! });
  }
  return out;
}

test("every route of the TypeScript agent and its worker is in the hub route table", async () => {
  const routes = await typescriptRoutes();
  assert.ok(routes.length > 80, `only ${routes.length} routes found: the enumeration is broken`);
  const missing = routes.filter((r) => !NOT_FORWARDED.some((re) => re.test(r.path)) && routeClass(r.method, r.path) === undefined);
  assert.deepEqual(missing, [], "add these routes to AGENT_ROUTES in src/node-access.ts, with a class and a reason");
});

test("every route of the Rust agent is in the hub route table", { skip: !hasRust && "no Rust sources in this build" }, () => {
  const routes = rustRoutes();
  assert.ok(routes.length > 25, `only ${routes.length} routes found: the enumeration is broken`);
  const missing = routes.filter((r) => routeClass(r.method, r.path) === undefined);
  assert.deepEqual(missing, [], "add these routes to AGENT_ROUTES in src/node-access.ts, with a class and a reason");
});

test("every entry of the route table is a route of an agent (no stale entry)", { skip: !hasRust && "no Rust sources in this build" }, async () => {
  const known = [...(await typescriptRoutes()), ...rustRoutes()];
  const stale = AGENT_ROUTES.filter((e) => !known.some((r) => (e.path === r.path || (e.path.includes(":") && r.path.includes(":") && e.path === r.path)) ));
  // (entries that name a route no agent registers on this platform are listed here, with the reason)
  const allowed = new Set(["/api/fs/zip-ticket"]);
  assert.deepEqual(stale.filter((e) => !allowed.has(e.path)).map((e) => e.path), []);
});

test("every entry has a reason and a class, and no path is listed twice for one method kind", () => {
  const seen = new Set<string>();
  for (const e of AGENT_ROUTES) {
    assert.ok(e.why.length > 3, e.path);
    const key = `${e.methods}:${e.path}`;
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
  assert.equal(routeClass("GET", "/api/%66s/list"), "folder-read", "escapes are resolved");
  assert.equal(routeClass("GET", "/api/jobs/size"), "own-jobs");
  assert.equal(routeClass("POST", "/api/jobs/size"), "own-jobs");
  assert.equal(routeClass("POST", "/api/jobs/abc/cancel"), "own-jobs");
  assert.equal(routeClass("DELETE", "/api/jobs/abc"), "own-jobs");
  assert.equal(routeClass("GET", "/api/jobs/a/b"), undefined);
  assert.equal(routeClass("GET", "/api/auth/lookup"), undefined, "the sign-in routes are not forwarded");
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
  "scoped API token of a system account": { signInOff: false, rootActing: false, admin: false, via: "token" },
  "share link of a virtual account": { signInOff: false, rootActing: false, admin: false, grants: [grant("/team")], via: "share" },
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
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["pending", "allow"], "whole-node-view": ["pending", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["pending", "allow"],
  },
  "virtual account, folder grant": {
    public: ["allow", "allow"], "cleanup-log": ["deny", "deny"], "whole-node-read": ["deny", "deny"], "whole-node-view": ["pending", "allow-folder-only"], "folder-read": ["pending", "allow-folder-only"],
    "folder-write": ["pending", "allow-folder-only"], "own-jobs": ["pending", "allow-folder-only"], admin: ["deny", "deny"],
  },
  "virtual account, grant /": {
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["pending", "allow"], "whole-node-view": ["pending", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["deny", "deny"],
  },
  "virtual administrator, folder grant": {
    public: ["allow", "allow"], "cleanup-log": ["allow", "allow"], "whole-node-read": ["pending", "allow"], "whole-node-view": ["pending", "allow"], "folder-read": ["pending", "allow"],
    "folder-write": ["pending", "allow"], "own-jobs": ["pending", "allow"], admin: ["pending", "allow"],
  },
};
// a token or a share link is judged as the account behind it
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

const system: SystemAuth = {
  async password(name, pw) {
    return name === "alice" && pw === RIGHT;
  },
  async key() {
    return false;
  },
};
const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };

before(() => testAssumeAgentsConfirm(false));
after(() => testAssumeAgentsConfirm(true));

let OLD: Fake; // Rust agent or TypeScript agent with sign-in off: no `accessHeader`
let OFF: Fake; // says `accessHeader: false`
let NEW: Fake; // TypeScript agent with sign-in on
let hub: Hub;
const clock = Date.now();

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-node-access-hub-")));
  fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>t</title>");
  [OLD, OFF, NEW] = [await fake(undefined), await fake(false), await fake(true)];
  hub = createHub(
    loadConfig({
      FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_STATIC: tmp, FILEDECK_ADMINS: "alice",
      NODES: `old=${OLD.url},off=${OFF.url},new=${NEW.url}`, FILEDECK_AUTH_FILE: path.join(tmp, "auth.db"), FILEDECK_DIFF_DIR: path.join(tmp, "diff"),
    } as never),
    undefined,
    () => {},
    { now: () => clock, system },
  );
  closers.push(hub);
  const nodes = Object.fromEntries(["old", "off", "new"].map((n) => [n, { runAs: "guest", grants: [{ path: "/team", write: true }] }]));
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
  // decision G3: the machine-wide views stay open to administrators, from an agent that confirms. A bearer-only agent applies no rule: fail closed (O5)
  await expectPending(alice, "old", OLD, ["GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status", "GET /api/nodes/N/api/v1/holders", "GET /api/nodes/N/api/groups"]);
  await expectServed(alice, "new", [...reads, ...writes, "GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status"]);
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

test("O5: an agent without the confirmation and an administrator with Act as root off get no full-view route; Act as root keeps it", async () => {
  const full = ["GET /api/nodes/N/api/v1/changes", "GET /api/nodes/N/api/node-status", "GET /api/nodes/N/api/v1/disk-pressure", "GET /api/nodes/N/api/v1/holders", "GET /api/nodes/N/api/groups"];
  await expectPending(cookie("sys", "alice"), "old", OLD, full);
  await expectPending(cookie("sys", "alice"), "off", OFF, full);
  await expectServed(await asRoot(cookie("sys", "alice")), "old", full);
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
