import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import type { AddressInfo } from "node:net";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { loadConfig } from "../src/config.ts";
import { createHub, edgeMtlsListener } from "../src/hub.ts";
import { isEdgeClientAllowed, parseCertSans, startEdgeMtlsListener } from "../src/edge-mtls.ts";
import { clientOf, trustProxies } from "../src/audit.ts";
import { createMcp } from "../src/mcp/index.ts";
import { DISK_ACCESS_HEADER } from "../src/disk-history-types.ts";

interface TestCertPair {
  cert: string;
  key: string;
  certPem: Buffer;
  keyPem: Buffer;
}

function makeCa(dir: string, name: string): TestCertPair {
  const key = path.join(dir, `${name}.key`);
  const cert = path.join(dir, `${name}.crt`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", key, "-out", cert, "-days", "2",
    "-subj", `/CN=${name}`,
    "-addext", "basicConstraints=critical,CA:TRUE",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ], { stdio: "ignore" });
  return { cert, key, certPem: fs.readFileSync(cert), keyPem: fs.readFileSync(key) };
}

function issueCert(dir: string, name: string, ca: TestCertPair, opts: { cn?: string; san?: string; eku?: string } = {}): TestCertPair {
  const key = path.join(dir, `${name}.key`);
  const csr = path.join(dir, `${name}.csr`);
  const cert = path.join(dir, `${name}.crt`);
  const ext = path.join(dir, `${name}.ext`);
  const cn = opts.cn ?? name;
  const lines = [
    "basicConstraints=CA:FALSE",
    "keyUsage=critical,digitalSignature,keyEncipherment",
    `extendedKeyUsage=${opts.eku ?? "serverAuth,clientAuth"}`,
  ];
  if (opts.san) lines.push(`subjectAltName=${opts.san}`);
  fs.writeFileSync(ext, lines.join("\n") + "\n");
  execFileSync("openssl", [
    "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-keyout", key, "-out", csr, "-subj", `/CN=${cn}`,
  ], { stdio: "ignore" });
  execFileSync("openssl", [
    "x509", "-req", "-in", csr, "-CA", ca.cert, "-CAkey", ca.key,
    "-CAcreateserial", "-out", cert, "-days", "2", "-extfile", ext,
  ], { stdio: "ignore" });
  return { cert, key, certPem: fs.readFileSync(cert), keyPem: fs.readFileSync(key) };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpsGet(port: number, reqPath: string, opts: https.RequestOptions & { headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        agent: false,
        ...opts,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error("HTTPS request timed out"));
    });
    req.end();
  });
}

function httpGet(port: number, reqPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: reqPath, method: "GET", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.setTimeout(5000, () => {
      req.destroy(new Error("HTTP request timed out"));
    });
    req.end();
  });
}

function serverFingerprint(port: number, client: TestCertPair, ca: TestCertPair): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tls.connect(
      {
        host: "127.0.0.1",
        port,
        servername: "localhost",
        ca: ca.certPem,
        cert: client.certPem,
        key: client.keyPem,
      },
      () => {
        const fp = s.getPeerCertificate().fingerprint256;
        s.destroy();
        resolve(fp);
      },
    );
    s.on("error", reject);
    s.setTimeout(5000, () => {
      s.destroy();
      reject(new Error("TLS fingerprint timed out"));
    });
  });
}

test("parseCertSans and isEdgeClientAllowed match CN, DNS, URI and IP entries", () => {
  assert.deepEqual(
    parseCertSans("DNS:envoy.internal, URI:spiffe://cluster.local/ns/envoy/sa/gw, IP Address:10.0.0.2"),
    [
      { kind: "DNS", value: "envoy.internal" },
      { kind: "URI", value: "spiffe://cluster.local/ns/envoy/sa/gw" },
      { kind: "IP ADDRESS", value: "10.0.0.2" },
    ],
  );
  const cert = {
    subject: { CN: "envoy-edge" },
    subjectaltname: "DNS:envoy.internal, URI:spiffe://cluster.local/ns/envoy/sa/gw, IP Address:10.0.0.2",
  } as tls.PeerCertificate;

  assert.equal(isEdgeClientAllowed(cert, []), true);
  assert.equal(isEdgeClientAllowed(cert, ["envoy-edge"]), true);
  assert.equal(isEdgeClientAllowed(cert, ["CN:ENVOY-EDGE"]), true);
  assert.equal(isEdgeClientAllowed(cert, ["DNS:envoy.internal"]), true);
  assert.equal(isEdgeClientAllowed(cert, ["URI:spiffe://cluster.local/ns/envoy/sa/gw"]), true);
  assert.equal(isEdgeClientAllowed(cert, ["IP:10.0.0.2"]), true);
  assert.equal(isEdgeClientAllowed(cert, ["other-client"]), false);
  assert.equal(isEdgeClientAllowed(cert, ["DNS:other.internal"]), false);
  assert.equal(isEdgeClientAllowed({} as tls.PeerCertificate, ["envoy-edge"]), false);
});

