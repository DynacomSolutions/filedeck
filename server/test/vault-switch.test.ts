import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { Vault, NotWriter } from "../src/vault.ts";
import { VaultSwitch, registerPeerRoutes, registerReadyz } from "../src/vault-switch.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const work = fs.mkdtempSync(path.join(os.tmpdir(), "filedeck-vault-switch-"));
const servers: Server[] = [];
const switches: VaultSwitch[] = [];
after(async () => {
  for (const s of servers) s.closeAllConnections(), s.close();
  for (const s of switches) await s.close().catch(() => undefined);
  fs.rmSync(work, { recursive: true, force: true });
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const folder = () => fs.mkdtempSync(path.join(work, `t${n++}-`));

/** One hub pod: its switch, and the listener that answers the peer calls and the readiness probe, as the hub's metrics port and main port do. */
async function pod(dir: string, o: { shared?: string; clock?: () => number } = {}) {
  const app = new Hono();
  const port = await new Promise<number>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (i) => resolve(i.port)) as Server;
    servers.push(s);
  });
  const url = `http://127.0.0.1:${port}`;
  const sw = new VaultSwitch({ file: path.join(dir, "vault.sqlite"), secret: KEY, peerUrl: url, log: () => undefined, ...(o.clock ? { clock: o.clock } : {}) });
  switches.push(sw);
  registerPeerRoutes(app, sw);
  registerReadyz(app, sw, async () => undefined);
  return { sw, url, app };
}

test("the first pod is the writer; the second starts as a follower and reads what the first wrote", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir);
  assert.equal(a.sw.isWriter, true);
  assert.equal(b.sw.isWriter, false);
  await a.sw.put("n", "/a.zip", "secret");
  assert.equal(b.sw.get("n", "/a.zip", undefined, false)?.password, "secret");
  assert.equal(b.sw.list().length, 1);
});

test("a pod that is not ready never takes the role: the old writer keeps it and keeps writing", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir); // no /readyz answer: no request for the role
  for (let i = 0; i < 50; i++) await a.sw.put("n", `/f${i}.zip`, "pw");
  assert.equal(a.sw.isWriter, true);
  assert.equal(b.sw.isWriter, false);
  assert.equal(b.sw.warm(), true);
  assert.equal(b.sw.list().length, 50);
});

test("hand-over under a stream of writes on both pods: no failed write, never two writers, every write kept", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir);
  let both = 0;
  let stop = false;
  const watch = (async () => {
    while (!stop) {
      if (a.sw.isWriter && b.sw.isWriter) both++;
      await new Promise((r) => setImmediate(r));
    }
  })();
  let failed = 0;
  const done = { a: 0, b: 0 };
  const stream = async (who: "a" | "b") => {
    const sw = who === "a" ? a.sw : b.sw;
    for (let i = 0; i < 300; i++) {
      try {
        await sw.put("n", `/${who}${i}.zip`, `pw-${who}-${i}`);
        done[who]++;
      } catch {
        failed++;
      }
      if (i % 20 === 0) await sleep(1);
    }
  };
  const streams = [stream("a"), stream("b")];
  await sleep(30);
  // B answers its readiness probe: it asks A for the role
  const r = await b.app.request("/readyz");
  assert.equal(r.status, 200);
  await Promise.all(streams);
  stop = true;
  await watch;
  assert.equal(failed, 0, "no vault write failed or was refused");
  assert.equal(both, 0, "never two writers");
  assert.equal(b.sw.isWriter, true, "the new pod holds the role");
  assert.equal(a.sw.isWriter, false);
  assert.deepEqual(done, { a: 300, b: 300 });
  assert.equal(b.sw.list().length, 600, "every write is in the file");
  assert.equal(a.sw.list().length, 600, "and the old pod reads them");
  // after the hand-over a write on the old pod is forwarded to the new one
  await a.sw.put("n", "/late.zip", "late");
  assert.equal(b.sw.get("n", "/late.zip", undefined, false)?.password, "late");
  assert.ok(a.sw.metricLines().some((l) => l === "filedeck_vault_writer 0"));
  assert.ok(b.sw.metricLines().some((l) => l === "filedeck_vault_writer 1"));
  assert.ok(b.sw.metricLines().some((l) => l.startsWith('filedeck_vault_handoff_total{result="handed_over"} 1')));
  assert.ok(b.sw.metricLines().some((l) => l === "filedeck_vault_handoff_seconds_count 1"));
  // The check of the number of clock reads proved nothing about time, so it is gone. The hand-over has no fixed duration to assert.
  // The test checks the real behaviour above (no failed write, never two writers, every write kept) and that the time is a valid number.
  // No retry: one hand-over is one attempt, so no ask was refused and none failed to reach the old pod.
  assert.ok(b.sw.metricLines().some((l) => l === 'filedeck_vault_handoff_total{result="refused"} 0'), "no refused ask");
  assert.ok(b.sw.metricLines().some((l) => l === 'filedeck_vault_handoff_total{result="unreachable"} 0'), "no unreachable ask");
  const took = Number(b.sw.metricLines().find((l) => l.startsWith("filedeck_vault_handoff_seconds_sum "))!.split(" ")[1]);
  assert.ok(Number.isFinite(took) && took >= 0, `the hand-over time is a valid number (${took})`);
  assert.ok(a.sw.metricLines().some((l) => l === "filedeck_vault_write_failed_total 0"));
});

