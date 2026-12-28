import type { Entry } from "./api";
import { t } from "./i18n/index.ts";

export interface DownloadRef {
  node: string;
  path: string;
  name: string;
  type: Entry["type"];
  /** a folder, or a link to one */
  dir: boolean;
}

export interface DownloadGroup<T extends DownloadRef = DownloadRef> {
  node: string;
  dir: string;
  names: string[];
  /** a lone regular file (or symlink to a regular file) downloads directly; folders and multi-item selections download as a zip */
  single?: T;
}

export interface DownloadConfirm {
  title: string;
  message: string;
  action: string;
}

const dirOf = (p: string) => p.replace(/\/[^/]+\/?$/, "") || "/";

/** True for a macOS application bundle or `.app` file (case-insensitive, non-empty stem). */
export const isAppName = (name: string): boolean => /[^/]\.app$/i.test(name.replace(/\/+$/, ""));

/** True when the entry can be streamed directly from `/api/fs/download` without zipping. */
export const isSingleFileRef = (ref: Pick<DownloadRef, "type" | "dir">): boolean =>
  ref.type === "file" || (ref.type === "symlink" && !ref.dir);

/** Items grouped by node and parent folder: the archive and zip endpoints take direct children of one folder. */
export function groupDownloadRefs<T extends DownloadRef>(refs: T[]): DownloadGroup<T>[] {
  const m = new Map<string, DownloadGroup<T>>();
  for (const r of refs) {
    const dir = dirOf(r.path);
    const k = r.node + "\0" + dir;
    const g = m.get(k) ?? { node: r.node, dir, names: [] };
    g.names.push(r.name);
    m.set(k, g);
  }
  for (const g of m.values()) {
    if (g.names.length === 1) {
      const r = refs.find((x) => x.node === g.node && dirOf(x.path) === g.dir && x.name === g.names[0])!;
      if (isSingleFileRef(r)) g.single = r;
    }
  }
  return [...m.values()];
}

/** Label for the context-menu download item. */
export function downloadMenuLabel(refs: Pick<DownloadRef, "name" | "type" | "dir">[]): string {
  if (refs.length === 1) {
    const one = refs[0]!;
    if (isSingleFileRef(one) || isAppName(one.name)) return t("dl.menu.download");
  }
  return t("dl.menu.zip");
}

/** Confirmation prompt when a download includes one or more `.app` items, or null when no confirmation is needed. */
export function downloadConfirmPrompt(refs: Pick<DownloadRef, "name" | "type" | "dir">[]): DownloadConfirm | null {
  const apps = refs.filter((r) => isAppName(r.name));
  if (apps.length === 0) return null;
  if (refs.length === 1) {
    const one = apps[0]!;
    if (one.dir) {
      return {
        title: t("dl.confirm.titleOne"),
        message: t("dl.confirm.bundleMsg", { name: one.name }),
        action: t("dl.menu.download"),
      };
    }
    return {
      title: t("dl.confirm.titleOne"),
      message: t("dl.confirm.singleMsg", { name: one.name }),
      action: t("dl.menu.download"),
    };
  }
  const names = apps.length <= 3 ? apps.map((a) => `"${a.name}"`).join(", ") : t("dl.confirm.manyApps", { count: apps.length });
  return {
    title: apps.length === 1 ? t("dl.confirm.titleOne") : t("dl.confirm.titleMany"),
    message: t("dl.confirm.selectionMsg", { names, count: refs.length }),
    action: t("dl.menu.download"),
  };
}
