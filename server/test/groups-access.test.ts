import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createHub } from "../src/hub.ts";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { signClaim, USER_HEADER, verifyClaim, type UserClaim } from "../src/auth/identity.ts";
import { RESTRICTED_NAME, mayOpenFor, restrictGroups, withGroupPaths } from "../src/group-access.ts";
import type { AgentGroups } from "../src/group-agent.ts";
import { containsPath, parseGroupRules } from "../src/group-rules.ts";
import type { GroupsResult } from "../src/group-types.ts";

/**
 * Who sees which storage groups. An administrator (and the read-only token) sees every group of every node. Any other account sees the nodes
 * it may use, and on them the groups whose folders it may open (the same check as folder sizes); the bytes of the rest of a drive go into one
 * "Other (no access)" part with no name and no path. Nothing of a node the account may not use is sent.
 */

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

test("with no folder open, every group folds into the remainder; the drive and Unattributed stay", async () => {
  const seen = await restrictGroups(report("n"), rules, grantsOpen([]));
  assert.deepEqual(names(seen), ["Unattributed", RESTRICTED_NAME]);
  assert.equal(seen.drives[0]!.groups.find((g) => g.restricted)!.bytes, 8500);
  assert.equal(seen.drives[0]!.usedBytes, 9000);
  assert.deepEqual(seen.labels, []);
  const json = JSON.stringify(seen);
  for (const word of ["Photos", "Payroll", "Media", "/data/", "container"]) assert.ok(!json.includes(word), word);
});

test("the full view names every group and gives its folders", () => {
  const full = withGroupPaths(report("n"), rules);
  assert.deepEqual(full.drives[0]!.groups.find((g) => g.name === "Payroll")!.paths, ["/data/payroll", "/data/payroll-old"]);
  assert.equal(full.drives[0]!.groups.find((g) => g.name === "Unattributed")!.paths, undefined);
});

/** A node's agent: it answers `/api/groups` as the real agent does for the claim that comes with the call. */
async function fakeAgents(t: { after(fn: () => void): void }, nodes: Record<string, string[]>) {
  const calls: { node: string; claim: UserClaim | null }[] = [];
  const servers = await Promise.all(Object.entries(nodes).map(([node, open]) => new Promise<{ node: string; url: string }>((resolve) => {
    const s = serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/api/auth/lookup")) return Response.json({ exists: true });
      if (!u.pathname.endsWith("/api/groups")) return new Response(null, { status: 404 });
      const header = req.headers.get(USER_HEADER);
      const claim = header ? verifyClaim(header, T, Date.now()) : null;
      calls.push({ node, claim });
      if (claim?.storageGroups === true) return Response.json(withGroupPaths(report(node), rules));
      if (claim?.storageView === true) {
        const grants = claim.kind === "virt" ? claim.grants!.map((g) => g.path) : open;
        return Response.json(await restrictGroups(report(node), rules, grantsOpen(grants)));
      }
      return Response.json({ error: "administrators only" }, { status: 403 });
    } }, () => resolve({ node, url: `http://127.0.0.1:${(s.address() as AddressInfo).port}/${node}` }));
    t.after(() => s.close());
  })));
  return { calls, nodes: servers.map(({ node, url }) => `${node}=${url}`).join(",") };
}

async function fixture(t: { after(fn: () => void): void }, nodes: Record<string, string[]>) {
  const agents = await fakeAgents(t, nodes);
  const hub = createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: agents.nodes, FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_ADMINS: "operator",
    FILEDECK_VAULT_FILE: ":memory:", FILEDECK_AUTH_FILE: ":memory:", FILEDECK_JOBS_FILE: ":memory:", FILEDECK_PUSH_FILE: ":memory:" }));
  t.after(() => hub.close());
  const sys = (name: string) => ({ cookie: `__Host-filedeck=${hub.auth!.sessions.create("sys", name)}` });
  const virt = (name: string, access: Record<string, string[]>) => {
    hub.auth!.accounts.create({ name, password: `pw-${name}-123`, admin: false,
      nodes: Object.fromEntries(Object.entries(access).map(([node, paths]) => [node, { runAs: "guest", grants: paths.map((path) => ({ path, write: false })) }])) });
    return { cookie: `__Host-filedeck=${hub.auth!.sessions.create("virt", name)}` };
  };
  const get = async (headers: Record<string, string>, query = "") => {
    const res = await hub.request("/api/groups" + query, { headers });
    return { status: res.status, text: await res.clone().text(), body: await res.json() as GroupsResult & { error?: string } };
  };
  return { hub, agents, sys, virt, get };
}

test("an administrator sees every group of every node, and the agents are asked for the full view", async (t) => {
  const f = await fixture(t, { alpha: [], beta: [] });
  await f.hub.presence!.refresh("operator");
  const { status, body } = await f.get(f.sys("operator"));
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
    // (the account's worker may not start for a name with no account here: then the answer is 503, never a view)
    assert.ok([200, 503].includes((await agent.request("/api/groups", { headers: head({ storageView: true }) })).status));
    assert.equal((await agent.request("/api/groups", { headers: head({ storageGroups: true }) })).status, 200);
    assert.equal((await agent.request("/api/groups", { headers: head({ storageView: true, storageGroups: true }) })).status, 401);
    assert.equal(verifyClaim(signClaim({ kind: "sys", name: "x", epoch: 1, iat: Date.now(), storageView: false as never }, T), T, Date.now()), null);
  } finally {
    await (agent as unknown as { close(): Promise<void> }).close();
  }
});

test("the agent fails closed: with no way to check an account's folders, no group name or path is sent", async () => {
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-groups-access-")));
  const rulesFile = path.join(work, "rules.json");
  fs.writeFileSync(rulesFile, JSON.stringify({ n: [{ name: "Payroll", paths: ["/data/payroll"] }] }));
  const mounts = path.join(work, "mounts");
  fs.writeFileSync(mounts, "36 25 8:1 / / rw - ext4 /dev/sda1 rw\n");
  const agent = createAgent(loadConfig({ FILEDECK_ROOT: work, FILEDECK_NODE: "n", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: T, FILEDECK_EVENTS_JOURNAL_BYTES: "0",
    FILEDECK_GROUPS_FILE: rulesFile, FILEDECK_PROC_MOUNTS: mounts }));
  try {
    const head = (extra: Partial<UserClaim>) => ({ authorization: `Bearer ${T}`,
      [USER_HEADER]: signClaim({ kind: "sys", name: "reader", epoch: 1, iat: Date.now(), ...extra }, T) });
    const full = await (await agent.request("/api/groups", { headers: head({ storageGroups: true }) })).text();
    // (a drive is listed only for a mount that maps to a block device of this machine: a container may have none)
    if (full.includes("Payroll")) assert.ok(full.includes("/data/payroll"), "the full view names the group and its folder");
    const view = await (await agent.request("/api/groups", { headers: head({ storageView: true }) })).text();
    assert.ok(!view.includes("Payroll") && !view.includes("payroll"), view);
  } finally {
    await (agent as unknown as { close(): Promise<void> }).close();
    fs.rmSync(work, { recursive: true, force: true });
  }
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
