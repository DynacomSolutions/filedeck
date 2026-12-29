import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { loadConfig } from "../src/config.ts";
import type { Jobs } from "../src/jobs.ts";
import { mountFill } from "../src/mount-fill.ts";
import { fillMountPolicy, mountDevice, type FillMountPolicy } from "../src/mounts.ts";
import { resolveRead } from "../src/paths.ts";
import type { SizeStore } from "../src/size-store.ts";
import { createAgent, SizeStore as TestSizeStore, tmp } from "./size-store-support.ts";

type Agent = ReturnType<typeof createAgent> & { sizes: SizeStore; jobs: Jobs; startWatcher(): void; close(): Promise<void> };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup(env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, "coverage-"));
  const root = path.join(dir, "root");
  fs.mkdirSync(root);
  const config = loadConfig({
    FILEDECK_ROOT: root, FILEDECK_NODE: "test", FILEDECK_INDEX_DIR: dir,
    FILEDECK_PROC_MOUNTS: path.join(dir, "mounts"), FILEDECK_FANWATCH: "/no-helper",
    FILEDECK_GROUPS_FILL: "off", FILEDECK_DU_WAIT_MS: "0", FILEDECK_WALK_CPU_SHARE: "0", ...env,
  });
  const app = createAgent(config) as Agent;
  return { dir, root, app, config };
}

test("mount fill waits for idle and stores children of a newly mounted disk", async (t) => {
  const { dir, root, app } = setup();
  t.after(() => app.close());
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
  assert.deepEqual(app.jobs.list().filter((j) => j.kind === "size").map((j) => j.path), ["/projects"]);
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

test("failed repair preserves rows and repeated requests respect backoff", async (t) => {
  const { root, app } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "data/child"), { recursive: true });
  fs.writeFileSync(path.join(root, "data/child/file"), "contents");
  await app.sizes.scan("/data");
  const original = (await app.sizes.treeTop("/data"))!;
  const child = (await app.sizes.treeTop("/data/child"))!;
  app.sizes.covers = () => true;
  app.sizes.watchedSince = () => original.scanned_at + 1;
  const fsp = (await import("node:fs/promises")).default;
  const opendir = fsp.opendir;
  const readdir = fsp.readdir;
  t.mock.method(fsp, "opendir", async (p: string, options?: Parameters<typeof opendir>[1]) => {
    if (p === path.join(root, "data")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return opendir(p, options);
  });
  t.mock.method(fsp, "readdir", async (p: string, options?: Parameters<typeof readdir>[1]) => {
    if (p === path.join(root, "data")) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return readdir(p, options as never);
  });
  const evidence = new Map([["/data", { path: "/data", scannedAt: original.scanned_at }]]);
  const finished = deferred();
  const idle = app.jobs.onMountFillIdle!;
  app.jobs.onMountFillIdle = () => {
    idle();
    if (app.jobs.list().some((j) => j.path === "/data" && j.state === "failed")) finished.resolve();
  };
  app.sizes.onStaleCachedSize!(evidence);
  app.sizes.onStaleCachedSize!(evidence);
  await finished.promise;
  assert.equal((await app.sizes.treeTop("/data"))?.scanned_at, original.scanned_at);
  assert.equal((await app.sizes.treeTop("/data"))?.tot.bytes, 8);
  assert.equal((await app.sizes.treeTop("/data/child"))?.scanned_at, child.scanned_at);
  app.sizes.onStaleCachedSize!(evidence);
  idle();
  assert.equal(app.jobs.list().filter((j) => j.path === "/data").length, 1);
});

test("cached reads keep exhausted repair evidence on cooldown", { timeout: 5000 }, async (t) => {
  const { root, app, config } = setup();
  t.after(() => app.close());
  for (const p of ["data", "other"]) {
    fs.mkdirSync(path.join(root, p));
    fs.writeFileSync(path.join(root, p, "file"), "contents");
    await app.sizes.scan(`/${p}`);
    fs.unlinkSync(path.join(root, p, "file"));
  }
  const attempts: string[] = [];
  const fourth = deferred();
  const next = deferred();
  mountFill(config, app.jobs, app.sizes, {
    idle: () => true,
    onIdle() {},
    live: () => undefined,
    start(p, end) {
      attempts.push(p);
      queueMicrotask(() => {
        end(p === "/data" ? "failed" : "done");
        if (attempts.length === 4) fourth.resolve();
        if (attempts.length === 5) next.resolve();
      });
      return "started";
    },
  }, 1);
  const cached = async (p: string) => {
    const response = await app.request(`/api/du?path=${p}&cachedOnly=1`);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { stale?: boolean }).stale, true);
  };
  await cached("/data");
  await fourth.promise;
  await cached("/data");
  await cached("/other");
  await next.promise;
  assert.deepEqual(attempts, ["/data", "/data", "/data", "/data", "/other"]);
});

