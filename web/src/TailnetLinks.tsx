import { Message } from "./Message";
import { useId, useRef, useState, type RefObject } from "react";
import * as Ic from "lucide-react";
import type { Overview } from "./admin";
import { isComposing } from "./ime";
import { cleanLink, cleanLinks, linkKind, MAX_LINKS } from "./accountForm";
import { useI18n } from "./i18n";

export { linkCounts } from "./accountForm";
import "./accounts.css";

export const TAG_RISK = "Anyone who may apply this tag in your tailnet can make a device that signs in as this account.";
export const OFF_NOTE = "Tailscale sign-in is off on this hub. Links are kept and work once it is turned on.";
export const HEADERS_NOTE = "Tag links need the socket source; they do not work on this hub now.";
export const REMOVE_NOTE = "Removing a link ends the sessions that signed in through it when you save.";

/**
 * The "Tailscale" section of an account's editor: the tailnet logins and tags that sign in as it. `links` are the subjects as typed or kept;
 * `onChange` gets the new list. One field takes a login or a tag (Enter or Add); a bad or repeated value shows an inline error and is not
 * added. `start` is the list as saved: while it holds a link `links` no longer has, the section says that saving ends the sessions that
 * came through it. Subjects come from the hub and from the keyboard: React text, in <bdi>.
 */
export function TailnetLinks({ links, onChange, mode, disabled, start, pending, onPending, inputRef }: {
  links: string[];
  onChange: (l: string[]) => void;
  mode: Overview["tailscale"];
  disabled?: boolean;
  start?: string[];
  /** the text in the field, not yet added: the editor counts it as an unsaved change and refuses to save while it is there */
  pending: string;
  onPending: (v: string) => void;
  /** the field, so the editor can put focus in it */
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useI18n();
  const uid = useId();
  const value = pending;
  const setValue = onPending;
  const [err, setErr] = useState("");
  const own = useRef<HTMLInputElement>(null);
  const field = inputRef ?? own;
  const typing = linkKind(value) === "tag";
  const hasTag = links.some((l) => linkKind(l) === "tag");
  const removed = (start ?? []).some((s) => !links.includes(s));

  const add = () => {
    const v = cleanLink(value);
    if (v === "") return setErr(t("tl.errEmpty"));
    if (linkKind(v) === null) return setErr(t("tl.errInvalid"));
    if (links.includes(v)) return setErr(t("tl.errDup"));
    if (links.length >= MAX_LINKS) return setErr(t("tl.errMax", { max: MAX_LINKS }));
    setErr("");
    setValue("");
    onChange(cleanLinks([...links, v]));
    field.current?.focus({ preventScroll: true });
  };

  return (
    <section className="set-sec acc-tl" aria-labelledby={`${uid}-h`}>
      <h3 id={`${uid}-h`}>Tailscale</h3>
      {mode === null && <p className="muted acc-help">{t("tl.offNote")}</p>}
      {mode === "headers" && hasTag && <p className="acc-warn"><Ic.TriangleAlert aria-hidden="true" /> <span>{t("tl.headersNote")}</span></p>}
      {links.length === 0 ? (
        <p className="muted">{t("tl.empty")}</p>
      ) : (
        <ul className="acc-keys" aria-label={t("tl.listAria")}>
          {links.map((l) => {
            const tag = linkKind(l) === "tag";
            return (
              <li key={l}>
                <span className="acc-key-text">
                  <span><span className="pill">{tag ? t("tl.tagPill") : t("tl.loginPill")}</span> <b><bdi>{l}</bdi></b></span>
                  {tag && <span className="muted acc-help">{t("tl.tagRisk")}</span>}
                </span>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t("tl.removeAria", { kind: tag ? t("sys.tag") : t("sys.login"), link: l })}
                  onClick={() => {
                    onChange(links.filter((x) => x !== l));
                    field.current?.focus({ preventScroll: true });
                  }}
                >
                  <Ic.Trash2 aria-hidden="true" /> {t("acc.remove")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {removed && <p className="muted acc-help">{t("tl.removeNote")}</p>}
      <div className="acc-field">
        <label htmlFor={`${uid}-f`}>{t("tl.inputLabel")}</label>
        <div className="acc-row acc-tl-row">
          <input
            id={`${uid}-f`}
            ref={field}
            value={value}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            aria-invalid={err ? true : undefined}
            aria-describedby={`${uid}-help ${typing ? `${uid}-risk ` : ""}${uid}-err`}
            onChange={(e) => (setValue(e.target.value), setErr(""))}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || isComposing(e)) return;
              e.preventDefault();
              add();
            }}
          />
          <button type="button" disabled={disabled} onClick={add}><Ic.Plus aria-hidden="true" /> {t("tl.add")}</button>
        </div>
        <span id={`${uid}-help`} className="muted acc-help">{t("tl.help")}</span>
        {typing && <span id={`${uid}-risk`} className="muted acc-help">{t("tl.tagRisk")}</span>}
        <Message kind="error" id={`${uid}-err`}>{err}</Message>
      </div>
    </section>
  );
}
