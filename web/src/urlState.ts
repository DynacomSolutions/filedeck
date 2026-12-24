// No imports: this module is pure so the server tests can exercise it directly.
export interface FileRef {
  node: string;
  path: string;
}
export type Loc = FileRef;
/** One side of a diff: a file, or (left side only) the file at a Git revision. */
export type DiffRef = FileRef & { rev?: string };
export type DiffMode = "name" | "size" | "mtime" | "content" | "quick";

export type Dock = "left" | "right" | "top" | "bottom";
export type SortKey = "name" | "size" | "mtime";

export type SearchMode = "name" | "glob" | "regex";
export type SearchTypes = "all" | "file" | "dir";
/** Search form of a panel; its presence means the results view is open. */
export interface SearchForm {
  q: string;
  mode: SearchMode;
  /** ignore case in the name match */
  ic: boolean;
  content: string;
  /** the content text is a regular expression */
  cre: boolean;
  /** ignore case in the content match */
  cic: boolean;
  types: SearchTypes;
}
export const EMPTY_SEARCH: SearchForm = { q: "", mode: "name", ic: true, content: "", cre: false, cic: true, types: "all" };

export const STORAGE_MODES = ["size", "read", "write"] as const;
export const CHANGE_KINDS = ["create", "delete", "modify", "close_write", "attrib", "move"] as const;
export const CONSUMER_KINDS = ["cgroup", "process", "path"] as const;
export const JOB_FILTERS = ["active", "recent", "failed"] as const;
/**
 * A panel that shows a status view instead of a folder (the storage sunburst, jobs and node status, node health, live events and disk
 * pressure). It is a leaf like any other: it splits, docks, closes and is restored from the URL with the rest of the layout. Its `node` is ""
 * and its `path` is "/", never read. The view's own options are filters: they replace the history entry, as every other panel option does.
 */
export type LeafView =
  | { kind: "storage"; node: string | null; mode: typeof STORAGE_MODES[number]; slice: string | null; tab?: "disk"; disk?: string; top?: number; consumer?: typeof CONSUMER_KINDS[number] }
  | { kind: "jobs"; node: string | null; filter?: typeof JOB_FILTERS[number]; job?: string }
  | { kind: "events"; node: string | null; prefix?: string; glob?: string; change?: typeof CHANGE_KINDS[number]; entry?: "file" | "dir" };
export const VIEW_KINDS = ["storage", "jobs", "events"] as const;

/** One file-browser panel. Everything here is mirrored into the URL. */
export interface Leaf {
  kind: "leaf";
  id: string;
  node: string;
  path: string;
  /** a status view panel (no folder): see `LeafView` */
  view?: LeafView;
  /** the panel's ACTIVE item (path): the cursor that drives its preview/properties; independent of the action selection */
  sel?: string;
  /** the active item is not part of the action selection (a plain click in another panel dropped it) */
  ns?: true;
  /** every selected path when several are selected here (capped; a selection can also span several panels) */
  sels?: string[];
  sort?: { key: SortKey; asc: boolean };
  hidden?: boolean;
  /** preview sub-panel placement and size (percent of the panel) */
  pv?: { dock: Dock; size: number; /** "props": the sub-panel shows Properties instead of the Preview */ tab?: "props" };
  /** active section within this panel's Properties view; details is the default */
  pt?: "details" | "git" | "permissions" | "health";
  /** folder named for the Properties side panel (from a breadcrumb menu) instead of the selected item; kept in the URL as wp */
  wtPath?: string;
  /** path whose preview the user closed */
  closed?: string;
  /** the side pane was opened on its Preview with nothing previewable selected: it shows the empty state */
  pe?: true;
  /** file open in the panel's editor */
  edit?: FileRef;
  /** Git HEAD diff shown in this panel's side pane */
  gitDiff?: FileRef & { rev?: "HEAD" };
  /** name filter (Ctrl+F) */
  q?: string;
  /** open search (under this panel's folder) */
  sr?: SearchForm;
  /** view mode: absent = use the browser default, "g" = grid, "l" = list */
  w?: "g" | "l";
}
export type Tree = Leaf | { kind: "split"; id: string; dir: "horizontal" | "vertical"; children: Tree[]; sizes?: number[] };

