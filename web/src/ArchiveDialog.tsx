import { Message } from "./Message";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api, passwordState, type ArchiveFormat, type OverwritePolicy, type Pw } from "./api";
import { Tip } from "./Tooltip";
import "./archive.css";
import * as Ic from "lucide-react";
import { backdropClose, useDialogFocus } from "./dialogFocus";
import { Dropdown } from "./Dropdown";
import { passwordPromptText, type LockState, type PasswordTargetKind } from "./passwordPrompt";
import { useI18n, type MessageKey } from "./i18n";
export { passwordPromptText, type LockState, type PasswordTargetKind };

export function Modal({ title, onClose, wide, describedBy, children }: { title: string; onClose: () => void; wide?: boolean; /** id of the element holding the dialog's message */ describedBy?: string; children: React.ReactNode }) {
  const form = useRef<HTMLFormElement>(null);
  useDialogFocus(form);
  // A click on the backdrop closes the dialog, but not after a drag, and not once the user has typed something.
  const dirty = useRef(false);
  const latest = useRef(onClose);
  latest.current = onClose;
  const backdrop = useMemo(() => backdropClose(() => latest.current(), () => dirty.current), []);
  return (
    <div className="modal-back" role="presentation" {...backdrop}>
      <form
        ref={form}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={describedBy}
        tabIndex={-1}
        className={"modal" + (wide ? " wide" : "")}
        onInput={() => { dirty.current = true; }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
        onSubmit={(e) => e.preventDefault()}
      >
        <h2>{title}</h2>
        {children}
      </form>
    </div>
  );
}

export interface CompressGroup {
  node: string;
  dir: string;
  names: string[];
}

const FORMATS: { id: ArchiveFormat; label: string; hintKey: MessageKey; encrypt: boolean; split: boolean }[] = [
  { id: "zip", label: ".zip", hintKey: "arc.format.zip.hint", encrypt: true, split: true },
  { id: "7z", label: ".7z", hintKey: "arc.format.7z.hint", encrypt: true, split: true },
  { id: "tar.gz", label: ".tar.gz", hintKey: "arc.format.targz.hint", encrypt: false, split: false },
  { id: "tar.zst", label: ".tar.zst", hintKey: "arc.format.tarzst.hint", encrypt: false, split: false },
  { id: "tar.xz", label: ".tar.xz", hintKey: "arc.format.tarxz.hint", encrypt: false, split: false },
];
const LEVELS: { v: number; labelKey: MessageKey }[] = [
  { v: 0, labelKey: "arc.level.0" },
  { v: 1, labelKey: "arc.level.1" },
  { v: 3, labelKey: "arc.level.3" },
  { v: 5, labelKey: "arc.level.5" },
  { v: 7, labelKey: "arc.level.7" },
  { v: 9, labelKey: "arc.level.9" },
];
const UNITS = [
  { u: "MiB", n: 1024 ** 2 },
  { u: "GiB", n: 1024 ** 3 },
];

/** Compress the selection; items from several folders (or nodes) become one archive per folder. */
export function CompressDialog({ groups, onClose, onStatus }: { groups: CompressGroup[]; onClose: () => void; onStatus: (m: string) => void }) {
  const { t } = useI18n();
  const total = groups.reduce((n, g) => n + g.names.length, 0);
  const first = groups[0] ?? { node: "", dir: "/", names: [] };
  const [format, setFormat] = useState<ArchiveFormat>("zip");
  const [name, setName] = useState(total === 1 && first.names[0] ? first.names[0] : first.dir.split("/").filter(Boolean).pop() || "archive");
  const [level, setLevel] = useState(5);
  const [dest, setDest] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [hdr, setHdr] = useState(false);
  const [vol, setVol] = useState("");
  const [unit, setUnit] = useState(UNITS[0]!.n);
  const [excl, setExcl] = useState("");
  const [err, setErr] = useState("");
  /** the field a validation message is about; it gets aria-invalid and aria-describedby, and focus */
  const [errField, setErrField] = useState<"name" | "pw" | "pw2" | "vol" | null>(null);
  const errId = useId();
  const fieldRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const bad = (field: "name" | "pw" | "pw2" | "vol", msg: string) => {
    setErrField(field);
    setErr(msg);
    fieldRefs.current[field]?.focus();
  };
  const fieldErr = (field: string) => ({ "aria-invalid": errField === field && !!err || undefined, "aria-describedby": errField === field && err ? errId : undefined });
  const [busy, setBusy] = useState(false);
  const spec = FORMATS.find((f) => f.id === format)!;
  const canHdr = format === "7z" && pw !== "";
  const go = async () => {
    setErr("");
    setErrField(null);
    const volBytes = vol.trim() === "" ? undefined : Math.round(Number(vol) * unit);
    if (spec.encrypt && pw !== pw2) return bad("pw2", t("arc.pwMismatch"));
    if (/[\r\n]/.test(pw)) return bad("pw", t("arc.pwLineBreak"));
    if (format === "zip" && /[^\x20-\x7e]/.test(pw)) return bad("pw", t("arc.pwZipAscii"));
    if (volBytes !== undefined && (!Number.isFinite(volBytes) || volBytes < 64 * 1024)) return bad("vol", t("arc.volTooSmall"));
    const exclude = excl.split("\n").map((x) => x.trim()).filter(Boolean);
    setBusy(true);
    try {
      for (const [i, g] of groups.entries()) {
        const j = await api.startCompress(
          g.node,
          g.dir,
          g.names,
          format,
          groups.length > 1 ? `${name}-${i + 1}` : name,
          {
            level,
            ...(exclude.length ? { exclude } : {}),
            ...(dest.trim() ? { destDir: dest.trim() } : {}),
            ...(spec.split && volBytes ? { splitBytes: volBytes } : {}),
            ...(canHdr && hdr ? { encryptHeaders: true } : {}),
          },
          spec.encrypt && pw ? { password: pw } : undefined,
        );
        onStatus(t("arc.started", { title: j.title }));
      }
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={total === 1 && first.names[0] ? t("arc.compressOne", { name: first.names[0] }) : t("arc.compressMany", { count: total })} onClose={onClose} wide>
      <div className="ad-grid">
        <label>
          {t("arc.archiveName")}
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          {t("props.field.location")}
          <input value={dest} placeholder={groups.length > 1 ? t("arc.nextToEach") : first.dir} onChange={(e) => setDest(e.target.value)} />
        </label>
        <label>
          {t("arc.format")}
          <Dropdown label={t("arc.format")} value={format} onChange={(v) => setFormat(v as ArchiveFormat)} options={FORMATS.map((f) => ({ value: f.id, label: f.label }))} />
        </label>
        <label>
          {t("arc.compressionLevel")}
          <Dropdown label={t("arc.compressionLevel")} value={String(level)} onChange={(v) => setLevel(Number(v))} options={LEVELS.map((l) => ({ value: String(l.v), label: t(l.labelKey), disabled: l.v === 0 && !FORMATS.find((f) => f.id === format)!.encrypt }))} />
        </label>
        <label>
          {t("arc.password")}
          <input ref={(el) => { fieldRefs.current.pw = el; }} {...fieldErr("pw")} type="password" autoComplete="new-password" value={pw} disabled={!spec.encrypt} placeholder={spec.encrypt ? t("arc.optional") : t("arc.notForFormat")} onChange={(e) => setPw(e.target.value)} />
        </label>
        <label>
          {t("arc.repeatPassword")}
          <input ref={(el) => { fieldRefs.current.pw2 = el; }} {...fieldErr("pw2")} type="password" autoComplete="new-password" value={pw2} disabled={!spec.encrypt || pw === ""} onChange={(e) => setPw2(e.target.value)} />
        </label>
        <label className="chk ad-span">
          <input type="checkbox" checked={canHdr && hdr} disabled={!canHdr} onChange={(e) => setHdr(e.target.checked)} /> {t("arc.encryptHeaders")}
        </label>
        <label>
          {t("arc.splitVolumes")}
          <span className="ad-row">
            <input ref={(el) => { fieldRefs.current.vol = el; }} {...fieldErr("vol")} type="number" min={0} step="any" inputMode="decimal" value={vol} disabled={!spec.split} placeholder={spec.split ? t("arc.noSplitting") : t("arc.zip7zOnly")} onChange={(e) => setVol(e.target.value)} />
            <Dropdown label={t("arc.volumeUnitAria")} value={String(unit)} disabled={!spec.split} onChange={(v) => setUnit(Number(v))} options={UNITS.map((u) => ({ value: String(u.n), label: u.u }))} />
          </span>
        </label>
        <label className="ad-excl">
          {t("arc.excludePatterns")}
          <textarea rows={3} value={excl} placeholder={"*.log\nnode_modules"} spellCheck={false} onChange={(e) => setExcl(e.target.value)} />
        </label>
      </div>
      <p className="muted ad-note">
        {t(spec.hintKey)}
        {groups.length > 1 ? t("arc.multiFoldersNote", { count: groups.length }) : ""}
      </p>
      <Message kind="error" id={errId}>{err}</Message>
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> {t("common.cancel")}</button>
        <button type="submit" disabled={busy || total === 0} onClick={() => void go()}><Ic.Archive /> {t("arc.compressAction")}</button>
      </div>
    </Modal>
  );
}

/** Password row for a locked archive, PDF, or network source; `state` says why it is shown. */
export function PasswordInput({ value, onChange, state, disabled, label, targetKind = "archive", targetName, errorId }: { value: string; onChange: (v: string) => void; state: LockState; disabled?: boolean; label?: string; targetKind?: PasswordTargetKind; targetName?: string; /** id of an error message about this password; sets aria-invalid and aria-describedby */ errorId?: string }) {
  const copy = passwordPromptText(state, targetKind, targetName, label);
  return (
    <label className="ad-pw">
      <span className="ad-pw-label">{copy.label}</span>
      <span className="ad-pw-in">
        {state === "none" ? <Ic.LockOpen aria-hidden="true" /> : state === "saved" ? <Ic.KeyRound aria-hidden="true" /> : <Ic.Lock aria-hidden="true" />}
        <input
          type="password"
          autoComplete="off"
          aria-invalid={errorId ? true : undefined}
          aria-describedby={errorId}
          value={value}
          disabled={disabled ?? (state === "none" || state === "saved")}
          placeholder={copy.placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      </span>
    </label>
  );
}

/** Remember / folder switches shown under a password field. Unticked, the hub keeps the password encrypted for a sliding window (24 h at most). */
export function RememberOptions({ remember, setRemember, folder, setFolder, disabled }: { remember: boolean; setRemember: (v: boolean) => void; folder: boolean; setFolder: (v: boolean) => void; disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="ad-rem">
      <Tip label={t("arc.rememberTip")}>
        <label className="chk">
          <input type="checkbox" checked={remember} disabled={disabled} onChange={(e) => setRemember(e.target.checked)} /> {t("arc.remember")}
        </label>
      </Tip>
      <Tip label={t("arc.folderTip")}>
        <label className="chk">
          <input type="checkbox" checked={folder} disabled={disabled} onChange={(e) => setFolder(e.target.checked)} /> {t("arc.useForFolder")}
        </label>
      </Tip>
    </div>
  );
}

export function ExtractDialog({
  node,
  archive,
  defaultDest,
  entries,
  password: initialPw,
  onClose,
  onStatus,
}: {
  node: string;
  archive: string;
  defaultDest: string;
  /** archive entries chosen in the archive browser; empty or missing extracts everything */
  entries?: string[];
  password?: Pw;
  onClose: () => void;
  onStatus: (m: string) => void;
}) {
  const { t } = useI18n();
  const [dest, setDest] = useState(defaultDest);
  const [sub, setSub] = useState(!entries?.length);
  const [policy, setPolicy] = useState<OverwritePolicy>("rename");
  const [pw, setPw] = useState(initialPw?.password ?? "");
  const [remember, setRemember] = useState(initialPw?.remember ?? false);
  const [folder, setFolder] = useState(initialPw?.folder ?? false);
  const [lock, setLock] = useState<LockState>(initialPw ? "required" : "none");
  const [err, setErr] = useState("");
  const [errAbout, setErrAbout] = useState<"pw" | "dest">("dest");
  const errId = useId();
  const [busy, setBusy] = useState(false);
  // Detect protection up front: the password row switches on instead of failing the job later.
  useEffect(() => {
    let live = true;
    api
      .archiveList(node, archive, initialPw, 1)
      .then((d) => live && d.encrypted && setLock(d.usedSaved ? "saved" : "required"))
      .catch((e) => live && passwordState(e) && setLock("required"));
    return () => {
      live = false;
    };
  }, [node, archive, initialPw]);
  const go = async () => {
    setErr("");
    setBusy(true);
    try {
      const j = await api.startExtract(node, archive, dest, sub, { overwrite: policy, ...(entries?.length ? { entries } : {}) }, lock !== "none" && lock !== "saved" && pw ? { password: pw, remember, folder } : undefined);
      onStatus(t("arc.started", { title: j.title }));
      onClose();
    } catch (e) {
      const st = passwordState(e);
      if (st) setLock(st);
      setErrAbout(st ? "pw" : "dest");
      setErr(st === "incorrect" ? t("pdf.wrongPassword") : st === "required" ? t("arc.enterPassword") : (e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={t("arc.extractTitle", { name: archive.split("/").pop() ?? archive })} onClose={onClose}>
      {!!entries?.length && <p className="muted ad-note">{t("arc.extractSelectedNote", { count: entries.length })}</p>}
      <label>
        {t("arc.destFolder")}
        <input autoFocus value={dest} aria-invalid={!!err && errAbout === "dest" || undefined} aria-describedby={err && errAbout === "dest" ? errId : undefined} onChange={(e) => setDest(e.target.value)} />
      </label>
      <label className="chk">
        <input type="checkbox" checked={sub} onChange={(e) => setSub(e.target.checked)} /> {t("arc.newSubfolder")}
      </label>
      <label>
        {t("arc.ifExists")}
        <Dropdown label={t("arc.ifExists")} value={policy} onChange={(v) => setPolicy(v as OverwritePolicy)} options={[
          { value: "rename", label: t("arc.policy.rename") },
          { value: "overwrite", label: t("arc.policy.overwrite") },
          { value: "skip", label: t("arc.policy.skip") },
        ]} />
      </label>
      <PasswordInput value={pw} onChange={setPw} state={lock} targetKind="archive" targetName={archive.split("/").pop()} errorId={err && errAbout === "pw" ? errId : undefined} />
      <div className="ad-saved">
        {lock === "saved" ? (
          <button type="button" onClick={() => setLock("required")}><Ic.KeyRound /> {t("arc.useDifferentPw")}</button>
        ) : (
          <RememberOptions remember={remember} setRemember={setRemember} folder={folder} setFolder={setFolder} disabled={lock === "none"} />
        )}
      </div>
      <Message kind="error" id={errId}>{err}</Message>
      <div className="modal-actions">
        <button type="button" onClick={onClose}><Ic.X /> {t("common.cancel")}</button>
        <button type="submit" disabled={busy} onClick={() => void go()}><Ic.PackageOpen /> {t("arc.extractAction")}</button>
      </div>
    </Modal>
  );
}
