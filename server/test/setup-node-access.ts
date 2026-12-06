import { testAssumeAgentsConfirm } from "../src/node-access.ts";

// The test agents are bearer-only fakes: let the hub treat them as agents that confirm. test/node-access-routes.test.ts turns this off.
testAssumeAgentsConfirm(true);
