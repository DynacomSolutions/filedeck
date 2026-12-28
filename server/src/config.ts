import { readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { ProxyList } from "./auth/tailnet.ts";
import { normalizeOriginUrl, parsePublicOrigins } from "./auth/tailnet-handoff.ts";
import { parseBrand, type Brand } from "./brand.ts";
import { parsePathList, parseReadOnly } from "./readonly.ts";
import { parseSources } from "./sources/registry.ts";
import { loadGroupRules, type GroupRule } from "./group-rules.ts";
import type { SourceConfig } from "./sources/types.ts";
import { parseSizeGauges } from "./size-gauges.ts";
import type { DiskHistoryConfig } from "./disk-history-types.ts";
import { DEFAULT_SIZE_EXCLUDE, parseSizeExclude } from "./size-exclude.ts";
import { PostgresConnection, readPostgresFile, type HubStoreConfig } from "./hub-store/settings.ts";

export interface Config {
  mode: "agent" | "hub";
  hubHaDrain?: boolean;
  hubStore?: HubStoreConfig;
  sqliteFenceFile?: string;
  host: string | undefined;
  port: number;
  hubMetricsPort?: number;
  /** hub: port of the MCP listener (FILEDECK_MCP_PORT); unset = the MCP server is off */
  mcpPort?: number;
  /** hub: JSON file that lists the MCP grants (FILEDECK_MCP_GRANTS_FILE); the listener does not start without it. Watched: a change takes effect with no restart */
  mcpGrantsFile?: string;
  /** hub: certificate chain and key of the MCP listener (FILEDECK_MCP_TLS_CERT, FILEDECK_MCP_TLS_KEY), PEM files, read again when they change */
  mcpTlsCert?: string;
  mcpTlsKey?: string;
  /** hub: serve the MCP listener without TLS (FILEDECK_MCP_ALLOW_PLAINTEXT=1; tests only) */
  mcpAllowPlaintext: boolean;
  /** hub: account a grant acts as when sign-in is on and the grant names none (FILEDECK_MCP_ACCOUNT) */
  mcpAccount?: string;
  /** hub: how often the shared watch of a node asks its agent for jobs and status, in ms (FILEDECK_MCP_POLL_MS) */
  mcpPollMs: number;
  /** hub: Host values the MCP listener serves (FILEDECK_MCP_ALLOWED_HOSTS, comma separated); empty = any. It does not use FILEDECK_ALLOWED_HOSTS: the clients are in the cluster and use the Service name */
  mcpAllowedHosts: string[];
  /** hub: most open MCP sessions of one grant (FILEDECK_MCP_SESSIONS_PER_GRANT); at the limit the session of the grant with the oldest last request ends */
  mcpSessionsPerGrant: number;
  /** hub: serve MCP in stateless Streamable HTTP mode (FILEDECK_MCP_STATELESS=1); no sessions, no GET/DELETE, no background watches */
  mcpStateless: boolean;
  /** hub: port of the mutual TLS edge listener (FILEDECK_EDGE_MTLS_PORT); unset = disabled */
  edgeMtlsPort?: number;
  /** hub: bind address of the mutual TLS edge listener (FILEDECK_EDGE_MTLS_HOST); defaults to `host` */
  edgeMtlsHost?: string;
  /** hub: server certificate, private key and client CA bundle (PEM files) for the mTLS edge listener */
  edgeMtlsTlsCert?: string;
  edgeMtlsTlsKey?: string;
  edgeMtlsClientCa?: string;
  /** hub: optional allowlist of client certificate CN or SAN entries for the mTLS edge listener (FILEDECK_EDGE_MTLS_ALLOWED_CLIENTS) */
  edgeMtlsAllowedClients: string[];
  /** hub: trusted reverse proxy hops for X-Forwarded-For on the mTLS edge listener (FILEDECK_EDGE_MTLS_TRUSTED_PROXIES, default 1) */
  edgeMtlsTrustedProxies: number;
  /** hub: optional periodic poll interval (ms) for reloading mTLS cert/key/CA (FILEDECK_EDGE_MTLS_POLL_MS, 0 = disabled, default 30000) */
  edgeMtlsPollMs: number;
  root: string;
  node: string;
  procMounts: string;
  groups: GroupRule[];
  groupRulesFile?: string;
  /** agent: fill the sizes of the group folders by size scans of the lowest priority (FILEDECK_GROUPS_FILL=on, the default; off = never scan for the groups) */
  groupsFill: boolean;
  /** agent: discover and fill data mounts at idle (FILEDECK_MOUNT_FILL, default on) */
  mountFill: boolean;
  /** agent: the debug profile routes (`/api/debug/heap`, `/cpu-profile`, `/heap-sample`) and the automatic heap sample: one switch (FILEDECK_DEBUG_PROFILING=on; default off, then the routes do not exist) */
  debugProfiling: boolean;
  /** agent, with `debugProfiling`: the agent takes one heap sample itself when its heap passes this percentage of its limit (FILEDECK_DEBUG_AUTO_HEAP_PERCENT, default 60; 0 = never) */
  debugAutoHeapPercent: number;
  /** agent: folder names, globs or runs of names the fill never scans (FILEDECK_GROUPS_FILL_EXCLUDE, default empty: no folder is left out, because a name matches at any depth and would hide every folder of that name from the sizes) */
  groupsFillExclude: string[];
  /** agent: the fill waits this long after each scan (FILEDECK_GROUPS_FILL_GAP_MS, default 2000) */
  groupsFillGapMs: number;
  /** agent: the fill stops a scan after this long (FILEDECK_GROUPS_FILL_BUDGET_MS, default 15 min; 0 = no limit) */
  groupsFillBudgetMs: number;
  /** agent: no fill scan starts while the V8 heap is above this percentage of its limit (FILEDECK_GROUPS_FILL_PAUSE_HEAP_PERCENT, default 50; 0 = off) */
  groupsFillPauseHeapPercent: number;
  victoriaMetricsUrl?: string;
  vmQueryUrl?: string;
  vlogsQueryUrl?: string;
  diskAgentCleanup?: boolean;
  maxUpload: number;
  /** Largest text file the editor will open or save (bytes) */
  maxEdit: number;
  staticDir: string;
  /** archive extraction/compression caps and background-job concurrency */
  archiveMaxEntries: number;
  archiveMaxBytes: number;
  jobConcurrency: number;
  /** folder diff: agent-side concurrent hash streams and walk entry ceiling */
  hashConcurrency: number;
  walkMaxEntries: number;
  /** share of the container's CPU limit a size walk may use before it waits (0 = off); see cpu-pace.ts */
  walkCpuShare: number;
  /** compare index: SQLite directory (empty = in memory), folders kept under change watch (memory only), concurrent directory listings; hub: session spill dir */
  indexDir: string;
  indexWatches: number;
  /** agent: SQLite file that keeps background jobs visible across a restart or rollout (empty = in memory) */
  jobsFile: string;
  /** compare index: trust an unwatched listing with an unchanged directory mtime for this long */
  indexRevalidateMs: number;
  /** trash retention (agent): items deleted longer ago than this are purged (0 = never by age) */
  trashMaxAgeDays: number;
  /** per-volume trash cap: past it the oldest items are purged; percent of the volume's size and bytes (0 = no cap; with both set the smaller wins) */
  trashMaxPercent: number;
  trashMaxBytes: number;
  /** how often the agent applies the retention (0 = never) */
  trashSweepMs: number;
  /** fanotify helper binary that keeps folder sizes current; empty = off */
  fanwatch: string;
  /** eBPF helper binary that keeps the table of who holds what (docs/holders.md); empty = off */
  holders: string;
  /** the size of its ring buffer, in MiB (a power of two, 1 to 256) */
  holdersRingMb: number;
  /** `GET /api/du` answers 202 with a job id when its scan takes longer than this */
  duWaitMs: number;
  /** a CLI du job nobody waits on or polls for this long is dropped (0 = never) */
  duAbandonMs: number;
  /** the folder-size store is written and re-read once per this many ms for all changes of the interval (0 = every 250 ms) */
  sizeCommitMs: number;
  /** minimum settle interval between adaptive size-store batches (ms) */
  sizeSettleMs: number;
  /** folder names, globs or runs of names whose changes never reach the size store (see size-exclude.ts) */
  sizeExclude: string[];
  /** changed folders held in memory for one interval; beyond it they are merged into stale marks of their subtrees */
  sizeDirtyMax: number;
  /** on SIGTERM, how long the change watcher keeps running for a newer process to take over its watched time (ms) */
  handoverMs: number;
  /** on SIGTERM, how long the jobs, the pool, the watcher hand-over and the socket may take before the event journal is closed anyway (default 8000) */
  leaveStepsMs: number;
  listConcurrency: number;
  diffDir: string;
  /** search: concurrent searches per agent, per-file and total content bytes read */
  searchConcurrency: number;
  /** reverse proxies in front of this process whose X-Forwarded-For is believed (0 = none) */
  trustedProxies: number;
  searchMaxFileBytes: number;
  searchMaxBytes: number;
  /** thumbnails: cache dir (outside user data), cache ceiling in bytes, concurrent ffmpeg runs, binary */
  thumbDir: string;
  thumbCacheMax: number;
  thumbConcurrency: number;
  ffmpeg: string;
  /** concurrent on-the-fly media transcodes per agent */
  transcodeConcurrency: number;
  /** agent: enable server-side 3D model conversion (USD/.blend/.uasset -> GLB); off by default */
  modelConvert: boolean;
  /** agent: converter binary (default `blender`) */
  modelConvertBin: string;
  /** hub: name, logos, header links and theme key shown in the page */
  brand: Brand;
  /** agent: virtual path prefixes that are read-only */
  readOnly: string[];
  /** agent: virtual paths (and any ancestor above them) that refuse live du/size scans (FILEDECK_SCAN_DENY); cachedOnly stays allowed */
  scanDeny: string[];
  /** shared hub-to-agent secret; empty = agents are unauthenticated (NetworkPolicy only) */
  agentToken: string | undefined;
  /** Host header values the hub answers to (host or host:port); empty = any */
  allowedHosts: string[];
  /** hub: read-only token for the `filedeck du` CLI (FILEDECK_API_TOKEN or the file FILEDECK_API_TOKEN_FILE); unset = off */
  apiToken: string | undefined;
  /** hub: ServiceAccounts (`namespace/name` or `namespace/*`) whose projected token may read folder sizes (FILEDECK_K8S_ALLOW); empty = off */
  k8sAllow: string[];
  /** hub: audience of that token (FILEDECK_K8S_AUDIENCE, default `filedeck`) */
  k8sAudience: string;
  /** hub: name -> agent base URL */
  nodes: { name: string; url: string }[];
  /** hub, sign-in on: the nodes asked for a system sign-in, in order (FILEDECK_AUTH_NODES); empty = the order of `nodes` */
  authNodes: string[];
  /** hub: network sources (SFTP, ...) declared in the chart values; credentials live in mounted Secrets */
  sources: SourceConfig[];
  sourceSecretDir: string;
  /** hub: saved-password vault. Without `vaultKey` it lives in memory only. */
  vaultFile: string;
  vaultKey: string | undefined;
  vaultTtlMs: number;
  vaultMaxMs: number;
  /**
   * hub: how the other hub pods of a rollout reach this one (FILEDECK_VAULT_PEER_URL, for example http://10.1.2.3:8080). Set, the vault is
   * shared with them through the writer switch (docs/vault-switchover.md); unset, this hub is always the writer.
   */
  vaultPeerUrl: string | undefined;
  /** sign-in: off = every request is open, as before */
  auth: boolean;
  /** system account names that are administrators */
  admins: string[];
  /** hub: file that holds the first administrator's password for a first start; unset = none */
  bootstrapAdminFile: string | undefined;
  /** hub: SQLite file for accounts (`:memory:` when no vault volume is configured) */
  authFile: string;
  /** hub: job notifications by Web Push (FILEDECK_PUSH, on unless "off") */
  push: boolean;
  /** hub: SQLite file for the push key pair and subscriptions (`:memory:` when no vault volume is configured) */
  pushFile: string;
  /** hub: the VAPID contact the push services see (FILEDECK_PUSH_SUBJECT, a mailto: or https: URL) */
  pushSubject: string;
  /** hub: push service hosts allowed besides the browsers' own (FILEDECK_PUSH_HOSTS) */
  pushHosts: string[];
  sessionIdleMs: number;
  sessionMaxMs: number;
  /** hub: account the `filedeck du` API token acts as; unset = none */
  apiTokenAccount: string | undefined;
  /** hub: what the API token may read (FILEDECK_API_TOKEN_SCOPES, comma separated): `du` (folder sizes, the default) and `changes` (the change event stream) */
  apiScopes: string[];
  diskHistory: DiskHistoryConfig;
  liveStateIntervalMs: number;
  diskHistoryFile?: string;
  /** agent: path of the node-local Unix socket that serves change events (FILEDECK_EVENTS_SOCKET); empty = off. Its folder is made mode 0750 and the socket 0660 */
  eventsSocket: string;
  /** agent: group that may use the socket (a name or a number; FILEDECK_EVENTS_SOCKET_GROUP); empty = the process's own group */
  eventsSocketGroup: string;
  /** agent: the event journal keeps at most this many bytes (FILEDECK_EVENTS_JOURNAL_BYTES, default 256 MiB, cut to a quarter of the memory limit; 0 = memory only) */
  eventsJournalBytes: number;
  /** agent: and at most this many hours of events (FILEDECK_EVENTS_JOURNAL_HOURS, default 24) */
  eventsJournalHours: number;
  /** agent: live disk pressure on (FILEDECK_PRESSURE=1): the routes, the metrics and the collector. Off, nothing is sampled and the routes answer 404 */
  pressure: boolean;
  /** agent: sample interval in ms while a stream is open (FILEDECK_PRESSURE_INTERVAL_MS, default 1000, 250 to 60000) */
  pressureIntervalMs: number;
  /** agent: the cgroup v2 tree to read (FILEDECK_PRESSURE_CGROUP_ROOT, default /sys/fs/cgroup) */
  pressureCgroupRoot: string;
  /** agent: the process folders (FILEDECK_PRESSURE_PROC_ROOT, default /proc; with hostPID that is the host's) */
  pressureProcRoot: string;
  /** agent: JSON list of label rules for cgroup paths (FILEDECK_PRESSURE_LABELS) */
  pressureLabels: string;
  /** agent: folder parts under a mount that make one path consumer (FILEDECK_PRESSURE_PATH_DEPTH, default 3) */
  pressurePathDepth: number;
  /** agent: the eBPF helper (FILEDECK_IOTRACE); empty = look for filedeck-iotrace next to the other helpers, `off` = never use it */
  pressureIotrace: string;
  /** agent: filesystem free-space levels for the `pressure` change event (FILEDECK_PRESSURE_LEVELS, a JSON object, see docs/change-events.md); empty = no pressure events */
  pressureLevels: string;
  /** agent: path templates that give events their labels (FILEDECK_EVENTS_LABELS), for example `/srv/repos/{org}/{repo}`; separated by line feeds, semicolons or commas */
  eventsLabels: string;
  /** agent: absolute paths exported as `filedeck_path_bytes` from the size store (FILEDECK_SIZE_GAUGES); empty = none */
  sizeGauges: string[];
  /** agent: export pod ephemeral storage from the size store, with pod names from a watch of this node's pods (FILEDECK_POD_STORAGE=on) */
  podStorage: boolean;
  /** agent: the Kubernetes node name for the pod watch (FILEDECK_POD_NODE_NAME); default = `node` */
  podNodeName: string;
  /** agent: kubelet pod folder and pod log folder, as seen on the host (FILEDECK_KUBELET_PODS_DIR, FILEDECK_POD_LOGS_DIR) */
  kubeletPodsDir: string;
  podLogsDir: string;
  /** agent, sign-in on: folder that holds the host helpers (`filedeck-id`); unset = the image's folder, else the built one (host-helpers.ts) */
  hostHelpers: string | undefined;
  /** agent, sign-in on: the PAM service `filedeck-pam` uses for system users' passwords (FILEDECK_PAM_SERVICE: /etc/pam.d/<name> on the machine) */
  pamService: string;
  /** this process is a worker that serves one signed-in account (worker.ts); never set from the environment */
  worker: boolean;
  /** agent, sign-in on: most worker processes at once; past it the least recently used idle one is stopped */
  maxWorkers: number;
  /** agent, sign-in on: a worker with nothing to do for this long is stopped */
  workerIdleMs: number;
  /** hub, sign-in on: path of tailscaled's LocalAPI socket (FILEDECK_TAILSCALE_SOCKET); turns the socket source on. Never logged. */
  tailscaleSocket: string | undefined;
  /** hub, sign-in on: FILEDECK_TAILSCALE_HEADERS=on turns the Tailscale Serve headers source on (ignored when the socket is set) */
  tailscaleHeaders: boolean;
  /** hub, sign-in on: IP addresses and CIDR ranges of the proxies that carry only tailnet traffic (FILEDECK_TAILSCALE_PROXIES) */
  tailscaleProxies: string[];
  /**
   * hub, sign-in on: FILEDECK_TAILSCALE_LISTEN, the address and port of the identity listener. When set, a tailnet identity is read only
   * on connections this listener accepted (still from a listed proxy); the ordinary listener never gives one.
   */
  tailscaleListen?: { host: string; port: number };
  /** hub, sign-in on: tailnet-only HTTPS origin for Tailscale sign-in handoff on a public host (FILEDECK_TAILSCALE_HANDOFF_URL). */
  tailscaleHandoffUrl?: string;
  /** hub, sign-in on: allowed public HTTPS origins for Tailscale handoff callbacks (FILEDECK_TAILSCALE_PUBLIC_ORIGINS). */
  tailscalePublicOrigins?: string[];
  /** hub, sign-in on: optional HMAC secret for Tailscale handoff tokens (FILEDECK_TAILSCALE_HANDOFF_SECRET or _FILE). Never logged. */
  tailscaleHandoffSecret?: string;
}

/** NODES="node-a=http://filedeck-agent-node-a:8080,node-b=http://..." */
export function parseNodes(s: string | undefined) {
  return (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.indexOf("=");
      if (i < 1) throw new Error(`bad NODES entry: ${x}`);
      return { name: x.slice(0, i), url: x.slice(i + 1).replace(/\/$/, "") };
    });
}

