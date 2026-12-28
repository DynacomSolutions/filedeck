import { SourceType } from "./TechnicalGlossary";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import { ChevronRight, Database, Ellipsis, FolderClosed, HardDrive, Network, Server, Star, Trash2 } from "lucide-react";
import { isObjectStore } from "./objectStore";
import { ApiError, fmtSize, onAccessChanged, onFsChanged, type Entry, type Mount, type NodeInfo } from "./api";
import { duFetcher, duKey, listFetcher, listKey as swrListKey, mountsFetcher, mountsKey } from "./data";
import { listState } from "./sidebarState";
import { insideRoots, rowOpens } from "./nodeHome";
import { SkeletonTreeRows } from "./Skeleton";
import { addBookmark, bookmarkLabel, isBookmarked, removeBookmark, useBookmarks, type Bookmark } from "./bookmarks";
import { useViewAs, viewAsParam } from "./viewAs";
import { copyText } from "./clipboard";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { Tip } from "./Tooltip";
import { DiskAlert, DriveHistory } from "./DiskHistory";
import { DISK_STATE_LABELS } from "./disks";
import { useSettings } from "./settings";
import { useT } from "./i18n";
import { EXPANDED_KEY, ancestorPaths, elide, flatten, folderSizes, heldIds, hold, isOpen, navigate, parseExpanded, rovingId, serverUsage, setOpen, shownOpen, usagePct, type ExpandState, type Held, type FolderSize, type TreeNodeBase, type Usage } from "./sidebarTree";

export type How = "here" | "panel";

type Listing = { status: "loading" } | { status: "ready"; dirs: Entry[]; truncated: boolean } | { status: "error"; error: string };
type MountsState = { status: "loading" } | { status: "ready"; mounts: Mount[] } | { status: "error"; error: string };

export interface TNode extends TreeNodeBase {
  kind: "section" | "node" | "mount" | "dir" | "bookmark" | "trash" | "elided";
  label: string;
  icon: React.ReactNode;
  /** where the row points; sections have none */
  node?: string;
  path?: string;
  defaultOpen: boolean;
  /** elided rows: id of the chain head they stand in for */
  of?: string;
  /** on the path to the current folder: open unless collapsed by hand */
  auto?: boolean;
  tip?: string;
  extra?: React.ReactNode;
  /** disk usage: draws the bar under the label and fills the popover */
  usage?: Usage;
  mount?: Mount;
  /** folder size from the size store: bar and popover like usage; "unknown" = not stored yet (no bar) */
  size?: FolderSize | "unknown";
  children?: TNode[];
  /** what to fetch when the row is open and nothing is loaded yet */
  load?: "dir" | "mounts";
  /** inline note under the children */
  note?: { kind: "loading" | "error" | "empty" | "more" | "skeleton"; text: string };
  offline?: boolean;
}

const listKey = (node: string, path: string) => node + "\0" + path;
const duWant = (node: string, path: string) => "d\0" + listKey(node, path);
const sameListing = (a: Listing | undefined, b: Listing) => !!a && a.status === b.status && (a.status !== "ready" || b.status !== "ready" ? true : a.dirs === b.dirs && a.truncated === b.truncated) && (a.status !== "error" || b.status !== "error" || a.error === b.error);
const sameMounts = (a: MountsState | undefined, b: MountsState) => !!a && a.status === b.status && (a.status !== "ready" || b.status !== "ready" ? true : a.mounts === b.mounts) && (a.status !== "error" || b.status !== "error" || a.error === b.error);
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
type Want = { k: string; kind: "dir" | "mounts" | "du"; node: string; path: string };
type Dus = Record<string, { path: string; diskBytes: number }[] | null>;

/**
 * Fetches one lazily scanned folder (or a node's mounts) through SWR and reports it to the tree. A re-expanded row
 * therefore shows its cached listing at once while a background request refreshes it. Renders nothing.
 */
const isAccessDenied = (e: unknown) => e instanceof ApiError && (e.status === 401 || e.status === 403);

