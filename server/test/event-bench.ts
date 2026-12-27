// Linux with named libuv workers, Node 22 and cc. Copy both event-bench files
// to the revision under test. Run node --import tsx server/test/event-bench.ts
// 10 --replay for a filtered client five seconds behind, omit --replay for live.
// --memory disables disk journalling. --no-size isolates the event stream.
// --10k or --cold (100/s) change the rate. --mounts adds a large mount
// table and a stored child to each cold folder. --groups adds a concurrent
// automatic size walk using the same scan options as a group fill.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { fillMountPolicy, mountDevice } from "../src/mounts.ts";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { FanWatch } from "../src/fanwatch.ts";
import { SizeStore } from "../src/size-store.ts";
import { StatusEventBus } from "../src/node-status.ts";
import { LabelRules } from "../src/events/labels.ts";
import { DirWatchers } from "../src/events/dirwatch.ts";
import { ownState } from "../src/events/own-state.ts";
import { startEventSocket } from "../src/events/socket.ts";

const groups = process.argv.includes("--groups");
const mounts = process.argv.includes("--mounts");
const rate = process.argv.includes("--cold") ? 100 : process.argv.includes("--10k") ? 10_000 : 19_000;
const seconds = Number(process.argv[2] ?? 10);
const replay = process.argv.includes("--replay");
assert.ok(Number.isSafeInteger(seconds) && seconds > (replay ? 5 : 0));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "events-"));
const root = dir + "/root", helper = dir + "/helper", procMounts = dir + "/mounts";
const journalDir = process.argv.includes("--memory") ? null : dir + "/journal";
const cwd = process.cwd();
const mountPolicy = () => fillMountPolicy(root, procMounts, "");
const store = new SizeStore(dir + "/sizes.db", { root, ttlMs: 60_000, maxEntries: 100_000,
  mountPolicy: mounts ? mountPolicy : undefined });
const abort = new AbortController();
const progress = { bytes: 0, totalBytes: 0, entries: 0, totalEntries: 0, current: "" };
let walk: Promise<unknown> | undefined;
const readFile = fsp.readFile;
let mountReads = 0;
fsp.readFile = ((...args: Parameters<typeof readFile>) => {
  if (args[0] === dir + "/mountinfo") mountReads++;
  return readFile(...args);
}) as typeof readFile;
const bus = new StatusEventBus({
  node: "bench", journal: { dir: journalDir }, writer: () => store.mayWrite,
  labels: new LabelRules("/projects/{org}/{repo},/jobs/{job}"),
});
const feed = new DirWatchers(bus, () => true);
let child: ChildProcess | undefined;
const watch = new FanWatch(store, {
  root, helper, procMounts, bus, commitMs: 30_000,
  ignorePath: ownState({ root, node: "bench", journalDir, stateDir: dir, tmpDir: dir }),
  spawn: () => child = spawn(helper, [root, String(seconds), String(rate)]),
});
const read = (p: string) => fs.readFileSync(p, "utf8");
const ns = (p: string) => Number(read(p + "/schedstat").split(" ")[0]);
function sample() {
  const workers = fs.readdirSync("/proc/self/task").map(t => "/proc/self/task/" + t)
    .filter(p => read(p + "/comm").trim() === "libuv-worker");
  assert.ok(workers.length, "named libuv workers required");
  return {
    main: ns("/proc/self"), uv: workers.reduce((n, p) => n + ns(p), 0), helper: ns("/proc/" + child!.pid),
    written: Number(/^write_bytes: (\d+)/m.exec(read("/proc/self/io"))![1]),
    tx: store.writeTransactions, cpu: process.cpuUsage(), time: performance.now(),
  };
}

