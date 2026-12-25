import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign as cryptoSign, createPublicKey, type KeyObject } from "node:crypto";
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
  keyObject: KeyObject;
  subjectDer: Buffer;
}

// Minimal pure-Node ASN.1 DER helpers so tests run without an external `openssl` binary (e.g. Docker build stage).
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
const derSeq = (...p: Buffer[]) => derTag(0x30, ...p);
const derSet = (...p: Buffer[]) => derTag(0x31, ...p);
const derCtx = (n: number, ...p: Buffer[]) => derTag(0xa0 + n, ...p);
const derOid = (oid: readonly number[]) => {
  const out: number[] = [(oid[0] ?? 0) * 40 + (oid[1] ?? 0)];
  for (let i = 2; i < oid.length; i++) {
    let v = oid[i] ?? 0;
    const tmp = [v & 0x7f];
    while ((v >>= 7) > 0) tmp.unshift(0x80 | (v & 0x7f));
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
};
const derBool = (v: boolean) => derTag(0x01, Buffer.from([v ? 0xff : 0x00]));
const derInt = (bytes: Buffer) => {
  const b = (bytes[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes;
  return derTag(0x02, b);
};
const derBitString = (bytes: Buffer) => derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOctet = (bytes: Buffer) => derTag(0x04, bytes);
const derUtf8 = (s: string) => derTag(0x0c, Buffer.from(s, "utf8"));
const derGeneralizedTime = (d: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  const s = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  return derTag(0x18, Buffer.from(s, "ascii"));
};
const derCn = (cn: string) => derSeq(derSet(derSeq(derOid([2, 5, 4, 3]), derUtf8(cn))));
const derExt = (oid: number[], value: Buffer, critical = false) =>
  derSeq(derOid(oid), ...(critical ? [derBool(true)] : []), derOctet(value));
const derPem = (label: string, der: Buffer) => {
  const b64 = der.toString("base64").replace(/.{1,64}/g, "$&\n");
  return Buffer.from(`-----BEGIN ${label}-----\n${b64}-----END ${label}-----\n`);
};

const OID_ECDSA_SHA256 = [1, 2, 840, 10045, 4, 3, 2];
const OID_BASIC_CONSTRAINTS = [2, 5, 29, 19];
const OID_KEY_USAGE = [2, 5, 29, 15];
const OID_EXT_KEY_USAGE = [2, 5, 29, 37];
const OID_SUBJECT_ALT_NAME = [2, 5, 29, 17];
const OID_EKU_SERVER_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 1];
const OID_EKU_CLIENT_AUTH = [1, 3, 6, 1, 5, 5, 7, 3, 2];

function buildX509(
  subjectCn: string,
  issuerDer: Buffer,
  issuerKey: KeyObject,
  subjectKey: KeyObject,
  extensions: Buffer[],
): Buffer {
  const serial = randomBytes(16);
  serial[0] = (serial[0] ?? 0) & 0x7f;
  if (serial[0] === 0) serial[0] = 1;
  const now = Date.now();
  const notBefore = new Date(now - 60 * 60 * 1000);
  const notAfter = new Date(now + 2 * 24 * 60 * 60 * 1000);
  const algId = derSeq(derOid(OID_ECDSA_SHA256));
  const spki = createPublicKey(subjectKey).export({ type: "spki", format: "der" }) as Buffer;
  const subjectDer = derCn(subjectCn);
  const tbs = derSeq(
    derCtx(0, derInt(Buffer.from([2]))), // v3
    derInt(serial),
    algId,
    issuerDer,
    derSeq(derGeneralizedTime(notBefore), derGeneralizedTime(notAfter)),
    subjectDer,
    spki,
    derCtx(3, derSeq(...extensions)),
  );
  const sig = cryptoSign("sha256", tbs, issuerKey);
  return derSeq(tbs, algId, derBitString(sig));
}

function encodeKeyUsage(bits: number[]): Buffer {
  // DER BIT STRING with bit 0 at MSB of byte 0.
  let val = 0;
  let maxBit = 0;
  for (const b of bits) {
    val |= 1 << (7 - b);
    if (b > maxBit) maxBit = b;
  }
  const unused = 7 - maxBit;
  return derTag(0x03, Buffer.from([unused, val]));
}

function encodeSan(san: string): Buffer {
  const entries: Buffer[] = [];
  for (const raw of san.split(",")) {
    const part = raw.trim();
    if (part.startsWith("DNS:")) {
      entries.push(derTag(0x82, Buffer.from(part.slice(4), "ascii")));
    } else if (part.startsWith("IP:")) {
      const octets = part.slice(3).split(".").map((x) => Number(x));
      entries.push(derTag(0x87, Buffer.from(octets)));
    } else if (part.startsWith("URI:")) {
      entries.push(derTag(0x86, Buffer.from(part.slice(4), "ascii")));
    }
  }
  return derSeq(...entries);
}

function writePair(dir: string, name: string, keyObject: KeyObject, certDer: Buffer, subjectDer: Buffer): TestCertPair {
  const key = path.join(dir, `${name}.key`);
  const cert = path.join(dir, `${name}.crt`);
  const keyPem = Buffer.from(keyObject.export({ type: "pkcs8", format: "pem" }));
  const certPem = derPem("CERTIFICATE", certDer);
  fs.writeFileSync(key, keyPem);
  fs.writeFileSync(cert, certPem);
  return { cert, key, certPem, keyPem, keyObject, subjectDer };
}

function makeCa(dir: string, name: string): TestCertPair {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const subjectDer = derCn(name);
  const certDer = buildX509(name, subjectDer, privateKey, privateKey, [
    derExt(OID_BASIC_CONSTRAINTS, derSeq(derBool(true)), true),
    derExt(OID_KEY_USAGE, encodeKeyUsage([5, 6]), true), // keyCertSign, cRLSign
  ]);
  return writePair(dir, name, privateKey, certDer, subjectDer);
}

function issueCert(dir: string, name: string, ca: TestCertPair, opts: { cn?: string; san?: string; eku?: string } = {}): TestCertPair {
  const cn = opts.cn ?? name;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ekuNames = (opts.eku ?? "serverAuth,clientAuth").split(",").map((s) => s.trim());
  const ekuOids = ekuNames.map((n) => (n === "serverAuth" ? derOid(OID_EKU_SERVER_AUTH) : derOid(OID_EKU_CLIENT_AUTH)));
  const exts: Buffer[] = [
    derExt(OID_BASIC_CONSTRAINTS, derSeq()),
    derExt(OID_KEY_USAGE, encodeKeyUsage([0, 2]), true), // digitalSignature, keyEncipherment
    derExt(OID_EXT_KEY_USAGE, derSeq(...ekuOids)),
  ];
  if (opts.san) exts.push(derExt(OID_SUBJECT_ALT_NAME, encodeSan(opts.san)));
  const subjectDer = derCn(cn);
  const certDer = buildX509(cn, ca.subjectDer, ca.keyObject, privateKey, exts);
  return writePair(dir, name, privateKey, certDer, subjectDer);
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
