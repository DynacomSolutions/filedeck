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

/**
 * Menu entries (by label) that write into a read-only node or remove from it: Cut, Move, Paste, Rename, Duplicate, Compress, Extract, Edit,
 * Trash, Delete, New and Upload. Copy, Copy to folder, Copy to..., Download, Preview, paths, bookmarks and Properties stay: a copy only reads.
 */
const CHANGING = /^(Cut|Move to folder|Move to|Paste|Rename|Duplicate|Compress|Extract|Edit|Edit in the editor|Edit link target|Move to trash|Trash|Delete permanently|Delete|New file|New folder|New symbolic link|New|Upload|Upload files|Upload folder|Upload a folder|Open trash)\b|^(ตัด|ย้ายไปยังโฟลเดอร์|ย้ายไปยัง|วาง|เปลี่ยนชื่อ|ทำสำเนา|บีบอัด|แตกไฟล์|แก้ไข|ย้ายไปถังขยะ|ถังขยะ|ลบถาวร|ลบ|สร้างไฟล์|ไฟล์ใหม่|สร้างโฟลเดอร์|โฟลเดอร์ใหม่|ลิงก์สัญลักษณ์ใหม่|สร้างใหม่|อัปโหลด|เปิดถังขยะ)/;

/** The menu without the entries that change things; separators that end up first, last or doubled go too. */
export function withoutChanges(items: MenuItem[], frozen: boolean): MenuItem[] {
  if (!frozen) return items;
  const kept = items.filter((i) => i === "sep" || (!i.mutates && !CHANGING.test(i.label)));
  const out: MenuItem[] = [];
  for (const i of kept) {
    if (i === "sep" && (out.length === 0 || out[out.length - 1] === "sep")) continue;
    out.push(i);
  }
  while (out[out.length - 1] === "sep") out.pop();
  return out;
}

/** A drag copies when Ctrl or Alt is held, and always when it starts in a read-only node (a move would remove from it). */
export const dragCopies = (ctrl: boolean, alt: boolean, fromFrozen: boolean): boolean => ctrl || alt || fromFrozen;

/** The selection bar's actions on a read-only node: Copy and Download stay; Cut and Trash go. */
export const selectionActions = <T extends { id: string }>(actions: T[], frozen: boolean): T[] => (frozen ? actions.filter((a) => a.id === "copy" || a.id === "download") : actions);

/** A hub job as far as this module cares: what it takes from and what it writes into. */
export interface OpShape {
  op: string;
  items?: { node: string }[];
  dst?: { node: string };
}
/**
 * Whether a job writes into a read-only node or removes from it. A copy out of one is a read and is allowed; a copy into one, a move
 * (it removes the source), a trash and a delete are not.
 */
export function opChangesFrozen(spec: OpShape, frozenNode: (node: string) => boolean): boolean {
  const into = !!spec.dst && frozenNode(spec.dst.node);
  const from = !!spec.items?.some((i) => frozenNode(i.node));
  switch (spec.op) {
    case "copy":
      return into;
    case "move":
      return into || from;
    case "trash":
    case "delete":
      return from;
    default:
      return false;
  }
}

/**
 * Keys that write into a node or remove from it: Alt+N (new file), Alt+U (upload), Ctrl+X (cut), Ctrl+V (paste), F2 (rename),
 * F4 (edit), F6 (move), F7 (new folder) and Delete. Ctrl+C and F5 (copy) are not among them.
 */
export function keyChanges(key: string, mod: boolean, alt: boolean, shift: boolean): boolean {
  const k = key.toLowerCase();
  if (key.length === 1) return (alt && !mod && !shift && (k === "n" || k === "u")) || (mod && (k === "x" || k === "v"));
  return key === "F2" || key === "F4" || key === "F6" || key === "F7" || key === "Delete";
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