/** Folder-diff options as edited in the UI (tolerance in seconds). */
export interface UiOpts {
  mode: DiffMode;
  toleranceSec: number;
  ignoreCase: boolean;
  ignoreHidden: boolean;
  include: string;
  exclude: string;
  depth: number;
}
export const DEFAULT_UI: UiOpts = {
  mode: "quick",
  toleranceSec: 2,
  ignoreCase: false,
  ignoreHidden: false,
  include: "",
  exclude: "",
  depth: 64,
};
export const FOLDER_MODES: DiffMode[] = ["name", "size", "mtime", "quick", "content"];
/** An open folder diff: both folders, the options and the preset they came from. */
export interface FolderState {
  left: Loc;
  right: Loc;
  opts: UiOpts;
  preset: string;
  /** panels showing the left and right side while the compare is open in place */
  lp: string;
  rp: string;
  /** folder (relative to both roots) the two panels currently show; "" = the roots */
  rel: string;
  /** status filters switched off */
  hide: DiffStatus[];
}
export type DiffStatus = "identical" | "different" | "left-only" | "right-only" | "error";
export const DIFF_STATUSES: DiffStatus[] = ["identical", "different", "left-only", "right-only", "error"];
/** Most paths of a multi-selection kept per panel in the URL. */
export const MAX_SELS = 100;

/** Open trash browser: the node and the volume ("" = first volume with items). */
export interface TrashState {
  node: string;
  volume: string;
}

/** A sync preview view can be reconstructed from the selected relative paths. */
export interface SyncState {
  action: "copy-lr" | "copy-rl" | "delete-left" | "delete-right";
  paths: string[];
}

/** URL-restored sync plans must wait until the comparison has finalised its rows. */
export function isSyncPreviewReady(jobState: string | undefined): boolean {
  return jobState === "done";
}

export interface AppState {
  tree: Tree;
  active: string;
  trash?: TrashState;
  diff?: { left: DiffRef; right: FileRef };
  folder?: FolderState;
  /** panels selected as a whole: Ctrl/Cmd+click on items in another panel adds that panel, or Alt+P / the panel menu */
  panelSel?: string[];
  /** the settings view is open */
  settings?: boolean;
  /** keyboard shortcut reference is open */
  help?: boolean;
  /** sync plan view currently open */
  sync?: SyncState;
}

export type ViewRoute = Pick<AppState, "trash" | "diff" | "folder" | "settings" | "help" | "sync">;
/** Stable identity for an open view; its changing contents remain replaceable in place. */
export function viewIdentity(route: ViewRoute): string {
  return Object.keys(route).sort().join("+");
}
/** Decide whether crossing between two view identities adds a history entry. */
export function viewHistoryAction(previous: string | null, next: string, replaceOnClose = false): "push" | "replace" | "none" {
  if (previous === next) return "none";
  return replaceOnClose ? "replace" : "push";
}
/** History index to reach when closing a view; null means replace a direct-entry URL in place. */
export function viewCloseTarget(index: number, routeStart: number): number | null {
  const root = Math.min(index, Math.max(0, routeStart));
  if (root > 0) return root - 1;
  return index > root ? root : null;
}

// Compact wire format (short keys keep shared links readable).
/**
 * compact keys of a view panel: k kind, n node; storage m mode s slice b tab ("disk": Disk pressure) d disk t top x consumer; jobs f filter j job;
 * events p prefix g glob c change e entry. The kind "disk" (the old Disk pressure panel) reads as Storage on its Disk pressure tab, and the
 * kind "nodes" (the old Node health panel) as the node's folder panel with its info panel on the Health tab.
 */
