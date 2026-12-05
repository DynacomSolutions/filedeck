import { parseConnectionCredential, type ConnectionCredential } from "./connectionShare";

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

export function openSharedConnection(url: string, credential: ConnectionCredential) {
  const target = url + HANDOFF + encodeURIComponent(JSON.stringify(credential));
  const here = location.origin + location.pathname + location.search;
  if (url === here) {
    history.replaceState(history.state, "", target);
    location.reload();
  } else location.assign(target);
}

export function takeShareHandoff(): ConnectionCredential | null | undefined {
  const { hash, pathname, search } = location;
  if (!hash.startsWith(HANDOFF)) return undefined;
  history.replaceState(history.state, "", pathname + search);
  try {
    return parseConnectionCredential(JSON.parse(decodeURIComponent(hash.slice(HANDOFF.length))));
  } catch {
    return null;
  }
}
