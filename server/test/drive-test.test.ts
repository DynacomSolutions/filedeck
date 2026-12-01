import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { runDriveTest } from "../src/drive-test.ts";

test("runDriveTest verifies real capacity, speed, fill curve, and cleans up temp file", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-drivetest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const res = await runDriveTest(dir, [], "/", { sizeMb: 2, blockKb: 256, randomReads: 32 });
  assert.equal(res.path, "/");
  assert.equal(res.legitimate, true);
  assert.equal(res.verifiedBlocks, 8);
  assert.equal(res.corruptBlocks, 0);
  assert.equal(res.firstCorruptOffset, null);
  assert.ok(res.writeMBps > 0);
  assert.ok(res.readMBps > 0);
  assert.ok(res.random4kIops > 0);
  assert.ok(res.fillCurve.length > 0);
  // No leftover temp file
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("POST /api/jobs/drive-test refuses read-only paths and runs a background job on writable paths", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-drivetest-api-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, "ro"));
  fs.mkdirSync(path.join(dir, "rw"));

  const agent = createAgent(
    loadConfig({
      FILEDECK_MODE: "agent",
      FILEDECK_ROOT: dir,
      FILEDECK_NODE: "node-a",
      FILEDECK_INDEX_DIR: "",
      FILEDECK_READONLY: "/ro",
    }),
  );
  t.after(() => (agent as unknown as { close?: () => Promise<void> }).close?.());

  const denied = await agent.request("/api/jobs/drive-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "/ro", sizeMb: 1 }),
  });
  assert.equal(denied.status, 403);

  const ok = await agent.request("/api/jobs/drive-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "/rw", sizeMb: 1, blockKb: 256, randomReads: 16 }),
  });
  assert.equal(ok.status, 202);
  const job = (await ok.json()) as { id: string; kind: string };
  assert.equal(job.kind, "drive-test");

  // Poll until done
  let state = "running";
  let err: string | undefined;
  let result: { legitimate?: boolean } | undefined;
  for (let i = 0; i < 50; i++) {
    const r = await agent.request(`/api/jobs/${job.id}`);
    const j = (await r.json()) as { state: string; error?: string; result?: { legitimate?: boolean } };
    state = j.state;
    err = j.error;
    result = j.result;
    if (state === "done" || state === "failed" || state === "canceled") break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(state, "done", `job failed: ${err}`);
  assert.equal(result?.legitimate, true);
  assert.deepEqual(fs.readdirSync(path.join(dir, "rw")), []);
});
