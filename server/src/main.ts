import type { Server } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { serve } from "@hono/node-server";
import { createAgent } from "./agent.ts";
import { loadConfig, tailscaleStartup } from "./config.ts";
import { initSandbox } from "./sandbox.ts";
import { noReplaceWarning } from "./noreplace.ts";
import { selfCheckTools } from "./archive.ts";
import { createHub, tailnetListener } from "./hub.ts";
import { SERVER_KEEP_ALIVE_MS } from "./agent-fetch.ts";
import { installShutdown } from "./shutdown.ts";
import { startMcp } from "./mcp/index.ts";

const cfg = loadConfig();
if (cfg.auth && !cfg.agentToken) {
  console.error("FILEDECK_AUTH=on needs FILEDECK_AGENT_TOKEN");
  process.exit(2);
}
const tailscale = tailscaleStartup(cfg);
for (const l of tailscale.lines) console.log(l);
if (tailscale.stop) {
  console.error(tailscale.stop);
  process.exit(2);
}
if (cfg.mode === "agent") void initSandbox().then(() => selfCheckTools()); // says once at start-up when helper programs are not confined by the kernel
if (cfg.mode === "agent") void noReplaceWarning().then((w) => w && console.warn(w)); // says once at start-up when the rename helper is missing
if (cfg.mode === "hub" && cfg.vaultFile !== ":memory:") {
  const state = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  cfg.diskHistoryFile ??= path.join(state, "filedeck", "disk-history.sqlite");
}
const hub = cfg.mode === "hub" ? createHub(cfg) : undefined;
const app = hub ?? createAgent(cfg);
const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, (i) => {
  console.log(`filedeck ${cfg.mode} listening on :${i.port}` + (cfg.mode === "agent" ? ` root=${cfg.root} node=${cfg.node}` : ` nodes=${cfg.nodes.map((n) => n.name).join(",")}`));
  (app as { startWatcher?: () => void }).startWatcher?.();
});
(server as Server).requestTimeout = 0; // long uploads/downloads; the ingress sets its own limits
// an idle connection outlives the 30 s the hub's client keeps one in its pool, so the server is never the side that closes it first; the header timeout stays above it
// (Node's rule). docs/configuration.md: "Connection timeouts".
(server as Server).keepAliveTimeout = SERVER_KEEP_ALIVE_MS;
(server as Server).headersTimeout = SERVER_KEEP_ALIVE_MS + 5_000;
// the identity listener (FILEDECK_TAILSCALE_LISTEN): marked before it listens, so no connection of it is unmarked
const identity = cfg.mode === "hub" && cfg.tailscaleListen ? tailnetListener(app as never, cfg.tailscaleListen) : undefined;
if (identity) {
  identity.requestTimeout = 0;
  identity.keepAliveTimeout = SERVER_KEEP_ALIVE_MS;
  identity.headersTimeout = SERVER_KEEP_ALIVE_MS + 5_000;
  identity.on("error", (e) => {
    console.error(`FILEDECK_TAILSCALE_LISTEN: ${e.message}`);
    process.exit(2);
  });
}
const metrics = cfg.hubMetricsPort && hub
  ? serve({ fetch: hub.metrics.fetch, hostname: cfg.host, port: cfg.hubMetricsPort }) as Server
  : undefined;
metrics?.on("error", (e) => {
  console.error(`FILEDECK_HUB_METRICS_PORT: ${e.message}`);
  process.exit(2);
});
// With FILEDECK_MCP_PORT set, the hub must run the MCP server or stop: a hub that runs on without it fails its probes (they ask the MCP port), and a
// rollout that stops here keeps the old pod. The reason is in the log lines above this one.
let mcp: Awaited<ReturnType<typeof startMcp>>;
try {
  mcp = hub ? await startMcp(cfg, hub) : undefined;
} catch (e) {
  console.error((e as Error).message);
  process.exit(2);
}
const servers = [server as Server];
if (identity) servers.push(identity);
if (metrics) servers.push(metrics);
// The MCP server is not in `servers`: it drains on its own. Its listener closes (a new connection is refused), the calls in flight finish with no time limit (the grace period of
// the pod is the limit), and then its streams close. The usual shutdown timers start when that ends (`hold`).
// The hub drains by work, not by time (shutdown.ts, `untimed`; docs/configuration.md, "Rollouts"): on SIGTERM readiness fails first (`leave`), the listeners stop accepting,
// the event streams end (`endStreams`), the requests in flight finish, and the process exits when it is drained. No timer cuts a socket or exits: the grace period of the
// pod is only the ceiling at which the process is killed. The agent keeps its timed shutdown (its own `leave` hands over its jobs and watcher).
const stop = installShutdown(servers, async () => { await mcp?.stop(); await (app as { close?: () => Promise<void> }).close?.(); }, {
  onSignal: () => (app as { leave?: () => Promise<void> }).leave?.(),
  hold: async () => { mcp?.server.close(); await mcp?.drain(); },
  ...hub ? { untimed: true, afterClose: () => hub.endStreams() } : {},
});
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, stop);
// A standalone hub can pass the same warm check even when no external readiness probe is configured.
void hub?.request("/readyz");
