import { Message } from "./Message";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, type VaultEntry } from "./api";
import { ConfirmDialog } from "./Dialogs";
import { Tip } from "./Tooltip";
import * as Ic from "lucide-react";
import "./vault.css";
import { useI18n } from "./i18n";

interface VaultInfo {
  entries: VaultEntry[];
  persistent: boolean;
  ttlSeconds: number;
  maxHours: number;
}

/** Settings section: the archive and PDF passwords the server is holding. Values are never shown or sent here, only where and for how long. */
export function SavedPasswords() {
  const { t } = useI18n();
  const [v, setV] = useState<VaultInfo | null>(null);
  const [err, setErr] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [extending, setExtending] = useState<string | null>(null);
  const load = useCallback(() => {
    api.vaultList().then((r) => (setV(r), setErr("")), (e: Error) => setErr(e.message));
  }, []);
  useEffect(() => {
    load();
    const tmr = window.setInterval(load, 20_000);
    return () => window.clearInterval(tmr);
  }, [load]);
  useEffect(() => {
    const tmr = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(tmr);
  }, []);
  const forget = (id: string) => api.vaultForget(id).then(load, (e: Error) => setErr(e.message));
  const extend = (id: string) => {
    setExtending(id);
    void api.vaultExtend(id).then(load, (e: Error) => setErr(e.message)).finally(() => setExtending(null));
  };
  const entries = v?.entries ?? [];
  const expiringSoon = entries.filter((e) => !e.undecryptable && e.expiresAt !== null && e.expiresAt > now && e.expiresAt - now <= 60_000);
  const atLifetimeLimit = (e: VaultEntry) => Boolean(v && e.createdAt + v.maxHours * 3_600_000 <= now + 60_000);
  return (
    <section className="set-sec vault-sec" aria-labelledby="set-pw">
      <h2 id="set-pw">{t("vault.heading")}</h2>
      <p className="muted">
        {t("vault.intro")}
        {v ? t("vault.expiryNote", { minutes: Math.round(v.ttlSeconds / 60), hours: v.maxHours }) : ""}
      </p>
      <p className="vault-note muted" role="status">
        {v && !v.persistent ? <><Ic.TriangleAlert /> {t("vault.noKeyWarning")}</> : ""}
      </p>
      {expiringSoon.length > 0 && (
        <Message kind="warning">
          <Ic.TriangleAlert />
          <span>{expiringSoon.length === 1 ? t("vault.expiringOne") : t("vault.expiringMany", { count: expiringSoon.length })} {expiringSoon.some((e) => !atLifetimeLimit(e)) ? t("vault.renewHint") : t("vault.reenterHint")}</span>
        </Message>
      )}
      <div className="vault-bar">
        <Tip label={t("vault.refreshTip")}><button onClick={load}><Ic.RefreshCw /> {t("common.refresh")}</button></Tip>
        <button disabled={!entries.length} onClick={() => setConfirm(true)}><Ic.Trash2 /> {t("vault.forgetAll")}</button>
        <span className="muted vault-count">{v ? t("vault.savedCount", { count: entries.length }) : t("common.loading")}</span>
      </div>
      {err && <Message kind="error">{err}</Message>}
      <div className="vault-wrap" role="region" aria-label={t("vault.tableAria")} tabIndex={0}>
        <table className="ft vault-table">
          <thead>
            <tr>
              <th>{t("vault.colLocation")}</th>
              <th>{t("vault.colScope")}</th>
              <th className="vault-kept">{t("vault.colKept")}</th>
              <th className="vault-date">{t("vault.colLastUsed")}</th>
              <th className="vault-date">{t("vault.colExpiresAt")}</th>
              <th><span className="visually-hidden">{t("vault.colActions")}</span></th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="vault-loc">
                  <Tip label={`${e.node}:${e.path}`} fill>
                    <span>{e.scope === "folder" ? <Ic.Folder className="ico" /> : <Ic.FileLock className="ico" />}<b>{e.node}</b> {e.path}</span>
                  </Tip>
                </td>
                <td>{e.scope === "folder" ? t("vault.scopeFolder") : t("vault.scopeFile")}{e.undecryptable && <span className="vault-expiry-warning">{t("vault.cannotDecrypt")}</span>}</td>
                <td>{e.remembered ? <span className="pill">{t("vault.remembered")}</span> : t("vault.expiring")}</td>
                <td className="num">{fmtDate(e.lastUsed)}</td>
                <td className="num">{e.expiresAt === null ? t("vault.never") : <>{fmtDate(e.expiresAt)}{expiringSoon.includes(e) && <span className="vault-expiry-warning">{t("vault.expiresSoon")}</span>}</>}</td>
                <td><div className="vault-act">
                  {expiringSoon.includes(e) && (atLifetimeLimit(e) ? <span className="vault-maxed">{t("vault.maxLifetime")}</span> : <button type="button" onClick={() => extend(e.id)} disabled={extending === e.id} aria-label={t("vault.keepActiveAria", { path: e.path })}>{extending === e.id ? t("vault.keeping") : t("vault.keepActive")}</button>)}
                  <Tip label={t("vault.forgetTip")}><button aria-label={t("vault.forgetAria", { path: e.path })} onClick={() => void forget(e.id)}><Ic.KeyRound /> {t("vault.forget")}</button></Tip>
                </div></td>
              </tr>
            ))}
            {v && !entries.length && (
              <tr>
                <td colSpan={6} className="muted vault-empty">{t("vault.empty")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {confirm && (
        <ConfirmDialog
          title={t("vault.forgetAllTitle")}
          message={t("vault.forgetAllMsg", { count: entries.length })}
          action={t("vault.forgetAll")}
          danger
          onConfirm={() => void api.vaultForgetAll().then(load, (e: Error) => setErr(e.message))}
          onClose={() => setConfirm(false)}
        />
      )}
    </section>
  );
}
