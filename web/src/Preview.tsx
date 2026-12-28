import { lazy, Suspense, useEffect, useId, useState, type ReactNode } from "react";
import { Message } from "./Message";
import { SkeletonLines } from "./Skeleton";
import { canEdit, fileUrl, fmtDate, fmtSize, type Entry } from "./api";
import { ArchiveView } from "./ArchiveView";
import { OfficeView } from "./OfficeView";
import { PdfView } from "./PdfView";
import { HexView } from "./HexView";
import { MediaPlayer } from "./MediaPlayers";
import { extOf, looksLikeText, previewKind, SNIFF_BYTES, type PreviewKind } from "./previewKind";
import { PlainOrCode } from "./PlainOrCode";
import { Tip } from "./Tooltip";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { ConfirmDialog } from "./Dialogs";
import { downloadConfirmPrompt, type DownloadConfirm } from "./download";
import { useViewAs } from "./viewAs";
import { t as translate, useI18n } from "./i18n";
import * as Ic from "lucide-react";

const ModelView = lazy(() => import("./ModelView").then((m) => ({ default: m.ModelView })));
const MarkdownView = lazy(() => import("./MarkdownView").then((m) => ({ default: m.MarkdownView })));

function Text({ url, path }: { url: string; path: string }) {
  const { t } = useI18n();
  const [text, setT] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setT(null);
    setErr(null);
    const ctl = new AbortController();
    fetch(url, { headers: { range: "bytes=0-262143" }, signal: ctl.signal })
      .then(async (r) => {
        if (!r.ok) {
          const b = (await r.json().catch(() => null)) as { error?: string } | null;
          throw new Error(b?.error || `HTTP ${r.status}`);
        }
        return r.text();
      })
      .then(setT)
      .catch((e: Error) => {
        if (e.name !== "AbortError") setErr(e.message || translate("pv.loadFailed"));
      });
    return () => ctl.abort();
  }, [url]);
  if (err) return <div className="pad"><Message kind="error">{err}</Message></div>;
  if (text === null) return <SkeletonLines lines={10} />;
  if (text.length === 0) return <pre className="pv-text" />;
  return <PlainOrCode id={url} name={path.slice(path.lastIndexOf("/") + 1)} text={text} />;
}

/** For a name that says nothing about its type: read the first bytes and report "text" or "binary" (null while loading). */
function useSniff(url: string, size: number, enabled: boolean): "text" | "binary" | null {
  const [r, setR] = useState<"text" | "binary" | null>(null);
  useEffect(() => {
    setR(null);
    if (!enabled) return;
    const ctl = new AbortController();
    fetch(url, { headers: { range: `bytes=0-${Math.min(size, SNIFF_BYTES) - 1}` }, signal: ctl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const bytes = new Uint8Array(await res.arrayBuffer()).subarray(0, SNIFF_BYTES);
        setR(looksLikeText(bytes, size > bytes.length) ? "text" : "binary");
      })
      .catch((e: Error) => e.name !== "AbortError" && setR("binary"));
    return () => ctl.abort();
  }, [url, size, enabled]);
  return r;
}

/** The image fades in once decoded; until then a placeholder block holds the space. */
function Img({ url, alt }: { url: string; alt: string }) {
  const { t } = useI18n();
  const [ok, setOk] = useState(false);
  useEffect(() => setOk(false), [url]);
  return (
    <>
      {!ok && <div className="pv-imgsk" role="status" aria-label={t("common.loading")} />}
      <img src={url} alt={alt} style={ok ? undefined : { opacity: 0, position: "absolute" }} onLoad={() => setOk(true)} onError={() => setOk(true)} />
    </>
  );
}