test("automatic walks do not enter a real same-device runtime bind", { timeout: 10_000 }, async (t) => {
  if (process.platform !== "linux") return t.skip("scan coverage: Linux bind mounts are required");
  const { spawnSync } = await import("node:child_process");
  const { dir, root, app } = setup();
  t.after(() => app.close());
  const source = path.join(root, "data");
  const bind = path.join(root, "var/lib/docker/bind");
  fs.mkdirSync(path.join(source, "child"), { recursive: true });
  fs.mkdirSync(bind, { recursive: true });
  fs.writeFileSync(path.join(source, "child/file"), "contents");
  const mounted = spawnSync("mount", ["--bind", source, bind], { encoding: "utf8" });
  if (mounted.status !== 0 && process.env.FILEDECK_REQUIRE_MOUNT !== "1" &&
      /permission denied|not permitted|must be superuser/i.test(mounted.stderr ?? "")) {
    return t.skip("scan coverage: bind mounts are not permitted here");
  }
  assert.ifError(mounted.error);
  assert.equal(mounted.status, 0, mounted.stderr);
  t.after(() => {
    const unmount = spawnSync("umount", [bind], { encoding: "utf8" });
    assert.equal(unmount.status, 0, unmount.stderr);
  });
  const point = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n").findLast((line) => line.split(" ")[4] === bind)!;
  assert.ok(point);
  const dev = mountDevice(fs.statSync(root, { bigint: true }).dev);
  fs.writeFileSync(path.join(dir, "mountinfo"), `1 0 ${dev} / / rw - ext4 /dev/fixture rw\n${point.replace(bind, "/var/lib/docker/bind")}\n`);
  const finished = deferred();
  mountFill(loadConfig({ FILEDECK_ROOT: root, FILEDECK_PROC_MOUNTS: path.join(dir, "mounts") }), app.jobs, app.sizes, (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan)();
  app.jobs.onMountFillIdle = () => {
    if (app.jobs.list().some((j) => j.path === "/" && j.state === "done")) finished.resolve();
  };
  await finished.promise;
  assert.equal((await app.sizes.treeTop("/"))?.tot.bytes, 8);
  assert.equal(await app.sizes.treeTop("/var/lib/docker/bind"), undefined);
});

test("the fill excludes a whole-filesystem runtime bind and admits a separate data disk", async (t) => {
  const { dir, root, app } = setup();
  t.after(() => app.close());
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    "1 0 8:1 / / rw - ext4 /dev/a rw",
    "2 1 8:1 / /var/lib/docker/alias rw - ext4 /dev/a rw",
    "3 1 8:2 / /var/lib/docker/disk rw - ext4 /dev/b rw",
  ].join("\n"));
  const policy = await fillMountPolicy(root, path.join(dir, "mounts"), "");
  assert.equal(policy.eligible("/var/lib/docker/alias/child"), false);
  assert.equal(policy.eligible("/var/lib/docker/disk/child"), true);
  assert.deepEqual(policy.mounts.map((m) => m.mountpoint), ["/", "/var/lib/docker/disk"]);
});

test("an automatic walk keeps marks below a same-device mount and cannot validate the skipped child", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  for (const p of ["data/mount/child", "data/other"]) {
    fs.mkdirSync(path.join(root, p), { recursive: true });
    fs.writeFileSync(path.join(root, p, "file"), "contents");
  }
  app.sizes.covers = () => true;
  app.sizes.quiet = () => true;
  app.sizes.watchedSince = () => 1;
  await app.sizes.scan("/data/mount/child", undefined, true);
  assert.equal(await app.sizes.vouches("/data/mount/child"), true);
  const old = (await app.sizes.treeTop("/data/mount/child"))!.scanned_at;
  app.sizes.markStale("/data/mount/child");
  app.sizes.markStale("/data/other");
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    "1 0 8:1 / /data rw - btrfs /dev/data rw",
    "2 1 8:1 /source /data/mount rw - btrfs /dev/data rw",
  ].join("\n"));
  const policy = await fillMountPolicy(root, config.procMounts, "");
  const result = await app.sizes.scanRead("/data", undefined, false, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
  });
  assert.equal(result.res.bytes, 8);
  assert.equal(app.sizes.markedSince("/data/mount/child", old), true);
  assert.equal(app.sizes.markedSince("/data/other", old), false);
  assert.equal(await app.sizes.vouches("/data"), false);
  assert.equal(await app.sizes.vouches("/data/other"), false);
  assert.equal(await app.sizes.vouches("/data/mount/child"), false);
});