/** A secret from `<name>` or the contents of the file named by `<name>_FILE` (a mounted Secret). Never logged. */
function readSecret(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name]) return env[name];
  const file = env[`${name}_FILE`];
  if (file) {
    try {
      return readFileSync(file, "utf8").trim() || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function loadPostgresConnection(env: NodeJS.ProcessEnv, key = "FILEDECK_POSTGRES_URL"): PostgresConnection {
  if (env[key] !== undefined && env[`${key}_FILE`] !== undefined) {
    throw new Error(`Set only one of ${key} and ${key}_FILE`);
  }
  let url = env[key];
  const file = env[`${key}_FILE`];
  if (file !== undefined) {
    try {
      url = readPostgresFile(file, true).toString("utf8").trim();
    } catch {
      throw new Error(`${key}_FILE must be a private regular file owned by root or the hub user`);
    }
  }
  return new PostgresConnection(url, env.FILEDECK_POSTGRES_CA_FILE, key);
}

function hubStoreSettings(env: NodeJS.ProcessEnv): HubStoreConfig {
  switch (env.FILEDECK_HUB_STORE ?? "sqlite") {
    case "sqlite": return { kind: "sqlite" };
    case "postgres": return { kind: "postgres", connection: loadPostgresConnection(env) };
    default: throw new Error("FILEDECK_HUB_STORE must be sqlite or postgres");
  }
}

/**
 * Mount table of the host. /proc/mounts is /proc/self/mounts, so under a host root mounted in a container it would be the
 * container's own table; PID 1 of the host's mount namespace is what we want.
 */
export function defaultProcMounts(root: string): string {
  return root === "/" ? "/proc/mounts" : `${root}/proc/1/mounts`;
}

/** A ring buffer size in MiB: a power of two from 1 to 256 (the kernel needs one), else the default with a warning. */
function ringSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (Number.isInteger(n) && n >= 1 && n <= 256 && (n & (n - 1)) === 0) return n;
  console.error(`${name} must be a power of two from 1 to 256, not "${v.slice(0, 40)}"; using ${fallback}`);
  return fallback;
}

/** A setting that must be a whole number of at least 1: unset or empty gives `fallback`, anything else is refused at start-up. */
function wholeSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  if (!/^[0-9]+$/.test(v) || Number(v) < 1) throw new Error(`${name} must be a whole number of at least 1, not "${v.slice(0, 40)}"`);
  return Number(v);
}

