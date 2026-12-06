import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createHub } from "../hub-fixture.ts";
import { loadConfig } from "../../src/config.ts";
import { USER_HEADER, verifyClaim } from "../../src/auth/identity.ts";
import { ContractUnsupported, agentUnderTest, contractTest, dropFixtureRoot, fixtureRoot, hasOpenMode } from "./agent-under-test.ts";

const tmp = fixtureRoot("filedeck-auth-");
const servers: ReturnType<typeof serve>[] = [];
const open = (app: { fetch: never }) =>
  new Promise<ReturnType<typeof serve>>((res) => {
    const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0 }, () => res(s));
    servers.push(s);
  });
after(() => {
  for (const s of servers) s.close();
  dropFixtureRoot(tmp);
});

contractTest("agent demands the shared token, the hub supplies it and never forwards the client's", async () => {
  const TOKEN = "t0ken-" + "x".repeat(40);
  const agent = await agentUnderTest({ root: tmp, env: { FILEDECK_AGENT_TOKEN: TOKEN } });
  after(() => agent.close());
  const a = await agent.listen();
  assert.equal((await fetch(`${a}/healthz`)).status, 200, "probe stays open");
  assert.equal((await fetch(`${a}/api/fs/list?path=/`)).status, 401);
  assert.equal((await fetch(`${a}/api/fs/list?path=/`, { headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await fetch(`${a}/api/fs/list?path=/`, { headers: { authorization: "Basic " + TOKEN } })).status, 401);
  assert.equal((await fetch(`${a}/api/fs/list?path=/`, { headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);

  const mk = async (token: string | undefined) =>
    `http://127.0.0.1:${((await open(createHub(loadConfig({ FILEDECK_MODE: "hub", NODES: `t=${a}`, FILEDECK_STATIC: tmp, ...(token ? { FILEDECK_AGENT_TOKEN: token } : {}) } as never)) as never)).address() as AddressInfo).port}`;
  const good = await mk(TOKEN);
  assert.equal((await fetch(`${good}/api/nodes/t/api/fs/list?path=/`)).status, 200);
  const spoof = await fetch(`${good}/api/nodes/t/api/fs/list?path=/`, { headers: { authorization: "Bearer attacker" } });
  assert.equal(spoof.status, 200, "the hub replaces the client's header with its own");
  const bad = await mk("another-token");
  assert.equal((await fetch(`${bad}/api/nodes/t/api/fs/list?path=/`)).status, 401);
  const none = await mk(undefined);
  assert.equal((await fetch(`${none}/api/nodes/t/api/fs/list?path=/`)).status, 401);
  const nodes = (await (await fetch(`${none}/api/nodes`)).json()) as { nodes: { online: boolean }[] };
  assert.equal(nodes.nodes[0]?.online, true, "online state uses the open probe");
});

contractTest("agent without a token is unchanged", async () => {
  if (!hasOpenMode()) throw new ContractUnsupported("this agent has no open mode: it always needs a token");
  const app = await agentUnderTest({ root: tmp });
  after(() => app.close());
  assert.equal((await app.request("/api/fs/list?path=/")).status, 200);
});

contractTest("sharing tokens stay at the hub and permit only reads of the shared device", async (t) => {
  const agent = await agentUnderTest({ env: { FILEDECK_AGENT_TOKEN: "contract-agent-token" } });
  t.after(async () => {
    await agent.close();
    dropFixtureRoot(agent.root);
  });
  const address = await agent.listen();
  const forwarded: { token: boolean; cookie: boolean; user: string | undefined }[] = [];
  const relay = await open({
    fetch: ((request: Request) => {
      const claim = verifyClaim(request.headers.get(USER_HEADER) ?? "", "contract-agent-token", Date.now());
      forwarded.push({ token: request.headers.has("x-filedeck-token"), cookie: request.headers.has("cookie"), user: claim?.name });
      const url = new URL(request.url);
      return fetch(address + url.pathname + url.search, { headers: request.headers });
    }) as never,
  });
  t.after(() => relay.close());
  const upstream = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
  const hub = createHub(loadConfig({
    FILEDECK_MODE: "hub", FILEDECK_AUTH: "on", FILEDECK_AGENT_TOKEN: "contract-agent-token",
    FILEDECK_STATIC: tmp, NODES: `one=${upstream},two=${upstream}`,
  }), undefined, () => {});
  t.after(() => hub.close());
  const account = "shared";
  const grants = [{ path: "/", write: true }];
  const access = { runAs: process.env.USER ?? "nobody", grants };
  hub.auth!.accounts.create({ name: account, admin: false, nodes: { one: access, two: access } });
  const response = await hub.request("/api/connections/share-tokens", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "__Host-filedeck=" + hub.auth!.sessions.create("virt", account) },
    body: JSON.stringify({ label: "Share one", node: "one" }),
  });
  assert.equal(response.status, 201);
  const { token } = await response.json() as { token: string };
  const headers = { "x-filedeck-token": token };
  assert.equal((await agent.anon("/api/fs/list?path=/", { headers })).status, 401);
  const list = await hub.request("/api/nodes", { headers });
  assert.equal(list.status, 200);
  const { nodes } = await list.json() as { nodes: { name: string; readOnly: boolean }[] };
  assert.deepEqual(nodes.map(({ name, readOnly }) => ({ name, readOnly })), [{ name: "one", readOnly: true }]);
  forwarded.length = 0;
  const read = await hub.request("/api/nodes/one/api/fs/list?path=/", { headers });
  assert.equal(read.status, 200, await read.clone().text());
  assert.deepEqual(forwarded, [{ token: false, cookie: false, user: account }]);
  forwarded.length = 0;
  assert.equal((await hub.request("/api/nodes/two/api/fs/list?path=/", { headers })).status, 403);
  assert.equal((await hub.request("/api/nodes/one/api/fs/write?path=/secret", { method: "PUT", headers })).status, 403);
  assert.deepEqual(forwarded, []);
});