test("loadConfig validates FILEDECK_EDGE_MTLS_* options", () => {
  const base = { FILEDECK_MODE: "hub", PORT: "8080", FILEDECK_HUB_METRICS_PORT: "9091", FILEDECK_MCP_PORT: "9092" };
  assert.throws(() => loadConfig({ ...base, FILEDECK_EDGE_MTLS_PORT: "8443" }), /requires FILEDECK_EDGE_MTLS_TLS_CERT/);
  assert.throws(() => loadConfig({ ...base, FILEDECK_EDGE_MTLS_PORT: "8080", FILEDECK_EDGE_MTLS_TLS_CERT: "a", FILEDECK_EDGE_MTLS_TLS_KEY: "b", FILEDECK_EDGE_MTLS_CLIENT_CA: "c" }), /differ from PORT/);
  assert.throws(() => loadConfig({ ...base, FILEDECK_EDGE_MTLS_PORT: "9092", FILEDECK_EDGE_MTLS_TLS_CERT: "a", FILEDECK_EDGE_MTLS_TLS_KEY: "b", FILEDECK_EDGE_MTLS_CLIENT_CA: "c" }), /differ from PORT/);
  const cfg = loadConfig({
    ...base,
    FILEDECK_EDGE_MTLS_PORT: "8443",
    FILEDECK_EDGE_MTLS_HOST: "0.0.0.0",
    FILEDECK_EDGE_MTLS_TLS_CERT: "/etc/tls/tls.crt",
    FILEDECK_EDGE_MTLS_TLS_KEY: "/etc/tls/tls.key",
    FILEDECK_EDGE_MTLS_CLIENT_CA: "/etc/ca/ca.crt",
    FILEDECK_EDGE_MTLS_ALLOWED_CLIENTS: "envoy-edge, DNS:envoy.internal ",
    FILEDECK_EDGE_MTLS_TRUSTED_PROXIES: "2",
    FILEDECK_EDGE_MTLS_POLL_MS: "5000",
  });
  assert.equal(cfg.edgeMtlsPort, 8443);
  assert.equal(cfg.edgeMtlsHost, "0.0.0.0");
  assert.deepEqual(cfg.edgeMtlsAllowedClients, ["envoy-edge", "DNS:envoy.internal"]);
  assert.equal(cfg.edgeMtlsTrustedProxies, 2);
  assert.equal(cfg.edgeMtlsPollMs, 5000);
});

