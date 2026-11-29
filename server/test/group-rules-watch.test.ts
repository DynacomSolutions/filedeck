import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GroupRulesFile, type GroupRule } from "../src/group-rules.ts";
import { trackTimers } from "./timer-probe.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await sleep(10);
  assert.ok(ok(), "the state was not reached");
};
const doc = (...names: string[]) => JSON.stringify({ n: names.map((name) => ({ name, paths: [`/data/${name}`] })) });

test("the rules file is followed by events: other files of the folder are ignored, a burst is read once, and a ConfigMap swap counts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-rules-"));
  const probe = trackTimers();
  const seen: GroupRule[][] = [];
  const file = new GroupRulesFile(path.join(dir, "rules.json"), "n", { onChange: (r) => void seen.push(r) });
  try {
    fs.writeFileSync(path.join(dir, "rules.json"), doc("A"));
    assert.equal(file.reload(), true); // (first read, by hand)
    assert.equal(seen.length, 1);
    const base = file.reads;
    file.watch();
    // a file that is not the rules file: no read
    fs.writeFileSync(path.join(dir, "other.txt"), "x");
    fs.writeFileSync(path.join(dir, "other.txt"), "y");
    await sleep(100);
    assert.equal(file.reads, base, "events of other files are not read");
    // a burst of writes of the rules file: far fewer reads than writes, and the last content wins
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, "rules.json"), doc("A", `N${i}`));
    await until(() => file.current.some((r) => r.name === "N9"));
    assert.ok(file.reads - base <= 2, `one burst, at most two reads, got ${file.reads - base}`);
    assert.ok(seen.length >= 2, "the change was announced");
    assert.equal(probe.active(), 0, "no timer follows the file");
    // a ConfigMap swap: the file is a link to ..data/rules.json, and ..data is a link that is swapped
    const real1 = path.join(dir, "v1");
    const real2 = path.join(dir, "v2");
    fs.mkdirSync(real1);
    fs.mkdirSync(real2);
    fs.writeFileSync(path.join(real1, "rules.json"), doc("S1"));
    fs.writeFileSync(path.join(real2, "rules.json"), doc("S2"));
    fs.rmSync(path.join(dir, "rules.json"));
    fs.symlinkSync("v1", path.join(dir, "..data"));
    fs.symlinkSync("..data/rules.json", path.join(dir, "rules.json"));
    await until(() => file.current.some((r) => r.name === "S1"));
    fs.symlinkSync("v2", path.join(dir, "..data_tmp"));
    fs.renameSync(path.join(dir, "..data_tmp"), path.join(dir, "..data"));
    await until(() => file.current.some((r) => r.name === "S2"));
    // a file that does not parse leaves the rules as they were
    fs.rmSync(path.join(dir, "..data"));
    fs.symlinkSync("v3", path.join(dir, "..data"));
    fs.mkdirSync(path.join(dir, "v3"));
    fs.writeFileSync(path.join(dir, "v3", "rules.json"), "{ not json");
    await sleep(100);
    assert.deepEqual(file.current.map((r) => r.name), ["S2"]);
  } finally {
    file.close();
    probe.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