function diskHistorySettings(env: NodeJS.ProcessEnv): DiskHistoryConfig {
  const interval = wholeSetting(env, "FILEDECK_DISK_HISTORY_INTERVAL_SECONDS", 300);
  const days = wholeSetting(env, "FILEDECK_DISK_HISTORY_RETENTION_DAYS", 90);
  const high = wholeSetting(env, "FILEDECK_DISK_HISTORY_HIGH_PERCENT", 85);
  const clear = wholeSetting(env, "FILEDECK_DISK_HISTORY_CLEAR_PERCENT", 80);
  if (interval < 60 || interval > 86400) throw new Error("FILEDECK_DISK_HISTORY_INTERVAL_SECONDS must be between 60 and 86400");
  if (days > 365) throw new Error("FILEDECK_DISK_HISTORY_RETENTION_DAYS must be between 1 and 365");
  if (high > 100 || clear >= high) throw new Error("disk history requires 1 <= clear percent < high percent <= 100");
  return { intervalMs: interval * 1000, retentionMs: days * 86_400_000, highPercent: high, clearPercent: clear };
}

function liveStateInterval(env: NodeJS.ProcessEnv): number {
  const seconds = wholeSetting(env, "FILEDECK_LIVE_STATE_INTERVAL_SECONDS", 10);
  if (seconds < 10 || seconds > 2_147_483) throw new Error("FILEDECK_LIVE_STATE_INTERVAL_SECONDS must be between 10 and 2147483");
  return seconds * 1000;
}

