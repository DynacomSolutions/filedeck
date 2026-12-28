import { Message } from "./Message";
import { useEffect, useMemo, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { api, type GitDiff, type GitRefs } from "./api";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { GitBranchFileDiff } from "./GitUi";
import { SkeletonLines } from "./Skeleton";
import { Tip } from "./Tooltip";
import { useI18n, type MessageKey } from "./i18n";

/** What the section compares: a pull request number, or two refs. */
export interface PrChoice {
  pr?: number;
  base?: string;
  head?: string;
}

/** Parse "123" or "#123" into a pull request number; null when it is not one. */
export function parsePrNumber(text: string): number | null {
  const n = Number(text.trim().replace(/^#/, ""));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Most refs offered in a menu; a repository can hold thousands, the box accepts any ref by typing. */
const MAX_REF_MENU = 200;
const STATUS_KEY: Record<string, MessageKey> = { A: "pr.status.A", M: "pr.status.M", D: "pr.status.D", R: "pr.status.R" };

/**
 * Pull request diff for a repository folder, embedded in the Git section of the properties pane: pick a pull request (or two refs),
 * see the changed files and open each file's diff inline (the same read-only diff the branch comparison uses).
 */
export function PrDiffSection({ node, root }: { node: string; root: string }) {
  const { t } = useI18n();
  const [mode, setMode] = useState<"pr" | "refs">("pr");
  const [prText, setPrText] = useState("");
  const [baseText, setBaseText] = useState("");
  const [headText, setHeadText] = useState("");
  const [refs, setRefs] = useState<GitRefs | null>(null);
  const [choice, setChoice] = useState<PrChoice | null>(null);
  const [data, setData] = useState<GitDiff | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const loadId = useRef(0);

  useEffect(() => {
    let live = true;
    api.gitRefs(node, root).then((r) => live && setRefs(r), () => live && setRefs({ bare: false, refs: [], prs: [] }));
    return () => {
      live = false;
    };
  }, [node, root]);

  useEffect(() => {
    if (!choice) return;
    const id = ++loadId.current;
    setBusy(true);
    setErr("");
    api.gitDiff(node, root, choice.pr ? { pr: choice.pr } : { base: choice.base!, head: choice.head! }).then(
      (d) => {
        if (loadId.current !== id) return;
        setData(d);
        setOpen(new Set());
        setBusy(false);
      },
      (e: Error) => {
        if (loadId.current !== id) return;
        setData(null);
        setErr(e.message);
        setBusy(false);
      },
    );
  }, [node, root, choice]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "pr") {
      const n = parsePrNumber(prText);
      if (n === null) return setErr(t("pr.enterNumber"));
      setChoice({ pr: n });
    } else {
      if (!baseText.trim() || !headText.trim()) return setErr(t("pr.enterRefs"));
      setChoice({ base: baseText.trim(), head: headText.trim() });
    }
  };
  const pickFrom = (e: React.MouseEvent, items: MenuItem[]) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({ x: r.left, y: r.bottom + 4, items });
  };
  const refItems = (set: (v: string) => void): MenuItem[] => {
    const all = refs?.refs ?? [];
    if (!all.length) return [{ label: t("pr.noRefs"), disabled: true }];
    return all.slice(0, MAX_REF_MENU).map((r): MenuItem => ({ label: r, icon: Ic.GitBranch, onSelect: () => set(r) }));
  };
  const prItems = (): MenuItem[] => {
    const all = refs?.prs ?? [];
    if (!all.length) return [{ label: t("pr.noPrRefs"), disabled: true }];
    return all.slice(0, MAX_REF_MENU).map((p): MenuItem => ({ label: `#${p.n} ${p.subject}`.slice(0, 80), icon: Ic.GitPullRequest, onSelect: () => { setPrText(String(p.n)); setChoice({ pr: p.n }); } }));
  };

  const files = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (data?.files ?? []).filter((f) => !q || f.path.toLowerCase().includes(q) || f.oldPath?.toLowerCase().includes(q));
  }, [data, filter]);
  const totals = useMemo(() => (data?.files ?? []).reduce((t, f) => ({ add: t.add + (f.add ?? 0), del: t.del + (f.del ?? 0) }), { add: 0, del: 0 }), [data]);

  return (
    <section className="git-branch-diff git-pr" data-testid="git-pr-diff" aria-label={t("pr.title")}>
      <h4>{t("pr.title")}</h4>
      <form className="git-pr-form" onSubmit={submit} aria-label={t("pr.whatToCompare")}>
        <div className="git-pr-mode" role="group" aria-label={t("pr.compareBy")}>
          <button type="button" aria-pressed={mode === "pr"} className={mode === "pr" ? "on" : ""} onClick={() => setMode("pr")}><Ic.GitPullRequest /> {t("pr.mode.pr")}</button>
          <button type="button" aria-pressed={mode === "refs"} className={mode === "refs" ? "on" : ""} onClick={() => setMode("refs")}><Ic.GitBranch /> {t("pr.mode.refs")}</button>
        </div>
        {mode === "pr" ? (
          <div className="git-pr-row">
            <input type="text" inputMode="numeric" aria-label={t("pr.numberAria")} placeholder={t("pr.numberPlaceholder")} value={prText} onChange={(e) => setPrText(e.target.value)} />
            <Tip label={t("pr.choosePrTip")}><button type="button" aria-haspopup="menu" aria-label={t("pr.choosePrAria")} onClick={(e) => pickFrom(e, prItems())}><Ic.ChevronDown /></button></Tip>
          </div>
        ) : (
          <>
            <div className="git-pr-row">
              <input type="text" aria-label={t("pr.baseRefAria")} placeholder={t("pr.baseRefPlaceholder")} value={baseText} onChange={(e) => setBaseText(e.target.value)} />
              <Tip label={t("pr.chooseBaseRef")}><button type="button" aria-haspopup="menu" aria-label={t("pr.chooseBaseRef")} onClick={(e) => pickFrom(e, refItems(setBaseText))}><Ic.ChevronDown /></button></Tip>
            </div>
            <div className="git-pr-row">
              <input type="text" aria-label={t("pr.headRefAria")} placeholder={t("pr.headRefPlaceholder")} value={headText} onChange={(e) => setHeadText(e.target.value)} />
              <Tip label={t("pr.chooseHeadRef")}><button type="button" aria-haspopup="menu" aria-label={t("pr.chooseHeadRef")} onClick={(e) => pickFrom(e, refItems(setHeadText))}><Ic.ChevronDown /></button></Tip>
            </div>
          </>
        )}
        <button type="submit" disabled={busy}><Ic.GitCompareArrows /> {t("pr.showChanges")}</button>
      </form>
      {err && <Message kind="error">{err}</Message>}
      {busy && <SkeletonLines lines={3} />}
      {data && !busy && (
        <>
          <Message>
            {t("pr.summaryMeta", { pr: data.pr ? `#${data.pr}: ` : "", headRef: data.head.ref, headSha: data.head.sha.slice(0, 8), baseRef: data.base.ref, mergeBase: data.mergeBase.slice(0, 8), files: data.files.length })}<span className="pr-add">+{totals.add}</span> <span className="pr-del">-{totals.del}</span>
            {data.truncated ? t("pr.listTruncated") : ""}{data.note ? ` · ${data.note}` : ""}
          </Message>
          {data.files.length > 8 && <input type="search" className="git-pr-filter" aria-label={t("pr.filterAria")} placeholder={t("pr.filterPlaceholder")} value={filter} onChange={(e) => setFilter(e.target.value)} />}
          {data.files.length === 0 ? <Message>{t("pr.noChanges")}</Message> : (
            <ul className="git-branch-files" aria-label={t("pr.changedFilesAria")}>
              {files.map((f) => {
                const isOpen = open.has(f.path);
                const statusKey = STATUS_KEY[f.status];
                return (
                  <li key={f.path} className={isOpen ? "open" : ""} data-path={f.path}>
                    <div className="git-branch-file-head">
                      <button type="button" className="git-item" aria-expanded={isOpen} onClick={() => setOpen((cur) => { const n = new Set(cur); if (isOpen) n.delete(f.path); else n.add(f.path); return n; })}>
                        {isOpen ? <Ic.ChevronDown aria-hidden="true" /> : <Ic.ChevronRight aria-hidden="true" />}
                        <span>{f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}</span>
                        <span className="git-branch-file-status" role="img" aria-label={statusKey ? t(statusKey) : f.status}>{f.status}</span>
                      </button>
                      <span className="muted git-branch-file-count">{f.binary ? t("git.binary") : `+${f.add ?? 0} −${f.del ?? 0}`}</span>
                    </div>
                    {isOpen && <GitBranchFileDiff node={node} root={root} data={data} file={f} />}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </section>
  );
}
