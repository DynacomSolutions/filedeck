import { watch, readFileSync, statSync, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createServer as createTlsServer, type Server as TlsServer } from "node:https";
import { createSecureContext, type PeerCertificate, type TLSSocket } from "node:tls";
import { getRequestListener } from "@hono/node-server";

export interface EdgeMtlsConfig {
  host?: string;
  port: number;
  cert: string;
  key: string;
  clientCa: string;
  /** Optional allowlist of client certificate Common Names (CN) or SAN DNS/URI/IP entries. Empty = any cert signed by clientCa. */
  allowedClients?: readonly string[];
  /** Number of trusted reverse proxies behind the mTLS edge listener for X-Forwarded-For (default 1). */
  trustedProxies?: number;
  /** Optional periodic poll fallback in ms to detect cert/key/CA updates (0 = disabled, default 30000). */
  pollMs?: number;
}

export interface EdgeMtlsTracker {
  /** WeakSet of TLS sockets accepted by the verified mTLS edge listener. Marked at secureConnection time before HTTP parsing. */
  readonly sockets: WeakSet<object>;
  /** Number of X-Forwarded-For hops trusted on verified mTLS edge sockets. */
  readonly trustedProxies: number;
}

export interface EdgeMtlsHandle {
  readonly server: TlsServer;
  /** Re-read cert, key and client CA from disk and apply via setSecureContext if changed. Returns true when reloaded. */
  reload(): Promise<boolean>;
  /** Stop filesystem watchers and the poll timer without closing the server (also happens automatically on server "close"). */
  stopWatch(): void;
}

const dirId = (d: string): string | undefined => {
  try {
    const st = statSync(d);
    return `${st.dev}:${st.ino}`;
  } catch {
    return undefined;
  }
};

/**
 * Parse Subject Alternative Names from Node's PeerCertificate.subjectaltname string.
 * Examples: "DNS:envoy.internal, URI:spiffe://cluster.local/ns/envoy-gateway-system/sa/envoy, IP Address:10.0.0.1"
 */
export function parseCertSans(subjectaltname: string | undefined): { kind: string; value: string }[] {
  if (!subjectaltname) return [];
  const out: { kind: string; value: string }[] = [];
  for (const part of subjectaltname.split(",")) {
    const idx = part.indexOf(":");
    if (idx < 1) continue;
    const kind = part.slice(0, idx).trim().toUpperCase();
    const value = part.slice(idx + 1).trim();
    if (value) out.push({ kind, value });
  }
  return out;
}

/**
 * Check whether a verified client certificate matches an optional allowedClients list.
 * Each entry can be a bare CN/DNS/URI/IP or prefixed with "DNS:", "URI:", "IP:" or "CN:".
 * Empty allowlist accepts any certificate that passed TLS CA verification.
 */
export function isEdgeClientAllowed(cert: PeerCertificate | undefined, allowedClients: readonly string[] | undefined): boolean {
  if (!allowedClients || allowedClients.length === 0) return true;
  if (!cert || Object.keys(cert).length === 0) return false;
  const cn = typeof cert.subject?.CN === "string"
    ? cert.subject.CN
    : Array.isArray(cert.subject?.CN) ? cert.subject.CN[0] : undefined;
  const sans = parseCertSans(cert.subjectaltname);
  for (const raw of allowedClients) {
    const entry = raw.trim();
    if (!entry) continue;
    const colon = entry.indexOf(":");
    const prefix = colon > 0 ? entry.slice(0, colon).toUpperCase() : "";
    if (prefix === "CN") {
      const target = entry.slice(colon + 1).trim().toLowerCase();
      if (cn && cn.toLowerCase() === target) return true;
    } else if (prefix === "DNS") {
      const target = entry.slice(colon + 1).trim().toLowerCase();
      if (sans.some((s) => s.kind === "DNS" && s.value.toLowerCase() === target)) return true;
    } else if (prefix === "URI") {
      const target = entry.slice(colon + 1).trim();
      if (sans.some((s) => s.kind === "URI" && s.value === target)) return true;
    } else if (prefix === "IP") {
      const target = entry.slice(colon + 1).trim().toLowerCase();
      if (sans.some((s) => (s.kind === "IP ADDRESS" || s.kind === "IP") && s.value.toLowerCase() === target)) return true;
    } else {
      const lower = entry.toLowerCase();
      if (cn && cn.toLowerCase() === lower) return true;
      if (sans.some((s) => s.value.toLowerCase() === lower)) return true;
    }
  }
  return false;
}

/**
 * Create and start the hub's mutual TLS edge listener.
 *
 * - Requires and verifies client certificates signed by `clientCa` (`requestCert: true`, `rejectUnauthorized: true`).
 * - Optionally enforces `allowedClients` (CN / SAN allowlist) on every TLS handshake before HTTP parsing.
 * - Marks each authorized TLS socket in `tracker.sockets` so the hub trusts forwarded client headers ONLY on this listener.
 * - Supports live reload of `cert`, `key`, and `clientCa` via `fs.watch`, periodic polling (`pollMs`), and explicit `reload()` (e.g. on `SIGHUP`)
 *   without dropping existing connections (`server.setSecureContext`).
 */
