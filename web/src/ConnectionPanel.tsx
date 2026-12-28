import { Abbreviation } from "./TechnicalGlossary";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Camera, Upload } from "lucide-react";
import { decodeConnection, parseConnectionCredential, savedConnectionTarget, secureConnection, shareConnection, shareExpiredText, type Connection, type ConnectionCredential, type ConnectionPanelRoute } from "./connectionShare";
import { connectionQr } from "./connectionQr";
import { useDialogFocus } from "./dialogFocus";
import { createQrReader, QrImageError, readQrImage } from "./qrDecoder";
import { openSharedConnection, writeConnectionCredential } from "./connectionCredentials";
import { formatDateTime, t as translate, useI18n } from "./i18n";
import { removeConnection, saveConnection, useSavedConnections, type SavedConnection } from "./savedConnections";

type ShareToken = { id: string; label: string; node: string | null; expiresAt: number };
type IssuedShare = ShareToken & ConnectionCredential;

const expiry = (at: number) => formatDateTime(at, { dateStyle: "medium", timeStyle: "short" });
const tokenPath = "/api/connections/share-tokens";

async function shareResponse<T>(response: Promise<Response>): Promise<T> {
  const r = await response;
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || translate("conn.manageFailed"));
  return body as T;
}

function ShareDetails({ connection, node, canMint }: { connection: Connection | null; node?: string; canMint: boolean }) {
  const { t } = useI18n();
  const url = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [hours, setHours] = useState(24);
  const [issued, setIssued] = useState<IssuedShare>();
  const [tokens, setTokens] = useState<ShareToken[]>();
  const [busy, setBusy] = useState(false);
  const canIssue = !!connection && canMint && secureConnection(new URL(connection.url));
  const image = useMemo(() => {
    if (!connection || (canIssue && !issued)) return undefined;
    try {
      return connectionQr(issued ? { ...connection, credential: issued } : connection).createDataURL(8, 32);
    } catch {
      return null;
    }
  }, [canIssue, connection, issued]);
  if (!connection) return <p role="alert">{t("conn.cannotShare")}</p>;

  const copy = async (field: HTMLInputElement | null, name: string) => {
    if (!field) return;
    try {
      await navigator.clipboard.writeText(field.value);
      setMessage(t("conn.copied", { name }));
    } catch {
      field.focus();
      field.select();
      setMessage(t("conn.selected", { name }));
    }
  };

  const manage = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("conn.manageFailed"));
    } finally {
      setBusy(false);
    }
  };

  const mint = () => manage(async () => {
    const token = await shareResponse<IssuedShare>(fetch(tokenPath, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Share " + connection.name, node, hours }),
    }));
    if (!parseConnectionCredential(token)) throw new Error(t("conn.invalidToken"));
    setIssued(token);
    const { id, label, node: device, expiresAt } = token;
    setTokens((list) => list && [{ id, label, node: device, expiresAt }, ...list]);
  });

  const revoke = (id: string) => manage(async () => {
    await shareResponse(fetch(`${tokenPath}/${encodeURIComponent(id)}`, { method: "DELETE", redirect: "error", cache: "no-store" }));
    if (issued?.id === id) setIssued(undefined);
    setTokens((list) => list?.filter((entry) => entry.id !== id));
    setMessage(t("conn.revoked"));
  });

  return (
    <>
      <dl className="connection-name"><dt>{t("conn.name")}</dt><dd><bdi>{connection.name}</bdi></dd></dl>
      <label htmlFor="connection-url">{t("conn.url")}</label>
      <div className="connection-actions">
        <input ref={url} id="connection-url" value={connection.url} readOnly dir="ltr" />
        <button type="button" onClick={() => void copy(url.current, t("conn.url"))}>{t("conn.copyUrl")}</button>
      </div>
      {canMint && !canIssue && <p>{t("conn.httpsNeeded")}</p>}
      {canIssue && !issued && (
        <div className="connection-actions connection-token">
          <label htmlFor="share-hours">{t("conn.tokenLifetime")}</label>
          <select id="share-hours" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
            <option value={1}>{t("conn.hour1")}</option><option value={24}>{t("conn.hours24")}</option><option value={168}>{t("conn.days7")}</option>
          </select>
          <button type="button" disabled={busy} onClick={() => void mint()}>{t("conn.createToken")}</button>
        </div>
      )}
      {issued && <div className="connection-token">
        <label htmlFor="share-token">{t("conn.sharingToken")}</label>
        <div className="connection-actions">
          <input ref={secret} id="share-token" value={issued.token} readOnly dir="ltr" autoComplete="off" spellCheck={false} />
          <button type="button" onClick={() => void copy(secret.current, t("conn.sharingToken"))}>{t("conn.copyToken")}</button>
        </div>
        <div className="connection-actions">
          <span>{t("conn.expires")}<time dateTime={new Date(issued.expiresAt).toISOString()}>{expiry(issued.expiresAt)}</time></span>
          <button type="button" className="btn--danger" disabled={busy} onClick={() => void revoke(issued.id)}>{t("conn.revoke")}</button>
        </div>
      </div>}
      {image && <img className="connection-qr" src={image} alt={t("conn.qrAlt", { name: connection.name })} />}
      {image === null && <p role="status">{issued ? t("conn.qrTooLargeShare") : t("conn.qrTooLargeUrl")}</p>}
      {canMint && (
        <div className="connection-token">
          <button type="button" aria-expanded={!!tokens} disabled={busy} onClick={() => {
            if (tokens) setTokens(undefined);
            else void manage(async () => {
              const { tokens } = await shareResponse<{ tokens: ShareToken[] }>(fetch(tokenPath, { redirect: "error", cache: "no-store" }));
              setTokens(tokens);
            });
          }}>{t("conn.manageTokens")}</button>
          {tokens && (!tokens.length ? <p>{t("conn.noTokens")}</p> : <ul className="connection-list">
            {tokens.map(({ id, label, expiresAt }) => <li key={id}>
              <div><bdi>{label}</bdi><span className="connection-address">{t("conn.expiresAt", { time: expiry(expiresAt) })}</span></div>
              <button type="button" aria-label={t("conn.revokeAria", { label })} disabled={busy} onClick={() => void revoke(id)}>{t("conn.revoke")}</button>
            </li>)}
          </ul>)}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error}</p>}
    </>
  );
}

