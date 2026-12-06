import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { RUN_AS_ATTESTATION } from "./run-as.ts";

/** A path a virtual account may use on one node, and whether it may change it. */
export interface Grant {
  path: string;
  write: boolean;
}

/** Whether an account may read data for the whole node. */
export function canReadWholeNode(
  admin: boolean | undefined, grants: readonly Grant[] | undefined,
): boolean {
  return admin === true || grants?.some((grant) => grant.path === "/") === true;
}

/** What a virtual account may do on one node: the system user the agent acts as, and the paths it may reach. */
export interface NodeAccess {
  runAs: string;
  grants: Grant[];
}

/**
 * Who a request belongs to. `sys` is a system account; `virt` is a virtual account with per-node access. `asRootUntil` (system
 * administrators only): the end of the act-as-root switch, set by the hub's gate only while it is in the future and the name is in
 * FILEDECK_ADMINS. `asRootSession` (hub only: never in a claim, an audit line or a log) is the key of the session the switch belongs
 * to. A hub job keeps both in its stored owner; before each agent call the hub checks the switch again (`withAgentToken`'s `asRootOk`),
 * so switching off, signing out, an epoch rise or leaving FILEDECK_ADMINS also ends it for a running job.
 */
export type Identity =
  | { kind: "sys"; name: string; admin: boolean; epoch: number; asRootUntil?: number; asRootSession?: string }
  | { kind: "virt"; name: string; admin: boolean; epoch: number; nodes: Record<string, NodeAccess> };

/** The signed statement the hub sends to one agent about the person behind a request. */
export interface UserClaim {
  kind: "sys" | "virt";
  name: string;
  epoch: number;
  /** The hub grants access to node diagnostics. */
  admin?: true;
  runAs?: string;
  /** Null requests a first-use attestation. Omitted by older hubs. */
  runAsAttestation?: string | null;
  /** A fresh value for each signed cleanup request. */
  cleanupNonce?: string;
  /** A hub call that stops work after an account change. */
  accountChange?: true;
  grants?: Grant[];
  /** The hub authorised this call to read machine-wide storage totals. */
  storageGroups?: true;
  /**
   * The hub asks for the views of this account that is not an administrator: the storage groups (`restrictGroups`), node health,
   * disk pressure and live events (status-view.ts). The agent answers only with what the account may open. Never together with `storageGroups`.
   */
  storageView?: true;
  /** the request runs in the agent's root process (act as root); only ever `true`, only on a `sys` claim */
  asRoot?: true;
  /**
   * with `asRoot` only, and always with it: when the switch ends, ms since the epoch by the hub's clock (after `iat`). The agent cancels
   * a job started under the switch then (it counts from `iat`, so the two clocks need not agree).
   */
  asRootUntil?: number;
  /** issue time, ms since the epoch */
  iat: number;
}

export const USER_HEADER = "x-filedeck-user";

const MAX_AGE_MS = 60_000;
const MAX_SKEW_MS = 5_000;

/** The claim for one node, or null when a virtual account has no access there. */
export function claimFor(id: Identity, node: string, now: number): UserClaim | null {
  const admin = id.admin ? { admin: true as const } : {};
  if (id.kind === "sys") {
    const root = id.asRootUntil !== undefined && id.asRootUntil > now ? { asRoot: true as const, asRootUntil: id.asRootUntil } : {};
    return { kind: "sys", name: id.name, epoch: id.epoch, ...admin, ...root, iat: now };
  }
  const access = Object.hasOwn(id.nodes, node) ? id.nodes[node] : undefined;
  if (!access) return null;
  return { kind: "virt", name: id.name, epoch: id.epoch, ...admin, runAs: access.runAs, grants: access.grants.map((g) => ({ ...g })), iat: now };
}

function key(agentToken: string): Buffer {
  return Buffer.from(hkdfSync("sha256", agentToken, "", "filedeck-user-header-v1", 32));
}

function mac(payload: string, agentToken: string): Buffer {
  return createHmac("sha256", key(agentToken)).update(payload).digest();
}

/** `base64url(JSON) "." base64url(HMAC)`. The key comes from the shared agent token. */
export function signClaim(claim: UserClaim, agentToken: string): string {
  const payload = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${payload}.${mac(payload, agentToken).toString("base64url")}`;
}

/** The claim when the MAC matches and the claim is fresh; null otherwise. Never throws. */
export function verifyClaim(value: string, agentToken: string, now: number): UserClaim | null {
  try {
    const parts = value.split(".");
    if (parts.length !== 2) return null;
    const payload = parts[0] as string;
    const sig = parts[1] as string;
    const given = Buffer.from(sig, "base64url");
    const want = mac(payload, agentToken);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
    const c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as UserClaim;
    if (!c || typeof c !== "object" || typeof c.iat !== "number" || !Number.isFinite(c.iat)) return null;
    if (c.kind !== "sys" && c.kind !== "virt") return null;
    if (typeof c.name !== "string" || typeof c.epoch !== "number") return null;
    if (c.accountChange !== undefined && (c.accountChange !== true || c.runAsAttestation !== undefined)) return null;
    if (c.storageGroups !== undefined && c.storageGroups !== true) return null;
    if (c.storageView !== undefined && (c.storageView !== true || c.storageGroups !== undefined)) return null;
    if (c.admin !== undefined && c.admin !== true) return null;
    if (c.runAsAttestation !== undefined && (c.kind !== "virt" || (c.runAsAttestation !== null &&
      (typeof c.runAsAttestation !== "string" || !RUN_AS_ATTESTATION.test(c.runAsAttestation))))) return null;
    // Only system accounts can set `asRoot`, and only to `true`.
    if (c.asRoot !== undefined && (c.asRoot !== true || c.kind !== "sys")) return null;
    // and its end, a number after the issue time, goes with it: neither without the other
    if ((c.asRoot === true) !== (c.asRootUntil !== undefined)) return null;
    if (c.asRootUntil !== undefined && (typeof c.asRootUntil !== "number" || !Number.isFinite(c.asRootUntil) || c.asRootUntil <= c.iat)) return null;
    if (c.kind === "virt") {
      if (typeof c.runAs !== "string" || !Array.isArray(c.grants)) return null;
      for (const g of c.grants) {
        if (!g || typeof g !== "object" || typeof g.path !== "string" || typeof g.write !== "boolean") return null;
      }
    }
    if (now - c.iat > MAX_AGE_MS || c.iat - now > MAX_SKEW_MS) return null;
    return c;
  } catch {
    return null;
  }
}
