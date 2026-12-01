import { test } from "node:test";
import assert from "node:assert/strict";
import { boot, everything, twoAgents, type GrantDef } from "./mcp-support.ts";

type R = { structuredContent?: Record<string, any>; isError?: boolean; content: { text?: string }[] };
const call = async (c: { client: { callTool(a: object): Promise<unknown> } }, name: string, args: object = {}) =>
  (await c.client.callTool({ name, arguments: args })) as R;

test("disk verification MCP tools: list runs, read result and surface corruption alerts", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  b.agent.state.jobs.push(
    {
      id: "dt-ok",
      kind: "drive-test",
      state: "done",
      createdAt: 1000,
      progress: { stage: "done", verifiedBlocks: 64, totalBlocks: 64 },
      result: { legitimate: true, verifiedBlocks: 64, corruptBlocks: 0, writeMBps: 500, readMBps: 600 },
    } as any,
    {
      id: "dt-bad",
      kind: "drive-test",
      state: "done",
      createdAt: 2000,
      progress: { stage: "done", verifiedBlocks: 60, totalBlocks: 64 },
      result: { legitimate: false, verifiedBlocks: 60, corruptBlocks: 4, firstCorruptOffset: 4096 },
    } as any,
    {
      id: "other-size",
      kind: "size",
      state: "done",
      createdAt: 3000,
    } as any,
  );

  const c = await b.connect();
  const list = await call(c, "filedeck_disk_verify_list");
  assert.equal(list.isError, undefined);
  assert.equal(list.structuredContent!.total, 2);
  assert.deepEqual(
    list.structuredContent!.runs.map((r: { id: string }) => r.id),
    ["dt-bad", "dt-ok"],
  );

  const okRun = await call(c, "filedeck_disk_verify_get", { node: "n", id: "dt-ok" });
  assert.equal(okRun.isError, undefined);
  assert.equal(okRun.structuredContent!.run.result.legitimate, true);
  assert.deepEqual(okRun.structuredContent!.alerts, []);

  const badRun = await call(c, "filedeck_disk_verify_get", { node: "n", id: "dt-bad" });
  assert.equal(badRun.isError, undefined);
  assert.deepEqual(badRun.structuredContent!.alerts, ["drive_legitimacy_failed", "corrupt_blocks:4"]);

  const wrongKind = await call(c, "filedeck_disk_verify_get", { node: "n", id: "other-size" });
  assert.equal(wrongKind.isError, true);
  assert.match(wrongKind.content[0]!.text!, /not a disk verification run/);
});

test("disk verification MCP tools respect grant node scope", async (t) => {
  const two = await twoAgents();
  t.after(() => two.close());
  const g: GrantDef = {
    id: "one",
    token: "one-token-" + "v".repeat(24),
    resources: ["filedeck://nodes/n/"],
    tools: ["filedeck_disk_verify_list", "filedeck_disk_verify_get"],
  };
  const b = await boot({ grants: [everything(), g], env: { NODES: two.nodes } });
  t.after(() => b.close());
  const c = await b.connect({ token: g.token });
  const denied = await call(c, "filedeck_disk_verify_get", { node: "m", id: "dt-1" });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0]!.text!, /outside the grant/);
});
