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
import { useT } from "./i18n";

export type TransferKind = "copy" | "move";

export function TransferDestination({ kind, items, initialNode, initialPath, onChoose, onClose }: {
  kind: TransferKind;
  items: SelRef[];
  initialNode: string;
  initialPath: string;
  onChoose: (node: string, dir: string) => void;
  onClose: () => void;
}) {
  const t = useT();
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
  const label = kind === "copy" ? t("transfer.copyTitle") : t("transfer.moveTitle");
  return (
    <Modal title={label} onClose={onClose} wide>
      <label>
        {t("transfer.destNode")}
        <Dropdown autoFocus label={t("transfer.destNode")} value={node} onChange={(v) => { navigated.current = false; setNode(v); setDir(homeOf(nodes.find((n) => n.name === v))); }} options={nodes.map((n) => ({ value: n.name, label: n.name + (n.online ? "" : t("transfer.offlineSuffix")), disabled: !n.online }))} />
      </label>
      <div className="transfer-destination-path">
        <span>{t("transfer.destFolder")} <strong>{node}:{dir}</strong></span>
        <button type="button" aria-label={t("transfer.upAria")} disabled={!canGoUp(nodes.find((n) => n.name === node), dir)} onClick={() => goDir(parent(dir))}><Ic.ArrowUp /> {t("common.up")}</button>
      </div>
      {error && <Message kind="error">{error}</Message>}
      {loading && <p role="status">{t("transfer.loadingFolders")}</p>}
      {/* stays mounted while loading, so the button that was pressed keeps focus until the new folders replace it */}
      <div ref={listRef} tabIndex={-1} className="transfer-destination-list" role="group" aria-label={t("transfer.foldersAria")} aria-busy={loading} style={loading && !entries.length ? { display: "none" } : undefined}>
        {entries.map((entry) => <button key={entry.path} type="button" onClick={() => !loading && goDir(entry.path)}><Ic.Folder /> {entry.name}</button>)}
        {!loading && !entries.length && !error && <p className="muted">{t("sidebar.noSubfolders")}</p>}
      </div>
      {!valid && <Message kind="error">{t("transfer.invalidSelf")}</Message>}
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> {t("common.cancel")}</button>
        <button type="button" className={kind === "move" ? "danger" : undefined} disabled={loading || !!error || !valid} onClick={() => { onChoose(node, dir); onClose(); }}>
          {kind === "copy" ? <Ic.Copy /> : <Ic.FolderInput />} {kind === "copy" ? t("transfer.copyHere") : t("transfer.moveHere")}
        </button>
      </div>
    </Modal>
  );
}
