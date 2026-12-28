import { Message } from "./Message";
import { useEffect, useRef, useState } from "react";
import { api, fileUrl, passwordState, pdfDecryptedUrl, type Pw } from "./api";
import { PasswordInput, RememberOptions, type LockState } from "./ArchiveDialog";
import { useI18n } from "./i18n";
import * as Ic from "lucide-react";
import "./archive.css";

/**
 * PDF preview. The browser's own viewer renders ordinary PDFs. A PDF that needs a password asks for it here;
 * the password goes to the server (and, by default, into the encrypted vault), which hands the viewer a decrypted
 * copy, so the password itself never reaches the page or the viewer.
 */
export function PdfView({ node, path, name }: { node: string; path: string; name: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<"loading" | "open" | "decrypted" | "locked">("loading");
  const [lock, setLock] = useState<LockState>("required");
  const [draft, setDraft] = useState("");
  const [remember, setRemember] = useState(false);
  const [folder, setFolder] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const current = useRef({ node, path });
  current.current = { node, path };

  const check = (pw?: Pw) => {
    const id = ++seq.current;
    const reqNode = node;
    const reqPath = path;
    const isStale = () => seq.current !== id || current.current.node !== reqNode || current.current.path !== reqPath;
    return api
      .pdfStatus(reqNode, reqPath, pw)
      .then((r) => {
        if (isStale()) return;
        setErr("");
        // encrypted but open (empty user password) renders natively; a password that was needed goes through the server copy
        setState(r.locked ? "locked" : r.encrypted && (r.usedSaved || pw) ? "decrypted" : "open");
      })
      .catch((e: Error) => {
        if (isStale()) return;
        const st = passwordState(e);
        if (!st) {
          // not a PDF qpdf can read (or tools missing): fall back to the plain viewer
          setState("open");
          return;
        }
        setLock(st);
        setErr(st === "incorrect" ? t("pdf.wrongPassword") : "");
        setState("locked");
      });
  };

  useEffect(() => {
    setState("loading");
    setDraft("");
    setErr("");
    setBusy(false);
    setLock("required");
    void check();
    return () => {
      // Invalidate any in-flight status or unlock request for the previous file.
      seq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node, path]);

  if (state === "loading") return <div className="pv-empty muted">{t("common.loading")}</div>;
  // No `sandbox` attribute: Chromium's PDF viewer refuses to load inside a sandboxed frame (the document would show
  // "blocked"). The agent already serves PDFs with `Content-Security-Policy: sandbox`, which keeps the content isolated.
  if (state === "open") return <iframe src={fileUrl(node, path)} title={name} />;
  if (state === "decrypted") return <iframe src={pdfDecryptedUrl(node, path)} title={name} />;
  return (
    <div className="av-lock">
      <b><Ic.Lock /> {t("pdf.lockedTitle")}</b>
      <span className="muted">{t("pdf.lockedHint")}</span>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft) return;
          const idBefore = seq.current;
          setBusy(true);
          void check({ password: draft, remember, folder }).finally(() => {
            if (seq.current === idBefore + 1) setBusy(false);
          });
        }}
      >
        <PasswordInput value={draft} onChange={setDraft} state={lock} targetKind="pdf" targetName={name} errorId={err ? "pdf-pw-err" : undefined} />
        <RememberOptions remember={remember} setRemember={setRemember} folder={folder} setFolder={setFolder} />
        <Message kind="error" id="pdf-pw-err">{err}</Message>
        <button type="submit" disabled={!draft || busy}><Ic.LockOpen /> {t("pdf.unlock")}</button>
      </form>
    </div>
  );
}
