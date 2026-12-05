import { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ContractUnsupported, agentUnderTest, contractMode, contractTest, dropFixtureRoot, fixtureRoot, hasOpenMode, type AgentUnderTest } from "./agent-under-test.ts";

// The folder size job and the du route, from test/props.test.ts. The permission and props tests stay there (write phase).
let tmp: string, outside: string, app: AgentUnderTest;

before(async () => {
  tmp = fixtureRoot("filedeck-props-");
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-props-out-")));
  fs.mkdirSync(path.join(tmp, "tree/sub/deep"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "independent/measured"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "independent/unknown"));
  fs.writeFileSync(path.join(tmp, "independent/measured/content"), "123");
  fs.writeFileSync(path.join(tmp, "tree/a.txt"), "12345");
  fs.writeFileSync(path.join(tmp, "tree/sub/b.txt"), "1234567890");
  fs.writeFileSync(path.join(tmp, "tree/sub/deep/c.txt"), "x");
  fs.writeFileSync(path.join(outside, "target.txt"), "outside");
  fs.symlinkSync(path.join(outside, "target.txt"), path.join(tmp, "tree/link"));
  fs.mkdirSync(path.join(tmp, "tree/.filedeck-trash/x"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "tree/.filedeck-trash/x/data"), "T".repeat(1000));
  app = await agentUnderTest({ root: tmp }); // the default entry cap is 500000
});
after(async () => {
  await app.close();
  dropFixtureRoot(tmp);
  fs.rmSync(outside, { recursive: true, force: true });
});

const post = (url: string, body: unknown, a: AgentUnderTest = app) => a.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Job = { id: string; state: string; path?: string; requestedPath?: string; result?: Record<string, number | boolean | string>; error?: string };
async function finish(r: Response, a: AgentUnderTest = app): Promise<Job> {
  assert.equal(r.status, 202, await r.clone().text());
  let j = (await r.json()) as Job;
  for (let i = 0; i < 4 && (j.state === "queued" || j.state === "running"); i++) {
    const next = await a.request(`/api/jobs/${j.id}?wait=25`);
    assert.equal(next.status, 200);
    j = await next.json() as Job;
  }
  return j;
}

contractTest("one cached read lists stored children even when the parent has no stored size", async () => {
  const url = "/api/du?path=/independent&cachedOnly=1&children=1";
  assert.deepEqual(await (await app.request(url)).json(), { path: "/independent", entries: [] });
  assert.equal((await app.request("/api/du?path=/independent&children=1")).status, 400);
  const job = await finish(await post("/api/jobs/size", { path: "/independent/measured" }));
  assert.equal(job.state, "done");
  const list = async () => (await (await app.request("/api/jobs")).json()) as { jobs: (Job & { path?: string })[] };
  const before = await list();
  assert.equal(before.jobs.find((j) => j.id === job.id)?.path, "/independent/measured");
  assert.equal((await app.request("/api/du?path=/independent&cachedOnly=1")).status, 204);
  const cached = await (await app.request(url)).json() as { path: string; entries: { path: string; bytes: number; scannedAt: number }[] };
  assert.equal(cached.path, "/independent");
  assert.equal(cached.entries.length, 1);
  assert.equal(cached.entries[0]!.path, "/independent/measured");
  assert.equal(cached.entries[0]!.bytes, 3);
  assert.ok(cached.entries[0]!.scannedAt > 0);
  assert.deepEqual((await list()).jobs.map((j) => j.id), before.jobs.map((j) => j.id));
});

contractTest("a size job restores its requested alias from the jobs list and detail", async () => {
  fs.symlinkSync("tree", path.join(tmp, "alias"));
  const response = await post("/api/jobs/size", { path: "/alias" });
  assert.equal(response.status, 202);
  const started = await response.json() as Job;
  const list = await (await app.request("/api/jobs")).json() as { jobs: Job[] };
  const detail = await (await app.request(`/api/jobs/${started.id}`)).json() as Job;
  for (const view of [started, list.jobs.find((j) => j.id === started.id), detail]) {
    assert.equal(view?.path, "/tree");
    assert.equal(view.requestedPath, "/alias");
  }
});

contractTest("cached children stop at 5000 and report truncation", async () => {
  const parent = path.join(tmp, "wide");
  fs.mkdirSync(parent);
  for (let i = 0; i < 5000; i++) fs.mkdirSync(path.join(parent, String(i)));
  assert.equal((await finish(await post("/api/jobs/size", { path: "/wide", fresh: true }))).state, "done");
  const read = async () => {
    const response = await app.request("/api/du?path=/wide&cachedOnly=1&children=1");
    assert.equal(response.status, 200);
    return await response.json() as { entries: { path: string }[]; truncated?: boolean };
  };
  const full = await read();
  assert.equal(full.entries.length, 5000);
  assert.equal(full.truncated, undefined);
  fs.mkdirSync(path.join(parent, "overflow"));
  assert.equal((await finish(await post("/api/jobs/size", { path: "/wide/overflow" }))).state, "done");
  const limited = await read();
  assert.equal(limited.entries.length, 5000);
  assert.equal(limited.truncated, true);
});