test("mTLS listener accepts valid client cert, trusts forwarded headers only on mTLS, refuses missing/unauthorised certs, and keeps plain 8080 untrusted", async (t) => {
  const dir = makeTempDir("filedeck-edge-mtls-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const serverCa = makeCa(dir, "server-ca");
  const serverCert = issueCert(dir, "server", serverCa, { cn: "localhost", san: "DNS:localhost,IP:127.0.0.1", eku: "serverAuth" });
  const clientCa = makeCa(dir, "client-ca");
  const goodClient = issueCert(dir, "envoy", clientCa, { cn: "envoy-edge", san: "DNS:envoy.internal", eku: "clientAuth" });
  const wrongCnClient = issueCert(dir, "other", clientCa, { cn: "not-envoy", san: "DNS:other.internal", eku: "clientAuth" });
  const rogueCa = makeCa(dir, "rogue-ca");
  const rogueClient = issueCert(dir, "rogue", rogueCa, { cn: "envoy-edge", san: "DNS:envoy.internal", eku: "clientAuth" });

  const sockets = new WeakSet<object>();
  const app = new Hono();
  app.use("*", trustProxies((c) => {
    const sock = (c.env as { incoming?: { socket?: object } } | undefined)?.incoming?.socket;
    return sock && sockets.has(sock) ? 1 : 0;
  }));
  app.get("/whoami", (c) => c.json({
    client: clientOf(c),
    hops: c.get("trustedProxies" as never),
  }));

  const plainServer = createAdaptorServer({ fetch: app.fetch }) as http.Server;
  await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
  const plainPort = (plainServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => plainServer.close(() => r())));

  const handle = startEdgeMtlsListener(
    app,
    {
      host: "127.0.0.1",
      port: 0,
      cert: serverCert.cert,
      key: serverCert.key,
      clientCa: clientCa.cert,
      allowedClients: ["envoy-edge"],
      trustedProxies: 1,
      pollMs: 0,
    },
    { sockets, trustedProxies: 1 },
    { log: () => undefined },
  );
  await new Promise<void>((r) => handle.server.once("listening", r));
  const edgePort = (handle.server.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => {
    handle.stopWatch();
    handle.server.closeAllConnections?.();
    handle.server.close(() => r());
  }));

  // 1. Valid client cert succeeds and X-Forwarded-For is trusted on mTLS listener.
  const ok = await httpsGet(edgePort, "/whoami", {
    ca: serverCa.certPem,
    cert: goodClient.certPem,
    key: goodClient.keyPem,
    servername: "localhost",
    headers: { "x-forwarded-for": "203.0.113.42", "x-forwarded-proto": "https" },
  });
  assert.equal(ok.status, 200);
  const okJson = JSON.parse(ok.body) as { client: { ip: string; peer?: string }; hops: number };
  assert.equal(okJson.hops, 1);
  assert.equal(okJson.client.ip, "203.0.113.42");
  assert.equal(okJson.client.peer, "127.0.0.1");

  // 2a. Missing client cert is refused.
  await assert.rejects(() => httpsGet(edgePort, "/whoami", { ca: serverCa.certPem, servername: "localhost" }));

  // 2b. Client cert signed by untrusted CA is refused.
  await assert.rejects(() => httpsGet(edgePort, "/whoami", {
    ca: serverCa.certPem,
    cert: rogueClient.certPem,
    key: rogueClient.keyPem,
    servername: "localhost",
  }));

  // 2c. Client cert signed by valid CA but not in allowedClients is refused.
  await assert.rejects(() => httpsGet(edgePort, "/whoami", {
    ca: serverCa.certPem,
    cert: wrongCnClient.certPem,
    key: wrongCnClient.keyPem,
    servername: "localhost",
  }));

  // 3. Plain listener ignores client-supplied X-Forwarded-For when mTLS listener is active.
  const plain = await httpGet(plainPort, "/whoami", { "x-forwarded-for": "203.0.113.99", "x-forwarded-proto": "https" });
  assert.equal(plain.status, 200);
  const plainJson = JSON.parse(plain.body) as { client: { ip: string; peer?: string }; hops: number };
  assert.equal(plainJson.hops, 0);
  assert.equal(plainJson.client.ip, "127.0.0.1");
  assert.equal(plainJson.client.peer, undefined);
});

