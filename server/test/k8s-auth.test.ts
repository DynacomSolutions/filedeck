import { test, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createAgent as makeAgent } from "../src/agent.ts";
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";
import { createReviewer, type PostReview } from "../src/k8s-auth.ts";

const agents: { close(): Promise<void> }[] = [];
const servers: ReturnType<typeof serve>[] = [];
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-k8sauth-")));
fs.mkdirSync(path.join(tmp, "d"));
fs.writeFileSync(path.join(tmp, "d/f"), "hello");
after(async () => {
  for (const a of agents) await a.close().catch(() => {});
  for (const s of servers) s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const open = (app: { fetch: never }) =>
  new Promise<ReturnType<typeof serve>>((res) => {
    const s: ReturnType<typeof serve> = serve({ fetch: app.fetch, port: 0 }, () => res(s));
    servers.push(s);
  });

const jwt = (exp: number, n = "a") => `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ exp, n })).toString("base64url")}.sig`;
const farExp = Math.floor(Date.now() / 1000) + 3600;
/** A fake API server: the token text picks the answer. */
function fakeReview(calls: object[] = []): PostReview {
  return async (body) => {
    calls.push(body);
    const raw = (body as { spec: { token: string } }).spec.token;
    // the "n" claim picks the answer
    const token = raw.includes(".") ? Buffer.from(raw.split(".")[1] as string, "base64url").toString() : raw;
    const user = (ns: string, sa: string) => `system:serviceaccount:${ns}:${sa}`;
    const answer = (status: object) => ({ status: 200, json: { status } });
    if (token.includes("bad")) return answer({ authenticated: false });
    const aud = (token.includes("aud") ? ["other"] : ["filedeck"]);
    return answer({ authenticated: true, audiences: aud, user: { username: token.includes("stranger") ? user("evil", "x") : user("agents", "worker") } });
  };
}
const ALLOW = ["agents/worker"];
async function hub(calls: object[] = [], audit: string[] = [], now?: () => number, post = fakeReview(calls)) {
  const made = makeAgent(loadConfig({ FILEDECK_ROOT: tmp, FILEDECK_NODE: "t", FILEDECK_AGENT_TOKEN: "agent-secret" } as never));
  agents.push(made as unknown as { close(): Promise<void> });
  const agent = await open(made as never);
  const h = createHub(
    loadConfig({ FILEDECK_MODE: "hub", FILEDECK_STATIC: tmp, FILEDECK_AGENT_TOKEN: "agent-secret", FILEDECK_K8S_ALLOW: ALLOW.join(","), FILEDECK_TRUSTED_PROXIES: "1", NODES: `n=http://127.0.0.1:${(agent.address() as AddressInfo).port}` } as never),
    undefined,
    (l) => audit.push(l),
    { k8sReview: post, now },
  );
  return (p: string, token: string, method = "GET", address = "192.0.2.1") =>
    h.request(p, { method, headers: { "x-filedeck-token": token, "x-forwarded-for": address } });
}

test("allowed ServiceAccount token reads du, and the call is audited with the caller", async () => {
  const calls: object[] = [];
  const audit: string[] = [];
  const req = await hub(calls, audit);
  const t = jwt(farExp);
  const r = await req("/api/nodes/n/api/du?path=/d&depth=1", t);
  assert.equal(r.status, 200);
  assert.deepEqual((calls[0] as { spec: { audiences: string[] } }).spec.audiences, ["filedeck"]);
  const line = JSON.parse(audit.at(-1) as string) as { caller: string; status: number; auth: string };
  assert.deepEqual([line.caller, line.status, line.auth], ["agents/worker", 200, "k8s"]);
});

test("rejected, wrong audience and unreviewable tokens answer 401", async () => {
  const req = await hub();
  assert.equal((await req("/api/nodes/n/api/du?path=/d", jwt(farExp, "bad"))).status, 401);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", jwt(farExp, "aud"))).status, 401);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", "not-a-jwt")).status, 401);
});

