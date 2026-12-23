import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { createHub } from "../src/hub.ts";
import { loadConfig } from "../src/config.ts";
import { verifyClaim, USER_HEADER, type Identity } from "../src/auth/identity.ts";
import type { SystemAuth } from "../src/auth/routes.ts";
import { canUseBookmark, filterBookmarks, parseViewAs, VIEW_AS_HEADER } from "../src/auth/view-as.ts";
import { SourceGrants } from "../src/auth/source-grants.ts";
import type { SourceBackend } from "../src/sources/types.ts";

// ---------------------------------------------------------------- unit tests

test("parseViewAs accepts valid sys/virt targets and rejects invalid ones or root", () => {
  assert.deepEqual(parseViewAs("virt:vfolder"), { kind: "virt", name: "vfolder" });
  assert.deepEqual(parseViewAs("sys:bob"), { kind: "sys", name: "bob" });
  for (const bad of ["", "bob", "virt:", ":bob", "other:bob", "sys:root", "virt:root", "sys:../etc", "virt:a b"]) {
    assert.equal(parseViewAs(bad), null, bad);
  }
});

test("canUseBookmark and filterBookmarks enforce canUseNode, virtual grant prefixes and source grants", () => {
  const virt: Identity = {
    kind: "virt",
    name: "vfolder",
    admin: false,
    epoch: 0,
    nodes: { n1: { runAs: "guest", grants: [{ path: "/team", write: false }] } },
  };
  const sys: Identity = { kind: "sys", name: "bob", admin: false, epoch: 0 };
  const sources = new Set(["nas", "s3"]);
  const opts = {
    isSource: (node: string) => sources.has(node),
    sourceAccess: (id: Identity, source: string) => (id.kind === "virt" && source === "nas" ? { write: false } : undefined),
    present: (name: string, node: string) => (name === "bob" ? node === "n1" : undefined),
  };

  const marks = [
    { node: "n1", path: "/team" },
    { node: "n1", path: "/team/docs" },
    { node: "n1", path: "/team-other" },
    { node: "n1", path: "/secret" },
    { node: "n1", path: "/team/../secret" },
    { node: "n2", path: "/team" },
    { node: "nas", path: "/shared" },
    { node: "s3", path: "/bucket" },
  ];

  assert.deepEqual(
    filterBookmarks(virt, marks, opts),
    [
      { node: "n1", path: "/team" },
      { node: "n1", path: "/team/docs" },
      { node: "nas", path: "/shared" },
    ],
  );

  assert.deepEqual(
    filterBookmarks(sys, marks, opts),
    [
      { node: "n1", path: "/team" },
      { node: "n1", path: "/team/docs" },
      { node: "n1", path: "/team-other" },
      { node: "n1", path: "/secret" },
    ],
  );
  assert.equal(canUseBookmark(sys, { node: "n2", path: "/" }, opts), false);
});

// ---------------------------------------------------------------- hub integration tests

const AGENT_TOKEN = "agent-secret-view-as";
const RIGHT_PW = "admin-pw-12345";
type Server = ReturnType<typeof serve>;
interface FakeAgent {
  url: string;
  asked: { method: string; path: string; search: string; viewAsHeader: string | null; claim: ReturnType<typeof verifyClaim> }[];
}

const servers: Server[] = [];
const closers: { close(): Promise<void> }[] = [];
let tmp = "";
let N1: FakeAgent;
let N2: FakeAgent;
let hub: ReturnType<typeof createHub>;
const auditLines: string[] = [];

