import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHub } from "./hub-fixture.ts";
import { loadConfig } from "../src/config.ts";
import { hashPassword } from "../src/auth/store.ts";
import { SourceGrants } from "../src/auth/source-grants.ts";
import { ObjectStoreBackend } from "../src/sources/objectstore.ts";
import { MAX_LIST } from "../src/fsops.ts";
import type { SystemAuth } from "../src/auth/routes.ts";
import { startObjectStore, type FixtureStore } from "./objectstore-server.ts";

/**
 * An object store through the hub, as the web app and the API clients meet it: listed under the sources, buckets as the top folders,
 * ranged reads, no change of any kind, a grant for every account that is not an administrator, and no credential anywhere.
 */

const KEY = "AKIAHUBSTORE00001";
const SECRET = "hub-store-secret-access-value-7";
const TOKEN = "hub-store-session-token-value-7";
const WRONG = "hub-store-WRONG-secret-value-7";
const PW = "a-long-password-1";
const T = "agent-secret-objectstore";
const READ_ONLY = "object stores are read only";
const NO_ACCESS = "no access to this machine";
const payload = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 31) & 255));
const buckets = {
  "tenant.media": { "readme.txt": "hello world", "photos/2026/11/a.bin": payload, "photos/2026/11/b c.txt": "bc", "photos/x_y.txt": "xy" },
  my_bucket: { "k.txt": "k" },
};
const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };

let tmp = "";
let store: FixtureStore;
const hubs: { close(): Promise<void> }[] = [];
const closers: (() => Promise<void>)[] = [];

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-objstore-")));
  fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>t</title>");
  store = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets });
});
after(async () => {
  for (const h of hubs) await h.close().catch(() => undefined);
  for (const c of closers) await c().catch(() => undefined);
  await store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Everything the server writes to the console (its only log channel, the audit lines included) while `fn` runs. */
async function captured<T>(fn: () => Promise<T>): Promise<{ value: T; log: string }> {
  const lines: string[] = [];
  const keep = (a: unknown[]) => void lines.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x) + String((x as Error)?.stack ?? ""))).join(" "));
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  console.log = console.info = console.warn = console.error = console.debug = (...a: unknown[]) => keep(a);
  try {
    return { value: await fn(), log: lines.join("\n") };
  } finally {
    Object.assign(console, { log: saved.log, info: saved.info, warn: saved.warn, error: saved.error, debug: saved.debug });
  }
}

type Hub = ReturnType<typeof createHub>;
async function send(h: Hub, method: string, p: string, o: { cookie?: string; headers?: Record<string, string>; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = { ...(o.cookie ? { cookie: o.cookie } : {}), ...(o.headers ?? {}) };
  let payload: string | undefined = o.raw;
  if (o.body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(o.body);
  }
  const r = await h.request("https://localhost" + p, { method, headers, ...(payload === undefined ? {} : { body: payload }) }, peer as never);
  return r;
}
const json = async (r: Response) => JSON.parse(await r.text()) as any; // eslint-disable-line @typescript-eslint/no-explicit-any

let n = 0;
/** A hub that reads its object stores from the chart's shape: FILEDECK_SOURCES plus a Secret directory (sign-in off). */
function plainHub(withBad = false) {
  n++;
  const secrets = path.join(tmp, `secrets-${n}`);
  for (const [name, c] of [
    ["hoard", { accessKeyId: KEY, secretAccessKey: SECRET, token: TOKEN, region: "auto" }],
    ["bad", { accessKeyId: KEY, secretAccessKey: WRONG }],
  ] as const) {
    fs.mkdirSync(path.join(secrets, name), { recursive: true });
    for (const [f, v] of Object.entries(c)) fs.writeFileSync(path.join(secrets, name, f), v + "\n");
  }
  const h = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_STATIC: tmp,
      NODES: "",
      FILEDECK_SOURCES: JSON.stringify([
        { name: "hoard", type: "objectstore", host: store.endpoint, secretRef: "filedeck-s3", options: { region: "auto" } },
        ...(withBad ? [{ name: "bad", type: "objectstore", host: store.endpoint, secretRef: "filedeck-s3-bad" }] : []),
      ]),
      FILEDECK_SOURCE_SECRETS: secrets,
      FILEDECK_DIFF_DIR: path.join(tmp, `diff-${n}`),
      FILEDECK_VAULT_FILE: path.join(tmp, `vault-${n}.db`),
      FILEDECK_JOBS_FILE: path.join(tmp, `jobs-${n}.db`),
    } as never),
  );
  hubs.push(h);
  return h;
}