test("automatic scans accept a stat device change inside a data mount", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  const sub = path.join(root, "data/sub");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "file"), "subvolume");
  fs.mkdirSync(path.join(sub, "nested"));
  fs.writeFileSync(path.join(sub, "nested/file"), "nested mount");
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    "1 0 8:1 / /data rw - btrfs /dev/data rw",
    "2 1 8:2 / /data/sub/nested rw - ext4 /dev/nested rw",
  ].join("\n"));
  const lstat = fs.promises.lstat.bind(fs.promises);
  t.mock.method(fs.promises, "lstat", async (...args: Parameters<typeof lstat>) => {
    const st = await lstat(...args);
    if (args[0] === sub && typeof st.dev === "number") st.dev += 1;
    return st;
  });
  const policy = await fillMountPolicy(root, config.procMounts, "");
  const scan = (p: string) => app.sizes.scanRead(p, undefined, false, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
  });
  const filled = await scan("/data");
  assert.equal(filled.res.bytes, 9);
  assert.deepEqual(await app.sizes.scan("/data", undefined, true), filled.res);
  const stat = fs.promises.stat.bind(fs.promises);
  t.mock.method(fs.promises, "stat", async (...args: Parameters<typeof stat>) => {
    const st = await stat(...args);
    if (args[0] === sub && typeof st.dev === "number") st.dev += 1;
    return st;
  });
  fs.appendFileSync(path.join(sub, "file"), "grow");
  assert.equal((await app.sizes.scan("/data/sub", undefined, true)).bytes, 13);
  assert.equal((await app.sizes.treeTop("/data"))?.tot.bytes, 13);
  fs.truncateSync(path.join(sub, "file"), 9);
  await app.sizes.scan("/data/sub", undefined, true);
  assert.equal((await app.sizes.treeTop("/data/sub"))?.dev, fs.statSync(sub).dev + 1);
  assert.equal((await scan("/data/sub/nested")).res.bytes, 12);
  const response = await app.request("/api/du?path=/data&depth=3&cachedOnly=1&oneFileSystem=1");
  assert.equal(response.status, 200);
  const { entries } = await response.json() as { entries: { path: string; bytes: number }[] };
  assert.deepEqual(entries.map(({ path, bytes }) => [path, bytes]), [["/data", 9], ["/data/sub", 9]]);

  // A bind is a separate mount even when its device matches the parent.
  const bind = path.join(root, "data", "bind");
  fs.mkdirSync(bind);
  fs.writeFileSync(path.join(bind, "file"), "bind");
  fs.appendFileSync(path.join(dir, "mountinfo"), "\n3 1 8:1 /alias /data/bind rw - btrfs /dev/data rw\n");
  assert.equal((await app.sizes.scan("/data", undefined, true)).bytes, 9);
  const foreground = await app.request("/api/du?path=/data&depth=1&cachedOnly=1&oneFileSystem=1");
  const answer = await foreground.json() as { entries: { path: string; bytes: number }[] };
  assert.ok(answer.entries.every((entry) => entry.path !== "/data/bind"));

});

for (const tableAvailable of [true, false]) {
  test(`a new device is skipped when the refreshed mount table is ${tableAvailable ? "excluded" : "unavailable"}`, async (t) => {
    const { dir, root, app, config } = setup();
    t.after(() => app.close());
    const nested = path.join(root, "ordinary/new");
    fs.mkdirSync(path.join(nested, "child"), { recursive: true });
    fs.writeFileSync(path.join(nested, "child/file"), "excluded");
    fs.writeFileSync(path.join(root, "ordinary/file"), "kept");
    const table = path.join(dir, "mountinfo");
    const original = "1 0 8:1 / / rw - btrfs /dev/data rw\n";
    fs.writeFileSync(table, original);
    const policy = await fillMountPolicy(root, config.procMounts, "");
    const lstat = fs.promises.lstat.bind(fs.promises);
    const opendir = fs.promises.opendir.bind(fs.promises);
    const readdir = fs.promises.readdir.bind(fs.promises);
    t.mock.method(fs.promises, "lstat", async (...args: Parameters<typeof lstat>) => {
      assert.ok(!String(args[0]).startsWith(nested + "/"), "the walker probed a child of the mount");
      const st = await lstat(...args);
      if (args[0] === nested && typeof st.dev === "number") {
        if (tableAvailable) fs.writeFileSync(table, original + "2 1 0:50 / /ordinary/new rw - tmpfs tmpfs rw\n");
        else fs.unlinkSync(table);
        st.dev += 1;
      }
      return st;
    });
    t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
      assert.ok(!String(args[0]).startsWith(nested), "the walker opened the mount");
      return opendir(...args);
    });
    t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
      assert.ok(!String(args[0]).startsWith(nested), "the walker read the mount");
      return readdir(...args);
    });
    const scan = app.sizes.scanRead("/ordinary", undefined, false, undefined, undefined, undefined, {
      policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
    });
    if (tableAvailable) assert.equal((await scan).res.bytes, 4);
    else {
      await assert.rejects(scan, { status: 409 });
      assert.equal(await app.sizes.treeTop("/ordinary"), undefined);
    }
  });
}