async function makeAgent(nodeName: string, usersPresent: string[]): Promise<FakeAgent> {
  const f: FakeAgent = { url: "", asked: [] };
  const app = new Hono();
  app.get("/api/info", (c) => c.json({ node: nodeName, version: "1.0.0", accessHeader: true }));
  app.post("/api/auth/lookup", async (c) => {
    const b = (await c.req.json()) as { name?: string };
    return c.json({ exists: typeof b.name === "string" && usersPresent.includes(b.name) });
  });
  app.all("*", (c) => {
    const u = new URL(c.req.url);
    const rawClaim = c.req.header(USER_HEADER);
    const claim = rawClaim ? verifyClaim(rawClaim, AGENT_TOKEN, Date.now()) : null;
    f.asked.push({ method: c.req.method, path: u.pathname, search: u.search, viewAsHeader: c.req.header(VIEW_AS_HEADER) ?? null, claim });
    if (u.pathname === "/api/v1/changes" || u.pathname === "/api/v1/view/changes") {
      return new Response(JSON.stringify({ kind: "ready", node: nodeName }) + "\n", {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    if (u.pathname === "/api/events") {
      return new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (u.pathname === "/api/du") {
      return c.json({ path: u.searchParams.get("path") ?? "/", entries: [], cached: true }, 200, { "x-filedeck-disk-access": "1" });
    }
    if (u.pathname === "/api/fs/list" && u.searchParams.get("slow") === "1") {
      const stream = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode(JSON.stringify({ entries: [] }) + "\n"));
          c.req.raw.signal.addEventListener("abort", () => {
            try {
              ctl.close();
            } catch {
              /* already closed */
            }
          });
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    return c.json({ ok: true, node: nodeName, entries: [] }, 200, { "x-filedeck-disk-access": "1" });
  });
  const srv = await new Promise<Server>((res) => {
    const s: Server = serve({ fetch: app.fetch, port: 0 }, () => res(s));
  });
  servers.push(srv);
  f.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return f;
}

const fakeSourceBackend: SourceBackend = {
  ping: async () => {},
  close: async () => {},
} as unknown as SourceBackend;

const system: SystemAuth = {
  async password(name, pw) {
    return name === "alice" && pw === RIGHT_PW;
  },
  async key() {
    return false;
  },
};
const peer = { incoming: { socket: { remoteAddress: "127.0.0.1", encrypted: false } } };

before(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fd-view-as-")));
  fs.writeFileSync(path.join(tmp, "index.html"), "<!doctype html><title>t</title>");
  N1 = await makeAgent("n1", ["alice", "bob"]);
  N2 = await makeAgent("n2", ["alice"]); // bob does NOT exist on n2
  hub = createHub(
    loadConfig({
      FILEDECK_MODE: "hub",
      FILEDECK_AUTH: "on",
      FILEDECK_AGENT_TOKEN: AGENT_TOKEN,
      FILEDECK_STATIC: tmp,
      FILEDECK_ADMINS: "alice",
      NODES: `n1=${N1.url},n2=${N2.url}`,
      FILEDECK_SOURCES: JSON.stringify([{ name: "nas", type: "sftp", host: "127.0.0.1", user: "u" }]),
      FILEDECK_API_TOKEN: "admin-api-token-view-as",
      FILEDECK_API_TOKEN_SCOPES: "fs-read,changes",
      FILEDECK_API_TOKEN_ACCOUNT: "alice",
      FILEDECK_AUTH_FILE: path.join(tmp, "auth.db"),
      FILEDECK_DIFF_DIR: path.join(tmp, "diff"),
    } as never),
    { nas: fakeSourceBackend },
    (line) => auditLines.push(line),
    { system },
  );
  closers.push(hub);
  hub.auth!.accounts.create({
    name: "vfolder",
    password: "pw-vfolder-123",
    admin: false,
    nodes: { n1: { runAs: "guest", grants: [{ path: "/team", write: false }] } },
  });
  new SourceGrants(hub.auth!.db).setForAccount("virt", "vfolder", { nas: { write: false } });
  hub.auth!.accounts.create({ name: "vnobody", password: "pw-vnobody-123", admin: false, nodes: {} });
});

after(async () => {
  for (const h of closers) await h.close().catch(() => {});
  for (const s of servers) {
    s.close();
    (s as unknown as { closeAllConnections?(): void }).closeAllConnections?.();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const cookie = (kind: "sys" | "virt", name: string) => `__Host-filedeck=${hub.auth!.sessions.create(kind, name)}`;
const go = (c: string, p: string, init: RequestInit = {}) =>
  hub.request("http://localhost" + p, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: c } }, peer as never);

test("hub: admin viewing as a virtual account sees only its granted nodes, roots and network sources", async () => {
  const alice = cookie("sys", "alice");
  // Baseline: alice sees n1, n2, and nas
  const base = (await (await go(alice, "/api/nodes")).json()) as { nodes: { name: string }[]; sources: { name: string }[] };
  assert.deepEqual(base.nodes.map((n) => n.name).sort(), ["n1", "n2"]);
  assert.deepEqual(base.sources.map((s) => s.name), ["nas"]);

  // Via X-FileDeck-View-As header on /api/nodes
  const viaHeader = await go(alice, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "virt:vfolder" } });
  assert.equal(viaHeader.status, 200);
  const hBody = (await viaHeader.json()) as { nodes: { name: string; roots?: string[] }[]; sources: { name: string; readOnly?: boolean }[] };
  assert.deepEqual(hBody.nodes.map((n) => ({ name: n.name, roots: n.roots })), [{ name: "n1", roots: ["/team"] }]);
  assert.deepEqual(hBody.sources.map((s) => ({ name: s.name, readOnly: s.readOnly })), [{ name: "nas", readOnly: true }]);

  // Via /api/admin/view-as preview endpoint
  const viaAdmin = await go(alice, "/api/admin/view-as?kind=virt&name=vfolder");
  assert.equal(viaAdmin.status, 200);
  const aBody = (await viaAdmin.json()) as { account: { kind: string; name: string; admin: boolean }; nodes: { name: string; roots?: string[] }[]; sources: { name: string }[] };
  assert.deepEqual(aBody.account, { kind: "virt", name: "vfolder", admin: false });
  assert.deepEqual(aBody.nodes.map((n) => ({ name: n.name, roots: n.roots })), [{ name: "n1", roots: ["/team"] }]);
  assert.deepEqual(aBody.sources.map((s) => s.name), ["nas"]);

  // Virtual account with zero nodes/sources sees nothing
  const empty = (await (await go(alice, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "virt:vnobody" } })).json()) as { nodes: unknown[]; sources: unknown[] };
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.sources, []);
});

