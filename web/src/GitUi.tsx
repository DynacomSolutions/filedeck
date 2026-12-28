import { Message } from "./Message";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { api, fmtDate, type GitBlob, type GitDiff, type GitFile, type TextFile, type WorktreeList } from "./api";
import { gitApi, shortHash, stateText, type GitCommit, type GitInfo, type GitSummary } from "./git";
import { GitInlineDiff } from "./GitInlineDiff";
import { SkeletonLines } from "./Skeleton";
import { Tip } from "./Tooltip";
import { formatNumber, t as translate, useI18n, type MessageKey } from "./i18n";

const plural = (n: number, w: string) => `${formatNumber(n)} ${w}`;
const GitInlineDiffEditor = lazy(() => import("./GitInlineDiffEditor").then((module) => ({ default: module.GitInlineDiffEditor })));

/** A sentence for the tooltip and screen readers: where the repository is and what changed. */
export function summaryText(s: GitSummary): string {
  if (s.pending) return translate("git.readingStatus");
  if (s.error) return translate("git.statusUnavailable", { error: s.error });
  const where = s.kind === "bare" ? translate("git.bareRepo") : s.kind === "linked" ? translate("git.linkedWorktree") : translate("git.workTree");
  const at = s.branch ? translate("git.branchName", { branch: s.branch }) : s.detached ? translate("git.detachedAt", { head: s.head ?? "?" }) : translate("git.noCommitsYet");
  const parts = [`${where}, ${at}`];
  if (s.upstream) parts.push(s.ahead || s.behind ? translate("git.aheadBehind", { ahead: s.ahead ?? 0, behind: s.behind ?? 0, upstream: s.upstream }) : translate("git.upToDate", { upstream: s.upstream }));
  if (s.kind !== "bare") {
    const ch = [s.staged && plural(s.staged, translate("git.staged")), s.modified && plural(s.modified, translate("git.modified")), s.untracked && plural(s.untracked, translate("git.untracked")), s.conflicted && plural(s.conflicted, translate("git.conflicted"))].filter(Boolean);
    parts.push(ch.length ? ch.join(", ") : translate("git.clean"));
  }
  return parts.join("; ");
}

/** Branch, ahead/behind and change counts of a repository, as a small pill on a folder row (or a "..." while it is still being read). */
export function GitPill({ s, className = "" }: { s: GitSummary; className?: string }) {
  const { t } = useI18n();
  const label = summaryText(s);
  if (s.pending)
    return (
      <Tip label={label}>
        <span className={"git-pill pending " + className} role="status" aria-label={label}>
          <Ic.GitBranch aria-hidden="true" /> …
        </span>
      </Tip>
    );
  if (s.error)
    return (
      <Tip label={label}>
        <span className={"git-pill " + className} role="img" aria-label={label}>
          <Ic.GitBranch aria-hidden="true" /> ?
        </span>
      </Tip>
    );
  const name = s.branch ?? (s.detached ? shortHash(s.head ?? "") : t("git.noCommits"));
  const dirty = (s.staged ?? 0) + (s.modified ?? 0) + (s.untracked ?? 0) + (s.conflicted ?? 0) > 0;
  return (
    <Tip label={label}>
      <span className={"git-pill " + className} role="img" aria-label={label} data-dirty={dirty || undefined}>
        <Ic.GitBranch aria-hidden="true" />
        <span className="git-br">{name}</span>
        {!!s.ahead && (
          <span className="git-n"><Ic.ArrowUp aria-hidden="true" />{s.ahead}</span>
        )}
        {!!s.behind && (
          <span className="git-n"><Ic.ArrowDown aria-hidden="true" />{s.behind}</span>
        )}
        {!!s.conflicted && <span className="git-n git-c">!{s.conflicted}</span>}
        {!!s.staged && <span className="git-n">+{s.staged}</span>}
        {!!s.modified && <span className="git-n">~{s.modified}</span>}
        {!!s.untracked && <span className="git-n git-u">?{s.untracked}</span>}
        {s.kind !== "bare" && !dirty && <Ic.Check aria-hidden="true" />}
      </span>
    </Tip>
  );
}

/** The state letters of one entry (S staged, M modified, U untracked, I ignored, C conflicted). */
export function GitBadge({ letters }: { letters: string }) {
  const { t } = useI18n();
  const label = t("git.badgeAria", { state: stateText(letters) });
  return (
    <Tip label={label}>
      <span className="git-st" role="img" aria-label={label} data-st={letters}>
        {letters}
      </span>
    </Tip>
  );
}

