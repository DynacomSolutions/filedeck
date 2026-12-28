import { SkeletonLines } from "./Skeleton";
import { useEffect, useId, useState } from "react";
import { fileUrl } from "./api";
import { MAX_ZIP, isEncryptedOffice, parseOffice, type Block, type OfficeDoc } from "./officeParse";
import { t as translate, useI18n } from "./i18n";
import * as Ic from "lucide-react";

/** One block as an element; a paragraph that is a list item is rendered by `blocksOf` inside its list. */
function BlockView({ b }: { b: Block }) {
  const text = b.t === "p" ? b.spans.map((s) => s.text).join("") : "";
  if (b.t === "table") {
    return (
      <table>
        <tbody>{b.rows.map((r, y) => <tr key={y}>{r.map((c, x) => <td key={x}>{c}</td>)}</tr>)}</tbody>
      </table>
    );
  }
  if (b.h) return b.h === 1 ? <h1>{text}</h1> : b.h === 2 ? <h2>{text}</h2> : <h3>{text}</h3>;
  return <>{b.spans.length ? b.spans.map((s, k) => (s.b || s.i ? <span key={k} className={(s.b ? "sp-b " : "") + (s.i ? "sp-i" : "")}>{s.text}</span> : s.text)) : " "}</>;
}

/** Document blocks as elements: runs of bullet paragraphs become one real list. */
export function blocksOf(blocks: Block[]) {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.t === "p" && !b.h && b.bullet) {
      const items: React.ReactNode[] = [];
      for (; i < blocks.length; i++) {
        const x = blocks[i]!;
        if (!(x.t === "p" && !x.h && x.bullet)) break;
        items.push(<li key={i}><BlockView b={x} /></li>);
      }
      i--;
      out.push(<ul key={`l${i}`} className="pv-ul">{items}</ul>);
    } else if (b.t === "p" && !b.h) out.push(<p key={i}><BlockView b={b} /></p>);
    else out.push(<BlockView key={i} b={b} />);
  }
  return out;
}

/** Read-only text rendering of Word, Excel, PowerPoint, OpenDocument and CSV files, parsed in the browser. */
export function OfficeView({ node, path, ext, size }: { node: string; path: string; ext: string; size: number }) {
  const { t } = useI18n();
  const [doc, setDoc] = useState<OfficeDoc | null>(null);
  const [err, setErr] = useState("");
  const [sheet, setSheet] = useState(0);
  const [locked, setLocked] = useState(false);
  const tabs = useId();
  useEffect(() => {
    let live = true;
    setDoc(null);
    setErr("");
    setSheet(0);
    setLocked(false);
    if (size > MAX_ZIP) return void setErr(translate("office.tooLarge", { mib: MAX_ZIP / 1024 / 1024 }));
    fetch(fileUrl(node, path))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((b) => {
        if (isEncryptedOffice(ext, b)) return void (live && setLocked(true));
        const d = parseOffice(ext, b);
        if (live) setDoc(d);
      })
      .catch((e: Error) => live && setErr(translate("office.renderFailed", { message: e.message })));
    return () => {
      live = false;
    };
  }, [node, path, ext, size]);
  if (locked) {
    return (
      <div className="pv-empty muted pv-locked" role="alert">
        <Ic.Lock /> {t("office.locked")}
      </div>
    );
  }
  if (err) return <div className="pv-empty muted" role="alert">{err}</div>;
  if (!doc) return <SkeletonLines lines={10} />;
  if (doc.kind === "doc") {
    return (
      <article className="pv-md pv-office" aria-label={t("office.docTextAria")}>
        {doc.note && <p className="muted">{doc.note}</p>}
        {blocksOf(doc.blocks)}
      </article>
    );
  }
  if (doc.kind === "slides") {
    return (
      <div className="pv-office pv-slides">
        {doc.slides.map((s, i) => (
          <section key={i} aria-label={t("office.slide", { n: i + 1 })}>
            <h4>{t("office.slide", { n: i + 1 })}</h4>
            {s.length ? s.map((txt, k) => <p key={k}>{txt}</p>) : <p className="muted">{t("office.noText")}</p>}
          </section>
        ))}
      </div>
    );
  }
  const sh = doc.sheets[Math.min(sheet, doc.sheets.length - 1)];
  return (
    <div className="pv-office pv-sheets">
      {doc.sheets.length > 1 && (
        <div className="pv-tabs" role="tablist" aria-label={t("office.sheetsAria")}>
          {doc.sheets.map((s, i) => (
            <button key={i} role="tab" id={`${tabs}-t${i}`} aria-controls={`${tabs}-panel`} aria-selected={i === sheet} className={i === sheet ? "on" : ""} onClick={() => setSheet(i)}><Ic.Table2 /> {s.name}</button>
          ))}
        </div>
      )}
      {sh && (
        <div className="pv-sheetwrap" id={`${tabs}-panel`} role={doc.sheets.length > 1 ? "tabpanel" : "region"} aria-labelledby={doc.sheets.length > 1 ? `${tabs}-t${Math.min(sheet, doc.sheets.length - 1)}` : undefined} aria-label={doc.sheets.length > 1 ? undefined : sh.name} tabIndex={0}>
          <table>
            <tbody>
              {sh.rows.map((r, y) => (
                <tr key={y}>
                  <th scope="row">{y + 1}</th>
                  {r.map((c, x) => <td key={x}>{c}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
          {sh.truncated && <p className="muted pad">{t("office.truncated")}</p>}
          {sh.rows.length === 0 && <p className="muted pad">{t("office.emptySheet")}</p>}
        </div>
      )}
    </div>
  );
}