test("hub: admin viewing as a system account follows canUseNode presence even when acting as root", async () => {
  const alice = cookie("sys", "alice");
  const rootRes = await go(alice, "/api/auth/as-root", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: RIGHT_PW }),
  });
  assert.equal(rootRes.status, 200);

  // Viewing as sys:bob must NOT inherit alice's asRoot: bob only exists on n1 and has no source grants
  const res = await go(alice, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "sys:bob" } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { nodes: { name: string }[]; sources: { name: string }[] };
  assert.deepEqual(body.nodes.map((n) => n.name), ["n1"]);
  assert.deepEqual(body.sources, []);

  // Direct proxy to n2 while viewing as sys:bob is refused at hub; n2 is never asked
  const askedBefore = N2.asked.length;
  const blocked = await go(alice, "/api/nodes/n2/api/fs/list?path=/", { headers: { [VIEW_AS_HEADER]: "sys:bob" } });
  assert.equal(blocked.status, 403);
  assert.equal(N2.asked.length, askedBefore, "n2 must not be contacted for sys:bob");
});

test("hub: /api/admin/view-as/bookmarks filters bookmarks strictly by canUseNode, grants and source access", async () => {
  const alice = cookie("sys", "alice");
  const bookmarks = [
    { node: "n1", path: "/team" },
    { node: "n1", path: "/team/sub" },
    { node: "n1", path: "/team-other" },
    { node: "n1", path: "/private" },
    { node: "n2", path: "/team" },
    { node: "nas", path: "/public" },
  ];
  const rVirt = await go(alice, "/api/admin/view-as/bookmarks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "virt", name: "vfolder", bookmarks }),
  });
  assert.equal(rVirt.status, 200);
  assert.deepEqual((await rVirt.json() as { bookmarks: unknown[] }).bookmarks, [
    { node: "n1", path: "/team" },
    { node: "n1", path: "/team/sub" },
    { node: "nas", path: "/public" },
  ]);

  const rSys = await go(alice, "/api/admin/view-as/bookmarks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "sys", name: "bob", bookmarks }),
  });
  assert.equal(rSys.status, 200);
  assert.deepEqual((await rSys.json() as { bookmarks: unknown[] }).bookmarks, [
    { node: "n1", path: "/team" },
    { node: "n1", path: "/team/sub" },
    { node: "n1", path: "/team-other" },
    { node: "n1", path: "/private" },
  ]);
});