type WView = { k: LeafView["kind"] | "disk" | "nodes"; n?: string; m?: string; s?: string; b?: string; f?: string; j?: string; p?: string; g?: string; c?: string; e?: string; d?: string; t?: number; x?: string };
type WLeaf = { i: string; n?: string; p?: string; vw?: WView; s?: string; m?: string[]; o?: string; h?: 0 | 1; v?: [string, number] | [string, number, "p" | "w"]; pt?: "details" | "git" | "permissions" | "health"; wp?: string; c?: string; pe?: 1; e?: [string, string]; gd?: [string, string]; q?: string; z?: WSearch; w?: "g" | "l"; x?: 1 };
type WSearch = { q?: string; m?: string; s?: 1; c?: string; r?: 1; k?: 1; t?: string };
type WSplit = { i: string; d: "h" | "v"; k: WTree[]; z?: number[] };
type WTree = WLeaf | WSplit;
interface Wire {
  t: WTree;
  a: string;
  f?: [[string, string, string?], [string, string]];
  /** trash browser: node, volume */
  r?: [string, string];
  /** panels selected as a whole */
  ps?: string[];
  /** settings view open */
  se?: 1;
  /** keyboard shortcut reference open */
  sh?: 1;
  /** sync plan action and selected relative paths */
  sy?: [SyncState["action"], string[]];
  /** folder compare: l/r roots, a/b panel ids, u current relative folder, f hidden statuses, then only the options that differ from the defaults */
  g?: { l: [string, string]; r: [string, string]; a: string; b: string; u?: string; f?: string; m?: string; t?: number; c?: 1; h?: 1; i?: string; x?: string; d?: number; n?: number; p?: string };
}

const toWire = (t: Tree, withSels = true): WTree => {
  if (t.kind === "split") return { i: t.id, d: t.dir === "horizontal" ? "h" : "v", k: t.children.map((c) => toWire(c, withSels)), ...(t.sizes ? { z: t.sizes.map((x) => Math.round(x * 10) / 10) } : {}) };
  const w: WLeaf = { i: t.id, n: t.node, p: t.path };
  if (t.view) {
    const view = t.view;
    const v: WView = { k: view.kind };
    if (view.node) v.n = view.node;
    if (view.kind === "storage") {
      if (view.mode !== "size") v.m = view.mode;
      if (view.slice) v.s = view.slice;
      if (view.tab) v.b = view.tab;
      if (view.disk) v.d = view.disk;
      if (view.top) v.t = view.top;
      if (view.consumer) v.x = view.consumer;
    } else if (view.kind === "jobs") {
      if (view.filter) v.f = view.filter;
      if (view.job) v.j = view.job;
    } else if (view.kind === "events") {
      if (view.prefix) v.p = view.prefix;
      if (view.glob) v.g = view.glob;
      if (view.change) v.c = view.change;
      if (view.entry) v.e = view.entry;
    }
    w.vw = v;
    return w;
  }
  if (t.sel) w.s = t.sel;
  if (t.ns) w.x = 1;
  if (withSels && t.sels && t.sels.length > 1) w.m = t.sels.slice(0, MAX_SELS);
  if (t.sort) w.o = `${t.sort.key}:${t.sort.asc ? "a" : "d"}`;
  if (typeof t.hidden === "boolean") w.h = t.hidden ? 1 : 0;
  if (t.pv) w.v = t.pv.tab ? [t.pv.dock, Math.round(t.pv.size * 10) / 10, "p"] : [t.pv.dock, Math.round(t.pv.size * 10) / 10];
  if (t.pt && t.pt !== "details") w.pt = t.pt;
  if (t.wtPath && t.pv?.tab === "props") w.wp = t.wtPath;
  if (t.closed) w.c = t.closed;
  if (t.pe) w.pe = 1;
  if (t.edit) w.e = [t.edit.node, t.edit.path];
  if (t.gitDiff) w.gd = [t.gitDiff.node, t.gitDiff.path];
  if (t.q) w.q = t.q;
  if (t.w) w.w = t.w;
  if (t.sr) {
    const z: WSearch = {};
    if (t.sr.q) z.q = t.sr.q;
    if (t.sr.mode !== "name") z.m = t.sr.mode;
    if (!t.sr.ic) z.s = 1;
    if (t.sr.content) z.c = t.sr.content;
    if (t.sr.cre) z.r = 1;
    if (!t.sr.cic) z.k = 1;
    if (t.sr.types !== "all") z.t = t.sr.types;
    w.z = z;
  }
  return w;
};