test("a token block audits an uncached refusal without reviewing it and permits a cached valid token", async () => {
  const calls: object[] = [];
  const audit: string[] = [];
  const now = Date.now();
  const req = await hub(calls, audit, () => now);
  const route = "/api/info";
  const valid = jwt(farExp);
  assert.equal((await req(route, valid)).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await req(route, "invalid")).status, 401);

  const denied = await req(route, jwt(farExp, "uncached"));
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get("retry-after"), "1");
  const refusal = audit.map((line) => JSON.parse(line)).find((line) => line.auth === "k8s" && line.status === 429);
  assert.equal(refusal?.route, route);
  assert.equal(refusal?.caller, null);
  assert.equal(refusal?.reason, "Too many failed token attempts.");
  assert.equal(calls.length, 1);
  assert.equal((await req(route, valid)).status, 200);
  assert.equal(calls.length, 1);
});

test("one address cannot fill the TokenReview slots with distinct tokens", async () => {
  const calls: object[] = [];
  const audit: string[] = [];
  const respond = fakeReview(calls);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const req = await hub([], audit, undefined, async (body) => {
    const answer = await respond(body);
    if (!(answer.json as { status: { authenticated: boolean } }).status.authenticated) await gate;
    return answer;
  });
  const route = "/api/info";
  const flood = Array.from({ length: 10 }, (_, i) => req(route, jwt(farExp, `bad-${i}`)));
  try {
    assert.equal((await req(route, jwt(farExp), "GET", "192.0.2.2")).status, 200);
    assert.equal(calls.length, 3);
    const excess = await Promise.all(flood.slice(2));
    assert.ok(excess.every((response) => response.status === 429));
    assert.equal(audit.filter((line) => {
      const entry = JSON.parse(line);
      return entry.status === 429 && entry.reason === "TokenReview address capacity reached.";
    }).length, 8);
  } finally {
    release();
    await Promise.all(flood);
  }
  assert.equal((await req(route, jwt(farExp, "valid-after-flood"))).status, 200);
});

test("TokenReview errors keep exception text and credentials out of the audit", async () => {
  const audit: string[] = [];
  const token = jwt(farExp);
  const detail = "private upstream address";
  const req = await hub([], audit, undefined, async () => { throw new Error(`${detail}: ${token}`); });
  assert.equal((await req("/api/info", token)).status, 401);
  const refusal = audit.find((line) => JSON.parse(line).auth === "k8s");
  assert.ok(refusal);
  assert.equal(JSON.parse(refusal).reason, "TokenReview upstream error.");
  assert.ok(!refusal.includes(detail) && !refusal.includes(token));
});

test("a ServiceAccount outside the allowlist answers 403", async () => {
  const audit: string[] = [];
  const req = await hub([], audit);
  assert.equal((await req("/api/nodes/n/api/du?path=/d", jwt(farExp, "stranger"))).status, 403);
  assert.equal((JSON.parse(audit.at(-1) as string) as { caller: string }).caller, "evil/x");
});

test("a ServiceAccount token reaches no route but du and its jobs", async () => {
  const req = await hub();
  const t = jwt(farExp);
  for (const [p, m] of [["/api/groups", "GET"], ["/api/v1/changes", "GET"], ["/api/nodes/n/api/v1/changes", "GET"], ["/api/nodes/n/api/list?path=/d", "GET"], ["/api/nodes/n/api/jobs/size", "POST"], ["/api/admin/accounts", "GET"], ["/api/nodes/n/api/du?path=/d", "POST"]] as const) {
    assert.equal((await req(p, t, m)).status, 403, `${m} ${p}`);
  }
});

test("the reviewer caches by token hash until the token expires", async () => {
  const calls: object[] = [];
  let now = 1_000_000;
  const review = createReviewer({ allow: ALLOW, audience: "filedeck", api: "", tokenFile: "", caFile: "" }, fakeReview(calls), () => now);
  const t = jwt(Math.floor(now / 1000) + 60);
  assert.equal((await review(t)).ok, true);
  assert.equal((await review(t)).ok, true);
  assert.equal(calls.length, 1);
  now += 61_000;
  assert.equal((await review(t)).ok, true);
  assert.equal(calls.length, 2);
  // a refusal is remembered for a short time only
  const bad = jwt(farExp, "bad");
  assert.equal((await review(bad)).ok, false);
  assert.equal((await review(bad)).ok, false);
  assert.equal(calls.length, 3);
  now += 31_000;
  await review(bad);
  assert.equal(calls.length, 4);
});