test("hub: events (/api/v1/changes and /api/nodes/:node/api/events) enforce target account access and strip viewAs before agent calls", async () => {
  const alice = cookie("sys", "alice");
  const n1Before = N1.asked.length;
  const n2Before = N2.asked.length;

  // Requesting n2 changes while viewing as vfolder is refused at hub
  const deniedChanges = await go(alice, "/api/v1/changes?node=n2&viewAs=virt:vfolder");
  assert.equal(deniedChanges.status, 403);
  assert.equal(N2.asked.length, n2Before);

  // Requesting all-node changes while viewing as vfolder only queries n1's non-admin view route as vfolder
  const ac = new AbortController();
  const changes = await go(alice, "/api/v1/changes?viewAs=virt:vfolder", { signal: ac.signal });
  assert.equal(changes.status, 200);
  const reader = changes.body!.getReader();
  await reader.read();
  ac.abort();
  await reader.cancel().catch(() => {});
  assert.equal(N2.asked.length, n2Before, "n2 must not be queried in merged changes");
  const n1Calls = N1.asked.slice(n1Before);
  assert.ok(n1Calls.some((x) => x.path === "/api/v1/view/changes" && x.claim?.kind === "virt" && x.claim.name === "vfolder" && x.claim.storageView === true));

  // Folder events on n2 are refused; folder events on n1 strip viewAs query and header and send vfolder's claim
  const deniedEvents = await go(alice, "/api/nodes/n2/api/events?path=/&viewAs=virt:vfolder");
  assert.equal(deniedEvents.status, 403);
  assert.equal(N2.asked.length, n2Before);

  const okEvents = await go(alice, "/api/nodes/n1/api/events?path=/team&viewAs=virt:vfolder", {
    headers: { [VIEW_AS_HEADER]: "virt:vfolder" },
  });
  assert.equal(okEvents.status, 200);
  await okEvents.text();
  const lastEventCall = N1.asked.at(-1)!;
  assert.equal(lastEventCall.path, "/api/events");
  assert.equal(lastEventCall.search, "?path=%2Fteam", "viewAs query parameter is stripped before forwarding");
  assert.equal(lastEventCall.viewAsHeader, null, "x-filedeck-view-as header is stripped before forwarding");
  assert.equal(lastEventCall.claim?.kind, "virt");
  assert.equal(lastEventCall.claim?.name, "vfolder");
});

test("hub: view-as refuses non-admins, API tokens, write methods, invalid targets and records audit metadata", async () => {
  const bob = cookie("sys", "bob");
  const vfolder = cookie("virt", "vfolder");
  const alice = cookie("sys", "alice");

  // Non-admins cannot use X-FileDeck-View-As, ?viewAs=, or /api/admin/view-as*
  for (const c of [bob, vfolder]) {
    assert.equal((await go(c, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "sys:alice" } })).status, 403);
    assert.equal((await go(c, "/api/nodes?viewAs=sys:alice")).status, 403);
    assert.equal((await go(c, "/api/admin/view-as?kind=sys&name=alice")).status, 403);
    assert.equal(
      (await go(c, "/api/admin/view-as/bookmarks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "sys", name: "alice", bookmarks: [] }) })).status,
      403,
    );
  }

  // API token (even acting as admin alice) cannot use view-as
  const tokenRes = await hub.request("http://localhost/api/nodes/n1/api/fs/list?path=/", {
    headers: { "x-filedeck-token": "admin-api-token-view-as", [VIEW_AS_HEADER]: "virt:vfolder" },
  }, peer as never);
  assert.equal(tokenRes.status, 403);

  // Write methods are refused in view-as mode and agent is never asked
  const askedBefore = N1.asked.length;
  const writeRes = await go(alice, "/api/nodes/n1/api/fs/write?path=/team/x", {
    method: "PUT",
    headers: { [VIEW_AS_HEADER]: "virt:vfolder", "content-type": "text/plain" },
    body: "nope",
  });
  assert.equal(writeRes.status, 403);
  assert.equal(N1.asked.length, askedBefore, "write in view-as mode must not reach agent");

  // Invalid targets and unknown virtual accounts
  assert.equal((await go(alice, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "sys:root" } })).status, 400);
  assert.equal((await go(alice, "/api/nodes", { headers: { [VIEW_AS_HEADER]: "virt:does-not-exist" } })).status, 404);
  assert.equal((await go(alice, "/api/nodes?viewAs=sys:bob", { headers: { [VIEW_AS_HEADER]: "virt:vfolder" } })).status, 400);

  // Admin preview endpoint records audit entry with real admin user
  const auditBefore = auditLines.length;
  assert.equal((await go(alice, "/api/admin/view-as?kind=virt&name=vfolder")).status, 200);
  const newAudit = auditLines.slice(auditBefore).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(newAudit.some((e) => e.route === "/api/admin/view-as" && e.user === "sys:alice" && e.status === 200));
});

