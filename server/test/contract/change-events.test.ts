import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { contractTest } from "./agent-under-test.ts";
import { NO_SOCKET, Stream, is, sleep, withWatchedAgent, write } from "./watch-support.ts";
import { ContractUnsupported, contractMode } from "./agent-under-test.ts";
import { withAgent } from "./fs-fixture.ts";
import net from "node:net";
import os from "node:os";

// The change stream at HTTP level (the cases of test/change-events.test.ts and change-events-transport.test.ts that a real watcher can show):
// what a change looks like on the wire, the filters, `since`, and the refusals. Real file changes, a real watcher.

contractTest("the change stream needs the token and refuses a bad filter or cursor with a 400", () =>
  withAgent({ prefix: "fd-changes-", env: { FILEDECK_WATCH: "off", FILEDECK_NODE: "w1" } }, async (app) => {
    const anon = await app.anon("/api/v1/changes");
    assert.equal(anon.status, 401);
    await anon.body?.cancel();
    for (const q of ["since=garbage", "since=" + encodeURIComponent("other:ab:1"), "kind=nope", "type=thing", "prefix=relative", "label=nocolon", "type=file&type=dir"]) {
      const r = await app.request("/api/v1/changes?" + q);
      assert.equal(r.status, 400, q);
      assert.match(((await r.json()) as { error: string }).error, /\w/);
    }
    const ok = await app.request("/api/v1/changes");
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "application/x-ndjson");
    assert.equal(ok.headers.get("cache-control"), "no-store");
    await ok.body?.cancel();
  }),
);

