import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ObjectStoreBackend, PLAIN_SUFFIX, withIdleWatchdog, POLICY_TEXT, isPolicyError, isSlowDown, retryAfterMs, splitBucket, storeError, type RetryPolicy } from "../src/sources/objectstore.ts";
import { FsError, MAX_LIST } from "../src/fsops.ts";
import { parseSources, buildSources } from "../src/sources/registry.ts";
import { startObjectStore, type FixtureStore } from "./objectstore-server.ts";
import { Readable } from "node:stream";

const KEY = "AKIAOBJSTORE0001";
const SECRET = "objstore-secret-access-value-0001";
const TOKEN = "objstore-session-token-0001";
const LONG = "t".repeat(60) + "." + "b".repeat(66); // 127 characters

const payload = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 13) & 255));
const buckets: Record<string, Record<string, string | Buffer>> = {
  "tenant.media": {
    "readme.txt": "hello",
    "photos/2026/11/a.jpg": payload,
    "photos/2026/11/b b.jpg": "bb",
    "photos/2026/12/c+d.png": "cd",
    "photos/top.jpg": "top",
    "notes/ü ñ 日本語.txt": "unicode",
    "notes/100%.txt": "percent",
    "deep/1/2/3/4/5/6/7/8/leaf.bin": payload,
    "folder-marker/": "",
    "folder-marker/inside.txt": "in",
  },
  "tenant.docs": { "a.txt": "a" },
  "two.dots.here": { "x.txt": "x" },
  with_under_score: { "x.txt": "x" },
  [LONG]: { "k.txt": "k" },
  empty: {},
};
const creds = async () => ({ accessKeyId: KEY, secretAccessKey: SECRET });
const fast = { baseMs: 1, maxMs: 4, sleep: async () => undefined };

let store: FixtureStore;
const make = (cfg: Partial<{ creds: () => Promise<Record<string, string>>; host: string; options: Record<string, unknown> }> = {}, retry: Partial<RetryPolicy> & { idleMs?: number; bodyIdleMs?: number; deadlineMs?: number } = fast) =>
  new ObjectStoreBackend({ name: "hoard", type: "objectstore", host: cfg.host ?? store.endpoint, root: "/", options: cfg.options ?? { region: "auto" } }, cfg.creds ?? creds, retry);

before(async () => {
  store = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets });
});
after(async () => {
  await store.close();
});

test("objectstore: ListBuckets shows the tenant buckets, names are not checked as DNS names", async () => {
  const b = make();
  try {
    const root = await b.list("/");
    // buckets are grouped by tenant: a name with a single dot is <tenant>.<bucket>; any other name stays a bucket of its own at the top
    assert.deepEqual(root.map((e) => e.name).sort(), ["empty", "t".repeat(60), "tenant", "two.dots.here", "with_under_score"].sort());
    assert.deepEqual((await b.list("/tenant")).map((e) => e.name).sort(), ["docs", "media"]);
    assert.deepEqual((await b.list("/two.dots.here")).map((e) => e.name), ["x.txt"]);
    assert.equal((await b.stat("/tenant"))?.type, "dir");
    assert.equal((await b.stat("/tenant/media"))?.type, "dir");
    assert.equal(await b.stat("/tenant/none"), null);
    assert.equal(await b.stat("/tenant.media"), null, "the store's own <tenant>.<bucket> name is not a path");
    await assert.rejects(() => b.list("/tenant/none"), (e: FsError) => e.status === 404);
    assert.ok(root.every((e) => e.type === "dir" && e.size === 0));
    assert.ok((root[0]!.mtime ?? 0) > 0);
    assert.equal(LONG.length, 127);
    assert.deepEqual((await b.list(`/${"t".repeat(60)}/${"b".repeat(66)}`)).map((e) => e.name), ["k.txt"]);
    assert.deepEqual((await b.list("/with_under_score")).map((e) => [e.name, e.size]), [["x.txt", 1]]);
    assert.deepEqual(await b.list("/empty"), []);
    assert.equal((await b.stat("/empty"))?.type, "dir");
    await b.ping();
  } finally {
    await b.close();
  }
  // every call was signed with SigV4 for service s3, path style, and passed the check
  assert.ok(store.requests.length > 0);
  assert.ok(store.requests.every((r) => r.verified), "an unsigned or wrongly signed request reached the store");
  assert.ok(store.requests.every((r) => r.host === `127.0.0.1:${store.port}`), "a bucket was put in the host name");
});

