import { useSyncExternalStore } from "react";
import { parseConnection, type Connection } from "./connectionShare";

export type SavedConnection = Pick<Connection, "name" | "url"> & { expiresAt?: number };

const KEY = "filedeck.connections";
const MAX = 50;

function load(): SavedConnection[] {
  if (typeof window === "undefined") return [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry) => {
      const parsed = parseConnection(entry);
      if (!parsed) return [];
      const { name, url } = parsed;
      const expiresAt = entry.expiresAt;
      return [{ name, url, ...(Number.isSafeInteger(expiresAt) && expiresAt > 0 && expiresAt <= 8.64e15 ? { expiresAt } : {}) }];
    }).slice(0, MAX);
  } catch {
    return [];
  }
}

let current = load();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function update(next: SavedConnection[]): boolean {
  current = next;
  let saved = false;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
    saved = true;
  } catch {
    // Keep connections for this page if storage is unavailable.
  }
  notify();
  return saved;
}

export function saveConnection(connection: SavedConnection): boolean {
  return update([connection, ...current.filter((entry) => entry.url !== connection.url)].slice(0, MAX));
}

export function removeConnection(url: string): boolean {
  return update(current.filter((entry) => entry.url !== url));
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY && event.key !== null) return;
    current = load();
    notify();
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSavedConnections(): SavedConnection[] {
  return useSyncExternalStore(subscribe, () => current, () => current);
}
