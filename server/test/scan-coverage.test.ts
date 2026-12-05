import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";
import type { Jobs } from "../src/jobs.ts";
import { mountFill } from "../src/mount-fill.ts";
import { mountDevice } from "../src/mounts.ts";
import { resolveRead } from "../src/paths.ts";
import type { SizeStore } from "../src/size-store.ts";
import { createAgent, tmp } from "./size-store-support.ts";

type Agent = ReturnType<typeof createAgent> & { sizes: SizeStore; jobs: Jobs; startWatcher(): void; close(): Promise<void> };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(tmp, "coverage-"));
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const config = loadConfig({
    FILEDECK_ROOT: root, FILEDECK_NODE: "test", FILEDECK_INDEX_DIR: dir,
    FILEDECK_PROC_MOUNTS: path.join(dir, "mounts"), FILEDECK_FANWATCH: "/no-helper",
    FILEDECK_GROUPS_FILL: "off", FILEDECK_DU_WAIT_MS: "0", FILEDECK_WALK_CPU_SHARE: "0",
  });
  const app = createAgent(config) as Agent;
  return { dir, root, app, config };
}

test("mount fill waits for idle, starts siblings together, and fills a newly mounted disk to depth three", async () => {
  const { dir, root, app } = setup();
  const table = path.join(dir, "mountinfo");
  const dev = mountDevice(fs.statSync(root, { bigint: true }).dev);
  const disk = (id: number, mount: string) => `${id} 0 ${dev} / ${mount} rw - ext4 /dev/fixture${id} rw\n`;
  for (const p of ["projects/one/two/three", "projects/peer/two/three", "backup/one/two/three"]) {
    fs.mkdirSync(path.join(root, p), { recursive: true });
    fs.writeFileSync(path.join(root, p, "file"), "abc");
  }
  fs.writeFileSync(table, disk(1, "/projects"));
  const foreground = deferred();
  const onMountChange = mountFill(loadConfig({
    FILEDECK_ROOT: root, FILEDECK_PROC_MOUNTS: path.join(dir, "mounts"),
  }), app.jobs, app.sizes, (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan);
  const fill = app.jobs.onMountFillIdle!;
  const idle = (p: string) => {
    const done = deferred();
    app.jobs.onMountFillIdle = () => {
      fill();
      if (app.jobs.list().some((j) => j.path === p && j.state === "done")) done.resolve();
    };
    return done.promise;
  };
  app.jobs.create("other", "foreground", () => foreground.promise);
  const projects = idle("/projects");
  onMountChange();
  assert.equal(app.jobs.list().length, 1);
  foreground.resolve();
  await projects;
  const scans = new Map(app.jobs.list().filter((j) => j.kind === "size").map((j) => [j.path, j]));
  const one = scans.get("/projects/one")!;
  const peer = scans.get("/projects/peer")!;
  assert.ok(one.startedAt! <= peer.finishedAt! && peer.startedAt! <= one.finishedAt!, "siblings overlap in time");
  assert.ok(Math.max(one.finishedAt!, peer.finishedAt!) <= scans.get("/projects")!.startedAt!, "children finish before their mount");
  assert.ok((await app.sizes.tree("/projects", 3, false)).entries.some((e) => e.path === "/projects/one/two/three"));

  const backup = idle("/backup");
  fs.appendFileSync(table, disk(2, "/backup"));
  onMountChange();
  await backup;
  assert.ok((await app.sizes.tree("/backup", 3, false)).entries.some((e) => e.path === "/backup/one/two/three"));
  assert.equal(app.jobs.list().filter((j) => j.path === "/projects").length, 1);

  const hostRoot = idle("/");
  fs.appendFileSync(table, disk(3, "/"));
  onMountChange();
  await hostRoot;
  assert.ok(await app.sizes.treeTop("/"));
});

for (const alias of ["symlink", "bind"] as const) {
  test(`a cold ancestor returns partial rows while a descendant runs through a ${alias} alias`, async () => {
    const { dir, root, app } = setup();
    fs.mkdirSync(path.join(root, "data/repositories"), { recursive: true });
    const dev = fs.statSync(root).dev;
    const device = mountDevice(BigInt(dev));
    const source = alias === "symlink" ? "/data/repositories" : "/other";
    if (alias === "symlink") {
      fs.symlinkSync("data", path.join(root, "projects"));
    } else {
      // The fixture uses mountinfo without needing a privileged bind mount.
      fs.mkdirSync(path.join(root, "other"));
      fs.writeFileSync(path.join(dir, "mountinfo"), [
        `1 0 ${device} / / rw - ext4 /dev/fixture rw`,
        `2 1 ${device} /data/repositories /other rw - ext4 /dev/fixture rw`,
      ].join("\n"));
    }
    const ancestor = alias === "symlink" ? "/projects" : "/data";
    const canonical = resolveRead(root, ancestor).virtual;
    assert.equal(canonical, "/data");
    fs.mkdirSync(path.join(root, "data/cache"));
    fs.writeFileSync(path.join(root, "data/cache/held"), "123");
    await app.sizes.scan("/data/cache");
    const db = new DatabaseSync(app.sizes.storeFile);
    try {
      db.prepare(`INSERT INTO partial (path,parent,dev,walk,at,tot_bytes,tot_disk,tot_files,
        tot_symlinks,tot_other,tot_dirs,tot_mounts,tot_errors,tot_links,tot_link_checked) VALUES (?,?,?,?,?,?,?,?,0,0,0,0,0,0,0)`)
        .run(source, path.posix.dirname(source), dev, source, Date.now(), 7, 4096, 1);
    } finally {
      db.close();
    }
    const release = await app.sizes.lock(source, undefined, false, { nest: true });
    const stop = new AbortController();
    const probe = app.sizes.lock(canonical, stop.signal, false, { nest: true });
    let wait = false;
    const checked = probe.then((free) => free(), () => { wait = true; });
    stop.abort();
    await checked;
    assert.equal(wait, alias === "symlink", "bind paths alone do not overlap in the string-keyed lock");
    const running = deferred();
    const job = app.jobs.create("size", "Repositories", () => running.promise, undefined, undefined, { params: { path: source } });
    assert.equal(app.jobs.get(job.id)?.state, "running");
    try {
      for (const flags of ["refresh=auto", "cachedOnly=1", "fresh=1"]) {
        const response = await app.request(`/api/du?path=${ancestor}&depth=1&${flags}`);
        assert.equal(response.status, 200);
        const answer = await response.json() as { partial: boolean; blockedBy: string[]; entries: { path: string; bytes: number }[] };
        assert.equal(answer.partial, true);
        assert.deepEqual(answer.blockedBy, ["/data/repositories"]);
        assert.deepEqual(answer.entries.map(({ path, bytes }) => [path, bytes]), [["/data", 10], ["/data/repositories", 7], ["/data/cache", 3]]);
      }
      assert.deepEqual(app.jobs.list().map((j) => j.id), [job.id], "no ancestor job entered the queue");
    } finally {
      release();
      running.resolve();
    }
  });
}

test("cached sizes from before a watcher gap are repaired at idle after a restart", async () => {
  const { root, app, config } = setup();
  fs.mkdirSync(path.join(root, "empty"));
  fs.mkdirSync(path.join(root, "older"));
  fs.mkdirSync(path.join(root, "parent/gone"), { recursive: true });
  fs.writeFileSync(path.join(root, "empty/file"), "contents");
  fs.writeFileSync(path.join(root, "older/file"), "contents");
  fs.writeFileSync(path.join(root, "parent/gone/file"), "contents");
  await app.sizes.scan("/empty");
  await app.sizes.scan("/older");
  await app.sizes.scan("/parent");
  const coverage = (await app.sizes.treeTop("/older"))!.scanned_at + 1;
  await app.close();
  fs.unlinkSync(path.join(root, "empty/file"));
  fs.unlinkSync(path.join(root, "parent/gone/file"));
  fs.rmdirSync(path.join(root, "parent/gone"));

  const next = createAgent(config) as Agent;
  next.sizes.covers = (p) => p === "/older";
  next.sizes.watchedSince = () => coverage;
  const hold = deferred();
  next.jobs.create("other", "Foreground", () => hold.promise);
  const fill = next.jobs.onMountFillIdle!;
  const finished = deferred();
  next.jobs.onMountFillIdle = () => {
    fill();
    if (next.jobs.list().filter((j) => j.kind === "size" && j.state === "done").length === 3) finished.resolve();
  };
  try {
    for (const p of ["empty", "older", "parent/gone"]) {
      const read = await next.request(`/api/du?path=/${p}&cachedOnly=1`);
      assert.equal(read.status, 200);
      const answer = await read.json() as { stale: boolean; entries: { bytes: number }[] };
      assert.equal(answer.stale, true);
      assert.equal(answer.entries[0]!.bytes, 8);
    }
    assert.equal(next.jobs.list().filter((j) => j.kind === "size").length, 0);
  } finally {
    hold.resolve();
  }
  await finished.promise;
  assert.ok(next.jobs.list().filter((j) => j.kind === "size").every((j) => j.origin === "groups"));
  assert.equal((await next.sizes.treeTop("/empty"))?.tot.bytes, 0);
  assert.ok((await next.sizes.treeTop("/older"))!.scanned_at >= coverage);
  assert.equal(await next.sizes.treeTop("/parent/gone"), undefined);
});
