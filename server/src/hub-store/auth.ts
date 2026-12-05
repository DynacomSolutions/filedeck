import type { Awaitable, StoreMethods } from "./index.ts";
import type { Accounts } from "../auth/store.ts";
import type { SessionEnd, Sessions, SignInHow } from "../auth/sessions.ts";
import type { SourceGrants } from "../auth/source-grants.ts";
import type { AccountKind, TailnetLinks } from "../auth/tailnet-links.ts";
import type { NameFamily } from "../auth/limiter.ts";

export type SignInProof = { name: string; epoch: number } & (
  | { kind: "sys"; method: "password" }
  | { kind: "virt"; method: "password"; passwordHash: string }
  | { kind: AccountKind; method: "key"; publicKey: string }
  | { kind: AccountKind; method: "tailscale"; subject: string }
);
export type AuthChange = { id: bigint } & (
  | { end: Extract<SessionEnd, { key: string }>; switchId?: bigint }
  | { end: Extract<SessionEnd, { kind: AccountKind }>; throughEpoch: number }
);
export type RateReservation = { ok: true; id: string } | { ok: false; retryAfterMs: number };

export interface HubAuthStore {
  hubId(): Promise<string>;
  accounts: StoreMethods<Pick<Accounts, "get" | "list" | "create" | "update" | "remove" |
    "keys" | "addKey" | "removeKey" | "bumpEpoch" | "identity" | "bootstrapUsed">> & {
    /** Absent system accounts must be readable without creating an epoch row. */
    epochOf(kind: AccountKind, name: string): Promise<number | undefined>;
  };
  grants: StoreMethods<Pick<SourceGrants, "get" | "forAccount" | "setForAccount" | "accounts" | "removeAccount">>;
  links: StoreMethods<Pick<TailnetLinks, "owner" | "forAccount" | "setForAccount" | "accounts" | "removeAccount" | "counts">>;
  sessions: StoreMethods<Pick<Sessions, "peek" | "state" | "recordOf" | "tailnetOf" | "list" |
    "count" | "endsAt" | "endById" | "endKey" | "endAll">> & {
    /** Recheck the proof and issue the session in one transaction on the writable primary. */
    issue(proof: SignInProof, address?: string, how?: SignInHow): Promise<string | undefined>;
    /** Use read-only validity checks for reads during the cutover. */
    lookup(raw: string, opts: { touch: boolean }): Promise<Awaited<ReturnType<Sessions["lookup"]>>>;
    touch(raw: string): Promise<boolean>;
  };
  challenges: {
    issue(name: string, address: string): Promise<Buffer>;
    /** Commit consumption before the caller verifies the signature. */
    consume(name: string, challenge: Buffer): Promise<boolean>;
  };
  limits: {
    reserve(name: string, address: string, family: NameFamily): Promise<RateReservation>;
    succeed(reservationId: string): Promise<void>;
    take(rule: string, subject: string): Promise<{ ok: true } | { ok: false; retryAfterMs: number }>;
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
  };
  close(): Awaitable<void>;
}
