import assert from "node:assert/strict";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createHub } from "./hub-fixture.ts";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { DISK_ACCESS_HEADER } from "../src/disk-history-types.ts";
import { signClaim, USER_HEADER, verifyClaim, type UserClaim } from "../src/auth/identity.ts";
import { Hono } from "hono";
import { RESTRICTED_NAME, groupsAnswer, mayOpenFor, restrictGroups, withGroupPaths } from "../src/group-access.ts";
import type { AgentGroups } from "../src/group-agent.ts";
import { containsPath, parseGroupRules } from "../src/group-rules.ts";
import type { GroupsResult } from "../src/group-types.ts";

const T = "agent-secret-groups";
const rules = parseGroupRules(JSON.stringify({ n: [
  { name: "Photos", paths: ["/data/photos"] },
  { name: "Payroll", paths: ["/data/payroll", "/data/payroll-old"], labels: { container: "payroll" } },
  { name: "Media", paths: ["/data/media"], labels: { container: "media" } },
] }), "n");
const group = (name: string, bytes: number, extra = {}) => ({ name, bytes, scannedAt: 100, stale: false, notStored: false, errors: 0, hardLinks: "normal" as const, ...extra });
const report = (node: string, ioName = "disk"): AgentGroups => ({
  node,
  labels: [{ name: "Payroll", match: { container: "payroll" } }, { name: "Media", match: { container: "media" } }],
  drives: [{ id: node + "-drive", devices: [{ name: ioName, model: "Model-" + node }], mounts: ["/data"], usedBytes: 9000, capacityBytes: 20000, overageBytes: 0,
    groups: [
      { ...group("Photos", 1000), ioDevices: ["disk"] },
      { ...group("Payroll", 5000, { stale: true, errors: 2, scannedAt: 50 }), ioDevices: ["disk"] },
      { ...group("Media", 2500, { notStored: true, scannedAt: 70 }), ioDevices: ["disk"] },
      group("Unattributed", 500, { unattributed: true, scannedAt: null, hardLinks: "unknown" }),
    ] }],
});
const grantsOpen = (grants: string[]) => async (paths: string[]) => paths.map((p) => grants.some((g) => g === "/" || containsPath(g, p)));
const names = (r: AgentGroups, drive = 0) => r.drives[drive]!.groups.map((g) => g.name);

test("a group stays only when every folder of its rule can be opened; the rest is one remainder with no name and no path", async () => {
  const seen = await restrictGroups(report("n"), rules, grantsOpen(["/data/photos", "/data/media", "/data/payroll"]));
  // Payroll has two folders and only one is open: the group goes
  assert.deepEqual(names(seen), ["Photos", "Media", "Unattributed", RESTRICTED_NAME]);
  const rest = seen.drives[0]!.groups.find((g) => g.name === RESTRICTED_NAME)!;
  assert.equal(rest.bytes, 5000);
  assert.equal(rest.restricted, true);
  assert.equal(rest.unattributed, undefined);
  assert.equal(rest.paths, undefined);
  assert.equal(rest.errors, 2);
  assert.equal(rest.stale, true);
  assert.equal(rest.scannedAt, 50);
  assert.deepEqual(seen.drives[0]!.groups.find((g) => g.name === "Photos")!.paths, ["/data/photos"]);
  assert.deepEqual(seen.labels.map((l) => l.name), ["Media"]);
  // the drive's mount point is a folder name too: kept only for an account that may open it
  assert.deepEqual(seen.drives[0]!.mounts, []);
  assert.deepEqual((await restrictGroups(report("n"), rules, grantsOpen(["/data"]))).drives[0]!.mounts, ["/data"]);
  const total = (r: AgentGroups) => r.drives[0]!.groups.reduce((s, g) => s + g.bytes, 0);
  assert.equal(total(seen), total(report("n")));
  assert.ok(!JSON.stringify(seen).includes("Payroll") && !JSON.stringify(seen).includes("payroll"));
});

