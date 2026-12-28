import { decodeState, leaves } from "./urlState.ts";
import { t as tr } from "./i18n/index.ts";

/** Pure helpers for the address bar: URI formatting, parsing pasted forms and fuzzy matching. */

export interface Where {
  node: string;
  path: string;
}
export type Parsed = { node: string; path: string; select?: string } | { error: string };

/** A selectable root in the address bar. Mounts are concrete roots below a node. */
export interface AddressBase extends Where {
  label: string;
  kind: "node" | "source" | "mount";
}

export const fmtAddr = (node: string, path: string) => `${node}:${path}`;

/** Whether `path` is `root` or below it (`/` holds every path). Both are expected normalised (`normPath`). */
export const within = (path: string, root: string) => root === "/" || path === root || path.startsWith(root.endsWith("/") ? root : root + "/");

/** Pick the deepest known base that contains a location, falling back to the node root. */
export function addressBase(node: string, path: string, bases: AddressBase[]): AddressBase {
  const candidates = bases.filter((b) => b.node === node && within(path, b.path));
  return candidates.sort((a, b) => b.path.length - a.path.length)[0] ?? { node, path: "/", label: node, kind: "node" };
}

/** Display the portion of a path after its selected base. Root paths retain their leading slash. */
export function baseRemainder(base: Where, path: string): string {
  if (base.path === "/") return path;
  if (path === base.path) return "";
  return path.slice(base.path.length).replace(/^\/+/, "");
}

/** Resolve the address bar's remaining path against its selected base. */
export function resolveBasePath(base: Where, remainder: string): string {
  const text = remainder.trim();
  if (base.path === "/") return normPath(text || "/");
  return normPath(`${base.path}/${text.replace(/^\/+/, "")}`);
}

/** Resolve `.`, `..` and repeated slashes; relative paths start from `base`. Always absolute, no trailing slash (except "/"). */
export function normPath(p: string, base = "/"): string {
  const parts = (p.startsWith("/") ? p : base + "/" + p).split("/");
  const out: string[] = [];
  for (const s of parts) {
    if (!s || s === ".") continue;
    if (s === "..") out.pop();
    else out.push(s);
  }
  return "/" + out.join("/");
}

const findNode = (name: string, nodes: string[]) => nodes.find((n) => n === name) ?? nodes.find((n) => n.toLowerCase() === name.toLowerCase());
const NODE_FORM = /^([^/:\s][^/:]*):(.*)$/;

/**
 * Accepts `node:/path`, `/path` (current node), a bare name (a node, else a folder under the current one) and a
 * full app URL with the active panel location and its selection.
 */
export function parseAddress(text: string, cur: Where, nodes: string[]): Parsed {
  const t = text.trim();
  if (!t) return { error: tr("addr.err.empty") };
  if (/^https?:\/\//i.test(t)) {
    try {
      const { pathname, search } = new URL(t);
      const st = decodeState(search, pathname);
      const l = st && leaves(st.tree).find((x) => x.id === st.active);
      if (!l || l.view) return { error: tr("addr.err.noPanelLocation") };
      return { node: l.node, path: normPath(l.path), ...(l.sel ? { select: l.sel } : {}) };
    } catch {
      return { error: tr("addr.err.invalidLink") };
    }
  }
  const m = NODE_FORM.exec(t);
  if (m) {
    const name = m[1]!;
    const node = nodes.length ? findNode(name, nodes) : name;
    if (!node) return { error: tr("addr.err.unknownNode", { name }) };
    return { node, path: normPath(m[2] || "/") };
  }
  if (t.startsWith("/")) return { node: cur.node, path: normPath(t) };
  const bare = findNode(t, nodes);
  if (bare && !t.includes("/")) return { node: bare, path: "/" };
  return { node: cur.node, path: normPath(t, cur.path) };
}

/** What a half-typed address asks for: which folder to list and the name fragment being typed. */
export interface Typed {
  /** no `node:` and no `/` yet: the text may be a node name */
  bare: boolean;
  node: string;
  dir: string;
  leaf: string;
}
export function splitTyped(text: string, cur: Where, nodes: string[]): Typed | null {
  const t = text.trimStart();
  if (/^https?:\/\//i.test(t)) return null;
  let node = cur.node;
  let rest: string;
  const m = NODE_FORM.exec(t);
  if (m) {
    const n = nodes.length ? findNode(m[1]!, nodes) : m[1]!;
    if (!n) return null;
    node = n;
    rest = m[2]!.startsWith("/") ? m[2]! : "/" + m[2]!;
  } else if (t.startsWith("/")) rest = t;
  else rest = cur.path.replace(/\/$/, "") + "/" + t;
  const i = rest.lastIndexOf("/");
  const tail = rest.slice(i + 1);
  if (tail === "." || tail === "..") return { bare: false, node, dir: normPath(rest), leaf: "" };
  return { bare: !m && !t.startsWith("/") && !t.includes("/"), node, dir: normPath(rest.slice(0, i + 1)), leaf: tail };
}

/** Fuzzy score of `q` against `s` (higher is better, -1 no match): prefix, then substring, then subsequence. */
export function fuzzy(q: string, s: string): number {
  if (!q) return 0;
  const a = q.toLowerCase();
  const b = s.toLowerCase();
  if (b.startsWith(a)) return 1000 - (b.length - a.length);
  const at = b.indexOf(a);
  if (at >= 0) return 500 - at;
  let j = 0;
  let gaps = 0;
  let last = -1;
  for (const ch of a) {
    j = b.indexOf(ch, j);
    if (j < 0) return -1;
    if (last >= 0 && j > last + 1) gaps++;
    last = j++;
  }
  return 100 - gaps;
}

/** The URI a suggestion inserts: `node:/dir/name` with a trailing slash for folders. */
export const itemUri = (node: string, dir: string, name: string, isDir: boolean) => `${node}:${dir === "/" ? "" : dir}/${name}${isDir ? "/" : ""}`;

/**
 * True when the breadcrumb segments are wider than the box that holds them. The widths are fractional CSS pixels
 * (from getBoundingClientRect). `scrollWidth` and `clientWidth` are whole numbers, and each browser engine rounds
 * them in its own way: a path that is about one pixel too wide can pass a whole-number test in one engine, and then
 * the path does not fold and its last control is cut.
 */
export const crumbsOverflow = (contentWidth: number, boxWidth: number): boolean => contentWidth - boxWidth > 0.05;
