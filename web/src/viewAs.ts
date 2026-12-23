import { useSyncExternalStore } from "react";
import { emitAccessChanged } from "./api";
import { getStorageOwner, setStorageOwner } from "./accountStorage";

/** Matches `server/src/auth/view-as.ts`. */
export const VIEW_AS_HEADER = "x-filedeck-view-as";
export const VIEW_AS_QUERY = "viewAs";

export interface ViewAsTarget {
  kind: "sys" | "virt";
  name: string;
}

let current: ViewAsTarget | null = null;
let savedStorageOwner: string | null | undefined;
const listeners = new Set<(next: ViewAsTarget | null) => void>();

export function viewAsParam(target: ViewAsTarget | null = current): string | null {
  return target ? `${target.kind}:${target.name}` : null;
}

export function getViewAs(): ViewAsTarget | null {
  return current;
}

export function subscribeViewAs(fn: (next: ViewAsTarget | null) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/**
 * Switch "View as this account" on or off.
 * Clears cached admin storage access while active (restoring it on exit) and notifies listeners
 * so panels, sidebar tree, streams and SWR caches drop previous account state immediately.
 */
export function setViewAs(next: ViewAsTarget | null): void {
  const prevParam = viewAsParam(current);
  const nextParam = viewAsParam(next);
  if (prevParam === nextParam) return;
  if (next && !current) {
    savedStorageOwner = getStorageOwner();
    setStorageOwner(null);
  } else if (!next && current) {
    if (savedStorageOwner !== undefined) {
      setStorageOwner(savedStorageOwner);
      savedStorageOwner = undefined;
    }
  }
  current = next ? { kind: next.kind, name: next.name } : null;
  for (const fn of listeners) fn(current);
  emitAccessChanged();
}

export function useViewAs(): ViewAsTarget | null {
  return useSyncExternalStore(
    (cb) => subscribeViewAs(() => cb()),
    () => current,
  );
}

/** Whether a request URL + method should carry the View-as header (read-only `/api/` routes except `/api/auth` and `/api/admin`). */
export function shouldAttachViewAs(input: RequestInfo | URL, init?: RequestInit): boolean {
  const param = viewAsParam();
  if (!param) return false;
  const method = (init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let pathname: string;
  try {
    const base = typeof location !== "undefined" ? location.origin : "http://localhost";
    const u = new URL(rawUrl, base);
    if (typeof location !== "undefined" && u.origin !== location.origin) return false;
    pathname = u.pathname;
  } catch {
    return false;
  }
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return false;
  if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) return false;
  if (pathname === "/api/admin" || pathname.startsWith("/api/admin/")) return false;
  return true;
}

/** Returns a RequestInit with `x-filedeck-view-as` added when View-as is active and applicable. */
export function withViewAsInit(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
  if (!shouldAttachViewAs(input, init)) return init;
  const param = viewAsParam()!;
  const headers = new Headers(init?.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
  if (!headers.has(VIEW_AS_HEADER)) headers.set(VIEW_AS_HEADER, param);
  return { ...init, headers };
}

/** Appends `?viewAs=<kind>:<name>` (or `&viewAs=...`) to EventSource / stream URLs when View-as is active. */
export function appendViewAsQuery(url: string, target: ViewAsTarget | null = current): string {
  const param = viewAsParam(target);
  if (!param) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${VIEW_AS_QUERY}=${encodeURIComponent(param)}`;
}
