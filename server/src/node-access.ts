import { canReadWholeNode, type Grant } from "./auth/identity.ts";
import { normaliseAgentPath } from "./agent-auth.ts";

/**
 * The shared node-access check (docs/node-access.md).
 *
 * Every call from the hub to an agent goes through `decideNodeAccess`. The inputs are the caller, the route class of the
 * agent route and whether the agent confirms that it applies the caller's account rules. A route that is not in
 * `AGENT_ROUTES` is denied for every caller except one that acts as root and a hub with sign-in off.
 */

/**
 * - `public`: no account data (probes, the agent's node info). Never checked.
 * - `cleanup-log`: the whole-node cleanup log. An administrator, or a virtual account with a grant for `/`, may read it. The agent checks the signed
 *   claim itself and signs a proof that the hub verifies, so it needs no confirmation here.
 * - `whole-node-read`: machine-wide data. Only an administrator, or a virtual account with a grant for `/`, may read it. These callers get it from
 *   any agent: the agents apply no account rule to these routes, so the check is the hub's.
 * - `whole-node-view`: machine-wide for the callers above (from any agent), a filtered view for any other account (only from an agent that confirms).
 * - `folder-read`: file or folder data. The agent must apply the account rules, so the agent must confirm.
 * - `folder-write`: changes to files. As `folder-read`.
 * - `own-jobs`: the jobs of the caller. As `folder-read`.
 * - `admin`: administrators only (profiles, holders), from an agent that confirms.
 */
export type RouteClass = "public" | "cleanup-log" | "whole-node-read" | "whole-node-view" | "folder-read" | "folder-write" | "own-jobs" | "admin";

/** The hub's view of the account behind a call. */
export interface Caller {
  /** The hub runs with sign-in off: every caller acts as root. */
  signInOff: boolean;
  /** A system administrator with Act as root on and still valid (`asRootOk`). */
  rootActing: boolean;
  /** An administrator now (FILEDECK_ADMINS or the stored flag). */
  admin: boolean;
  /** The grants of a virtual account on this node. Undefined for a system account. */
  grants?: readonly Grant[];
}

export type NodeOutcome =
  | { kind: "allow" }
  /** A virtual account inside its grants: the hub and the agent keep it to its folders. */
  | { kind: "allow-folder-only" }
  | { kind: "deny" }
  | { kind: "pending" };

/** The text of the 503: fixed, with no agent data and no path. */
export const AGENT_UPGRADE_PENDING = "agent upgrade pending";

export function decideNodeAccess(i: { caller: Caller; agentConfirms: boolean; route: RouteClass | undefined }): NodeOutcome {
  const { caller, route } = i;
  if (route === "public") return { kind: "allow" };
  if (caller.signInOff || caller.rootActing) return { kind: "allow" };
  if (route === undefined) return { kind: "deny" };
  const whole = canReadWholeNode(caller.admin, caller.grants);
  if (route === "cleanup-log") return whole ? { kind: "allow" } : { kind: "deny" };
  if (route === "admin" && !caller.admin) return { kind: "deny" };
  if (route === "whole-node-read" && !whole) return { kind: "deny" };
  // A caller that may read the whole node gets the machine-wide routes from any agent: the agent applies no account rule to them
  // (the hub's check above is the guard), so an old agent changes nothing (docs/node-access.md).
  if (whole && (route === "whole-node-read" || route === "whole-node-view")) return { kind: "allow" };
  // every other route needs an agent that applies the account rules (fail closed)
  if (!i.agentConfirms) return { kind: "pending" };
  return caller.grants !== undefined && !whole ? { kind: "allow-folder-only" } : { kind: "allow" };
}

/** Whether a call needs the agent's confirmation before it is sent (so a change never runs on an agent that cannot confirm). */
export function needsConfirmation(i: { caller: Caller; route: RouteClass | undefined }): boolean {
  return decideNodeAccess({ ...i, agentConfirms: false }).kind === "pending";
}

/** The exact method of an entry. A `GET` entry answers `HEAD` too. */
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
interface Entry {
  method: Method;
  /** `:id` is one path segment. */
  path: string;
  class: RouteClass;
  why: string;
}

