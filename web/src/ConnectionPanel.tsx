import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { decodeConnection, savedConnectionTarget, shareConnection, type Connection, type ConnectionPanelRoute } from "./connectionShare";
import { connectionQr } from "./connectionQr";
import { useDialogFocus } from "./dialogFocus";
import { createQrReader, QrImageError, readQrImage } from "./qrDecoder";
import { removeConnection, saveConnection, useSavedConnections } from "./savedConnections";

function ShareDetails({ connection }: { connection: Connection | null }) {
  const url = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const image = useMemo(() => {
    try {
      return connection ? connectionQr(connection).createDataURL(8, 32) : undefined;
    } catch {
      // The URL remains usable if the QR payload exceeds the symbol capacity.
      return undefined;
    }
  }, [connection]);
  if (!connection) return <p role="alert">This name cannot be shared.</p>;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(connection.url);
      setMessage("URL copied.");
    } catch {
      url.current?.focus();
      url.current?.select();
      setMessage("The URL is selected. Use your device’s copy command.");
    }
  };

  return (
    <>
      <dl className="connection-name"><dt>Name</dt><dd><bdi>{connection.name}</bdi></dd></dl>
      <label htmlFor="connection-url">URL</label>
      <div className="connection-actions">
        <input ref={url} id="connection-url" value={connection.url} readOnly dir="ltr" />
        <button type="button" onClick={() => void copy()}>Copy URL</button>
      </div>
      {message && <p role="status">{message}</p>}
      {image ? <img className="connection-qr" src={image} alt={`QR code for ${connection.name}`} />
        : <p role="status">This URL is too long to fit in a QR code.</p>}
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

function SavedConnectionLink({ connection, origin }: { connection: Connection; origin: string }) {
  const [confirm, setConfirm] = useState(false);
  const target = savedConnectionTarget(connection.url, origin);
  const name = <bdi>{connection.name}</bdi>;
  if (target === "local") return <a href={connection.url} data-nav>{name}</a>;
  return (
    <>
      <button type="button" aria-expanded={confirm} onClick={() => setConfirm(!confirm)}>{name}</button>
      {confirm && (
        <div>
          <p><bdi>{new URL(connection.url).origin}</bdi> is a different server. {target === "shared-cookie-host"
            ? "The browser can send this server’s sign-in cookie to the same hostname. Use a different hostname to open the connection."
            : "This server does not share its sign-in session with it."}</p>
          {target === "external" && <a data-nav href={connection.url} target="_blank" rel="noopener noreferrer">Open in new tab</a>}
        </div>
      )}
    </>
  );
}

export function AddConnection({ origin }: { origin: string }) {
  const saved = useSavedConnections();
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
    setError("");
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
        <button type="button" disabled={reading} onClick={() => {
          setError("");
          setCandidate(null);
          setMessage("");
          setCamera(!camera);
        }}>{camera ? "Stop camera" : "Start camera"}</button>
      </div>
      <div className="connection-image-inputs">
        <label>
          <span>Upload QR image</span>
          <input type="file" accept="image/*" disabled={reading} onChange={selectImage} />
        </label>
        <label>
          <span>Take QR photo</span>
          <input type="file" accept="image/*" capture="environment" disabled={reading} onChange={selectImage} />
        </label>
      </div>
      {camera && <CameraScan onCode={accept} onError={cameraFailed} />}
      {reading && <p role="status">Reading QR image…</p>}
      {error && <p role="alert">{error}</p>}
      {candidate && (
        <section className="connection-candidate" aria-label="Scanned connection">
          <strong><bdi>{candidate.name}</bdi></strong>
          <span className="connection-address" dir="ltr">{candidate.url}</span>
          <div className="connection-actions">
            <button type="button" onClick={() => {
              const stored = saveConnection(candidate);
              setCandidate(null);
              setMessage(stored ? "Connection saved." : "Browser storage is unavailable. The connection is available for this page only.");
            }}>Save connection</button>
            <button type="button" onClick={() => setCandidate(null)}>Discard</button>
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
              <SavedConnectionLink connection={connection} origin={origin} />
              <span className="connection-address" dir="ltr">{connection.url}</span>
            </div>
            <button type="button" aria-label={`Remove ${connection.name}`} onClick={() => {
              const stored = removeConnection(connection.url);
              setMessage(stored ? "Connection removed." : "Browser storage is unavailable. The connection was removed for this page only.");
            }}>Remove</button>
          </li>
        ))}
      </ul>
    </>
  );
}

export function ConnectionPanel({ route, base, serverName, onClose }: { route: ConnectionPanelRoute; base: string; serverName: string; onClose: () => void }) {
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
        : <ShareDetails key={route.node ?? ""} connection={shared} />}
    </dialog>
  );
}