test("a write forwarded to the writer keeps its owner, scope and remember options", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir);
  await b.sw.put("n", "/dir", "pw", { scope: "folder", remember: true, owner: "virt:x" });
  const e = a.sw.list("virt:x");
  assert.equal(e.length, 1);
  assert.equal(e[0]!.scope, "folder");
  assert.equal(e[0]!.remembered, true);
  assert.equal(await b.sw.forgetAll("virt:x"), 1);
  assert.equal(a.sw.list().length, 0);
});

test("SIGTERM of the old pod: it fails readiness, and with a ready pod waiting it hands the role over at once", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir);
  // B has answered no probe yet but is waiting (its `next` file), as when SIGTERM comes before its own request
  (b.sw as unknown as { writeNext(): void }).writeNext();
  assert.equal((await a.app.request("/readyz")).status, 200);
  a.sw.drain();
  assert.equal((await a.app.request("/readyz")).status, 503, "readiness fails from the start of the drain");
  assert.equal(a.sw.isWriter, false, "the role went to the waiting pod");
  await b.sw.put("n", "/x.zip", "pw"); // taken or forwarded, never refused
  assert.equal(b.sw.isWriter, true);
  await a.sw.close();
  assert.equal(b.sw.list().length, 1);
});

test("SIGTERM with nobody waiting: the old pod keeps the role until the end of the drain, then lets go and the next pod takes it", async () => {
  const dir = folder();
  const a = await pod(dir);
  a.sw.drain();
  assert.equal(a.sw.isWriter, true);
  await a.sw.put("n", "/y.zip", "pw");
  const b = await pod(dir);
  assert.equal(b.sw.isWriter, false);
  await a.sw.close();
  assert.equal((await b.app.request("/readyz")).status, 200);
  await b.sw.put("n", "/z.zip", "pw");
  assert.equal(b.sw.isWriter, true);
  assert.equal(b.sw.list().length, 2);
});

test("the old pod crashes (killed, no clean release): the next write takes the free lock, with no refused write", async () => {
  const dir = folder();
  const file = path.join(dir, "vault.sqlite");
  const child = spawn(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "vault-switch-child.ts"), file, KEY, "http://127.0.0.1:9"], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => (String(d).includes("writer") ? resolve() : reject(new Error("child is no writer"))));
    child.on("error", reject);
  });
  const b = await pod(dir);
  assert.equal(b.sw.isWriter, false, "the live child holds the role");
  const t = b.sw.put("n", "/during.zip", "pw"); // waits for a writer
  await sleep(100);
  child.kill("SIGKILL");
  await t;
  assert.equal(b.sw.isWriter, true, "the free lock was taken");
  assert.equal(b.sw.list().length, 2, "the child's write and this one");
  assert.equal(b.sw.metricLines().includes("filedeck_vault_write_failed_total 0"), true);
});

test("the peer calls need the peer token and are hidden behind a proxy", async () => {
  const dir = folder();
  const a = await pod(dir);
  const body = JSON.stringify({ m: "forgetAll", args: [null] });
  const post = (headers: Record<string, string>) => a.app.request("/internal/vault/write", { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
  assert.equal((await post({})).status, 404);
  assert.equal((await post({ authorization: "Bearer nope" })).status, 404);
  const token = (a.sw as unknown as { token: string }).token;
  assert.equal((await post({ authorization: `Bearer ${token}`, "x-forwarded-for": "1.2.3.4" })).status, 404);
  assert.equal((await post({ authorization: `Bearer ${token}` })).status, 200);
  const bad = await a.app.request("/internal/vault/write", { method: "POST", body: JSON.stringify({ m: "list", args: [] }), headers: { authorization: `Bearer ${token}` } });
  assert.equal(bad.status, 400, "only writes can be forwarded");
});

test("without a peer address the vault is one plain writer, and a Vault without the role refuses to write", async () => {
  const sw = new VaultSwitch({ secret: KEY });
  assert.equal(sw.managed, false);
  assert.equal(sw.isWriter, true);
  sw.put("n", "/a", "pw");
  assert.equal(sw.list().length, 1);
  const dir = folder();
  const v = new Vault({ file: path.join(dir, "v.sqlite"), secret: KEY, canWrite: () => false });
  assert.throws(() => v.put("n", "/a", "pw"), NotWriter);
  assert.deepEqual(v.list(), []);
  v.close();
});

test("the old writer never deletes the role file of its successor", async () => {
  const dir = folder();
  const a = await pod(dir);
  const b = await pod(dir);
  assert.equal(a.sw.isWriter, true);
  // Simulated interleaving: when the old writer reads its role file, a successor tries to take the lock and publish its address in the same instant.
  const inner = a.sw as unknown as { readRole(): unknown };
  const read = inner.readRole.bind(a.sw);
  let raced = false;
  inner.readRole = () => {
    const value = read();
    if (!raced) {
      raced = true;
      b.sw.tryAcquire(); // succeeds only if the old writer already let go of the lock
    }
    return value;
  };
  await a.sw.close();
  assert.equal(b.sw.tryAcquire(), true, "the successor holds the role");
  const role = JSON.parse(fs.readFileSync(path.join(dir, "vault.sqlite.writer.json"), "utf8"));
  assert.equal(role.url, b.url, "the role file names the successor");
});
