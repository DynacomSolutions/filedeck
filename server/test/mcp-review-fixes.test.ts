import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boot, bodyOf, sleep, until, twoAgents, makeCert, type GrantDef } from "./mcp-support.ts";
import { trackTimers as trackAll } from "./timer-probe.ts";

/** The timer probe of the repo, counting only the timers that the code of `src/mcp/` makes. */
function trackTimers() {
  const own = new Map<unknown, boolean>();
  const st = globalThis.setTimeout;
  const si = globalThis.setInterval;
  const ct = globalThis.clearTimeout;
  const ci = globalThis.clearInterval;
  const probe = trackAll();
  const wrapSet = (orig: typeof setTimeout | typeof setInterval) => ((fn: never, ms?: number, ...a: never[]) => {
    const fromUndici = !/src\/mcp\//.test(new Error().stack ?? ""); // only timers made by the MCP code
    const x: unknown = (orig as (...x: unknown[]) => unknown)(fn, ms, ...a);
    if (!fromUndici) own.set(x, true);
    return x;
  }) as never;
  globalThis.setTimeout = wrapSet(globalThis.setTimeout);
  globalThis.setInterval = wrapSet(globalThis.setInterval);
  const wrapClear = (orig: typeof clearTimeout | typeof clearInterval) => ((x: unknown) => {
    own.delete(x);
    (orig as (x: unknown) => void)(x);
  }) as never;
  globalThis.clearTimeout = wrapClear(globalThis.clearTimeout);
  globalThis.clearInterval = wrapClear(globalThis.clearInterval);
  return {
    // a timeout that fired is no longer live: ask the probe's own count for the total, and keep only our own that are still pending
    active: () => [...own.keys()].filter((x) => (x as { hasRef?: () => boolean; _destroyed?: boolean })._destroyed === false).length,
    restore() {
      globalThis.setTimeout = st;
      globalThis.setInterval = si;
      globalThis.clearTimeout = ct;
      globalThis.clearInterval = ci;
      probe.restore();
    },
  };
}

const nodesUri = "filedeck://nodes";
const grant = (id: string, over: Partial<GrantDef> = {}): GrantDef => ({ id, token: `${id}-secret-${id.repeat(24)}`, resources: ["filedeck://"], tools: ["*"], ...over });

test("idle: with MCP on and no session there is no timer, and the last session to close leaves none", async (t) => {
  const probe = trackTimers(); // before the boot: every timer that the start of MCP makes is seen
  t.after(() => probe.restore());
  const b = await boot({ tls: true });
  t.after(() => b.close());
  await sleep(300);
  assert.equal(probe.active(), 0, "no session: no timer (grants and TLS use folder watches)");
  const open = await boot();
  t.after(() => open.close());
  const c = await open.connect();
  await c.client.listResources();
  assert.ok(probe.active() > 0, "the probe sees a timer while a session is open");
  await c.close();
  await until(() => open.mcp.sessionCount === 0);
  await until(() => probe.active() === 0, 3000); // the watches end their loops
  assert.equal(probe.active(), 0, "the last session is closed: no timer");
});

test("a grant change and a token rotation still revoke sessions through the folder watch", async (t) => {
  const g = grant("a");
  const probe = trackTimers();
  t.after(() => probe.restore());
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const c = await b.connect();
  await c.client.listResources();
  assert.equal(b.mcp.sessionCount, 1);
  const rotated = { ...g, token: "rotated-" + "r".repeat(24) };
  b.setGrants([rotated]);
  await until(() => b.mcp.sessionCount === 0);
  const d = await b.connect({ token: rotated.token });
  await d.client.listResources();
  b.setGrants([{ ...rotated, tools: ["filedeck_nodes"] }]);
  await until(() => b.mcp.sessionCount === 0);
});