const warnedSettings = new Set<string>();

/**
 * A setting that must be a finite number of at least 0 (a time in ms): unset or empty gives `fallback`. Anything else (text, a negative number, `Infinity`)
 * gives `fallback` too, and a line in the log says so, once for each name and value. (`Number("abc")` is NaN, and `setTimeout(fn, NaN)` fires at once.)
 */
export function nonNegativeSetting(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return n;
  const key = `${name}=${v}`;
  if (!warnedSettings.has(key)) {
    warnedSettings.add(key);
    console.error(`${name} must be a number of at least 0, not "${v.slice(0, 40)}": the default ${fallback} is used`);
  }
  return fallback;
}

/** The Tailscale settings: read only by a hub with sign-in on; a bad proxy entry, listen address or handoff URL stops the start. */
function tailscaleSettings(
  env: NodeJS.ProcessEnv,
  read: boolean,
  port: number,
): Pick<Config, "tailscaleSocket" | "tailscaleHeaders" | "tailscaleProxies" | "tailscaleListen" | "tailscaleHandoffUrl" | "tailscalePublicOrigins" | "tailscaleHandoffSecret"> {
  if (!read) return { tailscaleSocket: undefined, tailscaleHeaders: false, tailscaleProxies: [] };
  const tailscaleProxies = (env.FILEDECK_TAILSCALE_PROXIES ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  new ProxyList(tailscaleProxies); // throws `FILEDECK_TAILSCALE_PROXIES: "<entry>" is not an IP address or range`
  const tailscaleListen = listenSetting(env.FILEDECK_TAILSCALE_LISTEN, port);
  const tailscaleHandoffUrl = normalizeOriginUrl(env.FILEDECK_TAILSCALE_HANDOFF_URL, "FILEDECK_TAILSCALE_HANDOFF_URL");
  const tailscalePublicOrigins = parsePublicOrigins(env.FILEDECK_TAILSCALE_PUBLIC_ORIGINS);
  const tailscaleHandoffSecret = readSecret(env, "FILEDECK_TAILSCALE_HANDOFF_SECRET");
  return {
    tailscaleSocket: env.FILEDECK_TAILSCALE_SOCKET || undefined,
    tailscaleHeaders: env.FILEDECK_TAILSCALE_HEADERS === "on",
    tailscaleProxies,
    ...(tailscaleListen ? { tailscaleListen } : {}),
    ...(tailscaleHandoffUrl ? { tailscaleHandoffUrl } : {}),
    ...(tailscalePublicOrigins.length ? { tailscalePublicOrigins } : {}),
    ...(tailscaleHandoffSecret ? { tailscaleHandoffSecret } : {}),
  };
}

/**
 * FILEDECK_TAILSCALE_LISTEN: `<IPv4>:<port>` or `[<IPv6>]:<port>`. Never an address tailscaled in userspace mode forwards a tailnet
 * connection to (127.0.0.1, ::1; it dials them for any port Serve does not take) or an unspecified one (which listens on those too), and
 * never the hub's own port.
 */
function listenSetting(raw: string | undefined, port: number): { host: string; port: number } | undefined {
  const v = (raw ?? "").trim();
  if (!v) return undefined;
  const bad = () => new Error(`FILEDECK_TAILSCALE_LISTEN: "${v.slice(0, 80)}" is not an IP address and a port (for example 127.0.0.2:8081)`);
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([0-9.]+)):([0-9]{1,5})$/.exec(v);
  if (!m) throw bad();
  const host = (m[1] ?? m[2])!.toLowerCase();
  const family = isIP(host);
  const p = Number(m[3]);
  if (family === 0 || (m[1] !== undefined) !== (family === 6) || p < 1 || p > 65535) throw bad();
  const forwarded = new BlockList();
  forwarded.addAddress("127.0.0.1", "ipv4");
  forwarded.addAddress("0.0.0.0", "ipv4");
  forwarded.addAddress("::1", "ipv6");
  forwarded.addAddress("::", "ipv6");
  forwarded.addAddress("::ffff:127.0.0.1", "ipv6");
  forwarded.addAddress("::ffff:0.0.0.0", "ipv6");
  if (forwarded.check(host, family === 6 ? "ipv6" : "ipv4"))
    throw new Error(`FILEDECK_TAILSCALE_LISTEN: "${v.slice(0, 80)}" is an address tailscaled forwards tailnet connections to; use another one, for example 127.0.0.2`);
  if (p === port) throw new Error(`FILEDECK_TAILSCALE_LISTEN: the port must not be PORT (${port})`);
  return { host, port: p };
}

/**
 * What a hub says about its Tailscale settings at start, and whether it must stop (`stop`: the message). With sign-in off a set value gives one
 * line and nothing else; with a source on the proxy list is needed. No line holds the socket path.
 */
