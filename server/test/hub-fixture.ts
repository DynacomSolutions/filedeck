import { createHub as realCreateHub } from "../src/hub.ts";

export * from "../src/hub.ts";

/**
 * The hub of the tests. Their agents are bearer-only fakes, so the hub is told to treat them as agents that apply the account rules (the check
 * of docs/node-access.md otherwise answers "agent upgrade pending"). test/node-access-routes.test.ts uses the real `createHub`.
 */
export const createHub: typeof realCreateHub = (cfg, injected, auditSink, opts) => realCreateHub(cfg, injected, auditSink, { ...opts, agentsConfirm: opts?.agentsConfirm ?? true });