for (const when of ["during", "at the end of"] as const) {
  test(`an automatic scan detects a same-device bind added ${when} the walk`, async (t) => {
    const { dir, root, app, config } = setup();
    t.after(() => app.close());
    const sizes = new TestSizeStore(path.join(dir, "late-bind.db"), {
      root, ttlMs: 60_000, maxEntries: 100, commitChunk: 1, cpuShare: 0,
    });
    t.after(() => sizes.close());
    const tree = path.join(root, "tree");
    fs.mkdirSync(path.join(tree, "bind/child"), { recursive: true });
    fs.writeFileSync(path.join(tree, "file"), "kept");
    fs.writeFileSync(path.join(tree, "bind/child/file"), "excluded");
    const table = path.join(dir, "mountinfo");
    const dev = mountDevice(BigInt(fs.statSync(tree).dev));
    fs.writeFileSync(table, `1 0 ${dev} / / rw - ext4 /dev/data rw\n`);
    const initial = await fillMountPolicy(root, config.procMounts, "");
    fs.appendFileSync(table, `2 1 ${dev} /elsewhere /tree/bind rw - ext4 /dev/data rw\n`);
    const current = await fillMountPolicy(root, config.procMounts, "");
    let clock = 0;
    let opened = 0;
    let refreshes = 0;
    let published = false;
    t.mock.method(performance, "now", () => clock);
    const policy = {
      ...initial,
      refresh: async () => {
        refreshes++;
        const row = await sizes.treeTop("/tree");
        published ||= !!row && !row.partial;
        return current;
      },
    };
    const onDirRead = (p: unknown) => {
      if (p === tree) {
        opened++;
        if (when === "during") clock += 1000;
      }
      if (when === "during") assert.ok(!String(p).startsWith(path.join(tree, "bind")));
    };
    const opendir = fs.promises.opendir.bind(fs.promises);
    const readdir = fs.promises.readdir.bind(fs.promises);
    t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
      onDirRead(args[0]);
      return opendir(...args);
    });
    t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
      onDirRead(args[0]);
      return readdir(...args);
    });
    const options = {
      policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
      run: { resume: { stamps: [] as number[], mountRetry: false } },
    };
    const scan = (snapshot: FillMountPolicy) => sizes.scanRead("/tree", undefined, false, undefined, undefined, undefined, {
      ...options, policy: snapshot,
    });
    await assert.rejects(scan(policy), { status: 409 });
    assert.equal(options.run.resume.mountRetry, true);
    assert.equal(await sizes.treeTop("/tree/bind"), undefined);
    const result = await scan(current);
    assert.equal(result.res.bytes, 4);
    assert.equal(result.res.mountsSkipped, 1);
    assert.equal(opened, 2);
    assert.equal(published, false, "the attempted aggregate must not be final");
    assert.equal(await sizes.treeTop("/tree/bind"), undefined);
    assert.equal(refreshes, 1);
    assert.equal((await sizes.treeTop("/tree"))?.tot.bytes, 4);
  });
}

test("a foreground retry skips a same-device bind discovered during the walk", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "tree/bind"), { recursive: true });
  fs.writeFileSync(path.join(root, "tree/file"), "kept");
  fs.writeFileSync(path.join(root, "tree/bind/file"), "excluded");
  const table = path.join(dir, "mountinfo");
  const dev = mountDevice(BigInt(fs.statSync(root).dev));
  fs.writeFileSync(table, `1 0 ${dev} / / rw - ext4 /dev/data rw\n`);
  const initial = await fillMountPolicy(root, config.procMounts, "");
  fs.appendFileSync(table, `2 1 ${dev} /elsewhere /tree/bind rw - ext4 /dev/data rw\n`);
  const sizes = new TestSizeStore(":memory:", {
    root, ttlMs: 60_000, maxEntries: 100, mountPolicy: async () => initial,
  });
  t.after(() => sizes.close());
  const result = await sizes.scan("/tree", undefined, true);
  assert.equal(result.bytes, 4);
  assert.equal(result.mountsSkipped, 1);
});

test("a walk finishes 2,000 sibling Btrfs subvolumes within one refresh window", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  const tree = path.join(root, "tree");
  fs.mkdirSync(tree);
  for (let i = 0; i < 2000; i++) fs.mkdirSync(path.join(tree, String(i)));
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / / rw - btrfs /dev/data rw\n");
  const initial = await fillMountPolicy(root, config.procMounts, "");
  let refreshes = 0;
  let clock = 0;
  const policy = { ...initial, refresh: async () => { refreshes++; return initial; } };
  t.mock.method(performance, "now", () => clock);
  const lstat = fs.promises.lstat.bind(fs.promises);
  t.mock.method(fs.promises, "lstat", async (...args: Parameters<typeof lstat>) => {
    const st = await lstat(...args);
    const index = path.relative(tree, String(args[0]));
    if (/^\d+$/.test(index) && typeof st.dev === "number") {
      st.dev += Number(index) + 1;
      clock += 0.1;
    }
    return st;
  });
  const result = await app.sizes.scanRead("/tree", undefined, false, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
    run: { resume: { stamps: [] }, budgetMs: 300 },
  });
  assert.equal(result.res.dirs, 2000);
  assert.equal(result.res.mountsSkipped, 0);
  assert.equal(refreshes, 2);
});