export function tailscaleStartup(cfg: Config, env: NodeJS.ProcessEnv = process.env): { lines: string[]; stop?: string } {
  if (cfg.mode !== "hub") return { lines: [] };
  if (!cfg.auth) {
    const set = [
      "FILEDECK_TAILSCALE_SOCKET",
      "FILEDECK_TAILSCALE_HEADERS",
      "FILEDECK_TAILSCALE_PROXIES",
      "FILEDECK_TAILSCALE_LISTEN",
      "FILEDECK_TAILSCALE_HANDOFF_URL",
      "FILEDECK_TAILSCALE_PUBLIC_ORIGINS",
      "FILEDECK_TAILSCALE_HANDOFF_SECRET",
      "FILEDECK_TAILSCALE_HANDOFF_SECRET_FILE",
    ].some((k) => !!env[k]);
    return { lines: set ? ["tailscale: sign-in is off, so FILEDECK_TAILSCALE_* is ignored"] : [] };
  }
  const source = cfg.tailscaleSocket ? "socket" : cfg.tailscaleHeaders ? "headers" : null;
  if (!source) {
    const lines: string[] = [];
    if (cfg.tailscaleListen) lines.push("tailscale: no source is set, so FILEDECK_TAILSCALE_LISTEN is ignored");
    if (cfg.tailscaleHandoffUrl) lines.push(`tailscale: public handoff enabled via ${cfg.tailscaleHandoffUrl}`);
    return { lines };
  }
  if (cfg.tailscaleProxies.length === 0) return { lines: [], stop: "FILEDECK_TAILSCALE_PROXIES is needed when FILEDECK_TAILSCALE_SOCKET or FILEDECK_TAILSCALE_HEADERS is set" };
  // A listed loopback proxy is reached by more than the proxy: tailscaled in userspace mode forwards a tailnet connection to a port Serve
  // does not take to 127.0.0.1, and any local process can connect too. Each of them could write the X-Forwarded-For the socket source
  // trusts, so the identity is then read only on the identity listener, which neither ever reaches.
  const proxies = new ProxyList(cfg.tailscaleProxies);
  if (!cfg.tailscaleListen && (proxies.has("127.0.0.1") || proxies.has("::1")))
    return {
      lines: [],
      stop: 'FILEDECK_TAILSCALE_PROXIES lists a loopback address, so FILEDECK_TAILSCALE_LISTEN is needed: tailscaled in userspace mode, and any process on this host, reaches the hub from loopback (docs/security.md, "Tailscale sign-in")',
    };
  const lines = [`tailscale: sign-in with Tailscale through the ${source} source, from ${cfg.tailscaleProxies.join(",")}`];
  if (cfg.tailscaleListen) lines.push(`tailscale: identities are read only on connections to ${listenLabel(cfg.tailscaleListen)}`);
  if (cfg.tailscaleHandoffUrl) lines.push(`tailscale: public handoff enabled via ${cfg.tailscaleHandoffUrl}`);
  if (cfg.tailscaleSocket && cfg.tailscaleHeaders) lines.push("tailscale: FILEDECK_TAILSCALE_SOCKET is set, so FILEDECK_TAILSCALE_HEADERS is ignored");
  return { lines };
}

/** `host:port`, an IPv6 host in brackets. */
export const listenLabel = (l: { host: string; port: number }): string => (l.host.includes(":") ? `[${l.host}]:${l.port}` : `${l.host}:${l.port}`);

/** An `on` or `off` setting, `on` when unset. */
function onOff(v: string | undefined, name: string): boolean {
  if (v === undefined || v === "" || v === "on") return true;
  if (v === "off") return false;
  throw new Error(`${name} must be on or off`);
}

/** The one switch of the debug profile routes: off unless it says `on`. */
function debugSwitch(v: string | undefined): boolean {
  if (v === undefined || v === "" || v === "off") return false;
  if (v === "on") return true;
  throw new Error("FILEDECK_DEBUG_PROFILING must be on or off");
}

