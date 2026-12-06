import { Message, type ReportMessage } from "./Message";
import { useEffect, useId, useRef, useState } from "react";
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

type PropsTab = "details" | "git" | "permissions" | "health";
const PROP_TABS: { id: PropsTab; label: string }[] = [
  { id: "details", label: "Details" },
  { id: "git", label: "Git" },
  { id: "permissions", label: "Permissions" },
  { id: "health", label: "Health" },
];

const TYPE: Record<Entry["type"], string> = { file: "File", dir: "Folder", symlink: "Symbolic link", other: "Special file" };
const GRID: [string, number, number, number][] = [
  ["Owner", 0o400, 0o200, 0o100],
  ["Group", 0o40, 0o20, 0o10],
  ["Others", 0o4, 0o2, 0o1],
];
const SPECIAL: [string, number, string][] = [
  ["setuid", 0o4000, "Run the file with its owner's rights instead of the user's (a program bit; it does not change the owner)"],
  ["setgid", 0o2000, "Run the file with its group's rights; on a folder, new files inherit the folder's group (it does not change the group)"],
  ["sticky", 0o1000, "On a shared folder, only a file's owner can delete or rename it"],
];
/** The stored total of `path` from a cached `du` answer (null = nothing stored), as one line for the details list. */
export function storedSizeText(entries: Awaited<ReturnType<typeof api.duCached>>, path: string): string | null {
  const e = entries?.find((x) => x.path === path);
  if (!e) return null;
  return `${fmtSize(e.diskBytes)} on disk · ${e.files.toLocaleString()} file(s), ${e.dirs.toLocaleString()} folder(s)` + (fmtDate(e.scannedAt) ? ` · measured ${fmtDate(e.scannedAt)}` : "");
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
                if (k === "other") return fail("lost track of the job");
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
  const tabRefs = useRef<Partial<Record<PropsTab, HTMLButtonElement | null>>>({});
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
        if (done.state !== "done") throw new Error(done.error ?? `job ${done.state}`);
        res = done.result as unknown as PermsResult;
      } else res = r;
      onStatus(`Permissions changed on ${res.changed} item(s)${res.errors ? `, ${res.errors} could not be changed` : ""}`);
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
      setPermErr("Enter a three or four digit octal mode, using digits 0 to 7.");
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
  const slot = (f: NonNullable<typeof busy>) => <span className="perm-spin" aria-hidden={busy !== f}>{busy === f && <Ic.Loader className="cmp-spin" role="status" aria-label="Applying" />}</span>;

  const type = p?.type ?? basic?.type;
  const rows: [string, React.ReactNode][] = [];
  const nm = p?.name ?? basic?.name;
  if (nm !== undefined) rows.push(["Name", nm || "/"]);
  rows.push(["Location", `${node}:${p?.path ?? basic?.path ?? path}`]);
  if (type) rows.push(["Type", TYPE[type] + ((p?.linkDir ?? basic?.linkDir) ? " (to a folder)" : "")]);
  if (p?.linkTarget !== undefined) rows.push(["Link target", p.linkTarget || "(unreadable)"]);
  const sz = p?.size ?? basic?.size;
  if (type && type !== "dir" && sz !== undefined) rows.push(["Size", `${fmtSize(sz)} (${sz.toLocaleString()} bytes)` + (p && p.type === "file" ? ` · ${fmtSize(p.diskBytes)} on disk` : "")]);
  const mt = p?.mtime ?? basic?.mtime;
  if (fmtDate(mt)) rows.push(["Modified", fmtDate(mt)]);
  if (p) {
    rows.push(["Accessed", fmtDate(p.atime)], ["Changed", fmtDate(p.ctime)]);
    if (p.volume) rows.push(["Volume", `${p.volume.mountpoint} · ${p.volume.fstype}${p.volume.network ? ` (${p.volume.netKind ?? "network"})` : ""} · ${fmtSize(p.volume.free)} free of ${fmtSize(p.volume.total)}`]);
    rows.push(["Inode", `${p.ino} · ${p.nlink} link${p.nlink === 1 ? "" : "s"}`]);
  } else if (basic) rows.push(["Mode", `${fmtMode(basic.mode, basic.type)}  ${octal(basic.mode)}`]);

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
  const tabs = PROP_TABS.filter(({ id }) => id === "details" || (id === "git" && gitAvailable === true) || (id === "permissions" && permissionsAvailable === true) || (id === "health" && nodeRoot));
  const tabKey = (e: React.KeyboardEvent<HTMLButtonElement>, current: PropsTab) => {
    const at = tabs.findIndex((tab) => tab.id === current);
    const next = e.key === "ArrowRight" ? (at + 1) % tabs.length
      : e.key === "ArrowLeft" ? (at + tabs.length - 1) % tabs.length
        : e.key === "Home" ? 0
          : e.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const tab = tabs[next]!.id;
    onTabChange(tab);
    tabRefs.current[tab]?.focus();
  };
  return (
    <div className="pp" role="region" aria-label={`Properties of ${path.slice(path.lastIndexOf("/") + 1) || "/"}`} aria-busy={!p && !basic && !err}>
      {err && <Message kind="error">{err}</Message>}
      {!p && !basic && !err && <SkeletonLines lines={7} />}
      <div className="props-tabs" role="tablist" aria-label="Properties sections">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            ref={(el) => { tabRefs.current[id] = el; }}
            type="button"
            id={`${tabBase}-${id}-tab`}
            role="tab"
            aria-selected={activeTab === id}
            aria-controls={`${tabBase}-${id}-panel`}
            tabIndex={activeTab === id ? 0 : -1}
            className={activeTab === id ? "on" : ""}
            onClick={() => onTabChange(id)}
            onKeyDown={(e) => tabKey(e, id)}
          >{label}</button>
        ))}
      </div>
      <section id={`${tabBase}-details-panel`} className="props-tabpanel" role="tabpanel" aria-labelledby={`${tabBase}-details-tab`} tabIndex={0} hidden={activeTab !== "details"}>
      <dl className="props">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
        {isDir && stored && !size && (
          <div>
            <dt>Stored size</dt>
            <dd data-testid="stored-size">{stored}</dd>
          </div>
        )}
        {isDir && (
          <div>
            <dt>Size</dt>
            <dd>
              {size ? (
                <span data-testid="folder-size">
                  {fmtSize(size.bytes)} ({size.bytes.toLocaleString()} bytes) · {fmtSize(size.diskBytes)} on disk · {size.files.toLocaleString()} file(s), {size.dirs.toLocaleString()} folder(s)
                  {size.symlinks > 0 && `, ${size.symlinks.toLocaleString()} link(s)`}
                  {size.truncated && " · stopped at the entry limit, so this is a lower bound"}
                  {size.mountsSkipped > 0 && ` · ${size.mountsSkipped} other filesystem(s) not counted`}
                  {size.errors > 0 && ` · ${size.errors} unreadable`}
                  {" "}<button type="button" onClick={() => void calc(true)}><Ic.RotateCw /> Rescan</button>
                </span>
              ) : sizeJob.starting || (sj && live(sj)) ? (
                <span>
                  {sj && live(sj) ? `Calculating… ${sj.progress.entries.toLocaleString()} entries, ${fmtSize(sj.progress.bytes)} ` : "Starting… "}
                  {sj && live(sj) && sj.cancelable !== false && (
                    <button type="button" onClick={() => void sizeJob.cancel()?.catch((e: Error) => setSizeError(e.message))}><Ic.X /> Cancel</button>
                  )}
                </span>
              ) : (
                <button type="button" onClick={() => void calc()}><Ic.Calculator /> {sj?.state === "canceled" ? "Calculate again" : "Calculate size"}</button>
              )}
              {(sizeError || sj?.state === "failed") && <span role="alert"> {sizeError || sj?.error || "Size calculation failed"}</span>}
            </dd>
          </div>
        )}
      </dl>
      {!p && (basic || err) && !err && <SkeletonLines lines={5} />}
      </section>
      {p && onReveal && onDiffHead && (
        <section id={`${tabBase}-git-panel`} className="props-tabpanel" role="tabpanel" aria-labelledby={`${tabBase}-git-tab`} tabIndex={0} hidden={activeTab !== "git"}>
          <GitSection node={node} path={path} tick={gitTick} onReveal={onReveal} onOpenWorktree={onOpenWorktree} worktreeHref={worktreeHref} onApplicability={setGitAvailable} extra={(root) => <PrDiffSection key={`${node}\0${root}`} node={node} root={root} />} />
        </section>
      )}
      {nodeRoot && (
        <section id={`${tabBase}-health-panel`} className="props-tabpanel" role="tabpanel" aria-labelledby={`${tabBase}-health-tab`} tabIndex={0} hidden={activeTab !== "health"}>
          {activeTab === "health" && <>
            <ViewLede>Check size scans, the watcher and the event journal on this node.</ViewLede>
            <NodeHealth node={node} />
          </>}
        </section>
      )}
      {p && p.type !== "other" && (
        <section id={`${tabBase}-permissions-panel`} className="props-tabpanel" role="tabpanel" aria-labelledby={`${tabBase}-permissions-tab`} tabIndex={0} hidden={activeTab !== "permissions"}>
        <fieldset className="perm" aria-busy={busy !== null}>
          <legend>Permissions</legend>
          <table className="perm-grid">
            <thead>
              <tr><th><span className="visually-hidden">Class</span></th><th>Read</th><th>Write</th><th>Execute</th></tr>
            </thead>
            <tbody>
              {GRID.map(([who, ...bits]) => (
                <tr key={who}>
                  <th scope="row">{who}</th>
                  {bits.map((b, i) => (
                    <td key={b}>
                      <input type="checkbox" aria-label={`${who} ${["read", "write", "execute"][i]}`} disabled={p.type === "symlink" || busy !== null} checked={(mode & b) !== 0} onChange={(e) => (setOct(null), setMode((m) => (e.target.checked ? m | b : m & ~b)))} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <div className="perm-row">
            <label className="perm-oct">
              Octal
              <input
                aria-label="Octal mode"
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
                  if (oct !== null && !octOk(oct)) setPermErr("Enter a three or four digit octal mode, using digits 0 to 7.");
                }}
              />
            </label>
            <span className="muted">{fmtMode(mode, p.type)}</span>
            {slot("mode")}
            <button type="button" aria-label="Apply mode" disabled={!modeChanged || busy !== null || (oct !== null && !octOk(oct))} onClick={() => (setOct(null), void apply("mode", { mode }))}><Ic.ShieldCheck /> Apply</button>
          </div>
          <details className="perm-special">
            <summary>Special bits</summary>
            <div className="perm-row">
              {SPECIAL.map(([l, b, tip]) => (
                <Tip key={l} label={tip}>
                  <label className="chk">
                    <input type="checkbox" disabled={p.type === "symlink" || busy !== null} checked={(mode & b) !== 0} onChange={(e) => (setOct(null), setMode((m) => (e.target.checked ? m | b : m & ~b)))} /> {l}
                  </label>
                </Tip>
              ))}
            </div>
          </details>
          <div className="perm-row">
            <div className="perm-name">
              <label htmlFor={`${tabBase}-owner`}>Owner</label>
              <span className="perm-field">
                <input id={`${tabBase}-owner`} aria-describedby={permErr ? `${tabBase}-perm-err` : undefined} readOnly={busy !== null} value={owner} onChange={(e) => (setOwner(e.target.value), setOwnerDraft(true))} onKeyDown={nameKeys("owner")} />
                {slot("owner")}
              </span>
              <button type="button" aria-label="Apply owner" disabled={!ownerDraft || !owner.trim() || busy !== null} onClick={() => (setOwnerDraft(false), commitName("owner"))}>Apply</button>
            </div>
            <div className="perm-name">
              <label htmlFor={`${tabBase}-group`}>Group</label>
              <span className="perm-field">
                <input id={`${tabBase}-group`} aria-describedby={permErr ? `${tabBase}-perm-err` : undefined} readOnly={busy !== null} value={group} onChange={(e) => (setGroup(e.target.value), setGroupDraft(true))} onKeyDown={nameKeys("group")} />
                {slot("group")}
              </span>
              <button type="button" aria-label="Apply group" disabled={!groupDraft || !group.trim() || busy !== null} onClick={() => (setGroupDraft(false), commitName("group"))}>Apply</button>
            </div>
          </div>
          <Message>Owner and group changes apply when you press Enter or choose Apply. Names come from the host; a number is taken as an id.</Message>
          {isDir && (
            <div className="perm-row">
              <Dropdown label="Apply to" value={scope} onChange={(v) => setScope(v as typeof scope)} options={[
                { value: "all", label: "Files and folders" },
                { value: "files", label: "Files only" },
                { value: "dirs", label: "Folders only" },
              ]} />
              <Tip label="Set the mode, owner and group shown above on the selected files or folders inside this folder">
                <button type="button" disabled={busy !== null} onClick={() => {
                  const target = scope === "files" ? "files only" : scope === "dirs" ? "folders only" : "files and folders";
                  if (window.confirm(`Apply mode ${octal(mode)}, owner ${owner.trim() || origOwner}, and group ${group.trim() || origGroup} to ${target} inside ${path}? This changes permissions on every matching item.`)) {
                    void apply("tree", { mode, owner: owner.trim() || origOwner, group: group.trim() || origGroup }, true);
                  }
                }}><Ic.FolderTree /> Apply to contents</button>
              </Tip>
              {slot("tree")}
            </div>
          )}
          {permErr && <Message kind="error" id={`${tabBase}-perm-err`}>{permErr}</Message>}
          {permJob.job && live(permJob.job) && (
            <div className="muted">
              Applying... {permJob.job.progress.entries.toLocaleString()} entries <button type="button" onClick={permJob.cancel}><Ic.X /> Cancel</button>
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
  const dirs = entries.filter((e) => e.type === "dir" || e.linkDir).length;
  const files = entries.filter((e) => e.type === "file").length;
  const bytes = entries.reduce((n, e) => (e.type === "file" ? n + e.size : n), 0);
  return (
    <div className="pp" role="region" aria-label={`Properties of ${entries.length.toLocaleString()} items`}>
      <dl className="props">
        <div><dt>Selected</dt><dd>{entries.length.toLocaleString()} items</dd></div>
        <div><dt>Files</dt><dd>{files.toLocaleString()} · {fmtSize(bytes)} ({bytes.toLocaleString()} bytes)</dd></div>
        <div><dt>Folders</dt><dd>{dirs.toLocaleString()} <span className="muted">(select one folder to calculate its size)</span></dd></div>
      </dl>
    </div>
  );
}