test("configured group walks skip denied children and same-device binds", async (t) => {
  const { dir, root, app } = setup({ FILEDECK_SCAN_DENY: "/data/denied" });
  t.after(() => app.close());
  for (const p of ["data/allowed", "data/denied/child", "data/bind/child"]) {
    fs.mkdirSync(path.join(root, p), { recursive: true });
    fs.writeFileSync(path.join(root, p, "file"), "abc");
  }
  const dev = mountDevice(fs.statSync(root, { bigint: true }).dev);
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    `1 0 ${dev} / /data rw - ext4 /dev/data rw`,
    `2 1 ${dev} /source /data/bind rw - ext4 /dev/data rw`,
  ].join("\n"));
  const opendir = fs.promises.opendir.bind(fs.promises);
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
    assert.ok(!["denied", "bind"].some((p) => String(args[0]).startsWith(path.join(root, "data", p))));
    return opendir(...args);
  });
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
    assert.ok(!["denied", "bind"].some((p) => String(args[0]).startsWith(path.join(root, "data", p))));
    return readdir(...args);
  });
  const groupScan = (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan;
  const outcome = await new Promise<string>((resolve) => {
    assert.equal(groupScan.start("/data", resolve), "started");
  });
  assert.equal(outcome, "done");
  const response = await app.request("/api/du?path=/data&depth=3&cachedOnly=1&oneFileSystem=1");
  assert.equal(response.status, 200);
  const { entries } = await response.json() as { entries: { path: string; bytes: number }[] };
  assert.deepEqual(entries.map(({ path, bytes }) => [path, bytes]), [["/data", 3], ["/data/allowed", 3]]);
});

test("the mount layout for a root walk includes new nested mounts", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  const table = path.join(dir, "mountinfo");
  fs.writeFileSync(table, "1 0 8:1 / / rw - ext4 /dev/data rw\n");
  const initial = await fillMountPolicy(root, config.procMounts, "");
  fs.appendFileSync(table, "2 1 8:2 / /data/child rw - ext4 /dev/child rw\n");
  const current = await initial.refresh();
  assert.ok(current);
  assert.notEqual(current.layout("/", true), initial.layout("/", true));
  assert.equal(current.layout("/other", true), initial.layout("/other", true));
});

const KUBELET_POD = "2 1 0:30 / /var/lib/kubelet/pods/x rw - tmpfs tmpfs rw\n";
const NESTED_BASE = "2 1 8:2 / /data rw - ext4 /dev/other rw\n";
const NESTED_INNER = "3 2 8:3 / /data/inner/x rw - ext4 /dev/inner rw\n";

/**
 * Scan `/` with a mount line that joins the table during the walk. A fill walk stops with 409 and asks for a mount
 * retry. A foreground walk restarts once, so it walks twice.
 */
async function scanWithMountChange(t: TestContext, automatic: boolean, base: string, added: string) {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "var/lib/kubelet/pods/x"), { recursive: true });
  fs.writeFileSync(path.join(root, "var/lib/kubelet/pods/x/file"), "pod");
  fs.mkdirSync(path.join(root, "data/inner/x"), { recursive: true });
  fs.writeFileSync(path.join(root, "keep"), "kept");
  fs.mkdirSync(path.join(root, "bindme"));
  fs.writeFileSync(path.join(root, "bindme/file"), "bound");
  const table = path.join(dir, "mountinfo");
  fs.writeFileSync(table, `1 0 8:1 / / rw - ext4 /dev/data rw\n${base}`);
  const initial = await fillMountPolicy(root, config.procMounts, "");
  fs.appendFileSync(table, added);
  const run = { resume: { stamps: [] as number[], mountRetry: false } };
  let sizes: SizeStore = app.sizes;
  if (!automatic) {
    sizes = new TestSizeStore(":memory:", { root, ttlMs: 60_000, maxEntries: 100, mountPolicy: async () => initial });
    t.after(() => sizes.close());
  }
  const walk = t.mock.method(sizes as unknown as { walk(): Promise<unknown> }, "walk");
  let result: { mountsSkipped?: number } | undefined;
  let status: number | undefined;
  try {
    result = automatic
      ? (await sizes.scanRead("/", undefined, false, undefined, undefined, undefined, {
        policy: initial, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false, run,
      })).res
      : await sizes.scan("/", undefined, true);
  } catch (e) {
    status = (e as { status?: number }).status;
  }
  return { result, status, walks: walk.mock.callCount(), mountRetry: run.resume.mountRetry };
}

for (const automatic of [true, false]) {
  const kind = automatic ? "an automatic" : "a foreground";
  const unchanged = (out: Awaited<ReturnType<typeof scanWithMountChange>>) => {
    assert.ok(out.result, `finished: ${out.status}`);
    assert.equal(out.walks, 1, "the walk ran once and never restarted");
    assert.equal(out.mountRetry, false);
  };
  test(`a mount under a hidden prefix does not stop ${kind} walk of the root`, async (t) => {
    unchanged(await scanWithMountChange(t, automatic, "", KUBELET_POD));
  });

  test(`a mount inside a nested mount that is not entered does not stop ${kind} walk`, async (t) => {
    unchanged(await scanWithMountChange(t, automatic, NESTED_BASE, NESTED_INNER));
  });

  test(`a mount in a reachable path still stops ${kind} walk`, async (t) => {
    const dev = mountDevice(BigInt(fs.statSync(os.tmpdir()).dev));
    const out = await scanWithMountChange(t, automatic, "", `2 1 ${dev} /elsewhere /bindme rw - ext4 /dev/data rw\n`);
    if (automatic) {
      assert.equal(out.status, 409);
      assert.equal(out.mountRetry, true);
      return;
    }
    // the walk stops, restarts and skips the new bind
    assert.equal(out.walks, 2);
    assert.equal(out.result?.mountsSkipped, 1);
  });
}

