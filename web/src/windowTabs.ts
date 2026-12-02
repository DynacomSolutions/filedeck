// Moving panels between browser windows. Pure helpers plus a small message channel; no React, so the node tests can exercise it.
// A FileDeck "tab" is a panel (a leaf of the layout tree): the drag handle of a panel carries it, a window drops it into its own layout.
import { decodeState, encodeState, type Leaf } from "./urlState.ts";

/** Custom drag type for a panel that may cross to another FileDeck window. */
export const TAB_MIME = "application/x-filedeck-tab";
/** BroadcastChannel name (also the localStorage key stem of the fallback). */
export const TAB_CHANNEL = "filedeck-window-tabs";

export interface TabPayload {
  /** the window the drag started in */
  windowId: string;
  /** the panel in that window */
  panelId: string;
  /** unique for this drag; the handshake names it */
  tabId: string;
  /** the panel's whole state, as the address would hold it */
  tabSnapshot: Leaf;
}

export type TabMessage = { type: "tab-transferred"; tabId: string; sourceWindowId: string; targetWindowId: string };

export const newWindowId = (): string => `w${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
/** This browser window (one page load). */
export const WINDOW_ID = newWindowId();

interface DT {
  types: readonly string[] | DOMStringList;
  getData(type: string): string;
  setData(type: string, data: string): void;
}
const hasType = (dt: Pick<DT, "types">, t: string) => Array.from(dt.types as ArrayLike<string>).includes(t);

/** Validate a leaf from another window by running it through the address format: whatever the URL could not hold is dropped. */
export function sanitizeLeaf(raw: unknown): Leaf | null {
  try {
    if (!raw || typeof raw !== "object" || (raw as Leaf).kind !== "leaf") return null;
    const leaf = raw as Leaf;
    const back = decodeState(encodeState({ tree: leaf, active: leaf.id }));
    return back && back.tree.kind === "leaf" ? back.tree : null;
  } catch {
    return null;
  }
}

const parsePayload = (raw: string): TabPayload | null => {
  try {
    const o = JSON.parse(raw) as Partial<TabPayload>;
    if (!o || typeof o.windowId !== "string" || typeof o.panelId !== "string" || typeof o.tabId !== "string") return null;
    const tabSnapshot = sanitizeLeaf(o.tabSnapshot);
    return tabSnapshot ? { windowId: o.windowId, panelId: o.panelId, tabId: o.tabId, tabSnapshot } : null;
  } catch {
    return null;
  }
};

/**
 * Put the panel on the drag. Only the custom type is written: a `text/plain` twin would be typed into any text field the panel is dropped on,
 * and Chromium and Firefox both carry custom types between their own windows.
 */
export function writeTab(dt: Pick<DT, "setData">, p: TabPayload): void {
  dt.setData(TAB_MIME, JSON.stringify(p));
}

/** Types are readable during dragover, data only on drop: a drop target uses this to decide whether to show an indicator. */
export const isTabDrag = (dt: Pick<DT, "types">): boolean => hasType(dt, TAB_MIME);

/** The panel being dropped (drop event only). */
export function readTab(dt: Pick<DT, "getData">): TabPayload | null {
  const raw = dt.getData(TAB_MIME);
  return raw ? parsePayload(raw) : null;
}

/** The address of a window that shows only this panel: the same `?s=` state the app writes, so the URL alone reproduces the view. */
export function tearOffUrl(leaf: Leaf, path = "/"): string {
  return path + encodeState({ tree: leaf, active: leaf.id });
}

export interface Bounds {
  innerWidth: number;
  innerHeight: number;
  screenX: number;
  screenY: number;
  outerWidth: number;
  outerHeight: number;
}
export interface Point {
  clientX: number;
  clientY: number;
  screenX: number;
  screenY: number;
}

/**
 * Where a drag ended. Some browsers report 0,0 for every coordinate on `dragend`: then the last position seen on a `drag` event is used.
 * Null when neither is known.
 */
export function dragEndPoint(end: Point, last: Point | null): Point | null {
  const zero = end.clientX === 0 && end.clientY === 0 && end.screenX === 0 && end.screenY === 0;
  if (!zero) return end;
  return last && !(last.clientX === 0 && last.clientY === 0 && last.screenX === 0 && last.screenY === 0) ? last : null;
}

/** The pointer was released outside this browser window: outside its viewport, or outside its screen rectangle. */
export function releasedOutside(p: Point, w: Bounds): boolean {
  if (p.clientX < 0 || p.clientY < 0 || p.clientX > w.innerWidth || p.clientY > w.innerHeight) return true;
  return p.screenX < w.screenX || p.screenY < w.screenY || p.screenX > w.screenX + w.outerWidth || p.screenY > w.screenY + w.outerHeight;
}

export const POPUP_W = 1120;
export const POPUP_H = 760;
/** `window.open` features for a window near the drop point (its top-left a little up and left of the pointer, never off-screen). */
export function popupFeatures(at?: { screenX: number; screenY: number }): string {
  const base = `popup=yes,width=${POPUP_W},height=${POPUP_H}`;
  if (!at) return base;
  return `${base},left=${Math.max(0, Math.round(at.screenX - 80))},top=${Math.max(0, Math.round(at.screenY - 24))}`;
}

/** Drags this window started and has not heard back about: the source forgets a panel only when a target window confirms it. */
export class PendingTabs {
  private m = new Map<string, { panelId: string; at: number }>();
  private n = 0;
  constructor(private windowId: string, private ttl = 60_000, private now: () => number = Date.now) {}
  add(panelId: string): string {
    const t = this.now();
    for (const [k, v] of this.m) if (t - v.at > this.ttl) this.m.delete(k);
    const tabId = `${this.windowId}.${panelId}.${++this.n}`;
    this.m.set(tabId, { panelId, at: t });
    return tabId;
  }
  /** The panel for a confirmed transfer; null for a drag this window did not start (or one it forgot). Taking it twice gives null. */
  take(tabId: string): string | null {
    const v = this.m.get(tabId);
    if (!v) return null;
    this.m.delete(tabId);
    return v.panelId;
  }
  /** A drag that ended on nothing: forget it at once. */
  drop(tabId: string): void {
    this.m.delete(tabId);
  }
}

/**
 * The message a window gets about a transfer: when it names this window as the source, the panel to remove. Pure, so the handshake is
 * testable without a browser.
 */
export function sourceRemoval(msg: unknown, windowId: string, pending: PendingTabs): string | null {
  const m = msg as Partial<TabMessage> | null;
  if (!m || m.type !== "tab-transferred" || m.sourceWindowId !== windowId || typeof m.tabId !== "string") return null;
  return pending.take(m.tabId);
}

export interface TabChannel {
  announce(msg: TabMessage): void;
  subscribe(fn: (msg: TabMessage) => void): () => void;
  close(): void;
}

interface StorageLike {
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}
interface Env {
  BroadcastChannel?: typeof BroadcastChannel;
  localStorage?: StorageLike;
  addEventListener(type: "storage", fn: (e: { key: string | null; newValue: string | null }) => void): void;
  removeEventListener(type: "storage", fn: (e: { key: string | null; newValue: string | null }) => void): void;
}

const isMsg = (x: unknown): x is TabMessage => !!x && typeof x === "object" && (x as TabMessage).type === "tab-transferred";

/**
 * A channel to the other FileDeck windows: BroadcastChannel, or (where a browser has none) a localStorage write that the other windows
 * hear as a `storage` event. A window never hears its own messages in either route.
 */
export function openTabChannel(env: Env = globalThis as unknown as Env): TabChannel {
  const subs = new Set<(m: TabMessage) => void>();
  const deliver = (m: unknown) => {
    if (isMsg(m)) subs.forEach((f) => f(m));
  };
  if (env.BroadcastChannel) {
    const bc = new env.BroadcastChannel(TAB_CHANNEL);
    bc.onmessage = (e) => deliver(e.data);
    return {
      announce: (m) => bc.postMessage(m),
      subscribe: (fn) => (subs.add(fn), () => void subs.delete(fn)),
      close: () => bc.close(),
    };
  }
  const key = TAB_CHANNEL;
  const onStorage = (e: { key: string | null; newValue: string | null }) => {
    if (e.key !== key || !e.newValue) return;
    try {
      deliver((JSON.parse(e.newValue) as { m: unknown }).m);
    } catch {
      /* not ours */
    }
  };
  env.addEventListener("storage", onStorage);
  return {
    announce: (m) => {
      try {
        // the value must change for every message, or the event does not fire
        env.localStorage?.setItem(key, JSON.stringify({ m, n: Math.random() }));
        env.localStorage?.removeItem(key);
      } catch {
        /* storage blocked: the source keeps its panel (a copy, not a move) */
      }
    },
    subscribe: (fn) => (subs.add(fn), () => void subs.delete(fn)),
    close: () => env.removeEventListener("storage", onStorage),
  };
}
