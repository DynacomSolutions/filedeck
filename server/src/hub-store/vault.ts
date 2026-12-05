import type { StoreMethods } from "./index.ts";
import type { Vault } from "../vault.ts";

export interface HubVaultStore extends StoreMethods<Pick<Vault,
  "hasNode" | "probe" | "countUnowned" | "put" | "touch" | "extend" |
  "forget" | "forgetPath" | "forgetAll" | "forgetUnowned" | "purge" | "close"
>> {
  /** Check expiry without writing when touch is false. */
  get: StoreMethods<Pick<Vault, "get">>["get"];
  /** Read live entries without purging expired rows. */
  list: StoreMethods<Pick<Vault, "list">>["list"];
}