test("the layout ignores unreachable mounts below the scan root", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  const table = path.join(dir, "mountinfo");
  fs.writeFileSync(table, `1 0 8:1 / / rw - ext4 /dev/data rw\n${NESTED_BASE}`);
  const before = await fillMountPolicy(root, config.procMounts, "");
  fs.appendFileSync(table, KUBELET_POD + NESTED_INNER);
  const after = await before.refresh();
  assert.ok(after);
  for (const automatic of [true, false]) assert.equal(after.layout("/", automatic), before.layout("/", automatic));
  assert.notEqual(after.layout("/data/inner", true), before.layout("/data/inner", true), "a root inside the nested mount sees it");
});

test("a mount that changes during its walk backs off and is queued again after the last try", { timeout: 5000 }, async (t) => {
  const { dir, app, config } = setup();
  t.after(() => app.close());
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / /a rw - ext4 /dev/d rw\n");
  const starts: number[] = [];
  const done = deferred();
  const reload = mountFill(config, app.jobs, app.sizes, {
    idle: () => true,
    onIdle() {},
    live: () => undefined,
    start(_p, end, _scan, run) {
      starts.push(performance.now());
      queueMicrotask(() => {
        if (starts.length === 6) {
          done.resolve();
          return end("done");
        }
        if (run) run.resume.mountRetry = true;
        end("failed");
      });
      return "started";
    },
  }, 300, 20);
  reload();
  await done.promise;
  const gaps = starts.slice(1).map((at, i) => at - starts[i]!);
  // 20 ms, 40 ms and 80 ms between the tries, then the longer wait before the queued-again try
  assert.ok(gaps[0]! >= 18 && gaps[1]! >= 38 && gaps[2]! >= 78, `short back-off ${gaps}`);
  assert.ok(gaps[3]! >= 290, `queued again after the last try ${gaps}`);
});

test("a timed-out fill resumes completed branches and excludes foreground pauses from its deadline", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  for (const p of ["tree/a/child", "tree/b/child"]) {
    fs.mkdirSync(path.join(root, p), { recursive: true });
    fs.writeFileSync(path.join(root, p, "file"), "abc");
  }
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / / rw - ext4 /dev/data rw\n");
  const policy = await fillMountPolicy(root, config.procMounts, "");
  const run = { resume: { stamps: [] }, budgetMs: 100 };
  let clock = 0;
  let retry = false;
  let paused = false;
  let completed: string | undefined;
  t.mock.method(performance, "now", () => clock);
  const onBranchRead = (target: unknown) => {
    const p = path.relative(root, String(target));
    if (p === "tree/a" || p === "tree/b") {
      if (!retry && completed) clock += 100;
      else if (!retry) completed = p;
      else {
        assert.notEqual(p, completed, "the retry reopened a completed branch");
        clock += 25;
      }
    }
  };
  const opendir = fs.promises.opendir.bind(fs.promises);
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
    onBranchRead(args[0]);
    return opendir(...args);
  });
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
    onBranchRead(args[0]);
    return readdir(...args);
  });
  const scan = () => app.sizes.scanRead("/tree", undefined, false, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: true, run,
    foregroundRunning: () => {
      if (!retry || paused) return false;
      paused = true;
      clock += 1000;
      return true;
    },
  });
  await assert.rejects(scan(), { status: 504 });
  assert.ok(completed);
  const saved = await app.sizes.treeTop("/" + completed);
  assert.equal(saved?.tot.bytes, 3);
  assert.equal(await app.sizes.treeTop("/tree"), undefined);
  retry = true;
  const result = await scan();
  assert.equal(paused, true);
  assert.equal(result.read, 3);
  assert.equal(result.res.bytes, 6);
  assert.equal((await app.sizes.treeTop("/" + completed))?.scanned_at, saved?.scanned_at);
});

test("a walk deadline returns an error and does not publish a result", async (t) => {
  const { root, app } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "tree"));
  const { SizeStore } = await import("../src/size-store.ts");
  const sizes = new SizeStore(":memory:", { root, ttlMs: 100, maxEntries: 100, walkTimeoutMs: 0 });
  t.after(() => sizes.close());
  await assert.rejects(sizes.scan("/tree"), { status: 504, message: "size scan exceeded its time limit. Try again." });
  assert.equal(await sizes.treeTop("/tree"), undefined);
});

