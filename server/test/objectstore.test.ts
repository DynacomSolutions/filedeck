import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ObjectStoreBackend, POLICY_TEXT, isPolicyError, isSlowDown, splitBucket, storeError, type RetryPolicy } from "../src/sources/objectstore.ts";
import { FsError } from "../src/fsops.ts";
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
const make = (cfg: Partial<{ creds: () => Promise<Record<string, string>>; host: string; options: Record<string, unknown> }> = {}, retry: Partial<RetryPolicy> = fast) =>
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
  for (const cutRows of [250, 1000, 7]) {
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