test("hub: an object store is a source, buckets are the top folders, prefixes are folders, files carry size and time", async () => {
  const h = plainHub(true);
  const nodes = await json(await send(h, "GET", "/api/nodes"));
  assert.deepEqual(nodes.sources.map((s: { name: string; type: string; online: boolean; readOnly?: boolean }) => [s.name, s.type, s.online, s.readOnly]), [["hoard", "objectstore", true, true], ["bad", "objectstore", false, true]]);
  const top = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/"));
  assert.deepEqual(top.entries.map((e: { name: string; type: string; path: string }) => [e.name, e.type, e.path]).sort(), [["my_bucket", "dir", "/my_bucket"], ["tenant", "dir", "/tenant"]]);
  const photos = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/tenant/media/photos/2026/11"));
  assert.deepEqual(photos.entries.map((e: { name: string; size: number }) => [e.name, e.size]).sort(), [["a.bin", 5000], ["b c.txt", 2]]);
  assert.ok(photos.entries.every((e: { mtime: number }) => e.mtime > 0));
  assert.equal(photos.truncated, false);
  const mid = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/tenant/media/photos"));
  assert.deepEqual(mid.entries.map((e: { name: string; type: string; mtime: number | null }) => [e.name, e.type, e.mtime]).sort(), [["2026", "dir", null], ["x_y.txt", "file", mid.entries.find((e: { name: string }) => e.name === "x_y.txt").mtime]]);
  assert.equal((await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/nope")).status, 404);
  assert.equal((await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/tenant/media/nope")).status, 404);
  const st = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/stat?path=/tenant/media/readme.txt"));
  assert.equal(st.size, 11);
});

test("hub: previews and downloads stream through the hub with Range, 206 and 416", async () => {
  const h = plainHub();
  const from = store.requests.length;
  const url = "/api/nodes/hoard/api/fs/read?path=/tenant/media/photos/2026/11/a.bin";
  const part = await send(h, "GET", url, { headers: { range: "bytes=10-19" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 10-19/5000");
  assert.equal(part.headers.get("content-length"), "10");
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(payload.subarray(10, 20)));
  const tail = await send(h, "GET", url, { headers: { range: "bytes=4990-" } });
  assert.equal(tail.status, 206);
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(payload.subarray(4990)));
  const bad = await send(h, "GET", url, { headers: { range: "bytes=9000-9999" } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get("content-range"), "bytes */5000");
  const whole = await send(h, "GET", "/api/nodes/hoard/api/fs/download?path=/tenant/media/photos/2026/11/a.bin");
  assert.equal(whole.status, 200);
  assert.match(whole.headers.get("content-disposition") ?? "", /^attachment; filename="a\.bin"/);
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(payload));
  const head = await send(h, "HEAD", url);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "5000");
  // text goes through the same path; the size comes from HeadObject, the bytes from a ranged GetObject
  const text = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/text?path=/tenant/media/readme.txt"));
  assert.equal(text.content, "hello world");
  assert.ok(store.requests.some((r) => r.method === "HEAD" && r.path.endsWith("/a.bin")));
  assert.ok(store.requests.some((r) => r.range === "bytes=10-19"));
  // no public URL: the hub answers with the bytes itself, never a redirect to the store
  assert.equal(whole.headers.get("location"), null);
  assert.ok(store.requests.slice(from).every((r) => r.verified));
});

test("hub: nothing can be changed, for anyone, through any route", async () => {
  const h = plainHub();
  const before = store.requests.length;
  const calls = [
    send(h, "PUT", "/api/nodes/hoard/api/fs/upload?dir=/tenant/media&name=up.txt", { raw: "data" }),
    send(h, "PUT", "/api/nodes/hoard/api/fs/write?path=/tenant/media/readme.txt&create=1", { raw: "data" }),
    send(h, "POST", "/api/nodes/hoard/api/fs/mkdir", { body: { path: "/tenant/media/new" } }),
    send(h, "POST", "/api/nodes/hoard/api/fs/delete", { body: { paths: ["/tenant/media/readme.txt"] } }),
    send(h, "POST", "/api/nodes/hoard/api/fs/rename", { body: { from: "/tenant/media/readme.txt", to: "/tenant/media/r2.txt" } }),
    send(h, "POST", "/api/nodes/hoard/api/fs/move", { body: { from: ["/tenant/media/readme.txt"], toDir: "/my_bucket" } }),
    send(h, "POST", "/api/nodes/hoard/api/fs/copy", { body: { from: ["/tenant/media/readme.txt"], toDir: "/my_bucket" } }),
    send(h, "POST", "/api/nodes/hoard/api/fs/trash", { body: { paths: ["/tenant/media/readme.txt"] } }),
  ];
  for (const r of await Promise.all(calls)) {
    assert.equal(r.status, 403, await r.clone().text());
    assert.deepEqual(await json(r), { error: READ_ONLY });
  }
  assert.equal(store.requests.slice(before).filter((r) => r.method !== "GET" && r.method !== "HEAD").length, 0, "a change reached the store");
  // a copy or a move INTO the store is refused when the job is made, with sign-in off too; a copy out is a read
  const before2 = store.requests.length;
  for (const body of [
    { op: "copy", items: [{ node: "hoard", path: "/tenant/media/readme.txt" }], dst: { node: "hoard", dir: "/my_bucket" }, conflict: "skip" },
    { op: "move", items: [{ node: "hoard", path: "/tenant/media/readme.txt" }], dst: { node: "hoard", dir: "/my_bucket" }, conflict: "skip" },
    { op: "sync", steps: [{ kind: "mkdir", node: "hoard", path: "/my_bucket/x" }] },
    { op: "sync", steps: [{ kind: "copy", src: { node: "hoard", path: "/tenant/media/readme.txt" }, dst: { node: "hoard", dir: "/my_bucket" } }] },
  ]) {
    const r = await send(h, "POST", "/api/ops/jobs", { body });
    assert.equal(r.status, 403, JSON.stringify(body));
  }
  for (const body of [{ src: { node: "hoard", path: "/tenant/media/readme.txt" }, dst: { node: "hoard", dir: "/my_bucket" } }, { op: "move", src: { node: "hoard", path: "/tenant/media/readme.txt" }, dst: { node: "hoard", dir: "/my_bucket" } }]) {
    const r = await send(h, "POST", "/api/transfer", { body });
    assert.equal(r.status, 403, await r.clone().text());
  }
  assert.equal(store.requests.length, before2, "nothing was read from the store for a job that is refused");
  // a move out of the store is refused before anything is copied
  const mv = await send(h, "POST", "/api/ops/jobs", { body: { op: "move", items: [{ node: "hoard", path: "/tenant/media/readme.txt" }], dst: { node: "hoard", dir: "/my_bucket" }, conflict: "skip" } });
  assert.equal(mv.status, 403, await mv.clone().text());
});

test("hub: no credential reaches a log line, an answer or a listing, also when calls fail or are slowed", async () => {
  const slow = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, slowDown: 2 });
  closers.push(() => slow.close());
  const secrets = path.join(tmp, "secrets-slow");
  fs.mkdirSync(path.join(secrets, "slow"), { recursive: true });
  for (const [f, v] of Object.entries({ accessKeyId: KEY, secretAccessKey: SECRET, token: TOKEN })) fs.writeFileSync(path.join(secrets, "slow", f), v);
  const h = plainHub(true);
  const h2 = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_STATIC: tmp,
      NODES: "",
      FILEDECK_SOURCES: JSON.stringify([{ name: "slow", type: "objectstore", host: slow.endpoint, secretRef: "s" }]),
      FILEDECK_SOURCE_SECRETS: secrets,
      FILEDECK_DIFF_DIR: path.join(tmp, "diff-slow"),
      FILEDECK_VAULT_FILE: path.join(tmp, "vault-slow.db"),
      FILEDECK_JOBS_FILE: path.join(tmp, "jobs-slow.db"),
    } as never),
  );
  hubs.push(h2);
  const out = await captured(async () => {
    const texts: string[] = [];
    const get = async (hub: Hub, p: string, init: { headers?: Record<string, string> } = {}) => texts.push(await (await send(hub, "GET", p, init)).text());
    await get(h, "/api/nodes");
    await get(h, "/api/nodes/bad/api/fs/list?path=/"); // wrong secret: SignatureDoesNotMatch
    await get(h, "/api/nodes/hoard/api/fs/list?path=/");
    await get(h, "/api/nodes/hoard/api/fs/list?path=/missing_bucket");
    await get(h, "/api/nodes/hoard/api/fs/read?path=/tenant/media/photos/2026/11/a.bin", { headers: { range: "bytes=9000-" } });
    await get(h, "/api/nodes/hoard/api/fs/read?path=/tenant/media/absent");
    await get(h2, "/api/nodes/slow/api/fs/list?path=/"); // two 503 SlowDown answers, then served
    await get(h, "/api/nodes/hoard/api/fs/hash?path=/tenant/media/readme.txt");
    texts.push(await (await send(h, "PUT", "/api/nodes/hoard/api/fs/upload?dir=/tenant/media&name=x.txt", { raw: "x" })).text()); // refused, and audited
    return texts;
  });
  assert.ok(slow.slowed >= 2);
  assert.match(out.log, /"audit":true/, "the capture saw no server log line, so it proves nothing");
  const everything = out.log + "\n" + out.value.join("\n");
  for (const secret of [KEY, SECRET, TOKEN, WRONG]) assert.equal(everything.includes(secret), false, `a credential appears in the output`);
  // the signature and the Authorization header are not logged either
  assert.equal(/AWS4-HMAC-SHA256|Signature=/.test(everything), false);
  assert.match(out.value[1]!, /authentication failed/);
});

