import type { Awaitable, StoreMethods } from "./index.ts";
import type { Accounts } from "../auth/store.ts";
import type { SessionEnd, SessionRecord, Sessions, SignInHow } from "../auth/sessions.ts";
import type { SourceAccess, SourceGrants } from "../auth/source-grants.ts";
import type { AccountKind, Link, TailnetLinks } from "../auth/tailnet-links.ts";
import type { NameFamily } from "../auth/limiter.ts";

export type SignInProof = { name: string; epoch: number } & (
  | { kind: "sys"; method: "password" }
  | { kind: "virt"; method: "password"; passwordHash: string }
  | { kind: AccountKind; method: "key"; publicKey: string }
  | { kind: AccountKind; method: "tailscale"; subject: string }
);
export type AuthChange = { id: bigint } & (
  | { end: Extract<SessionEnd, { key: string }> & { asRoot?: never }; switchId?: never }
  | RootSwitchEnd
  | { end: Extract<SessionEnd, { kind: AccountKind }>; throughEpoch: number }
);

export type RootSwitchEnd = { end: { key: string; asRoot: true }; switchId: bigint };
export type ActiveRootSwitch = { switchId: bigint; asRootUntil: number };
export type ValidatedSession = Omit<SessionRecord, "asRootUntil"> &
  (ActiveRootSwitch | { switchId?: never; asRootUntil?: never });

type AccountAccess = { sources?: Record<string, SourceAccess>; links?: Link[] };
export type AccountMutation =
  | { type: "create"; account: Omit<Parameters<Accounts["create"]>[0], "password"> & AccountAccess & { keys?: string[] } }
  | { type: "update"; name: string; patch: Omit<Parameters<Accounts["update"]>[1], "password"> & { password?: null } & AccountAccess }
  | { type: "remove"; name: string }
  | { type: "add-key"; name: string; publicKey: string }
  | { type: "remove-key"; name: string; fingerprint: string }
  | { type: "system-access"; name: string; access: AccountAccess }
  | { type: "revoke"; kind: AccountKind; name: string };

export type AccountChangeResult =
  | { status: "committed"; priorEpoch?: number }
  | { status: "forbidden" | "not-found" | "conflict" | "last-admin" };

export type OwnerToken = {
  id: string;
  digest: Buffer;
  owner: { kind: AccountKind; name: string; epoch: number };
  label: string;
  node: string | null;
  expiresAt: number;
};
export type RateRule = "challenge";
export type RateReservation = { ok: true; id: string } | { ok: false; retryAfterMs: number };

export interface HubAuthStore {
  hubId(): Promise<string>;
  accounts: StoreMethods<Pick<Accounts, "get" | "list" | "keys" | "identity" | "bootstrapUsed">> & {
    /** Read a missing system epoch without creating a row. */
    epochOf(kind: AccountKind, name: string): Promise<number | undefined>;
    /**
     * Recheck the caller's live session, epoch and administrator rights in this transaction.
     * Enforce the last-admin rule against current credentials and bindings.
     * Apply the account, keys, grants, links and epoch changes with their commit-ordered events.
     */
    mutate(callerSessionKey: string, change: AccountMutation): Promise<AccountChangeResult>;
    /** Create the first admin and consume the bootstrap marker in the same transaction. */
    bootstrap(name: string, passwordHash: string): Promise<"created" | "used" | "conflict">;
  };
  grants: StoreMethods<Pick<SourceGrants, "get" | "forAccount" | "accounts">>;
  links: StoreMethods<Pick<TailnetLinks, "owner" | "forAccount" | "accounts" | "counts">>;
  tokens: {
    /**
     * Hub HA item 3 implements and tests this contract.
     * Lock by account kind and name through commit. Recheck the owner epoch and count
     * its unexpired tokens at database time before insertion in the same transaction.
     */
    insertWithinOwnerLimit(token: OwnerToken, limit: number): Promise<"inserted" | "limit" | "inactive">;
  };
  sessions: StoreMethods<Pick<Sessions, "peek" | "state" | "tailnetOf" | "list" |
    "count" | "endsAt" | "endById" | "endKey" | "endAll">> & {
    /** Recheck the proof and issue the session in one transaction on the writable primary. */
    issue(proof: SignInProof, address?: string, how?: SignInHow): Promise<string | undefined>;
    /** Use read-only validity checks for reads during the cutover. */
    lookup(raw: string, opts: { touch: boolean }): Promise<ValidatedSession | undefined>;
    recordOf(key: string): Promise<ValidatedSession | undefined>;
    touch(raw: string): Promise<boolean>;
  };
  challenges: {
    issue(name: string, address: string): Promise<Buffer>;
    /** Commit consumption before the caller verifies the signature. */
    consume(name: string, challenge: Buffer): Promise<boolean>;
  };
  limits: {
    /** Check and count the name and the address together in one transaction, before any verification. */
    reserve(name: string, address: string, family: NameFamily): Promise<RateReservation>;
    /** Clear the name and give back only the address count of this reservation. Repeating a call changes nothing. */
    succeed(reservationId: string): Promise<void>;
    /** Count one request in the fixed window of `rule` (only `challenge`). */
    take(rule: RateRule, subject: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
    checkToken(address: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
    failToken(address: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
  };
  /** Mutations commit their events in order. Each reader advances only its own cursor. */
  changes: {
    read(reader: string, limit: number): Promise<AuthChange[]>;
    advance(reader: string, through: bigint): Promise<void>;
  };
  switches: {
    /** Serialise allocation per account after checking the live session and admin membership. */
    allocate(sessionKey: string, until: number): Promise<bigint | undefined>;
    clear(sessionKey: string, switchId: bigint): Promise<boolean>;
    /** Check the session, epoch, current admin membership, switch ID and deadline on the writable primary. */
    valid(sessionKey: string, switchId: bigint): Promise<boolean>;
    active(sessionKey: string): Promise<ActiveRootSwitch | undefined>;
    /** End each switch whose deadline has passed. Publish the ended switch ID. Return how many ended. */
    expire(): Promise<number>;
  };
  close(): Awaitable<void>;
}
