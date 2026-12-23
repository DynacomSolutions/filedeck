import type { Me } from "./auth";
import { cacheOwner } from "./swrCache";

/**
 * Per-account localStorage owner (`sys:<name>`, `virt:<name>`, `"anon"` when auth is off, or `null` for a shared view).
 * Scopes browser-kept lists (bookmarks, recent folders, job history) so one account's paths or job details never leak
 * to the next account on a shared browser.
 */
let owner: string | null = "anon";
const listeners = new Set<(next: string | null) => void>();

export function getStorageOwner(): string | null {
  return owner;
}

export function setStorageOwner(next: string | null): void {
  if (owner === next) return;
  owner = next;
  for (const fn of listeners) fn(next);
}

export function onStorageOwnerChange(fn: (next: string | null) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function ownerFromMe(m: Me): string | null {
  if (m.auth && m.shared) return null;
  return cacheOwner(m);
}

/** Storage key scoped to the active account owner, or null when nothing should be read/written (shared connection). */
export function scopedStorageKey(base: string, who: string | null = owner): string | null {
  return who ? `${base}.${who}` : null;
}