test("live cert/key/CA rotation succeeds with zero failed requests on a continuous probe and ignores corrupt writes", async (t) => {
  const dir = makeTempDir("filedeck-edge-rotate-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const serverCa = makeCa(dir, "server-ca");
  const serverCert1 = issueCert(dir, "server1", serverCa, { cn: "localhost", san: "DNS:localhost,IP:127.0.0.1", eku: "serverAuth" });
  const serverCert2 = issueCert(dir, "server2", serverCa, { cn: "localhost", san: "DNS:localhost,IP:127.0.0.1", eku: "serverAuth" });
  const clientCa1 = makeCa(dir, "client-ca1");
  const client1 = issueCert(dir, "client1", clientCa1, { cn: "envoy-edge", eku: "clientAuth" });
  const clientCa2 = makeCa(dir, "client-ca2");
  const client2 = issueCert(dir, "client2", clientCa2, { cn: "envoy-edge", eku: "clientAuth" });

  const liveCert = path.join(dir, "tls.crt");
  const liveKey = path.join(dir, "tls.key");
  const liveCa = path.join(dir, "ca.crt");
  fs.copyFileSync(serverCert1.cert, liveCert);
  fs.copyFileSync(serverCert1.key, liveKey);
  fs.copyFileSync(clientCa1.cert, liveCa);

  const sockets = new WeakSet<object>();
  const app = new Hono();
  app.get("/healthz", (c) => c.text("ok"));

  const handle = startEdgeMtlsListener(
    app,
    {
      host: "127.0.0.1",
      port: 0,
      cert: liveCert,
      key: liveKey,
      clientCa: liveCa,
      pollMs: 100,
    },
    { sockets, trustedProxies: 1 },
    { log: () => undefined },
  );
  await new Promise<void>((r) => handle.server.once("listening", r));
  const edgePort = (handle.server.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => {
    handle.stopWatch();
    handle.server.closeAllConnections?.();
    handle.server.close(() => r());
  }));

  const fpBefore = await serverFingerprint(edgePort, client1, serverCa);

  // Continuous probe loop with client1 (valid under CA1 and CA1+CA2 bundle) while rotating server cert + CA bundle.
  let probing = true;
  let probesOk = 0;
  const probeErrors: string[] = [];
  const probeLoop = (async () => {
    while (probing) {
      try {
        const res = await httpsGet(edgePort, "/healthz", {
          ca: serverCa.certPem,
          cert: client1.certPem,
          key: client1.keyPem,
          servername: "localhost",
        });
        if (res.status !== 200) probeErrors.push(`status ${res.status}`);
        else probesOk++;
      } catch (e) {
        probeErrors.push((e as Error).message);
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  })();

  // Rotate server cert/key and expand CA bundle to trust both CA1 and CA2.
  fs.copyFileSync(serverCert2.cert, liveCert);
  fs.copyFileSync(serverCert2.key, liveKey);
  fs.writeFileSync(liveCa, Buffer.concat([clientCa1.certPem, Buffer.from("\n"), clientCa2.certPem]));
  const reloaded = await handle.reload();
  assert.equal(reloaded, true);

  // Wait a bit for the probe loop to exercise the rotated listener.
  await new Promise((r) => setTimeout(r, 150));
  probing = false;
  await probeLoop;

  assert.equal(probeErrors.length, 0, `expected zero failed probes, got: ${probeErrors.join("; ")}`);
  assert.ok(probesOk > 0);

  const fpAfter = await serverFingerprint(edgePort, client1, serverCa);
  assert.notEqual(fpAfter, fpBefore, "server certificate fingerprint must update live");

  // New client cert signed by clientCa2 is now accepted without restart.
  const c2Res = await httpsGet(edgePort, "/healthz", {
    ca: serverCa.certPem,
    cert: client2.certPem,
    key: client2.keyPem,
    servername: "localhost",
  });
  assert.equal(c2Res.status, 200);

  // Corrupt cert file is ignored and the live context continues serving.
  fs.writeFileSync(liveCert, "not a valid pem");
  assert.equal(await handle.reload(), false);
  const stillOk = await httpsGet(edgePort, "/healthz", {
    ca: serverCa.certPem,
    cert: client2.certPem,
    key: client2.keyPem,
    servername: "localhost",
  });
  assert.equal(stillOk.status, 200);
});

test("hub integration: /healthz, /readyz, /api/du, auth enforcement and MCP work alongside mTLS edge listener", async (t) => {
  const dir = makeTempDir("filedeck-hub-mtls-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const serverCa = makeCa(dir, "server-ca");
  const serverCert = issueCert(dir, "server", serverCa, { cn: "localhost", san: "DNS:localhost,IP:127.0.0.1", eku: "serverAuth" });
  const clientCa = makeCa(dir, "client-ca");
  const goodClient = issueCert(dir, "envoy", clientCa, { cn: "envoy-edge", eku: "clientAuth" });

  // Fake agent serving /api/info, /api/du and /healthz.
  const agent = http.createServer((req, res) => {
    if (req.url === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ accessHeader: true }));
      return;
    }
    if (req.url?.startsWith("/api/du")) {
      res.writeHead(200, { "content-type": "application/json", [DISK_ACCESS_HEADER]: "1" });
      res.end(JSON.stringify({ path: "/data", totalBytes: 4096 }));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  await new Promise<void>((r) => agent.listen(0, "127.0.0.1", r));
  const agentPort = (agent.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => agent.close(() => r())));

  const grantsFile = path.join(dir, "grants.json");
  const tokenFile = path.join(dir, "mcp-token");
  fs.writeFileSync(tokenFile, "test-mcp-token-0123456789");
  fs.writeFileSync(grantsFile, JSON.stringify([
    { id: "g1", tokenFile, resources: ["filedeck://"], tools: ["*"] },
  ]));

  const staticDir = path.join(dir, "web");
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, "index.html"), "<!doctype html><html><head><title>FileDeck</title></head><body><script>1</script></body></html>");

  const auditLines: Record<string, unknown>[] = [];
  const cfg = loadConfig({
    FILEDECK_MODE: "hub",
    FILEDECK_AUTH: "on",
    FILEDECK_STATIC: staticDir,
    FILEDECK_AGENT_TOKEN: "test-agent-token-0123456789",
    FILEDECK_API_TOKEN: "test-du-token-0123456789",
    FILEDECK_API_TOKEN_ACCOUNT: "du-bot",
    FILEDECK_ADMINS: "du-bot",
    FILEDECK_VAULT_FILE: ":memory:",
    FILEDECK_AUTH_FILE: ":memory:",
    FILEDECK_TRUSTED_PROXIES: "1",
    NODES: `node1=http://127.0.0.1:${agentPort}`,
    FILEDECK_EDGE_MTLS_PORT: "8443",
    FILEDECK_EDGE_MTLS_HOST: "127.0.0.1",
    FILEDECK_EDGE_MTLS_TLS_CERT: serverCert.cert,
    FILEDECK_EDGE_MTLS_TLS_KEY: serverCert.key,
    FILEDECK_EDGE_MTLS_CLIENT_CA: clientCa.cert,
    FILEDECK_EDGE_MTLS_POLL_MS: "0",
    FILEDECK_MCP_PORT: "9092",
    FILEDECK_MCP_GRANTS_FILE: grantsFile,
    FILEDECK_MCP_ALLOW_PLAINTEXT: "1",
  });

  const hub = createHub(cfg, undefined, (line) => auditLines.push(JSON.parse(line) as Record<string, unknown>), { agentsConfirm: true });
  t.after(() => hub.close());

  const plainServer = createAdaptorServer({ fetch: hub.fetch }) as http.Server;
  await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
  const plainPort = (plainServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => plainServer.close(() => r())));

  const edge = edgeMtlsListener(hub, { ...cfg, edgeMtlsPort: 0 }, { log: () => undefined });
  assert.ok(edge);
  await new Promise<void>((r) => edge.server.once("listening", r));
  const edgePort = (edge.server.address() as AddressInfo).port;
  t.after(() => new Promise<void>((r) => {
    edge.stopWatch();
    edge.server.closeAllConnections?.();
    edge.server.close(() => r());
  }));

  // Pick a free port for MCP since createMcp skips falsy port 0.
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const freeMcpPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));

  const mcp = await createMcp({ ...cfg, port: plainPort, mcpPort: freeMcpPort, host: "127.0.0.1" }, hub as never, { log: () => undefined });
  assert.ok(mcp);
  await new Promise<void>((r) => mcp.server.listen(0, "127.0.0.1", r));
  const mcpPort = (mcp.server.address() as AddressInfo).port;
  t.after(async () => {
    await mcp.stop();
    await new Promise<void>((r) => {
      mcp.server.closeAllConnections?.();
      mcp.server.close(() => r());
    });
  });

  // /healthz and /readyz work on both plain 8080 and mTLS edge listener.
  assert.equal((await httpGet(plainPort, "/healthz")).status, 200);
  assert.equal((await httpGet(plainPort, "/readyz")).status, 200);
  assert.equal((await httpsGet(edgePort, "/healthz", { ca: serverCa.certPem, cert: goodClient.certPem, key: goodClient.keyPem, servername: "localhost" })).status, 200);
  assert.equal((await httpsGet(edgePort, "/readyz", { ca: serverCa.certPem, cert: goodClient.certPem, key: goodClient.keyPem, servername: "localhost" })).status, 200);

  // Protected route on plain 8080 requires credentials.
  assert.equal((await httpGet(plainPort, "/api/nodes")).status, 401);

  // filedeck du works with API token on plain 8080 and via mTLS edge.
  const duPlain = await httpGet(plainPort, "/api/nodes/node1/api/du?path=/data", { "x-filedeck-token": "test-du-token-0123456789" });
  assert.equal(duPlain.status, 200, duPlain.body);
  assert.match(duPlain.body, /4096/);

  const duEdge = await httpsGet(edgePort, "/api/nodes/node1/api/du?path=/data", {
    ca: serverCa.certPem,
    cert: goodClient.certPem,
    key: goodClient.keyPem,
    servername: "localhost",
    headers: { "x-filedeck-token": "test-du-token-0123456789", "x-forwarded-for": "198.51.100.7" },
  });
  assert.equal(duEdge.status, 200);
  assert.match(duEdge.body, /4096/);

  // MCP healthz/readyz work alongside the mTLS edge listener.
  assert.equal((await httpGet(mcpPort, "/mcp/healthz")).status, 200);
  assert.equal((await httpGet(mcpPort, "/mcp/readyz")).status, 200);
});