test("a token file that cannot be read for a reason that is not transient turns the grant off (fail closed)", async (t) => {
  const g = grant("a");
  const lines: string[] = [];
  const b = await boot({ grants: [g], mcp: { log: (m) => void lines.push(m) } });
  t.after(() => b.close());
  const c = await b.connect();
  await c.client.listResources();
  // a folder in place of the token file: readFile fails with EISDIR
  const file = path.join(b.dir, "token-a");
  fs.rmSync(file);
  fs.mkdirSync(file);
  const list = fs.readFileSync(path.join(b.dir, "grants.json"), "utf8");
  fs.writeFileSync(path.join(b.dir, "grants.json.tmp"), list);
  fs.renameSync(path.join(b.dir, "grants.json.tmp"), path.join(b.dir, "grants.json"));
  await until(() => lines.some((l) => /grant a is off/.test(l)));
  await until(() => b.mcp.sessionCount === 0);
  const res = await fetch(b.url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${g.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
  assert.equal(res.status, 401);
});

test("subscribe: a URI with escapes is canonical before the grant check, and one subscription is stored", async (t) => {
  const g = grant("s", { resources: ["filedeck://nodes/n/status"] });
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const c = await b.connect();
  await c.client.subscribeResource({ uri: "filedeck://nodes/%6E/status" });
  await c.client.subscribeResource({ uri: "filedeck://nodes/n/status" });
  assert.equal(b.mcp.subscriptionCount, 1);
  b.agent.state.watcherRunning = false;
  await until(() => c.updated.length >= 1);
  assert.equal(c.updated[0]!.uri, "filedeck://nodes/n/status");
  await c.client.unsubscribeResource({ uri: "filedeck://nodes/%6E/status" });
  assert.equal(b.mcp.subscriptionCount, 0);
  await assert.rejects(c.client.subscribeResource({ uri: "filedeck://nodes/%6Fther/status" }), /forbidden/);
});

test("filedeck://nodes: the key and the follow set use the nodes of the account, and the revision is stable across reads", async (t) => {
  const two = await twoAgents();
  t.after(() => two.close());
  // the account sees node n only (boot makes it with a grant on n)
  const b = await boot({ auth: true, account: "svc", env: { NODES: two.nodes } });
  t.after(() => b.close());
  const c = await b.connect();
  const first = bodyOf(await c.client.readResource({ uri: nodesUri }));
  assert.deepEqual(first.nodes.map((n: { name: string }) => n.name), ["n"]);
  for (let i = 0; i < 3; i++) assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision, "stable revision");
  await c.client.subscribeResource({ uri: nodesUri });
  assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision, "a follow does not change the revision");
  // a node that the account does not see goes away: no notice, no revision change
  two.m.close();
  await sleep(500);
  assert.equal(c.updated.filter((u) => u.uri === nodesUri).length, 0);
  assert.equal(bodyOf(await c.client.readResource({ uri: nodesUri })).revision, first.revision);
});

test("parallel initialize does not pass the limit of sessions", async (t) => {
  const b = await boot({ mcp: { maxSessions: 3 }, env: { FILEDECK_MCP_SESSIONS_PER_GRANT: "100" } });
  t.after(() => b.close());
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p", version: "1" } } });
  const headers = { authorization: `Bearer ${b.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const rs = await Promise.all(Array.from({ length: 12 }, () => fetch(b.url + "/mcp", { method: "POST", headers, body: init }).then(async (r) => (await r.text(), r.status))));
  assert.equal(rs.filter((s) => s === 200).length, 3);
  assert.equal(rs.filter((s) => s === 503).length, 9);
  assert.equal(b.mcp.sessionCount, 3);
});

test("a subscribe that waits when the client unsubscribes is not stored", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const c = await b.connect();
  b.agent.state.delay.set("/api/jobs", 300);
  const sub = c.client.subscribeResource({ uri: "filedeck://nodes/n/jobs" });
  await sleep(50);
  await c.client.unsubscribeResource({ uri: "filedeck://nodes/n/jobs" });
  await sub;
  assert.equal(b.mcp.subscriptionCount, 0);
});

test("the TLS files are read again on a folder event, with no timer", async (t) => {
  const probe = trackTimers();
  t.after(() => probe.restore());
  const lines: string[] = [];
  const b = await boot({ tls: true, mcp: { log: (m) => void lines.push(m) } });
  t.after(() => b.close());
  const renewed = makeCert(b.dir, "renewed");
  fs.copyFileSync(renewed.cert, b.tls!.cert);
  fs.copyFileSync(renewed.key, b.tls!.key);
  await until(() => lines.some((l) => /TLS certificate was read again/.test(l)));
  assert.equal(probe.active(), 0);
});

test("the list watches run only while an event stream is open", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const headers = { authorization: `Bearer ${b.token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  // a session that is opened by hand and never opens a GET stream
  const res = await fetch(b.url + "/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p", version: "1" } } }) });
  assert.equal(res.status, 200);
  await res.text();
  assert.equal(b.mcp.sessionCount, 1);
  await sleep(600);
  assert.equal(b.agent.state.hits.get("/api/jobs") ?? 0, 0, "no stream, no poll");
});

