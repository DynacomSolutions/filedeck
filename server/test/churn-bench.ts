// Linux, Node 22. Run the same file on both revisions with node --import tsx server/test/churn-bench.ts.
// A separate process performs the file writes so its CPU and block I/O do not count towards the agent.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { FanWatch } from "../src/fanwatch.ts";
import { SizeStore } from "../src/size-store.ts";
import { EventBus } from "../src/events/bus.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-churn-"));
const root = path.join(dir, "tree");
const folders = Array.from({ length: 2400 }, (_, i) =>
  ["/build/.gradle/caches", "/tmp/run-1", "/containerd/overlayfs/snapshots"][i % 3] + "/" + i);
const store = new SizeStore(path.join(dir, "sizes.db"), { root, ttlMs: 60_000, maxEntries: 100_000 });
const journal = !process.argv.includes("--memory-journal");
const bus = new EventBus({ node: "bench", journal: { dir: journal ? path.join(dir, "journal") : null } });
const watch = new FanWatch(store, { helper: "", root, procMounts: "/proc/mounts", commitMs: 5000, bus });
const bytes = () => Number(/^write_bytes: (\d+)/m.exec(fs.readFileSync("/proc/self/io", "utf8"))![1]);
const internals = store as unknown as { getMany(paths: string[]): Promise<Map<string, unknown>> };
const latencies: number[] = [];
let producer: ChildProcess | undefined;
let release: (() => void) | undefined;
try {
  for (const p of folders) fs.mkdirSync(root + p, { recursive: true });
  await bus.whenServing();
  await store.scan("/");
  release = await store.lock("/");
  const readyAt = Date.now();
  const session = await store.sessionStart("bench", readyAt);
  assert.ok(session);
  // Include an inherited backlog as well as live traffic during a root scan.
  assert.ok(await store.notePending(folders.map(path => ({ path, dueAt: Date.now(), modify: false })), 30_000));
  const io = bytes(), tx = store.writeTransactions, cpu = process.cpuUsage(), start = performance.now();
  let events = 0;
  const child = producer = spawn(process.execPath, ["-e", `
    const fs = require("node:fs"), root = process.argv[1], paths = JSON.parse(fs.readFileSync(0));
    // Remain alive until the parent has sampled /proc/self/io. Linux adds
    // reaped child I/O to that counter, including the build output itself.
    process.on("message", () => process.disconnect());
    let n = 0;
    const tick = setInterval(() => {
      for (let i = 0; i < 40; i++, n++) {
        const file = root + paths[n % paths.length] + "/output";
        fs.writeFileSync(file, "payload" + n);
        process.stdout.write("W f " + file + "\\n");
      }
      if (n === 9600) { clearInterval(tick); process.stdout.end(); }
    }, 50);
  `, root], { stdio: ["pipe", "pipe", "inherit", "ipc"] });
  child.stdin!.end(JSON.stringify(folders));
  const exit = new Promise<void>((resolve, reject) => child.on("exit", code => code ? reject(Error(String(code))) : resolve()));
  const stream = createInterface({ input: child.stdout! });
  const complete = new Promise<void>(resolve => stream.on("close", resolve));
  stream.on("line", line => { watch.line(line); events++; });
  // Same foreground read probes on each revision. Treat a failed read as a failed run.
  for (let i = 0; i < 12; i++) {
    await pause(1000);
    const t = performance.now();
    assert.equal((await internals.getMany(folders.slice(0, 256))).size, 256);
    assert.ok(await store.sessionTick(session, "bench", readyAt));
    latencies.push(performance.now() - t);
  }
  await complete;
  await bus.journal.flush();
  const elapsed = (performance.now() - start) / 1000, used = process.cpuUsage(cpu);
  assert.equal(events, 9600);
  assert.ok(events / elapsed > 200);
  const locked = { journal, events, seconds: elapsed, cores: (used.user + used.system) / 1e6 / elapsed,
    transactions: store.writeTransactions - tx, txPerSec: (store.writeTransactions - tx) / elapsed,
    writeBytes: bytes() - io, readPairMedianMs: latencies.sort((a,b) => a-b)[5], readPairMaxMs: latencies.at(-1),
    watcher: watch.status().size };
  child.send("sampled");
  await exit;
  release();
  release = undefined;
  await pause(1100);
  await (watch as unknown as { commit(): Promise<void> }).commit();
  const result = await store.scanRead("/");
  assert.equal(result.res.files, folders.length);
  assert.equal(result.res.bytes, folders.reduce((sum, _, i) => sum + ("payload" + (7200 + i)).length, 0));
  console.log(JSON.stringify({ locked, verifiedFiles: result.res.files, verifiedBytes: result.res.bytes }));
} finally {
  if (producer?.connected) producer.disconnect();
  release?.();
  watch.stop();
  await bus.close();
  await store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