function Feed({ want, onDirs, onMounts, onDu }: { want: Want; onDirs: (k: string, l: Listing) => void; onMounts: (node: string, m: MountsState) => void; onDu: (k: string, e: Dus[string]) => void }) {
  // Stored sizes only (never a scan); once per expansion, so no revalidation on focus, reconnect or remount.
  const du = useSWR(want.kind === "du" ? duKey(want.node, want.path) : null, duFetcher, { revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false, shouldRetryOnError: false });
  useEffect(() => {
    if (want.kind === "du" && !du.isLoading && (du.data !== undefined || du.error)) onDu(want.k, du.data ?? null);
  }, [want, du.data, du.error, du.isLoading, onDu]);
  const dirs = useSWR(want.kind === "dir" ? swrListKey(want.node, want.path) : null, listFetcher, { revalidateOnFocus: true });
  const mts = useSWR(want.kind === "mounts" ? mountsKey(want.node) : null, mountsFetcher, { revalidateOnFocus: true });
  useEffect(() => {
    if (want.kind !== "dir") return;
    onDirs(want.k, isAccessDenied(dirs.error) ? { status: "error", error: msg(dirs.error) } : dirs.data ? { status: "ready", dirs: dirs.data.dirs, truncated: dirs.data.truncated } : dirs.isLoading || !dirs.error ? { status: "loading" } : { status: "error", error: msg(dirs.error) });
  }, [want, dirs.data, dirs.error, dirs.isLoading, onDirs]);
  useEffect(() => {
    if (want.kind !== "mounts") return;
    onMounts(want.node, isAccessDenied(mts.error) ? { status: "error", error: msg(mts.error) } : mts.data ? { status: "ready", mounts: mts.data } : mts.isLoading || !mts.error ? { status: "loading" } : { status: "error", error: msg(mts.error) });
  }, [want, mts.data, mts.error, mts.isLoading, onMounts]);
  return null;
}
const loadStored = (): ExpandState => {
  try {
    return parseExpanded(localStorage.getItem(EXPANDED_KEY));
  } catch {
    return {};
  }
};

/**
 * Tree navigation for the left sidebar: Nodes, Networks and Bookmarks as top-level groups.
 *
 * Interaction: each row is a single button. Clicking the label of a collapsed expandable row only expands it; clicking
 * a row that is already expanded (or not expandable) opens the folder in the active panel. The small chevron only
 * toggles. Ctrl/Cmd or middle click opens in a new panel immediately. Enter always opens, Space toggles.
 * The trailing "..." button (and Shift+F10 / the Menu key on the focused row) opens the action menu.
 */
/** Tooltip only when the row's label is cut off. */
const truncated = (wrap: HTMLElement) => [...wrap.querySelectorAll<HTMLElement>(".st-label,.st-sub")].some((el) => el.scrollWidth > el.clientWidth);

const known = (s: TNode["size"]) => (s && s !== "unknown" ? s : undefined);

export function UsageBar({ usage }: { usage: Usage }) {
  const t = useT();
  const p = usagePct(usage);
  return <span className="st-bar" role="img" aria-label={t("sidebar.percentUsed", { pct: p })}><i style={{ width: `${p}%` }} /></span>;
}

function UnaccountedSpace({ mount }: { mount: Mount }) {
  const t = useT();
  const { used, unaccountedBytes: bytes, walkedAt } = mount;
  if (bytes === undefined || walkedAt === undefined || bytes <= 1024 ** 3 || bytes <= used / 20) return null;
  const time = new Date(walkedAt).toISOString().slice(0, 16).replace("T", " ");
  return <>
    <span>{t("sidebar.unaccounted", { size: fmtSize(bytes), time })}</span>
    <span className="st-pop-tip">{t("sidebar.unaccountedTip")}</span>
  </>;
}

