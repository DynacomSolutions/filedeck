import { Message } from "./Message";
import { useId, useState } from "react";
import { isComposing } from "./ime";
import { Modal } from "./ArchiveDialog";
import * as Ic from "lucide-react";

/** Ask for a single name (new file/folder, duplicate target...). `onSubmit` throws to show an error. */
export function NameDialog({ title, label, initial = "", action, allowSlash, onSubmit, onClose }: { title: string; label: string; initial?: string; action: string; allowSlash?: boolean; onSubmit: (name: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(initial);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const errorId = useId();
  const go = async () => {
    const v = name.trim();
    if (allowSlash ? !v.startsWith("/") : !v || v.includes("/") || v === "." || v === "..") return setErr(allowSlash ? "Enter an absolute path starting with /" : "Enter a plain name without slashes");
    setBusy(true);
    try {
      await onSubmit(v);
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose}>
      <label>
        {label}
        <input autoFocus value={name} aria-invalid={!!err || undefined} aria-describedby={err ? errorId : undefined} onChange={(e) => (setName(e.target.value), setErr(""))} onFocus={(e) => e.currentTarget.select()} />
      </label>
      {err && <Message kind="error" id={errorId}>{err}</Message>}
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> Cancel</button>
        <button type="submit" disabled={busy} onClick={() => void go()}><Ic.Check /> {action}</button>
      </div>
    </Modal>
  );
}

/** Create a symbolic link (name + target) or, with `existing`, retarget one. `onSubmit` throws to show an error. */
export function LinkDialog({ existing, onSubmit, onClose }: { existing?: { name: string; target: string }; onSubmit: (name: string, target: string) => Promise<void>; onClose: () => void }) {
  const [name, setName] = useState(existing?.name ?? "");
  const [target, setTarget] = useState(existing?.target ?? "");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const errorId = useId();
  const [errorField, setErrorField] = useState<"name" | "target">("name");
  const go = async () => {
    const n = name.trim();
    if (!n || n.includes("/") || n === "." || n === "..") return (setErrorField("name"), setErr("Enter a plain link name without slashes"));
    if (!target) return (setErrorField("target"), setErr("Enter where the link points"));
    setBusy(true);
    try {
      await onSubmit(n, target);
      onClose();
    } catch (e) {
      setErrorField("target");
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={existing ? "Edit link target" : "New symbolic link"} onClose={onClose}>
      <label>
        Link name
        <input autoFocus={!existing} value={name} readOnly={!!existing} aria-invalid={!!err && errorField === "name" || undefined} aria-describedby={err && errorField === "name" ? errorId : undefined} onChange={(e) => (setName(e.target.value), setErr(""))} />
      </label>
      <label>
        Points to (relative to the link's folder, or an absolute path)
        <input autoFocus={!!existing} value={target} aria-invalid={!!err && errorField === "target" || undefined} aria-describedby={err && errorField === "target" ? errorId : undefined} onChange={(e) => (setTarget(e.target.value), setErr(""))} onKeyDown={(e) => !isComposing(e) && e.key === "Enter" && void go()} />
      </label>
      {err && <Message kind="error" id={errorId}>{err}</Message>}
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> Cancel</button>
        <button type="submit" disabled={busy} onClick={() => void go()}>{existing ? <Ic.Save /> : <Ic.Plus />} {existing ? "Save" : "Create"}</button>
      </div>
    </Modal>
  );
}

export function ConfirmDialog({ title, message, action, danger, onConfirm, onClose }: { title: string; message: string; action: string; danger?: boolean; onConfirm: () => void; onClose: () => void }) {
  const messageId = useId();
  return (
    <Modal title={title} onClose={onClose} describedBy={messageId}>
      <p id={messageId} className="pad0">{message}</p>
      <div className="modal-actions">
        <button type="button" autoFocus onClick={onClose}><Ic.X /> Cancel</button>
        <button
          type="submit"
          className={danger ? "danger" : undefined}
          onClick={() => {
            onClose();
            onConfirm();
          }}
        >
          {danger ? <Ic.Trash2 /> : <Ic.Check />} {action}
        </button>
      </div>
    </Modal>
  );
}
