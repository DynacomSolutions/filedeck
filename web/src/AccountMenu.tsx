import { lazy, Suspense, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleUser, EyeOff, KeyRound, LogOut, ShieldAlert, Users } from "lucide-react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { Tip } from "./Tooltip";
import { endSharedConnection, logout, type Account } from "./auth";
import { useT } from "./i18n";
import { setViewAs, useViewAs } from "./viewAs";

const AsRootDialog = lazy(() => import("./AsRootDialog").then((m) => ({ default: m.AsRootDialog })));

/**
 * The signed-in account in the header: its name, and a menu with "Sign out". Only shown when sign-in is on. A system
 * administrator also gets "Act as root…", which asks for the password or key again; `onAsRoot` gets the local end time. Every
 * administrator (system or virtual) gets "Accounts…", which opens the Accounts view through `onAccounts`. A Tailscale
 * session also shows "Signed in with Tailscale as <login or tag>" (the subject comes from the tailnet: shown in <bdi>).
 */
export function AccountMenu({ account, onAsRoot, onAccounts }: { account: Account; onAsRoot: (endsAt: number) => void; onAccounts?: () => void }) {
  const t = useT();
  const { name } = account;
  const viewAs = useViewAs();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [asking, setAsking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const items: MenuItem[] = [{ label: name, disabled: true, icon: CircleUser }];
  if (account.method === "tailscale") {
    const subject = account.tailnet;
    const label = subject ? t("accountMenu.tailscaleAs", { subject }) : t("accountMenu.tailscale");
    const content = subject
      ? <span className="ctx-text">{t("accountMenu.tailscaleAs").split(/(\{subject\})/g).map((part, i) => (part === "{subject}" ? <bdi key={i}>{subject}</bdi> : part))}</span>
      : <span className="ctx-text">{label}</span>;
    items.push({ label, content, disabled: true, icon: KeyRound });
  }
  items.push("sep");
  if (account.admin && onAccounts) items.push({ label: t("accountMenu.accounts"), icon: Users, onSelect: onAccounts });
  if (account.admin && viewAs) items.push({ label: t("accountMenu.stopViewingAs", { name: viewAs.name }), icon: EyeOff, onSelect: () => setViewAs(null) });
  // never for a virtual account or a system account that is not an administrator
  if (account.kind === "sys" && account.admin) items.push({ label: t("accountMenu.actAsRoot"), icon: ShieldAlert, onSelect: () => setAsking(true) });
  items.push({ label: t("accountMenu.signOut"), icon: LogOut, onSelect: () => void signOut() });
  const signOut = async () => {
    setViewAs(null);
    try {
      if (account.shared) await endSharedConnection();
      else await logout();
    } finally {
      location.reload();
    }
  };
  return (
    <>
      <Tip label={t("accountMenu.signedInAs", { name })}>
        <button
          type="button"
          ref={button}
          className="account-btn"
          aria-label={t("accountMenu.account", { name })}
          aria-haspopup="menu"
          aria-expanded={false}
          onClick={(e) => {
            // the menu keeps itself inside the window and sets aria-expanded while open
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right - 160, y: r.bottom + 2 });
          }}
        >
          <CircleUser aria-hidden="true" /> <span className="bl">{name}</span>
        </button>
      </Tip>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={items}
          onClose={() => setMenu(null)}
        />
      )}
      {/* on the page body: the header is a stacking context of its own, which would keep the dialog under the panels */}
      {asking && createPortal(
        <Suspense fallback={null}>
          <AsRootDialog
            name={name}
            onStarted={onAsRoot}
            onClose={() => {
              setAsking(false);
              button.current?.focus({ preventScroll: true });
            }}
          />
        </Suspense>,
        document.body,
      )}
    </>
  );
}
