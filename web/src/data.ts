import { useCallback } from "react";
import useSWR, { type Cache, type SWRConfiguration } from "swr";
import { api, type Entry, type Mount, type NodeInfo } from "./api";
import { cacheOwner, isPersistKey, parsePersisted, serialisePersisted, SWR_STORAGE_KEY } from "./swrCache";
import { onAccountKnown } from "./auth";
import { subscribeViewAs, useViewAs, viewAsParam } from "./viewAs";

export const NODES_KEY = "nodes";
const NODES_REFRESH_MS = 15000;

/** One in-flight node-list request shared by every caller (SWR, the address bar), so they never fetch it twice at once. */
let inflight: Promise<NodeInfo[]> | null = null;
let inflightBg: Promise<NodeInfo[]> | null = null;
subscribeViewAs(() => {
  inflight = null;
  inflightBg = null;
});
export const nodesKey = (viewAs: string | null = viewAsParam()) => (viewAs ? (["nodes", viewAs] as const) : NODES_KEY);
export const fetchNodes = (background = false): Promise<NodeInfo[]> => {
  if (background) return (inflightBg ??= api.nodes(true).then((r) => r.nodes).finally(() => (inflightBg = null)));
  return (inflight ??= api.nodes(false).then((r) => r.nodes).finally(() => (inflight = null)));
};
const fetchNodesBackground = () => fetchNodes(true);

/**
 * In-memory cache seeded from localStorage once the signed-in account is known (`me`, before the app is shown); the node list is
 * written back (debounced, size-bounded) as it changes, under that account. Until the account is known nothing is read or written,
 * so the first panel of an account with nothing saved waits for the fresh node list.
 */
const store = new Map<string, unknown>();
let owner: string | null = null;
export const swrCache: Cache = {
  get: (k) => store.get(k) as never,
  set: (k, v) => {
    store.set(k, v);
    if (isPersistKey(k)) schedulePersist();
  },
  delete: (k) => void store.delete(k),
  keys: () => store.keys(),
};
let timer: ReturnType<typeof setTimeout> | undefined;
function schedulePersist() {
  if (!owner) return;
  const who = owner;
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      const s = serialisePersisted(store as Iterable<[string, unknown]>, who);
      if (s) localStorage.setItem(SWR_STORAGE_KEY, s);
      else localStorage.removeItem(SWR_STORAGE_KEY);
    } catch {
      /* storage full or unavailable: the cache lasts for this page view */
    }
  }, 300);
}
/** The account is known: read what it saved; what another account (or an older build) saved is dropped. */
export function cacheFor(who: string): void {
  if (owner === who) return;
  // another account in the same page: what was cached for the last one goes
  if (owner) for (const k of [...store.keys()]) if (isPersistKey(k)) store.delete(k);
  owner = who;
  try {
    const raw = localStorage.getItem(SWR_STORAGE_KEY);
    const mine = parsePersisted(raw, who);
    for (const [k, v] of mine) store.set(k, v);
    if (raw !== null && !mine.length) localStorage.removeItem(SWR_STORAGE_KEY);
  } catch {
    /* storage unavailable */
  }
}
onAccountKnown((m) => {
  if (m.auth && m.shared) {
    clearTimeout(timer);
    store.clear();
    owner = null;
  } else cacheFor(cacheOwner(m));
});

export const swrConfig: SWRConfiguration = {
  provider: () => swrCache as Map<string, never>,
  revalidateOnFocus: true,
  revalidateOnReconnect: true,
  dedupingInterval: 2000,
  shouldRetryOnError: true,
  errorRetryCount: 3,
};

/** The node list (cluster nodes then network sources): cached, shared and revalidated in the background. */
export function useNodes() {
  const viewAs = viewAsParam(useViewAs());
  const r = useSWR<NodeInfo[]>(nodesKey(viewAs), fetchNodesBackground, { refreshInterval: NODES_REFRESH_MS });
  const retry = useCallback(() => {
    void fetchNodes(false).then((data) => r.mutate(data, { revalidate: false }), () => r.mutate());
  }, [r.mutate]);
  return { nodes: r.data, error: r.error as Error | undefined, isLoading: r.isLoading, reload: retry };
}

/** Sidebar folder listing (sub-folders only). Not persisted; revalidates on focus. */
export const dirsOf = (entries: Entry[]) => entries.filter((e) => e.type === "dir" || (e.type === "symlink" && e.linkDir)).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
export const listKey = (node: string, path: string, viewAs: string | null = viewAsParam()) => (viewAs ? (["dirs", node, path, viewAs] as const) : (["dirs", node, path] as const));
export const mountsKey = (node: string, viewAs: string | null = viewAsParam()) => (viewAs ? (["mounts", node, viewAs] as const) : (["mounts", node] as const));
export const listFetcher = ([, node, path]: readonly [string, string, string, ...string[]]) => api.list(node, path, false).then((x) => ({ dirs: dirsOf(x.entries), truncated: x.truncated }));
export const mountsFetcher = ([, node]: readonly [string, string, ...string[]]) => api.mounts(node).then((x) => x.mounts as Mount[]);
/** Stored folder sizes of one expanded folder's children: one request per expansion, not refetched on focus. */
export const duKey = (node: string, path: string, viewAs: string | null = viewAsParam()) => (viewAs ? (["du", node, path, viewAs] as const) : (["du", node, path] as const));
export const duFetcher = ([, node, path]: readonly [string, string, string, ...string[]]) => api.duCached(node, path);
