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
  const agent = createAgent(loadConfig({
    FILEDECK_ROOT: "/", FILEDECK_NODE: "t", FILEDECK_INDEX_DIR: path.join(dir, "idx"), FILEDECK_FANWATCH: "/nonexistent-helper",
    FILEDECK_PROC_MOUNTS: path.join(dir, "proc", "mounts"), FILEDECK_GROUPS_FILE: rulesFile, FILEDECK_EVENTS_JOURNAL_BYTES: "0", ...env,
  } as never)) as unknown as Agent;
  return { dir, data, rulesFile, write, agent, fills: () => agent.jobs.list().filter((j) => j.origin === "groups") };
}

test("a person who asks for the folder of a fill scan joins it, and the scan takes their origin; FILEDECK_GROUPS_FILL=off makes no scan", async () => {
  const f = setup(["a"]);
  const a = path.join(f.data, "a");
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

  // The hold ends: the queue is idle, and the fill scans, ONE job at a time: the next job is made only when the one before it has ended.
  assert.equal(agent.groupFill.started, 0);
  agent.jobs.cancel(hold.id);
  await until(() => fills().length === 2 && fills().every((j) => j.state === "done"));
  const [first, second] = fills().sort((a, b) => a.startedAt! - b.startedAt!);
  assert.ok(first!.origin === "groups" && second!.startedAt! >= first!.finishedAt!, "the fill scans run one after the other");
  assert.ok(second!.createdAt >= first!.finishedAt!, "the second job did not exist while the first one ran");
  assert.deepEqual(fills().map((j) => j.title).sort(), ["Size of a", "Size of b"]);

  // Stored now: sizes show, nothing is "not stored" or scanning.
  const storedGroups = async () => (await groups()).flatMap((d) => d.groups).filter((g) => !g.unattributed);
  await until(async () => (await storedGroups()).every((g) => !g.notStored && !g.scanning && g.bytes > 0));

  // The rules file changes (a new folder, and the old ones as they were): only the new folder is queued.
  fs.mkdirSync(path.join(data, "d"));
  fs.writeFileSync(path.join(data, "d", "three"), "z".repeat(1000));
  write([{ name: "A", paths: [path.join(data, "a")] }, { name: "B", paths: [path.join(data, "b")] }, { name: "D", paths: [path.join(data, "d")] }]);
  // (the agent follows its rules file by the file system's change events: nothing here asks it to read the file)
  await until(() => fills().length === 3 && fills().every((j) => j.state === "done"));
  assert.deepEqual(fills().map((j) => j.title).sort(), ["Size of a", "Size of b", "Size of d"]);
  // the same rules written again change nothing; a file that does not parse leaves the rules as they were
  assert.equal(agent.groupRules.reload(), false);
  fs.writeFileSync(rulesFile, "{ not json");
  assert.equal(agent.groupRules.reload(), false);
  assert.equal(agent.groupRules.current.length, 3);
  assert.equal(fills().length, 3);
  await until(async () => (await groups()).flatMap((d) => d.groups).some((g) => g.name === "D" && !g.notStored && g.bytes > 0));
});
