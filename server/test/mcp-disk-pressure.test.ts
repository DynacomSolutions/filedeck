import { test } from "node:test";
import assert from "node:assert/strict";
import { boot, everything, twoAgents, type GrantDef } from "./mcp-support.ts";

type R = { structuredContent?: Record<string, any>; isError?: boolean; content: { text?: string }[] };
const call = async (c: { client: { callTool(a: object): Promise<unknown> } }, name: string, args: object = {}) => (await c.client.callTool({ name, arguments: args })) as R;

test("disk pressure tools: nodes, one node with a disk and top, and the filesystem levels", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const c = await b.connect();
  const nodes = await call(c, "filedeck_disk_pressure_nodes");
  assert.equal(nodes.structuredContent!.nodes[0].node, "n");
  assert.equal(nodes.structuredContent!.nodes[0].state, "ok");
  assert.deepEqual(nodes.structuredContent!.nodes[0].disks.map((d: { name: string }) => d.name), ["sda", "sdb"]);
  assert.equal(nodes.structuredContent!.nodes[0].disks[0].psiFull10, 2.5);

  const one = await call(c, "filedeck_disk_pressure", { node: "n", disk: "sdb", top: 5 });
  assert.equal(one.structuredContent!.snapshot.disks.length, 1);
  assert.equal(one.structuredContent!.snapshot.disks[0].name, "sdb");
  assert.match(b.agent.state.pressureQueries.at(-1)!, /disk=sdb/);
  assert.match(b.agent.state.pressureQueries.at(-1)!, /top=5/);

  const levels = await call(c, "filedeck_pressure_levels", { node: "n" });
  assert.equal(levels.structuredContent!.levels.filesystems[0].path, "/data");

  assert.equal((await call(c, "filedeck_disk_pressure", { node: "ghost" })).isError, true);
  assert.equal((await call(c, "filedeck_disk_pressure", { node: "n", top: 101 })).isError, true);
});

test("disk pressure tools: a grant sees only its own nodes, and a tool that it does not name does not exist", async (t) => {
  const two = await twoAgents();
  t.after(() => two.close());
  const g: GrantDef = { id: "one", token: "one-token-" + "o".repeat(24), resources: ["filedeck://nodes/n/"], tools: ["filedeck_disk_pressure_nodes", "filedeck_disk_pressure"] };
  const b = await boot({ grants: [everything(), g], env: { NODES: two.nodes } });
  t.after(() => b.close());
  const c = await b.connect({ token: g.token });
  const { tools } = await c.client.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), ["filedeck_disk_pressure", "filedeck_disk_pressure_nodes"]);
  const list = await call(c, "filedeck_disk_pressure_nodes");
  assert.deepEqual(list.structuredContent!.nodes.map((n: { node: string }) => n.node), ["n"], "only the node of the grant");
  assert.equal((await call(c, "filedeck_disk_pressure", { node: "m" })).isError, true);
  assert.match((await call(c, "filedeck_disk_pressure", { node: "m" })).content[0]!.text!, /outside the grant/);
});

test("disk pressure tools: sign-in on, a plain account reads its own view and an administrator reads all", async (t) => {
  const plain = await boot({ auth: true, account: "plain", admin: false });
  t.after(() => plain.close());
  const p = await plain.connect();
  for (const [name, args] of [["filedeck_disk_pressure_nodes", {}], ["filedeck_disk_pressure", { node: "n" }], ["filedeck_pressure_levels", { node: "n" }]] as const) {
    // (the hub answers an account that is not an administrator with the agent's view route: an agent without it is a failure here, never the full answer)
    const r = await call(p, name, args);
    assert.doesNotMatch(r.content[0]?.text ?? "", /administrators only/, name);
  }
  const admin = await boot({ auth: true, account: "boss", admin: true });
  t.after(() => admin.close());
  const a = await admin.connect();
  assert.equal((await call(a, "filedeck_disk_pressure", { node: "n" })).isError, undefined);
});

test("disk pressure tools make one-shot reads: no timer and no stream stay behind", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const c = await b.connect();
  const before = b.agent.state.pressureQueries.length;
  await call(c, "filedeck_disk_pressure", { node: "n" });
  await call(c, "filedeck_disk_pressure", { node: "n" });
  assert.equal(b.agent.state.pressureQueries.length - before, 2, "one agent read for each call");
  assert.equal(b.agent.state.hits.get("/api/v1/disk-pressure/stream") ?? 0, 0);
});
