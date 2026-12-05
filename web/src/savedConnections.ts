import { useSyncExternalStore } from "react";
import { parseConnection, type Connection } from "./connectionShare";

const KEY = "filedeck.connections";
const MAX = 50;

function load(): Connection[] {
  if (typeof window === "undefined") return [];
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.map(parseConnection).filter((entry) => entry !== null).slice(0, MAX);
  } catch {
    return [];
  }
}

let current = load();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function update(next: Connection[]): boolean {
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

export function saveConnection(connection: Connection): boolean {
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

export function useSavedConnections(): Connection[] {
  return useSyncExternalStore(subscribe, () => current, () => current);
}
