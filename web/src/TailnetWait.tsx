import { useEffect, useState } from "react";
import { LogOut, RefreshCw } from "lucide-react";
import { brand } from "./brand";
import { useI18n } from "./i18n";
import type { RetryView } from "./tailnetRetry";

type Props = { view: RetryView; onRetry: () => void; onSignOut: () => void };

/**
 * "Try now" (shows "Trying…" while a try is in flight; presses are then ignored, and the button stays focusable so focus
 * does not jump) and "Sign out" (the way to the password form while tailscaled stays down).
 */
function Actions({ view, onRetry, onSignOut }: Props) {
  const { t } = useI18n();
  const [leaving, setLeaving] = useState(false);
  return (
    <>
      <button type="button" aria-disabled={view.trying || undefined} onClick={() => !view.trying && onRetry()}>
        <RefreshCw aria-hidden="true" /> {view.trying ? t("tl.trying") : t("tl.tryNow")}
      </button>
      <button type="button" aria-disabled={leaving || undefined} onClick={() => !leaving && (setLeaving(true), onSignOut())}>
        <LogOut aria-hidden="true" /> {t("accountMenu.signOut")}
      </button>
    </>
  );
}

/**
 * Shown instead of the app when the first `GET /api/auth/me` answers the hub's tailnet 503: a Tailscale session whose
 * tailscaled does not answer. The hub keeps the session, so this is not the sign-in screen; the app asks again with a
 * growing wait (tailnetRetry.ts).
 */
export function TailnetWaiting(p: Props) {
  const { t } = useI18n();
  useEffect(() => {
    document.title = brand.title;
  }, []);
  const statusText = p.view.failures > 0 ? t("tl.waitStill") : t("tl.waitFirst");
  return (
    <main className="signin">
      <div className="modal signin-form" role="group" aria-labelledby="tailnet-wait-h">
        <h1 id="tailnet-wait-h">{brand.title}</h1>
        <p className="pad0" role="status">{statusText}</p>
        <div className="modal-actions">
          <Actions {...p} />
        </div>
      </div>
    </main>
  );
}

/**
 * The same state while the app is open: a banner over the app, which stays mounted (open panels and editors keep their
 * state). It goes once `me` answers again.
 */
export function TailnetBanner(p: Props) {
  const { t } = useI18n();
  const statusText = p.view.failures > 0 ? t("tl.waitStill") : t("tl.waitFirst");
  return (
    <div className="tailnet-banner" role="region" aria-label="Tailscale">
      <p role="status">{statusText}</p>
      <div className="tailnet-banner-acts">
        <Actions {...p} />
      </div>
    </div>
  );
}