const when = (c: GitCommit) => (Date.parse(c.date) ? fmtDate(Date.parse(c.date)) : c.date);
const commitLine = (c: GitCommit) => (
  <>
    <code>{shortHash(c.hash)}</code> {c.subject} <span className="muted">· {c.author} · {when(c)}</span>
  </>
);

type BranchDiffState = { kind: "loading" } | { kind: "error"; message: string } | { kind: "unavailable"; message: string } | { kind: "ready"; data: GitDiff; baseRef: string };

/** Repository-wide branch-versus-main comparison. It is based on committed refs, independent of worktree dirtiness. */
function GitBranchDiff({ node, root, branch, headSha, tick }: { node: string; root: string; branch: string | null; headSha: string | null; tick: number }) {
  const { t } = useI18n();
  const [state, setState] = useState<BranchDiffState>({ kind: "loading" });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const didInitializeComparison = useRef(false);
  const scope = `${node}\0${root}\0`;
  useEffect(() => {
    let live = true;
    void api.gitRefs(node, root).then(async (refs) => {
      const baseRef = refs.refs.includes("main") ? "main" : refs.refs.includes("origin/main") ? "origin/main" : null;
      if (!baseRef) {
        if (live) setState({ kind: "unavailable", message: t("git.branchDiffNoMain") });
        return;
      }
      try {
        const data = await api.gitDiff(node, root, { base: baseRef, head: "HEAD" });
        if (live) {
          setState({ kind: "ready", data, baseRef });
          if (!didInitializeComparison.current) {
            didInitializeComparison.current = true;
            if (data.files[0]) setExpanded(new Set([scope + data.files[0].path]));
          }
        }
      } catch (error) {
        if (live) setState({ kind: "error", message: t("git.branchDiffUnavailable", { error: (error as Error).message }) });
      }
    }, (error: Error) => live && setState({ kind: "error", message: t("git.branchDiffUnavailable", { error: error.message }) }));
    return () => { live = false; };
  }, [node, root, branch, headSha, tick, t]);

  if (state.kind === "loading") return <section className="git-branch-diff" data-testid="git-branch-diff" aria-label={t("git.branchDiff")}><h4>{t("git.branchDiff")}</h4><Message>{t("git.loadingBranchDiff")}</Message></section>;
  if (state.kind === "unavailable" || state.kind === "error") return <section className="git-branch-diff" data-testid="git-branch-diff" aria-label={t("git.branchDiff")}><h4>{t("git.branchDiff")}</h4><Message kind={state.kind === "error" ? "error" : "status"}>{state.message}</Message></section>;
  const { data, baseRef } = state;
  const branchName = branch ?? t("git.detachedAt", { head: shortHash(data.head.sha) });
  return (
    <section className="git-branch-diff" data-testid="git-branch-diff" data-base-ref={baseRef} data-head-sha={data.head.sha} aria-label={t("git.branchDiff")}>
      <h4>{t("git.branchDiffHeading", { branch: branchName, base: baseRef, mergeBase: data.mergeBase.slice(0, 8) })}</h4>
      {data.note && <Message>{data.note}</Message>}
      {data.files.length === 0 ? <Message>{t("git.noBranchChanges", { base: baseRef })}</Message> : (
        <ul className="git-branch-files" aria-label={t("git.changedFilesMainAria")}>
          {data.files.map((file) => {
            const occurrence = scope + file.path;
            const open = expanded.has(occurrence);
            return <li key={file.path} data-testid="git-branch-diff-file" data-path={file.path} className={open ? "open" : ""}>
              <div className="git-branch-file-head" data-testid="git-branch-diff-file-header">
                <button type="button" className="git-item" aria-expanded={open} onClick={() => setExpanded((current) => {
                  const next = new Set(current);
                  if (open) next.delete(occurrence); else next.add(occurrence);
                  return next;
                })}>
                  {open ? <Ic.ChevronDown aria-hidden="true" /> : <Ic.ChevronRight aria-hidden="true" />}
                  <span>{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}</span>
                  <span className="git-branch-file-status">{file.status}</span>
                </button>
                <span className="muted git-branch-file-count">{file.binary ? t("git.binary") : `+${file.add ?? 0} −${file.del ?? 0}`}</span>
              </div>
              {open && <GitBranchFileDiff node={node} root={root} data={data} file={file} />}
            </li>;
          })}
        </ul>
      )}
      {data.truncated && <Message>{t("git.changedListTruncated")}</Message>}
    </section>
  );
}