test("objectstore: deep prefixes, prefixes are folders, encoded names come back whole", async () => {
  const b = make();
  try {
    assert.deepEqual((await b.list("/tenant/media")).map((e) => [e.name, e.type]).sort(), [["deep", "dir"], ["folder-marker", "dir"], ["notes", "dir"], ["photos", "dir"], ["readme.txt", "file"]]);
    assert.deepEqual((await b.list("/tenant/media/photos")).map((e) => [e.name, e.type]).sort(), [["2026", "dir"], ["top.jpg", "file"]]);
    assert.deepEqual((await b.list("/tenant/media/photos/2026/11")).map((e) => [e.name, e.size]).sort(), [["a.jpg", 5000], ["b b.jpg", 2]]);
    assert.deepEqual((await b.list("/tenant/media/photos/2026/12")).map((e) => e.name), ["c+d.png"]);
    assert.deepEqual((await b.list("/tenant/media/notes")).map((e) => e.name).sort(), ["100%.txt", "ü ñ 日本語.txt"].sort());
    assert.deepEqual((await b.list("/tenant/media/deep/1/2/3/4/5/6/7/8")).map((e) => [e.name, e.size]), [["leaf.bin", 5000]]);
    // a folder marker object ("folder-marker/") is not listed as a file of its own folder
    assert.deepEqual((await b.list("/tenant/media/folder-marker")).map((e) => e.name), ["inside.txt"]);
    // files carry a size and a time from the listing; prefixes have neither
    const f = (await b.list("/tenant/media/photos/2026/11")).find((e) => e.name === "a.jpg")!;
    assert.ok(f.mtime && f.mtime > 0 && f.size === 5000);
    assert.equal((await b.list("/tenant/media/photos")).find((e) => e.name === "2026")?.mtime, null);
    // stat: files by HeadObject, prefixes and buckets by a one-key listing, the rest is missing
    assert.deepEqual(await b.stat("/tenant/media/readme.txt").then((s) => [s?.type, s?.size]), ["file", 5]);
    assert.equal((await b.stat("/tenant/media/photos/2026"))?.type, "dir");
    assert.equal((await b.stat("/tenant/media/nothing/here")), null);
    assert.equal((await b.stat("/no_such_bucket")), null);
    assert.equal((await b.stat("/tenant/media/notes/ü ñ 日本語.txt"))?.size, 7);
    await assert.rejects(() => b.list("/tenant/media/nothing"), (e: FsError) => e.status === 404);
    await assert.rejects(() => b.list("/no_such_bucket"), (e: FsError) => e.status === 404);
  } finally {
    await b.close();
  }
});

test("objectstore: url-encoded listings decode in both space styles, and a plain listing is left alone", async () => {
  for (const percentSpaces of [false, true]) {
    const s = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets: { k: { "a b/c+d/e%41.txt": "1", "x y.txt": "2", "p%20q.txt": "3" } }, percentSpaces });
    const b = make({ host: s.endpoint });
    try {
      assert.deepEqual((await b.list("/k")).map((e) => e.name).sort(), ["a b", "p%20q.txt", "x y.txt"]);
      assert.deepEqual((await b.list("/k/a b/c+d")).map((e) => e.name), ["e%41.txt"]);
      assert.equal((await b.stat("/k/a b/c+d/e%41.txt"))?.size, 1);
    } finally {
      await b.close();
      await s.close();
    }
  }
});

test("objectstore: paging follows the token while IsTruncated, with cut pages and over 1000 objects", async () => {
  const many: Record<string, string> = {};
  for (let i = 0; i < 2600; i++) many[`big/f${String(i).padStart(5, "0")}`] = "x".repeat(i % 7);
  for (let i = 0; i < 40; i++) many[`big/d${String(i).padStart(3, "0")}/inner`] = "i"; // folders among the files
  for (const cutRows of [250, 1000, 20]) {
    const s = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets: { b: many }, cutRows });
    const b = make({ host: s.endpoint });
    try {
      const names = (await b.list("/b/big")).map((e) => e.name);
      assert.equal(names.length, 2640, `cut ${cutRows}`);
      assert.equal(new Set(names).size, 2640, "an entry came twice");
      assert.equal(names.filter((n) => n.startsWith("d")).length, 40);
      const lists = s.requests.filter((r) => r.query.includes("list-type=2") && r.query.includes("prefix=big%2F"));
      assert.equal(lists.length, Math.ceil(2640 / Math.min(cutRows, 1000)), `list requests at cut ${cutRows}`);
      // every follow-up page carries the token of the page before
      assert.ok(lists.slice(1).every((r) => r.query.includes("continuation-token=")));
      assert.ok(lists.every((r) => r.query.includes("delimiter=%2F") && r.query.includes("encoding-type=url") && r.query.includes("max-keys=1000")));
    } finally {
      await b.close();
      await s.close();
    }
  }
});

test("objectstore: a cut page without a next token is an error, never an endless loop", async () => {
  const b = make();
  // the real client is replaced by one that cuts the page and forgets the token
  (b as unknown as { bucketCache: unknown }).bucketCache = { at: Date.now(), names: new Map([["b", null]]) };
  (b as unknown as { client: { send: () => Promise<unknown> } }).client = { send: async () => ({ IsTruncated: true, Contents: [{ Key: "p/a", Size: 1 }], CommonPrefixes: [] }) };
  await assert.rejects(() => b.list("/b/p"), (e: FsError) => e.status === 502);
});