/* ---- sign-in on: an account needs a grant for the store; administrators see it without one ---- */

const system: SystemAuth = {
  password: async (name, pw) => ["sadmin", "alice"].includes(name) && pw === PW,
  key: async () => false,
};
let wn = 0;
function authWorld() {
  wn++;
  const backend = new ObjectStoreBackend({ name: "hoard", type: "objectstore", host: store.endpoint, root: "/" }, async () => ({ accessKeyId: KEY, secretAccessKey: SECRET }));
  const h = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_AUTH: "on",
      FILEDECK_AGENT_TOKEN: T,
      FILEDECK_STATIC: tmp,
      NODES: "",
      FILEDECK_ADMINS: "sadmin",
      FILEDECK_AUTH_FILE: path.join(tmp, `auth-${wn}.db`),
      FILEDECK_DIFF_DIR: path.join(tmp, `adiff-${wn}`),
      FILEDECK_VAULT_FILE: path.join(tmp, `avault-${wn}.db`),
      FILEDECK_JOBS_FILE: path.join(tmp, `ajobs-${wn}.db`),
    } as never),
    { hoard: backend },
    () => {},
    { system, streamCheckMs: 60_000 },
  );
  hubs.push(h);
  const accounts = h.auth!.accounts;
  for (const name of ["guest", "reader", "writer"]) accounts.create({ name, passwordHash: hashPassword(PW), admin: false, nodes: {} });
  accounts.create({ name: "vadmin", passwordHash: hashPassword(PW), admin: true, nodes: {} });
  const grants = new SourceGrants(h.auth!.db);
  grants.setForAccount("virt", "reader", { hoard: { write: false } });
  grants.setForAccount("virt", "writer", { hoard: { write: true } });
  return h;
}
async function signIn(h: Hub, name: string): Promise<string> {
  const r = await h.request("https://localhost/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, password: PW }) }, peer as never);
  assert.equal(r.status, 200, `sign-in of ${name}`);
  return (r.headers.get("set-cookie") ?? "").split(";")[0]!;
}

test("access: an account without a grant gets no store and no content; a grant or an administrator opens it, read only for all", async () => {
  const h = authWorld();
  const guest = await signIn(h, "guest");
  const seen = await send(h, "GET", "/api/nodes", { cookie: guest });
  assert.deepEqual((await json(seen)).sources, []);
  const startRequests = store.requests.length;
  for (const p of ["/api/nodes/hoard/api/fs/list?path=/", "/api/nodes/hoard/api/fs/list?path=/tenant/media", "/api/nodes/hoard/api/fs/read?path=/tenant/media/readme.txt", "/api/nodes/hoard/api/fs/stat?path=/tenant/media/readme.txt"]) {
    const r = await send(h, "GET", p, { cookie: guest });
    const text = await r.text();
    assert.equal(r.status, 403, p);
    assert.deepEqual(JSON.parse(text), { error: NO_ACCESS });
    assert.equal(text.includes("tenant") || text.includes("hello"), false, "the store's content reached an account without a grant");
  }
  // a change asked by an account without a grant is "No access", not the store's "read only": it learns nothing about the store
  for (const [m, p2, body] of [["POST", "/api/nodes/hoard/api/fs/mkdir", { path: "/tenant/media/x" }], ["POST", "/api/nodes/hoard/api/fs/delete", { paths: ["/tenant/media/readme.txt"] }]] as const) {
    const r = await send(h, m, p2, { cookie: guest, body });
    assert.equal(r.status, 403);
    assert.deepEqual(await json(r), { error: NO_ACCESS });
  }
  const up = await send(h, "PUT", "/api/nodes/hoard/api/fs/upload?dir=/tenant/media&name=x.txt", { cookie: guest, raw: "x" });
  assert.deepEqual(await json(up), { error: NO_ACCESS });
  assert.equal(store.requests.length, startRequests, "the store was not even asked for an account without a grant");
  for (const who of ["reader", "writer", "sadmin", "vadmin"]) {
    const cookie = await signIn(h, who);
    const srcs = (await json(await send(h, "GET", "/api/nodes", { cookie }))).sources as { name: string; type: string; readOnly?: boolean }[];
    assert.deepEqual(srcs.map((s) => [s.name, s.type, s.readOnly]), [["hoard", "objectstore", true]], who);
    const top = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/", { cookie }));
    assert.deepEqual(top.entries.map((e: { name: string }) => e.name).sort(), ["my_bucket", "tenant"], who);
    const mk = await send(h, "POST", "/api/nodes/hoard/api/fs/mkdir", { cookie, body: { path: "/tenant/media/x" } });
    assert.equal(mk.status, 403, who);
    assert.match((await json(mk)).error, /read.only|read only/, who);
  }
});

test("hub: a tenant hidden by policy is a locked entry, its 403 is not an authentication failure and the store stays online", async () => {
  const s = await startObjectStore({
    accessKeyId: KEY,
    secretAccessKey: SECRET,
    policyTenants: ["platform-backups"],
    buckets: { "platform-backups.db": { "base.tar": "secret" }, "tenant.media": { "readme.txt": "hello" } },
  });
  closers.push(() => s.close());
  const secrets = path.join(tmp, "secrets-policy");
  fs.mkdirSync(path.join(secrets, "hoard"), { recursive: true });
  fs.writeFileSync(path.join(secrets, "hoard", "accessKeyId"), KEY);
  fs.writeFileSync(path.join(secrets, "hoard", "secretAccessKey"), SECRET);
  const h = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_STATIC: tmp,
      NODES: "",
      FILEDECK_SOURCES: JSON.stringify([{ name: "hoard", type: "objectstore", host: s.endpoint, secretRef: "s" }]),
      FILEDECK_SOURCE_SECRETS: secrets,
      FILEDECK_DIFF_DIR: path.join(tmp, "diff-policy"),
      FILEDECK_VAULT_FILE: path.join(tmp, "vault-policy.db"),
      FILEDECK_JOBS_FILE: path.join(tmp, "jobs-policy.db"),
    } as never),
  );
  hubs.push(h);
  const top = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/"));
  assert.deepEqual(top.entries.map((e: { name: string; locked?: string }) => [e.name, e.locked ?? null]), [["platform-backups", "policy"], ["tenant", null]]);
  const buckets = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/platform-backups"));
  assert.deepEqual(buckets.entries.map((e: { name: string; path: string; locked?: string }) => [e.name, e.path, e.locked]), [["db", "/platform-backups/db", "policy"]]);
  for (const p of ["/api/nodes/hoard/api/fs/list?path=/platform-backups/db", "/api/nodes/hoard/api/fs/read?path=/platform-backups/db/base.tar", "/api/nodes/hoard/api/fs/stat?path=/platform-backups/db/base.tar"]) {
    const r = await send(h, "GET", p);
    const text = await r.text();
    assert.equal(r.status, 403, p);
    assert.deepEqual(JSON.parse(text), { error: "hidden by policy (read_all_exclude_tenants)" });
    assert.equal(text.includes("secret"), false);
  }
  // the source stays healthy, with the answers cached and not
  for (let i = 0; i < 2; i++) {
    const nodes = await json(await send(h, "GET", "/api/nodes"));
    assert.deepEqual(nodes.sources.map((x: { name: string; online: boolean; offlineReason?: string }) => [x.name, x.online, x.offlineReason ?? null]), [["hoard", true, null]]);
  }
  assert.equal((await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/tenant/media")).status, 200);
});