/**
 * Longest query string the address keeps. A reload sends the whole URL to the hub,
 * and a request line past the server's header limit is refused (431), so a long
 * selection or sync plan must not make the page unreloadable.
 */
export const MAX_URL_LENGTH = 6000;

/**
 * The URL for a state. When it would be too long, the bulkiest optional parts are
 * left out in turn (sync plan paths, then multi-row selections, then whole-panel
 * selection); the rest of the layout always stays.
 */
export function encodeState(s: AppState): string {
  return encodeLayout(s, "");
}

export function workspaceUrl(s: AppState, base = ""): string {
  const panels = leaves(s.tree);
  const active = panels.find((panel) => panel.id === s.active) ?? panels[0]!;
  const route = active.view
    ? "/views/" + active.view.kind + (active.view.node ? "/~" + encodeURIComponent(active.view.node) : "")
    : active.node && active.path.startsWith("/")
      ? "/files/~" + encodeURIComponent(active.node) + active.path.split("/").map(encodePathPart).join("/")
      : "";
  return route ? base + encodeLayout({ ...s, active: active.id }, route) : base + "/" + encodeState(s);
}

function encodePathPart(part: string): string {
  const escaped = part === "." || part === ".." || part.startsWith("~");
  return (escaped ? "~" : "") + encodeURIComponent(part);
}

export function splitWorkspacePath(pathname: string): { basePath: string; routePath: string } | null {
  const match = /\/(?:files\/(?:~[^/]+(?:\/.*)?|(?!(?:connections|devices|disks|views|files|browse)(?:\/|$))[^/]+\/.+)|browse\/~?[^/]+(?:\/.*)?|views\/(?:storage|jobs|events)(?:\/~[^/]+)?\/?)$/.exec(pathname);
  return match ? { basePath: pathname.slice(0, match.index), routePath: match[0] } : null;
}

