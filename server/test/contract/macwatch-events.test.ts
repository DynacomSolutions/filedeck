import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { contractTest } from "./agent-under-test.ts";
import { Stream, is, sleep, withWatchedAgent, write } from "./watch-support.ts";

// The HTTP form of test/macwatch-events.test.ts: what the macOS watcher tells the bus, seen through the change stream. A folder is a
// folder, a rename is a move or a create and a delete, a change outside the served root is not reported. (The TS agent gets its notices
// from Node's recursive fs.watch and the Rust agent from FSEvents with file events: the cases here hold for both.)

contractTest("a new folder is a create with dir true, and a file in it is a create with dir false", async () => {
  await withWatchedAgent({}, async ({ app, root }) => {
    const s = await Stream.open(app);
    try {
      fs.mkdirSync(path.join(root, "dir"));
      const d = await s.waitFor(is("create", "/dir"));
      assert.equal(d.dir, true);
      write(root, "dir/file.txt");
      const f = await s.waitFor(is("create", "/dir/file.txt"));
      assert.equal(f.dir, false);
    } finally {
      await s.close();
    }
  });
});

contractTest("a renamed file is a move, or a create of the new name and a delete of the old one", async () => {
  await withWatchedAgent({ setup: (root) => write(root, "old.txt") }, async ({ app, root }) => {
    const s = await Stream.open(app);
    try {
      await sleep(300);
      fs.renameSync(path.join(root, "old.txt"), path.join(root, "new.txt"));
      const seen = async () => {
        await s.waitFor((e) => (e.kind === "move" && e.path === "/new.txt" && e.from === "/old.txt") || (e.kind === "create" && e.path === "/new.txt"));
        await s.waitFor((e) => (e.kind === "move" && e.path === "/new.txt" && e.from === "/old.txt") || (e.kind === "delete" && e.path === "/old.txt"));
      };
      await seen();
    } finally {
      await s.close();
    }
  });
});

contractTest("a change outside the served root is not reported, and a change inside it still is", async () => {
  await withWatchedAgent({}, async ({ app, root, outside }) => {
    const s = await Stream.open(app);
    try {
      fs.writeFileSync(path.join(outside, "secret-change.txt"), "x");
      write(root, "inside.txt");
      await s.waitFor(is("create", "/inside.txt"));
      await sleep(500);
      assert.ok(!s.lines.some((l) => JSON.stringify(l).includes("secret-change")), "nothing names a path outside the root");
      assert.ok(s.changes.every((l) => !l.path || l.path.startsWith("/")), "paths are virtual");
      assert.ok(!s.changes.some((l) => l.path?.startsWith(root)), "the real path of the root is never shown");
    } finally {
      await s.close();
    }
  });
});

contractTest("a file written again is reported as modify (or as the create of a new write)", async () => {
  await withWatchedAgent({ setup: (root) => write(root, "w.txt", "1") }, async ({ app, root }) => {
    const s = await Stream.open(app);
    try {
      await sleep(300);
      fs.appendFileSync(path.join(root, "w.txt"), "more");
      await s.waitFor((e) => e.path === "/w.txt" && (e.kind === "modify" || e.kind === "create" || e.kind === "attrib"));
    } finally {
      await s.close();
    }
  });
});