function cameraError(error: unknown): string {
  switch ((error as Error | undefined)?.name) {
    case "NotAllowedError":
    case "SecurityError":
      return translate("conn.camDenied");
    case "NotFoundError":
    case "OverconstrainedError":
      return translate("conn.camNotFound");
    case "NotReadableError":
      return translate("conn.camUnavailable");
    default:
      return translate("conn.camFailed");
  }
}

function CameraScan({ onCode, onError }: { onCode: (code: string) => boolean; onError: (message: string) => void }) {
  const { t } = useI18n();
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current!;
    const abort = new AbortController();
    let stream: MediaStream | undefined;
    let read: Awaited<ReturnType<typeof createQrReader>> | undefined;
    let scanning = false;
    const stop = () => {
      abort.abort();
      stream?.getTracks().forEach((track) => track.stop());
      element.srcObject = null;
    };
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        onError(window.isSecureContext ? translate("conn.camNoApi")
          : translate("conn.camHttps"));
        return;
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" } } });
      if (abort.signal.aborted) {
        stop();
        return;
      }
      element.srcObject = stream;
      await element.play();
      if (!abort.signal.aborted) read = await createQrReader();
    };
    const fail = (error: unknown) => {
      if (!abort.signal.aborted) onError(cameraError(error));
      stop();
    };
    void start().catch(fail);
    const timer = setInterval(async () => {
      if (!read || scanning || abort.signal.aborted || !element.videoWidth || !element.videoHeight) return;
      scanning = true;
      try {
        const code = await read(element, element.videoWidth, element.videoHeight);
        if (!abort.signal.aborted && code && onCode(code)) stop();
      } catch (error) {
        fail(error);
      } finally {
        scanning = false;
      }
    }, 220);
    return () => {
      clearInterval(timer);
      stop();
    };
  }, [onCode, onError]);

  return <video ref={video} className="connection-camera" playsInline muted aria-label={t("conn.camPreviewAria")} />;
}

function SavedConnectionLink({ connection, origin, onError }: { connection: SavedConnection; origin: string; onError: (message: string) => void }) {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const target = savedConnectionTarget(connection.url, origin);
  const name = <bdi>{connection.name}</bdi>;
  const open = () => openSharedConnection(connection.url).catch((error: Error) => onError(error.message));
  if (target === "local" && connection.expiresAt) return <button type="button" onClick={() => void open()}>{name}</button>;
  if (target === "local") return <a href={connection.url} data-nav>{name}</a>;
  return (
    <>
      <button type="button" aria-expanded={confirm} onClick={() => setConfirm(!confirm)}>{name}</button>
      {confirm && (
        <div>
          <p><bdi>{new URL(connection.url).origin}</bdi>{t("conn.diffServerSuffix")}{target === "shared-cookie-host"
            ? t("conn.sharedCookieHost")
            : t("conn.noSharedSession")}</p>
          {target === "external" && (connection.expiresAt
            ? <button type="button" onClick={() => void open()}>{t("conn.openShared")}</button>
            : <a data-nav href={connection.url} target="_blank" rel="noopener noreferrer">{t("conn.openNewTab")}</a>)}
        </div>
      )}
    </>
  );
}