export function loadConfig(env = process.env): Config {
  const vaultFile = env.FILEDECK_VAULT_FILE ?? "/var/lib/filedeck-vault/vault.sqlite";
  const mode = env.FILEDECK_MODE === "hub" ? "hub" : "agent";
  const sqliteFenceFile = mode === "hub" ? env.FILEDECK_SQLITE_FENCE_FILE : undefined;
  if (sqliteFenceFile !== undefined && !path.isAbsolute(sqliteFenceFile)) {
    throw new Error("FILEDECK_SQLITE_FENCE_FILE must be an absolute path");
  }
  const root = (env.FILEDECK_ROOT ?? "/host").replace(/\/+$/, "") || "/";
  const port = Number(env.PORT ?? 8080);
  const hubMetricsPort = mode === "hub" && env.FILEDECK_HUB_METRICS_PORT
    ? Number(env.FILEDECK_HUB_METRICS_PORT) : undefined;
  if (hubMetricsPort !== undefined && (!Number.isInteger(hubMetricsPort) || hubMetricsPort < 1024 ||
    hubMetricsPort > 65535 || hubMetricsPort === port)) {
    throw new Error("FILEDECK_HUB_METRICS_PORT must be between 1024 and 65535 and differ from PORT");
  }
  const mcpPort = mode === "hub" && env.FILEDECK_MCP_PORT ? Number(env.FILEDECK_MCP_PORT) : undefined;
  if (mcpPort !== undefined && (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535 || mcpPort === port || mcpPort === hubMetricsPort)) {
    throw new Error("FILEDECK_MCP_PORT must be between 1024 and 65535 and differ from PORT and FILEDECK_HUB_METRICS_PORT");
  }
  if (!env.FILEDECK_MCP_TLS_CERT !== !env.FILEDECK_MCP_TLS_KEY) throw new Error("FILEDECK_MCP_TLS_CERT and FILEDECK_MCP_TLS_KEY go together");
  const mcpPollMs = Number(env.FILEDECK_MCP_POLL_MS ?? 5000);
  if (!Number.isInteger(mcpPollMs) || mcpPollMs < 1000 || mcpPollMs > 600_000) throw new Error("FILEDECK_MCP_POLL_MS must be between 1000 and 600000");
  const mcpSessionsPerGrant = Number(env.FILEDECK_MCP_SESSIONS_PER_GRANT ?? 32);
  if (!Number.isInteger(mcpSessionsPerGrant) || mcpSessionsPerGrant < 1 || mcpSessionsPerGrant > 256) throw new Error("FILEDECK_MCP_SESSIONS_PER_GRANT must be between 1 and 256");
  const edgeMtlsPort = mode === "hub" && env.FILEDECK_EDGE_MTLS_PORT ? Number(env.FILEDECK_EDGE_MTLS_PORT) : undefined;
  if (edgeMtlsPort !== undefined && (!Number.isInteger(edgeMtlsPort) || edgeMtlsPort < 1024 || edgeMtlsPort > 65535 || edgeMtlsPort === port || edgeMtlsPort === hubMetricsPort || edgeMtlsPort === mcpPort)) {
    throw new Error("FILEDECK_EDGE_MTLS_PORT must be between 1024 and 65535 and differ from PORT, FILEDECK_HUB_METRICS_PORT and FILEDECK_MCP_PORT");
  }
  const edgeMtlsTlsCert = mode === "hub" ? env.FILEDECK_EDGE_MTLS_TLS_CERT || undefined : undefined;
  const edgeMtlsTlsKey = mode === "hub" ? env.FILEDECK_EDGE_MTLS_TLS_KEY || undefined : undefined;
  const edgeMtlsClientCa = mode === "hub" ? env.FILEDECK_EDGE_MTLS_CLIENT_CA || undefined : undefined;
  if (edgeMtlsPort !== undefined && (!edgeMtlsTlsCert || !edgeMtlsTlsKey || !edgeMtlsClientCa)) {
    throw new Error("FILEDECK_EDGE_MTLS_PORT requires FILEDECK_EDGE_MTLS_TLS_CERT, FILEDECK_EDGE_MTLS_TLS_KEY and FILEDECK_EDGE_MTLS_CLIENT_CA");
  }
  const edgeMtlsPollMs = env.FILEDECK_EDGE_MTLS_POLL_MS !== undefined && env.FILEDECK_EDGE_MTLS_POLL_MS !== "" ? Number(env.FILEDECK_EDGE_MTLS_POLL_MS) : 30_000;
  if (!Number.isInteger(edgeMtlsPollMs) || edgeMtlsPollMs < 0 || edgeMtlsPollMs > 600_000) {
    throw new Error("FILEDECK_EDGE_MTLS_POLL_MS must be an integer between 0 and 600000");
  }
  const trustedProxies = Math.max(0, Math.min(8, Math.floor(Number(env.FILEDECK_TRUSTED_PROXIES ?? 0)) || 0));
  const edgeMtlsTrustedProxies = env.FILEDECK_EDGE_MTLS_TRUSTED_PROXIES !== undefined && env.FILEDECK_EDGE_MTLS_TRUSTED_PROXIES !== ""
    ? Math.max(1, Math.min(8, Math.floor(Number(env.FILEDECK_EDGE_MTLS_TRUSTED_PROXIES)) || 1))
    : (trustedProxies > 0 ? trustedProxies : 1);
  return {
    mode,
    hubHaDrain: mode === "hub" && env.FILEDECK_HUB_HA_DRAIN === "1",
    hubStore: mode === "hub" ? hubStoreSettings(env) : undefined,
    sqliteFenceFile,
    host: env.FILEDECK_HOST || undefined,
    port,
    hubMetricsPort,
    mcpPort,
    mcpGrantsFile: mode === "hub" ? env.FILEDECK_MCP_GRANTS_FILE || undefined : undefined,
    mcpTlsCert: mode === "hub" ? env.FILEDECK_MCP_TLS_CERT || undefined : undefined,
    mcpTlsKey: mode === "hub" ? env.FILEDECK_MCP_TLS_KEY || undefined : undefined,
    mcpAllowPlaintext: mode === "hub" && env.FILEDECK_MCP_ALLOW_PLAINTEXT === "1",
    mcpAccount: env.FILEDECK_MCP_ACCOUNT || undefined,
    edgeMtlsPort,
    edgeMtlsHost: mode === "hub" ? env.FILEDECK_EDGE_MTLS_HOST || undefined : undefined,
    edgeMtlsTlsCert,
    edgeMtlsTlsKey,
    edgeMtlsClientCa,
    edgeMtlsAllowedClients: mode === "hub" ? (env.FILEDECK_EDGE_MTLS_ALLOWED_CLIENTS ?? "").split(",").map((s) => s.trim()).filter(Boolean) : [],
    edgeMtlsTrustedProxies,
    edgeMtlsPollMs,
    mcpPollMs,
    mcpAllowedHosts: (env.FILEDECK_MCP_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    mcpSessionsPerGrant,
    mcpStateless: mode === "hub" && env.FILEDECK_MCP_STATELESS === "1",
    root,
    node: env.FILEDECK_NODE ?? "local",
    procMounts: env.FILEDECK_PROC_MOUNTS ?? defaultProcMounts(root),
    groups: mode === "agent" ? loadGroupRules(env.FILEDECK_GROUPS_FILE, env.FILEDECK_NODE ?? "local") : [],
    groupRulesFile: env.FILEDECK_GROUPS_FILE,
    groupsFill: onOff(env.FILEDECK_GROUPS_FILL, "FILEDECK_GROUPS_FILL"),
    mountFill: onOff(env.FILEDECK_MOUNT_FILL, "FILEDECK_MOUNT_FILL"),
    debugProfiling: debugSwitch(env.FILEDECK_DEBUG_PROFILING),
    debugAutoHeapPercent: Math.min(100, nonNegativeSetting(env, "FILEDECK_DEBUG_AUTO_HEAP_PERCENT", 60)),
    groupsFillExclude: parseSizeExclude(env.FILEDECK_GROUPS_FILL_EXCLUDE ?? ""),
    groupsFillGapMs: nonNegativeSetting(env, "FILEDECK_GROUPS_FILL_GAP_MS", 2000),
    groupsFillBudgetMs: nonNegativeSetting(env, "FILEDECK_GROUPS_FILL_BUDGET_MS", 15 * 60_000),
    groupsFillPauseHeapPercent: nonNegativeSetting(env, "FILEDECK_GROUPS_FILL_PAUSE_HEAP_PERCENT", 50),
    vmQueryUrl: mode === "hub" ? env.FILEDECK_VM_QUERY_URL?.trim() || undefined : undefined,
    vlogsQueryUrl: mode === "hub" ? env.FILEDECK_VLOGS_QUERY_URL?.trim() || undefined : undefined,
    diskAgentCleanup: mode === "hub" && env.FILEDECK_DISK_AGENT_CLEANUP === "on",
    victoriaMetricsUrl: mode === "hub" ? env.FILEDECK_VICTORIA_METRICS_URL?.trim() || undefined : undefined,
    maxUpload: Number(env.FILEDECK_MAX_UPLOAD ?? 1024 ** 4),
    maxEdit: Number(env.FILEDECK_MAX_EDIT ?? 5 * 1024 * 1024),
    staticDir: env.FILEDECK_STATIC ?? "/app/web",
    archiveMaxEntries: Number(env.FILEDECK_ARCHIVE_MAX_ENTRIES ?? 1_000_000),
    archiveMaxBytes: Number(env.FILEDECK_ARCHIVE_MAX_BYTES ?? 1024 ** 4),
    jobConcurrency: Number(env.FILEDECK_JOB_CONCURRENCY ?? 2),
    hashConcurrency: Number(env.FILEDECK_HASH_CONCURRENCY ?? 4),
    walkMaxEntries: Number(env.FILEDECK_WALK_MAX_ENTRIES ?? 500_000),
    walkCpuShare: Number(env.FILEDECK_WALK_CPU_SHARE ?? 0.6),
    indexDir: env.FILEDECK_INDEX_DIR ?? "",
    // the hub keeps its jobs next to the vault (a volume that survives a restart); an agent next to its index
    jobsFile:
      env.FILEDECK_JOBS_FILE ??
      (mode === "hub"
        ? env.FILEDECK_VAULT_FILE // only where the vault volume is configured (production), so tests never touch /var/lib
          ? path.join(path.dirname(env.FILEDECK_VAULT_FILE), "jobs.sqlite")
          : ""
        : env.FILEDECK_INDEX_DIR
          ? path.join(env.FILEDECK_INDEX_DIR, `jobs-${env.FILEDECK_NODE ?? "local"}.db`)
          : ""),
    indexWatches: Number(env.FILEDECK_INDEX_WATCHES ?? 32768),
    indexRevalidateMs: Number(env.FILEDECK_INDEX_REVALIDATE_MS ?? 30 * 60_000),
    trashMaxAgeDays: Number(env.FILEDECK_TRASH_MAX_AGE_DAYS ?? 7),
    trashMaxPercent: Number(env.FILEDECK_TRASH_MAX_PERCENT ?? 10),
    trashMaxBytes: Number(env.FILEDECK_TRASH_MAX_BYTES ?? 0),
    trashSweepMs: Number(env.FILEDECK_TRASH_SWEEP_MS ?? 3_600_000),
    fanwatch: env.FILEDECK_FANWATCH ?? "",
    holders: mode === "agent" ? (env.FILEDECK_HOLDERS ?? "") : "",
    holdersRingMb: ringSetting(env, "FILEDECK_HOLDERS_RING_MB", 16),
    duWaitMs: Number(env.FILEDECK_DU_WAIT_MS ?? 10_000),
    duAbandonMs: Number(env.FILEDECK_DU_ABANDON_MS ?? 120_000),
    handoverMs: Number(env.FILEDECK_HANDOVER_MS ?? 6000),
    sizeCommitMs: nonNegativeSetting(env, "FILEDECK_SIZE_COMMIT_MS", 30_000),
    sizeSettleMs: nonNegativeSetting(env, "FILEDECK_SIZE_SETTLE_MS", 1000),
    sizeExclude: parseSizeExclude(env.FILEDECK_SIZE_EXCLUDE ?? DEFAULT_SIZE_EXCLUDE),
    sizeDirtyMax: nonNegativeSetting(env, "FILEDECK_SIZE_DIRTY_MAX", 2000),
    leaveStepsMs: nonNegativeSetting(env, "FILEDECK_LEAVE_STEPS_MS", 8000),
    listConcurrency: Number(env.FILEDECK_LIST_CONCURRENCY ?? 16),
    diffDir: env.FILEDECK_DIFF_DIR ?? path.join(os.tmpdir(), `filedeck-diff-${process.pid}`),
    searchConcurrency: Number(env.FILEDECK_SEARCH_CONCURRENCY ?? 3),
    trustedProxies: Math.max(0, Math.min(8, Math.floor(Number(env.FILEDECK_TRUSTED_PROXIES ?? 0)) || 0)),
    searchMaxFileBytes: Number(env.FILEDECK_SEARCH_MAX_FILE ?? 8 * 1024 * 1024),
    searchMaxBytes: Number(env.FILEDECK_SEARCH_MAX_BYTES ?? 512 * 1024 * 1024),
    thumbDir: env.FILEDECK_THUMB_DIR ?? path.join(os.tmpdir(), "filedeck-thumbs"),
    thumbCacheMax: Number(env.FILEDECK_THUMB_CACHE_MAX ?? 256 * 1024 * 1024),
    thumbConcurrency: Number(env.FILEDECK_THUMB_CONCURRENCY ?? 2),
    ffmpeg: env.FILEDECK_FFMPEG ?? "ffmpeg",
    transcodeConcurrency: Number(env.FILEDECK_TRANSCODE_CONCURRENCY ?? 2),
    modelConvert: env.FILEDECK_MODEL_CONVERT === "on" || env.FILEDECK_MODEL_CONVERT === "1" || env.FILEDECK_MODEL_CONVERT === "true",
    modelConvertBin: env.FILEDECK_BLENDER_BIN ?? "blender",
    brand: parseBrand(env.FILEDECK_BRAND),
    readOnly: parseReadOnly(env.FILEDECK_READONLY),
    scanDeny: parsePathList(env.FILEDECK_SCAN_DENY, "FILEDECK_SCAN_DENY"),
    agentToken: env.FILEDECK_AGENT_TOKEN || undefined,
    allowedHosts: (env.FILEDECK_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    apiToken: mode === "hub" ? readSecret(env, "FILEDECK_API_TOKEN") : undefined,
    k8sAllow: mode === "hub" ? (env.FILEDECK_K8S_ALLOW ?? "").split(",").map((a) => a.trim()).filter(Boolean) : [],
    k8sAudience: env.FILEDECK_K8S_AUDIENCE || "filedeck",
    nodes: parseNodes(env.NODES),
    authNodes: [...new Set((env.FILEDECK_AUTH_NODES ?? "").split(",").map((n) => n.trim()).filter(Boolean))],
    sources: parseSources(env.FILEDECK_SOURCES),
    sourceSecretDir: env.FILEDECK_SOURCE_SECRETS ?? "/var/run/filedeck/sources",
    vaultFile,
    vaultKey: readSecret(env, "FILEDECK_VAULT_KEY"),
    vaultTtlMs: Number(env.FILEDECK_VAULT_TTL_SECONDS ?? 30 * 60) * 1000,
    vaultMaxMs: Number(env.FILEDECK_VAULT_MAX_HOURS ?? 24) * 3600_000,
    vaultPeerUrl: mode === "hub" && env.FILEDECK_VAULT_PEER_URL ? env.FILEDECK_VAULT_PEER_URL : undefined,
    auth: env.FILEDECK_AUTH === "on",
    admins: (env.FILEDECK_ADMINS ?? "").split(",").map((a) => a.trim()).filter(Boolean),
    bootstrapAdminFile: env.FILEDECK_BOOTSTRAP_ADMIN_FILE || undefined,
    // next to the vault, only where the vault volume is configured, so tests never touch /var/lib
    authFile: env.FILEDECK_AUTH_FILE || (env.FILEDECK_VAULT_FILE ? path.join(path.dirname(env.FILEDECK_VAULT_FILE), "auth.sqlite") : ":memory:"),
    push: env.FILEDECK_PUSH !== "off",
    pushFile: env.FILEDECK_PUSH_FILE || (env.FILEDECK_VAULT_FILE ? path.join(path.dirname(env.FILEDECK_VAULT_FILE), "push.sqlite") : ":memory:"),
    pushSubject: env.FILEDECK_PUSH_SUBJECT || "https://github.com/DynacomSolutions/filedeck",
    pushHosts: (env.FILEDECK_PUSH_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
    sessionIdleMs: Number(env.FILEDECK_SESSION_IDLE_SECONDS ?? 8 * 3600) * 1000,
    sessionMaxMs: Number(env.FILEDECK_SESSION_MAX_SECONDS ?? 7 * 86400) * 1000,
    apiTokenAccount: env.FILEDECK_API_TOKEN_ACCOUNT || undefined,
    apiScopes: [...new Set((env.FILEDECK_API_TOKEN_SCOPES ?? "du").split(",").map((x) => x.trim()).filter(Boolean))],
    diskHistory: diskHistorySettings(mode === "hub" ? env : {}),
    liveStateIntervalMs: liveStateInterval(mode === "hub" ? env : {}),
    diskHistoryFile: mode === "hub" ? env.FILEDECK_DISK_HISTORY_FILE || (env.FILEDECK_VAULT_FILE && vaultFile !== ":memory:" ? path.join(path.dirname(vaultFile), "disk-history.sqlite") : undefined) : undefined,
    eventsSocket: env.FILEDECK_EVENTS_SOCKET ?? "",
    eventsSocketGroup: env.FILEDECK_EVENTS_SOCKET_GROUP ?? "",
    eventsJournalBytes: Math.max(0, Number(env.FILEDECK_EVENTS_JOURNAL_BYTES ?? 256 * 1024 ** 2) || 0),
    eventsJournalHours: Math.max(0, Number(env.FILEDECK_EVENTS_JOURNAL_HOURS ?? 24) || 0),
    eventsLabels: env.FILEDECK_EVENTS_LABELS ?? "",
    pressure: /^(1|on|true|yes)$/i.test(env.FILEDECK_PRESSURE ?? ""),
    pressureIntervalMs: Math.min(60_000, Math.max(250, Number(env.FILEDECK_PRESSURE_INTERVAL_MS ?? 1000) || 1000)),
    pressureCgroupRoot: (env.FILEDECK_PRESSURE_CGROUP_ROOT ?? "/sys/fs/cgroup").replace(/\/+$/, "") || "/",
    pressureProcRoot: (env.FILEDECK_PRESSURE_PROC_ROOT ?? "/proc").replace(/\/+$/, "") || "/",
    pressureLabels: env.FILEDECK_PRESSURE_LABELS ?? "",
    pressurePathDepth: Math.min(12, Math.max(1, Math.floor(Number(env.FILEDECK_PRESSURE_PATH_DEPTH ?? 3)) || 3)),
    pressureIotrace: env.FILEDECK_IOTRACE ?? "",
    pressureLevels: env.FILEDECK_PRESSURE_LEVELS ?? "",
    sizeGauges: mode === "agent" ? parseSizeGauges(env.FILEDECK_SIZE_GAUGES ?? "") : [],
    podStorage: mode === "agent" && env.FILEDECK_POD_STORAGE === "on",
    podNodeName: env.FILEDECK_POD_NODE_NAME || env.FILEDECK_NODE || "local",
    kubeletPodsDir: env.FILEDECK_KUBELET_PODS_DIR || "/var/lib/kubelet/pods",
    podLogsDir: env.FILEDECK_POD_LOGS_DIR || "/var/log/pods",
    hostHelpers: env.FILEDECK_HOST_HELPERS || undefined,
    pamService: env.FILEDECK_PAM_SERVICE || "filedeck",
    worker: false,
    maxWorkers: wholeSetting(env, "FILEDECK_MAX_WORKERS", 6),
    workerIdleMs: wholeSetting(env, "FILEDECK_WORKER_IDLE_SECONDS", 600) * 1000,
    ...tailscaleSettings(env, mode === "hub" && env.FILEDECK_AUTH === "on", Number(env.PORT ?? 8080)),
  };
}

/**
 * The most one account's thumbnail cache may hold (sign-in on): the thumbnail limit (`FILEDECK_THUMB_CACHE_MAX`) shared by twice the workers
 * that may run at once (`FILEDECK_MAX_WORKERS`): while new workers run, stopped ones may still be exiting with their caches. At least 1 MiB
 * (never 0). The cache of an account whose worker has stopped is emptied (agent-workers.ts), so the caches together stay within the limit.
 */
export function accountThumbMax(cfg: Pick<Config, "thumbCacheMax" | "maxWorkers">): number {
  return Math.max(1024 * 1024, Math.floor(cfg.thumbCacheMax / (2 * Math.max(1, cfg.maxWorkers))));
}

/**
 * The settings a worker gets in its start-up message: the agent's own, without any secret (a worker runs as a person's account, so whatever it holds that
 * person could read), and without what only the root process does: the shared job file, the change watcher, trash retention and sign-in checks.
 * `dirs` are the account's own thumbnail cache and index folders.
 */
export function workerConfig(cfg: Config, dirs: { thumbs: string; index: string }): Config {
  return {
    ...cfg,
    worker: true,
    auth: false,
    agentToken: undefined,
    apiToken: undefined,
    apiTokenAccount: undefined,
    apiScopes: [],
    k8sAllow: [],
    mcpPort: undefined,
    mcpGrantsFile: undefined,
    mcpTlsCert: undefined,
    mcpTlsKey: undefined,
    mcpAllowPlaintext: false,
    mcpAccount: undefined,
    mcpAllowedHosts: [],
    edgeMtlsPort: undefined,
    edgeMtlsHost: undefined,
    edgeMtlsTlsCert: undefined,
    edgeMtlsTlsKey: undefined,
    edgeMtlsClientCa: undefined,
    edgeMtlsAllowedClients: [],
    edgeMtlsTrustedProxies: 1,
    edgeMtlsPollMs: 0,
    eventsSocket: "",
    vaultKey: undefined,
    bootstrapAdminFile: undefined,
    // whatever a worker holds, its account can read: hub settings (network sources and the folder of their credentials, the administrators, the hub's
    // account and vault files) are dropped, an agent never uses them
    admins: [],
    authFile: "",
    push: false,
    pushFile: "",
    pushHosts: [],
    vaultFile: "",
    vaultPeerUrl: undefined,
    nodes: [],
    authNodes: [],
    tailscaleSocket: undefined,
    tailscaleHeaders: false,
    tailscaleProxies: [],
    tailscaleListen: undefined,
    tailscaleHandoffUrl: undefined,
    tailscalePublicOrigins: undefined,
    tailscaleHandoffSecret: undefined,
    sources: [],
    sourceSecretDir: "",
    jobsFile: "",
    fanwatch: "",
    holders: "",
    pressure: false,
    pressureLevels: "",
    trashSweepMs: 0,
    // the account's own folders: a worker never shares the root process's index or thumbnail cache
    thumbDir: dirs.thumbs,
    thumbCacheMax: accountThumbMax(cfg),
    indexDir: dirs.index,
  };
}
