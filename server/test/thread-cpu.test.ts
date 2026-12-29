import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { threadCpuSeconds, threadCpuLines } from "../src/thread-cpu.ts";

test("thread CPU is summed by thread name from /proc/<pid>/task/<tid>/stat", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-"));
  try {
    const stat = (name: string, ut: number, st: number) => `1 (${name}) S 1 1 1 0 -1 4194560 100 0 0 0 ${ut} ${st} 0 0 20 0 1 0 100 1000 100`;
    for (const [tid, name, ut, st] of [["1", "node-MainThread", 200, 50], ["2", "libuv-worker", 100, 100], ["3", "libuv-worker", 50, 0], ["4", "we (ird)", 10, 0]] as const) {
      fs.mkdirSync(path.join(dir, tid));
      fs.writeFileSync(path.join(dir, tid, "stat"), stat(name, ut, st));
    }
    const m = threadCpuSeconds(dir);
    assert.equal(m.get("main"), 2.5);
    assert.equal(m.get("libuv"), 2.5);
    assert.equal(m.get("other"), 0.1);
    assert.deepEqual(threadCpuSeconds(path.join(dir, "missing")).size, 0);
    // Node worker_threads share comm="node" on Linux; distinguish them from main by tid !== mainTid.
    fs.mkdirSync(path.join(dir, "10"));
    fs.writeFileSync(path.join(dir, "10", "stat"), stat("node", 300, 0));
    fs.mkdirSync(path.join(dir, "11"));
    fs.writeFileSync(path.join(dir, "11", "stat"), stat("node", 150, 50));
    const split = threadCpuSeconds(dir, 100, 10);
    assert.equal(split.get("main"), 5.5);
    assert.equal(split.get("other"), 2.1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (process.platform === "linux") assert.ok(threadCpuLines().some((l) => l.startsWith("filedeck_thread_cpu_seconds_total{")));
});