test("objectstore: Range reads give the bytes asked for, 416 is its own answer", async () => {
  const b = make();
  try {
    const read = async (p: string, range?: { start: number; end: number }) => {
      const chunks: Buffer[] = [];
      for await (const c of await b.read(p, range)) chunks.push(c as Buffer);
      return Buffer.concat(chunks);
    };
    assert.ok((await read("/tenant/media/photos/2026/11/a.jpg")).equals(payload));
    assert.ok((await read("/tenant/media/photos/2026/11/a.jpg", { start: 100, end: 199 })).equals(payload.subarray(100, 200)));
    assert.ok((await read("/tenant/media/photos/2026/11/a.jpg", { start: 4990, end: 4999 })).equals(payload.subarray(4990, 5000)));
    assert.equal(store.requests.filter((r) => r.range === "bytes=100-199").length, 1);
    await assert.rejects(() => read("/tenant/media/photos/2026/11/a.jpg", { start: 9000, end: 9999 }), (e: FsError) => e.status === 416 && /range/.test(e.message));
    await assert.rejects(() => read("/tenant/media/nothing.txt"), (e: FsError) => e.status === 404);
    await assert.rejects(() => read("/tenant/media"), (e: FsError) => e.status === 400);
    await assert.rejects(() => read("/"), (e: FsError) => e.status === 400);
  } finally {
    await b.close();
  }
});

test("objectstore: 503 SlowDown is retried with backoff, then reported as busy", async () => {
  const delays: number[] = [];
  const retry = { attempts: 5, baseMs: 100, maxMs: 1000, sleep: async (ms: number) => void delays.push(ms) };
  const s = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, slowDown: 3 });
  const b = make({ host: s.endpoint }, retry);
  try {
    assert.deepEqual((await b.list("/with_under_score")).map((e) => e.name), ["x.txt"]);
    assert.equal(s.slowed, 3);
    assert.equal(s.requests.length, 5); // three refused, then ListBuckets served, then the listing of the bucket
    // each wait grows (jitter keeps it between half and the whole of the step), capped at maxMs
    assert.equal(delays.length, 3);
    delays.forEach((d, i) => assert.ok(d >= (100 * 2 ** i) / 2 && d <= 100 * 2 ** i, `delay ${i}: ${d}`));
  } finally {
    await b.close();
    await s.close();
  }
  delays.length = 0;
  const always = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, slowDown: Infinity });
  const b2 = make({ host: always.endpoint }, retry);
  try {
    await assert.rejects(() => b2.list("/with_under_score"), (e: FsError) => e.status === 503 && /busy/.test(e.message));
    assert.equal(always.requests.length, 5, "gives up after the attempts, one layer of retry only");
    assert.equal(delays.length, 4);
    assert.ok(Math.max(...delays) <= 1000);
  } finally {
    await b2.close();
    await always.close();
  }
  assert.equal(isSlowDown({ name: "SlowDown" }), true);
  assert.equal(isSlowDown({ $metadata: { httpStatusCode: 503 } }), true);
  assert.equal(isSlowDown({ name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }), false);
});

test("objectstore: S3 errors map to FileDeck errors without the server's text", async () => {
  assert.equal(storeError({ name: "InvalidRange", $metadata: { httpStatusCode: 416 } }, "read").status, 416);
  assert.equal(storeError({ name: "NoSuchBucket" }, "x").status, 404);
  assert.equal(storeError({ name: "NoSuchKey" }, "x").status, 404);
  assert.equal(storeError({ name: "AccessDenied" }, "x").status, 403);
  assert.equal(storeError({ name: "SignatureDoesNotMatch" }, "x").message, "authentication failed");
  assert.equal(storeError({ name: "InvalidAccessKeyId" }, "x").status, 502);
  assert.equal(storeError({ name: "RequestTimeTooSkewed" }, "x").status, 502);
  assert.match(storeError({ name: "RequestTimeTooSkewed" }, "x").message, /clock/);
  assert.equal(storeError({ name: "Whatever", message: "secret detail host.example" }, "listing").message, "remote listing failed");
  // through the real client
  const bad = make({ creds: async () => ({ accessKeyId: KEY, secretAccessKey: "wrong-secret-value" }) });
  await assert.rejects(() => bad.list("/"), (e: FsError) => e.status === 502 && e.message === "authentication failed");
  await bad.close();
  const nokey = make({ creds: async () => ({ accessKeyId: "AKIAOTHER", secretAccessKey: SECRET }) });
  await assert.rejects(() => nokey.list("/"), (e: FsError) => e.status === 502 && e.message === "authentication failed");
  await nokey.close();
  const denied = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, denyBucket: "with_under_score" });
  const d = make({ host: denied.endpoint });
  await assert.rejects(() => d.list("/with_under_score"), (e: FsError) => e.status === 403);
  await d.close();
  await denied.close();
  // the clock of this machine is too far from the store's
  const skewed = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, skew: -1 });
  const sk = make({ host: skewed.endpoint });
  await assert.rejects(() => sk.list("/"), (e: FsError) => e.status === 502 && /clock/.test(e.message));
  await sk.close();
  await skewed.close();
  // the store is not there at all
  const gone = make({ host: "http://127.0.0.1:1" });
  await assert.rejects(() => gone.list("/"), (e: FsError) => e.status === 502 && /connection failed/.test(e.message));
  await gone.close();
});

test("objectstore: the Secret's endpoint, region and session token are used", async () => {
  const s = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets, region: "eu-test-1" });
  const wrongRegion = make({ host: s.endpoint });
  await assert.rejects(() => wrongRegion.list("/"), (e: FsError) => e.status === 502);
  await wrongRegion.close();
  // the region from the Secret wins over the option; the endpoint from the Secret wins over `host`
  const ok = make({ host: "http://127.0.0.1:1", creds: async () => ({ accessKeyId: KEY, secretAccessKey: SECRET, token: TOKEN, region: "eu-test-1", endpoint: s.endpoint }) });
  try {
    assert.equal((await ok.list("/")).length, 5);
  } finally {
    await ok.close();
    await s.close();
  }
});

