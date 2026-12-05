export interface Connection {
  name: string;
  url: string;
}

export type ConnectionPanelRoute =
  | { kind: "add" }
  | { kind: "share"; node?: string };

const CONTROL = /\p{Cc}/u;

export function validConnectionName(name: string): boolean {
  if (!name || CONTROL.test(name) || new TextEncoder().encode(name).length > 128) return false;
  try {
    encodeURIComponent(name);
    return true;
  } catch {
    return false;
  }
}

export function devicePath(node: string): string {
  return "/devices/~" + encodeURIComponent(node);
}

export function deviceFromPath(path: string): string | null {
  const segment = /^\/devices\/~([^/]+)$/.exec(path)?.[1];
  if (!segment) return null;
  try {
    const name = decodeURIComponent(segment);
    return validConnectionName(name) ? name : null;
  } catch {
    return null;
  }
}

export function connectionPanelPath(route: ConnectionPanelRoute): string {
  if (route.kind === "add") return "/connections/add";
  return "/connections/share" + (route.node === undefined ? "/server" : devicePath(route.node));
}

export function connectionPanelFromPath(path: string): ConnectionPanelRoute | null {
  if (path === "/connections/add") return { kind: "add" };
  if (path === "/connections/share/server") return { kind: "share" };
  if (!path.startsWith("/connections/share/")) return null;
  const node = deviceFromPath(path.slice("/connections/share".length));
  return node === null ? null : { kind: "share", node };
}

function connectionUrl(value: string): URL | null {
  if (!/^https?:\/\/[^/@?#]+(?:\/|$)/i.test(value) || /[\s\\?#]/u.test(value) || CONTROL.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || !url.hostname) return null;
    if (url.pathname.startsWith("/devices/~") && deviceFromPath(url.pathname) === null) return null;
    return url;
  } catch {
    return null;
  }
}

export function parseConnection(value: unknown): Connection | null {
  if (!value || typeof value !== "object") return null;
  const { name, url } = value as Partial<Connection>;
  if (typeof name !== "string" || !validConnectionName(name) || typeof url !== "string") return null;
  const parsed = connectionUrl(url);
  return parsed ? { name, url: parsed.href } : null;
}

export function shareConnection(origin: string, serverName: string, node?: string): Connection | null {
  const name = node ?? serverName;
  if (!validConnectionName(name)) return null;
  return parseConnection({ name, url: origin + (node === undefined ? "/" : devicePath(node)) });
}

export function encodeConnection(connection: Connection): string {
  const parsed = parseConnection(connection);
  if (!parsed) throw new Error("Invalid Filedeck connection.");
  return "filedeck://add?v=1&name=" + encodeURIComponent(parsed.name) + "&url=" + encodeURIComponent(parsed.url);
}

export function decodeConnection(code: string): Connection | null {
  if (CONTROL.test(code)) return null;
  if (/^https:\/\//i.test(code)) {
    const url = connectionUrl(code);
    return url ? parseConnection({ name: deviceFromPath(url.pathname) ?? url.host, url: url.href }) : null;
  }
  const query = /^filedeck:\/\/add\?([^#]+)$/.exec(code)?.[1];
  if (!query) return null;
  const entries = new Map<string, string>();
  for (const entry of query.split("&")) {
    const pair = /^(v|name|url)=([^=]*)$/.exec(entry);
    if (!pair || entries.has(pair[1]!)) return null;
    try {
      entries.set(pair[1]!, decodeURIComponent(pair[2]!));
    } catch {
      return null;
    }
  }
  if (entries.get("v") !== "1") return null;
  return parseConnection({ name: entries.get("name"), url: entries.get("url") });
}
