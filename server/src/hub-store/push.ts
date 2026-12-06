import type { StoreMethods } from "./index.ts";
import type { PushStore } from "../push/store.ts";
import type { VapidKeys } from "../push/webpush.ts";

export interface HubPushStore extends StoreMethods<Pick<PushStore,
  "add" | "detach" | "owners" | "of" | "remove" | "drop" | "removeSession" | "removeOwner" | "prune" | "close"
>> {
  /** Initialise one shared pair. Reads during cutover use keysIfPresent. */
  keys(): Promise<VapidKeys>;
  keysIfPresent(): Promise<VapidKeys | undefined>;
  /** Return a unique token for a new claim so an expired holder cannot change its successor. */
  claim(key: string, leaseMs: number): Promise<string | undefined>;
  sent(key: string, claim: string): Promise<boolean>;
  unclaim(key: string, claim: string): Promise<boolean>;
}