test("objectstore: changes are refused", async () => {
  const b = make();
  try {
    await assert.rejects(() => b.write("/tenant/media/x", Readable.from([Buffer.from("x")]), { overwrite: true }), (e: FsError) => e.status === 403 && /read only/.test(e.message));
    await assert.rejects(() => b.mkdir(), (e: FsError) => e.status === 403);
    await assert.rejects(() => b.rename(), (e: FsError) => e.status === 403);
    await assert.rejects(() => b.remove(), (e: FsError) => e.status === 403);
  } finally {
    await b.close();
  }
});

test("objectstore: configuration is parsed and builds a backend; without a store nothing is built", async () => {
  assert.deepEqual(parseSources(undefined), []);
  assert.deepEqual(parseSources(""), []);
  const [one] = parseSources(JSON.stringify([{ name: "hoard", type: "objectstore", host: "http://hoarddb-objectstore.hoarddb.svc.cluster.local:8080", secretRef: "filedeck-s3", options: { region: "auto" } }]));
  assert.equal(one!.type, "objectstore");
  const m = buildSources({ sources: [one!], sourceSecretDir: "/nonexistent" });
  assert.equal(m.get("hoard")!.backend.type, "objectstore");
  await m.get("hoard")!.backend.close();
  assert.equal(buildSources({ sources: [], sourceSecretDir: "/nonexistent" }).size, 0);
});

test("objectstore: <tenant>.<bucket> splits at a single dot, any other name is a bucket without a tenant", () => {
  assert.deepEqual(splitBucket("acme.photos"), { tenant: "acme", bucket: "photos" });
  assert.deepEqual(splitBucket("acme.my_bucket-2"), { tenant: "acme", bucket: "my_bucket-2" });
  assert.deepEqual(splitBucket(LONG), { tenant: "t".repeat(60), bucket: "b".repeat(66) });
  for (const name of ["plain", "a.b.c", ".lead", "trail.", "under_score", "", "."]) assert.equal(splitBucket(name), null, name);
});

test("objectstore: tenants hidden by policy stay listed as locked entries; their 403 is not a credential error and the source stays healthy", async () => {
  const s = await startObjectStore({
    accessKeyId: KEY,
    secretAccessKey: SECRET,
    policyTenants: ["platform-backups"],
    buckets: { "platform-backups.db": { "base.tar": "secret" }, "platform-backups.wal": { "w": "w" }, "tenant.media": { "readme.txt": "hello" }, "tenant.docs": {}, plain: { "p.txt": "p" } },
  });
  const b = make({ host: s.endpoint });
  try {
    // named, locked entries; the open tenant and the plain bucket carry no lock
    const root = await b.list("/");
    assert.deepEqual(root.map((e) => [e.name, e.type, e.locked ?? null]), [["plain", "dir", null], ["platform-backups", "dir", "policy"], ["tenant", "dir", null]]);
    assert.deepEqual((await b.list("/platform-backups")).map((e) => [e.name, e.type, e.locked ?? null]), [["db", "dir", "policy"], ["wal", "dir", "policy"]]);
    assert.deepEqual((await b.list("/tenant")).map((e) => [e.name, e.locked ?? null]), [["docs", null], ["media", null]]);
    // every request on a hidden bucket is 403 with the policy's words, and says so in a way the caller can tell from a credential error
    const policy = (e: unknown) => e instanceof FsError && e.status === 403 && e.message === POLICY_TEXT && isPolicyError(e);
    await assert.rejects(() => b.list("/platform-backups/db"), policy);
    await assert.rejects(() => b.list("/platform-backups/db/sub"), policy);
    await assert.rejects(() => b.stat("/platform-backups/db/base.tar"), policy); // HEAD has no body: classified by one listing
    await assert.rejects(() => b.read("/platform-backups/db/base.tar"), policy);
    await assert.rejects(() => b.read("/platform-backups/db/base.tar", { start: 0, end: 3 }), policy);
    // the source is healthy: its check passes before and after, and the open tenant still works
    await b.ping();
    assert.deepEqual((await b.list("/tenant/media")).map((e) => e.name), ["readme.txt"]);
    await b.ping();
    assert.equal(s.requests.every((r) => r.verified), true, "the policy answer came to a correctly signed request");
    // once learned, a hidden tenant is not asked again for every call
    const before = s.requests.length;
    await assert.rejects(() => b.list("/platform-backups/wal"), policy);
    assert.equal(s.requests.length, before, "a known hidden tenant is answered without a request");
  } finally {
    await b.close();
    await s.close();
  }
  // any other 403 is still an ordinary permission error, not the policy
  const d = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets: { "acme.x": { k: "k" } }, denyBucket: "acme.x" });
  const bd = make({ host: d.endpoint });
  try {
    await assert.rejects(() => bd.list("/acme/x"), (e: FsError) => e.status === 403 && e.message === "permission denied" && !isPolicyError(e));
    assert.deepEqual((await bd.list("/")).map((e) => [e.name, e.locked ?? null]), [["acme", null]]);
  } finally {
    await bd.close();
    await d.close();
  }
  // a wrong key is still an authentication failure, never mistaken for the policy
  const s2 = await startObjectStore({ accessKeyId: KEY, secretAccessKey: SECRET, buckets: { "platform-backups.db": {} }, policyTenants: ["platform-backups"] });
  const bad = make({ host: s2.endpoint, creds: async () => ({ accessKeyId: KEY, secretAccessKey: "wrong-secret-value" }) });
  await assert.rejects(() => bad.list("/"), (e: FsError) => e.status === 502 && e.message === "authentication failed" && !isPolicyError(e));
  await bad.close();
  await s2.close();
  assert.equal(storeError({ name: "AccessDenied", message: "hidden by policy (read_all_exclude_tenants)" }, "x").message, POLICY_TEXT);
  assert.equal(storeError({ name: "AccessDenied", message: "Access Denied" }, "x").message, "permission denied");
});

