import { Message } from "./Message";
import { Tip } from "./Tooltip";
import { useCallback, useEffect, useRef, useState } from "react";
import { DiffEditor, Editor } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import type { editor as MonacoEditor } from "monaco-editor";
import { ConflictError, api, fmtSize, type TextFile } from "./api";
import { gitApi } from "./git";
import { selectAllGoesToEditor, selectAllInEditor } from "./editorKeys";
import { languageForPath, modelUri, monacoTheme } from "./monacoSetup";
import { clearDraft, detectEol, eolNotice, getDraft, joinBom, splitBom, syncDraft, type EolInfo, type EolName } from "./editDrafts";
import { ArrowLeftRight } from "lucide-react";
import { useI18n } from "./i18n";
import * as Ic from "lucide-react";

export interface FileRef {
  node: string;
  path: string;
  /** a Git revision to show the file at instead of the file itself (only the left side of a diff; read-only) */
  rev?: string;
}
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

export const OPTS: MonacoEditor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  fontSize: 13,
  tabSize: 2,
  // Tab inserts a tab here, which would otherwise trap keyboard users: say how to get out (Ctrl+M, or the toolbar button).
  ariaLabel: "Editor. Tab inserts a tab. Press Control+M, or use the Tab key button, to let Tab leave the editor.",
};

/**
 * Keyboard users cannot leave Monaco with Tab while it takes the key. This runs Monaco's own "Toggle Tab Key Moves Focus" action
 * (the same as Ctrl+M), and Monaco announces the new mode itself, so the button carries no pressed state that could go stale.
 */
function TabFocusToggle({ editor }: { editor: () => MonacoEditor.ICodeEditor | null | undefined }) {
  const { t } = useI18n();
  return (
    <Tip label={t("ed.tabFocusTip")} shortcut="Ctrl+M">
      <button
        type="button"
        aria-label={t("ed.tabFocusAria")}
        onClick={() => {
          const e = editor();
          if (!e) return;
          e.focus();
          e.trigger("toolbar", "editor.action.toggleTabFocusMode", null);
        }}
      >
        <Ic.ArrowRightToLine /><span className="ed-lbl"> {t("ed.tabKey")}</span>
      </button>
    </Tip>
  );
}

function useCtrlS(save: () => void) {
  const ref = useRef(save);
  ref.current = save;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s"
        && !(e.target as Element | null)?.closest("dialog:modal")) {
        e.preventDefault();
        ref.current();
      }
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, []);
}

function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);
}