const r = (path: string, why: string, cls: RouteClass = "folder-read"): Entry => ({ method: "GET", path, class: cls, why });
const w = (path: string, why: string, cls: RouteClass = "folder-write", method: Method = "POST"): Entry => ({ method, path, class: cls, why });

/**
 * Every agent route, with its class. One line each, with the reason. A new agent route must be added here: the test in
 * test/node-access-routes.test.ts fails for a route that is not listed, and the hub denies it until it is.
 */
export const AGENT_ROUTES: readonly Entry[] = [
  // public: no account data (the agent's own scrape of /metrics is not a person's call: the hub proxies /metrics for administrators only)
  r("/healthz", "liveness probe, no data", "public"),
  r("/readyz", "readiness probe, no data", "public"),
  r("/metrics", "counts and ages, and paths and workloads when an operator opts in: administrators only through the hub", "admin"),
  r("/api/info", "the accessHeader flag, which the hub reads to learn what the agent confirms; the hub shows a caller that is not root version and health only", "public"),
  // whole-node-read: machine-wide, the agent applies no account rule
  r("/api/node-status", "node health, machine-wide", "whole-node-read"),
  r("/api/live-sample", "live machine sample collected by the hub sampler", "whole-node-read"),
  r("/api/v1/changes", "change events with paths, machine-wide", "whole-node-read"),
  r("/api/v1/pressure", "filesystem pressure levels, machine-wide", "whole-node-read"),
  r("/api/v1/disk-pressure", "disk pressure with paths and processes, machine-wide", "whole-node-read"),
  r("/api/v1/disk-pressure/stream", "disk pressure stream, machine-wide", "whole-node-read"),
  r("/api/cleanup/recent", "whole-node cleanup log; the agent checks a signed claim and the hub checks its proof", "cleanup-log"),
  // whole-node-view
  r("/api/groups", "storage groups: full for a whole-node caller, a filtered view for any other account", "whole-node-view"),
  // admin
  r("/api/v1/holders", "processes that hold a path, administrators only", "admin"),
  r("/api/debug/heap", "process profile, administrators only", "admin"),
  r("/api/debug/cpu-profile", "process profile, administrators only", "admin"),
  r("/api/debug/heap-sample", "process profile, administrators only", "admin"),
  // folder-read: filtered views of the status routes for accounts that are not administrators
  r("/api/v1/view/node-status", "node health filtered to the folders the account may open"),
  r("/api/v1/view/changes", "change events filtered to the folders the account may open"),
  r("/api/v1/view/pressure", "pressure filtered to the folders the account may open"),
  r("/api/v1/view/disk-pressure", "disk pressure filtered to the folders the account may open"),
  r("/api/v1/view/disk-pressure/stream", "disk pressure stream filtered to the folders the account may open"),
  // folder-read: files and folders
  r("/api/mounts", "mounts and capacity, filtered to the account"),
  r("/api/du", "folder sizes; the agent checks the account and the hub filters folder-only accounts", "folder-read"),
  r("/api/events", "change pings for one folder"),
  r("/api/fs/list", "folder listing"),
  r("/api/fs/stat", "stat; also the check behind disk history", "folder-read"),
  r("/api/fs/read", "file content"),
  r("/api/fs/download", "file content"),
  r("/api/fs/text", "text content"),
  r("/api/fs/props", "properties"),
  r("/api/fs/hash", "file hash"),
  r("/api/fs/lsdir", "folder names"),
  r("/api/fs/walk", "folder tree"),
  r("/api/fs/index-changes", "changes in the folder index"),
  r("/api/fs/index-stats", "folder index counts"),
  r("/api/fs/fid", "file identity"),
  r("/api/fs/thumb", "thumbnail"),
  r("/api/fs/mediainfo", "media properties"),
  r("/api/fs/transcode", "converted media"),
  r("/api/fs/model-glb", "converted 3D model"),
  r("/api/fs/search", "search results"),
  r("/api/fs/zip", "archive download"),
  r("/api/archive/list", "archive entries"),
  r("/api/pdf/status", "PDF status"),
  r("/api/pdf/decrypted", "PDF content"),
  r("/api/git/status", "repository content"),
  r("/api/git/info", "repository content"),
  r("/api/git/show", "repository content"),
  r("/api/git/refs", "repository content"),
  r("/api/git/diff", "repository content"),
  r("/api/git/blob", "repository content"),
  r("/api/git/worktrees", "repository content"),
  r("/api/trash/list", "trash items with original paths"),
  r("/api/v1/mac/cleanup-candidates", "cleanup candidates in the caller's accessible folders"),
  r("/api/upload/status", "state of an upload"),
  w("/api/fs/zip-ticket", "a ticket for an archive download", "folder-read"),
  // folder-write
  w("/api/fs/write", "write a file", "folder-write", "PUT"),
  w("/api/fs/upload", "upload a file", "folder-write", "PUT"),
  w("/api/upload", "cancel an upload", "folder-write", "DELETE"),
  w("/api/upload/chunk", "upload a part", "folder-write", "PATCH"),
  w("/api/fs/perms", "change permissions"),
  w("/api/fs/mkdir", "make a folder"),
  w("/api/fs/symlink", "make a link"),
  w("/api/fs/rename", "rename"),
  w("/api/fs/move", "move"),
  w("/api/fs/copy", "copy"),
  w("/api/fs/trash", "move to trash"),
  w("/api/fs/delete", "delete"),
  w("/api/trash/restore", "restore from trash"),
  w("/api/trash/delete", "delete from trash"),
  w("/api/trash/empty", "empty the trash"),
  w("/api/jobs/compress", "start an archive job that writes files"),
  w("/api/jobs/extract", "start an extract job that writes files"),
  w("/api/jobs/drive-test", "start a drive test that writes a file"),
  // own-jobs
  r("/api/jobs", "the jobs of the caller", "own-jobs"),
  w("/api/jobs/size", "start a folder size job", "own-jobs"),
  r("/api/jobs/:id", "one job of the caller", "own-jobs"),
  w("/api/jobs/:id", "dismiss a finished job of the caller", "own-jobs", "DELETE"),
  w("/api/jobs/:id/cancel", "cancel a job of the caller", "own-jobs"),
];