export function GitBranchFileDiff({ node, root, data, file }: { node: string; root: string; data: GitDiff; file: GitFile }) {
  const { t, formatNumber: fmtNum } = useI18n();
  const [state, setState] = useState<{ kind: "loading" } | { kind: "error"; message: string } | { kind: "message"; text: string } | { kind: "ready"; base: TextFile; head: TextFile }>({ kind: "loading" });
  const modelId = useId().replace(/:/g, "");
  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    if (file.binary) {
      setState({ kind: "message", text: t("git.binaryNoDiff") });
      return () => { live = false; };
    }
    const read = (sha: string, path: string): Promise<GitBlob> => api.gitBlob(node, root, sha, path);
    const oldPath = file.oldPath ?? file.path;
    Promise.all([
      file.status === "A" ? Promise.resolve<GitBlob>({ size: 0, binary: false, tooLarge: false, content: "" }) : read(data.base.sha, oldPath),
      file.status === "D" ? Promise.resolve<GitBlob>({ size: 0, binary: false, tooLarge: false, content: "" }) : read(data.head.sha, file.path),
    ]).then(([base, head]) => {
      if (!live) return;
      if (base.binary || head.binary) setState({ kind: "message", text: t("git.binarySizes", { before: fmtNum(base.size), after: fmtNum(head.size) }) });
      else if (base.tooLarge || head.tooLarge) setState({ kind: "message", text: t("git.tooLargeDiff", { before: fmtNum(base.size), after: fmtNum(head.size) }) });
      else {
        const asTextFile = (path: string, blob: GitBlob): TextFile => ({ path, content: blob.content, size: blob.size, mtime: 0, etag: "" });
        setState({ kind: "ready", base: asTextFile(oldPath, base), head: asTextFile(file.path, head) });
      }
    }, (error: Error) => live && setState({ kind: "error", message: error.message }));
    return () => { live = false; };
  }, [node, root, data.base.sha, data.head.sha, file.path, file.oldPath, file.status, file.binary, t, fmtNum]);
  return <div className="git-inline-diff" data-testid="git-branch-diff-editor" data-path={file.path}>
    <div className="git-inline-diff-meta muted">{file.oldPath ? `${file.oldPath} → ${file.path} · ` : ""}{t("git.versusReadOnly", { base: data.base.ref, head: data.head.ref })}</div>
    {state.kind === "loading" && <div className="pad muted" role="status">{t("git.loadingCommitted")}</div>}
    {state.kind === "error" && <Message kind="error">{t("git.committedDiffError", { error: state.message })}</Message>}
    {state.kind === "message" && <div className="pad muted" role="status">{state.text}</div>}
    {state.kind === "ready" && <div className="git-inline-diff-editor git-content-editor"><Suspense fallback={<div className="pad muted" role="status">{t("ed.loadingEditor")}</div>}><GitInlineDiffEditor node={node} path={file.path} head={state.base} working={state.head} modelId={modelId} /></Suspense></div>}
  </div>;
}

const GROUPS: readonly (readonly ["conflicted" | "staged" | "modified" | "untracked", MessageKey])[] = [
  ["conflicted", "git.group.conflicted"],
  ["staged", "git.group.staged"],
  ["modified", "git.group.modified"],
  ["untracked", "git.group.untracked"],
];

