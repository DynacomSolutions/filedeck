import type { Awaitable, StoreMethods } from "./index.ts";
import type { PushStore } from "../push/store.ts";
import type { VapidKeys } from "../push/webpush.ts";

/**
 * The push store that the routes and the job watch use. `PushStore` (SQLite) and `PostgresPushStore` implement it.
 * A delivery key is claimed by one hub, sent, and then marked as sent. A claim that is never marked expires and another hub can send again.
 */
export interface HubPushStore extends StoreMethods<Pick<PushStore,
  "add" | "detach" | "owners" | "of" | "remove" | "drop" | "removeSession" | "removeOwner" | "prune" | "close" | "keys"
>> {
  /** The key pair, or undefined when no hub made it yet. */
  keysIfPresent(): Awaitable<VapidKeys | undefined>;
  /** Return a unique token for a new claim, or undefined when another hub holds the key or sent it. An expired claim can be taken. */
  claimSend(key: string, leaseMs: number): Awaitable<string | undefined>;
  /** Record that the push service accepted the delivery. False when the claim is no longer ours. */
  markSent(key: string, claim: string): Awaitable<boolean>;
  /** The send failed: give the key back, so the next pass sends it. False when the claim is no longer ours. */
  releaseSend(key: string, claim: string): Awaitable<boolean>;
}
