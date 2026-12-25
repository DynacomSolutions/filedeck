import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthDb } from "./store.ts";
import { matchesHostList } from "../request-guard.ts";

/**
 * Tailscale public host handoff (mo-j0uyku).
 *
 * When FileDeck is reached through a public host or tunnel, the client IP cannot identify a tailnet device.
 * This module implements the single-use signed token handoff from a tailnet-only origin back to the public
 * host, reusing the pattern designed in HoardDB 36.771:
 *   1. Public host advertises the tailnet handoff origin (`GET /api/auth/tailnet`).
 *   2. Browser starts the flow at `GET /api/auth/tailscale/start?return=<relative-path>`, preserving deep links.
 *   3. Tailnet-only `GET /api/auth/tailscale/handoff` authenticates the caller via Tailscale, checks the target
 *      callback origin against allowed origins/hosts, mints a short-lived HMAC-SHA256 signed single-use token,
 *      and redirects to the public host callback.
 *   4. Public host `GET /api/auth/tailscale/callback` verifies signature, expiry, audience, return path, and
 *      single-use nonce (stored in SQLite), creates the normal `__Host-filedeck` session cookie, and redirects
 *      to the validated relative return path.
 */

export const HANDOFF_TTL_MS = 60_000;
const CLOCK_SKEW_MS = 5_000;
const HANDOFF_CALLBACK_PATH = "/api/auth/tailscale/callback";
const MAX_RETURN_LENGTH = 2048;

export interface HandoffPayload {
  v: 1;
  jti: string;
  iat: number;
  exp: number;
  aud: string;
  next: string;
  kind: "sys" | "virt";
  name: string;
  subject: string;
  login?: string;
  node?: string;
  device?: string;
  source: "socket" | "headers";
}

/** Derives a domain-separated 32-byte HMAC signing key for handoff tokens. */
export function deriveHandoffKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("filedeck-tailscale-handoff-v1").digest();
}

/**
 * Validates and normalises a canonical `https://` origin (no credentials, path other than `/`, query or fragment).
 * Returns `url.origin` or `undefined` when empty. Throws a clear error when invalid.
 */
export function normalizeOriginUrl(raw: string | undefined, envName: string): string | undefined {
  const v = (raw ?? "").trim();
  if (!v) return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${envName}: "${v.slice(0, 80)}" is not a valid URL`);
  }
  if (u.protocol !== "https:") throw new Error(`${envName}: must use https://`);
  if (u.username || u.password) throw new Error(`${envName}: must not contain credentials`);
  if (u.pathname !== "/" || u.search !== "" || u.hash !== "") throw new Error(`${envName}: must be an origin without path, query or fragment`);
  return u.origin;
}

/** Parses a comma-separated list of canonical `https://` origins. */
export function parsePublicOrigins(raw: string | undefined): string[] {
  const parts = (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const p of parts) {
    const o = normalizeOriginUrl(p, "FILEDECK_TAILSCALE_PUBLIC_ORIGINS");
    if (o && !out.includes(o)) out.push(o);
  }
  return out;
}

/**
 * Strictly validates a relative return path, preventing open redirects and protocol-relative URLs.
 * Preserves pathname, search and hash. Returns the path string, or `null` if invalid.
 */
export function safeReturnPath(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_RETURN_LENGTH) return null;
  if (!raw.startsWith("/") || raw.startsWith("//")) return null;
  if (raw.includes("\\")) return null;
  // Refuse ASCII control characters anywhere in the return target
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw, "https://placeholder.invalid");
  } catch {
    return null;
  }
  if (u.origin !== "https://placeholder.invalid") return null;
  return u.pathname + u.search + u.hash;
}

/**
 * Checks whether a callback origin is an allowed target for a handoff redirect.
 * Allows:
 *  - exact match in `publicOrigins` (when configured),
 *  - match in `allowedHosts` (for `https://` origins),
 *  - exact same-origin match with `requestOrigin` when neither list is configured.
 */
export function isAllowedCallbackOrigin(
  origin: string,
  opts: { publicOrigins: string[]; allowedHosts: string[]; requestOrigin?: string },
): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.origin !== origin) return false;
  if (opts.publicOrigins.length > 0 && opts.publicOrigins.includes(u.origin)) return true;
  if (opts.allowedHosts.length > 0 && matchesHostList(u.host.toLowerCase(), opts.allowedHosts)) return true;
  if (opts.publicOrigins.length === 0 && opts.allowedHosts.length === 0 && opts.requestOrigin === u.origin) return true;
  return false;
}

/**
 * Parses and validates the `callback` query parameter on the tailnet handoff endpoint.
 * It must be a clean `https://` URL pointing at `/api/auth/tailscale/callback`.
 */
export function parseCallbackUrl(raw: string | undefined | null): URL | null {
  if (typeof raw !== "string" || !raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.pathname !== HANDOFF_CALLBACK_PATH) return null;
  if (u.search !== "" || u.hash !== "") return null;
  return u;
}

function hmacSign(key: Buffer, payloadB64: string): Buffer {
  return createHmac("sha256", key).update(payloadB64).digest();
}