const creds0 = { accessKeyId: KEY, secretAccessKey: SECRET };
const once = (extra: Omit<Parameters<typeof startObjectStore>[0], "accessKeyId" | "secretAccessKey">) => startObjectStore({ ...creds0, ...extra });

test("objectstore: a continuation token that comes back is an error, for a listing and for ListBuckets, never a loop", async () => {
  const s = await once({ buckets: { b: { "a/1": "x", "a/2": "y" } }, repeatToken: true });
  const b = make({ host: s.endpoint });
  try {
    await assert.rejects(() => b.list("/b/a"), (e: FsError) => e.status === 502 && /repeated a continuation token/.test(e.message));
    assert.ok(s.requests.filter((r) => r.query.includes("list-type=2")).length <= 3, "the loop was cut at the first repeat");
  } finally {
    await b.close();
    await s.close();
  }
  const sb = await once({ buckets: { b: {} }, bucketsRepeatToken: true });
  const bb = make({ host: sb.endpoint });
  try {
    await assert.rejects(() => bb.list("/"), (e: FsError) => e.status === 502 && /repeated a continuation token/.test(e.message));
    assert.ok(sb.requests.length <= 3);
  } finally {
    await bb.close();
    await sb.close();
  }
});

test("objectstore: a listing stops after MAX_LIST + 1 entries and says it is cut, for objects and for buckets", async () => {
  const keys: Record<string, string> = {};
  for (let i = 0; i < MAX_LIST + 10_000; i++) keys[`big/f${String(i).padStart(6, "0")}`] = "";
  const s = await once({ buckets: { b: keys }, cutRows: 1000 });
  const b = make({ host: s.endpoint });
  try {
    const out = await b.list("/b/big");
    assert.equal(out.length, MAX_LIST + 1);
    assert.equal(out.truncated, true);
    const pages = s.requests.filter((r) => r.query.includes("list-type=2") && r.query.includes("prefix=big%2F")).length;
    assert.equal(pages, Math.ceil((MAX_LIST + 1) / 1000), "no page past the limit was asked for");
    assert.ok(pages < Math.ceil((MAX_LIST + 10_000) / 1000));
    // a listing that fits is not marked
    const small = await once({ buckets: { b: { "x/1": "" } } });
    const bsmall = make({ host: small.endpoint });
    assert.equal((await bsmall.list("/b/x")).truncated, undefined);
    await bsmall.close();
    await small.close();
  } finally {
    await b.close();
    await s.close();
  }
  const many: Record<string, Record<string, string>> = {};
  for (let i = 0; i < MAX_LIST + 10_000; i++) many[`bucket_${String(i).padStart(6, "0")}`] = {};
  const sb = await once({ buckets: many, bucketPageSize: 4000 });
  const bb = make({ host: sb.endpoint });
  try {
    const out = await bb.list("/");
    assert.equal(out.truncated, true);
    assert.ok(out.length > MAX_LIST);
    assert.ok(sb.requests.length < Math.ceil((MAX_LIST + 10_000) / 4000), "ListBuckets stopped before its last page");
  } finally {
    await bb.close();
    await sb.close();
  }
});

test("objectstore: a client that goes away stops the listing; a stalled socket times out", async () => {
  const ac = new AbortController();
  const s = await once({ buckets: { b: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`d/f${i}`, ""])) }, cutRows: 10, onRequest: (_r, n) => n === 4 && ac.abort() });
  const b = make({ host: s.endpoint });
  try {
    await assert.rejects(() => b.list("/b/d", ac.signal), (e: FsError) => e.status === 400 && /canceled/.test(e.message));
    assert.ok(s.requests.length <= 6, `the paging went on after the abort: ${s.requests.length} requests`);
    const gone = new AbortController();
    gone.abort();
    const before = s.requests.length;
    await assert.rejects(() => b.list("/b/d", gone.signal), (e: FsError) => e.status === 400);
    assert.equal(s.requests.length, before, "a call that was cancelled before it began sends nothing");
  } finally {
    await b.close();
    await s.close();
  }
  const stalled = await once({ buckets: { b: { k: "k" } }, stall: true });
  const bs = make({ host: stalled.endpoint }, { attempts: 1, idleMs: 6000 }); // a value from 6 s is armed late in the SDK: the test uses one
  try {
    const t = Date.now();
    await assert.rejects(() => bs.list("/b"), (e: FsError) => e.status === 504 || e.status === 502);
    assert.ok(Date.now() - t < 15_000, "the idle timeout ended the wait");
  } finally {
    await bs.close();
    await stalled.close();
  }
});