test("with nothing open, the whole drive folds into one node-level part: a size only, with no device, mount, capacity or Unattributed figure", async () => {
  const seen = await restrictGroups(report("n"), rules, grantsOpen([]));
  assert.equal(seen.drives.length, 1);
  const [only] = seen.drives;
  assert.equal(only!.restricted, true);
  assert.deepEqual(only!.groups.map((g) => [g.name, g.bytes, g.restricted]), [[RESTRICTED_NAME, 9000, true]]);
  assert.deepEqual([only!.devices, only!.mounts, only!.usedBytes, only!.capacityBytes, only!.overageBytes], [[], [], null, null, 0]);
  assert.deepEqual(seen.labels, []);
  const json = JSON.stringify(seen);
  for (const word of ["Photos", "Payroll", "Media", "/data", "container", "Model-n", "n-drive", "Unattributed"]) assert.ok(!json.includes(word), word);
});

/** A node with two drives: one holds /srv/share, the other holds /srv/hr and a group named Payroll. */
const twoDrives = (): AgentGroups => ({
  node: "n", labels: [{ name: "Payroll", match: { container: "payroll" } }],
  drives: [
    { id: "share-drive", devices: [{ name: "sda", model: "Model-share" }], mounts: ["/srv/share"], usedBytes: 400, capacityBytes: 1000, overageBytes: 5,
      groups: [group("Share", 300), group("Unattributed", 100, { unattributed: true })] },
    { id: "hr-drive", devices: [{ name: "sdb", model: "Model-hr" }], mounts: ["/srv/hr"], usedBytes: 700, capacityBytes: 2000, overageBytes: 9,
      groups: [group("Payroll", 600, { scannedAt: 10 }), group("Unattributed", 100, { unattributed: true })] },
  ],
});
const twoRules = parseGroupRules(JSON.stringify({ n: [
  { name: "Share", paths: ["/srv/share/files"] }, { name: "Payroll", paths: ["/srv/hr/payroll"], labels: { container: "payroll" } },
] }), "n");

test("an account with one grant, /srv/share, sees only the drive that holds it; every other drive is one node-level part", async () => {
  const seen = await restrictGroups(twoDrives(), twoRules, grantsOpen(["/srv/share"]));
  assert.deepEqual(seen.drives.map((d) => d.id), ["share-drive", "restricted"]);
  const share = seen.drives[0]!;
  assert.deepEqual([share.devices[0]!.name, share.mounts, share.usedBytes], ["sda", ["/srv/share"], 400]);
  assert.deepEqual(names({ ...seen, drives: [share] }), ["Share", "Unattributed"]);
  const rest = seen.drives[1]!;
  assert.deepEqual(rest.groups.map((g) => [g.name, g.bytes]), [[RESTRICTED_NAME, 700]]);
  assert.deepEqual([rest.devices, rest.mounts, rest.usedBytes, rest.capacityBytes, rest.overageBytes], [[], [], null, null, 0]);
  const json = JSON.stringify(seen);
  for (const word of ["hr-drive", "Model-hr", "sdb", "/srv/hr", "Payroll", "payroll", "2000", '"overageBytes":9']) assert.ok(!json.includes(word), word);
  // an account that may open both sees both drives, and none is folded
  const both = await restrictGroups(twoDrives(), twoRules, grantsOpen(["/srv/share", "/srv/hr"]));
  assert.deepEqual(both.drives.map((d) => d.id), ["share-drive", "hr-drive"]);
  // a drive stays too when the account may open one of its groups but not the mount point
  const byGroup = await restrictGroups(twoDrives(), twoRules, grantsOpen(["/srv/hr/payroll"]));
  assert.deepEqual(byGroup.drives.map((d) => d.id), ["hr-drive", "restricted"]);
  assert.deepEqual(byGroup.drives[0]!.mounts, []);
});

test("a rule cannot take a name the chart makes itself", () => {
  for (const name of ["No access", "no ACCESS", "Unattributed", " unattributed "]) {
    assert.throws(() => parseGroupRules(JSON.stringify({ n: [{ name, paths: ["/data"] }] }), "n"), /reserved for the chart/, name);
  }
  assert.equal(parseGroupRules(JSON.stringify({ n: [{ name: "Other", paths: ["/data"] }] }), "n")[0]!.name, "Other");
});