test("hub: S02/S03/S12 view-as is visibility-only, blocks file reads/vault/fresh-du, and audits every request", async () => {
  const alice = cookie("sys", "alice");
  await hub.vault.put("n1", "/home/bob/a.pdf", "bob-secret-pw", { remember: true, scope: "file", owner: "sys:bob" });

  // S02: vault routes and password-protected content routes are refused
  const vaultRes = await go(alice, "/api/vault", { headers: { [VIEW_AS_HEADER]: "sys:bob" } });
  assert.equal(vaultRes.status, 403);

  const askedBefore = N1.asked.length;
  const auditBefore = auditLines.length;

  for (const blockedPath of [
    "/api/nodes/n1/api/fs/read?path=/home/bob/.ssh/id_ed25519",
    "/api/nodes/n1/api/fs/download?path=/home/bob/secret.txt",
    "/api/nodes/n1/api/fs/text?path=/home/bob/notes.txt",
    "/api/nodes/n1/api/pdf/decrypted?path=/home/bob/a.pdf",
    "/api/nodes/n1/api/archive/list?path=/home/bob/a.zip",
    "/api/nodes/n1/api/du?path=/home/bob&fresh=1",
  ]) {
    const res = await go(alice, blockedPath, { headers: { [VIEW_AS_HEADER]: "sys:bob" } });
    assert.equal(res.status, 403, `expected 403 for ${blockedPath}`);
  }
  assert.equal(N1.asked.length, askedBefore, "blocked view-as routes must never reach the agent");

  // S12: /api/du without fresh=1 is allowed and forces cachedOnly=1
  const duRes = await go(alice, "/api/nodes/n1/api/du?path=/team", { headers: { [VIEW_AS_HEADER]: "virt:vfolder" } });
  assert.equal(duRes.status, 200);
  const lastDu = N1.asked.at(-1)!;
  assert.equal(lastDu.path, "/api/du");
  const duParams = new URLSearchParams(lastDu.search);
  assert.equal(duParams.get("cachedOnly"), "1");
  assert.equal(duParams.get("fresh"), null);

  // S03: refused write also records viewAs target in audit log
  const putRes = await go(alice, "/api/nodes/n1/api/fs/write?path=/team/x", {
    method: "PUT",
    headers: { [VIEW_AS_HEADER]: "virt:vfolder", "content-type": "text/plain" },
    body: "nope",
  });
  assert.equal(putRes.status, 403);

  // S03: every view-as request (GET allowed, GET refused, PUT refused) produced an audit line with admin + viewAs
  const entries = auditLines.slice(auditBefore).map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.ok(entries.some((e) => e.user === "sys:alice" && e.viewAs === "sys:bob" && e.route === "/api/nodes/n1/api/fs/read" && e.status === 403 && (e.query as Record<string, string>)?.path === "/home/bob/.ssh/id_ed25519"));
  assert.ok(entries.some((e) => e.user === "sys:alice" && e.viewAs === "virt:vfolder" && e.route === "/api/nodes/n1/api/du" && e.status === 200));
  assert.ok(entries.some((e) => e.user === "sys:alice" && e.viewAs === "virt:vfolder" && e.route === "/api/nodes/n1/api/fs/write" && e.method === "PUT" && e.status === 403));
});

test("hub: S04 ending the administrator account cuts an in-flight view-as stream immediately", async () => {
  const alice = cookie("sys", "alice");
  const res = await go(alice, "/api/nodes/n1/api/fs/list?path=/team&slow=1", {
    headers: { [VIEW_AS_HEADER]: "virt:vfolder" },
  });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);

  // End the administrator's account: the view-as stream must be cut immediately
  const rejected = assert.rejects(reader.read(), /the account changed|AbortError/i);
  await hub.accountChanged({ kind: "sys", name: "alice", admin: true, epoch: hub.auth!.accounts.epochOf("sys", "alice") });
  await rejected;
});