export function startEdgeMtlsListener(
  app: { fetch: (req: Request, env?: unknown) => Response | Promise<Response> },
  cfg: EdgeMtlsConfig,
  tracker: EdgeMtlsTracker,
  opts: { log?: (msg: string) => void; bind?: boolean } = {},
): EdgeMtlsHandle {
  const log = opts.log ?? ((m: string) => console.log(m));
  let cert = readFileSync(cfg.cert);
  let key = readFileSync(cfg.key);
  let ca = readFileSync(cfg.clientCa);
  const allowedClients = cfg.allowedClients ?? [];

  // Validate initial TLS material synchronously before binding.
  createSecureContext({ cert, key, ca, minVersion: "TLSv1.2" });

  const requestListener = getRequestListener(app.fetch);
  const server = createTlsServer(
    {
      cert,
      key,
      ca,
      minVersion: "TLSv1.2",
      requestCert: true,
      rejectUnauthorized: true,
    },
    (req, res) => {
      const socket = req.socket as TLSSocket;
      if (!tracker.sockets.has(socket)) {
        res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "edge client certificate rejected" }));
        return;
      }
      void requestListener(req, res);
    },
  );

  server.on("secureConnection", (socket: TLSSocket) => {
    refreshWatchers();
    if (!socket.authorized) {
      socket.destroy();
      return;
    }
    if (allowedClients.length > 0 && !isEdgeClientAllowed(socket.getPeerCertificate(false), allowedClients)) {
      log("edge-mtls: refused client certificate not in FILEDECK_EDGE_MTLS_ALLOWED_CLIENTS");
      socket.destroy();
      return;
    }
    tracker.sockets.add(socket);
  });

  let stopped = false;
  let reading = false;
  let again = false;
  let pendingReload: Promise<boolean> | undefined;
  const watchers = new Map<string, { w: FSWatcher; id: string }>();
  let warned = false;

  const reload = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    if (reading) {
      again = true;
      return pendingReload ?? Promise.resolve(false);
    }
    reading = true;
    const run = (async (): Promise<boolean> => {
      let updated = false;
      try {
        do {
          again = false;
          try {
            const [c, k, a] = await Promise.all([readFile(cfg.cert), readFile(cfg.key), readFile(cfg.clientCa)]);
            if (c.equals(cert) && k.equals(key) && a.equals(ca)) continue;
            // Validate the full tuple before swapping so a partial or corrupt write never breaks the live listener.
            createSecureContext({ cert: c, key: k, ca: a, minVersion: "TLSv1.2" });
            server.setSecureContext({
              cert: c,
              key: k,
              ca: a,
              minVersion: "TLSv1.2",
            });
            cert = c;
            key = k;
            ca = a;
            updated = true;
            log("edge-mtls: TLS certificate and client CA reloaded");
          } catch (e) {
            log(`edge-mtls: TLS certificate/CA reload skipped: ${(e as Error).message}`);
          }
        } while (again && !stopped);
      } finally {
        reading = false;
        pendingReload = undefined;
      }
      return updated;
    })();
    pendingReload = run;
    return run;
  };

  const arm = (d: string): void => {
    if (stopped || watchers.has(d)) return;
    const id = dirId(d);
    try {
      const w = watch(d, (kind, name) => {
        if (kind === "rename" && name === path.basename(d) && watchers.get(d)?.w === w) {
          watchers.get(d)!.id = "dead";
        }
        void reload();
      });
      w.on("error", (e) => {
        if (!warned) {
          warned = true;
          log(`edge-mtls: watch of ${d} failed and will be re-armed: ${e.message}`);
        }
        w.close();
        if (watchers.get(d)?.w === w) watchers.delete(d);
        arm(d);
        void reload();
      });
      if (id === undefined) w.close();
      else watchers.set(d, { w, id });
    } catch (e) {
      if (!warned) {
        warned = true;
        log(`edge-mtls: cannot watch ${d}; will retry on next connection: ${(e as Error).message}`);
      }
    }
  };

  const dirs = [...new Set([path.dirname(cfg.cert), path.dirname(cfg.key), path.dirname(cfg.clientCa)])];
  for (const d of dirs) arm(d);

  const refreshWatchers = (): void => {
    let rearmed = false;
    for (const d of dirs) {
      const e = watchers.get(d);
      if (e && e.id === dirId(d)) continue;
      e?.w.close();
      watchers.delete(d);
      arm(d);
      rearmed = true;
    }
    if (rearmed) void reload();
  };

  const pollMs = cfg.pollMs ?? 30_000;
  const pollTimer = pollMs > 0
    ? setInterval(() => {
        refreshWatchers();
        void reload();
      }, pollMs)
    : undefined;
  pollTimer?.unref();

  const stopWatch = (): void => {
    if (stopped) return;
    stopped = true;
    if (pollTimer) clearInterval(pollTimer);
    for (const e of watchers.values()) e.w.close();
    watchers.clear();
  };

  server.on("close", stopWatch);
  if (opts.bind !== false) {
    server.listen(cfg.port, cfg.host);
  }

  return { server, reload, stopWatch };
}
