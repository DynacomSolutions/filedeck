import { Message, type ReportMessage } from "./Message";
import { useEffect, useId, useRef, useState } from "react";
import { SegmentedControl } from "./SegmentedControl";
import { api, fmtDate, fmtMode, fmtSize, stat, type Entry, type JobView, type PermsResult, type Props } from "./api";
import { useFolderJob } from "./FolderJobs";
import { sizeResult } from "./folderSizes";
import { backoff, classify, gaveUp, GONE_TEXT, UNREACHABLE_TEXT } from "./jobPoll";
import { SkeletonLines } from "./Skeleton";
import { Tip } from "./Tooltip";
import * as Ic from "lucide-react";
import { GitSection } from "./GitUi";
import { Dropdown } from "./Dropdown";
import { PrDiffSection } from "./PrDiff";
import { NodeHealth } from "./NodeHealth";
import { ViewLede } from "./TechnicalGlossary";
import { formatNumber, t as translate, useI18n, type MessageKey } from "./i18n";

type PropsTab = "details" | "git" | "permissions" | "health";
const PROP_TABS: { id: PropsTab; labelKey: MessageKey }[] = [
  { id: "details", labelKey: "props.tab.details" },
  { id: "git", labelKey: "props.tab.git" },
  { id: "permissions", labelKey: "props.tab.permissions" },
  { id: "health", labelKey: "props.tab.health" },
];

const TYPE_KEY: Record<Entry["type"], MessageKey> = { file: "props.type.file", dir: "props.type.dir", symlink: "props.type.symlink", other: "props.type.other" };
const GRID: [MessageKey, number, number, number][] = [
  ["props.perm.owner", 0o400, 0o200, 0o100],
  ["props.perm.group", 0o40, 0o20, 0o10],
  ["props.perm.others", 0o4, 0o2, 0o1],
];
const SPECIAL: [string, number, MessageKey][] = [
  ["setuid", 0o4000, "props.perm.setuidTip"],
  ["setgid", 0o2000, "props.perm.setgidTip"],
  ["sticky", 0o1000, "props.perm.stickyTip"],
];
/** The stored total of `path` from a cached `du` answer (null = nothing stored), as one line for the details list. */
export function storedSizeText(entries: Awaited<ReturnType<typeof api.duCached>>, path: string): string | null {
  const e = entries?.find((x) => x.path === path);
  if (!e) return null;
  const scanned = fmtDate(e.scannedAt);
  return translate("props.storedSize", { disk: fmtSize(e.diskBytes), files: formatNumber(e.files), dirs: formatNumber(e.dirs) }) + (scanned ? translate("props.measured", { date: scanned }) : "");
}
const octal = (m: number) => (m & 0o7777).toString(8).padStart(4, "0");
const live = (j: JobView) => j.state === "queued" || j.state === "running";

/** Poll a job on a node until it finishes. */
function useJob(node: string) {
  const [job, setJob] = useState<JobView | null>(null);
  const [waiting, setWaiting] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dead = useRef(false);
  useEffect(() => () => {
    dead.current = true;
    clearTimeout(timer.current);
  }, []);
  const watch = (first: JobView): Promise<JobView> =>
    new Promise((resolve) => {
      const step = (j: JobView, fails = 0, since = 0) => {
        if (dead.current) return resolve(j);
        setJob(j);
        setWaiting(fails > 0);
        if (!live(j)) return resolve(j);
        const fail = (error: string) => resolve({ ...j, state: "failed", error });
        timer.current = setTimeout(
          () =>
            void api.job(node, j.id).then(
              (n) => step(n),
              (e) => {
                const k = classify(e);
                if (k === "gone") return fail(GONE_TEXT);
                const t = Date.now();
                if (k === "other") return fail(translate("props.lostTrackJob"));
                if (fails > 0 && gaveUp(since, t)) return fail(UNREACHABLE_TEXT);
                step(j, fails + 1, fails > 0 ? since : t);
              },
            ),
          fails > 0 ? backoff(fails) : 400,
        );
      };
      step(first);
    });
  return { job, waiting, watch, cancel: () => job && live(job) && void api.cancelJob(node, job.id) };
}