test("a request that the SDK refuses before the session has an id does not leak a slot", async (t) => {
  const b = await boot();
  t.after(() => b.close());
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p", version: "1" } } });
  const bad = { authorization: `Bearer ${b.token}`, "content-type": "application/json", accept: "application/json" }; // no text/event-stream: 406
  const good = { ...bad, accept: "application/json, text/event-stream" };
  const codes = new Set<number>();
  for (let i = 0; i < 300; i += 25) {
    await Promise.all(Array.from({ length: 25 }, async () => {
      const r = await fetch(b.url + "/mcp", { method: "POST", headers: bad, body: init });
      codes.add(r.status);
      await r.text();
    }));
  }
  assert.deepEqual([...codes], [406]);
  const r = await fetch(b.url + "/mcp", { method: "POST", headers: good, body: init });
  assert.equal(r.status, 200, "the slots of the refused requests were given back");
  await r.text();
  // the same for a bad Content-Type (415)
  const r2 = await fetch(b.url + "/mcp", { method: "POST", headers: { ...good, "content-type": "text/plain" }, body: init });
  assert.ok([400, 415].includes(r2.status));
});

const listFile = (dir: string, tokenFile: string, extra = {}) => {
  const file = path.join(dir, "grants.json");
  fs.writeFileSync(file + ".tmp", JSON.stringify([{ id: "a", tokenFile, resources: ["filedeck://"], tools: ["*"], ...extra }]));
  fs.renameSync(file + ".tmp", file);
  return file;
};
const TOKEN = (n: string) => `${n}-token-` + n.repeat(24);

test("a replaced folder, a nested key path rotated twice and a watch that could not be set: a rotated or removed token is refused on the next request", async (t) => {
  const { GrantStore } = await import("../src/mcp/grants.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-grants-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. the folder of the files is replaced (a new folder takes the place of the old one)
  const dir = path.join(root, "one");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "token"), TOKEN("a"));
  const store = new GrantStore({ file: listFile(dir, path.join(dir, "token")), log: () => undefined });
  await store.reload();
  store.start();
  t.after(() => store.stop());
  assert.ok(store.match(TOKEN("a")));
  fs.renameSync(dir, dir + ".old");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "token"), TOKEN("b"));
  listFile(dir, path.join(dir, "token"));
  await store.refresh();
  assert.equal(store.match(TOKEN("a")), undefined, "the old token is refused");
  assert.ok(store.match(TOKEN("b")), "the new token works");
  await store.refresh();
  assert.equal(store.watching, true, "the folder is watched again");

  // 2. a nested key path, as the kubelet makes it: <dir>/sub/token is <dir>/..data/sub/token, and `..data` is swapped
  const kdir = path.join(root, "kube");
  fs.mkdirSync(kdir);
  const publish = (version: string, token: string) => {
    const real = path.join(kdir, `..${version}`);
    fs.mkdirSync(path.join(real, "sub"), { recursive: true });
    fs.writeFileSync(path.join(real, "sub", "token"), token);
    fs.symlinkSync(`..${version}`, path.join(kdir, "..data.tmp"));
    fs.renameSync(path.join(kdir, "..data.tmp"), path.join(kdir, "..data"));
    if (!fs.existsSync(path.join(kdir, "sub"))) fs.symlinkSync(path.join("..data", "sub"), path.join(kdir, "sub"));
    // like the kubelet: the version folder before this one is deleted
    for (const old of fs.readdirSync(kdir)) if (/^\.\.v\d+$/.test(old) && old !== `..${version}`) fs.rmSync(path.join(kdir, old), { recursive: true, force: true });
  };
  publish("v1", TOKEN("c"));
  const kstore = new GrantStore({ file: listFile(kdir, path.join(kdir, "sub", "token")), log: () => undefined });
  await kstore.reload();
  kstore.start();
  t.after(() => kstore.stop());
  assert.ok(kstore.match(TOKEN("c")));
  for (const [v, tok] of [["v2", TOKEN("d")], ["v3", TOKEN("e")]] as const) {
    publish(v, tok);
    await kstore.refresh();
    await until(() => !!kstore.match(tok));
    assert.equal(kstore.match(tok)?.id, "a", `${v}: the rotated token works`);
  }
  assert.equal(kstore.match(TOKEN("c")), undefined);
  assert.equal(kstore.match(TOKEN("d")), undefined, "the token before the last one is refused");

  // 3. a watch that cannot be set at start (the folder of a token file is missing): the files are read on demand
  const late = path.join(root, "late");
  const gfile = listFile(root, path.join(late, "token"));
  const lstore = new GrantStore({ file: gfile, log: () => undefined });
  await lstore.reload();
  lstore.start();
  t.after(() => lstore.stop());
  assert.equal(lstore.match(TOKEN("f")), undefined);
  assert.equal(lstore.watching, false);
  fs.mkdirSync(late);
  fs.writeFileSync(path.join(late, "token"), TOKEN("f"));
  await lstore.refresh();
  assert.ok(lstore.match(TOKEN("f")), "the grant is on once the folder exists");
  fs.rmSync(path.join(late, "token"));
  fs.rmSync(late, { recursive: true });
  await lstore.refresh();
  assert.equal(lstore.match(TOKEN("f")), undefined, "a removed token is refused on the next request");
});

