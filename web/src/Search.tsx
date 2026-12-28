import { SkeletonRows } from "./Skeleton";
import { Tip } from "./Tooltip";
import { useCallback, useEffect, useRef, useState } from "react";
import { fmtDate, fmtSize, searchStream, type SearchDone, type SearchHit } from "./api";
import { EMPTY_SEARCH, type SearchForm, type SearchMode, type SearchTypes } from "./urlState";
import { FileIcon } from "./FileIcon";
import { X } from "lucide-react";
import * as Ic from "lucide-react";
import { Dropdown } from "./Dropdown";
import { translate, useI18n } from "./i18n";

interface Props {
  node: string;
  dir: string;
  hidden: boolean;
  form: SearchForm;
  onForm: (f: SearchForm) => void;
  onClose: () => void;
  /** select the hit in its own folder */
  onReveal: (rel: string) => void;
  /** open the hit: folders navigate, files open in a tab */
  onOpen: (rel: string, hit: SearchHit) => void;
  onStatus: (m: string) => void;
}

const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Search results view of a panel: name (substring, glob, regex) and optional content search under the panel's folder. */
export function SearchView({ node, dir, hidden, form, onForm, onClose, onReveal, onOpen, onStatus }: Props) {
  const { t, formatNumber } = useI18n();
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [running, setRunning] = useState(false);
  const [scanned, setScanned] = useState(0);
  const [done, setDone] = useState<SearchDone | null>(null);
  const [err, setErr] = useState("");
  const [cur, setCur] = useState(0);
  const ac = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const formRef = useRef(form);
  formRef.current = form;

  const cancel = useCallback(() => ac.current?.abort(), []);
  const run = useCallback(() => {
    const f = formRef.current;
    ac.current?.abort();
    if (!f.q && !f.content && f.types === "all") {
      setErr(translate("sr.enterCriteria"));
      return;
    }
    const ctl = new AbortController();
    ac.current = ctl;
    setHits([]);
    setDone(null);
    setErr("");
    setScanned(0);
    setCur(0);
    setRunning(true);
    searchStream(node, dir, f, hidden, ctl.signal, (h, sc) => {
      if (ac.current !== ctl) return;
      setScanned(sc);
      if (h.length) setHits((x) => x.concat(h));
    })
      .then((d) => ac.current === ctl && setDone(d))
      .catch((e: Error) => {
        if (ac.current !== ctl) return;
        if (e.name === "AbortError") setErr(translate("sr.cancelled"));
        else setErr(e.message);
      })
      .finally(() => ac.current === ctl && setRunning(false));
  }, [node, dir, hidden]);

  // A link or reload with a search in the URL reruns it; leaving cancels the walk on the node.
  useEffect(() => {
    if (form.q || form.content || form.types !== "all") run();
    return () => ac.current?.abort();
  }, [run]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (p: Partial<SearchForm>) => onForm({ ...form, ...p });
  const hit = hits[cur];
  useEffect(() => {
    listRef.current?.querySelector(`tr[data-i="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);

  const onKey = (e: React.KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (e.key === "Escape") {
      e.stopPropagation();
      if (running) cancel();
      else onClose();
      return;
    }
    if (t.closest("input,select")) {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        run();
      } else if (e.key === "ArrowDown" && hits.length) {
        e.preventDefault();
        e.stopPropagation();
        listRef.current?.focus();
      }
      return;
    }
    if (e.key === "ArrowDown") setCur((i) => Math.min(hits.length - 1, i + 1));
    else if (e.key === "ArrowUp") setCur((i) => Math.max(0, i - 1));
    else if (e.key === "Home") setCur(0);
    else if (e.key === "End") setCur(hits.length - 1);
    else if (e.key === "PageDown") setCur((i) => Math.min(hits.length - 1, i + 10));
    else if (e.key === "PageUp") setCur((i) => Math.max(0, i - 10));
    else if (e.key === "Enter" && hit) {
      if (e.shiftKey) onOpen(hit.p, hit);
      else onReveal(hit.p);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const summary = () => {
    if (running) return t("sr.searchingProgress", { found: formatNumber(hits.length), scanned: formatNumber(scanned) });
    if (err) return err;
    if (!done) return "";
    const bits = [t("sr.foundCount", { count: formatNumber(hits.length) }), t("sr.entriesScanned", { count: formatNumber(done.scanned) })];
    if (form.content) bits.push(done.skipped ? t("sr.filesReadSkipped", { count: formatNumber(done.grepped), skipped: formatNumber(done.skipped) }) : t("sr.filesRead", { count: formatNumber(done.grepped) }));
    if (done.capped) bits.push(t("sr.capped"));
    if (done.truncated) bits.push(t("sr.truncated"));
    if (done.depthLimited) bits.push(t("sr.depthLimited"));
    if (done.errors) bits.push(t("sr.foldersUnreadable", { count: formatNumber(done.errors) }));
    return bits.join(" · ");
  };

  return (
    <div className="sr" onKeyDown={onKey}>
      <form className="sr-form" onSubmit={(e) => (e.preventDefault(), run())} role="search" aria-label={t("sr.searchInAria", { dir })}>
        <input
          autoFocus
          type="search"
          placeholder={form.mode === "glob" ? t("sr.nameGlobPlaceholder") : form.mode === "regex" ? t("sr.nameRegexPlaceholder") : t("sr.nameContainsPlaceholder")}
          aria-label={t("col.name")}
          value={form.q}
          onChange={(e) => set({ q: e.target.value })}
        />
        <Dropdown label={t("sr.nameMatch")} value={form.mode} onChange={(v) => set({ mode: v as SearchMode })} options={[
          { value: "name", label: t("sr.mode.contains") },
          { value: "glob", label: t("sr.mode.glob") },
          { value: "regex", label: t("sr.mode.regex") },
        ]} />
        <Tip label={t("sr.nameCaseTip")}><label className="chk"><input type="checkbox" aria-label={t("sr.nameCaseAria")} checked={!form.ic} onChange={(e) => set({ ic: !e.target.checked })} /> Aa</label></Tip>
        <input type="search" placeholder={t("sr.contentPlaceholder")} aria-label={t("sr.contentAria")} value={form.content} onChange={(e) => set({ content: e.target.value })} />
        <Tip label={t("sr.contentRegexTip")}><label className="chk"><input type="checkbox" aria-label={t("sr.contentRegexAria")} checked={form.cre} onChange={(e) => set({ cre: e.target.checked })} /> regex</label></Tip>
        <Tip label={t("sr.contentCaseTip")}><label className="chk"><input type="checkbox" aria-label={t("sr.contentCaseAria")} checked={!form.cic} onChange={(e) => set({ cic: !e.target.checked })} /> Aa</label></Tip>
        <Dropdown label={t("sr.type")} value={form.types} onChange={(v) => set({ types: v as SearchTypes })} options={[
          { value: "all", label: t("sr.types.all") },
          { value: "file", label: t("sr.types.file") },
          { value: "dir", label: t("sr.types.dir") },
        ]} />
        {running ? (
          <button type="button" onClick={cancel}><Ic.X /> {t("common.cancel")}</button>
        ) : (
          <button type="submit" className="primary"><Ic.Search /> {t("common.search")}</button>
        )}
        <Tip label={t("sr.closeSearch")} shortcut="Esc"><button type="button" aria-label={t("sr.closeSearch")} onClick={() => (onForm(EMPTY_SEARCH), onClose())}><X /></button></Tip>
      </form>
      <div className="sr-sum muted">
        <Tip label={`${node}:${dir}`}><span>{t("sr.inDir", { dir })}</span></Tip> · <span aria-hidden="true">{summary()}</span>
        {/* the figures change several times a second while searching: only the start and the outcome are announced */}
        <span className="sr-only" role="status">{running ? t("sr.searching") : summary()}</span>
      </div>
      <div className="sr-list fp-scroll" ref={listRef} tabIndex={0}>
        <table className="ft">
          <thead>
            <tr><th>{t("col.name")}</th><th>{t("sr.colFolder")}</th><th className="size">{t("col.size")}</th><th className="mtime">{t("col.mtime")}</th><th><span className="sr-only">{t("sr.colActionsSr")}</span></th></tr>
          </thead>
          <tbody>
            {running && !hits.length && <SkeletonRows rows={8} search />}
            {hits.map((h, i) => (
              <tr key={h.p} data-i={i} className={i === cur ? "sel cur" : ""} onClick={() => setCur(i)} onDoubleClick={() => onReveal(h.p)}>
                <td className="name">
                  <FileIcon className="ico" type={h.t} />
                  <span className="nm">{baseOf(h.p)}</span>
                  {h.x !== undefined && (
                    <span className="sr-snip muted">
                      {" "}
                      :{h.l} {h.x}
                      {h.n && h.n > 1 ? t("sr.moreLines", { count: h.n - 1 }) : ""}
                    </span>
                  )}
                </td>
                <td className="sr-dir"><Tip label={dirOf(h.p) || "/"} fill><span>{dirOf(h.p) || "."}</span></Tip></td>
                <td className="num">{h.t === "dir" ? "" : fmtSize(h.s)}</td>
                <td className="num">{fmtDate(h.m)}</td>
                <td className="sr-act">
                  <Tip label={t("sr.revealTip")} shortcut="Enter"><button type="button" onClick={(e) => (e.stopPropagation(), onReveal(h.p))}><Ic.FolderSearch /> {t("sr.reveal")}</button></Tip>
                  <Tip label={h.t === "dir" ? t("fp.openFolder") : t("sr.openFileShortcut")}><button type="button" onClick={(e) => (e.stopPropagation(), onOpen(h.p, h))}><Ic.ExternalLink /> {t("common.open")}</button></Tip>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!running && done && !hits.length && <div className="muted pad">{t("sr.noMatches")}</div>}
      </div>
    </div>
  );
}
