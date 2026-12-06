import { storageView } from "./storageSunburst";
import { CHANGE_KINDS, CONSUMER_KINDS, JOB_FILTERS, encodeState, type Leaf, type LeafView } from "./urlState";

export { CHANGE_KINDS, CONSUMER_KINDS, JOB_FILTERS };

export const STATUS_SECTIONS = ["jobs", "nodes", "events", "disk"] as const;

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
 * The view panel that shows what a status page route showed (the other way round: `routeOfView`). Disk pressure is the Disk pressure tab of
 * Storage. The old Node health section has no panel: the old links go to the node's info panel (see `legacyViewUrl`), and this gives Storage.
 */
export function viewOfRoute(route: StatusRoute): LeafView {
  const node = route.node;
  switch (route.section) {
    case "nodes": return { kind: "storage", node, mode: "size", slice: null };
    case "events": return { kind: "events", node, ...(route.prefix ? { prefix: route.prefix } : {}), ...(route.glob ? { glob: route.glob } : {}), ...(route.kind ? { change: route.kind } : {}), ...(route.type ? { entry: route.type } : {}) };
    case "disk": return { kind: "storage", node, mode: "size", slice: null, tab: "disk", ...(route.disk ? { disk: route.disk } : {}), ...(route.top ? { top: route.top } : {}), ...(route.consumer ? { consumer: route.consumer } : {}) };
    default: return { kind: "jobs", node, ...(route.jobs ? { filter: route.jobs } : {}), ...(route.job ? { job: route.job } : {}) };
  }
}

/** The view after a route change inside a panel: a Storage panel keeps the map's mode and slice when the route changes (the Disk pressure tab), so the map is as it was. */
export function viewAfterRoute(view: LeafView, route: StatusRoute): LeafView {
  const target = viewOfRoute(route);
  return view.kind === "storage" && target.kind === "storage" ? { ...target, mode: view.mode, slice: view.slice } : target;
}

/** The status route that a view panel's section component reads (it asks for a route and gives a route back). Storage without the Disk pressure tab has none. */
export function routeOfView(view: LeafView): StatusRoute {
  const node = view.node;
  switch (view.kind) {
    case "events": return { node, section: "events", prefix: view.prefix, glob: view.glob, kind: view.change, type: view.entry };
    case "storage": return { node, section: "disk", disk: view.disk, top: view.top, consumer: view.consumer };
    default: return { node, section: "jobs", jobs: view.filter, job: view.job };
  }
}

/**
 * The old pages that became views of the app: `/storage`, `/status?section=storage` (with `node`, `storageMode` and `slice`, or the node
 * as a path segment) and every other status address (`/status`, `/status/<node>`, `?section=`, `/status/<node>/disk/<disk>` with their
 * filters). Each one is now a panel of the app, so the address is rewritten to the app's own, which opens the panel with the same node,
 * options and filters. The hash stays. Null for any other address.
 */
export function legacyViewUrl(pathname: string, search: string, hash: string): string | null {
  const q = new URLSearchParams(search);
  let view: LeafView;
  if (pathname === "/storage" || pathname === "/storage/" || (/^\/status(?:\/[^/]+)?\/?$/.test(pathname) && q.get("section") === "storage")) {
    let node: string | null = null;
    const segment = /^\/status\/([^/]+)/.exec(pathname);
    if (segment) {
      try {
        node = decodeURIComponent(segment[1]!);
      } catch {
        return null;
      }
    }
    const { node: queryNode, mode, selected } = storageView(q);
    view = { kind: "storage", node: queryNode ?? node, mode, slice: selected };
  } else {
    const route = statusRoute(pathname, search);
    if (!route) return null;
    view = viewOfRoute(route);
    // Node health is no panel: a node's health is in its info panel, so the link opens the node's folder panel on the Health tab
    if (route.section === "nodes" && route.node) {
      const leaf: Leaf = { kind: "leaf", id: "p1", node: route.node, path: "/", pv: { dock: "right", size: 40, tab: "props" }, pt: "health" };
      return "/" + encodeState({ tree: leaf, active: leaf.id }) + hash;
    }
  }
  const leaf: Leaf = { kind: "leaf", id: "p1", node: "", path: "/", view };
  return "/" + encodeState({ tree: leaf, active: leaf.id }) + hash;
}

/** The address of the app with only the panel of this status route open: for a link that is opened in a new tab (a click in the app changes the panel in place). */
export function viewAddress(route: StatusRoute): string {
  const leaf: Leaf = { kind: "leaf", id: "p1", node: "", path: "/", view: viewOfRoute(route) };
  return "/" + encodeState({ tree: leaf, active: leaf.id });
}

export function changesUrl(node: string, route: StatusRoute, since?: string): string {
  const q = new URLSearchParams({ node });
  for (const key of ["prefix", "glob", "kind", "type"] as const) {
    if (route[key]) q.set(key, route[key]);
  }
  if (since) q.set("since", since);
  return "/api/v1/changes?" + q;
}
