import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Camera, Upload } from "lucide-react";
import { decodeConnection, parseConnectionCredential, savedConnectionTarget, secureConnection, SHARE_EXPIRED, shareConnection, type Connection, type ConnectionCredential, type ConnectionPanelRoute } from "./connectionShare";
import { connectionQr } from "./connectionQr";
import { useDialogFocus } from "./dialogFocus";
import { createQrReader, QrImageError, readQrImage } from "./qrDecoder";
import { openSharedConnection, readConnectionCredential, writeConnectionCredential } from "./connectionCredentials";
import { removeConnection, saveConnection, useSavedConnections, type SavedConnection } from "./savedConnections";

type ShareToken = { id: string; label: string; node: string | null; expiresAt: number };
type IssuedShare = ShareToken & ConnectionCredential;

const expiry = (at: number) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const tokenPath = "/api/connections/share-tokens";

async function shareResponse<T>(response: Promise<Response>): Promise<T> {
  const r = await response;
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || "Could not manage sharing tokens.");
  return body as T;
}

function ShareDetails({ connection, node, canMint }: { connection: Connection | null; node?: string; canMint: boolean }) {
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
  if (!connection) return <p role="alert">This name cannot be shared.</p>;

  const copy = async (field: HTMLInputElement | null, name: string) => {
    if (!field) return;
    try {
      await navigator.clipboard.writeText(field.value);
      setMessage(name + " copied.");
    } catch {
      field.focus();
      field.select();
      setMessage(name + " selected. Use your device’s copy command.");
    }
  };

  const manage = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not manage sharing tokens.");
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
    if (!parseConnectionCredential(token)) throw new Error("The hub returned an invalid sharing token.");
    setIssued(token);
    const { id, label, node: device, expiresAt } = token;
    setTokens((list) => list && [{ id, label, node: device, expiresAt }, ...list]);
  });

  const revoke = (id: string) => manage(async () => {
    await shareResponse(fetch(`${tokenPath}/${encodeURIComponent(id)}`, { method: "DELETE", redirect: "error", cache: "no-store" }));
    if (issued?.id === id) setIssued(undefined);
    setTokens((list) => list?.filter((entry) => entry.id !== id));
    setMessage("Sharing token revoked.");
  });

  return (
    <>
      <dl className="connection-name"><dt>Name</dt><dd><bdi>{connection.name}</bdi></dd></dl>
      <label htmlFor="connection-url">URL</label>
      <div className="connection-actions">
        <input ref={url} id="connection-url" value={connection.url} readOnly dir="ltr" />
        <button type="button" onClick={() => void copy(url.current, "URL")}>Copy URL</button>
      </div>
      {canMint && !canIssue && <p>Open FileDeck over HTTPS to create a sharing token.</p>}
      {canIssue && !issued && (
        <div className="connection-actions connection-token">
          <label htmlFor="share-hours">Token lifetime</label>
          <select id="share-hours" value={hours} onChange={(event) => setHours(Number(event.target.value))}>
            <option value={1}>1 hour</option><option value={24}>24 hours</option><option value={168}>7 days</option>
          </select>
          <button type="button" disabled={busy} onClick={() => void mint()}>Create sharing token</button>
        </div>
      )}
      {issued && <div className="connection-token">
        <label htmlFor="share-token">Sharing token</label>
        <div className="connection-actions">
          <input ref={secret} id="share-token" value={issued.token} readOnly dir="ltr" autoComplete="off" spellCheck={false} />
          <button type="button" onClick={() => void copy(secret.current, "Sharing token")}>Copy token</button>
        </div>
        <div className="connection-actions">
          <span>Expires <time dateTime={new Date(issued.expiresAt).toISOString()}>{expiry(issued.expiresAt)}</time></span>
          <button type="button" className="btn--danger" disabled={busy} onClick={() => void revoke(issued.id)}>Revoke</button>
        </div>
      </div>}
      {image && <img className="connection-qr" src={image} alt={`QR code for ${connection.name}`} />}
      {image === null && <p role="status">{issued ? "This share is too large for a QR code. Copy the URL and token above." : "This URL is too long to fit in a QR code."}</p>}
      {canMint && (
        <div className="connection-token">
          <button type="button" aria-expanded={!!tokens} disabled={busy} onClick={() => {
            if (tokens) setTokens(undefined);
            else void manage(async () => {
              const { tokens } = await shareResponse<{ tokens: ShareToken[] }>(fetch(tokenPath, { redirect: "error", cache: "no-store" }));
              setTokens(tokens);
            });
          }}>Manage sharing tokens</button>
          {tokens && (!tokens.length ? <p>No sharing tokens.</p> : <ul className="connection-list">
            {tokens.map(({ id, label, expiresAt }) => <li key={id}>
              <div><bdi>{label}</bdi><span className="connection-address">Expires {expiry(expiresAt)}</span></div>
              <button type="button" aria-label={`Revoke ${label}`} disabled={busy} onClick={() => void revoke(id)}>Revoke</button>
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
      return "Camera access was denied. Allow camera access or upload an image.";
    case "NotFoundError":
    case "OverconstrainedError":
      return "No camera was found. Upload an image instead.";
    case "NotReadableError":
      return "The camera is unavailable. Close other apps that use it, or upload an image.";
    default:
      return "The camera could not scan. Try again or upload an image.";
  }
}

function CameraScan({ onCode, onError }: { onCode: (code: string) => boolean; onError: (message: string) => void }) {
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
        onError(window.isSecureContext ? "Camera access is unavailable in this browser. Upload an image."
          : "Camera access requires HTTPS. Upload an image instead.");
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

  return <video ref={video} className="connection-camera" playsInline muted aria-label="Camera preview" />;
}

function SavedConnectionLink({ connection, origin, onError }: { connection: SavedConnection; origin: string; onError: (message: string) => void }) {
  const [confirm, setConfirm] = useState(false);
  const target = savedConnectionTarget(connection.url, origin);
  const name = <bdi>{connection.name}</bdi>;
  const open = async () => {
    const credential = await readConnectionCredential(connection.url);
    if (!credential) onError("This sharing token is unavailable. Scan the QR code again.");
    else if (credential.expiresAt <= Date.now()) onError(SHARE_EXPIRED);
    else openSharedConnection(connection.url, credential);
  };
  if (target === "local" && connection.expiresAt) return <button type="button" onClick={() => void open()}>{name}</button>;
  if (target === "local") return <a href={connection.url} data-nav>{name}</a>;
  return (
    <>
      <button type="button" aria-expanded={confirm} onClick={() => setConfirm(!confirm)}>{name}</button>
      {confirm && (
        <div>
          <p><bdi>{new URL(connection.url).origin}</bdi> is a different server. {target === "shared-cookie-host"
            ? "The browser can send this server’s sign-in cookie to the same hostname. Use a different hostname to open the connection."
            : "This server does not share its sign-in session with it."}</p>
          {target === "external" && (connection.expiresAt
            ? <button type="button" onClick={() => void open()}>Open shared connection</button>
            : <a data-nav href={connection.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>)}
        </div>
      )}
    </>
  );
}

export function AddConnection({ origin }: { origin: string }) {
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
      setError("This QR code does not contain a valid Filedeck connection.");
      return false;
    }
    setError(connection.credential && connection.credential.expiresAt <= Date.now() ? SHARE_EXPIRED : "");
    setMessage("");
    setCandidate(connection);
    setCamera(false);
    return true;
  }, []);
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
      else setError("No QR code was found. Try a clear photo with the whole code in view.");
    } catch (error) {
      setError(error instanceof QrImageError ? error.message : "This image could not be read. Try a PNG or JPEG.");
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
      <p>Scan a QR code with your camera, or upload a photo of one.</p>
      <div className="connection-actions">
        <button type="button" disabled={reading || saving} onClick={() => {
          setError("");
          setCandidate(null);
          setMessage("");
          setCamera(!camera);
        }}>{camera ? "Stop camera" : "Start camera"}</button>
      </div>
      <div className="connection-image-inputs">
        <button type="button" className="btn--secondary" disabled={reading || saving} onClick={() => uploadInput.current?.click()}>
          <Upload size={16} aria-hidden="true" /><span>Upload QR image</span>
        </button>
        <input ref={uploadInput} type="file" accept="image/*" aria-label="Upload QR image file" hidden disabled={reading || saving} onChange={selectImage} />
        <button type="button" className="btn--secondary" disabled={reading || saving} onClick={() => photoInput.current?.click()}>
          <Camera size={16} aria-hidden="true" /><span>Take QR photo</span>
        </button>
        <input ref={photoInput} type="file" accept="image/*" capture="environment" aria-label="Take QR photo file" hidden disabled={reading || saving} onChange={selectImage} />
      </div>
      {camera && <CameraScan onCode={accept} onError={cameraFailed} />}
      {reading && <p role="status">Reading QR image…</p>}
      {error && <p role="alert">{error}</p>}
      {candidate && (
        <section className="connection-candidate" aria-label="Scanned connection">
          <strong><bdi>{candidate.name}</bdi></strong>
          <span className="connection-address" dir="ltr">{candidate.url}</span>
          {candidate.credential && <p>Includes a sharing token. Expires {expiry(candidate.credential.expiresAt)}.</p>}
          <div className="connection-actions">
            <button type="button" disabled={saving || (candidate.credential?.expiresAt ?? Infinity) <= Date.now()} onClick={async () => {
              const { credential, name, url } = candidate;
              if (credential && credential.expiresAt <= Date.now()) {
                setError(SHARE_EXPIRED);
                return;
              }
              setSaving(true);
              const secured = !credential || await writeConnectionCredential(url, credential);
              if (!secured) {
                setSaving(false);
                setError("Could not save the sharing token on this browser.");
                return;
              }
              const stored = saveConnection({ name, url, ...(credential ? { expiresAt: credential.expiresAt } : {}) });
              setCandidate(null);
              setSaving(false);
              setMessage(stored ? "Connection saved." : "Browser storage is unavailable. The connection is available for this page only.");
            }}>Save connection</button>
            <button type="button" disabled={saving} onClick={() => { setCandidate(null); setError(""); }}>Discard</button>
          </div>
        </section>
      )}
      {message && <p role="status">{message}</p>}
      <h3>Saved connections</h3>
      {!saved.length && <p>No saved connections on this browser.</p>}
      <ul className="connection-list">
        {saved.map((connection) => (
          <li key={connection.url}>
            <div>
              <SavedConnectionLink connection={connection} origin={origin} onError={setError} />
              <span className="connection-address" dir="ltr">{connection.url}</span>
            </div>
            <button type="button" aria-label={`Remove ${connection.name}`} onClick={async () => {
              if (connection.expiresAt && !await writeConnectionCredential(connection.url, undefined)) {
                setError("Could not remove the sharing token from this browser.");
                return;
              }
              const stored = removeConnection(connection.url);
              setMessage(stored ? "Connection removed." : "Browser storage is unavailable. The connection was removed for this page only.");
            }}>Remove</button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ConnectionPanel({ route, base, serverName, canMint = false, onClose }: { route: ConnectionPanelRoute; base: string; serverName: string; canMint?: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useDialogFocus(dialog, 'button[aria-controls="side-drawer"]');

  const node = route.kind === "share" ? route.node : undefined;
  const shared = useMemo(() => shareConnection(base, serverName, node), [base, serverName, node]);
  const title = route.kind === "add" ? "Add by QR" : route.node === undefined ? "Share server" : "Share device";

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
        <button type="button" onClick={onClose}>Close</button>
      </header>
      {route.kind === "add" ? <AddConnection origin={new URL(base).origin} />
        : <ShareDetails key={route.node ?? ""} connection={shared} node={node} canMint={canMint} />}
    </dialog>
  );
}