/** Signs a handoff token as `<base64url-payload>.<base64url-hmac-sha256>`. */
export function signHandoffToken(key: Buffer, payload: Omit<HandoffPayload, "v" | "jti" | "iat" | "exp"> & { iat?: number; ttlMs?: number; jti?: string }): { token: string; jti: string; exp: number } {
  const iat = payload.iat ?? Date.now();
  const exp = iat + (payload.ttlMs ?? HANDOFF_TTL_MS);
  const jti = payload.jti ?? randomBytes(16).toString("base64url");
  const full: HandoffPayload = {
    v: 1,
    jti,
    iat,
    exp,
    aud: payload.aud,
    next: payload.next,
    kind: payload.kind,
    name: payload.name,
    subject: payload.subject,
    ...(payload.login !== undefined ? { login: payload.login } : {}),
    ...(payload.node !== undefined ? { node: payload.node } : {}),
    ...(payload.device !== undefined ? { device: payload.device } : {}),
    source: payload.source,
  };
  const payloadB64 = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sigB64 = hmacSign(key, payloadB64).toString("base64url");
  return { token: `${payloadB64}.${sigB64}`, jti, exp };
}

export type VerifyResult =
  | { ok: true; payload: HandoffPayload }
  | { ok: false; reason: "malformed" | "signature" | "expired" | "audience" | "return-path" | "invalid-payload" };

/** Verifies a handoff token's format, HMAC-SHA256 signature, expiry, audience, and return path. */
export function verifyHandoffToken(key: Buffer, token: string, opts: { expectedAudience: string; now?: number }): VerifyResult {
  if (typeof token !== "string" || token.length === 0 || token.length > 8192) return { ok: false, reason: "malformed" };
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1 || token.indexOf(".", dot + 1) !== -1) return { ok: false, reason: "malformed" };
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) return { ok: false, reason: "malformed" };

  let givenSig: Buffer;
  try {
    givenSig = Buffer.from(sigB64, "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const expectedSig = hmacSign(key, payloadB64);
  if (givenSig.length !== expectedSig.length || !timingSafeEqual(givenSig, expectedSig)) return { ok: false, reason: "signature" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, reason: "invalid-payload" };
  const p = parsed as Record<string, unknown>;
  if (p.v !== 1) return { ok: false, reason: "invalid-payload" };
  if (typeof p.jti !== "string" || p.jti.length < 16 || p.jti.length > 128) return { ok: false, reason: "invalid-payload" };
  if (typeof p.iat !== "number" || !Number.isFinite(p.iat) || typeof p.exp !== "number" || !Number.isFinite(p.exp)) return { ok: false, reason: "invalid-payload" };
  if (p.kind !== "sys" && p.kind !== "virt") return { ok: false, reason: "invalid-payload" };
  if (typeof p.name !== "string" || p.name.length === 0 || p.name === "root") return { ok: false, reason: "invalid-payload" };
  if (typeof p.subject !== "string" || p.subject.length === 0) return { ok: false, reason: "invalid-payload" };
  if (p.source !== "socket" && p.source !== "headers") return { ok: false, reason: "invalid-payload" };
  if (typeof p.aud !== "string") return { ok: false, reason: "invalid-payload" };
  if (p.login !== undefined && typeof p.login !== "string") return { ok: false, reason: "invalid-payload" };
  if (p.node !== undefined && typeof p.node !== "string") return { ok: false, reason: "invalid-payload" };
  if (p.device !== undefined && typeof p.device !== "string") return { ok: false, reason: "invalid-payload" };

  const t = opts.now ?? Date.now();
  if (p.exp <= t || p.iat > t + CLOCK_SKEW_MS) return { ok: false, reason: "expired" };
  if (p.aud !== opts.expectedAudience) return { ok: false, reason: "audience" };

  const next = safeReturnPath(typeof p.next === "string" ? p.next : null);
  if (!next) return { ok: false, reason: "return-path" };

  return {
    ok: true,
    payload: {
      v: 1,
      jti: p.jti,
      iat: p.iat,
      exp: p.exp,
      aud: p.aud,
      next,
      kind: p.kind,
      name: p.name,
      subject: p.subject,
      ...(p.login !== undefined ? { login: p.login } : {}),
      ...(p.node !== undefined ? { node: p.node } : {}),
      ...(p.device !== undefined ? { device: p.device } : {}),
      source: p.source,
    },
  };
}

/**
 * Durable single-use nonce store backed by AuthDb SQLite so handoff tokens cannot be replayed
 * within their TTL, even across hub restarts.
 */
export class HandoffNonces {
  private now: () => number;

  constructor(
    private store: AuthDb,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
    if (this.store.access?.readOnly) return;
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS tailnet_handoff_nonces (
        jti TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tailnet_handoff_nonces_exp ON tailnet_handoff_nonces (expires_at);
    `);
  }

  /**
   * Attempts to consume `jti`. Returns `true` if this is the first use; `false` on replay.
   * Refuses (returns `false`) when the store is read-only.
   */
  consume(jti: string, expiresAt: number): boolean {
    if (this.store.access?.readOnly) return false;
    const t = this.now();
    this.store.db.prepare("DELETE FROM tailnet_handoff_nonces WHERE expires_at <= ?").run(t);
    try {
      this.store.db.prepare("INSERT INTO tailnet_handoff_nonces (jti, expires_at) VALUES (?, ?)").run(jti, expiresAt);
      return true;
    } catch (e) {
      if (/UNIQUE|PRIMARY KEY/i.test((e as Error).message)) return false;
      throw e;
    }
  }
}
