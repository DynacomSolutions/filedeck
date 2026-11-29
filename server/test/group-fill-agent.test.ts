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
import type { StorageNode } from "../src/group-types.ts";
import { createAgent, sleep, tmp, at } from "./size-store-support.ts";

type Agent = ReturnType<typeof createAgent> & { jobs: Jobs; groupFill: GroupFill; groupRules: GroupRulesFile; startWatcher(): void };
const hang = (ctl: { signal: AbortSignal }) => new Promise<void>((_, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted"))));
const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400 && !(await ok()); i++) await sleep(25);
  assert.ok(await ok(), "the state was not reached");
};

test("rules loaded at start queue the folders without a size at the lowest priority; a rules change queues only the new folder", async () => {
  const dir = fs.mkdtempSync(path.join(tmp, "fill-"));
  const data = path.join(dir, "data");
  for (const sub of ["a", "b", "c"]) fs.mkdirSync(path.join(data, sub), { recursive: true });
  fs.writeFileSync(path.join(data, "a", "one"), "x".repeat(5000));
  fs.writeFileSync(path.join(data, "b", "two"), "y".repeat(3000));
  fs.writeFileSync(path.join(data, "c", "three"), "z".repeat(1000));
  // a mount table with one real looking disk, so the engine counts the root filesystem as storage
  fs.mkdirSync(path.join(dir, "proc"));
  fs.writeFileSync(path.join(dir, "proc", "mountinfo"), "36 1 8:1 / / rw - ext4 /dev/fakedisk rw\n");
  fs.writeFileSync(path.join(dir, "proc", "mounts"), "/dev/fakedisk / ext4 rw 0 0\n");
  const rulesFile = path.join(dir, "rules.json");
  const write = (rules: { name: string; paths: string[] }[]) => fs.writeFileSync(rulesFile, JSON.stringify({ t: rules }));
  write([{ name: "A", paths: [path.join(data, "a")] }, { name: "B", paths: [path.join(data, "b")] }]);
  const agent = createAgent(loadConfig({
    FILEDECK_ROOT: "/", FILEDECK_NODE: "t", FILEDECK_INDEX_DIR: path.join(dir, "idx"), FILEDECK_FANWATCH: "/nonexistent-helper",
    FILEDECK_PROC_MOUNTS: path.join(dir, "proc", "mounts"), FILEDECK_GROUPS_FILE: rulesFile, FILEDECK_EVENTS_JOURNAL_BYTES: "0",
  } as never)) as unknown as Agent;
  const groups = async () => ((await (await agent.request("/api/groups")).json()) as StorageNode).drives;
  const fills = () => agent.jobs.list().filter((j) => j.origin === "groups");

  // Both slots are taken, and a third job waits: the fill, at the lowest priority, waits behind all of them.
  const holds = [agent.jobs.create("test", "hold 1", hang), agent.jobs.create("test", "hold 2", hang)];
  const waiting = agent.jobs.create("test", "waiting", async () => "done");
  agent.startWatcher();
  await until(() => fills().length === 2);
  assert.deepEqual(fills().map((j) => j.state), ["queued", "queued"]);
  assert.deepEqual(fills().map((j) => j.title).sort(), ["Size of a", "Size of b"]);
  const shown = (await groups()).flatMap((d) => d.groups).filter((g) => !g.unattributed).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(shown.map((g) => [g.name, g.notStored, g.scanning?.state, g.scanning?.folders, g.scanning?.done]),
    [["A", true, "queued", 1, 0], ["B", true, "queued", 1, 0]]);

  // The same rules again, and a request for the same folder: no second scan. The request joins the queued scan.
  assert.deepEqual(await agent.groupFill.load(agent.groupRules.current), []);
  const joined = await agent.request("/api/jobs/size", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: path.join(data, "a") }) });
  assert.equal(((await joined.json()) as { id: string }).id, fills().find((j) => j.title === "Size of a")!.id);
  assert.equal(fills().length, 2);

  // The holds end: the job that waited runs first, then the fill, one scan at a time.
  for (const h of holds) agent.jobs.cancel(h.id);
  await until(() => agent.jobs.get(waiting.id)?.state === "done");
  await until(() => fills().every((j) => j.state === "done"));
  const first = fills().sort((a, b) => a.startedAt! - b.startedAt!);
  assert.ok(first[0]!.finishedAt! <= first[1]!.startedAt!, "the fill scans run one after the other");
  assert.ok(agent.jobs.get(waiting.id)!.startedAt! <= first[0]!.startedAt!, "the fill starts after the job that waited");

  // Stored now: sizes show, nothing is "not stored" or scanning.
  const storedGroups = async () => (await groups()).flatMap((d) => d.groups).filter((g) => !g.unattributed);
  await until(async () => (await storedGroups()).every((g) => !g.notStored && !g.scanning && g.bytes > 0));

  // The rules file changes (a new folder, and the old ones as they were): only the new folder is queued.
  write([{ name: "A", paths: [path.join(data, "a")] }, { name: "B", paths: [path.join(data, "b")] }, { name: "C", paths: [path.join(data, "c")] }]);
  // (the agent follows its rules file by the file system's change events: nothing here asks it to read the file)
  await until(() => fills().length === 3);
  await until(() => fills().every((j) => j.state === "done"));
  assert.deepEqual(fills().map((j) => j.title).sort(), ["Size of a", "Size of b", "Size of c"]);
  // the same rules written again change nothing; a file that does not parse leaves the rules as they were
  assert.equal(agent.groupRules.reload(), false);
  fs.writeFileSync(rulesFile, "{ not json");
  assert.equal(agent.groupRules.reload(), false);
  assert.equal(agent.groupRules.current.length, 3);
  assert.equal(fills().length, 3);
  await until(async () => (await groups()).flatMap((d) => d.groups).some((g) => g.name === "C" && !g.notStored && g.bytes > 0));
});
