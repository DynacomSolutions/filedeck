import { hubToken, hubUrl } from "./cli-auth.ts";
import { DISK_HISTORY_PATH, DISKS_PATH, DAY, MAX_HISTORY_POINTS } from "./disk-history-types.ts";
import type { diskOverview } from "./disk-overview.ts";
import { DEFAULT_HUB, type RunIo } from "./du-cli.ts";
import type { Mount } from "./mounts.ts";

export const DISKS_USAGE = "       filedeck disks [--json] [--since 24h | --overview] [node]";

export function parseDisks(args: string[]) {
  let json = false;
  let since = 24 * 3600;
  let node: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--since") {
      const match = /^(\d+)([mhd])$/.exec(args[++i] ?? "");
      if (!match) return;
      since = Number(match[1]) * (match[2] === "d" ? 86400 : match[2] === "h" ? 3600 : 60);
      if (since < 60 || since > 365 * DAY / 1000) return;
    } else if (arg && !arg.startsWith("-") && node === undefined) {
      node = arg;
    } else {
      return;
    }
  }
  return { node, json, since };
}

type DiskRow = {
  node: string;
  mount: string;
  device: string;
  used: number | null;
  free: number | null;
  percent: number | null;
  delta: number | null;
  alert: "high" | null;
};

export async function runDisks(args: string[], env: NodeJS.ProcessEnv, io: RunIo): Promise<number> {
  const overview = args.includes("--overview");
  const options = overview && args.includes("--since") ? undefined : parseDisks(args.filter((arg) => arg !== "--overview"));
  if (!options || args.includes("--help")) {
    io[args.includes("--help") ? "out" : "err"](`${DISKS_USAGE}\n`);
    return args.includes("--help") ? 0 : 2;
  }
  const base = hubUrl(env) ?? DEFAULT_HUB;
  if (!hubToken(env)) {
    io.err("filedeck disks: set FILEDECK_TOKEN or FILEDECK_TOKEN_FILE\n");
    return 2;
  }
  const signal = AbortSignal.any([AbortSignal.timeout(45_000), ...(io.signal ? [io.signal] : [])]);
  const get = async <T>(path: string): Promise<T> => {
    const r = await io.fetch(new URL(base + path), {
      headers: { "x-filedeck-token": hubToken(env) ?? "" },
      redirect: "error",
      signal,
    });
    if (!r.ok) {
      await r.body?.cancel();
      throw new Error(`the hub returned HTTP ${r.status} for ${path.split("?")[0]}`);
    }
    return await r.json() as T;
  };
  if (overview) {
    try {
      const { at, nodes, omittedNodes } = await get<Awaited<ReturnType<typeof diskOverview>>>(DISKS_PATH);
      if (omittedNodes) io.err(`filedeck disks: the hub omitted ${omittedNodes} ${omittedNodes === 1 ? "node" : "nodes"}\n`);
      const selected = options.node === undefined ? nodes : nodes.filter(({ node }) => node === options.node);
      if (options.node !== undefined && !selected.length) {
        if (omittedNodes) {
          const available = await get<{ nodes: { name: string }[] }>("/api/nodes");
          if (available.nodes.some(({ name }) => name === options.node)) {
            throw new Error(`node ${options.node} was omitted from the overview`);
          }
        }
        throw new Error("unknown node");
      }
      io.out(JSON.stringify({ at, nodes: selected, ...(omittedNodes ? { omittedNodes } : {}) }, null, 2) + "\n");
      const incomplete = selected.some(({ error, omittedMounts, mounts }) =>
        error || omittedMounts || mounts.some(({ consumers }) => consumers.truncated),
      );
      return omittedNodes || incomplete ? 1 : 0;
    } catch (e) {
      io.err(`filedeck disks: ${(e as Error).message}\n`);
      return 1;
    }
  }
  const rows: DiskRow[] = [];
  let failed = false;
  const until = io.now();
  try {
    const nodes = options.node === undefined
      ? (await get<{ nodes: { name: string; online: boolean; kind?: string }[] }>("/api/nodes")).nodes.filter((n) => n.kind !== "source")
      : [{ name: options.node, online: true }];
    for (const { name, online } of nodes) {
      try {
        if (!online) throw new Error("offline");
        const prefix = name === "." || name === ".." ? `/api/dot-nodes/@${name}` : `/api/nodes/${encodeURIComponent(name)}`;
        const { mounts } = await get<{ mounts: (Mount & { alert?: "high" })[] }>(prefix + "/api/mounts?all=1");
        const step = Math.max(3600, Math.ceil(options.since / (MAX_HISTORY_POINTS - 1)));
        for (const m of mounts) {
          const q = new URLSearchParams({ node: name, mount: m.mountpoint, since: String(until - options.since * 1000), until: String(until), step: String(step) });
          let delta = null;
          if (!m.unreachable) {
            try {
              ({ delta } = await get<{ delta: number | null }>(DISK_HISTORY_PATH + "?" + q));
            } catch (e) {
              failed = true;
              io.err(`filedeck disks: ${name}:${m.mountpoint}: ${(e as Error).message}\n`);
            }
          }
          rows.push({
            node: name, mount: m.mountpoint, device: m.device,
            used: m.unreachable ? null : m.used, free: m.unreachable ? null : m.free,
            percent: !m.unreachable && m.total > 0 ? 100 * m.used / m.total : null,
            delta, alert: m.alert ?? null,
          });
        }
      } catch (e) {
        failed = true;
        io.err(`filedeck disks: ${name}: ${(e as Error).message}\n`);
      }
    }
  } catch (e) {
    io.err(`filedeck disks: ${(e as Error).message}\n`);
    return 1;
  }
  if (options.json) io.out(JSON.stringify(rows, null, 2) + "\n");
  else {
    io.out("Node\tMount\tUsed (bytes)\tFree (bytes)\tUsed (%)\tChange (bytes)\tAlert\n");
    for (const r of rows) {
      const change = r.delta === null ? "-" : `${r.delta > 0 ? "+" : ""}${r.delta}`;
      io.out(`${r.node}\t${r.mount}\t${r.used ?? "-"}\t${r.free ?? "-"}\t${r.percent?.toFixed(1) ?? "-"}\t${change}\t${r.alert ?? "-"}\n`);
    }
  }
  return failed ? 1 : 0;
}