function workspaceLocation(pathname: string): Loc | { kind: LeafView["kind"]; node: string | null } | null {
  const route = splitWorkspacePath(pathname)?.routePath;
  if (!route) return null;
  const [, section, name, ...parts] = route.split("/");
  if (section === "views") {
    const node = parts[0] ? decodeURIComponent(parts[0].slice(1)) : null;
    return { kind: name as LeafView["kind"], node };
  }
  if (section !== "files" && section !== "browse") return null;
  const node = decodeURIComponent(name!.startsWith("~") ? name!.slice(1) : name!);
  if (!node) return null;
  while (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  const path = "/" + parts.map((part) => decodeURIComponent(part.startsWith("~") ? part.slice(1) : part)).join("/");
  return { node, path };
}

function wireLeaf(t: WTree, id: string): WLeaf | undefined {
  if ("k" in t) return Array.isArray(t.k) ? t.k.map((child) => wireLeaf(child, id)).find(Boolean) : undefined;
  return t.i === id ? t : undefined;
}

function encodeLayout(s: AppState, route: string): string {
  const stages: { sync: boolean; sels: boolean; panels: boolean }[] = [
    { sync: true, sels: true, panels: true },
    { sync: false, sels: true, panels: true },
    { sync: false, sels: false, panels: true },
    { sync: false, sels: false, panels: false },
  ];
  let url = "";
  for (const st of stages) {
    url = route + encodeWith(s, st, !!route);
    if (url.length <= MAX_URL_LENGTH) break;
  }
  return url;
}

function encodeWith(s: AppState, keep: { sync: boolean; sels: boolean; panels: boolean }, locationInPath: boolean): string {
  const w: Wire = { t: toWire(s.tree, keep.sels), a: s.active };
  const active = locationInPath ? wireLeaf(w.t, w.a) : undefined;
  if (active) {
    delete active.n;
    delete active.p;
    if (active.vw) delete active.vw.n;
  }
  if (s.trash) w.r = [s.trash.node, s.trash.volume];
  if (keep.panels && s.panelSel?.length) w.ps = s.panelSel;
  if (s.settings) w.se = 1;
  if (s.help) w.sh = 1;
  if (keep.sync && s.folder && s.sync?.paths.length) w.sy = [s.sync.action, s.sync.paths];
  if (s.diff) w.f = [s.diff.left.rev ? [s.diff.left.node, s.diff.left.path, s.diff.left.rev] : [s.diff.left.node, s.diff.left.path], [s.diff.right.node, s.diff.right.path]];
  if (s.folder) {
    const { left, right, opts: o, preset, lp, rp, rel, hide } = s.folder;
    const g: NonNullable<Wire["g"]> = { l: [left.node, left.path], r: [right.node, right.path], a: lp, b: rp };
    if (rel) g.u = rel;
    if (hide.length) g.f = hide.join(",");
    if (o.mode !== DEFAULT_UI.mode) g.m = o.mode;
    if (o.toleranceSec !== DEFAULT_UI.toleranceSec) g.t = o.toleranceSec;
    if (o.ignoreCase) g.c = 1;
    if (o.ignoreHidden) g.h = 1;
    if (o.include) g.i = o.include;
    if (o.exclude) g.x = o.exclude;
    if (o.depth !== DEFAULT_UI.depth) g.d = o.depth;
    if (preset) g.p = preset;
    w.g = g;
  }
  return "?s=" + encodeURIComponent(JSON.stringify(w));
}

const str = (x: unknown): x is string => typeof x === "string";
const DOCKS = ["left", "right", "top", "bottom"];

const clip = (x: unknown, n: number) => (str(x) && x ? x.slice(0, n) : undefined);
const diskOptions = (v: WView) => {
  const disk = clip(v.d, 200);
  const consumer = CONSUMER_KINDS.find((k) => k === v.x);
  const top = typeof v.t === "number" && Number.isInteger(v.t) && v.t >= 1 && v.t <= 100 ? v.t : undefined;
  return { ...(disk ? { disk } : {}), ...(top ? { top } : {}), ...(consumer ? { consumer } : {}) };
};
function viewFromWire(v: WView): LeafView | null {
  const node = clip(v.n, 200) ?? null;
  switch (v.k) {
    case "storage": return { kind: "storage", node, mode: STORAGE_MODES.find((m) => m === v.m) ?? "size", slice: clip(v.s, 1000) ?? null, ...(v.b === "disk" ? { tab: "disk" as const, ...diskOptions(v) } : {}) };
    case "disk": return { kind: "storage", node, mode: "size", slice: null, tab: "disk", ...diskOptions(v) };
    case "nodes": return { kind: "storage", node, mode: "size", slice: null };
    case "jobs": {
      const filter = JOB_FILTERS.find((f) => f === v.f);
      const job = clip(v.j, 512);
      return { kind: "jobs", node, ...(filter ? { filter } : {}), ...(job ? { job } : {}) };
    }
    case "events": {
      const prefix = clip(v.p, 4096);
      const glob = clip(v.g, 4096);
      const change = CHANGE_KINDS.find((k) => k === v.c);
      const entry = v.e === "file" || v.e === "dir" ? v.e : undefined;
      return { kind: "events", node, ...(prefix ? { prefix } : {}), ...(glob ? { glob } : {}), ...(change ? { change } : {}), ...(entry ? { entry } : {}) };
    }
    default: return null;
  }
}

const fromWire = (w: unknown, depth = 0): Tree | null => {
  if (!w || typeof w !== "object" || depth > 8) return null;
  const o = w as Record<string, unknown>;
  if (!str(o.i) || !/^p\d+$/.test(o.i)) return null;
  if (Array.isArray(o.k)) {
    const children = o.k.map((c) => fromWire(c, depth + 1));
    if (children.length < 2 || children.some((c) => c === null)) return null;
    const sizes = Array.isArray(o.z) && o.z.length === children.length && o.z.every((x) => typeof x === "number" && x >= 0 && x <= 100) ? (o.z as number[]) : undefined;
    return { kind: "split", id: o.i, dir: o.d === "v" ? "vertical" : "horizontal", children: children as Tree[], ...(sizes ? { sizes } : {}) };
  }
  if (o.vw && typeof o.vw === "object") {
    const wv = o.vw as WView;
    const nodeName = clip(wv.n, 200);
    // the old Node health panel of one node: that node's folder panel, with its info panel open on the Health tab
    if (wv.k === "nodes" && nodeName) return { kind: "leaf", id: o.i, node: nodeName, path: "/", pv: { dock: "right", size: 40, tab: "props" }, pt: "health" };
    const view = viewFromWire(wv);
    return view ? { kind: "leaf", id: o.i, node: "", path: "/", view } : null;
  }
  if (!str(o.n) || !str(o.p)) return null;
  const leaf: Leaf = { kind: "leaf", id: o.i, node: o.n, path: o.p };
  if (str(o.s)) leaf.sel = o.s;
  if (o.x === 1 && leaf.sel) leaf.ns = true;
  if (Array.isArray(o.m) && o.m.length > 1 && o.m.length <= MAX_SELS && o.m.every(str)) leaf.sels = o.m as string[];
  if (str(o.o)) {
    const [key, dir] = o.o.split(":");
    if (key === "name" || key === "size" || key === "mtime") leaf.sort = { key, asc: dir !== "d" };
  }
  if (o.h === 0 || o.h === 1) leaf.hidden = o.h === 1;
  const legacyWorktreesSidePane = Array.isArray(o.v) && o.v[2] === "w";
  if (Array.isArray(o.v) && DOCKS.includes(o.v[0] as string) && typeof o.v[1] === "number" && o.v[1] >= 10 && o.v[1] <= 90) leaf.pv = { dock: o.v[0] as Dock, size: o.v[1], ...(o.v[2] === "p" || legacyWorktreesSidePane ? { tab: "props" as const } : {}) };
  if (o.pt === "details" || o.pt === "git" || o.pt === "permissions" || o.pt === "health") leaf.pt = o.pt;
  if (legacyWorktreesSidePane && o.pt === undefined) leaf.pt = "git";
  if (str(o.wp) && o.wp.startsWith("/")) leaf.wtPath = o.wp;
  if (str(o.c)) leaf.closed = o.c;
  if (o.pe === 1) leaf.pe = true;
  if (Array.isArray(o.e) && str(o.e[0]) && str(o.e[1])) leaf.edit = { node: o.e[0], path: o.e[1] };
  if (Array.isArray(o.gd) && str(o.gd[0]) && str(o.gd[1]) && o.gd[1].startsWith("/")) leaf.gitDiff = { node: o.gd[0], path: o.gd[1], rev: "HEAD" };
  if (str(o.q) && o.q) leaf.q = o.q;
  if (o.w === "g" || o.w === "l") leaf.w = o.w;
  // Legacy tabbed panels (`tb`/`ti`) collapse to their active tab: `n`/`p` (and the item state) were always the active tab's, so they are simply not read any more.
  if (o.z && typeof o.z === "object") {
    const z = o.z as WSearch;
    leaf.sr = {
      q: str(z.q) ? z.q.slice(0, 200) : "",
      mode: z.m === "glob" || z.m === "regex" ? z.m : "name",
      ic: z.s !== 1,
      content: str(z.c) ? z.c.slice(0, 200) : "",
      cre: z.r === 1,
      cic: z.k !== 1,
      types: z.t === "file" || z.t === "dir" ? z.t : "all",
    };
  }
  return leaf;
};

export function leaves(t: Tree): Leaf[] {
  return t.kind === "leaf" ? [t] : t.children.flatMap(leaves);
}

/** The panels that show a folder (not a status view): the ones a copy, a compare or the sidebar can use. */
export function folderLeaves(t: Tree): Leaf[] {
  return leaves(t).filter((l) => !l.view);
}

/**
 * The tree with a view panel beside the active panel (or the whole tree when it has none yet). A second call for the same kind finds the
 * open one and returns the tree unchanged, with that panel's id as the one to focus.
 */
export function withView(t: Tree, view: LeafView, at: string, nextId: () => string): { tree: Tree; focus: string } {
  const open = leaves(t).find((l) => l.view?.kind === view.kind);
  if (open) return { tree: t, focus: open.id };
  const fresh: Leaf = { kind: "leaf", id: nextId(), node: "", path: "/", view };
  const place = (n: Tree): Tree => (n.kind === "leaf" ? (n.id === at ? { kind: "split", id: nextId(), dir: "horizontal", children: [n, fresh] } : n) : { ...n, children: n.children.map(place) });
  const placed = leaves(t).some((l) => l.id === at) ? place(t) : { kind: "split" as const, id: nextId(), dir: "horizontal" as const, children: [t, fresh] };
  return { tree: placed, focus: fresh.id };
}

const pair = (x: unknown): x is [string, string] => Array.isArray(x) && str(x[0]) && str(x[1]) && x[1].startsWith("/");
function folderFromWire(g: unknown, ids: string[]): FolderState | null {
  const o = g as NonNullable<Wire["g"]> | undefined;
  if (!o || typeof o !== "object" || !pair(o.l) || !pair(o.r)) return null;
  if (!str(o.a) || !str(o.b) || o.a === o.b || !ids.includes(o.a) || !ids.includes(o.b)) return null;
  const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  return {
    left: { node: o.l[0], path: o.l[1] },
    right: { node: o.r[0], path: o.r[1] },
    preset: str(o.p) ? o.p : "",
    lp: o.a,
    rp: o.b,
    rel: str(o.u) ? o.u.replace(/^\/+|\/+$/g, "") : "",
    hide: str(o.f) ? (o.f.split(",").filter((x) => DIFF_STATUSES.includes(x as DiffStatus)) as DiffStatus[]) : [],
    opts: {
      mode: FOLDER_MODES.includes(o.m as DiffMode) ? (o.m as DiffMode) : DEFAULT_UI.mode,
      toleranceSec: num(o.t, DEFAULT_UI.toleranceSec, 0, 86400),
      ignoreCase: o.c === 1,
      ignoreHidden: o.h === 1,
      include: str(o.i) ? o.i : "",
      exclude: str(o.x) ? o.x : "",
      depth: num(o.d, DEFAULT_UI.depth, 1, 256),
    },
  };
}

/**
 * One panel of each view kind: a second Job status (or Storage, ...) in an address is dropped. The app opens a view once (`withView`), and the
 * Job status panel reads the app's one jobs tray, so two of them would only fight over the job that is open.
 */
export function dedupeViews(t: Tree | null, seen: Map<string, Leaf & { view: LeafView }> = new Map()): Tree | null {
  if (!t) return null;
  if (t.kind === "leaf") {
    if (!t.view) return t;
    const kept = seen.get(t.view.kind);
    if (kept) {
      // an old address with Storage and Disk pressure holds two Storage leaves: the dropped one gives the options the kept one does not set
      const extra: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(t.view)) {
        const have = (kept.view as Record<string, unknown>)[key];
        if (value !== undefined && value !== null && value !== "size" && (have === undefined || have === null || have === "size")) extra[key] = value;
      }
      kept.view = { ...kept.view, ...extra } as LeafView;
      return null;
    }
    const copy = { ...t, view: t.view };
    seen.set(t.view.kind, copy);
    return copy;
  }
  const children = t.children.map((c) => dedupeViews(c, seen)).filter((c): c is Tree => c !== null);
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  return { ...t, children, ...(children.length === t.children.length ? {} : { sizes: undefined }) };
}