export function Preview({ node, entry, onEdit, extra }: { node: string; entry: Entry; onEdit?: (node: string, path: string) => void; extra?: ReactNode }) {
  const { t } = useI18n();
  const viewAs = useViewAs();
  const url = fileUrl(node, entry.path);
  const e = extOf(entry.name);
  const [hex, setHex] = useState(false);
  const [downloadConfirm, setDownloadConfirm] = useState<DownloadConfirm | null>(null);
  useEffect(() => (setHex(false), setDownloadConfirm(null)), [node, entry.path]);
  const byName = previewKind(entry.name, entry.size);
  const sniffed = useSniff(url, entry.size, !viewAs && byName === "unknown");
  const kind: PreviewKind | "sniffing" = byName !== "unknown" ? byName : sniffed === null ? "sniffing" : sniffed === "text" ? "text" : "unknown";
  const [menu, setMenu] = useState<{ x: number; y: number; opener: HTMLElement } | null>(null);
  const known = kind !== "unknown" && kind !== "sniffing";
  const heading = useId();
  if (viewAs) {
    return (
      <div className="pv" role="region" aria-labelledby={heading}>
        <div className="pv-head">
          <h2 id={heading} className="pv-title">
            <span className="sr-only">{t("pv.previewOfSr")}</span>
            <Tip label={entry.path} fill><span>{entry.name}</span></Tip>
          </h2>
          <span className="muted pv-meta">{fmtSize(entry.size)} · {fmtDate(entry.mtime)}</span>
          {extra}
        </div>
        <div className="pv-body pad muted">{t("pv.disabledViewAs")}</div>
      </div>
    );
  }
  const startDownload = () => {
    const a = document.createElement("a");
    a.href = fileUrl(node, entry.path, "download");
    a.download = entry.name;
    a.click();
  };
  const items: MenuItem[] = [
    ...(entry.size > 0 && known ? [{ label: hex ? t("pv.backToPreview") : t("pv.hexDump"), icon: hex ? Ic.Eye : Ic.Binary, onSelect: () => setHex(!hex) } satisfies MenuItem] : []),
    { label: t("common.download"), onSelect: () => {
      const prompt = downloadConfirmPrompt([{ name: entry.name, type: entry.type, dir: entry.type === "dir" || !!entry.linkDir }]);
      if (prompt) setDownloadConfirm(prompt);
      else startDownload();
    } },
  ];
  return (
    <div className="pv" role="region" aria-labelledby={heading}>
      <div className="pv-head">
        <h2 id={heading} className="pv-title">
          <span className="sr-only">{t("pv.previewOfSr")}</span>
          <Tip label={entry.path} fill><span>{entry.name}</span></Tip>
        </h2>
        <span className="muted pv-meta">{fmtSize(entry.size)} · {fmtDate(entry.mtime)}</span>
        <span className="pv-acts">
          {onEdit && canEdit(entry) && (
            <Tip label={t("pv.openInEditor")}><button type="button" aria-label={t("common.edit")} onClick={() => onEdit(node, entry.path)}><Ic.FilePen /><span className="pv-lbl">{t("common.edit")}</span></button></Tip>
          )}
          <Tip label={t("fp.moreActions")}>
            <button type="button" aria-label={t("pv.moreFileActions")} aria-haspopup="menu" aria-expanded={!!menu} onClick={(ev) => {
              const r = ev.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right, y: r.bottom + 4, opener: ev.currentTarget });
            }}><Ic.Ellipsis /></button>
          </Tip>
        </span>
        {extra}
        {menu && <ContextMenu x={menu.x} y={menu.y} opener={menu.opener} items={items} onClose={() => setMenu(null)} />}
        {downloadConfirm && (
          <ConfirmDialog
            title={downloadConfirm.title}
            message={downloadConfirm.message}
            action={downloadConfirm.action}
            onClose={() => setDownloadConfirm(null)}
            onConfirm={startDownload}
          />
        )}
      </div>
      <div className="pv-body">
        {kind === "sniffing" ? (
          <SkeletonLines lines={10} />
        ) : hex || (kind === "unknown" && entry.size > 0) ? (
          <HexView node={node} path={entry.path} size={entry.size} />
        ) : kind === "archive" ? (
          <ArchiveView node={node} entry={entry} />
        ) : kind === "image" ? (
          <Img url={url} alt={entry.name} />
        ) : kind === "video" ? (
          <MediaPlayer node={node} path={entry.path} name={entry.name} kind="video" />
        ) : kind === "audio" ? (
          <MediaPlayer node={node} path={entry.path} name={entry.name} kind="audio" />
        ) : kind === "pdf" ? (
          <PdfView node={node} path={entry.path} name={entry.name} />
        ) : kind === "office" ? (
          <OfficeView node={node} path={entry.path} ext={e} size={entry.size} />
        ) : kind === "legacy-office" ? (
          <div className="pv-empty muted">{t("pv.legacyOffice", { ext: e })}</div>
        ) : kind === "model" ? (
          <Suspense fallback={<SkeletonLines lines={10} />}>
            <ModelView node={node} path={entry.path} name={entry.name} size={entry.size} mtime={entry.mtime} />
          </Suspense>
        ) : kind === "markdown" ? (
          <Suspense fallback={<SkeletonLines lines={10} />}>
            <MarkdownView node={node} path={entry.path} />
          </Suspense>
        ) : (
          <Text url={url} path={entry.path} />
        )}
      </div>
    </div>
  );
}
