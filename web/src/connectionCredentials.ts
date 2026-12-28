import { parseConnectionCredential, shareExpiredText, type ConnectionCredential } from "./connectionShare";
import { t } from "./i18n/index.ts";

type StoredCredential = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; encrypted: ArrayBuffer };

function storage(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("filedeck.connection-credentials", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("credentials");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}

async function transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await storage();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("credentials", mode);
      const request = action(tx.objectStore("credentials"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const utf8 = new TextEncoder();

export async function writeConnectionCredential(url: string, value: ConnectionCredential | undefined): Promise<boolean> {
  try {
    if (!value) {
      await transaction("readwrite", (store) => store.delete(url));
    } else {
      const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(url) }, key, utf8.encode(JSON.stringify(value)));
      const record: StoredCredential = { key, iv, encrypted };
      await transaction("readwrite", (store) => store.put(record, url));
    }
    return true;
  } catch {
    return false;
  }
}

export async function readConnectionCredential(url: string): Promise<ConnectionCredential | null> {
  try {
    const record = await transaction<StoredCredential | undefined>("readonly", (store) => store.get(url));
    if (!record) return null;
    const { key, iv, encrypted } = record;
    const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(url) }, key, encrypted);
    return parseConnectionCredential(JSON.parse(new TextDecoder().decode(data)));
  } catch {
    return null;
  }
}

const HANDOFF = "#filedeck-share=";
const HANDOFF_TIMEOUT = 15_000;
const OPEN_FAILED = "Could not open the shared connection.";

export function redeemConnection(credential: ConnectionCredential): Promise<Response> {
  return fetch("/api/connections/share-session", {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", "x-filedeck-token": credential.token },
    body: "{}",
  });
}

export async function openSharedConnection(url: string): Promise<void> {
  const target = new URL(url);
  const external = target.origin !== location.origin;
  // Open during the click so the browser can apply its usual popup rules.
  const popup = external ? window.open("about:blank", "_blank") : null;
  if (external && !popup) throw new Error(OPEN_FAILED);
  // Disown the opener while the popup still contains only our synchronous about:blank.
  if (popup) popup.opener = null;
  const credential = await readConnectionCredential(url);
  if (!credential || credential.expiresAt <= Date.now()) {
    popup?.close();
    throw new Error(credential ? shareExpiredText() : t("share.err.unavailable"));
  }
  if (!popup) {
    const response = await redeemConnection(credential).catch(() => null);
    if (response?.status === 401) throw new Error(shareExpiredText());
    if (!response?.ok) throw new Error(OPEN_FAILED);
    if (target.href === location.href) location.reload();
    else location.assign(target.href);
    return;
  }
  const nonce = crypto.randomUUID();
  const ready = waitForHandoff(popup, target.origin, nonce, "filedeck-share-ready");
  target.hash = new URLSearchParams({ "filedeck-share": nonce, from: location.origin }).toString();
  popup.location.replace(target.href);
  // The receiver has no opener. Send offers until its script can reply.
  const offer = window.setInterval(() => popup.postMessage({ type: "filedeck-share-offer", nonce }, target.origin), 250);
  const answer = await ready;
  window.clearInterval(offer);
  if (!answer) throw new Error(OPEN_FAILED);
  // The browser checks the destination again at delivery, even if the tab has just navigated.
  popup.postMessage({ type: "filedeck-share-grant", nonce, credential }, target.origin);
}

function waitForHandoff(peer: Window | null, origin: string, nonce: string, type: string): Promise<MessageEvent | null> {
  return new Promise((resolve) => {
    const finish = (event: MessageEvent | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      resolve(event);
    };
    const receive = (event: MessageEvent) => {
      if (event.source && (!peer || event.source === peer) && event.origin === origin && event.data?.nonce === nonce && event.data?.type === type) finish(event);
    };
    const timer = window.setTimeout(() => finish(null), HANDOFF_TIMEOUT);
    window.addEventListener("message", receive);
  });
}

export function takeShareHandoff(): { origin: string; credential: Promise<ConnectionCredential | null> } | undefined {
  const { hash, pathname, search } = location;
  if (!hash.startsWith(HANDOFF)) return undefined;
  history.replaceState(history.state, "", pathname + search);
  const params = new URLSearchParams(hash.slice(1));
  const nonce = params.get("filedeck-share");
  const origin = params.get("from");
  if (!nonce || !/^[0-9a-f-]{36}$/.test(nonce) || !origin) return;
  try {
    if (new URL(origin).origin !== origin || !/^https?:\/\//.test(origin)) return;
  } catch {
    return;
  }
  window.opener = null;
  const credential = (async () => {
    const offer = await waitForHandoff(null, origin, nonce, "filedeck-share-offer");
    if (!offer) return null;
    const sender = offer.source as Window;
    const grant = waitForHandoff(sender, origin, nonce, "filedeck-share-grant");
    sender.postMessage({ type: "filedeck-share-ready", nonce }, origin);
    return parseConnectionCredential((await grant)?.data.credential);
  })();
  return { origin, credential };
}
