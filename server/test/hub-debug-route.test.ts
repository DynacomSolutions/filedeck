import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createHub } from "../src/hub.ts";
import { loadConfig } from "../src/config.ts";

/**
 * N1 of the re-check of PR 374: a hub that reaches an agent over the loopback (NODES=local=http://127.0.0.1:8081, docs/development.md) makes every proxied call a loopback
 * call at the agent, which lets a debug route through without a claim. So the hub itself answers 403 to /api/nodes/<node>/api/debug/* unless the caller is a signed-in
 * administrator, and always with sign-in off. The fake agent below answers 200 to everything and records the paths it is asked for: a refused call must never arrive.
 */
const API_TOKEN = "scoped-test-api-token";

async function fixture(t: { after(fn: () => void): void }, auth: boolean, names = ["alpha"]) {
  const calls: { node: string; path: string }[] = [];
  const nodes = await Promise.all(names.map((node) => new Promise<string>((resolve) => {
    const s = serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => {
      calls.push({ node, path: new URL(req.url).pathname });
      return Response.json({ node });
    } }, () => resolve(`${node}=http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    t.after(() => s.close());
  })));
  const hub = createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: nodes.join(","), ...(auth ? { FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "agent-secret", FILEDECK_ADMINS: "operator",
    FILEDECK_API_TOKEN: API_TOKEN, FILEDECK_API_TOKEN_SCOPES: "fs-read", FILEDECK_API_TOKEN_ACCOUNT: "operator" } : {}),
    FILEDECK_VAULT_FILE: ":memory:", FILEDECK_AUTH_FILE: ":memory:", FILEDECK_JOBS_FILE: ":memory:", FILEDECK_PUSH_FILE: ":memory:" }));
  t.after(() => hub.close());
  const sys = (name: string) => ({ cookie: `__Host-filedeck=${hub.auth!.sessions.create("sys", name)}` });
  const virt = (name: string) => {
    hub.auth!.accounts.create({ name, password: `pw-${name}-123`, admin: false, nodes: { alpha: { runAs: "guest", grants: [{ path: "/srv/share", write: false }] } } });
    return { cookie: `__Host-filedeck=${hub.auth!.sessions.create("virt", name)}` };
  };
  return { hub, calls, get reached() { return calls.map(({ path }) => path); }, sys, virt };
}

test("hub resolves escaped node segments before it checks grants", async (t) => {
  const cases = [
    ["dot-nodes/@.", "."], ["dot-nodes/@..", ".."],
    ["nodes/%40.", "@."], ["nodes/%40..", "@.."],
    ["nodes/@.", "@."], ["nodes/@..", "@.."],
    ["nodes/Studio%20%2F%20%CE%B1", "Studio / α"], ["nodes/%252F", "%2F"],
  ] as const;
  const names = [...new Set(cases.map(([, name]) => name))];
  const f = await fixture(t, true, names);
  const info = await f.hub.request("/api/info", { headers: f.sys("operator") });
  assert.equal((await info.json() as { dotNodeRoutes?: boolean }).dotNodeRoutes, true);
  assert.equal(info.headers.get("cache-control"), "no-store");
  const route = "/api/fs/list";
  for (const [index, permitted] of names.entries()) {
    const user = `route-user-${index}`;
    f.hub.auth!.accounts.create({ name: user, password: "route-password", admin: false, nodes: {
      [permitted]: { runAs: "guest", grants: [{ path: "/srv/share", write: false }] },
    } });
    const cookie = `__Host-filedeck=${f.hub.auth!.sessions.create("virt", user)}`;
    for (const [segment, name] of cases) {
      const start = f.calls.length;
      const result = await f.hub.request(`/api/${segment}${route}?path=/srv/share`, { headers: { cookie } });
      assert.equal(result.status, name === permitted ? 200 : 403, `${segment} with grant for ${permitted}`);
      assert.deepEqual(f.calls.slice(start).filter(({ path }) => !path.startsWith("/api/auth/")),
        name === permitted ? [{ node: name, path: "/api/info" }, { node: name, path: route }] : [], segment);
    }
  }
});

test("hub rejects malformed dot-node paths before proxying", async (t) => {
  const f = await fixture(t, true, [".", "..", "@.", "@.."]);
  const headers = f.sys("operator");
  for (const [segment, node] of [["@.", "."], ["@..", ".."]]) {
    const start = f.calls.length;
    assert.equal((await f.hub.request(`/api/dot-nodes/${segment}/`, { headers })).status, 200);
    assert.deepEqual(f.calls.slice(start).filter(({ path }) => !path.startsWith("/api/auth/")), [{ node, path: "/" }]);
  }
  for (const suffix of ["", "%2e", "@%2e/api/fs/list", "@%2E/api/fs/list",
    "%40./api/fs/list", "%40../api/fs/list", "%2540%252e/api/fs/list", "@%252E/api/fs/list"]) {
    const start = f.calls.length;
    assert.equal((await f.hub.request(`/api/dot-nodes/${suffix}`, { headers })).status, 404, suffix);
    assert.deepEqual(f.calls.slice(start).filter(({ path }) => !path.startsWith("/api/auth/")), [], suffix);
  }
  const callers = {
    administrator: headers,
    restricted: f.virt("restricted"),
    token: { "x-filedeck-token": API_TOKEN },
  };
  assert.equal((await f.hub.request("/api/info", { headers: callers.token })).status, 200);
  const start = f.calls.length;
  for (const [caller, headers] of Object.entries(callers)) {
    for (const segment of ["@.", "@.."]) {
      const result = await f.hub.request(`/api/dot-nodes/${segment}`, { headers });
      assert.equal(result.status, 404, `${caller}: ${segment}`);
    }
  }
  assert.deepEqual(f.calls.slice(start), []);
});

const PATHS = [
  "/api/nodes/alpha/api/debug/heap",
  "/api/nodes/alpha/api/debug/cpu-profile?seconds=1",
  "/api/nodes/alpha/api/debug/heap-sample",
  "/api/nodes/alpha/api/debug/heap/",
  "/api/nodes/alpha/API/Debug/heap",
  "/api/nodes/alpha/api/%64ebug/heap",
  "/api/nodes/alpha//api/x/../debug/heap",
  "/api/nodes/alpha/api/debug/heap-snapshot",
];

test("hub, sign-in on: a caller that is not an administrator never reaches a debug route of an agent, an administrator does", async (t) => {
  const f = await fixture(t, true);
  const users = { "an account with grants": f.virt("sharer"), "a system account that is not an administrator": f.sys("bob"), "nobody": {} };
  for (const [who, headers] of Object.entries(users)) {
    for (const method of ["GET", "POST"]) {
      for (const p of PATHS) {
        const r = await f.hub.request(p, { method, headers });
        // (nobody is refused earlier still, by the sign-in check, with 401)
        assert.equal(r.status, who === "nobody" ? 401 : 403, `${who} ${method} ${p}`);
      }
    }
  }
  assert.deepEqual(f.reached.filter((p) => !p.startsWith("/api/auth/")), [], "a refused call never arrives at the agent (the agent's own account lookups are not calls of the caller)");
  const admin = f.sys("operator");
  const ok = await f.hub.request("/api/nodes/alpha/api/debug/heap", { headers: admin });
  assert.equal(ok.status, 200);
  assert.deepEqual(f.reached.filter((p) => !p.startsWith("/api/auth/")), ["/api/debug/heap"]);
  // only the debug routes are judged here: another path of the agent is not made administrators-only by this guard
  assert.equal((await f.hub.request("/api/nodes/alpha/api/debugger", { headers: users["an account with grants"] })).status, 200);
});

test("hub, sign-in off: the debug routes of an agent always answer 403 and never reach it", async (t) => {
  const f = await fixture(t, false);
  for (const p of PATHS) assert.equal((await f.hub.request(p)).status, 403, p);
  assert.deepEqual(f.reached, []);
  // the rest of the proxy is as before
  assert.equal((await f.hub.request("/api/nodes/alpha/api/info")).status, 200);
});
