// The fill of the group sizes on a real agent: rules loaded (at start, or when the rules file changes) queue size scans of the lowest priority for the
// folders that have no stored size; the panel's data says "queued" or "scanning" for them; once stored, the watcher keeps the sizes.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import type { GroupFill } from "../src/group-fill.ts";
import type { GroupRulesFile } from "../src/group-rules.ts";
import type { Jobs } from "../src/jobs.ts";
import type { SizeStore } from "../src/size-store.ts";
import type { StorageNode } from "../src/group-types.ts";
import { createAgent, sleep, tmp, at } from "./size-store-support.ts";

type Agent = ReturnType<typeof createAgent> & { jobs: Jobs; groupFill: GroupFill; groupRules: GroupRulesFile; sizes: SizeStore; startWatcher(): void };
const hang = (ctl: { signal: AbortSignal }) => new Promise<void>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))));
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400 && !(await ok()); i++) await sleep(25);
  assert.ok(await ok(), "the state was not reached");
};

/** An agent on a temporary root with a mount table of one disk, group rules in a file, and the folders `a` and `b` (the names in `folders`) below `data`. */
function setup(folders: string[], env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, "fill-"));
  const data = path.join(dir, "data");
  for (const sub of folders) {
    fs.mkdirSync(path.join(data, sub), { recursive: true });
    fs.writeFileSync(path.join(data, sub, "file"), sub.repeat(3000));
  }
  // a mount table with one real looking disk, so the engine counts the root filesystem as storage
  fs.mkdirSync(path.join(dir, "proc"));
  fs.writeFileSync(path.join(dir, "proc", "mountinfo"), "36 1 8:1 / / rw - ext4 /dev/fakedisk rw\n");
  fs.writeFileSync(path.join(dir, "proc", "mounts"), "/dev/fakedisk / ext4 rw 0 0\n");
  const rulesFile = path.join(dir, "rules.json");
  const write = (rules: { name: string; paths: string[] }[]) => fs.writeFileSync(rulesFile, JSON.stringify({ t: rules }));
  write(folders.map((f) => ({ name: f.toUpperCase(), paths: [path.join(data, f)] })));
  const config = loadConfig({
    FILEDECK_ROOT: "/", FILEDECK_NODE: "t", FILEDECK_INDEX_DIR: path.join(dir, "idx"), FILEDECK_FANWATCH: "/nonexistent-helper",
    FILEDECK_PROC_MOUNTS: path.join(dir, "proc", "mounts"), FILEDECK_GROUPS_FILE: rulesFile, FILEDECK_EVENTS_JOURNAL_BYTES: "0", FILEDECK_MOUNT_FILL: "off", ...env,
  } as never);
  const agent = createAgent(config) as unknown as Agent;
  return { config, dir, data, rulesFile, write, agent, fills: () => agent.jobs.list().filter((j) => j.origin === "groups") };
}

test("a person who asks for the folder of a fill scan joins it, and the scan takes their origin; FILEDECK_GROUPS_FILL=off makes no scan", async () => {
  const f = setup(["a"]);
  const a = path.join(f.data, "a");
  for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(a, `entry-${i}`), "x");
  const lock = f.agent.sizes.tryLock(a)!; // the lock of the folder is taken: the fill scan waits for it, queued
  assert.ok(lock);
  f.agent.startWatcher();
  await until(() => f.fills().length === 1);
  const fill = f.fills()[0]!;
  assert.equal(fill.state, "queued");
  const joined = await f.agent.request("/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: a }) });
  assert.equal(((await joined.json()) as { id: string }).id, fill.id, "the request joined the scan that was queued");
  assert.equal(f.agent.jobs.get(fill.id)?.origin, "ui", "it has the origin of the person now, and no longer the lowest priority");
  lock();
  await until(() => f.agent.jobs.get(fill.id)?.state === "done");

  const off = setup(["a"], { FILEDECK_GROUPS_FILL: "off" });
  off.agent.startWatcher();
  await sleep(300);
  assert.deepEqual(off.fills(), []);
  assert.equal(off.agent.groupFill.pending.length, 0);
  off.write([{ name: "A", paths: [path.join(off.data, "a")] }, { name: "N", paths: [path.join(off.data, "n")] }]);
  await sleep(300);
  assert.equal(off.agent.groupRules.current.length, 2, "the rules still follow the file");
  assert.deepEqual(off.fills(), [], "a rules change makes no scan either");
});