export function AddConnection({ origin }: { origin: string }) {
  const { t } = useI18n();
  const saved = useSavedConnections();
  const uploadInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);
  const [camera, setCamera] = useState(false);
  const [reading, setReading] = useState(false);
  const [candidate, setCandidate] = useState<Connection | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const accept = useCallback((code: string) => {
    const connection = decodeConnection(code);
    if (!connection) {
      setError(t("conn.invalidQr"));
      return false;
    }
    setError(connection.credential && connection.credential.expiresAt <= Date.now() ? shareExpiredText() : "");
    setMessage("");
    setCandidate(connection);
    setCamera(false);
    return true;
  }, [t]);
  const cameraFailed = useCallback((reason: string) => {
    setCamera(false);
    setError(reason);
  }, []);

  const upload = async (file: File) => {
    setCamera(false);
    setCandidate(null);
    setError("");
    setMessage("");
    setReading(true);
    try {
      const code = await readQrImage(file);
      if (code) accept(code);
      else setError(t("conn.noQrFound"));
    } catch (error) {
      setError(error instanceof QrImageError ? error.message : t("conn.imageReadFailed"));
    } finally {
      setReading(false);
    }
  };
  const selectImage = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file) void upload(file);
  };

  return (
    <>
      <p>{t("conn.scanBefore")}<Abbreviation term="QR" />{t("conn.scanAfter")}</p>
      <div className="connection-actions">
        <button type="button" disabled={reading || saving} onClick={() => {
          setError("");
          setCandidate(null);
          setMessage("");
          setCamera(!camera);
        }}>{camera ? t("conn.stopCamera") : t("conn.startCamera")}</button>
      </div>
      <div className="connection-image-inputs">
        <button type="button" className="btn--secondary" disabled={reading || saving} onClick={() => uploadInput.current?.click()}>
          <Upload size={16} aria-hidden="true" /><span>{t("conn.uploadQr")}</span>
        </button>
        <input ref={uploadInput} type="file" accept="image/*" aria-label={t("conn.uploadQrAria")} hidden disabled={reading || saving} onChange={selectImage} />
        <button type="button" className="btn--secondary" disabled={reading || saving} onClick={() => photoInput.current?.click()}>
          <Camera size={16} aria-hidden="true" /><span>{t("conn.takeQr")}</span>
        </button>
        <input ref={photoInput} type="file" accept="image/*" capture="environment" aria-label={t("conn.takeQrAria")} hidden disabled={reading || saving} onChange={selectImage} />
      </div>
      {camera && <CameraScan onCode={accept} onError={cameraFailed} />}
      {reading && <p role="status">{t("conn.readingQr")}</p>}
      {error && <p role="alert">{error}</p>}
      {candidate && (
        <section className="connection-candidate" aria-label={t("conn.scannedAria")}>
          <strong><bdi>{candidate.name}</bdi></strong>
          <span className="connection-address" dir="ltr">{candidate.url}</span>
          {candidate.credential && <p>{t("conn.includesToken", { time: expiry(candidate.credential.expiresAt) })}</p>}
          <div className="connection-actions">
            <button type="button" disabled={saving || (candidate.credential?.expiresAt ?? Infinity) <= Date.now()} onClick={async () => {
              const { credential, name, url } = candidate;
              if (credential && credential.expiresAt <= Date.now()) {
                setError(shareExpiredText());
                return;
              }
              setSaving(true);
              const secured = !credential || await writeConnectionCredential(url, credential);
              if (!secured) {
                setSaving(false);
                setError(t("conn.saveTokenFailed"));
                return;
              }
              const stored = saveConnection({ name, url, ...(credential ? { expiresAt: credential.expiresAt } : {}) });
              setCandidate(null);
              setSaving(false);
              setMessage(stored ? t("conn.saved") : t("conn.savedTemp"));
            }}>{t("conn.saveConnection")}</button>
            <button type="button" disabled={saving} onClick={() => { setCandidate(null); setError(""); }}>{t("acc.discard")}</button>
          </div>
        </section>
      )}
      {message && <p role="status">{message}</p>}
      <h3>{t("conn.savedTitle")}</h3>
      {!saved.length && <p>{t("conn.noSaved")}</p>}
      <ul className="connection-list">
        {saved.map((connection) => (
          <li key={connection.url}>
            <div>
              <SavedConnectionLink connection={connection} origin={origin} onError={setError} />
              <span className="connection-address" dir="ltr">{connection.url}</span>
            </div>
            <button type="button" aria-label={t("conn.removeAria", { name: connection.name })} onClick={async () => {
              if (connection.expiresAt && !await writeConnectionCredential(connection.url, undefined)) {
                setError(t("conn.removeTokenFailed"));
                return;
              }
              const stored = removeConnection(connection.url);
              setMessage(stored ? t("conn.removed") : t("conn.removedTemp"));
            }}>{t("acc.remove")}</button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ConnectionPanel({ route, base, serverName, canMint = false, onClose }: { route: ConnectionPanelRoute; base: string; serverName: string; canMint?: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useDialogFocus(dialog, 'button[aria-controls="side-drawer"]');

  const node = route.kind === "share" ? route.node : undefined;
  const shared = useMemo(() => shareConnection(base, serverName, node), [base, serverName, node]);
  const title = route.kind === "add" ? <>{t("conn.addBy")}<Abbreviation term="QR" /></> : t("conn.inviteDevice");

  return (
    <dialog
      ref={dialog}
      className="connection-panel"
      aria-labelledby="connection-title"
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
    >
      <header>
        <h2 id="connection-title">{title}</h2>
        <button type="button" onClick={onClose}>{t("common.close")}</button>
      </header>
      {route.kind === "add" ? <AddConnection origin={new URL(base).origin} />
        : <ShareDetails key={route.node ?? ""} connection={shared} node={node} canMint={canMint} />}
    </dialog>
  );
}