/** Restore the workspace from its path and layout, or from a legacy layout. */
export function decodeState(search: string, pathname = "/"): AppState | null {
  try {
    const raw = new URLSearchParams(search).get("s");
    const location = workspaceLocation(pathname);
    if (!raw) {
      if (!location) return null;
      const seed: WLeaf = "path" in location
        ? { i: "p1", n: location.node, p: location.path }
        : { i: "p1", vw: { k: location.kind, ...(location.node ? { n: location.node } : {}) } };
      const tree = fromWire(seed);
      return tree ? { tree, active: tree.id } : null;
    }
    const w = JSON.parse(raw) as Wire;
    if (location) {
      const active = wireLeaf(w.t, w.a);
      if (!active) return null;
      if ("path" in location) {
        if (active.vw) return null;
        active.n = location.node;
        active.p = location.path;
      } else {
        if (active.vw?.k !== location.kind) return null;
        if (location.node) active.vw.n = location.node;
        else delete active.vw.n;
      }
    }
    const tree = dedupeViews(fromWire(w.t));
    if (!tree) return null;
    const ids = leaves(tree).map((l) => l.id);
    if (new Set(ids).size !== ids.length) return null;
    const active = str(w.a) && ids.includes(w.a) ? w.a : ids[0]!;
    const f = w.f;
    const diff =
      Array.isArray(f) && f.length === 2 && f.every((x) => Array.isArray(x) && str(x[0]) && str(x[1]))
        ? { left: { node: f[0][0], path: f[0][1], ...(typeof f[0][2] === "string" && /^[\w./~^@-]{1,100}$/.test(f[0][2]) && !f[0][2].startsWith("-") ? { rev: f[0][2] } : {}) }, right: { node: f[1][0], path: f[1][1] } }
        : undefined;
    const r = w.r;
    const trash = Array.isArray(r) && str(r[0]) && typeof r[1] === "string" ? { node: r[0], volume: r[1] } : undefined;
    const folder = folderFromWire(w.g, ids);
    const panelSel = Array.isArray(w.ps) ? w.ps.filter((x) => str(x) && ids.includes(x)) : [];
    const sy = w.sy;
    const sync = folder && Array.isArray(sy) && ["copy-lr", "copy-rl", "delete-left", "delete-right"].includes(sy[0]) && Array.isArray(sy[1]) && sy[1].length > 0 && sy[1].length <= 500 && sy[1].every((p) => str(p) && p.length <= 4096)
      ? { action: sy[0] as SyncState["action"], paths: sy[1] as string[] }
      : undefined;
    return { tree, active, ...(trash ? { trash } : {}), ...(diff ? { diff } : {}), ...(folder ? { folder } : {}), ...(panelSel.length ? { panelSel } : {}), ...(w.se === 1 ? { settings: true } : {}), ...(w.sh === 1 ? { help: true } : {}), ...(sync ? { sync } : {}) };
  } catch {
    return null;
  }
}

/** Highest numeric panel id in a tree, so freshly created panels never collide. */
export const maxId = (t: Tree): number => (t.kind === "leaf" ? Number(t.id.slice(1)) : Math.max(Number(t.id.slice(1)), ...t.children.map(maxId)));
