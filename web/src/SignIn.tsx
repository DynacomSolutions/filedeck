import { Abbreviation } from "./TechnicalGlossary";
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { LogIn, ScanLine } from "lucide-react";
import { brand } from "./brand";
import { login, loginKey, loginTailscale, tailnet, tailscaleHandoffStartUrl, type Tailnet } from "./auth";
import { useT } from "./i18n";
import { LanguageSwitcher } from "./LanguageSwitcher";
import { ProofFields, useProofFields } from "./ProofFields";
import "./archive.css";
import { connectionPanelFromPath, splitConnectionPath } from "./connectionShare";

const ConnectionPanel = lazy(() => import("./ConnectionPanel").then((m) => ({ default: m.ConnectionPanel })));

/**
 * The sign-in screen, shown instead of the app when the hub says signed out. The password and key-file fields and
 * their secret handling are shared with the act-as-root dialog (ProofFields): a key file is read here and never sent,
 * only the public key line and a signature go to the hub, the secrets are dropped from state after each attempt
 * (after a wrong passphrase only the passphrase, so the file need not be chosen again), and nothing is stored.
 *
 * When the hub sees a tailnet identity for this request (`GET /api/auth/tailnet`, asked once), a "Sign in with Tailscale"
 * button shows above the form. It is never pressed for the person: nothing signs in on load, and focus stays on the
 * name field. While that request is pending its space is kept (empty), so a button that comes late does not move the
 * form under a tap meant for it. It shares the fields' busy state and error line; while busy it is aria-disabled, not
 * disabled, so focus stays on it after a refusal. The login, display name, tags and device name come from the
 * tailnet, so they are shown as text in <bdi>.
 */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const t = useT();
  const [add, setAdd] = useState(() => connectionPanelFromPath(location.pathname)?.kind === "add");
  const [name, setName] = useState("");
  const f = useProofFields<"name">();
  const nameRef = useRef<HTMLInputElement>(null);
  /** undefined while GET /api/auth/tailnet is pending */
  const [tn, setTn] = useState<Tailnet | undefined>(undefined);
  const asId = useId();

  useEffect(() => {
    document.title = t("signin.pageTitle", { title: brand.title });
  }, [t]);

  useEffect(() => {
    let live = true;
    void tailnet().then((res) => live && setTn(res));
    return () => {
      live = false;
    };
  }, []);

  const withTailscale = async () => {
    if (f.busy) return;
    if (tn && "handoffUrl" in tn) {
      location.assign(tailscaleHandoffStartUrl(location.pathname + location.search + location.hash));
      return;
    }
    const ok = await f.runWithoutProof(() => loginTailscale().then(() => undefined));
    if (ok) onSignedIn();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (f.busy) return;
    const n = name.trim();
    if (!n) return (f.fail(t("signin.enterName"), "name"), nameRef.current?.focus());
    const ok = await f.run((p) => ("password" in p ? login(n, p.password) : loginKey(n, p.keyText, p.passphrase)).then(() => undefined));
    if (ok) onSignedIn();
  };

  return (
    <main className="signin">
      <form className="modal signin-form" aria-labelledby={`${f.errId}-h`} onSubmit={(e) => void submit(e)} noValidate>
        <div className="signin-head">
          <h1 id={`${f.errId}-h`}>{t("signin.heading", { title: brand.title })}</h1>
          <LanguageSwitcher compact />
        </div>
        {tn === undefined ? (
          // the button's space, kept while the request is pending
          <div className="signin-tailnet-wrap signin-tailnet-pending" aria-hidden="true">
            <div className="signin-tailnet">
              <button type="button" className="signin-tailnet-btn" tabIndex={-1} disabled><LogIn aria-hidden="true" /> {t("signin.tailscale")}</button>
              <p className="signin-note">&nbsp;</p>
            </div>
            <p className="signin-or">&nbsp;</p>
          </div>
        ) : tn && "unavailable" in tn ? (
          <p className="signin-note">{t("signin.tailscale.unavailable")}</p>
        ) : tn && "handoffUrl" in tn ? (
          <div className="signin-tailnet-wrap">
            <div className="signin-tailnet">
              <button type="button" className="signin-tailnet-btn" aria-disabled={f.busy || undefined} onClick={() => void withTailscale()}>
                <LogIn aria-hidden="true" /> {t("signin.tailscale")}
              </button>
              <p className="signin-note">{t("signin.tailscale.handoff")}</p>
            </div>
            <p className="signin-or">{t("signin.or")}</p>
          </div>
        ) : tn ? (
          <div className="signin-tailnet-wrap">
            <div className="signin-tailnet">
              <button type="button" className="signin-tailnet-btn" aria-disabled={f.busy || undefined} aria-describedby={asId} onClick={() => void withTailscale()}>
                <LogIn aria-hidden="true" /> {f.busy ? t("signin.signingIn") : t("signin.tailscale")}
              </button>
              <p id={asId} className="signin-note signin-as"><TailnetAs t={tn} /></p>
            </div>
            <p className="signin-or">{t("signin.or")}</p>
          </div>
        ) : null}
        <label>
          {t("signin.name")}
          <input ref={nameRef} autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={name} {...f.errProps("name")} onChange={(e) => (setName(e.target.value), f.clearErr())} />
        </label>
        <ProofFields f={f} groupLabel={t("signin.with")} />
        <div className="modal-actions">
          <button type="button" disabled={f.busy} onClick={() => setAdd(true)}><ScanLine aria-hidden="true" /> {t("signin.addByQr")} <Abbreviation term="QR" /></button>
          <button type="submit" disabled={f.busy}><LogIn aria-hidden="true" /> {f.busy ? t("signin.signingIn") : t("signin.submit")}</button>
        </div>
      </form>
      {add && <Suspense fallback={null}><ConnectionPanel route={{ kind: "add" }}
        base={location.origin + splitConnectionPath(location.pathname).basePath} serverName={brand.title} onClose={() => setAdd(false)} /></Suspense>}
    </main>
  );
}

/** Render a translated template with JSX nodes substituted for `{name}` placeholders. */
function renderTemplate(template: string, nodes: Record<string, ReactNode>) {
  return template.split(/(\{[a-zA-Z0-9_]+\})/g).map((part, i) => {
    const key = /^\{([a-zA-Z0-9_]+)\}$/.exec(part)?.[1];
    if (key !== undefined && key in nodes) return <span key={i}>{nodes[key]}</span>;
    return part;
  });
}

/** "as alice@github" (with the display name when it says more), or "as this device: tag:ci, tag:web" for a tagged device. */
function TailnetAs({ t: tn }: { t: Exclude<Tailnet, null | { unavailable: true } | { handoffUrl: string }> }) {
  const t = useT();
  if (tn.login !== undefined) {
    const shown = tn.displayName && tn.displayName !== tn.login ? tn.displayName : undefined;
    const userNode = shown ? <><bdi>{shown}</bdi> (<bdi>{tn.login}</bdi>)</> : <bdi>{tn.login}</bdi>;
    const template = tn.node !== undefined ? t("signin.asUserOnNode") : t("signin.asUser");
    return <>{renderTemplate(template, { user: userNode, node: <bdi>{tn.node}</bdi> })}</>;
  }
  const devicePrefix = tn.node !== undefined
    ? renderTemplate(t("signin.asDeviceWithNode"), { node: <bdi>{tn.node}</bdi> })
    : t("signin.asDevice");
  return (
    <>
      {devicePrefix}: {(tn.tags ?? []).map((g, i) => <span key={g}>{i > 0 && ", "}<bdi>{g}</bdi></span>)}
    </>
  );
}
