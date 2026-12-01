import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAgent } from "../src/agent.ts";
import { loadConfig } from "../src/config.ts";
import { ModelConverter } from "../src/model-convert.ts";

const VALID_GLB = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x0c, 0x00, 0x00, 0x00]);

test("ModelConverter: disabled by default returns 501", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mconv-off-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "scene.blend"), "dummy");

  const agent = createAgent(loadConfig({ FILEDECK_MODE: "agent", FILEDECK_ROOT: dir, FILEDECK_NODE: "node-a", FILEDECK_INDEX_DIR: "" }));
  t.after(() => (agent as unknown as { close?: () => Promise<void> }).close?.());

  const res = await agent.request("/api/fs/model-glb?path=/scene.blend");
  assert.equal(res.status, 501);
});

test("ModelConverter: converts in private 0700 dir, refuses output.glb symlink (O_NOFOLLOW), refuses input symlink, cleans up", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-mconv-sec-"));
  const workBase = path.join(dir, "work");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "cube.usd"), "usda");
  fs.writeFileSync(path.join(dir, "secret.txt"), VALID_GLB);
  fs.symlinkSync("cube.usd", path.join(dir, "link.usd"));

  // 1. Valid conversion
  const okConv = new ModelConverter({
    enabled: true,
    binary: process.execPath,
    workBase,
    buildArgs: (_inp, out) => ["-e", `require("fs").writeFileSync(${JSON.stringify(out)}, Buffer.from(${JSON.stringify(VALID_GLB.toString("base64"))}, "base64"))`],
  });
  const glb = await okConv.convertToGlb(dir, "/cube.usd");
  assert.deepEqual(glb, VALID_GLB);
  assert.deepEqual(fs.readdirSync(workBase), [], "workDir cleaned up");

  // 2. Malicious converter writes a symlink as output.glb -> MUST be refused via O_NOFOLLOW
  const symOutConv = new ModelConverter({
    enabled: true,
    binary: process.execPath,
    workBase,
    buildArgs: (_inp, out) => ["-e", `require("fs").symlinkSync(${JSON.stringify(path.join(dir, "secret.txt"))}, ${JSON.stringify(out)})`],
  });
  await assert.rejects(() => symOutConv.convertToGlb(dir, "/cube.usd"), /ELOOP|symlink/i);
  assert.deepEqual(fs.readdirSync(workBase), [], "workDir cleaned up after failure");

  // 3. Input symlink refused via O_NOFOLLOW
  await assert.rejects(() => okConv.convertToGlb(dir, "/link.usd"), /ELOOP|symlink/i);

  // 4. Timeout kills entire process group
  const slowConv = new ModelConverter({
    enabled: true,
    binary: process.execPath,
    workBase,
    convertTimeoutMs: 150,
    buildArgs: () => ["-e", "setTimeout(() => {}, 60000)"],
  });
  await assert.rejects(() => slowConv.convertToGlb(dir, "/cube.usd"), /timed out/i);
  assert.deepEqual(fs.readdirSync(workBase), [], "workDir cleaned up after timeout");
});