test("mount fill skips a bind whose source is denied", { timeout: 5000 }, async (t) => {
  const { dir, app, config } = setup({ FILEDECK_SCAN_DENY: "/data/private" });
  t.after(() => app.close());
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    "1 0 8:1 / /data rw - ext4 /dev/data rw",
    "2 1 8:1 /private /archive rw - ext4 /dev/data rw",
    "3 0 8:2 / /backup rw - ext4 /dev/backup rw",
    "4 0 8:3 / /var/lib/docker rw - ext4 /dev/runtime rw",
    "5 4 8:3 /layer /layers rw - ext4 /dev/runtime rw",
  ].join("\n"));
  const started: string[] = [];
  const backup = deferred();
  const reload = mountFill(config, app.jobs, app.sizes, {
    ...((app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan),
    start(p, end) {
      started.push(p);
      queueMicrotask(() => { end("done"); backup.resolve(); });
      return "started";
    },
  });
  reload();
  await backup.promise;
  assert.deepEqual(started, ["/backup"]);
});

test("mount fill serialises disjoint and overlapping walks", { timeout: 10000 }, async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "a/child"), { recursive: true });
  fs.mkdirSync(path.join(root, "b"));
  fs.writeFileSync(path.join(dir, "mountinfo"), [
    "1 0 8:1 / /a rw - ext4 /dev/a rw",
    "2 1 8:2 / /a/child rw - ext4 /dev/child rw",
    "3 0 8:3 / /b rw - ext4 /dev/b rw",
  ].join("\n"));
  const done = deferred();
  const completed: string[] = [];
  let active = 0, peak = 0;
  const host = (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan;
  const reload = mountFill(config, app.jobs, app.sizes, {
    ...host,
    start(p, end, scan, run) {
      peak = Math.max(peak, ++active);
      return host.start(p, (outcome) => {
        active--;
        if (outcome === "done") completed.push(p);
        end(outcome);
        if (completed.length === 3) done.resolve();
      }, scan, run);
    },
  });
  // Hold each directory open past the scheduler's yield so a second
  // disjoint walk would overlap the first if it were allowed to start.
  const opendir = fs.promises.opendir.bind(fs.promises);
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, "opendir", async (...args: Parameters<typeof opendir>) => {
    await new Promise(resolve => setTimeout(resolve, 75));
    return opendir(...args);
  });
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
    await new Promise(resolve => setTimeout(resolve, 75));
    return readdir(...args);
  });
  reload();
  await done.promise;
  assert.equal(peak, 1);
  assert.deepEqual(completed.sort(), ["/a", "/a/child", "/b"]);
});

test("only automatic walks sleep in proportion to work and exclude the pause from their budget", async t => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "tree"));
  fs.writeFileSync(path.join(root, "tree/file"), "abc");
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / / rw - ext4 /dev/data rw\n");
  const policy = await fillMountPolicy(root, config.procMounts, "");
  const store = new TestSizeStore(":memory:", { root, ttlMs: 60_000, maxEntries: 1000 });
  let now = 0;
  const waits: number[] = [];
  t.mock.method(performance, "now", () => now);
  const lstat = fs.promises.lstat.bind(fs.promises);
  t.mock.method(fs.promises, "lstat", async (...args: Parameters<typeof lstat>) => {
    if (String(args[0]).endsWith("/tree/file")) now += 12;
    return lstat(...args);
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => {
    waits.push(ms);
    now += ms;
    return timer(fn, 0);
  });
  const result = await store.scanRead("/tree", undefined, true, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: false, foregroundRunning: () => false,
    run: { resume: { stamps: [] }, budgetMs: 20 },
  });
  assert.equal(result.res.bytes, 3);
  assert.deepEqual(waits, [1188]);
  assert.equal(store.fillPacedMs, 1188);
  waits.length = 0;
  assert.equal((await store.scan("/tree", undefined, true)).bytes, 3);
  assert.deepEqual(waits, []);
});

test("watcher readiness reassesses a known mount filled before coverage began", { timeout: 10000 }, async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "data/child"), { recursive: true });
  const file = path.join(root, "data/child/file");
  fs.writeFileSync(file, "before");
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / /data rw - ext4 /dev/data rw\n");
  const first = deferred();
  const covered = deferred();
  let completed = 0;
  const host = (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan;
  const reload = mountFill(config, app.jobs, app.sizes, {
    ...host,
    start(p, end, scan, run) {
      return host.start(p, (outcome) => {
        end(outcome);
        (++completed === 1 ? first : covered).resolve();
      }, scan, run);
    },
  });
  reload();
  await first.promise;
  const old = await app.sizes.treeTop("/data");
  assert.equal(old?.tot.bytes, 6);
  fs.appendFileSync(file, " grew");
  app.sizes.watchedSince = () => old!.scanned_at + 1;
  reload();
  await covered.promise;
  assert.equal((await app.sizes.treeTop("/data"))?.tot.bytes, 11);
});

