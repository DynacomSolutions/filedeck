import type { Context, MiddlewareHandler } from "hono";
import { canUseNode } from "../agent-auth.ts";
import type { Config } from "../config.ts";
import { cleanVirtual, PathError } from "../paths.ts";
import { isAdmin } from "./admin-routes.ts";
import { currentUser, runAs } from "./context.ts";
import type { Grant, Identity } from "./identity.ts";
import { sessionKeyOf } from "./routes.ts";
import type { SourceAccess } from "./source-grants.ts";
import { NAME_RE, type Accounts } from "./store.ts";

/** Request header an administrator sends to preview read routes as another account (`sys:<name>` or `virt:<name>`). */
export const VIEW_AS_HEADER = "x-filedeck-view-as";
/** Query parameter equivalent for browser streams (EventSource) that cannot set custom headers. */
export const VIEW_AS_QUERY = "viewAs";
/** Maximum number of bookmarks accepted in one filter request. */
export const MAX_BOOKMARKS_FILTER = 500;

export interface ViewAsTarget {
  kind: "sys" | "virt";
  name: string;
}

export interface BookmarkEntry {
  node: string;
  path: string;
}

/** Parse `<kind>:<name>` for "View as this account". Rejects invalid kinds, names and `root`. */
export function parseViewAs(raw: string): ViewAsTarget | null {
  const i = raw.indexOf(":");
  if (i <= 0) return null;
  const kind = raw.slice(0, i);
  const name = raw.slice(i + 1);
  if (kind !== "sys" && kind !== "virt") return null;
  if (!NAME_RE.test(name) || name === "root") return null;
  return { kind, name };
}

/** Resolve a target account to its read-only preview identity. Never grants act-as-root. */
export function resolveViewAsIdentity(target: ViewAsTarget, cfg: Config, accounts: Accounts): Identity | undefined {
  if (target.kind === "virt") return accounts.identity("virt", target.name);
  return { kind: "sys", name: target.name, admin: cfg.admins.includes(target.name), epoch: accounts.epochOf("sys", target.name) };
}

function pathWithinGrant(canon: string, grant: Grant): boolean {
  if (grant.path === "/") return true;
  return canon === grant.path || canon.startsWith(grant.path + "/");
}

export interface BookmarkFilterOptions {
  isSource: (node: string) => boolean;
  sourceAccess: (id: Identity, source: string) => SourceAccess | undefined;
  present?: (name: string, node: string) => boolean | undefined;
}

/**
 * Whether `id` may see a bookmark `{ node, path }`.
 * Follows `canUseNode` for machines (plus virtual grant path bounds) and `sourceAccess` for network sources.
 */
export function canUseBookmark(id: Identity, bookmark: BookmarkEntry, opts: BookmarkFilterOptions): boolean {
  if (typeof bookmark.node !== "string" || !bookmark.node || typeof bookmark.path !== "string" || !bookmark.path) return false;
  let canon: string;
  try {
    canon = "/" + cleanVirtual(bookmark.path).join("/");
  } catch (e) {
    if (e instanceof PathError) return false;
    throw e;
  }
  if (opts.isSource(bookmark.node)) return opts.sourceAccess(id, bookmark.node) !== undefined;
  if (!canUseNode(id, bookmark.node, opts.present)) return false;
  if (id.kind === "virt") {
    const access = Object.hasOwn(id.nodes, bookmark.node) ? id.nodes[bookmark.node] : undefined;
    if (!access) return false;
    return access.grants.some((g) => pathWithinGrant(canon, g));
  }
  return true;
}

/** Filter a list of bookmarks to those `id` may access. */
export function filterBookmarks<T extends BookmarkEntry>(id: Identity, bookmarks: readonly T[], opts: BookmarkFilterOptions): T[] {
  return bookmarks.filter((b) => canUseBookmark(id, b, opts));
}

function isAuthOrAdminPath(p: string): boolean {
  return p === "/api/auth" || p.startsWith("/api/auth/") || p === "/api/admin" || p.startsWith("/api/admin/");
}

/**
 * Middleware enforcing server-side "View as this account" on read routes.
 * - Refuses non-administrators, API tokens, share links, and unauthenticated requests (403).
 * - Refuses state-changing methods (non-GET/HEAD) while viewing as another account (403).
 * - Runs the downstream request inside `runAs(targetId, next)` so every hub check (`canUseNode`,
 *   `sourceAccessOf`, events, node proxy, status, groups, disks) enforces the target account's access.
 * - Keeps the real administrator in `c.get("user")` with `viewAs` recorded for audit logging.
 */
export function viewAsMiddleware(cfg: Config, accounts: Accounts | undefined): MiddlewareHandler {
  return async (c: Context, next) => {
    const rawHeader = c.req.header(VIEW_AS_HEADER);
    const rawQuery = cfg.auth ? c.req.query(VIEW_AS_QUERY) : undefined;
    if (rawHeader === undefined && rawQuery === undefined) return next();
    if (!cfg.auth || !accounts) return c.json({ error: "view-as requires authentication" }, 403);
    if (isAuthOrAdminPath(c.req.path)) return next();

    const caller = currentUser();
    if (sessionKeyOf(c) === undefined || !isAdmin(cfg, accounts, caller)) {
      return c.json({ error: "administrators only" }, 403);
    }
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      return c.json({ error: "view-as mode is read-only" }, 403);
    }
    if (rawHeader !== undefined && rawQuery !== undefined && rawHeader !== rawQuery) {
      return c.json({ error: "conflicting view-as targets" }, 400);
    }
    const target = parseViewAs((rawHeader ?? rawQuery)!);
    if (!target) {
      return c.json({ error: "invalid view-as target; use sys:<name> or virt:<name>" }, 400);
    }
    const targetId = resolveViewAsIdentity(target, cfg, accounts);
    if (!targetId) {
      return c.json({ error: "account not found" }, 404);
    }
    const existing = c.get("user" as never) as Record<string, unknown> | undefined;
    if (existing) {
      c.set("user" as never, { ...existing, viewAs: `${target.kind}:${target.name}` } as never);
    }
    c.set("viewAs" as never, target as never);
    return runAs(targetId, next);
  };
}