export const useTheme = () => {
  const [t, setT] = useState(monacoTheme);
  useEffect(() => {
    const mo = new MutationObserver(() => setT(monacoTheme()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const f = () => setT(monacoTheme());
    mq.addEventListener("change", f);
    return () => {
      mo.disconnect();
      mq.removeEventListener("change", f);
    };
  }, []);
  return t;
};

const eolOf = (m: MonacoEditor.ITextModel | null | undefined): EolName | null => (m ? (m.getEOL() === "\r\n" ? "CRLF" : "LF") : null);

/** Says that a save changes the line endings of a file that mixes them. Always in the page, so a screen reader announces the text when it appears. */
function EolNotice({ text }: { text: string }) {
  return <Message>{text && <span>{text}</span>}</Message>;
}

function Conflict({ onOverwrite, onReload }: { onOverwrite: () => void; onReload: () => void }) {
  const { t } = useI18n();
  return (
    <Message kind="error">
      <span>{t("ed.conflictMsg")}</span>
      <button onClick={onOverwrite}><Ic.Replace /> {t("ed.overwrite")}</button>
      <button onClick={onReload}><Ic.RotateCw /> {t("ed.discardAndReload")}</button>
    </Message>
  );
}

/** Single-file editor with dirty indicator, Ctrl+S and conflict handling. */
export function TextEditor({ file, onClose, onStatus, inline = false, extra }: { file: FileRef; onClose: () => void; onStatus: (m: string) => void; inline?: boolean; extra?: React.ReactNode }) {
  const { t } = useI18n();
  const { node, path } = file;
  const [loaded, setLoaded] = useState<TextFile | null>(null);
  const [text, setText] = useState("");
  /** what the editor widget was last given: it changes only when a file is loaded, never when one is saved, so text typed during a save is not overwritten */
  const [editorValue, setEditorValue] = useState("");
  /** bumped by every load so a reload replaces the widget's text even when the file is unchanged */
  const [epoch, setEpoch] = useState(0);
  const bomRef = useRef(false);
  /** the line endings the file had on disk, until a save makes them one kind; `modelEol` is what the editor's model really writes */
  const [eol, setEol] = useState<EolInfo | null>(null);
  const [modelEol, setModelEol] = useState<EolName | null>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [err, setErr] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const theme = useTheme();
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const dirty = loaded !== null && text !== loaded.content;
  useLeaveGuard(dirty);

  /** `discard` drops any unsaved text kept from an earlier mount of this editor; otherwise it is taken back */
  const load = useCallback(
    (discard: boolean) => {
      setErr("");
      setConflict(null);
      if (discard) clearDraft(node, path);
      api
        .readText(node, path)
        .then((f) => {
          const { bom, text: body } = splitBom(f.content);
          bomRef.current = bom;
          setEol(detectEol(body));
          setModelEol(null);
          setLoaded({ ...f, content: body });
          setEpoch((n) => n + 1);
          const kept = discard ? undefined : getDraft(node, path);
          if (kept) {
            setText(kept.text);
            setEditorValue(kept.text);
            // typed against an older version than the one on disk now: saving needs the usual overwrite decision
            if (kept.etag !== f.etag) setConflict(f.etag);
            onStatusRef.current(t("ed.restoredUnsaved", { name: base(path) }));
          } else {
            setText(body);
            setEditorValue(body);
          }
        })
        .catch((e: Error) => setErr(e.message));
    },
    [node, path],
  );
  useEffect(() => load(false), [load]);
  // Keep the unsaved text where a remount of this editor (layout change, another file, browser history) finds it again.
  useEffect(() => {
    if (loaded) syncDraft(node, path, text, loaded.content, loaded.etag);
  }, [loaded, text, node, path]);

  const save = useCallback(
    async (force = false) => {
      if (!loaded || saving || (!dirty && !force)) return;
      setSaving(true);
      try {
        const etag = force && conflict ? conflict : loaded.etag;
        const sent = text;
        const r = await api.writeText(node, path, joinBom(bomRef.current, sent), etag);
        setLoaded({ ...loaded, content: sent, etag: r.etag, size: r.size, mtime: r.mtime });
        setEol(null);
        setConflict(null);
        setErr("");
        onStatus(t("ed.saved", { name: base(path) }));
      } catch (e) {
        if (e instanceof ConflictError) setConflict(e.etag);
        else setErr((e as Error).message);
      } finally {
        setSaving(false);
      }
    },
    [loaded, saving, dirty, conflict, node, path, text, onStatus],
  );
  useCtrlS(() => void save());

  const close = () => {
    if (dirty && !confirm(t("ed.discardConfirm"))) return;
    clearDraft(node, path);
    onClose();
  };

  return (
    <div
      className={"ed" + (inline ? " inline" : "")}
      role="dialog"
      aria-label={t("ed.editingAria", { name: base(path) })}
      onKeyDown={(e) => {
        // Focus on a toolbar button must not turn Ctrl/Cmd+A into "select the whole page" or a file-list action.
        if (selectAllGoesToEditor(e, e.target as Element) && selectAllInEditor(editorRef.current)) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
    >
      <div className="ed-head" role="group" aria-label={t("ed.toolbarAria")}>
        <b>
          {dirty && <Tip label={t("ed.unsavedChanges")}><span className="dirty-dot" role="img" aria-label={t("ed.unsavedChanges")} /></Tip>}
          <Tip label={`${node}:${path}`}><span>{base(path)}</span></Tip>
        </b>
        <span className="muted">{node}:{path}{loaded ? ` · ${fmtSize(loaded.size)}` : ""}</span>
        <span className="ed-spacer" />
        <Tip label={t("ed.selectAll")} shortcut="Ctrl+A"><button type="button" className="ed-selall" aria-label={t("ed.selectAll")} disabled={!loaded} onClick={() => selectAllInEditor(editorRef.current)}><Ic.TextSelect /><span className="ed-lbl"> {t("ed.selectAll")}</span></button></Tip>
        <TabFocusToggle editor={() => editorRef.current} />
        <Tip label={t("common.save")} shortcut="Ctrl+S"><button aria-label={t("common.save")} onClick={() => void save()} disabled={!dirty || saving}><Ic.Save /><span className="ed-lbl"> {saving ? t("ed.saving") : t("common.save")}</span></button></Tip>
        <Tip label={t("common.close")}><button aria-label={t("common.close")} onClick={close}><Ic.X /><span className="ed-lbl"> {t("common.close")}</span></button></Tip>
        {extra}
      </div>
      {conflict !== null && <Conflict onOverwrite={() => void save(true)} onReload={() => load(true)} />}
      {err && <Message kind="error">{err}</Message>}
      <EolNotice text={eol ? eolNotice(eol, modelEol ?? eol.written) : ""} />
      <div className="ed-body">
        {loaded && (
          <Editor
            key={epoch}
            path={modelUri(node, path)}
            language={languageForPath(path)}
            value={editorValue}
            theme={theme}
            options={{ ...OPTS, ariaLabel: t("ed.ariaLabel") }}
            onChange={(v) => setText(v ?? "")}
            onMount={(e) => {
              editorRef.current = e;
              setModelEol(eolOf(e.getModel()));
              e.focus();
            }}
            loading={<div className="pad muted">{t("ed.loadingEditor")}</div>}
          />
        )}
        {!loaded && !err && <div className="pad muted">{t("common.loading")}</div>}
      </div>
    </div>
  );
}

/**
 * Focus handling of the page-level diff dialog. It is not `useDialogFocus`: that trap would also catch the Tab key Monaco uses to
 * insert a tab. Here Tab only wraps when it reaches the dialog's own controls (Monaco keeps the key while it is taking Tab), and
 * the focus goes back to where it was when the dialog closes.
 */
function OverlayFocus({ root }: { root: React.RefObject<HTMLDivElement | null> }) {
  const opener = useRef<Element | null>(document.activeElement);
  useEffect(() => {
    const el = root.current;
    const wrap = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !el) return;
      const items = Array.from(el.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])")).filter((x) => x.getClientRects().length > 0);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const here = document.activeElement;
      if (e.shiftKey && (here === first || here === el)) (e.preventDefault(), last.focus());
      else if (!e.shiftKey && here === last) (e.preventDefault(), first.focus());
    };
    // bubbling phase on the dialog: Monaco has already used the key if it inserted a tab
    el?.addEventListener("keydown", wrap);
    return () => {
      el?.removeEventListener("keydown", wrap);
      if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus({ preventScroll: true });
    };
  }, [root]);
  return null;
}

/** Two-file diff: left is read-only, right is editable and saveable. */
/** `overlay` places the diff over the panel area (inside <main>) instead of the whole page. */
export function DiffViewer({ left, right, onClose, onStatus, overlay, inPane = false, extra }: { left: FileRef; right: FileRef; onClose: () => void; onStatus: (m: string) => void; overlay?: boolean; inPane?: boolean; extra?: React.ReactNode }) {
  const { t } = useI18n();
  const [l, setL] = useState<TextFile | null>(null);
  const [r, setR] = useState<TextFile | null>(null);
  const [rText, setRText] = useState("");
  /** what the modified side of the widget was last given (see TextEditor: a save must not reset it) */
  const [modValue, setModValue] = useState("");
  const bomRef = useRef(false);
  const [eol, setEol] = useState<EolInfo | null>(null);
  const [modelEol, setModelEol] = useState<EolName | null>(null);
  const rKey = useRef({ node: right.node, path: right.path });
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [err, setErr] = useState("");
  const [conflict, setConflict] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [inline, setInline] = useState(false);
  const ed = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null);
  const theme = useTheme();
  const dirty = r !== null && rText !== r.content;
  useLeaveGuard(dirty);

  // The wrapper would dispose both models before the diff widget lets go of them, which
  // Monaco reports as "TextModel got disposed before DiffEditorWidget model got reset".
  // Keep the models alive across the wrapper's own cleanup, detach them from the widget
  // here, and dispose them only after the widget is gone.
  useEffect(
    () => () => {
      const e = ed.current;
      ed.current = null;
      const models = e ? [e.getOriginalEditor().getModel(), e.getModifiedEditor().getModel()] : [];
      try {
        e?.setModel(null);
      } catch {
        /* widget already disposed */
      }
      setTimeout(() => models.forEach((m) => m?.dispose()), 0);
    },
    [],
  );

  const load = useCallback(
    (discard: boolean) => {
      setErr("");
      setConflict(null);
      if (discard) clearDraft(right.node, right.path);
      Promise.all([left.rev ? gitApi.show(left.node, left.path, left.rev) : api.readText(left.node, left.path), api.readText(right.node, right.path)])
        .then(([a, b]) => {
          const bodyB = splitBom(b.content);
          bomRef.current = bodyB.bom;
          setEol(detectEol(bodyB.text));
          rKey.current = { node: right.node, path: right.path };
          setL({ ...a, content: splitBom(a.content).text });
          setR({ ...b, content: bodyB.text });
          const kept = discard ? undefined : getDraft(right.node, right.path);
          const text = kept ? kept.text : bodyB.text;
          setRText(text);
          setModValue(text);
          // the widget keeps its model across a reload, and the value above may equal the one it was already given
          const model = ed.current?.getModifiedEditor().getModel();
          if (model && model.getValue() !== text) model.setValue(text);
          if (model) setModelEol(eolOf(model));
          if (kept) {
            if (kept.etag !== b.etag) setConflict(b.etag);
            onStatusRef.current(t("ed.restoredUnsaved", { name: base(right.path) }));
          }
        })
        .catch((e: Error) => setErr(e.message));
    },
    [left.node, left.path, left.rev, right.node, right.path],
  );
  useEffect(() => load(false), [load]);
  useEffect(() => {
    if (r) syncDraft(rKey.current.node, rKey.current.path, rText, r.content, r.etag);
  }, [r, rText]);

  const save = useCallback(
    async (force = false) => {
      if (!r || saving || (!dirty && !force)) return;
      const text = ed.current?.getModifiedEditor().getValue() ?? rText;
      setSaving(true);
      try {
        const etag = force && conflict ? conflict : r.etag;
        const res = await api.writeText(right.node, right.path, joinBom(bomRef.current, text), etag);
        setR({ ...r, content: text, etag: res.etag, size: res.size, mtime: res.mtime });
        setEol(null);
        setConflict(null);
        setErr("");
        onStatus(t("ed.saved", { name: base(right.path) }));
      } catch (e) {
        if (e instanceof ConflictError) setConflict(e.etag);
        else setErr((e as Error).message);
      } finally {
        setSaving(false);
      }
    },
    [r, saving, dirty, conflict, right.node, right.path, rText, onStatus],
  );
  useCtrlS(() => void save());

  const close = () => {
    if (dirty && !confirm(t("ed.discardConfirm"))) return;
    clearDraft(rKey.current.node, rKey.current.path);
    onClose();
  };
  const same = l && r && l.content === r.content;
  const root = useRef<HTMLDivElement>(null);

  return (
    <div
      ref={root}
      className={"ed" + (overlay ? " over" : "") + (inPane ? " in-pane" : "")}
      // The page-level diff covers the panels, so it is a modal dialog: Tab stays in it, Escape closes it, focus returns to where it was.
      {...(overlay ? { role: "dialog", "aria-modal": true, tabIndex: -1 } : { role: "region" })}
      aria-label={t("ed.fileDiffAria")}
      onKeyDown={(e) => {
        if (overlay && e.key === "Escape" && !e.defaultPrevented) {
          e.stopPropagation();
          close();
        }
      }}
    >
      {overlay && <OverlayFocus root={root} />}
      <div className="ed-head" role="group" aria-label={t("ed.diffToolbarAria")}>
        <b>{t("ed.diffTitle")}</b>
        <Tip label={left.rev ? t("ed.revOf", { rev: left.rev, node: left.node, path: left.path }) : `${left.node}:${left.path}`}><span className="muted ed-pair">{left.rev ? `${left.rev}:` : ""}{left.node}:{left.path}</span></Tip>
        <ArrowLeftRight className="muted" />
        <span className="muted ed-pair">
          {dirty && <Tip label={t("ed.unsavedChanges")}><span className="dirty-dot" role="img" aria-label={t("ed.unsavedChanges")} /></Tip>}
          {right.node}:{right.path}
        </span>
        {same && <span className="pill">{t("ed.identical")}</span>}
        {left.rev && (l as { absent?: boolean } | null)?.absent && <span className="pill">{t("ed.notInRev", { rev: left.rev })}</span>}
        <span className="ed-spacer" />
        <TabFocusToggle editor={() => ed.current?.getModifiedEditor()} />
        <Tip label={t("ed.toggleDiffLayout")}>
          <button onClick={() => setInline((v) => !v)} aria-pressed={inline}>
            {inline ? <Ic.Columns2 /> : <Ic.Rows2 />} {inline ? t("ed.sideBySide") : t("ed.inline")}
          </button>
        </Tip>
        <Tip label={t("ed.saveRightTip")} shortcut="Ctrl+S"><button aria-label={t("common.save")} onClick={() => void save()} disabled={!dirty || saving}><Ic.Save /> {saving ? t("ed.saving") : t("ed.saveRight")}</button></Tip>
        <Tip label={t("common.close")}><button aria-label={t("common.close")} onClick={close}><Ic.X /><span className="ed-lbl"> {t("common.close")}</span></button></Tip>
        {extra}
      </div>
      {conflict !== null && <Conflict onOverwrite={() => void save(true)} onReload={() => load(true)} />}
      {err && <Message kind="error">{err}</Message>}
      <EolNotice text={eol ? eolNotice(eol, modelEol ?? eol.written) : ""} />
      <div className="ed-body">
        {l && r && (
          <DiffEditor
            originalLanguage={languageForPath(left.path)}
            modifiedLanguage={languageForPath(right.path)}
            originalModelPath={modelUri(left.node, left.path) + "?side=left" + (left.rev ? `&rev=${encodeURIComponent(left.rev)}` : "")}
            modifiedModelPath={modelUri(right.node, right.path) + "?side=right"}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            original={l.content}
            modified={modValue}
            theme={theme}
            options={{ ...OPTS, ariaLabel: t("ed.ariaLabel"), renderSideBySide: !inline, originalEditable: false, readOnly: false, useInlineViewWhenSpaceIsLimited: false }}
            onMount={(e) => {
              ed.current = e;
             
              e.getModifiedEditor().focus();
              setModelEol(eolOf(e.getModifiedEditor().getModel()));
              e.getModifiedEditor().onDidChangeModelContent(() => {
                setRText(e.getModifiedEditor().getValue());
                setModelEol(eolOf(e.getModifiedEditor().getModel()));
              });
            }}
            loading={<div className="pad muted">{t("ed.loadingEditor")}</div>}
          />
        )}
        {!(l && r) && !err && <div className="pad muted">{t("common.loading")}</div>}
      </div>
    </div>
  );
}
