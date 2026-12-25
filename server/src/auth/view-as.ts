import type { Context, MiddlewareHandler } from "hono";
import { canUseNode, normaliseAgentPath } from "../agent-auth.ts";
import type { Config } from "../config.ts";
import { cleanVirtual, PathError } from "../paths.ts";
import { isAdmin } from "./admin-routes.ts";
import { currentUser, runAsView } from "./context.ts";
import type { Grant, Identity } from "./identity.ts";
import { sessionKeyOf } from "./routes.ts";
import type { SourceAccess } from "./source-grants.ts";
import { NAME_RE, type AccountRecord } from "./store.ts";
import type { Awaitable } from "../hub-store/index.ts";

type AccountsLookup = {
  get(name: string): Awaitable<AccountRecord | undefined>;
  identity(kind: "virt", name: string): Awaitable<Identity | undefined>;
  epochOf(kind: "sys" | "virt", name: string): Awaitable<number>;
};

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
export function resolveViewAsIdentity(target: ViewAsTarget, cfg: Config, accounts: AccountsLookup): Awaitable<Identity | undefined> {
  if (target.kind === "virt") return accounts.identity("virt", target.name);
  const epoch = accounts.epochOf("sys", target.name);
  if (epoch instanceof Promise) return epoch.then((e) => ({ kind: "sys", name: target.name, admin: cfg.admins.includes(target.name), epoch: e }));
  return { kind: "sys", name: target.name, admin: cfg.admins.includes(target.name), epoch };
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
/** Filter a list of bookmarks to those `id` may access. */
export function filterBookmarks<T extends BookmarkEntry>(id: Identity, bookmarks: readonly T[], opts: BookmarkFilterOptions): T[] {
  return bookmarks.filter((b) => canUseBookmark(id, b, opts));
}

export interface AsyncBookmarkFilterOptions {
  isSource: (node: string) => boolean;
  sourceAccess: (id: Identity, source: string) => Awaitable<SourceAccess | undefined>;
  present?: (name: string, node: string) => Awaitable<boolean | undefined>;
}

/** Async version of `filterBookmarks` for stores where source grants or presence checks may be async. */
export async function filterBookmarksAsync<T extends BookmarkEntry>(id: Identity, bookmarks: readonly T[], opts: AsyncBookmarkFilterOptions): Promise<T[]> {
  const out: T[] = [];
  for (const bookmark of bookmarks) {
    if (typeof bookmark.node !== "string" || !bookmark.node || typeof bookmark.path !== "string" || !bookmark.path) continue;
    let canon: string;
    try {
      canon = "/" + cleanVirtual(bookmark.path).join("/");
    } catch (e) {
      if (e instanceof PathError) continue;
      throw e;
    }
    if (opts.isSource(bookmark.node)) {
      if ((await opts.sourceAccess(id, bookmark.node)) !== undefined) out.push(bookmark);
      continue;
    }
    const known = opts.present ? await opts.present(id.name, bookmark.node) : undefined;
    if (!canUseNode(id, bookmark.node, () => known)) continue;
    if (id.kind === "virt") {
      const access = Object.hasOwn(id.nodes, bookmark.node) ? id.nodes[bookmark.node] : undefined;
      if (!access || !access.grants.some((g) => pathWithinGrant(canon, g))) continue;
    }
    out.push(bookmark);
  }
  return out;
}

function isAuthOrAdminPath(p: string): boolean {
  return p === "/api/auth" || p.startsWith("/api/auth/") || p === "/api/admin" || p.startsWith("/api/admin/");
}

function isVaultPath(p: string): boolean {
  return p === "/api/vault" || p.startsWith("/api/vault/");
}

/** Hub-level visibility-only GET/HEAD routes allowed in "View as" mode. */
const VIEW_AS_HUB_ROUTES = new Set([
  "/api/nodes",
  "/api/groups",
  "/api/disks",
  "/api/v1/changes",
  "/api/v1/disk-pressure",
  "/api/v1/disk-history",
]);

/**
 * Node-relative visibility-only GET/HEAD routes allowed in "View as" mode.
 * Blocks ALL file content reads/downloads (/api/fs/read, /api/fs/download, /api/fs/text, /api/fs/zip,
 * /api/fs/thumb, /api/archive/*, /api/pdf/*, /api/media/*, /api/search, /api/git/*, etc.).
 */
const VIEW_AS_NODE_ROUTES = new Set([
  "/api/info",
  "/api/mounts",
  "/api/fs/list",
  "/api/fs/list/stream",
  "/api/fs/stat",
  "/api/fs/props",
  "/api/events",
  "/api/v1/changes",
  "/api/v1/pressure",
  "/api/v1/disk-pressure",
  "/api/v1/disk-pressure/stream",
  "/api/v1/node/status",
  "/api/groups",
  "/api/du",
]);

/**
 * Check whether a GET/HEAD path is permitted in visibility-only "View as" mode.
 * Returns null if allowed, or an error string describing why it was refused.
 */
function checkViewAsRoute(c: Context): string | null {
  const rawPath = c.req.path;
  if (isVaultPath(rawPath)) return "vault is not available in view-as mode";
  const norm = normaliseAgentPath(rawPath)?.replace(/\/+$/, "");
  if (!norm) return "view-as mode is visibility-only";
  if (VIEW_AS_HUB_ROUTES.has(norm)) return null;
  const m = /^\/api\/(?:nodes|dot-nodes)\/[^/]+(\/.*)$/.exec(rawPath);
  if (m) {
    const agentPath = normaliseAgentPath(m[1]!)?.replace(/\/+$/, "");
    if (!agentPath || !VIEW_AS_NODE_ROUTES.has(agentPath)) {
      return "view-as mode is visibility-only";
    }
    if (agentPath === "/api/du") {
      const fresh = c.req.query("fresh");
      if (fresh !== undefined && fresh !== "" && fresh !== "0" && fresh !== "false") {
        return "view-as mode cannot start fresh size scans";
      }
    }
    return null;
  }
  return "view-as mode is visibility-only";
}

/**
 * Middleware enforcing server-side visibility-only "View as this account".
 * - Refuses non-administrators, API tokens, share links, and unauthenticated requests (403).
 * - Sets `viewAs` audit metadata before method and route checks so refused attempts name the target.
 * - Refuses state-changing methods (non-GET/HEAD) and any route outside the visibility-only allowlist (403),
 *   blocking all file content reads/downloads, vault access, and GET-triggered scans (`fresh=1`).
 * - Runs the downstream request inside `runAsView(caller, targetId, next)` so hub checks enforce the target's
 *   access while live revocation cuts the call if either the administrator or the target changes.
 */
export function viewAsMiddleware(cfg: Config, accounts: AccountsLookup | undefined): MiddlewareHandler {
  return async (c: Context, next) => {
    const rawHeader = c.req.header(VIEW_AS_HEADER);
    const rawQuery = cfg.auth ? c.req.query(VIEW_AS_QUERY) : undefined;
    if (rawHeader === undefined && rawQuery === undefined) return next();
    if (!cfg.auth || !accounts) return c.json({ error: "view-as requires authentication" }, 403);
    if (isAuthOrAdminPath(c.req.path)) return next();

    const caller = currentUser();
    if (!caller || sessionKeyOf(c) === undefined || !(await isAdmin(cfg, accounts, caller))) {
      return c.json({ error: "administrators only" }, 403);
    }
    if (rawHeader !== undefined && rawQuery !== undefined && rawHeader !== rawQuery) {
      return c.json({ error: "conflicting view-as targets" }, 400);
    }
    const target = parseViewAs((rawHeader ?? rawQuery)!);
    if (!target) {
      return c.json({ error: "invalid view-as target; use sys:<name> or virt:<name>" }, 400);
    }
    // Set viewAs audit metadata before method and route checks so refused writes/reads record the target.
    const existing = c.get("user" as never) as Record<string, unknown> | undefined;
    if (existing) {
      c.set("user" as never, { ...existing, viewAs: `${target.kind}:${target.name}` } as never);
    }
    c.set("viewAs" as never, target as never);

    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      return c.json({ error: "view-as mode is read-only" }, 403);
    }
    const routeErr = checkViewAsRoute(c);
    if (routeErr) {
      return c.json({ error: routeErr }, 403);
    }
    const targetId = await resolveViewAsIdentity(target, cfg, accounts);
    if (!targetId) {
      return c.json({ error: "account not found" }, 404);
    }
    return runAsView(caller, targetId, next);
  };
}