test("hub: a listing the backend cut at the limit reaches the web app as truncated, with MAX_LIST entries", async () => {
  const keys: Record<string, string> = {};
  for (let i = 0; i < MAX_LIST + 3000; i++) keys[`big/f${String(i).padStart(6, "0")}`] = "";
  const s = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets: { b: keys }, cutRows: 1000 });
  closers.push(() => s.close());
  const secrets = path.join(tmp, "secrets-big");
  fs.mkdirSync(path.join(secrets, "hoard"), { recursive: true });
  fs.writeFileSync(path.join(secrets, "hoard", "accessKeyId"), KEY);
  fs.writeFileSync(path.join(secrets, "hoard", "secretAccessKey"), SECRET);
  const h = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_STATIC: tmp,
      NODES: "",
      FILEDECK_SOURCES: JSON.stringify([{ name: "hoard", type: "objectstore", host: s.endpoint, secretRef: "s" }]),
      FILEDECK_SOURCE_SECRETS: secrets,
      FILEDECK_DIFF_DIR: path.join(tmp, "diff-big"),
      FILEDECK_VAULT_FILE: path.join(tmp, "vault-big.db"),
      FILEDECK_JOBS_FILE: path.join(tmp, "jobs-big.db"),
    } as never),
  );
  hubs.push(h);
  const r = await json(await send(h, "GET", "/api/nodes/hoard/api/fs/list?path=/b/big"));
  assert.equal(r.entries.length, MAX_LIST);
  assert.equal(r.truncated, true);
});
