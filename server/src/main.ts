import type { Server } from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as deadlineAfter } from "node:timers/promises";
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
const agent = cfg.mode === "agent" ? createAgent(cfg) : undefined;
const app = (hub ?? agent)!;
let mcp: Awaited<ReturnType<typeof startMcp>>;
const mcpStartup = new AbortController();
// Listener setup and assignment of stop run in the same turn.
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => stop());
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
const servers = [server as Server];
if (identity) servers.push(identity);
if (metrics) servers.push(metrics);
// Reserve time after the HA drain deadline to send the final stream frames and close resources.
// The chart gives the pod 120 seconds, including the 5-second preStop hook.
const haDrain = hub && cfg.hubHaDrain;
const stop = installShutdown(servers, async () => { await mcp?.stop(); await app.close(); }, {
  fenceWrites: hub?.fenceWrites,
  onSignal: () => {
    const leaving = agent?.leave() ?? hub?.leave();
    if (!mcp) mcpStartup.abort();
    return leaving;
  },
  hold: async () => {
    mcp?.server.close();
    if (!haDrain) return mcp?.drain();
    const timer = new AbortController();
    const deadline = deadlineAfter(80_000, undefined, { signal: timer.signal }).catch(() => undefined);
    try {
      const [web, mcpResult] = await Promise.allSettled([hub.drainStreams(deadline), mcp?.drain(deadline)]);
      if (web.status === "rejected" || mcpResult.status === "rejected") {
        console.error("hub: forced drain after a drain step failed");
        return "active";
      }
      if (web.value === "active" || mcpResult.value === "active") return "active";
      return web.value ?? mcpResult.value;
    } finally {
      timer.abort();
    }
  },
  ...(haDrain
    ? { boundHold: true, drainMs: 85_000, hardMs: 95_000 }
    : hub ? { untimed: true, afterClose: () => hub.endStreams() } : {}),
});
// With FILEDECK_MCP_PORT set, the hub must run the MCP server or stop: a hub that runs on without it fails its probes (they ask the MCP port), and a
// rollout that stops here keeps the old pod. The reason is in the log lines above this one.
try {
  mcp = hub ? await startMcp(cfg, hub, { startupSignal: mcpStartup.signal }) : undefined;
} catch (e) {
  if (!mcpStartup.signal.aborted) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
// A standalone hub can pass the same warm check even when no external readiness probe is configured.
if (!mcpStartup.signal.aborted) void hub?.request("/readyz");
