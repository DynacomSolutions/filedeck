import { Message } from "./Message";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import * as Ic from "lucide-react";
import { Tip } from "./Tooltip";
import { Modal } from "./ArchiveDialog";
import { endAccountSessions, endSession, listSessions, sessionsByAccount, type SessionInfo } from "./admin";
import type { Account } from "./auth";
import { fmtDate } from "./fmtDate";
import { useI18n } from "./i18n";
import { methodView } from "./sessionMethod";
import "./archive.css";
import "./accounts.css";
import "./sessions.css";

/** How often the list reads again while its tab is shown. */
export const REFRESH_MS = 30_000;

type Ask = { one: SessionInfo } | { all: { kind: "sys" | "virt"; name: string } };

/**
 * Who is signed in (administrators only): one row per session, grouped by account. "End" ends one session (its jobs go on); "End all
 * sessions" ends every session of an account and cancels its jobs. Ending the caller's own session, or all of one's own account,
 * asks first and then reloads the page. The list reads again after each action and every 30 s for as long as this tab is mounted.
 * Addresses and names are untrusted text: React text, in <bdi>.
 */
export function SessionsTab({ account }: { account: Account }) {
  const { t } = useI18n();
  const uid = useId();
  const [list, setList] = useState<SessionInfo[] | null>(null);
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");
  const [asking, setAsking] = useState<Ask | null>(null);
  const [busy, setBusy] = useState("");
  const sending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);

  const load = useCallback(() => {
    listSessions().then(
      (l) => alive.current && (setList(l), setErr("")),
      (e: Error) => alive.current && setErr(e.message),
    );
  }, []);
  useEffect(() => {
    alive.current = true;
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [load]);

  const isMine = (kind: string, name: string) => account.kind === kind && account.name === name;

  /** Runs one ended-session call after its confirm. `reload`: the caller's own session goes with it, so the page loads afresh. */
  const run = async (what: string, call: () => Promise<void>, reload: boolean, done: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(what);
    setErr("");
    try {
      await call();
      if (reload) {
        location.reload();
        return;
      }
      setAsking(null);
      setStatus(done);
      load();
      // the row (and the button that opened the confirm) may be gone: focus goes to the heading
      requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }));
    } catch (e) {
      setErr((e as Error).message);
      setAsking(null);
    } finally {
      sending.current = false;
      setBusy("");
    }
  };

  const groups = list ? sessionsByAccount(list) : [];
  const kindLabel = (k: "sys" | "virt") => (k === "sys" ? t("sess.kindSystem") : t("sess.kindVirtual"));

  return (
    <div className="sess-view">
      <section className="set-sec sess-list" aria-labelledby={`${uid}-h`} inert={asking !== null || undefined}>
        <h2 id={`${uid}-h`} ref={heading} tabIndex={-1}>{t("sess.title")}</h2>
        <p className="muted">{t("sess.desc")}</p>
        <div className="vault-bar">
          <Tip label={t("acc.refreshTip")}><button type="button" onClick={load}><Ic.RefreshCw aria-hidden="true" /> {t("common.refresh")}</button></Tip>
          <span className="muted vault-count">{list ? (list.length === 1 ? t("sess.countOne") : t("sess.countMany", { count: list.length })) : err ? "" : t("common.loading")}</span>
        </div>
        <div className="acc-status" role="status">{status}</div>
        {err && <Message kind="error">{err}</Message>}
        <div className="vault-wrap" role="region" aria-label={t("sess.tableAria")} tabIndex={0}>
          <table className="ft sess-table">
            <thead>
              <tr>
                <th>{t("sess.colAccount")}</th>
                <th>{t("sess.colSignedIn")}</th>
                <th>{t("sess.colMethod")}</th>
                <th>{t("sess.colLastUsed")}</th>
                <th>{t("sess.colAddress")}</th>
                <th>{t("sess.colNotes")}</th>
                <th className="sess-c-act"><span className="visually-hidden">{t("acc.colActions")}</span></th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={`${g.kind}:${g.name}`}>
                <tr>
                  <th scope="rowgroup" colSpan={7} className="sess-group">
                    <span className="sess-group-in">
                      <span><bdi>{g.name}</bdi> <span className="pill">{kindLabel(g.kind)}</span></span>
                      <span className="sess-spacer" />
                      <button type="button" className="danger" disabled={busy !== ""} aria-label={t("sess.endAllAria", { name: g.name })} onClick={() => setAsking({ all: { kind: g.kind, name: g.name } })}>
                        <Ic.LogOut aria-hidden="true" /> {t("sess.endAll")}
                      </button>
                    </span>
                  </th>
                </tr>
                {g.sessions.map((s) => (
                  <tr key={s.id}>
                    <td className="acc-c-name"><bdi>{s.name}</bdi></td>
                    <td>{fmtDate(s.created)}</td>
                    <td className="sess-method"><Method s={s} /></td>
                    <td>{fmtDate(s.lastUsed)}</td>
                    <td className="sess-addr">{s.address ? <bdi>{s.address}</bdi> : <span className="muted">{t("sess.unknown")}</span>}</td>
                    <td>
                      {s.current && <span className="pill">{t("sess.thisSession")}</span>}
                      {s.asRootUntil !== undefined && <span className="pill">{t("sess.actingAsRoot")}</span>}
                    </td>
                    <td className="sess-c-act">
                      <button type="button" disabled={busy !== ""} onClick={() => (s.current ? setAsking({ one: s }) : void run(`end-${s.id}`, () => endSession(s.id), false, t("sess.endedOne", { name: s.name })))}>
                        <Ic.X aria-hidden="true" /> {t("sess.end")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
            {list && list.length === 0 && (
              <tbody>
                <tr><td colSpan={7} className="muted vault-empty">{t("sess.empty")}</td></tr>
              </tbody>
            )}
          </table>
        </div>
      </section>
      {asking && "one" in asking && (
        <ConfirmDialog
          title={t("sess.endOwnTitle")}
          busy={busy !== ""}
          confirm={t("sess.endSession")}
          onClose={() => setAsking(null)}
          onConfirm={() => void run("self", () => endSession(asking.one.id), true, "")}
        >
          {t("sess.endOwnBody")}
        </ConfirmDialog>
      )}
      {asking && "all" in asking && (
        <ConfirmDialog
          title={t("sess.endAll")}
          busy={busy !== ""}
          confirm={t("sess.endAll")}
          onClose={() => setAsking(null)}
          onConfirm={() => {
            const a = asking.all;
            void run("all", () => endAccountSessions(a.kind, a.name), isMine(a.kind, a.name), t("sess.endedAll", { name: a.name }));
          }}
        >
          {t("sess.endAllBefore")}<bdi>{asking.all.name}</bdi>{t("sess.endAllAfter")}
          {isMine(asking.all.kind, asking.all.name) ? t("sess.endAllSelf") : ""}
        </ConfirmDialog>
      )}
    </div>
  );
}

/** How a session signed in (`methodView`), with the login or tag that matched and the device, each in <bdi>. */
function Method({ s }: { s: SessionInfo }) {
  const { t } = useI18n();
  const m = methodView(s);
  if (m.label === "Unknown") return <span className="muted">{t("sess.unknown")}</span>;
  return (
    <>
      {m.label}
      {m.subject && <span className="muted sess-sub"><bdi>{m.subject}</bdi></span>}
      {m.device && <span className="muted sess-sub">{t("sess.onDevice")}<bdi>{m.device}</bdi></span>}
    </>
  );
}

/** A confirm in the Modal pattern: Cancel has focus, the action is disabled while it runs, and Escape waits for it. */
export function ConfirmDialog({ title, confirm, busy, error, onClose, onConfirm, children }: { title: string; confirm: string; busy: boolean; error?: string; onClose: () => void; onConfirm: () => void; children: React.ReactNode }) {
  const { t } = useI18n();
  const msgId = useId();
  return (
    <Modal title={title} onClose={() => !busy && onClose()} describedBy={msgId}>
      <p id={msgId} className="pad0">{children}</p>
      {error !== undefined && <Message kind="error">{error}</Message>}
      <div className="modal-actions">
        <button type="button" autoFocus disabled={busy} onClick={onClose}><Ic.X aria-hidden="true" /> {t("common.cancel")}</button>
        <button type="submit" className="danger" disabled={busy} aria-busy={busy || undefined} onClick={onConfirm}>
          <Ic.Check aria-hidden="true" /> {busy ? t("sess.working") : confirm}
        </button>
      </div>
    </Modal>
  );
}