/** Popover content: the full label, what the row points at, and the size details when known. */
export function Popover({ t: node }: { t: TNode }) {
  const tr = useT();
  return (
    <span className="st-pop">
      <b><bdi>{node.label}</bdi></b>
      {node.tip && <span className="st-pop-tip"><bdi>{node.tip}</bdi></span>}
      {node.usage && (
        <>
          <span>{tr("sidebar.usageSummary", { used: fmtSize(node.usage.used), total: fmtSize(node.usage.total), pct: usagePct(node.usage) })}{node.mount && tr("sidebar.freeSuffix", { free: fmtSize(node.mount.free) })}</span>
          <UsageBar usage={node.usage} />
          {node.mount?.alert === "high" && <span>{tr("disks.state.red")}</span>}
          {node.mount && <UnaccountedSpace mount={node.mount} />}
        </>
      )}
      {node.mount && node.node && <DriveHistory node={node.node} mount={node.mount.mountpoint} />}
      {node.size === "unknown" && <span>{tr("sidebar.sizeNotCalculated")}</span>}
      {known(node.size) && (
        <>
          <span>{tr(known(node.size)!.basis === "mount" ? "sidebar.sizeOfMount" : "sidebar.sizeOfParent", { size: fmtSize(known(node.size)!.used), pct: usagePct(known(node.size)!) })}</span>
          <UsageBar usage={known(node.size)!} />
        </>
      )}
    </span>
  );
}

export interface NodesState {
  nodes: NodeInfo[] | undefined;
  error?: unknown;
  isLoading: boolean;
  reload: () => void;
}