/** Agent routes that the hub never forwards for a person (its own sign-in calls, and the account worker mux). The test knows them. */
export const NOT_FORWARDED: readonly RegExp[] = [/^\/api\/auth(\/|$)/, /^\/_(worker|root)\//];

const compiled = AGENT_ROUTES.map((e) => ({
  e,
  re: new RegExp("^" + e.path.replace(/:[a-z]+/g, "[^/]+") + "$"),
}));

/** Characters whose escapes the hub never forwards to an agent: the agent keeps them literal, so the path would mean something else there. */
const HIDDEN = /%(2f|5c|3f|23|25)/i;

/** The class of one path as written (no decoding), or undefined. */
function classOf(method: string, path: string): RouteClass | undefined {
  const m = method.toUpperCase();
  const hit = compiled.filter(({ e, re }) => re.test(path) && (e.method === m || (e.method === "GET" && m === "HEAD")));
  // a job id never holds a slash, and "/api/jobs/size" is a fixed name: the fixed entries are tried first
  const fixed = hit.find(({ e }) => !e.path.includes(":"));
  return (fixed ?? hit[0])?.e.class;
}

/**
 * The class of an agent route, or undefined when it is not in the table (denied). `pathAndQuery` is the path as sent to the agent.
 * An escape of a slash, a backslash, a question mark, a hash or a percent sign is refused: the agent keeps these literal, so the path would
 * mean something else there than in the hub's checks. Other escapes and dot segments are resolved, as the agent's server does. A route is
 * `public` only by its plain name, and a path that has two different classes as written and as resolved is refused.
 */
export function routeClass(method: string, pathAndQuery: string): RouteClass | undefined {
  const raw = (pathAndQuery.split("?")[0] ?? "").toLowerCase();
  if (HIDDEN.test(raw)) return undefined;
  const resolved = normaliseAgentPath(pathAndQuery)?.replace(/\/+$/, "");
  if (!resolved) return undefined;
  const asResolved = classOf(method, resolved);
  const asWritten = classOf(method, raw.replace(/\/+$/, ""));
  if (asWritten !== undefined && asWritten !== asResolved) return undefined;
  if (asResolved === "public" && asWritten !== "public") return undefined;
  return asResolved;
}