test("objectstore: ping and the policy probe try twice, Retry-After is honoured, one ListBuckets serves concurrent callers", async () => {
  const always = await once({ buckets, slowDown: Infinity });
  const b = make({ host: always.endpoint }, { attempts: 6, baseMs: 1, maxMs: 4, sleep: async () => undefined });
  try {
    await assert.rejects(() => b.ping(), (e: FsError) => e.status === 503);
    assert.equal(always.requests.length, 2, "ping asks a busy store twice, not six times");
  } finally {
    await b.close();
    await always.close();
  }
  const delays: number[] = [];
  const slow = await once({ buckets, slowDown: 2, retryAfter: 3 });
  const bs = make({ host: slow.endpoint }, { attempts: 6, baseMs: 10, maxMs: 40, sleep: async (ms) => void delays.push(ms) });
  try {
    await bs.list("/with_under_score");
    assert.deepEqual(delays, [3000, 3000], "the wait is the store's Retry-After when it is longer than the backoff");
  } finally {
    await bs.close();
    await slow.close();
  }
  assert.equal(retryAfterMs({ $response: { headers: { "retry-after": "120" } } }), 30_000, "capped");
  assert.equal(retryAfterMs({ $response: { headers: { "retry-after": new Date(Date.now() + 5000).toUTCString() } } }) > 3000, true, "an HTTP date");
  assert.equal(retryAfterMs({ $response: { headers: { "retry-after": "junk" } } }), 0);
  assert.equal(retryAfterMs({}), 0);
  const cold = await once({ buckets });
  const bc = make({ host: cold.endpoint });
  try {
    await Promise.all([bc.list("/"), bc.list("/"), bc.list("/tenant"), bc.stat("/with_under_score"), bc.list("/with_under_score")]);
    assert.equal(cold.requests.filter((r) => r.path === "/").length, 1, "five callers, one ListBuckets");
  } finally {
    await bc.close();
    await cold.close();
  }
});

test("objectstore: a Range the store ignores is an error; a read names the version it was sized against (If-Match)", async () => {
  const ignoring = await once({ buckets: { b: { k: "0123456789" } }, ignoreRange: true });
  const b = make({ host: ignoring.endpoint });
  try {
    await assert.rejects(() => b.read("/b/k", { start: 2, end: 4 }), (e: FsError) => e.status === 502 && /ignored the byte range/.test(e.message));
    // a read without a Range is a whole object and needs no 206
    const chunks: Buffer[] = [];
    for await (const c of await b.read("/b/k")) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "0123456789");
  } finally {
    await b.close();
    await ignoring.close();
  }
  const s = await once({ buckets: { b: { k: "0123456789" } } });
  const bm = make({ host: s.endpoint });
  try {
    const size = (await bm.stat("/b/k"))?.size;
    assert.equal(size, 10);
    s.set("b", "k", "abcdefghijklmnopqrstuvwxyz"); // the object changed between the HEAD and the GET
    await assert.rejects(() => bm.read("/b/k", { start: 0, end: 9 }), (e: FsError) => e.status === 409 && /changed while it was read/.test(e.message));
    const get = s.requests.filter((r) => r.method === "GET" && r.path === "/b/k").at(-1)!;
    assert.match(get.ifMatch ?? "", /^"[0-9a-f]{16}"$/, "the GET carried the ETag of the HEAD");
    // a fresh HEAD names the new version and the read goes through
    await bm.stat("/b/k");
    const chunks: Buffer[] = [];
    for await (const c of await bm.read("/b/k", { start: 0, end: 4 })) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "abcde");
    // a read with no HEAD before it sends no If-Match
    const fresh = make({ host: s.endpoint });
    for await (const c of await fresh.read("/b/k", { start: 0, end: 1 })) void c;
    assert.equal(s.requests.at(-1)!.ifMatch, undefined);
    await fresh.close();
  } finally {
    await bm.close();
    await s.close();
  }
});

test("objectstore: a plain bucket with a tenant's name is listed as \"<name> (bucket)\"; the tenant keeps the name", async () => {
  const s = await once({ buckets: { dup: { "p.txt": "plain" }, "dup.x": { "t.txt": "tenant" }, other: {} } });
  const b = make({ host: s.endpoint });
  try {
    assert.deepEqual((await b.list("/")).map((e) => e.name), ["dup", `dup${PLAIN_SUFFIX}`, "other"]);
    assert.deepEqual((await b.list("/dup")).map((e) => e.name), ["x"]);
    assert.deepEqual((await b.list(`/dup${PLAIN_SUFFIX}`)).map((e) => e.name), ["p.txt"]);
    assert.deepEqual((await b.list("/dup/x")).map((e) => e.name), ["t.txt"]);
    assert.equal((await b.stat(`/dup${PLAIN_SUFFIX}/p.txt`))?.size, 5);
    assert.equal((await b.stat("/dup/x/t.txt"))?.size, 6);
    assert.equal(await b.stat(`/other${PLAIN_SUFFIX}`), null, "the suffix is only for a bucket that has a tenant's name");
  } finally {
    await b.close();
    await s.close();
  }
});

