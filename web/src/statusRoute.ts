import { storageView } from "./storageSunburst";
import { encodeState, type Leaf } from "./urlState";

export const STATUS_SECTIONS = ["jobs", "nodes", "events", "disk"] as const;
export const CHANGE_KINDS = ["create", "delete", "modify", "close_write", "attrib", "move"] as const;
export const CONSUMER_KINDS = ["cgroup", "process", "path"] as const;
export const JOB_FILTERS = ["active", "recent", "failed"] as const;

export interface StatusRoute {
  node: string | null;
  section: typeof STATUS_SECTIONS[number];
  job?: string;
  jobs?: typeof JOB_FILTERS[number];
  prefix?: string;
  glob?: string;
  kind?: typeof CHANGE_KINDS[number];
  type?: "file" | "dir";
  /** disk pressure: the disk is a path segment (`/status/<node>/disk/<disk>`) */
  disk?: string;
  /** disk pressure: consumers shown for each disk, 1 to 100 */
  top?: number;
  /** disk pressure: show one consumer kind only */
  consumer?: typeof CONSUMER_KINDS[number];
}

export function statusRoute(pathname: string, search: string): StatusRoute | null {
  const match = /^\/status(?:\/([^/]+)(?:\/disk(?:\/([^/]+))?)?)?\/?$/.exec(pathname);
  if (!match) return null;
  const onDisk = /^\/status\/[^/]+\/disk(?:\/|$)/.test(pathname);
  let node: string | null = null;
  let disk: string | undefined;
  try {
    if (match[1]) node = decodeURIComponent(match[1]);
    if (match[2]) disk = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  const q = new URLSearchParams(search);
  const part = <T extends string>(name: string, allowed: readonly T[]) => allowed.find((value) => value === q.get(name));
  const value = (name: string, limit: number) => q.get(name)?.slice(0, limit) || undefined;
  const section = onDisk ? "disk" : part("section", STATUS_SECTIONS) ?? "jobs";
  const topText = q.get("top");
  const top = topText && /^\d{1,3}$/.test(topText) && +topText >= 1 && +topText <= 100 ? +topText : undefined;
  return {
    node,
    section,
    job: value("job", 512),
    jobs: part("jobs", JOB_FILTERS),
    prefix: value("prefix", 4096),
    glob: value("glob", 4096),
    kind: part("kind", CHANGE_KINDS),
    type: part("type", ["file", "dir"] as const),
    ...(section === "disk" ? { disk, top, consumer: part("consumer", CONSUMER_KINDS) } : {}),
  };
}

const statusKeys = ["job", "jobs", "prefix", "glob", "kind", "type", "consumer"] as const;

export function statusUrl(route: StatusRoute, search = ""): string {
  void search;
  const q = new URLSearchParams();
  const diskPath = route.section === "disk" && !!route.node;
  if (route.section !== "jobs" && !diskPath) q.set("section", route.section);
  if (route.section === "disk" && route.top) q.set("top", String(route.top));
  for (const key of statusKeys) {
    const value = route[key];
    if (value) q.set(key, value);
  }
  const pathNode = route.node;
  const diskSegments = diskPath ? "/disk" + (route.disk ? "/" + encodeURIComponent(route.disk) : "") : "";
  return "/status" + (pathNode ? "/" + encodeURIComponent(pathNode) : "") + diskSegments + (q.size ? "?" + q : "");
}

export function statusHistoryAction(from: StatusRoute, to: StatusRoute): "push" | "replace" {
  return from.node === to.node && from.disk === to.disk ? "replace" : "push";
}

/**
 * The old pages that became views of the app: `/storage` and `/status?section=storage` (with `node`, `storageMode` and `slice`, or the
 * node as a path segment). Each one is now a panel of the app, so the address is rewritten to the app's own, which opens the panel
 * with the same node, colour mode and slice. The hash stays. Null for any other address.
 */
export function legacyViewUrl(pathname: string, search: string, hash: string): string | null {
  const q = new URLSearchParams(search);
  let node: string | null = null;
  if (pathname !== "/storage" && pathname !== "/storage/") {
    const match = /^\/status(?:\/([^/]+))?\/?$/.exec(pathname);
    if (!match || q.get("section") !== "storage") return null;
    try {
      node = match[1] ? decodeURIComponent(match[1]) : null;
    } catch {
      return null;
    }
  }
  const { node: queryNode, mode, selected } = storageView(q);
  const view: Leaf = { kind: "leaf", id: "p1", node: "", path: "/", view: { kind: "storage", node: queryNode ?? node, mode, slice: selected } };
  return "/" + encodeState({ tree: view, active: view.id }) + hash;
}

export function changesUrl(node: string, route: StatusRoute, since?: string): string {
  const q = new URLSearchParams({ node });
  for (const key of ["prefix", "glob", "kind", "type"] as const) {
    if (route[key]) q.set(key, route[key]);
  }
  if (since) q.set("since", since);
  return "/api/v1/changes?" + q;
}
