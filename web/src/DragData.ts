export const DRAG_MIME = "application/x-filedeck";
export interface DragPayload {
  node: string;
  paths: string[];
}
/** `fromFrozen`: the drag starts in a read-only node, so it can only copy (a move would remove from it). */
export function setDrag(e: React.DragEvent, p: DragPayload, fromFrozen = false) {
  e.dataTransfer.setData(DRAG_MIME, JSON.stringify(p));
  e.dataTransfer.effectAllowed = fromFrozen ? "copy" : "copyMove";
}
export function getDrag(e: React.DragEvent): DragPayload | null {
  const raw = e.dataTransfer.getData(DRAG_MIME);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as DragPayload;
  } catch {
    return null;
  }
}
export const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");
// A panel dragged between browser windows (see windowTabs.ts): the type and its readers live beside the file-drag ones.
export { TAB_MIME, isTabDrag, readTab, writeTab, type TabPayload } from "./windowTabs";