// The Rust agent uses the filesystem permissions of its process for all bearer requests.
if (!hasOpenMode()) contractTest("denied siblings do not change the Rust cached children response", async () => {
  const index = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-size-index-"));
  let restricted: AgentUnderTest | undefined;
  try {
    const parent = path.join(tmp, "restricted");
    fs.mkdirSync(path.join(parent, "measured"), { recursive: true });
    restricted = await agentUnderTest({ root: tmp, env: { FILEDECK_INDEX_DIR: index } });
    assert.equal((await finish(await post("/api/jobs/size", { path: "/restricted/measured" }, restricted), restricted)).state, "done");
    const read = async () => {
      const r = await restricted!.request("/api/du?path=/restricted&cachedOnly=1&children=1");
      assert.equal(r.status, 200);
      return r.text();
    };
    const expected = await read();
    assert.deepEqual(JSON.parse(expected).entries.map((row: { path: string }) => row.path), ["/restricted/measured"]);
    const db = new DatabaseSync(path.join(index, "sizes-t.db"));
    try {
      const cols = db.prepare("PRAGMA table_info(sizes)").all().map((c) => String(c.name));
      const copy = db.prepare(`INSERT INTO sizes SELECT ${cols.map((c) => c === "path" ? "?" : c)}
        FROM sizes WHERE path='/restricted/measured'`);
      let inserted = 0;
      for (const count of [0, 511, 512, 513, 5000]) {
        db.exec("BEGIN");
        for (; inserted < count; inserted++) {
          const name = inserted === 0 ? "z-denied" : `denied-${String(inserted).padStart(4, "0")}`;
          fs.symlinkSync(outside, path.join(parent, name));
          copy.run(`/restricted/${name}`);
        }
        db.exec("COMMIT");
        assert.equal(await read(), expected, `${count} denied siblings`);
      }
    } finally {
      db.close();
    }
  } finally {
    await restricted?.close();
    fs.rmSync(index, { recursive: true, force: true });
  }
});

contractTest("folder size job counts files, folders, links, skips the trash store and never follows links", async () => {
  const j = await finish(await post("/api/jobs/size", { path: "/tree" }));
  assert.equal(j.state, "done");
  assert.equal(j.result!.files, 3);
  assert.equal(j.result!.dirs, 2);
  assert.equal(j.result!.symlinks, 1);
  assert.equal(j.result!.bytes, 5 + 10 + 1);
  assert.equal(j.result!.truncated, false);
  assert.ok((j.result!.diskBytes as number) >= 0);
});

contractTest("two size requests for one path share one job and one walk", async () => {
  const [a, b] = await Promise.all([post("/api/jobs/size", { path: "/tree/sub" }), post("/api/jobs/size", { path: "/tree/sub", fresh: true })]);
  const [ja, jb] = [(await a.json()) as Job, (await b.json()) as Job];
  if (ja.id !== jb.id) {
    // A fast agent can finish the first walk before the second request arrives: then the second one rightly starts a new job.
    // Only a job that was still live when the second request came must be joined.
    const first = (await (await app.request(`/api/jobs/${ja.id}`)).json()) as Job & { finishedAt?: number };
    const second = (await (await app.request(`/api/jobs/${jb.id}`)).json()) as Job & { createdAt: number };
    assert.ok(first.state === "done" && first.finishedAt !== undefined && first.finishedAt <= second.createdAt, "the second request did not join a live job");
    return;
  }
  assert.equal(((await (await app.request("/api/jobs")).json()) as { jobs: (Job & { kind: string })[] }).jobs.filter((j) => j.kind === "size" && j.id === ja.id).length, 1);
  assert.equal((await finish(await post("/api/jobs/size", { path: "/tree/sub" }))).state, "done");
});

contractTest("a size job starts with the previous scan as its expected total", async () => {
  const first = await finish(await post("/api/jobs/size", { path: "/tree" }));
  const r = first.result as Record<string, number>;
  const sum = r.files! + r.dirs! + r.symlinks! + r.other!;
  const again = (await finish(await post("/api/jobs/size", { path: "/tree" }))) as Job & { progress: { totalEntries: number; totalBytes: number } };
  assert.equal(again.progress.totalEntries, sum);
  assert.equal(again.progress.totalBytes, r.bytes);
});

contractTest("folder size job is not cut short by the entry cap", async () => {
  const small = await agentUnderTest({ root: tmp, env: { FILEDECK_WALK_MAX_ENTRIES: "3" } });
  try {
    const r = await post("/api/jobs/size", { path: "/tree" }, small);
    let j = (await r.json()) as Job;
    for (let i = 0; i < 100 && (j.state === "queued" || j.state === "running"); i++) {
      await new Promise((res) => setTimeout(res, 20));
      j = (await (await small.request(`/api/jobs/${j.id}`)).json()) as Job;
    }
    assert.equal(j.result!.truncated, false);
    assert.equal(j.result!.bytes, 5 + 10 + 1);
  } finally {
    await small.close();
  }
});

contractTest("two du requests for one path, even with other options, join one job and one walk", async () => {
  if (contractMode() === "url") throw new ContractUnsupported("counts all jobs of the agent, so it needs an agent that no earlier test used");
  const dedupe = await agentUnderTest({ root: tmp });
  try {
    const get = (q: string) => dedupe.request(`/api/du?path=/tree/sub&${q}`);
    const [a, b] = await Promise.all([get("depth=0"), get("depth=1")]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(((await (await dedupe.request("/api/jobs")).json()) as { jobs: unknown[] }).jobs.length, 1, "one walk");
    assert.ok(((await b.json()) as { entries: unknown[] }).entries.length > 1);
  } finally {
    await dedupe.close();
  }
});