export function SideTree({ nodesState, current, onOpen, onTrash, onShare }: { nodesState: NodesState; current?: { node: string; path: string }; onOpen: (node: string, path: string, how: How) => void; onTrash: (node: string) => void; onShare: (node: string) => void }) {
  const tr = useT();
  const { treeFold } = useSettings();
  const viewAs = useViewAs();
  const viewAsTarget = viewAsParam(viewAs);
  const [expanded, setExpanded] = useState<ExpandState>(loadStored);
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [mounts, setMounts] = useState<Record<string, MountsState>>({});
  const [dus, setDus] = useState<Dus>({});
  const [focusId, setFocusId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [held, setHeld] = useState<Held>({ loc: "", ids: [] });
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set()); // session only
  const rawMarks = useBookmarks();
  const marks = viewAs ? [] : rawMarks;
  const root = useRef<HTMLUListElement>(null);
  const { mutate } = useSWRConfig();
  // Clear cached tree listings, mounts and folder sizes whenever effective access changes (act-as-root or View-as).
  useEffect(() => onAccessChanged(() => {
    setListings({});
    setMounts({});
    setDus({});
  }), []);
  // A change made here (create, rename, delete, upload, job end) re-reads the open folders of the tree, so it does not wait for a refocus.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pending = new Set<string | undefined>();
    const off = onFsChanged((node) => {
      pending.add(node);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const all = pending.has(undefined);
        const hit = new Set(pending);
        pending.clear();
        void mutate((k) => Array.isArray(k) && (k[0] === "dirs" || k[0] === "du") && (all || hit.has(k[1] as string)));
      }, 250);
    });
    return () => (off(), clearTimeout(timer));
  }, [mutate]);
  const nodes = nodesState.nodes ?? [];
  const nodesView = listState({ data: nodesState.nodes, error: nodesState.error, isLoading: nodesState.isLoading });
  const wantFocus = useRef(false);

  // Derived from the current folder on every render, so it needs no cleanup when the user navigates away.
  const loc = current ? current.node + "\0" + current.path : "";
  const heldNow = useMemo(() => new Set(heldIds(held, loc)), [held, loc]);
  const autoDirs = useMemo(() => new Set(current ? ancestorPaths(current.path) : []), [current]);
  // on the way to the current folder; on a machine with granted folders only rows inside them (a bookmark of / stays shut: listing it
  // would be refused)
  const isAuto = (node: string, path: string) => !!current && node === current.node && autoDirs.has(path) && insideRoots(nodesState.nodes?.find((n) => n.name === node), path);
  const openNow = (t: TNode) => t.kind === "elided" || shownOpen(isOpen(expanded, t.id, t.defaultOpen), !!t.auto, heldNow.has(t.id));

  const cluster = nodes.filter((n) => n.kind !== "source");
  const network = nodes.filter((n) => n.kind === "source" && !isObjectStore(n));
  const stores = nodes.filter(isObjectStore);

  const tree = useMemo<TNode[]>(() => {
    const dirNode = (parent: string, node: string, path: string, e?: Entry, fixedId?: string): TNode => {
      const id = fixedId ?? `${parent}›${path}`;
      const name = e?.name ?? path;
      const t: TNode = { id, kind: "dir", label: name, icon: <FolderClosed />, node, path, expandable: true, defaultOpen: false, auto: isAuto(node, path), tip: `${node}:${path}`, load: "dir" };
      if (openNow(t)) fill(t);
      return t;
    };
    /** Children and status note of a folder row, from whatever is cached. */
    function fill(t: TNode) {
      const l = listings[listKey(t.node!, t.path!)];
      if (!l || l.status === "loading") t.note = { kind: "loading", text: tr("sidebar.scanning") };
      else if (l.status === "error") t.note = { kind: "error", text: l.error };
      else {
        t.children = l.dirs.map((e) => dirNode(t.id, t.node!, e.path, e));
        const du = dus[duWant(t.node!, t.path!)];
        if (du !== undefined) {
          const m = mounts[t.node!];
          const sz = folderSizes(du ?? [], t.path!, m?.status === "ready" ? m.mounts.find((x) => x.mountpoint === t.path)?.used : undefined);
          for (const c of t.children) c.size = sz[c.path!] ?? "unknown";
        }
        if (!l.dirs.length) t.note = { kind: "empty", text: tr("sidebar.noSubfolders") };
        else if (l.truncated) t.note = { kind: "more", text: tr("sidebar.moreFolders") };
      }
    }
    const nodeRow = (n: NodeInfo): TNode => {
      const id = "n:" + n.name;
      const t: TNode = { id, kind: "node", label: n.name, icon: <span className={"dot " + (n.online ? "on" : "off")} aria-hidden="true" />, node: n.name, path: "/", expandable: n.online, defaultOpen: false, offline: !n.online, tip: n.online ? undefined : tr("sidebar.offline") };
      const m = mounts[n.name];
      if (n.online && m?.status === "ready") t.usage = serverUsage(m.mounts) ?? undefined;
      t.auto = current?.node === n.name;
      if (!n.online || !openNow(t)) return t;
      const trashRow: TNode = { id: `${id}:trash`, kind: "trash", label: tr("sidebar.trash"), icon: <Trash2 />, node: n.name, expandable: false, defaultOpen: false };
      // A virtual account's machine: one row per granted folder (labelled with its path) and the Trash; no / and no mounts.
      if (n.roots) {
        t.children = [...n.roots.map((p) => dirNode(id + ":r", n.name, p, { name: p } as Entry)), trashRow];
        return t;
      }
      const asMount = (mt: TNode, x: Mount): TNode => {
        mt.kind = "mount";
        mt.mount = x;
        mt.icon = <HardDrive />;
        mt.tip = `${x.device} (${x.fstype})${x.network ? tr("sidebar.networkDrive") : ""}${x.unreachable ? tr("sidebar.notResponding") : ""}${x.readOnly ? tr("sidebar.readOnlySuffix") : ""}`;
        mt.extra = (
          <>
            {x.network && <span className={"net-badge" + (x.unreachable ? " bad" : "")}>{x.netKind ?? tr("addr.network")}</span>}
            {x.readOnly && <span className="net-badge">{tr("sidebar.readOnlyLower")}</span>}
          </>
        );
        if (x.total > 0) mt.usage = { used: x.used, total: x.total };
        return mt;
      };
      const ms = m?.status === "ready" ? m.mounts : [];
      // The root filesystem is the "/ (root)" row itself, not a second row.
      const rootRow = dirNode(id, n.name, "/", { name: tr("sidebar.rootLabel") } as Entry);
      const rootMount = ms.find((x) => x.mountpoint === "/");
      if (rootMount) asMount(rootRow, rootMount);
      const kids: TNode[] = viewAs ? [rootRow] : [rootRow, trashRow];
      for (const x of ms) if (x !== rootMount) kids.push(asMount(dirNode(id + ":m", n.name, x.mountpoint, { name: x.mountpoint } as Entry), x));
      t.children = kids;
      t.load = "mounts";
      if (!m || m.status === "loading") t.note = { kind: "loading", text: tr("sidebar.readingMounts") };
      else if (m.status === "error") t.note = { kind: "error", text: m.error };
      return t;
    };
    // Nodes and networks arrive in one request, so they share one loading/error state; "empty" is shown only after a successful load.
    const sectionNote = (kids: TNode[], empty: string, remote: boolean): TNode["note"] =>
      remote && nodesView === "loading" ? { kind: "skeleton", text: tr("common.loading") } : remote && nodesView === "error" ? { kind: "error", text: tr("sidebar.couldNotLoad", { error: msg(nodesState.error) }) } : kids.length ? undefined : { kind: "empty", text: empty };
    const section = (id: string, label: string, icon: React.ReactNode, kids: TNode[], empty: string, remote = true): TNode => ({ id, kind: "section", label, icon, expandable: true, defaultOpen: true, children: kids, note: sectionNote(kids, empty, remote) });
    const sourceRow = (n: NodeInfo): TNode => {
      const t = dirNode("", n.name, "/", undefined, "n:" + n.name);
      t.kind = "node";
      t.label = n.name;
      const store = isObjectStore(n);
      t.icon = <><span className={"dot " + (n.online ? "on" : "off")} aria-hidden="true" />{store ? <Database /> : <Network />}</>;
      t.expandable = n.online;
      t.offline = !n.online;
      t.extra = <span className="net-badge"><SourceType type={store ? "s3" : n.type} /></span>;
      t.tip = `${store ? tr("sidebar.objectStoreReadOnly") : (n.type ?? tr("addr.network"))} ${n.host ?? ""}${n.online ? "" : n.offlineReason === "host-key-changed" ? tr("sidebar.hostKeyChanged") : tr("sidebar.unreachable")}`;
      return t;
    };
    const bookmarkRow = (b: Bookmark): TNode => {
      const id = `b:${b.node}\0${b.path}`;
      const t = dirNode("", b.node, b.path, undefined, id);
      t.kind = "bookmark";
      t.label = bookmarkLabel(b);
      t.icon = <Star className="mark-star" fill="currentColor" />;
      t.extra = <span className="muted st-sub">{b.node}</span>;
      return t;
    };
    return [
      section("sec:nodes", tr("sidebar.section.nodes"), <Server />, cluster.map(nodeRow), tr("sidebar.empty.nodes")),
      section("sec:networks", tr("sidebar.section.networks"), <Network />, network.map(sourceRow), tr("sidebar.empty.networks")),
      // only when the hub has an object store: with none configured the sidebar is as before
      ...(stores.length ? [section("sec:stores", tr("sidebar.section.stores"), <Database />, stores.map(sourceRow), tr("sidebar.empty.stores"))] : []),
      section("sec:bookmarks", tr("sidebar.section.bookmarks"), <Star />, marks.map(bookmarkRow), tr("sidebar.empty.bookmarks"), false),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, nodesView, nodesState.error, expanded, listings, mounts, dus, marks, current?.node, current?.path, heldNow, viewAs, tr]);

  const shown = useMemo(
    () => elide(tree, openNow, revealed, (head, hidden, tail): TNode => ({ id: head.id + "…", kind: "elided", of: head.id, label: "...", icon: <Ellipsis />, expandable: true, defaultOpen: true, tip: hidden.map((h) => h.label).join(" / "), children: [tail] }), treeFold),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tree, expanded, heldNow, revealed, treeFold],
  );
  const reveal = (t: TNode) => setRevealed((s) => new Set(s).add(t.of!));

  const byId = useMemo(() => {
    const m = new Map<string, TNode>();
    const walk = (l: TNode[]) => l.forEach((n) => (m.set(n.id, n), n.children && walk(n.children)));
    walk(shown);
    return m;
  }, [shown]);
  // each expanded row owns its group of children (ids are numbered: a path may hold spaces)
  const groupBase = useId();
  const groupIds = useMemo(() => new Map([...byId.keys()].map((k, i) => [k, `${groupBase}-g${i}`])), [byId, groupBase]);
  const rows = useMemo(() => flatten(shown, (n) => openNow(n as TNode)), [shown, expanded, heldNow]);
  const tabId = rovingId(rows, focusId);
  const actionRow = tabId ? byId.get(tabId) : undefined;
  // The first visible row for the current folder (a bookmark of it is not "the" current row).
  const currentId = current ? rows.find((r) => { const t = byId.get(r.id); return t && t.kind !== "bookmark" && t.node === current.node && t.path === current.path; })?.id : undefined;
  useEffect(() => {
    if (currentId) root.current?.querySelector<HTMLElement>(`[data-tid="${CSS.escape(currentId)}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [currentId]);

  // Lazy scanning: whatever is open and visible gets a SWR feed (cached listing first, then revalidated).
  const wants = useMemo<Want[]>(() => {
    const out: Want[] = [];
    for (const r of rows) {
      const t = byId.get(r.id);
      if (!t?.load || !r.expanded || !t.node) continue;
      out.push(t.load === "mounts" ? { k: "m\0" + t.node, kind: "mounts", node: t.node, path: "" } : { k: listKey(t.node, t.path!), kind: "dir", node: t.node, path: t.path! });
      if (t.load === "dir") out.push({ k: duWant(t.node, t.path!), kind: "du", node: t.node, path: t.path! });
    }
    // Server rows show a size bar, so every online node's mounts are read, not only the expanded ones.
    // A machine with granted folders (a virtual account's) has no mounts to read.
    for (const n of cluster) if (n.online && !n.roots && !out.some((w) => w.k === "m\0" + n.name)) out.push({ k: "m\0" + n.name, kind: "mounts", node: n.name, path: "" });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, byId, nodes]);
  const onDirs = useCallback((k: string, l: Listing) => setListings((x) => (sameListing(x[k], l) ? x : { ...x, [k]: l })), []);
  const onMounts = useCallback((node: string, m: MountsState) => setMounts((x) => (sameMounts(x[node], m) ? x : { ...x, [node]: m })), []);

  const onDu = useCallback((k: string, e: Dus[string]) => setDus((x) => (k in x && x[k] === e ? x : { ...x, [k]: e })), []);

  const refresh = useCallback((t: TNode) => {
    const roots = t.kind === "node" ? nodesState.nodes?.find((n) => n.name === t.node)?.roots : undefined;
    const reread = (node: string, path: string) => (void mutate(swrListKey(node, path)), void mutate(duKey(node, path)));
    if (t.kind === "section") nodesState.reload();
    else if (t.load === "mounts") void mutate(mountsKey(t.node!));
    // a machine with granted folders: each of them is read again, not /
    else if (roots) for (const p of roots) reread(t.node!, p);
    else if (t.node && t.path) reread(t.node, t.path);
  }, [mutate, nodesState.reload, nodesState.nodes]);

  const setExp = useCallback((id: string, open: boolean) => {
    const el = byId.get(id);
    if (el?.kind === "elided") return reveal(el);
    const def = el?.defaultOpen ?? false;
    if (!open && byId.get(id)?.auto) setHeld((h) => hold(h, loc, id));
    setExpanded((s) => {
      const next = setOpen(s, id, open, def);
      try {
        localStorage.setItem(EXPANDED_KEY, JSON.stringify(next));
      } catch {
        /* storage unavailable: the choice lasts for this page view */
      }
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [byId, loc]);

  const focusRow = (id: string) => {
    setFocusId(id);
    wantFocus.current = true;
  };
  useLayoutEffect(() => {
    if (!wantFocus.current || !tabId) return;
    wantFocus.current = false;
    root.current?.querySelector<HTMLElement>(`[data-tid="${CSS.escape(tabId)}"]`)?.focus();
  });

  const open = (t: TNode, how: How, direct = false) => {
    if (t.kind === "section") return setExp(t.id, !openNow(t));
    if (t.kind === "elided") return reveal(t);
    if (t.kind === "trash") return onTrash(t.node!);
    if (t.offline) return;
    if (how === "here" && !direct && t.expandable && !openNow(t)) return setExp(t.id, true);
    onOpen(t.node!, target(t), how);
  };

  // The folder a row opens, bookmarks and copies: a machine's own row its home, every other row its exact path.
  const target = (t: TNode) => rowOpens(t.kind, nodes.find((n) => n.name === t.node), t.path ?? "/");
  const bookmarkOf = (t: TNode): Bookmark | null => (t.node && t.path && t.kind !== "trash" ? { node: t.node, path: target(t) } : null);
  const menuItems = (t: TNode): MenuItem[] => {
    if (t.kind === "trash") return [{ label: tr("sidebar.openTrash"), onSelect: () => onTrash(t.node!) }];
    const b = bookmarkOf(t);
    if (!b) return [];
    const items: MenuItem[] = [
      { label: tr("sidebar.openHere"), disabled: t.offline, onSelect: () => onOpen(b.node, b.path, "here") },
      { label: tr("sidebar.openInNewPanel"), hint: tr("sidebar.middleClick"), disabled: t.offline, onSelect: () => onOpen(b.node, b.path, "panel") },
      "sep",
      ...(!viewAs ? [isBookmarked(marks, b) ? { label: tr("sidebar.removeBookmark"), onSelect: () => removeBookmark(b) } : { label: tr("sidebar.bookmark"), onSelect: () => addBookmark(b) }] : []),
      { label: tr("sidebar.copyPath"), onSelect: () => void copyText(b.path).catch(() => undefined) },
    ];
    if (t.expandable && !t.offline) items.push({ label: tr("common.refresh"), onSelect: () => refresh(t) });
    if (!viewAs && t.kind === "node") items.push({ label: tr("app.inviteDevice"), onSelect: () => onShare(b.node) });
    // an object store has no trash: nothing in it is ever removed
    if (!viewAs && t.kind === "node" && !stores.some((x) => x.name === b.node)) items.push("sep", { label: tr("sidebar.openTrash"), onSelect: () => onTrash(b.node) });
    return items;
  };
  const showMenu = (t: TNode, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    const items = menuItems(t);
    if (items.length) setMenu({ x: r.right - 8, y: r.bottom, items });
  };

  const onKeyDown = (e: React.KeyboardEvent, t: TNode) => {
    if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
      e.preventDefault();
      return showMenu(t, e.currentTarget as HTMLElement);
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const a = navigate(rows, t.id, e.key);
    if (!a) return;
    e.preventDefault();
    if (a.type === "focus") focusRow(a.id);
    else if (a.type === "expand") setExp(a.id, true);
    else if (a.type === "collapse") t.kind === "elided" ? focusRow(rows.find((r) => r.id === t.id)!.parent!) : setExp(a.id, false);
    else if (a.type === "toggle") setExp(a.id, !openNow(t));
    else open(t, "here", true);
  };

  const renderRow = (t: TNode, level: number): React.ReactNode => {
    const isExp = t.expandable && openNow(t);
    const mark = bookmarkOf(t);
    const hasMenu = t.kind !== "section" && t.kind !== "elided";
    const main = (
      <button
        type="button"
        role="treeitem"
        data-tid={t.id}
        aria-level={level}
        aria-expanded={t.expandable ? isExp : undefined}
        aria-owns={isExp && (t.children?.length || t.note) ? groupIds.get(t.id) : undefined}
        aria-disabled={t.offline || undefined}
        aria-current={t.id === currentId ? "page" : undefined}
        aria-keyshortcuts={hasMenu ? "Shift+F10" : undefined}
        tabIndex={tabId === t.id ? 0 : -1}
        className={"st-main" + (t.kind === "section" ? " st-sec" : "") + (t.kind === "elided" ? " st-ell" : "")}
        style={{ ["--indent" as string]: Math.min(level - 1, 3) }}
        onFocus={() => setFocusId(t.id)}
        onKeyDown={(e) => onKeyDown(e, t)}
        onClick={(e) => {
          if ((e.target as Element).closest(".st-chev") && t.kind !== "section") return setExp(t.id, !isExp);
          open(t, e.ctrlKey || e.metaKey ? "panel" : "here");
        }}
        onMouseDown={(e) => {
          if (e.button === 1) e.preventDefault(); // no middle-click autoscroll
        }}
        onAuxClick={(e) => {
          if (e.button !== 1 || t.kind === "section" || t.kind === "elided") return;
          e.preventDefault();
          if (t.kind !== "trash" && !t.offline) onOpen(t.node!, target(t), "panel");
        }}
        onContextMenu={(e) => {
          if (!hasMenu) return;
          e.preventDefault();
          const items = menuItems(t);
          if (items.length) setMenu({ x: e.clientX, y: e.clientY, items });
        }}
      >
        <span className="st-line">
          {Array.from({ length: Math.min(level - 1, 3) }, (_, i) => <span key={i} className="st-guide" aria-hidden="true" />)}
          <span className={"st-chev" + (t.expandable ? "" : " none") + (isExp ? " open" : "")} aria-hidden="true">{t.expandable && <ChevronRight />}</span>
          <span className="st-icon" aria-hidden="true">{t.icon}</span>
          {/* names and granted paths may hold bidi characters: each label is isolated from the text around it */}
          <span className="st-label"><bdi>{t.label}</bdi></span>
          {t.mount?.alert === "high" && <DiskAlert />}
          {t.kind !== "mount" && t.extra}
          {t.offline && <span className="muted st-offline">{tr("sidebar.offlineLower")}</span>}
          {known(t.size) && <span className="muted st-sub">{fmtSize(known(t.size)!.used)}</span>}
        </span>
        {t.kind === "mount" && t.extra && <span className="st-badges">{t.extra}</span>}
        {(t.usage ?? known(t.size)) && <UsageBar usage={(t.usage ?? known(t.size))!} />}
      </button>
    );
    return (
      <li key={t.id} role="none" className={"st-item" + (t.kind === "section" ? " sec" : "")}>
        <div className={"st-row" + (tabId === t.id ? " cur" : "") + (t.id === currentId ? " here" : "") + (t.offline ? " off" : "")}>
          <Tip label={<Popover t={t} />} besideOf=".side" when={(w) => t.kind === "elided" || !!t.usage || !!t.size || truncated(w)}>{main}</Tip>
          {hasMenu && (
            <Tip label={tr("sidebar.actions")}>
              <button type="button" className="st-more" tabIndex={-1} aria-label={tr("sidebar.actionsFor", { label: t.label })} aria-hidden="true" disabled={!mark && t.kind !== "trash"} onClick={(e) => showMenu(t, e.currentTarget)}><Ellipsis /></button>
            </Tip>
          )}
        </div>
        {isExp && (t.children?.length || t.note) ? (
          <ul role="group" id={groupIds.get(t.id)} className="st-group">
            {t.children?.map((c) => renderRow(c, level + 1))}
            {t.note?.kind === "skeleton" && <SkeletonTreeRows level={level + 1} />}
            {t.note && t.note.kind !== "skeleton" && (
              <li role="treeitem" aria-level={level + 1} aria-disabled={t.note.kind === "error" ? undefined : "true"} className={"st-note " + t.note.kind} style={{ ["--lvl" as string]: Math.min(level, 3) }}>
                <span role={t.note.kind === "error" ? "alert" : undefined}>{t.note.text}</span>
                {t.note.kind === "error" && <button type="button" className="st-retry" onClick={() => refresh(t)}>{tr("common.retry")}</button>}
              </li>
            )}
          </ul>
        ) : null}
      </li>
    );
  };

  return (
    <>
      <ul role="tree" aria-label={tr("sidebar.navigation")} className="st-tree" ref={root} aria-busy={nodesView === "loading" || undefined}>
        {shown.map((t) => renderRow(t, 1))}
      </ul>
      {/* Outside the tree (a tree may only hold tree items): the row's actions for touch screen readers, which have no Shift+F10.
          It names the row it acts on, which is the one last focused or touched. Not a Tab stop; keyboard users have Shift+F10. */}
      {actionRow && (
        <div role="toolbar" aria-label={tr("sidebar.navigationRowActions")} className="sr-only">
          <button type="button" tabIndex={-1} aria-haspopup="menu" disabled={!bookmarkOf(actionRow) && actionRow.kind !== "trash"} onClick={() => {
            const el = root.current?.querySelector<HTMLElement>(`[data-tid="${CSS.escape(actionRow.id)}"]`);
            if (el) showMenu(actionRow, el);
          }}>{tr("sidebar.actionsFor", { label: actionRow.label })}</button>
        </div>
      )}
      {wants.map((w) => <Feed key={w.k} want={w} onDirs={onDirs} onMounts={onMounts} onDu={onDu} />)}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}
