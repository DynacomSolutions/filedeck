import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_UPGRADE_PENDING, AGENT_UPGRADE_TEXT, apiErrorText, isAgentUpgradePending } from "../src/agentPending.ts";

test("the hub's 503 'agent upgrade pending' is a calm upgrade text, not an offline text", () => {
  assert.equal(apiErrorText(503, AGENT_UPGRADE_PENDING), AGENT_UPGRADE_TEXT);
  assert.ok(!/offline|down|unreachable|failed/i.test(AGENT_UPGRADE_TEXT));
  assert.ok(AGENT_UPGRADE_TEXT.length < 60);
});

test("only that exact answer is changed", () => {
  assert.equal(apiErrorText(503, "agent unavailable"), "agent unavailable");
  assert.equal(apiErrorText(500, AGENT_UPGRADE_PENDING), AGENT_UPGRADE_PENDING);
  assert.equal(isAgentUpgradePending(503, AGENT_UPGRADE_PENDING), true);
  assert.equal(isAgentUpgradePending(502, AGENT_UPGRADE_PENDING), false);
  assert.equal(isAgentUpgradePending(503, undefined), false);
});
