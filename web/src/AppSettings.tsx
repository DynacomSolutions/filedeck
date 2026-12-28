import { useEffect, useState } from "react";
import * as Ic from "lucide-react";
import { brand } from "./brand";
import { useT } from "./i18n";
import { disablePush, enablePush, notifySupport, promptInstall, requestNotify, useCanInstall, type NotifySupport } from "./pwa";
import { setSettings, useSettings } from "./settings";

/**
 * Settings, "App": job notifications and Install app. Permission is asked only when the switch is turned on, never on
 * load; the switch shows on only while the browser still grants it.
 */
export function AppSettings() {
  const s = useSettings();
  const t = useT();
  const [perm, setPerm] = useState<NotifySupport>(notifySupport);
  const canInstall = useCanInstall();
  // permission changed in the browser's site settings while Settings is open
  useEffect(() => {
    let status: PermissionStatus | undefined;
    let gone = false;
    const sync = () => setPerm(notifySupport());
    void navigator.permissions?.query({ name: "notifications" }).then((s) => {
      if (gone) return;
      status = s;
      s.addEventListener("change", sync);
    }, () => undefined);
    return () => {
      gone = true;
      status?.removeEventListener("change", sync);
    };
  }, []);
  const on = s.notifyJobs && perm === "granted";
  /** "on": the hub notifies, also while the app is closed; "local": only while a tab is open (no push here); "" not asked yet */
  const [push, setPush] = useState<"" | "on" | "local">("");
  const toggle = async (want: boolean) => {
    if (!want) {
      setSettings({ notifyJobs: false });
      setPush("");
      return void disablePush();
    }
    const p = perm === "granted" ? perm : await requestNotify();
    setPerm(p);
    setSettings({ notifyJobs: p === "granted" });
    if (p === "granted") setPush((await enablePush()) === "on" ? "on" : "local");
  };
  const note = perm === "denied" ? t("appSettings.notify.denied") : perm === "unsupported" ? t("appSettings.notify.unsupported") : "";
  const Bell = on ? Ic.Bell : Ic.BellOff;
  return (
    <section className="set-sec" aria-labelledby="set-app">
      <h2 id="set-app">{t("appSettings.title")}</h2>
      <div className="set-opts">
        <label className={"set-opt set-switch" + (on ? " on" : "")}>
          <input type="checkbox" role="switch" checked={on} disabled={perm === "unsupported"} aria-describedby="set-notify-help" onChange={(e) => void toggle(e.target.checked)} />
          <Bell aria-hidden="true" />
          <span>
            <b>{t("appSettings.notifyJobs")}</b>
            <span className="muted" id="set-notify-help">
              {t("appSettings.notifyJobs.help1")}<br />
              {t("appSettings.notifyJobs.help2")}<br />
              {t("appSettings.notifyJobs.help3")}
            </span>
          </span>
        </label>
      </div>
      {note && <p className="muted" role="status">{note}</p>}
      {on && push === "local" && (
        <p className="muted" role="status">{t("appSettings.notify.localOnly", { brand: brand.name })}</p>
      )}
      {canInstall && (
        <div className="set-app-row">
          <button type="button" onClick={() => void promptInstall()}><Ic.Download aria-hidden="true" /> {t("appSettings.install")}</button>
          <span className="muted">{t("appSettings.install.help", { brand: brand.name })}</span>
        </div>
      )}
    </section>
  );
}