test("the full view names every group and gives its folders", () => {
  const full = withGroupPaths(report("n"), rules);
  assert.deepEqual(full.drives[0]!.groups.find((g) => g.name === "Payroll")!.paths, ["/data/payroll", "/data/payroll-old"]);
  assert.equal(full.drives[0]!.groups.find((g) => g.name === "Unattributed")!.paths, undefined);
});

/** A node's agent: it answers `/api/groups` as the real agent does for the claim that comes with the call. */
async function fakeAgents(t: { after(fn: () => void): void }, nodes: Record<string, string[]>) {
  const calls: { node: string; claim: UserClaim | null; access: string | null }[] = [];
  const legacy = { reply: undefined as { status: 200 | 403 | 404 | 500; header?: string } | undefined };
  const servers = await Promise.all(Object.entries(nodes).map(([node, open]) => new Promise<{ node: string; url: string }>((resolve) => {
    const s = serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/api/auth/lookup")) return Response.json({ exists: true });
      if (u.pathname.endsWith("/api/info")) return Response.json({ node });
      if (!u.pathname.endsWith("/api/groups")) return new Response(null, { status: 404 });
      const header = req.headers.get(USER_HEADER);
      const claim = header ? verifyClaim(header, T, Date.now()) : null;
      calls.push({ node, claim, access: req.headers.get(DISK_ACCESS_HEADER) });
      if (legacy.reply) {
        const { status, header } = legacy.reply;
        return Response.json(withGroupPaths(report(node), rules), { status, headers: header ? { [DISK_ACCESS_HEADER]: header } : {} });
      }
      if (claim?.storageGroups === true) return Response.json(withGroupPaths(report(node), rules));
      if (claim?.storageView === true) {
        const grants = claim.kind === "virt" ? claim.grants!.map((g) => g.path) : open;
        return Response.json(await restrictGroups(report(node), rules, grantsOpen(grants)), { headers: { [DISK_ACCESS_HEADER]: "1" } });
      }
      return Response.json({ error: "administrators only" }, { status: 403 });
    } }, () => resolve({ node, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/${node}` }));
    t.after(() => s.close());
  })));
  return { calls, legacy, nodes: servers.map(({ node, url }) => `${node}=${url}`).join(",") };
}

async function fixture(t: { after(fn: () => void): void }, nodes: Record<string, string[]>, env: Record<string, string> = {}) {
  const agents = await fakeAgents(t, nodes);
  const hub = createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: agents.nodes, FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_ADMINS: "operator",
    FILEDECK_VAULT_FILE: ":memory:", FILEDECK_AUTH_FILE: ":memory:", FILEDECK_JOBS_FILE: ":memory:", FILEDECK_PUSH_FILE: ":memory:", ...env }));
  t.after(() => hub.close());
  const sys = (name: string, asRoot = false) => {
    const session = hub.auth!.sessions.create("sys", name);
    if (asRoot) hub.auth!.sessions.setAsRoot(session, Date.now() + 60_000);
    return { cookie: `__Host-filedeck=${session}` };
  };
  const virt = (name: string, access: Record<string, string[]>, admin = false) => {
    hub.auth!.accounts.create({ name, password: `pw-${name}-123`, admin,
      nodes: Object.fromEntries(Object.entries(access).map(([node, paths]) => [node, { runAs: "guest", grants: paths.map((path) => ({ path, write: false })) }])) });
    return { cookie: `__Host-filedeck=${hub.auth!.sessions.create("virt", name)}` };
  };
  const get = async (headers: Record<string, string>, query = "") => {
    const res = await hub.request("/api/groups" + query, { headers });
    return { status: res.status, text: await res.clone().text(), body: await res.json() as GroupsResult & { error?: string } };
  };
  return { hub, agents, sys, virt, get };
}

test("an administrator acting as root gets the full view", async (t) => {
  const f = await fixture(t, { alpha: [], beta: [] });
  await f.hub.presence!.refresh("operator");
  const { status, body } = await f.get(f.sys("operator", true));
  assert.equal(status, 200);
  assert.deepEqual(body.nodes.map((n) => n.node), ["alpha", "beta"]);
  assert.deepEqual(body.nodes[0]!.drives[0]!.groups.map((g) => g.name), ["Photos", "Payroll", "Media", "Unattributed"]);
  assert.deepEqual(body.nodes[0]!.drives[0]!.groups[1]!.paths, ["/data/payroll", "/data/payroll-old"]);
  assert.ok(f.agents.calls.every((c) => c.claim?.storageGroups === true && c.claim.storageView === undefined));
});

test("an account limited to one folder of one node sees that group, the rest of the drive as one remainder, and no other node", async (t) => {
  const f = await fixture(t, { alpha: [], beta: [] });
  const { status, body, text } = await f.get(f.virt("limited", { alpha: ["/data/photos"] }));
  assert.equal(status, 200);
  assert.deepEqual(body.nodes.map((n) => n.node), ["alpha"]);
  assert.deepEqual(body.unavailable, []);
  const drive = body.nodes[0]!.drives[0]!;
  assert.deepEqual(drive.groups.map((g) => g.name), ["Photos", "Unattributed", RESTRICTED_NAME]);
  assert.equal(drive.groups.find((g) => g.restricted)!.bytes, 7500);
  assert.equal(drive.usedBytes, 9000);
  for (const word of ["Payroll", "payroll", "Media", "beta", "Model-beta"]) assert.ok(!text.includes(word), word);
  assert.ok(f.agents.calls.every((c) => c.node === "alpha" && c.claim?.storageView === true && c.claim.storageGroups === undefined));
});

test("group routes require confirmation when the caller needs a restricted view", async (t) => {
  const f = await fixture(t, { alpha: ["/data/photos"], ".": ["/data/photos"] });
  await f.hub.presence!.refresh("operator");
  await f.hub.presence!.refresh("reader");
  const grants = { alpha: ["/data/photos"], ".": ["/data/photos"] };
  for (const headers of [f.virt("limited", grants), f.virt("limited-admin", grants, true), f.sys("reader"), f.sys("operator")]) {
    for (const route of ["/api/groups", "/api/groups?node=alpha", "/api/nodes/alpha/api/groups", "/api/dot-nodes/@./api/groups"]) {
      for (const status of [200, 403, 404, 500] as const) {
        for (const header of [undefined, "0", "1, 1"]) {
          f.agents.legacy.reply = { status, header };
          const res = await f.hub.request(route, { headers: { ...headers, [DISK_ACCESS_HEADER]: "1" } });
          assert.equal(res.status, 503, route);
          assert.equal(res.headers.get("retry-after"), "10", route);
          assert.deepEqual(await res.json(), { error: "agent upgrade pending" }, route);
        }
      }
      f.agents.legacy.reply = undefined;
      const res = await f.hub.request(route, { headers });
      assert.equal(res.status, 200, route);
      const body = await res.text();
      assert.match(body, /\/data\/photos/, route);
      assert.doesNotMatch(body, /payroll|media/i, route);
    }
  }
  assert.ok(f.agents.calls.every((call) => call.access === null && call.claim?.storageView === true));
  f.agents.legacy.reply = { status: 200 };
  const full = f.sys("operator", true);
  assert.match((await f.get(full)).text, /payroll/);
  const direct = await f.hub.request("/api/nodes/alpha/api/groups", { headers: full });
  assert.equal(direct.status, 200);
  assert.match(await direct.text(), /payroll/);
});

test("a limited account cannot read the group names, paths or drives of another node through /api/groups", async (t) => {
  const f = await fixture(t, { alpha: [], secretnode: [] });
  const user = f.virt("onlyalpha", { alpha: ["/data/photos", "/data/media"] });
  const all = await f.get(user);
  assert.deepEqual(all.body.nodes.map((n) => n.node), ["alpha"]);
  // asking for the other node by name: the same answer as for a node that does not exist
  const asked = await f.get(user, "?node=secretnode");
  assert.equal(asked.status, 404);
  assert.deepEqual(asked.body, { error: "unknown node" });
  const missing = await f.get(user, "?node=nosuchnode");
  assert.deepEqual(missing.body, asked.body);
  for (const r of [all, asked]) {
    for (const word of ["secretnode", "secretnode-drive", "Model-secretnode", "/data/payroll", "Payroll"]) assert.ok(!r.text.includes(word), word);
  }
  assert.ok(f.agents.calls.every((c) => c.node !== "secretnode"), "the other node's agent is never asked");
});

test("an account that cannot view a drive does not see it, nor its sizes", async (t) => {
  const f = await fixture(t, { alpha: [], hidden: [] });
  const body = await f.get(f.virt("alphaonly", { alpha: ["/"] }));
  assert.deepEqual(body.body.nodes.map((n) => n.node), ["alpha"]);
  assert.ok(!body.text.includes("hidden-drive"));
  // the sizes of the hidden drive (used 9000 and capacity 20000 as the same on each node) are in the visible node only once
  const drives = body.body.nodes.flatMap((n) => n.drives);
  assert.deepEqual(drives.map((d) => d.id), ["alpha-drive"]);
  assert.equal(JSON.stringify(body.body).match(/"usedBytes":9000/g)!.length, 1);
  assert.equal(JSON.stringify(body.body).match(/"capacityBytes":20000/g)!.length, 1);
});

test("an account with no access to any node gets an empty view with no error", async (t) => {
  const f = await fixture(t, { alpha: [], beta: [] });
  const none = await f.get(f.virt("nobody", {}));
  assert.equal(none.status, 200);
  assert.deepEqual(none.body, { nodes: [], unavailable: [], io: { status: "disabled" } });
  assert.deepEqual(f.agents.calls, []);
});

test("a system account is shown the nodes where it exists, with the agent's own filter", async (t) => {
  const f = await fixture(t, { alpha: ["/data/photos"], beta: [] });
  await f.hub.presence!.refresh("reader");
  const { status, body } = await f.get(f.sys("reader"));
  assert.equal(status, 200);
  assert.deepEqual(body.nodes[0]!.drives[0]!.groups.map((g) => g.name), ["Photos", "Unattributed", RESTRICTED_NAME]);
  assert.ok(f.agents.calls.every((c) => c.claim?.storageView === true));
});

test("the agent refuses a call without a storage claim, and a claim never carries both views", async () => {
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: process.cwd(), FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_EVENTS_JOURNAL_BYTES: "0" }));
  try {
    const head = (extra: Partial<UserClaim>) => ({ authorization: `Bearer ${T}`,
      [USER_HEADER]: signClaim({ kind: "sys", name: "reader", epoch: 1, iat: Date.now(), ...extra }, T) });
    assert.equal((await agent.request("/api/groups", { headers: head({}) })).status, 403);
    assert.equal((await agent.request("/api/groups", { headers: head({ storageGroups: true }) })).status, 200);
    assert.equal((await agent.request("/api/groups", { headers: head({ storageView: true, storageGroups: true }) })).status, 401);
    assert.equal(verifyClaim(signClaim({ kind: "sys", name: "x", epoch: 1, iat: Date.now(), storageView: false as never }, T), T, Date.now()), null);
  } finally {
    await (agent as unknown as { close(): Promise<void> }).close();
  }
});

/** The agent's route, with the account's folder check stubbed: what the account may open is decided by `open`. */
function groupsApp(claim: Partial<UserClaim>, open: (path: string) => boolean | Promise<boolean>) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { kind: "sys", name: "reader", epoch: 1, iat: Date.now(), ...claim } as UserClaim);
    await next();
  });
  const access = {
    canList: async (_c: unknown, paths: string[]) => Promise.all(paths.map(async (p) => open(p))),
    inside: () => undefined,
  };
  app.get("/api/groups", (c) => groupsAnswer(c, { auth: true, rules: twoRules, read: async () => twoDrives(), access: access as never }));
  return app;
}

test("the agent's route answers a storage view with only what the account may open, and never sends the full view", async () => {
  const seen = await groupsApp({ storageView: true }, (p) => p.startsWith("/srv/share")).request("/api/groups");
  assert.equal(seen.status, 200);
  const body = (await seen.json()) as AgentGroups;
  assert.deepEqual(body.drives.map((d) => d.id), ["share-drive", "restricted"]);
  assert.deepEqual(body.drives[0]!.groups.map((g) => [g.name, g.paths]), [["Share", ["/srv/share/files"]], ["Unattributed", undefined]]);
  const text = JSON.stringify(body);
  for (const word of ["Payroll", "/srv/hr", "hr-drive", "Model-hr", "container"]) assert.ok(!text.includes(word), word);
  // the full view is a different claim: it names everything
  const full = await groupsApp({ storageGroups: true }, () => false).request("/api/groups");
  assert.equal(full.headers.get(DISK_ACCESS_HEADER), null);
  const fullText = await full.text();
  assert.ok(fullText.includes("Payroll") && fullText.includes("/srv/hr/payroll") && fullText.includes("hr-drive"));
  // no claim of either kind: refused
  assert.equal((await groupsApp({}, () => true).request("/api/groups")).status, 403);
});

test("when the account's folders cannot be checked, the route throws: there is no view to send (the agent answers 503)", async () => {
  const app = groupsApp({ storageView: true }, () => { throw new Error("account lookup failed"); });
  app.onError((e, c) => c.json({ error: e.message }, 503));
  const res = await app.request("/api/groups");
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes("Payroll"));
});

test("the agent's check is the folder-size check: the account's own rights first, then a virtual account's grants", async () => {
  const { FsError } = await import("../src/fsops.ts");
  const opened: string[][] = [];
  const canList = async (_c: unknown, paths: string[]) => {
    opened.push(paths);
    return paths.map((p) => !p.startsWith("/data/payroll")); // the system account cannot open payroll
  };
  const inside = (_c: unknown, p: string) => {
    if (!containsPath("/data", p)) throw new FsError(403, "outside your folders"); // a virtual account's grant is /data
  };
  const mayOpen = mayOpenFor({} as never, { canList, inside } as never);
  assert.deepEqual(await mayOpen(["/data/photos", "/data/payroll", "/other"]), [true, false, false]);
  // one call asks for every folder of every rule
  assert.equal(opened.length, 1);
  // without workers nothing can be checked, so nothing is open
  assert.deepEqual(await mayOpenFor({} as never, undefined)(["/data/photos"]), [false]);
  assert.deepEqual(await mayOpenFor({} as never, { inside } as never)(["/data/photos"]), [false]);
});

test("the read-only token gets only the group sizes its account may see", async (t) => {
  const token = { "x-filedeck-token": "size-fixture" };
  // a non-admin account: the node it may use, the group it may open, no folder paths (the token reads sizes only)
  const plain = await fixture(t, { alpha: [], beta: [] }, { FILEDECK_API_TOKEN: "size-fixture", FILEDECK_API_TOKEN_SCOPES: "groups", FILEDECK_API_TOKEN_ACCOUNT: "tokuser" });
  plain.virt("tokuser", { alpha: ["/data/photos"] });
  const seen = await plain.get(token);
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.body.nodes.map((n) => n.node), ["alpha"]);
  assert.deepEqual(seen.body.nodes[0]!.drives[0]!.groups.map((g) => g.name), ["Photos", "Unattributed", RESTRICTED_NAME]);
  for (const word of ["Payroll", "beta", "/data/"]) assert.ok(!seen.text.includes(word), word);
  assert.ok(plain.agents.calls.every((c) => c.claim?.storageView === true));
  const admin = await fixture(t, { alpha: ["/data/photos"], beta: [] }, { FILEDECK_API_TOKEN: "size-fixture", FILEDECK_API_TOKEN_SCOPES: "groups", FILEDECK_API_TOKEN_ACCOUNT: "operator" });
  await admin.hub.presence!.refresh("operator");
  const all = await admin.get(token);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.nodes.map((n) => n.node), ["alpha", "beta"]);
  assert.deepEqual(all.body.nodes[0]!.drives[0]!.groups.map((g) => g.name), ["Photos", "Unattributed", RESTRICTED_NAME]);
  assert.ok(!all.text.includes("/data/"));
});
