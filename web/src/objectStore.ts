import type { MenuItem } from "./ContextMenu";
import type { Entry, NodeInfo } from "./api";

/** The source type the hub gives an object store (S3 API, many buckets, read only). */
export const OBJECT_STORE = "objectstore";

export const isObjectStore = (n: Pick<NodeInfo, "kind" | "type"> | undefined): boolean => n?.kind === "source" && n.type === OBJECT_STORE;

/** The panel may not change this node: an object store, or a source the account may only read. */
export const isFrozen = (n: Pick<NodeInfo, "readOnly" | "kind" | "type"> | undefined): boolean => !!n && (n.readOnly === true || isObjectStore(n));

export const READ_ONLY_TEXT = "This object store is read only";

/** What a read-only panel does with a change it is asked for (a key, a drop): it says so and does nothing. */
export const readOnlyText = (n: Pick<NodeInfo, "kind" | "type"> | undefined) => (isObjectStore(n) ? READ_ONLY_TEXT : "This source is read only for you");

/** Menu entries (by label) that change, copy or move files: hidden on a read-only node. Download, preview, paths, bookmarks and Properties stay. */
const CHANGING = /^(Cut|Copy|Copy to folder|Move to folder|Paste|Rename|Duplicate|Compress|Extract|Edit|Edit in the editor|Edit link target|Move to trash|Delete permanently|New file|New folder|New symbolic link|New|Upload|Upload files|Upload folder|Upload a folder|Open trash|Forget saved password)\b(?!.*\bpath)/;

/** The menu without the entries that change things; separators that end up first, last or doubled go too. */
export function withoutChanges(items: MenuItem[], frozen: boolean): MenuItem[] {
  if (!frozen) return items;
  const kept = items.filter((i) => i === "sep" || !CHANGING.test(i.label));
  const out: MenuItem[] = [];
  for (const i of kept) {
    if (i === "sep" && (out.length === 0 || out[out.length - 1] === "sep")) continue;
    out.push(i);
  }
  while (out[out.length - 1] === "sep") out.pop();
  return out;
}

export interface FolderSummary {
  folders: number;
  files: number;
  /** the summed size of the files; only when the listing is complete */
  bytes: number | null;
}

/**
 * The totals of one folder from its listing. A prefix has no size of its own in S3, so only the files of this level are summed, and the
 * sum is given only when the listing is complete (not cut by a limit, not still arriving). A cut or unfinished listing has counts and no size.
 */
export function folderSummary(entries: Pick<Entry, "type" | "size">[], complete: boolean): FolderSummary {
  let folders = 0;
  let files = 0;
  let bytes = 0;
  for (const e of entries) {
    if (e.type === "dir") folders++;
    else {
      files++;
      bytes += e.size;
    }
  }
  return { folders, files, bytes: complete ? bytes : null };
}