test("a request mends a dead watch of the hub's token folder: a nested key path is rotated with no rename of the grants folder", async (t) => {
  const g = grant("a");
  const b = await boot({ grants: [g] });
  t.after(() => b.close());
  const kdir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-kube-"));
  t.after(() => fs.rmSync(kdir, { recursive: true, force: true }));
  const publish = (version: string, token: string) => {
    const real = path.join(kdir, `..${version}`);
    fs.mkdirSync(path.join(real, "sub"), { recursive: true });
    fs.writeFileSync(path.join(real, "sub", "token"), token);
    fs.symlinkSync(`..${version}`, path.join(kdir, "..data.tmp"));
    fs.renameSync(path.join(kdir, "..data.tmp"), path.join(kdir, "..data"));
    if (!fs.existsSync(path.join(kdir, "sub"))) fs.symlinkSync(path.join("..data", "sub"), path.join(kdir, "sub"));
    for (const old of fs.readdirSync(kdir)) if (/^\.\.v\d+$/.test(old) && old !== `..${version}`) fs.rmSync(path.join(kdir, old), { recursive: true, force: true });
  };
  const headers = (tok: string) => ({ authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" });
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "p", version: "1" } } });
  const status = async (tok: string) => {
    const r = await fetch(b.url + "/mcp", { method: "POST", headers: headers(tok), body: init });
    await r.text();
    return r.status;
  };
  publish("v1", TOKEN("x"));
  listFile(b.dir, path.join(kdir, "sub", "token")); // the grants folder is not renamed
  await until(() => b.mcp.sessionCount === 0 && true);
  for (let i = 0; i < 100 && (await status(TOKEN("x"))) !== 200; i++) await sleep(20); // the event of the grants folder reads the new list
  assert.equal(await status(TOKEN("x")), 200);
  for (const [v, tok] of [["v2", TOKEN("y")], ["v3", TOKEN("z")]] as const) {
    publish(v, tok); // the old version folder is gone, as the kubelet leaves it
    assert.equal(await status(tok), 200, `${v}: the rotated token works at the next request`);
  }
  assert.equal(await status(TOKEN("y")), 401, "the token before the last one is refused");
});