test("objectstore: + is a space only while the page shows no %20 (form encoding); with %20 it is a plus", async () => {
  // form encoding, as S3 writes it: space is +, plus is %2B
  const form = await once({ buckets: { k: { "a b.txt": "1", "c%2Bd.txt": "2", "e+f.txt": "3" } } });
  // percent encoding that leaves a plus raw, with a %20 in the same page
  const raw = await once({ buckets: { k: { "g h.txt": "1", "i+j.txt": "2" } }, percentSpaces: true, rawPlus: true });
  const bf = make({ host: form.endpoint });
  const br = make({ host: raw.endpoint });
  try {
    assert.deepEqual((await bf.list("/k")).map((e) => e.name).sort(), ["a b.txt", "c%2Bd.txt", "e+f.txt"].sort());
    assert.deepEqual((await br.list("/k")).map((e) => e.name).sort(), ["g h.txt", "i+j.txt"]);
  } finally {
    await bf.close();
    await br.close();
    await form.close();
    await raw.close();
  }
});

test("objectstore: one caller of the shared ListBuckets leaving does not fail the others; the request stops when all have left", async () => {
  const s = await once({ buckets, onRequest: undefined });
  const b = make({ host: s.endpoint });
  try {
    const first = new AbortController();
    const second = new AbortController();
    const a = b.list("/", first.signal);
    const c = b.list("/", second.signal);
    const d = b.list("/"); // no signal at all
    first.abort();
    await assert.rejects(() => a, (e: FsError) => e.status === 400 && /canceled/.test(e.message));
    const names = (await c).map((e) => e.name);
    assert.ok(names.includes("tenant"), "the caller that stayed got the list");
    assert.deepEqual((await d).map((e) => e.name), names);
    assert.equal(s.requests.filter((r) => r.path === "/").length, 1, "still one ListBuckets for all three");
  } finally {
    await b.close();
    await s.close();
  }
  // every waiter leaves: the shared request is aborted, and the next caller starts a new one
  const slow = await once({ buckets, onRequest: undefined });
  const bs = make({ host: slow.endpoint });
  try {
    const x = new AbortController();
    const y = new AbortController();
    const p1 = bs.list("/", x.signal);
    const p2 = bs.list("/", y.signal);
    x.abort();
    y.abort();
    await assert.rejects(() => p1, (e: FsError) => e.status === 400);
    await assert.rejects(() => p2, (e: FsError) => e.status === 400);
    assert.ok((await bs.list("/")).length > 0, "a new caller after everyone left gets a list");
  } finally {
    await bs.close();
    await slow.close();
  }
});

test("objectstore: a body that stalls half way is cut by the idle watchdog; a slow consumer is never cut", async () => {
  const big = Buffer.alloc(8 * 1024 * 1024, 5);
  const stalled = await once({ buckets: { b: { k: big } }, stallAfter: 4096 });
  const bs = make({ host: stalled.endpoint }, { bodyIdleMs: 400, attempts: 1 });
  try {
    const t = Date.now();
    const body = await bs.read("/b/k");
    await assert.rejects(
      async () => {
        for await (const c of body) void c;
      },
      (e: Error) => e.name === "TimeoutError",
    );
    assert.ok(Date.now() - t < 5000);
  } finally {
    await bs.close();
    await stalled.close();
  }
  // the consumer holds the stream back for longer than the idle time: backpressure, not a stall
  const s = await once({ buckets: { b: { k: big } } });
  const b = make({ host: s.endpoint }, { bodyIdleMs: 300 });
  try {
    const body = await b.read("/b/k");
    let n = 0;
    let first = true;
    for await (const c of body) {
      n += (c as Buffer).length;
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    assert.equal(n, big.length, "a slow consumer got the whole object");
  } finally {
    await b.close();
    await s.close();
  }
  // the watchdog on its own: a source that is held by the consumer for long is not cut
  const { Readable } = await import("node:stream");
  const src = Readable.from((async function* () { yield Buffer.from("a"); await new Promise((r) => setTimeout(r, 50)); yield Buffer.from("b"); })());
  const out: string[] = [];
  for await (const c of withIdleWatchdog(src, 1000)) out.push(String(c));
  assert.equal(out.join(""), "ab");
});

test("objectstore: both paging loops stop at a page limit and say the listing is cut", async () => {
  const keys: Record<string, string> = {};
  for (let i = 0; i < 400; i++) keys[`p/f${String(i).padStart(4, "0")}`] = "";
  const s = await once({ buckets: { b: keys }, cutRows: 1 });
  const b = make({ host: s.endpoint });
  try {
    const out = await b.list("/b/p");
    assert.equal(out.truncated, true);
    const pages = s.requests.filter((r) => r.query.includes("list-type=2") && r.query.includes("prefix=p%2F")).length;
    assert.ok(pages < 400 && pages >= 100, `pages followed: ${pages}`);
    assert.equal(out.length, pages);
  } finally {
    await b.close();
    await s.close();
  }
  const many: Record<string, Record<string, string>> = {};
  for (let i = 0; i < 400; i++) many[`bkt_${String(i).padStart(4, "0")}`] = {};
  const sb = await once({ buckets: many, bucketPageSize: 1 });
  const bb = make({ host: sb.endpoint });
  try {
    const out = await bb.list("/");
    assert.equal(out.truncated, true);
    assert.ok(sb.requests.length < 400 && sb.requests.length >= 100, `ListBuckets pages: ${sb.requests.length}`);
  } finally {
    await bb.close();
    await sb.close();
  }
});

test("objectstore: a Range answered with anything but 206 is refused; a read passes its signal; a 412 forgets the ETag", async () => {
  const hdr = await once({ buckets: { b: { k: "0123456789" } }, ignoreRange: "with-header" });
  const bh = make({ host: hdr.endpoint });
  try {
    await assert.rejects(() => bh.read("/b/k", { start: 1, end: 3 }), (e: FsError) => e.status === 502 && /ignored the byte range/.test(e.message), "a 200 with a Content-Range is still not a slice");
  } finally {
    await bh.close();
    await hdr.close();
  }
  const s = await once({ buckets: { b: { k: "0123456789" } } });
  const b = make({ host: s.endpoint });
  try {
    const gone = new AbortController();
    gone.abort();
    const before = s.requests.length;
    await assert.rejects(() => b.read("/b/k", undefined, gone.signal), (e: FsError) => e.status === 400 && /canceled/.test(e.message));
    assert.equal(s.requests.length, before);
    await b.stat("/b/k");
    s.set("b", "k", "changed-content");
    await assert.rejects(() => b.read("/b/k"), (e: FsError) => e.status === 409);
    // the stale ETag is gone: the next read, with no new HEAD, is not refused again for the same reason
    const chunks: Buffer[] = [];
    for await (const c of await b.read("/b/k")) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "changed-content");
    assert.equal(s.requests.at(-1)!.ifMatch, undefined);
  } finally {
    await b.close();
    await s.close();
  }
});