let socket: Awaited<ReturnType<typeof startEventSocket>> | undefined;
let client: net.Socket | undefined;
try {
  execFileSync("cc", ["-O2", "-o", helper, path.join(import.meta.dirname, "event-bench.c")]);
  fs.writeFileSync(procMounts, "/dev/a / ext4 rw 0 0\n");
  for (let i = 0; i < 146; i++) {
    const folder = root + (i < 64 ? `/build/group${i % 4}/outputs/objects/cache/${i}` : "/jobs/" + i);
    fs.mkdirSync(folder, { recursive: true });
    const children = i === 145 ? 2000 : i === 144 ? 512 : mounts && i >= 64 ? 1 : 0;
    for (let j = 0; j < children; j++) fs.mkdirSync(folder + "/" + j);
  }
  if (mounts) {
    fs.writeFileSync(dir + "/mountinfo", `1 0 ${mountDevice(BigInt(fs.statSync(root).dev))} / / rw - ext4 /dev/a rw\n` +
      Array.from({ length: 1024 }, (_, i) => `${i + 2} 1 0:${i} / /volumes/${i} rw - overlay overlay rw,lowerdir=/${"layer/".repeat(128)}\n`).join(""));
  }
  await store.whenWriter();
  if (process.argv.includes("--no-size")) store.applyBatch = async paths => ({ done: new Set(paths), busy: new Set<string>() });
  else await store.scan("/");
  await bus.whenServing();
  await watch.start();
  assert.ok(child);
  while (!bus.ready && child.exitCode === null) await wait(5);
  assert.ok(bus.ready);
  process.chdir(dir);
  socket = await startEventSocket(bus, { path: "socket/stream" });
  let received = 0;
  async function connect() {
    client = net.connect(socket!.path);
    client.on("data", (data: Buffer) => {
      for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, i + 1)) received++;
    });
    client.write(JSON.stringify({ filter: { prefix: ["/build/group0"] }, since: bus.cursorOf(1) }) + "\n");
    while (!bus.subscribers().socket) {
      assert.ok(!client.destroyed, "subscriber disconnected");
      await wait(1);
    }
  }
  if (!replay) await connect();
  if (groups) {
    fs.mkdirSync(root + "/group");
    for (let i = 0; i < 8192; i++) fs.mkdirSync(root + "/group/" + i);
    const policy = await mountPolicy();
    walk = store.scanRead("/group", { signal: abort.signal, progress }, false, undefined, undefined, undefined, {
      policy, denied: () => false, needed: async () => true, foregroundRunning: () => false,
      skipCurrent: false, run: { resume: { stamps: [] } },
    });
    void walk.catch(() => {}); // checked on shutdown
  }
  mountReads = 0;
  const start = sample();
  const synced = watch["sync"]((seconds + 10) * 1000);
  if (replay) {
    await wait(5000);
    await connect();
  }
  assert.ok(await synced);
  await bus.journal.flush();
  const end = sample();
  const ms = end.time - start.time;
  const milli = (delta: number) => +(delta / ms / 1000).toFixed(2);
  const nodeM = milli((end.cpu.user - start.cpu.user + end.cpu.system - start.cpu.system) * 1000);
  const helperM = milli(end.helper - start.helper);
  const size = watch.status().size;
  assert.equal(bus.journal.head, 1 + seconds * rate);
  assert.equal(bus.droppedLagged, 0);
  assert.equal(size.excludedEvents, 0);
  assert.equal(bus.journal.persistent, !!journalDir);
  let expected = 1;
  for (let n = 0; n < seconds * rate; n++) {
    if (n % (rate / 25) && n % (rate / 2) !== 1 && (rate === 100 || n % 4 === 0)) expected++;
  }
  assert.equal(received, expected); // ready plus matching entries
  if (groups) assert.ok(progress.entries > 0 && progress.entries < 8192, "walk must be active");
  console.log(JSON.stringify({
    ms, rate, mountReads, walked: progress.entries, events: bus.events, received, replayed: bus.replayed,
    mainM: milli(end.main - start.main), libuvM: milli(end.uv - start.uv), helperM, nodeM,
    totalM: +(nodeM + helperM).toFixed(2), writeBytes: end.written - start.written, tx: end.tx - start.tx, size,
  }));
} finally {
  fsp.readFile = readFile;
  abort.abort();
  await walk?.catch(e => { if (e.message !== "canceled") throw e; });
  client?.destroy();
  await socket?.close();
  process.chdir(cwd);
  watch.stop();
  feed.close();
  await bus.close();
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
