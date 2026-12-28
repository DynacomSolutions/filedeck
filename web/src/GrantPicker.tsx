import { Message } from "./Message";
import { useEffect, useId, useState } from "react";
import * as Ic from "lucide-react";
import { isComposing } from "./ime";
import { Modal } from "./ArchiveDialog";
import { api, type Entry } from "./api";
import { useI18n } from "./i18n";
import "./archive.css";
import "./accounts.css";

const parent = (p: string) => (p === "/" ? "/" : p.replace(/\/[^/]*\/?$/, "") || "/");
const join = (dir: string, name: string) => (dir.endsWith("/") ? dir : dir + "/") + name;
const isDir = (e: Entry) => e.type === "dir" || (e.type === "symlink" && e.linkDir === true);

/**
 * Picks a folder on one machine for a virtual account's grant. It lists folders as the administrator (`api.list`); a folder the
 * administrator cannot list shows the listing's error and keeps the path, which can be typed and added all the same: the hub checks the
 * form of the path, not that it exists.
 */
export function GrantPicker({ node, onPick, onClose }: { node: string; onPick: (path: string) => void; onClose: () => void }) {
  const { t } = useI18n();
  const [path, setPath] = useState("/");
  /** the folder to list; `n` lists it again when the same path is asked for twice */
  const [at, setAt] = useState({ dir: "/", n: 0 });
  /** its sub-folders, or the listing's error; undefined while loading */
  const [result, setResult] = useState<{ dirs?: string[]; err?: string }>({});
  const fieldId = useId();
  const noteId = useId();
  useEffect(() => {
    const ac = new AbortController();
    setResult({});
    api.list(node, at.dir, false, ac.signal).then(
      (r) => setResult({ dirs: r.entries.filter(isDir).map((e) => e.name).sort((a, b) => a.localeCompare(b)) }),
      (e: Error) => {
        if (!ac.signal.aborted) setResult({ err: e.message || t("grant.listFailed") });
      },
    );
    return () => ac.abort();
  }, [node, at, t]);
  /** Lists `dir`; the typed path stays as it is unless `show` puts `dir` in the field. */
  const list = (dir: string, show: boolean) => {
    if (show) setPath(dir);
    setAt((a) => ({ dir, n: a.n + 1 }));
  };
  const typed = path.trim();
  return (
    <Modal title={t("grant.title")} onClose={onClose} wide describedBy={noteId}>
      <p id={noteId} className="pad0 acc-note">
        {t("grant.noteBefore")}<bdi>{node}</bdi>{t("grant.noteAfter")}
      </p>
      <div className="acc-pick-path">
        <label htmlFor={fieldId}>{t("grant.folderPath")}</label>
        <div className="acc-pick-row">
          <input
            id={fieldId}
            value={path}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposing(e)) {
                e.preventDefault();
                if (typed.startsWith("/")) list(typed, false);
              }
            }}
          />
          <button type="button" disabled={!typed.startsWith("/")} onClick={() => list(typed, false)}><Ic.FolderSearch aria-hidden="true" /> {t("grant.list")}</button>
        </div>
      </div>
      <div className="acc-pick-list" role="region" aria-label={t("grant.foldersAria")} aria-busy={!result.dirs && !result.err} tabIndex={0}>
        <div className="acc-pick-at muted">{t("grant.inDir")}<bdi>{at.dir}</bdi></div>
        {result.err && <Message kind="error">{result.err}</Message>}
        {!result.dirs && !result.err && <div className="muted acc-pick-empty">{t("common.loading")}</div>}
        <ul>
          {at.dir !== "/" && (
            <li>
              <button type="button" onClick={() => list(parent(at.dir), true)}><Ic.CornerLeftUp aria-hidden="true" /> {t("grant.upOne")}</button>
            </li>
          )}
          {result.dirs?.map((name) => (
            <li key={name}>
              <button type="button" onClick={() => list(join(at.dir, name), true)}><Ic.Folder aria-hidden="true" /> <bdi>{name}</bdi></button>
            </li>
          ))}
        </ul>
        {result.dirs && result.dirs.length === 0 && <div className="muted acc-pick-empty">{t("grant.empty")}</div>}
      </div>
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X aria-hidden="true" /> {t("common.cancel")}</button>
        <button type="submit" disabled={!typed.startsWith("/")} onClick={() => typed.startsWith("/") && onPick(typed)}><Ic.FolderPlus aria-hidden="true" /> {t("grant.title")}</button>
      </div>
    </Modal>
  );
}