test("a transient read error keeps the old token only until the next request, and only for the same token file", async (t) => {
  const { GrantStore } = await import("../src/mcp/grants.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-keep-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "token");
  fs.writeFileSync(file, TOKEN("k"));
  const gfile = listFile(root, file);
  let value = TOKEN("k");
  let fail = false;
  const read = async (f: string) => {
    if (f === file) {
      if (fail) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      return value;
    }
    return fs.readFileSync(f, "utf8");
  };
  const store = new GrantStore({ file: gfile, read, log: () => undefined });
  await store.reload();
  store.start();
  t.after(() => store.stop());
  await store.refresh();
  assert.ok(store.match(TOKEN("k")));
  // the read fails now and the token changed behind it
  value = TOKEN("m");
  fail = true;
  await store.reload();
  assert.ok(store.match(TOKEN("k")), "the old token is kept on EIO");
  assert.equal(store.watching, false, "a kept token makes the next request read again");
  fail = false;
  await store.refresh();
  assert.ok(store.match(TOKEN("m")), "the next request reads the new token");
  assert.equal(store.match(TOKEN("k")), undefined);
  assert.equal(store.watching, true);
  // a changed token file path never keeps the old token
  const other = path.join(root, "other");
  fs.writeFileSync(other, TOKEN("n"));
  fail = true;
  listFile(root, other);
  const read2 = store as unknown as { o: { read: (f: string) => Promise<string> } };
  read2.o.read = async (f) => {
    if (f === other) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    return fs.readFileSync(f, "utf8");
  };
  await store.reload();
  assert.equal(store.match(TOKEN("m")), undefined, "another path does not keep the old token");
  assert.equal(store.grants.length, 0);
});

test("refresh joins one read: parallel requests start one reload, and a revocation is announced once", async (t) => {
  const { GrantStore } = await import("../src/mcp/grants.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-one-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const missing = path.join(root, "missing"); // its folder does not exist: the watch cannot be set, so every request wants a read
  const reads: string[] = [];
  const read = async (f: string) => {
    reads.push(f);
    await sleep(30);
    if (f === path.join(missing, "token")) return fs.readFileSync(f, "utf8");
    return fs.readFileSync(f, "utf8");
  };
  const gfile = listFile(root, path.join(missing, "token"));
  const store = new GrantStore({ file: gfile, read, log: () => undefined });
  await store.reload();
  store.start();
  t.after(() => store.stop());
  await until(() => reads.length >= 1);
  await sleep(100);
  reads.length = 0;
  assert.equal(store.watching, false);
  await Promise.all(Array.from({ length: 20 }, () => store.refresh()));
  assert.ok(reads.filter((f) => f === gfile).length <= 1, `one read of the grants file, not ${reads.filter((f) => f === gfile).length}`);

  // a revocation seen by several requests at once is announced once
  fs.mkdirSync(missing);
  fs.writeFileSync(path.join(missing, "token"), TOKEN("p"));
  await store.refresh();
  assert.ok(store.match(TOKEN("p")));
  const revoked: string[][] = [];
  store.onRevoked((ids) => void revoked.push(ids));
  fs.rmSync(missing, { recursive: true });
  await Promise.all(Array.from({ length: 10 }, () => store.refresh()));
  await sleep(100);
  assert.equal(revoked.length, 1);
});

test("a new TLS connection mends a dead watch of the certificate folder, with no request", async (t) => {
  const lines: string[] = [];
  const b = await boot({ tls: true, mcp: { log: (m) => void lines.push(m) } });
  t.after(() => b.close());
  fs.renameSync(b.dir, b.dir + ".old");
  t.after(() => fs.rmSync(b.dir + ".old", { recursive: true, force: true }));
  fs.mkdirSync(b.dir);
  const renewed = makeCert(b.dir, "renewed");
  fs.copyFileSync(renewed.cert, b.tls!.cert);
  fs.copyFileSync(renewed.key, b.tls!.key);
  const { connect } = await import("node:tls");
  const port = Number(new URL(b.url).port);
  await new Promise<void>((res) => {
    const sock = connect({ host: "127.0.0.1", port, rejectUnauthorized: false }, () => {
      sock.destroy();
      res();
    });
    sock.on("error", () => res());
  });
  await until(() => lines.some((l) => /TLS certificate was read again/.test(l)), 3000);
});

test("a `..data` link swap in a mounted folder revokes the old token", async (t) => {
  const { GrantStore } = await import("../src/mcp/grants.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mk = (v: string, tok: string) => {
    fs.mkdirSync(path.join(root, `..${v}`));
    fs.writeFileSync(path.join(root, `..${v}`, "token"), tok);
    fs.symlinkSync(`..${v}`, path.join(root, "..data.tmp"));
    fs.renameSync(path.join(root, "..data.tmp"), path.join(root, "..data"));
  };
  mk("1", TOKEN("g"));
  if (!fs.existsSync(path.join(root, "token"))) fs.symlinkSync(path.join("..data", "token"), path.join(root, "token"));
  const store = new GrantStore({ file: listFile(root, path.join(root, "token")), log: () => undefined });
  await store.reload();
  const revoked: string[][] = [];
  store.onRevoked((ids) => void revoked.push(ids));
  store.start();
  t.after(() => store.stop());
  mk("2", TOKEN("h"));
  await until(() => revoked.length > 0); // the event of the folder, not a request, did it
  assert.equal(store.match(TOKEN("g")), undefined);
  assert.ok(store.match(TOKEN("h")));
});

test("a refresh never joins a read that started before the change: it makes one more read", async (t) => {
  const { GrantStore } = await import("../src/mcp/grants.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-late-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "one");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "token"), TOKEN("a"));
  const file = listFile(dir, path.join(dir, "token"));
  // the read of the token file that the start makes is held until the folder was replaced: it ends with the old token
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let hold = false;
  const store = new GrantStore({
    file,
    log: () => undefined,
    read: async (f) => {
      const text = fs.readFileSync(f, "utf8");
      if (hold && f.endsWith("token")) {
        hold = false;
        await held;
      }
      return text;
    },
  });
  await store.reload();
  hold = true;
  store.start(); // the read that it starts is held, with the old token
  await until(() => !hold);
  fs.renameSync(dir, dir + ".old");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "token"), TOKEN("b"));
  listFile(dir, path.join(dir, "token"));
  const done = store.refresh();
  release();
  await done;
  t.after(() => store.stop());
  assert.equal(store.match(TOKEN("a")), undefined, "the old token is refused");
  assert.ok(store.match(TOKEN("b")), "the new token works");
});
