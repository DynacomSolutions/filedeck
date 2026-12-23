import { AsyncLocalStorage } from "node:async_hooks";
import type { Identity } from "./identity.ts";

/**
 * The person behind the request being handled. The gate (and the API token) run the rest of the request inside
 * `runAs`, so code deeper down, such as the hub's calls to agents, can read it with `currentUser()`.
 */
export const userContext = new AsyncLocalStorage<Identity>();
/** When an administrator previews as another account ("View as"), holds the real administrator's identity. */
export const actorContext = new AsyncLocalStorage<Identity>();

export function currentUser(): Identity | undefined {
  return userContext.getStore();
}

/** The real administrator behind a "View as" request, or undefined when not in "View as" mode. */
export function currentActor(): Identity | undefined {
  return actorContext.getStore();
}

export function runAs<T>(id: Identity, fn: () => T): T {
  return userContext.run(id, fn);
}

/** Run `fn` as `target` while recording `actor` as the real caller (for live revocation in "View as" mode). */
export function runAsView<T>(actor: Identity, target: Identity, fn: () => T): T {
  return actorContext.run(actor, () => userContext.run(target, fn));
}