test("an API server failure is not cached", async () => {
  let n = 0;
  const review = createReviewer({ allow: ALLOW, audience: "filedeck", api: "", tokenFile: "", caFile: "" }, async (b) => {
    if (n++ === 0) throw new Error("down");
    return fakeReview()(b);
  });
  const t = jwt(farExp);
  assert.equal((await review(t)).ok, false);
  assert.equal((await review(t)).ok, true);
});

test("a trickling TokenReview reaches its deadline and frees its slot for all waiters", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: { response: EventEmitter; destroy: ReturnType<typeof t.mock.fn> }[] = [];
  t.mock.method(https, "request", (_url: URL, _options: object, onResponse: (res: EventEmitter) => void) => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200 });
    const request = new EventEmitter();
    const destroy = t.mock.fn(() => request.emit("close"));
    requests.push({ response, destroy });
    return Object.assign(request, { destroy, end: () => onResponse(response) });
  });
  const file = path.join(tmp, "d/f");
  const review = createReviewer({ allow: ALLOW, audience: "filedeck", api: "https://example.test", tokenFile: file, caFile: file });
  const token = jwt(farExp);
  const first = review(token);
  const duplicate = review(token);
  assert.equal(requests.length, 1);
  const { response, destroy } = requests[0]!;
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(3_000);
    response.emit("data", Buffer.from(" "));
  }
  assert.equal(destroy.mock.callCount(), 0);
  t.mock.timers.tick(1_000);
  const timeout = { ok: false, status: 401, reason: "TokenReview timed out." };
  assert.equal(destroy.mock.callCount(), 1);
  assert.deepEqual(await Promise.all([first, duplicate]), [timeout, timeout]);
  const retry = review(token);
  const other = review(jwt(farExp, "other"));
  assert.equal(requests.length, 3);
  for (const { response, destroy } of requests.slice(1)) {
    response.emit("data", Buffer.from('{"status":{"authenticated":false}}'));
    response.emit("end");
    destroy();
  }
  assert.ok((await Promise.all([retry, other])).every((result) => !result.ok && result.status === 401));
});

test("the reviewer bounds distinct reviews and coalesces pending reviews for the same token", async () => {
  const calls: object[] = [];
  const respond = fakeReview(calls);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const review = createReviewer({ allow: ALLOW, audience: "filedeck", api: "", tokenFile: "", caFile: "" }, async (body) => {
    const answer = await respond(body);
    await gate;
    return answer;
  });
  const tokens = Array.from({ length: 24 }, (_, i) => jwt(farExp, String(i)));
  const reviews = tokens.map((token, i) => review(token, String(i)));
  const duplicate = review(tokens[0]!);
  try {
    assert.equal(calls.length, 8);
    for (const refused of reviews.slice(8)) {
      assert.deepEqual(await refused, { ok: false, status: 503, reason: "TokenReview capacity reached." });
    }
  } finally {
    release();
  }
  assert.ok((await Promise.all(reviews.slice(0, 8))).every((result) => result.ok));
  assert.deepEqual(await duplicate, await reviews[0]);
  assert.equal(calls.length, 8);
  assert.equal((await review(tokens[8]!)).ok, true);
  assert.equal(calls.length, 9);
});

test("a namespace wildcard allows every ServiceAccount in it", async () => {
  const review = createReviewer({ allow: ["agents/*"], audience: "filedeck", api: "", tokenFile: "", caFile: "" }, fakeReview());
  assert.equal((await review(jwt(farExp))).ok, true);
  assert.equal((await review(jwt(farExp, "stranger"))).ok, false);
});