test("mount fill rotates cancellations, retries a failure and admits a replacement during backoff", { timeout: 5000 }, async (t) => {
  const { dir, app, config } = setup();
  t.after(() => app.close());
  const table = path.join(dir, "mountinfo");
  const mounts = (id: number) => ["/a", "/b", "/cold"].map((p, i) => `${id + i} 0 8:${i + 1} / ${p} rw - ext4 /dev/d${i} rw`).join("\n");
  fs.writeFileSync(table, mounts(1));
  const attempts: string[] = [];
  const terminal = deferred();
  let reload: () => void;
  reload = mountFill(config, app.jobs, app.sizes, {
    idle: () => true,
    onIdle() {},
    live: () => undefined,
    start(p, end, scan) {
      attempts.push(p);
      const n = attempts.length;
      queueMicrotask(() => {
        if (n === 1 || n === 2 || n === 4) return end("canceled");
        if (n === 6) return end("failed");
        if (n === 7) {
          fs.writeFileSync(table, mounts(31));
          end("failed");
          reload();
          return;
        }
        if (scan?.identity?.startsWith('["31",')) terminal.resolve();
        end("done");
      });
      return "started";
    },
  }, 50);
  let deadline: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    deadline = setTimeout(() => reject(new Error("the replacement mount did not start")), 4500);
  });
  try {
    reload();
    await Promise.race([terminal.promise, timedOut]);
    assert.deepEqual(attempts.slice(0, 8), ["/a", "/b", "/cold", "/a", "/b", "/a", "/a", "/a"]);
  } finally {
    clearTimeout(deadline);
  }
});

test("an explicit non-fresh du queues its scan while an automatic ancestor scan waits", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "data/child"), { recursive: true });
  await app.sizes.scan("/data/child");
  fs.writeFileSync(path.join(dir, "mountinfo"), "1 0 8:1 / /data rw - ext4 /dev/data rw\n");
  const policy = await fillMountPolicy(root, config.procMounts, config.kubeletPodsDir);
  const release = app.sizes.tryLock("/data")!;
  assert.ok(release);
  try {
    const groupScan = (app.sizes as SizeStore & { groupScan: Parameters<typeof mountFill>[3] }).groupScan;
    const ended = deferred();
    assert.equal(groupScan.start("/data", ended.resolve, { identity: policy.identity("/data") }), "started");
    const fill = app.jobs.list().find((j) => j.path === "/data")!;
    assert.equal(fill.state, "queued");
    const response = await app.request("/api/du?path=/data/child");
    assert.equal(response.status, 202);
    const explicit = app.jobs.list().find((j) => j.path === "/data/child")!;
    assert.equal(explicit.origin, "cli");
    await ended.promise;
    assert.equal(app.jobs.get(fill.id)?.state, "canceled");
  } finally {
    release();
  }
});

test("cached rows of a missing folder answer topConsumers requests like cachedOnly requests", async (t) => {
  const { root, app } = setup();
  t.after(() => app.close());
  fs.mkdirSync(path.join(root, "gone/sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "gone/sub/file"), "abc");
  await app.sizes.scan("/gone");
  fs.rmSync(path.join(root, "gone"), { recursive: true });
  const response = await app.request("/api/du?path=/gone&depth=2&cachedOnly=1&topConsumers=1");
  assert.equal(response.status, 200);
  const { entries, stale } = await response.json() as { entries: { path: string }[]; stale?: boolean };
  assert.deepEqual(entries.map((e) => e.path), ["/gone", "/gone/sub"]);
  assert.equal(stale, true);
});

test("applyChanged marks folder stale and refuses to commit when the mount table becomes unreadable", async (t) => {
  const { dir, root, app, config } = setup();
  t.after(() => app.close());
  const d = path.join(root, "d");
  fs.mkdirSync(path.join(d, "bind"), { recursive: true });
  fs.writeFileSync(path.join(d, "keep"), "elevenbytes");
  fs.writeFileSync(path.join(d, "bind/big"), "x".repeat(5000));
  const dev = mountDevice(BigInt(fs.statSync(d).dev));
  const table = path.join(dir, "mountinfo");
  fs.writeFileSync(table, [
    `1 0 ${dev} / / rw - ext4 /dev/data rw`,
    `2 1 ${dev} /elsewhere /d/bind rw - ext4 /dev/data rw`,
  ].join("\n") + "\n");
  const policy = await fillMountPolicy(root, config.procMounts, "");
  await app.sizes.scanRead("/d", undefined, false, undefined, undefined, undefined, {
    policy, needed: async () => true, denied: () => false, skipCurrent: true, foregroundRunning: () => false,
  });
  assert.equal((await app.sizes.treeTop("/d"))?.tot.bytes, 11);
  // Warm watchPolicy via applyChanged, then remove the mount table so refresh() returns undefined.
  fs.writeFileSync(path.join(d, "keep"), "elevenbytes!");
  assert.equal(await app.sizes.applyChanged("/d"), true);
  assert.equal((await app.sizes.treeTop("/d"))?.tot.bytes, 12);
  fs.unlinkSync(table);
  fs.writeFileSync(path.join(d, "keep"), "thirteenbytes");
  assert.equal(await app.sizes.applyChanged("/d"), true);
  // Totals must NOT absorb the 5000-byte bind mount, and /d must be marked stale.
  assert.equal((await app.sizes.treeTop("/d"))?.tot.bytes, 12);
  const res = await app.request("/api/du?path=/d&cachedOnly=1");
  assert.equal(res.status, 200);
  const body = await res.json() as { stale?: boolean; entries: { path: string; bytes: number }[] };
  assert.equal(body.entries.find((e) => e.path === "/d")?.bytes, 12);
  assert.equal(body.stale, true);
});