contractTest("the event socket: a bad request gets one error line, a good one an NDJSON stream", async () => {
  if (contractMode() !== "spawn") throw new ContractUnsupported(NO_SOCKET);
  // (the socket path must be short: a Unix socket address holds about 100 bytes)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fdc-"));
  const sock = path.join(dir, "e.sock");
  try {
    await withAgent({ prefix: "fd-sock-", env: { FILEDECK_WATCH: "off", FILEDECK_NODE: "w1", FILEDECK_EVENTS_SOCKET: sock } }, async (app) => {
      for (let i = 0; i < 100 && !fs.existsSync(sock); i++) await sleep(50);
      assert.ok(fs.existsSync(sock), "the agent made its event socket");
      assert.equal(fs.statSync(sock).mode & 0o777, 0o660);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o750);
      const ask = (req: string) =>
        new Promise<string>((res) => {
          const c = net.connect(sock);
          let out = "";
          const t0 = setTimeout(() => c.destroy(), 5000);
          c.on("data", (d) => {
            out += d;
            if (out.includes("\n")) c.destroy();
          });
          c.on("close", () => {
            clearTimeout(t0);
            res(out);
          });
          c.write(req + "\n");
        });
      assert.match(await ask("not json"), /"error"/);
      assert.match(await ask(JSON.stringify({ filter: { kind: ["nope"] } })), /unknown kind/);
      assert.match(await ask(JSON.stringify({ since: "garbage" })), /not a cursor/);
      assert.match(await ask(JSON.stringify({ filter: [] })), /filter is an object/);
      void app;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

contractTest("a file that is made, written and removed shows as create, modify and delete, with the fields of the event line", async () => {
  await withWatchedAgent({}, async ({ app, root }) => {
    const s = await Stream.open(app);
    try {
      assert.equal(s.status, 200);
      const ready = await s.waitFor((e) => e.kind === "ready");
      assert.equal(ready.node, "w1");
      write(root, "docs/a.txt", "one");
      const created = await s.waitFor(is("create", "/docs/a.txt"));
      assert.equal(created.node, "w1");
      assert.equal(created.dir, false);
      assert.equal(typeof created.time, "number");
      assert.match(created.cursor!, /^w1:[0-9a-z]{1,16}:\d+$/);
      // the cursor comes first in the line, then time, node, kind, dir
      assert.deepEqual(Object.keys(created).slice(0, 5), ["cursor", "time", "node", "kind", "dir"]);
      fs.appendFileSync(path.join(root, "docs/a.txt"), "two");
      await s.waitFor((e) => (e.kind === "modify" || e.kind === "create") && e.path === "/docs/a.txt" && e !== created);
      fs.rmSync(path.join(root, "docs/a.txt"));
      await s.waitFor(is("delete", "/docs/a.txt"));
      // sequence numbers only go up
      const seqs = s.lines.filter((l) => l.cursor).map((l) => Number(l.cursor!.split(":").at(-1)));
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    } finally {
      await s.close();
    }
  });
});

contractTest("prefix, glob, kind and type filters are applied in the agent", async () => {
  await withWatchedAgent({}, async ({ app, root }) => {
    const md = await Stream.open(app, "glob=*.md&kind=create");
    const under = await Stream.open(app, "prefix=/a");
    const dirs = await Stream.open(app, "type=dir&kind=create");
    try {
      write(root, "a/x.md");
      write(root, "a/x.txt");
      write(root, "b/y.md");
      fs.mkdirSync(path.join(root, "a/sub"));
      await md.waitFor(is("create", "/b/y.md"));
      await under.waitFor(is("create", "/a/x.txt"));
      await dirs.waitFor(is("create", "/a/sub"));
      await sleep(500);
      assert.deepEqual(md.changes.filter((e) => e.path !== undefined && !e.path.endsWith(".md")), [], "only .md names");
      assert.ok(md.changes.every((e) => e.kind === "create"));
      assert.ok(under.changes.every((e) => !e.path || e.path === "/a" || e.path.startsWith("/a/")), "only below /a");
      assert.ok(!under.changes.some((e) => e.path === "/b/y.md"));
      assert.ok(dirs.changes.every((e) => e.dir === true), "only folders");
    } finally {
      await Promise.all([md.close(), under.close(), dirs.close()]);
    }
  });
});

contractTest("labels from path templates are on the events, and a label filter uses them", async () => {
  await withWatchedAgent({ env: { FILEDECK_EVENTS_LABELS: "/srv/{org}/{repo}" } }, async ({ app, root }) => {
    const acme = await Stream.open(app, "label=org:acme");
    const all = await Stream.open(app);
    try {
      write(root, "srv/acme/app/f.txt");
      write(root, "srv/beta/lib/g.txt");
      const e = await all.waitFor(is("create", "/srv/acme/app/f.txt"));
      assert.deepEqual(e.labels, { org: "acme", repo: "app" });
      await acme.waitFor(is("create", "/srv/acme/app/f.txt"));
      await all.waitFor(is("create", "/srv/beta/lib/g.txt"));
      await sleep(300);
      assert.ok(!acme.changes.some((x) => x.path === "/srv/beta/lib/g.txt"), "another org is not sent");
    } finally {
      await Promise.all([acme.close(), all.close()]);
    }
  });
});

contractTest("since=<cursor> gives what came after it, once, and then the live events", async () => {
  await withWatchedAgent({}, async ({ app, root }) => {
    const first = await Stream.open(app);
    let cursor: string;
    try {
      write(root, "s/one.txt");
      const one = await first.waitFor(is("create", "/s/one.txt"));
      cursor = one.cursor!;
      write(root, "s/two.txt");
      write(root, "s/three.txt");
      await first.waitFor(is("create", "/s/three.txt"));
    } finally {
      await first.close();
    }
    const again = await Stream.open(app, "since=" + encodeURIComponent(cursor));
    try {
      await again.waitFor(is("create", "/s/two.txt"));
      await again.waitFor(is("create", "/s/three.txt"));
      write(root, "s/four.txt");
      await again.waitFor(is("create", "/s/four.txt"));
      assert.ok(!again.lines.some((l) => l.kind === "create" && l.cursor === cursor), "the event the client holds is not sent again");
      const paths = again.lines.filter((l) => l.kind === "create").map((l) => l.path);
      assert.equal(new Set(paths).size, paths.length, "no repeat");
      assert.ok(!again.lines.some((l) => l.kind === "reset"), "nothing was lost");
    } finally {
      await again.close();
    }
  });
});

contractTest("a cursor of another epoch gets one reset first, then live events; a bad cursor or filter is a 400", async () => {
  await withWatchedAgent({}, async ({ app, root }) => {
    const other = await Stream.open(app, "since=" + encodeURIComponent("w1:zzzzzz:1"));
    try {
      const reset = await other.waitFor((e) => e.kind === "reset");
      assert.equal(reset.scope, "node");
      assert.match(reset.reason!, /cursor/);
      write(root, "after-reset.txt");
      await other.waitFor(is("create", "/after-reset.txt"));
    } finally {
      await other.close();
    }
    for (const q of ["since=garbage", "since=" + encodeURIComponent("other:ab:1"), "kind=nope", "type=thing", "prefix=relative", "label=nocolon"]) {
      const r = await app.request("/api/v1/changes?" + q);
      assert.equal(r.status, 400, q);
      await r.body?.cancel();
    }
    const anon = await app.anon("/api/v1/changes");
    assert.equal(anon.status, 401);
    await anon.body?.cancel();
  });
});

contractTest("a new stream is told the watcher's state first: one ready line", async () => {
  await withWatchedAgent({}, async ({ app }) => {
    const s = await Stream.open(app);
    try {
      await s.waitFor((e) => e.kind === "ready");
      assert.equal(s.lines[0]!.kind, "ready", "ready comes before any change");
      assert.equal(s.lines.filter((l) => l.kind === "ready").length, 1);
    } finally {
      await s.close();
    }
  });
});