/**
 * Details of one entry for the properties pane, with recursive size, chmod and chown. The pane remounts it (key) when the selection
 * changes. Folder size jobs belong to the app's jobs list.
 */
export function PropertiesPanel({ node, path, entry, onChanged, onStatus, gitTick = 0, onReveal, onDiffHead, onOpenWorktree, worktreeHref, selectedTab = "details", onTabChange }: { node: string; path: string; entry?: Entry; onChanged: () => void; onStatus: ReportMessage; gitTick?: number; onReveal?: (p: string) => void; onDiffHead?: (p: string) => void; onOpenWorktree?: (path: string) => void; worktreeHref?: (path: string) => string; selectedTab?: PropsTab; onTabChange: (tab: PropsTab) => void }) {
  const { t, formatNumber: fmtNum } = useI18n();
  const [p, setP] = useState<Props | null>(null);
  const [basic, setBasic] = useState<Entry | null>(entry ?? null);
  const [err, setErr] = useState("");
  const [mode, setMode] = useState(0);
  const [owner, setOwner] = useState("");
  const [group, setGroup] = useState("");
  const [scope, setScope] = useState<"all" | "files" | "dirs">("all");
  const [sizeError, setSizeError] = useState("");
  /** which field a change is being applied for (spinner next to it) */
  const [busy, setBusy] = useState<"mode" | "owner" | "group" | "tree" | null>(null);
  /** an error from the last permission change, shown next to the controls */
  const [permErr, setPermErr] = useState("");
  const [gitAvailable, setGitAvailable] = useState<boolean | null>(null);
  /** what is typed in the octal box while it is being edited (null = show the live mode) */
  const [oct, setOct] = useState<string | null>(null);
  const [ownerDraft, setOwnerDraft] = useState(false);
  const [groupDraft, setGroupDraft] = useState(false);
  const tabBase = useId().replace(/:/g, "");
  const tabIds = (id: PropsTab) => ({ tab: `${tabBase}-${id}-tab`, panel: `${tabBase}-${id}-panel` });
  const sizeJob = useFolderJob(node, path, p?.path);
  const permJob = useJob(node);
  const running = useRef({ node, perm: permJob.job });
  running.current = { node, perm: permJob.job };
  useEffect(
    () => () => {
      const r = running.current;
      if (r.perm && live(r.perm)) void api.cancelJob(r.node, r.perm.id).catch(() => undefined);
    },
    [],
  );

  const load = () =>
    api
      .props(node, path)
      .then((v) => {
        setP(v);
        setMode(v.mode);
        setOwner(v.owner ?? String(v.uid));
        setGroup(v.group ?? String(v.gid));
        setErr("");
      })
      .catch((e: Error) => {
        setErr(e.message);
        if (!entry) void stat(node, path).then(setBasic, () => undefined);
      });
  useEffect(() => {
    void load();
  }, [node, path]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDir = p?.type === "dir";
  const [stored, setStored] = useState<string | null>(null);
  useEffect(() => {
    if (!isDir) return;
    let live = true;
    api.duCached(node, path).then((v) => live && setStored(storedSizeText(v, path)), () => undefined);
    return () => {
      live = false;
    };
  }, [node, path, isDir]);

  const calc = async (fresh = false) => {
    setSizeError("");
    try {
      await sizeJob.start(fresh);
    } catch (e) {
      setSizeError((e as Error).message);
    }
  };
  const origOwner = p ? (p.owner ?? String(p.uid)) : "";
  const origGroup = p ? (p.group ?? String(p.gid)) : "";
  const modeChanged = p ? mode !== p.mode : false;
  const octOk = (v: string) => /^[0-7]{3,4}$/.test(v);
  /** Send one permission change (or, for a folder, the whole set to its contents) and reload what the node now reports. */
  const apply = async (field: NonNullable<typeof busy>, body: { mode?: number; owner?: string; group?: string }, tree = false) => {
    if (!p || busy !== null) return;
    // a control that is disabled while the request runs drops keyboard focus: give it back afterwards
    const had = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(field);
    setPermErr("");
    try {
      const r = await api.perms(node, { path, ...body, ...(tree ? { recursive: true, scope } : {}) });
      let res: PermsResult;
      if ("id" in r) {
        const done = await permJob.watch(r);
        if (done.state !== "done") throw new Error(done.error ?? t("props.jobState", { state: done.state }));
        res = done.result as unknown as PermsResult;
      } else res = r;
      onStatus(res.errors ? t("props.permsChangedErrors", { changed: res.changed, errors: res.errors }) : t("props.permsChanged", { changed: res.changed }));
      onChanged();
      await load();
    } catch (e) {
      setPermErr((e as Error).message);
      // the fields go back to what the node still reports
      setMode(p.mode);
      setOwner(origOwner);
      setGroup(origGroup);
    } finally {
      setBusy(null);
      setTimeout(() => had?.isConnected && !had.matches(":disabled") && document.activeElement === document.body && had.focus(), 0);
    }
  };
  /** Octal box: Enter or its Apply button applies a valid 3-4 digit value. */
  const commitOct = () => {
    if (oct === null) return;
    const v = oct;
    if (!octOk(v)) {
      setPermErr(t("props.invalidOctal"));
      return;
    }
    const m = parseInt(v, 8);
    setOct(null);
    setPermErr("");
    setMode(m);
    if (p && m !== p.mode) void apply("mode", { mode: m });
  };
  /** Owner and group apply only when explicitly committed with Enter or Apply. */
  const commitName = (field: "owner" | "group") => {
    if (!p) return;
    const v = (field === "owner" ? owner : group).trim();
    if (v === (field === "owner" ? origOwner : origGroup)) return field === "owner" ? setOwner(origOwner) : setGroup(origGroup);
    if (!v) return field === "owner" ? setOwner(origOwner) : setGroup(origGroup);
    void apply(field, { [field]: v });
  };
  const nameKeys = (field: "owner" | "group") => (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      field === "owner" ? setOwnerDraft(false) : setGroupDraft(false);
      commitName(field);
    }
    else if (e.key === "Escape") {
      e.preventDefault();
      if (field === "owner") { setOwner(origOwner); setOwnerDraft(false); }
      else { setGroup(origGroup); setGroupDraft(false); }
    }
  };
  const slot = (f: NonNullable<typeof busy>) => <span className="perm-spin" aria-hidden={busy !== f}>{busy === f && <Ic.Loader className="cmp-spin" role="status" aria-label={t("props.applying")} />}</span>;

  const type = p?.type ?? basic?.type;
  const rows: [string, React.ReactNode][] = [];
  const nm = p?.name ?? basic?.name;
  if (nm !== undefined) rows.push([t("props.field.name"), nm || "/"]);
  rows.push([t("props.field.location"), `${node}:${p?.path ?? basic?.path ?? path}`]);
  if (type) rows.push([t("props.field.type"), t(TYPE_KEY[type]) + ((p?.linkDir ?? basic?.linkDir) ? t("props.type.toFolder") : "")]);
  if (p?.linkTarget !== undefined) rows.push([t("props.field.linkTarget"), p.linkTarget || t("props.unreadable")]);
  const sz = p?.size ?? basic?.size;
  if (type && type !== "dir" && sz !== undefined) rows.push([t("props.field.size"), t("props.sizeDetail", { size: fmtSize(sz), bytes: fmtNum(sz) }) + (p && p.type === "file" ? t("props.onDisk", { disk: fmtSize(p.diskBytes) }) : "")]);
  const mt = p?.mtime ?? basic?.mtime;
  if (fmtDate(mt)) rows.push([t("props.field.modified"), fmtDate(mt)]);
  if (p) {
    rows.push([t("props.field.accessed"), fmtDate(p.atime)], [t("props.field.changed"), fmtDate(p.ctime)]);
    if (p.volume) rows.push([t("props.field.volume"), `${p.volume.mountpoint} · ${p.volume.fstype}${p.volume.network ? ` (${p.volume.netKind ?? t("props.network")})` : ""} · ${t("props.volumeFree", { free: fmtSize(p.volume.free), total: fmtSize(p.volume.total) })}`]);
    rows.push([t("props.field.inode"), `${p.ino} · ${t(p.nlink === 1 ? "props.linkOne" : "props.linkMany", { count: p.nlink })}`]);
  } else if (basic) rows.push([t("props.field.mode"), `${fmtMode(basic.mode, basic.type)}  ${octal(basic.mode)}`]);

  const sj = sizeJob.job;
  const size = sizeJob.starting ? undefined : sizeResult(sj);
  const permissionsAvailable = p ? p.type !== "other" : err ? false : null;
  /** the node itself (its root folder): its info panel also shows the node's health */
  const nodeRoot = path === "/";
  const activeTab: PropsTab = selectedTab === "git" && gitAvailable === true
    ? "git"
    : selectedTab === "permissions" && permissionsAvailable === true
      ? "permissions"
      : selectedTab === "health" && nodeRoot
        ? "health"
        : "details";
  const tabs = PROP_TABS.filter(({ id }) => id === "details" || (id === "git" && gitAvailable === true) || (id === "permissions" && permissionsAvailable === true) || (id === "health" && nodeRoot)).map(({ id, labelKey }) => ({ id, label: t(labelKey) }));
  return (
    <div className="pp" aria-busy={!p && !basic && !err}>
      {err && <Message kind="error">{err}</Message>}
      {!p && !basic && !err && <SkeletonLines lines={7} />}
      <SegmentedControl kind="tabs" tabIds={tabIds} label={t("props.sectionsAria")}
        options={tabs} value={activeTab} onChange={onTabChange} />
      <section id={tabIds("details").panel} className="props-tabpanel" role="tabpanel" aria-labelledby={tabIds("details").tab} tabIndex={0} hidden={activeTab !== "details"}>
      <dl className="props">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
        {isDir && stored && !size && (
          <div>
            <dt>{t("props.field.storedSize")}</dt>
            <dd data-testid="stored-size">{stored}</dd>
          </div>
        )}
        {isDir && (
          <div>
            <dt>{t("props.field.size")}</dt>
            <dd>
              {size ? (
                <span data-testid="folder-size">
                  {t("props.folderSizeDetail", { size: fmtSize(size.bytes), bytes: fmtNum(size.bytes), disk: fmtSize(size.diskBytes), files: fmtNum(size.files), dirs: fmtNum(size.dirs) })}
                  {size.symlinks > 0 && t("props.folderLinks", { count: fmtNum(size.symlinks) })}
                  {size.truncated && t("props.folderTruncated")}
                  {size.mountsSkipped > 0 && t("props.folderMountsSkipped", { count: size.mountsSkipped })}
                  {size.errors > 0 && t("props.folderErrors", { count: size.errors })}
                  {" "}<button type="button" onClick={() => void calc(true)}><Ic.RotateCw /> {t("props.rescan")}</button>
                </span>
              ) : sizeJob.starting || (sj && live(sj)) ? (
                <span>
                  {sj && live(sj) ? t("props.calculating", { entries: fmtNum(sj.progress.entries), size: fmtSize(sj.progress.bytes) }) : t("props.starting")}
                  {sj && live(sj) && sj.cancelable !== false && (
                    <button type="button" onClick={() => void sizeJob.cancel()?.catch((e: Error) => setSizeError(e.message))}><Ic.X /> {t("common.cancel")}</button>
                  )}
                </span>
              ) : (
                <button type="button" onClick={() => void calc()}><Ic.Calculator /> {sj?.state === "canceled" ? t("props.calculateAgain") : t("props.calculateSize")}</button>
              )}
              {(sizeError || sj?.state === "failed") && <span role="alert"> {sizeError || sj?.error || t("props.sizeFailed")}</span>}
            </dd>
          </div>
        )}
      </dl>
      {!p && (basic || err) && !err && <SkeletonLines lines={5} />}
      </section>
      {p && onReveal && onDiffHead && (
        <section id={tabIds("git").panel} className="props-tabpanel" role="tabpanel" aria-labelledby={tabIds("git").tab} tabIndex={0} hidden={activeTab !== "git"}>
          <GitSection node={node} path={path} tick={gitTick} onReveal={onReveal} onOpenWorktree={onOpenWorktree} worktreeHref={worktreeHref} onApplicability={setGitAvailable} extra={(root) => <PrDiffSection key={`${node}\0${root}`} node={node} root={root} />} />
        </section>
      )}
      {nodeRoot && (
        <section id={tabIds("health").panel} className="props-tabpanel" role="tabpanel" aria-labelledby={tabIds("health").tab} tabIndex={0} hidden={activeTab !== "health"}>
          {activeTab === "health" && <>
            <ViewLede>{t("props.healthLede")}</ViewLede>
            <NodeHealth node={node} />
          </>}
        </section>
      )}
      {p && p.type !== "other" && (
        <section id={tabIds("permissions").panel} className="props-tabpanel" role="tabpanel" aria-labelledby={tabIds("permissions").tab} tabIndex={0} hidden={activeTab !== "permissions"}>
        <fieldset className="perm" aria-busy={busy !== null}>
          <legend>{t("props.tab.permissions")}</legend>
          <table className="perm-grid">
            <thead>
              <tr><th><span className="visually-hidden">{t("props.perm.classSr")}</span></th><th>{t("props.perm.read")}</th><th>{t("props.perm.write")}</th><th>{t("props.perm.execute")}</th></tr>
            </thead>
            <tbody>
              {GRID.map(([whoKey, ...bits]) => {
                const who = t(whoKey);
                const actions = [t("props.perm.read"), t("props.perm.write"), t("props.perm.execute")];
                return (
                <tr key={whoKey}>
                  <th scope="row">{who}</th>
                  {bits.map((b, i) => (
                    <td key={b}>
                      <input type="checkbox" aria-label={`${who} ${actions[i]}`} disabled={p.type === "symlink" || busy !== null} checked={(mode & b) !== 0} onChange={(e) => (setOct(null), setMode((m) => (e.target.checked ? m | b : m & ~b)))} />
                    </td>
                  ))}
                </tr>
                );
              })}
            </tbody>
          </table>
          <div className="perm-row">
            <label className="perm-oct">
              {t("props.octal")}
              <input
                aria-label={t("props.octalAria")}
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                maxLength={4}
                value={oct ?? octal(mode)}
                aria-invalid={oct !== null && !octOk(oct)}
                disabled={p.type === "symlink"}
                readOnly={busy !== null}
                aria-describedby={permErr ? `${tabBase}-perm-err` : undefined}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => {
                  const v = e.target.value;
                  if (!/^[0-7]{0,4}$/.test(v)) return;
                  setOct(v);
                  if (octOk(v)) setMode(parseInt(v, 8)); // the grid follows while typing
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitOct();
                  }
                  else if (e.key === "Escape") {
                    e.preventDefault();
                    setOct(null);
                    setMode(p.mode);
                  }
                }}
                onBlur={() => {
                  if (oct !== null && !octOk(oct)) setPermErr(t("props.invalidOctal"));
                }}
              />
            </label>
            <span className="muted">{fmtMode(mode, p.type)}</span>
            {slot("mode")}
            <button type="button" aria-label={t("props.applyModeAria")} disabled={!modeChanged || busy !== null || (oct !== null && !octOk(oct))} onClick={() => (setOct(null), void apply("mode", { mode }))}><Ic.ShieldCheck /> {t("props.apply")}</button>
          </div>
          <details className="perm-special">
            <summary>{t("props.specialBits")}</summary>
            <div className="perm-row">
              {SPECIAL.map(([l, b, tipKey]) => (
                <Tip key={l} label={t(tipKey)}>
                  <label className="chk">
                    <input type="checkbox" disabled={p.type === "symlink" || busy !== null} checked={(mode & b) !== 0} onChange={(e) => (setOct(null), setMode((m) => (e.target.checked ? m | b : m & ~b)))} /> {l}
                  </label>
                </Tip>
              ))}
            </div>
          </details>
          <div className="perm-row">
            <div className="perm-name">
              <label htmlFor={`${tabBase}-owner`}>{t("props.perm.owner")}</label>
              <span className="perm-field">
                <input id={`${tabBase}-owner`} aria-describedby={permErr ? `${tabBase}-perm-err` : undefined} readOnly={busy !== null} value={owner} onChange={(e) => (setOwner(e.target.value), setOwnerDraft(true))} onKeyDown={nameKeys("owner")} />
                {slot("owner")}
              </span>
              <button type="button" aria-label={t("props.applyOwnerAria")} disabled={!ownerDraft || !owner.trim() || busy !== null} onClick={() => (setOwnerDraft(false), commitName("owner"))}>{t("props.apply")}</button>
            </div>
            <div className="perm-name">
              <label htmlFor={`${tabBase}-group`}>{t("props.perm.group")}</label>
              <span className="perm-field">
                <input id={`${tabBase}-group`} aria-describedby={permErr ? `${tabBase}-perm-err` : undefined} readOnly={busy !== null} value={group} onChange={(e) => (setGroup(e.target.value), setGroupDraft(true))} onKeyDown={nameKeys("group")} />
                {slot("group")}
              </span>
              <button type="button" aria-label={t("props.applyGroupAria")} disabled={!groupDraft || !group.trim() || busy !== null} onClick={() => (setGroupDraft(false), commitName("group"))}>{t("props.apply")}</button>
            </div>
          </div>
          <Message>{t("props.ownerGroupHelp")}</Message>
          {isDir && (
            <div className="perm-row">
              <Dropdown label={t("props.applyTo")} value={scope} onChange={(v) => setScope(v as typeof scope)} options={[
                { value: "all", label: t("props.scope.all") },
                { value: "files", label: t("props.scope.files") },
                { value: "dirs", label: t("props.scope.dirs") },
              ]} />
              <Tip label={t("props.applyToContentsTip")}>
                <button type="button" disabled={busy !== null} onClick={() => {
                  const target = scope === "files" ? t("props.scopeLower.files") : scope === "dirs" ? t("props.scopeLower.dirs") : t("props.scopeLower.all");
                  if (window.confirm(t("props.applyToContentsConfirm", { mode: octal(mode), owner: owner.trim() || origOwner, group: group.trim() || origGroup, target, path }))) {
                    void apply("tree", { mode, owner: owner.trim() || origOwner, group: group.trim() || origGroup }, true);
                  }
                }}><Ic.FolderTree /> {t("props.applyToContents")}</button>
              </Tip>
              {slot("tree")}
            </div>
          )}
          {permErr && <Message kind="error" id={`${tabBase}-perm-err`}>{permErr}</Message>}
          {permJob.job && live(permJob.job) && (
            <div className="muted">
              {t("props.applyingEntries", { entries: fmtNum(permJob.job.progress.entries) })}<button type="button" onClick={permJob.cancel}><Ic.X /> {t("common.cancel")}</button>
            </div>
          )}
        </fieldset>
        </section>
      )}
    </div>
  );
}

/** Several items selected: counts and the total size of the files among them. */
export function PropertiesMulti({ entries }: { entries: Entry[] }) {
  const { t, formatNumber: fmtNum } = useI18n();
  const dirs = entries.filter((e) => e.type === "dir" || e.linkDir).length;
  const files = entries.filter((e) => e.type === "file").length;
  const bytes = entries.reduce((n, e) => (e.type === "file" ? n + e.size : n), 0);
  return (
    <div className="pp">
      <dl className="props">
        <div><dt>{t("props.multi.selected")}</dt><dd>{t("props.multi.items", { count: fmtNum(entries.length) })}</dd></div>
        <div><dt>{t("props.multi.files")}</dt><dd>{fmtNum(files)} · {t("props.sizeDetail", { size: fmtSize(bytes), bytes: fmtNum(bytes) })}</dd></div>
        <div><dt>{t("props.multi.folders")}</dt><dd>{fmtNum(dirs)} <span className="muted">{t("props.multi.selectOneHint")}</span></dd></div>
      </dl>
    </div>
  );
}