test("a person's scan of the parent folder cancels a fill scan that waits for its lock: the folder goes back in the list, and is dropped when the person's scan stored it", async () => {
  const f = setup(["a"]);
  const a = path.join(f.data, "a");
  const lock = f.agent.sizes.tryLock(a)!; // the fill scan of `a` waits for this lock
  f.agent.startWatcher();
  await until(() => f.fills().length === 1);
  const fill = f.fills()[0]!;
  const parent = await f.agent.request("/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: f.data }) });
  const parentId = ((await parent.json()) as { id: string }).id;
  await until(() => f.agent.jobs.get(fill.id)?.state === "canceled");
  assert.notEqual(parentId, fill.id, "the person's scan is its own job");
  lock();
  await until(() => f.agent.jobs.get(parentId)?.state === "done");
  await until(() => f.agent.groupFill.pending.length === 0);
  await sleep(100);
  assert.equal(f.fills().length, 1, "the folder was dropped, not scanned again: the parent scan stored it");
  assert.equal(f.agent.jobs.get(fill.id)?.state, "canceled");
  const shown = ((await (await f.agent.request("/api/groups")).json()) as StorageNode).drives.flatMap((d) => d.groups).filter((g) => g.name === "A");
  assert.ok(shown.every((g) => !g.notStored && g.bytes > 0));
});

test("at start only the folders with no stored size are scanned; the stale ones come with the load after the watcher is ready", async () => {
  const f = setup(["a", "b"], { FILEDECK_INDEX_REVALIDATE_MS: "0" });
  const a = path.join(f.data, "a");
  // `a` has a stored size, and without the watcher it is not vouched for: it looks stale
  const first = await f.agent.request("/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: a }) });
  const id = ((await first.json()) as { id: string }).id;
  await until(() => f.agent.jobs.get(id)?.state === "done");
  f.agent.startWatcher();
  await until(() => f.fills().length === 1 && f.fills()[0]!.state === "done");
  assert.deepEqual(f.fills().map((j) => j.title), ["Size of b"], "the stale folder was not walked at start");
  // the load that the watcher's ready event makes (the helper is off here, so it is made by hand)
  assert.deepEqual(await f.agent.groupFill.load(f.agent.groupRules.current), [a]);
  await until(() => f.fills().length === 2 && f.fills().every((j) => j.state === "done"));
});

test("rules loaded at start queue the folders without a size at the lowest priority; a rules change queues only the new folder", async () => {
  const { data, rulesFile, write, agent, fills } = setup(["a", "b"]);
  const groups = async () => ((await (await agent.request("/api/groups")).json()) as StorageNode).drives;

  // A job of a person is live: the fill waits in its own list, with no job in the queue, and so no lock held.
  const hold = agent.jobs.create("test", "hold", hang);
  agent.startWatcher();
  await until(() => agent.groupFill.pending.length === 2);
  assert.deepEqual(fills(), [], "no fill job is queued while another job runs");
  const shown = (await groups()).flatMap((d) => d.groups).filter((g) => !g.unattributed).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(shown.map((g) => [g.name, g.notStored, g.scanning?.state, g.scanning?.folders, g.scanning?.done]),
    [["A", true, "queued", 1, 0], ["B", true, "queued", 1, 0]]);
  // B1: a waiting fill delays nothing. The watcher's apply (a lock that never waits) takes the lock of a group folder at once, and a person's scan of the parent folder runs and ends.
  for (const folder of ["a", "b"]) {
    const release = agent.sizes.tryLock(path.join(data, folder));
    assert.ok(release, `the lock of ${folder} is free: no queued fill holds it`);
    release();
  }
  const parent = await agent.request("/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: data }) });
  const parentId = ((await parent.json()) as { id: string }).id;
  await until(() => agent.jobs.get(parentId)?.state === "done");
  assert.equal(agent.jobs.get(parentId)?.origin, "ui");
  assert.deepEqual(fills(), [], "the person's scan ended; the hold still runs, so the fill still waits");

  // The same rules again, and a request for the same folder: no second scan.
  assert.deepEqual(await agent.groupFill.load(agent.groupRules.current), []);

  // The hold ends: the queue is idle. The person's scan of the parent folder stored both folders meanwhile, so the fill reads the sizes again and drops them: no scan.
  assert.equal(agent.groupFill.started, 0);
  agent.jobs.cancel(hold.id);
  await until(() => agent.groupFill.pending.length === 0);
  await sleep(100);
  assert.deepEqual(fills(), [], "a folder that a person scanned while it waited is not scanned again");
  assert.equal(agent.groupFill.started, 0);

  // Stored now: sizes show, nothing is "not stored" or scanning.
  const storedGroups = async () => (await groups()).flatMap((d) => d.groups).filter((g) => !g.unattributed);
  await until(async () => (await storedGroups()).every((g) => !g.notStored && !g.scanning && g.bytes > 0));

  // The rules file changes (a new folder, and the old ones as they were): only the new folder is queued.
  fs.mkdirSync(path.join(data, "d"));
  fs.writeFileSync(path.join(data, "d", "three"), "z".repeat(1000));
  write([{ name: "A", paths: [path.join(data, "a")] }, { name: "B", paths: [path.join(data, "b")] }, { name: "D", paths: [path.join(data, "d")] }]);
  // (the agent follows its rules file by the file system's change events: nothing here asks it to read the file)
  await until(() => fills().length === 1 && fills().every((j) => j.state === "done"));
  assert.deepEqual(fills().map((j) => j.title), ["Size of d"], "only the new folder is scanned");
  // the same rules written again change nothing; a file that does not parse leaves the rules as they were
  assert.equal(agent.groupRules.reload(), false);
  fs.writeFileSync(rulesFile, "{ not json");
  assert.equal(agent.groupRules.reload(), false);
  assert.equal(agent.groupRules.current.length, 3);
  assert.equal(fills().length, 1);
  await until(async () => (await groups()).flatMap((d) => d.groups).some((g) => g.name === "D" && !g.notStored && g.bytes > 0));
});

test("a configured group cannot start a scan outside the mount fill policy", async () => {
  const { config, data, agent, fills } = setup(["a", "b"]);
  const excluded = path.join(data, "a");
  config.scanDeny.push(excluded);
  agent.startWatcher();
  await until(() => fills().some((j) => j.path === path.join(data, "b") && j.state === "done"));
  assert.deepEqual(fills().map((j) => j.path), [path.join(data, "b")]);
  assert.equal(await agent.sizes.treeTop(excluded), undefined);
});
