import { Message } from "./Message";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, parent, type Entry } from "./api";
import { useNodes } from "./data";
import { Modal } from "./ArchiveDialog";
import type { SelRef } from "./Selection";
import { validTransferDestination } from "./transferPaths";
import * as Ic from "lucide-react";
import { Dropdown } from "./Dropdown";
import { canGoUp, homeOf } from "./nodeHome";

export type TransferKind = "copy" | "move";

export function TransferDestination({ kind, items, initialNode, initialPath, onChoose, onClose }: {
  kind: TransferKind;
  items: SelRef[];
  initialNode: string;
  initialPath: string;
  onChoose: (node: string, dir: string) => void;
  onClose: () => void;
}) {
  const [node, setNode] = useState(initialNode);
  const [dir, setDir] = useState(initialPath);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const { nodes: found, error: nodesError } = useNodes();
  const nodes = found ?? [];
  useEffect(() => {
    if (!found || found.some((n) => n.name === initialNode && n.online)) return;
    const first = found.find((n) => n.online);
    if (first) (setNode(first.name), setDir(homeOf(first)));
  }, [found, initialNode]);
  useEffect(() => {
    if (nodesError) setError(nodesError.message);
  }, [nodesError]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    api.list(node, dir, false, controller.signal).then(({ entries: found }) => {
      setEntries(found.filter((entry) => entry.type === "dir" || !!entry.linkDir).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })));
      setLoading(false);
    }, (e: Error) => {
      if (controller.signal.aborted) return;
      setEntries([]);
      setError(e.message);
      setLoading(false);
    });
    return () => controller.abort();
  }, [node, dir]);

  // Choosing a folder (or node) replaces the buttons the user was on. Keep focus inside the list once the new folders arrive.
  const listRef = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  useLayoutEffect(() => {
    if (loading || !navigated.current) return;
    navigated.current = false;
    const list = listRef.current;
    const active = document.activeElement;
    const stale = !active || active === document.body || (active as HTMLButtonElement).disabled || !!list?.contains(active);
    if (list && stale) (list.querySelector<HTMLElement>("button") ?? list).focus({ preventScroll: true });
  }, [loading, entries]);
  const goDir = (next: string) => { navigated.current = true; setDir(next); };
  const valid = validTransferDestination(items, node, dir);
  const label = kind === "copy" ? "Copy to folder" : "Move to folder";
  return (
    <Modal title={label} onClose={onClose} wide>
      <label>
        Destination node
        <Dropdown autoFocus label="Destination node" value={node} onChange={(v) => { navigated.current = false; setNode(v); setDir(homeOf(nodes.find((n) => n.name === v))); }} options={nodes.map((n) => ({ value: n.name, label: n.name + (n.online ? "" : " (offline)"), disabled: !n.online }))} />
      </label>
      <div className="transfer-destination-path">
        <span>Destination folder: <strong>{node}:{dir}</strong></span>
        <button type="button" aria-label="Up one destination folder" disabled={!canGoUp(nodes.find((n) => n.name === node), dir)} onClick={() => goDir(parent(dir))}><Ic.ArrowUp /> Up</button>
      </div>
      {error && <Message kind="error">{error}</Message>}
      {loading && <p role="status">Loading folders...</p>}
      {/* stays mounted while loading, so the button that was pressed keeps focus until the new folders replace it */}
      <div ref={listRef} tabIndex={-1} className="transfer-destination-list" role="group" aria-label="Folders in destination" aria-busy={loading} style={loading && !entries.length ? { display: "none" } : undefined}>
        {entries.map((entry) => <button key={entry.path} type="button" onClick={() => !loading && goDir(entry.path)}><Ic.Folder /> {entry.name}</button>)}
        {!loading && !entries.length && !error && <p className="muted">No subfolders</p>}
      </div>
      {!valid && <Message kind="error">A folder cannot be copied or moved into itself or a folder inside it.</Message>}
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> Cancel</button>
        <button type="button" className={kind === "move" ? "danger" : undefined} disabled={loading || !!error || !valid} onClick={() => { onChoose(node, dir); onClose(); }}>
          {kind === "copy" ? <Ic.Copy /> : <Ic.FolderInput />} {kind === "copy" ? "Copy here" : "Move here"}
        </button>
      </div>
    </Modal>
  );
}