test("objectstore: an answer whose body stalls ends at the deadline with 504: the bucket list, a listing and a HEAD", async () => {
  const t0 = Date.now();
  // the SDK drops its socket timer at the headers, so only the deadline ends these; the production idle time (30 s) is left as it is
  const sb = await once({ buckets, stallBucketsBody: true });
  const bb = make({ host: sb.endpoint }, { attempts: 1, deadlineMs: 400 });
  try {
    const both = await Promise.allSettled([bb.list("/"), bb.list("/tenant")]);
    for (const r of both) assert.ok(r.status === "rejected" && (r.reason as FsError).status === 504, "every caller that joined the shared request gets the 504");
    assert.equal(sb.requests.filter((r) => r.path === "/").length, 1, "one shared request");
  } finally {
    await bb.close();
    await sb.close();
  }
  const sl = await once({ buckets: { b: { "p/1": "x" } }, stallListBody: true });
  const bl = make({ host: sl.endpoint }, { attempts: 1, deadlineMs: 400 });
  try {
    await assert.rejects(() => bl.list("/b/p"), (e: FsError) => e.status === 504);
  } finally {
    await bl.close();
    await sl.close();
  }
  const sh = await once({ buckets: { b: { k: "x" } }, stall: true });
  const bh = make({ host: sh.endpoint }, { attempts: 1, deadlineMs: 400 });
  try {
    await assert.rejects(() => bh.stat("/b/k"), (e: FsError) => e.status === 504);
  } finally {
    await bh.close();
    await sh.close();
  }
  assert.ok(Date.now() - t0 < 10_000);
  // a caller that left is a cancel, not a timeout; and a store that answers in time is not touched by the deadline
  const ok = await once({ buckets });
  const bo = make({ host: ok.endpoint }, { deadlineMs: 5000 });
  try {
    assert.ok((await bo.list("/")).length > 0);
  } finally {
    await bo.close();
    await ok.close();
  }
});

test("objectstore: a body cut by the connection is an error for the reader, not a short object; a 200 that is exactly the slice is accepted", async () => {
  const cut = await once({ buckets: { b: { k: "0123456789".repeat(1000) } }, closeAfter: 100 });
  const b = make({ host: cut.endpoint }, { attempts: 1 });
  try {
    const body = await b.read("/b/k");
    await assert.rejects(
      async () => {
        for await (const c of body) void c;
      },
      (e: NodeJS.ErrnoException) => /closed the connection|aborted|reset|socket/i.test(e.message) || e.code === "ECONNRESET" || e.code === "ERR_STREAM_PREMATURE_CLOSE",
    );
  } finally {
    await b.close();
    await cut.close();
  }
  const whole = await once({ buckets: { b: { k: "0123456789" } }, ignoreRange: true });
  const bw = make({ host: whole.endpoint });
  try {
    const chunks: Buffer[] = [];
    for await (const c of await bw.read("/b/k", { start: 0, end: 9 })) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "0123456789", "a 200 with the whole object is the slice 0-9 of a 10 byte object");
    await assert.rejects(() => bw.read("/b/k", { start: 0, end: 4 }), (e: FsError) => e.status === 502);
    await assert.rejects(() => bw.read("/b/k", { start: 1, end: 9 }), (e: FsError) => e.status === 502);
  } finally {
    await bw.close();
    await whole.close();
  }
});