function GitWorktrees({ node, root, onOpen, hrefFor }: { node: string; root: string; onOpen: (path: string) => void; hrefFor: (path: string) => string }) {
  const { t } = useI18n();
  const [data, setData] = useState<WorktreeList | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    setData(null);
    setErr("");
    void api.worktrees(node, root).then(
      (result) => live && setData(result),
      (error: Error) => live && setErr(error.message),
    );
    return () => { live = false; };
  }, [node, root]);

  return (
    <section className="git-worktrees" aria-label={t("git.repoWorktreesAria")}>
      <h4>{t("git.worktrees")}</h4>
      {err ? <Message kind="error">{t("git.worktreesUnavailable", { error: err })}</Message> : !data ? <Message>{t("git.loadingWorktrees")}</Message> : data.worktrees.length ? (
        <>
          <ul className="wt-list" aria-label={t("git.repoWorktreesAria")}>
            {data.worktrees.map((w) => {
              const branch = w.bare ? t("git.bare") : w.detached ? t("git.detached") : w.branch ?? t("git.unknownBranch");
              const status = w.prunable ? t("git.missingWorktree") : !w.path ? t("git.outsideNode") : null;
              const body = <>
                <span className="wt-top">
                  <Ic.GitBranch aria-hidden="true" />
                  <b className="wt-name">{w.name}</b>
                  {w.current && <span className="wt-pill on">{t("git.pill.here")}</span>}
                  {w.main && !w.bare && <span className="wt-pill">{t("git.pill.main")}</span>}
                  {w.dirty === true && <span className="wt-pill warn">{t("git.pill.dirty")}</span>}
                  {w.locked && <span className="wt-pill">{t("git.pill.locked")}</span>}
                </span>
                <span className="wt-sub muted">{branch}{w.head ? ` · ${w.head}` : ""}</span>
                <span className="wt-path muted">{w.path ?? w.gitPath}</span>
                {status && <span className="muted">{status}</span>}
              </>;
              return <li key={w.gitPath}>{w.path && !w.prunable ? (
                <a href={hrefFor(w.path)} data-nav className={"wt-row" + (w.current ? " cur" : "")} aria-current={w.current ? "true" : undefined} onClick={(event) => { if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); onOpen(w.path!); } }}>{body}</a>
              ) : (
                <div className="wt-row off" role="group" aria-label={`${w.name}: ${status ?? t("git.unavailable")}`}>{body}</div>
              )}</li>;
            })}
          </ul>
          {data.truncated && <Message>{t("git.worktreeTruncated")}</Message>}
        </>
      ) : <Message>{t("git.noWorktrees")}</Message>}
    </section>
  );
}

/** Git details for the Properties panel: branch, upstream, last commit, stash, remotes, worktrees, change lists and the HEAD diff. */
export function GitSection({ node, path, tick, onReveal, onOpenWorktree, worktreeHref, onApplicability, extra }: { /** rendered under the branch comparison for a repository folder (the pull request diff) */ extra?: (root: string) => React.ReactNode; node: string; path: string; tick: number; onReveal: (p: string) => void; onOpenWorktree?: (path: string) => void; worktreeHref?: (path: string) => string; onApplicability?: (available: boolean | null) => void }) {
  const { t, formatNumber: fmtNum } = useI18n();
  const [info, setInfo] = useState<GitInfo | null>(null);
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let live = true;
    void gitApi.info(node, path, tick > 0).then(
      (v) => live && (setInfo(v), setErr(""), onApplicability?.(!!v.repo)),
      (e: Error) => live && (setErr(e.message), onApplicability?.(false)),
    );
    return () => {
      live = false;
    };
  }, [node, path, tick, onApplicability]);
  if (err) return <Message kind="error">{t("git.detailsUnavailable", { error: err })}</Message>;
  if (!info) return <SkeletonLines lines={3} />;
  const r = info.repo;
  if (!r) return null;
  const toggleDiff = (occurrence: string) => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(occurrence)) next.delete(occurrence);
    else next.add(occurrence);
    return next;
  });
  const s = r.summary;
  const rows: [string, React.ReactNode][] = [];
  const rel = (p: string) => (r.root === "/" ? p : p.slice(r.root.length)).replace(/^\//, "") || ".";
  rows.push([t("git.field.repository"), r.kind === "bare" ? `${t("git.bareRepo")} · ${r.root}` : r.root]);
  if (r.kind === "linked" && r.mainRepo) rows.push([t("git.field.worktree"), t("git.linkedOf", { repo: r.mainRepo })]);
  rows.push([t("git.field.branch"), s.branch ?? (s.detached ? t("git.detachedAtCap", { head: s.head ?? "?" }) : t("git.noCommitsYetCap"))]);
  if (s.upstream) rows.push([t("git.field.upstream"), t("git.upstreamCounts", { upstream: s.upstream, ahead: s.ahead ?? 0, behind: s.behind ?? 0 })]);
  else if (s.branch && r.kind !== "bare") rows.push([t("git.field.upstream"), <span className="muted">{t("git.none")}</span>]);
  rows.push([t("git.field.lastCommit"), r.lastCommit ? commitLine(r.lastCommit) : <span className="muted">{t("git.none")}</span>]);
  if (r.kind !== "bare") rows.push([t("git.field.stash"), t(r.stash === 1 ? "git.stashOne" : "git.stashMany", { count: fmtNum(r.stash) })]);
  rows.push([t("git.field.remotes"), r.remotes.length ? <>{r.remotes.map((x) => <div key={x.name}>{x.name} <span className="muted">{x.url}</span></div>)}</> : <span className="muted">{t("git.none")}</span>]);
  const f = r.file;
  if (f) {
    rows.push([t("git.field.thisFile"), f.letters ? stateText(f.letters) : f.tracked ? t("git.trackedUnchanged") : t("git.notTracked")]);
    if (f.lastCommit) rows.push([t("git.field.fileHistory"), commitLine(f.lastCommit)]);
  }
  return (
    <fieldset className="perm git-sec" data-testid="git-section">
      <legend>{t("props.tab.git")}</legend>
      <dl className="props">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {onOpenWorktree && worktreeHref && <GitWorktrees key={`${node}\0${r.root}`} node={node} root={r.root} onOpen={onOpenWorktree} hrefFor={worktreeHref} />}
      {r.kind !== "bare" && <GitBranchDiff key={`${node}\0${r.root}`} node={node} root={r.root} branch={s.branch ?? null} headSha={s.head ?? null} tick={tick} />}
      {extra?.(r.root)}
      {f && (
        <>
          <div className="perm-row git-file-diff-head">
            <Tip label={expanded.has(`file:${path}`) ? t("git.collapseHeadDiff") : t("git.showHeadDiff")}>
              <button type="button" aria-expanded={expanded.has(`file:${path}`)} onClick={() => toggleDiff(`file:${path}`)}><Ic.Diff /> {expanded.has(`file:${path}`) ? t("git.hideDiff") : t("git.diffAgainstHead")}</button>
            </Tip>
          </div>
          {expanded.has(`file:${path}`) && <GitInlineDiff node={node} path={path} />}
        </>
      )}
      {GROUPS.map(([k, nameKey]) =>
        r.counts[k] ? (
          <details key={k} className="git-list">
            <summary>{t(nameKey)} ({fmtNum(r.counts[k])})</summary>
            <ul>
              {r.lists[k].map((it) => {
                const occurrence = `${k}:${it.path}`;
                const open = expanded.has(occurrence);
                return <li key={occurrence} className={open ? "git-change open" : "git-change"}>
                  <div className="git-change-head">
                  <button type="button" className="git-item" onClick={() => it.dir ? onReveal(it.path) : toggleDiff(occurrence)} aria-expanded={!it.dir ? open : undefined} aria-label={it.dir ? t("git.openItem", { path: rel(it.path) }) : t(open ? "git.collapseDiffFor" : "git.expandDiffFor", { path: rel(it.path) })}>
                    {it.dir ? <Ic.Folder /> : open ? <Ic.ChevronDown aria-hidden="true" /> : <Ic.ChevronRight aria-hidden="true" />}
                    <span>{rel(it.path)}</span>
                  </button>
                  <Tip label={it.dir ? t("git.openFolder") : t("git.openFile")}>
                    <button type="button" aria-label={t("git.openItem", { path: rel(it.path) })} onClick={(event) => { event.stopPropagation(); onReveal(it.path); }}><Ic.FolderOpen /></button>
                  </Tip>
                  {!it.dir && (
                    <Tip label={open ? t("git.collapseDiff") : t("git.diffHeadInline")}>
                      <button type="button" aria-label={t(open ? "git.collapseDiffFor" : "git.expandDiffFor", { path: rel(it.path) })} aria-expanded={open} onClick={(event) => { event.stopPropagation(); toggleDiff(occurrence); }}><Ic.Diff /></button>
                    </Tip>
                  )}
                  </div>
                  {open && !it.dir && <GitInlineDiff node={node} path={it.path} />}
                </li>
              })}
            </ul>
            {r.counts[k] > r.lists[k].length && <Message>{t("git.showingFirst", { cap: r.listCap, total: fmtNum(r.counts[k]) })}</Message>}
          </details>
        ) : null,
      )}
    </fieldset>
  );
}
