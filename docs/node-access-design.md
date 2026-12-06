# Node access: design of the shared check

Status: design. Source: the route audit of 6 December 2026 (findings G1 to G11).
This page describes a plan. It does not describe code that ships today, except where it says "done".
The code change has its own pull request. The finished behaviour goes in `docs/node-access.md`.

## 1. The problem

The hub sends most routes to an agent after one test: may this account use this node (`mayUse`).
The agent must then apply the account rules. Not every agent does.

- A **bearer-only agent** checks only the agent token. It ignores the signed user claim (`x-filedeck-user`).
  It serves each request as its own process user.
- Two kinds exist: the Rust agent `filedeckd`, and a TypeScript agent that runs with sign-in off while the hub has sign-in on.
- A **confirmation header** is an agent response header. It tells the hub that the agent applied the caller's rules.
  Today only disk routes have one (`x-filedeck-disk-access: 1`). The cleanup route has a signed proof (`x-filedeck-run-as`).
- A caller is **root-capable** when sign-in is off, or when the account is a system administrator with Act as root on.

Result: a signed-in account that is not root-capable can read files, jobs, git data and archives on a bearer-only node
as the agent's process user. This is finding G1.
The Mac node runs `filedeckd`. A plain Unix account on another node can reach it, because the lookup route is missing
(404) and presence stays "unknown", which `canUseNode` treats as allowed.

### Current access model per route class

"Bearer-only" means the answer of an agent that cannot confirm access.

| Route class | Examples | Who applies the account rule | Bearer-only agent today |
|---|---|---|---|
| Open probes | `/healthz`, `/readyz`, `/api/info` (hub) | Nobody. No data. | Not applicable. |
| Own data | `/api/auth/*`, `/api/vault*`, share tokens, push settings | Hub, by owner. | Not applicable. Share-token reads inherit G1. |
| File and node proxy | `fs/*`, trash, archive, pdf, git, events, `transfer`, compare and ops jobs | Hub `mayUse`. Agent worker as the Unix user or `runAs`. | Served as the agent user (G1, G8). |
| Job lists | `GET /api/jobs`, push watch, account-change cancel | Agent (owner and followers). | Every account's jobs (G2). |
| Disk reads | `mounts`, `stat`, `du`, `groups`, disk history, `/api/disks` | Hub and agent, with `x-filedeck-disk-access` (PR 460). | Refused with 503 for system and folder-only accounts. A grant for `/` skips the header (G6). |
| Machine-wide views | `/api/status`, `/api/v1/changes`, disk pressure, `/api/groups` full, holders, `seesJob` | Hub: administrators see all, others use agent view routes. | View routes answer 404 or 403. Safe for non-administrators. |
| Cleanup log | `GET /api/cleanup/recent` | Agent, with a signed claim and signed proof (PR 461). | 503. Safe. |
| Administration | `/api/admin/*`, `/api/debug/*` | Hub administrator gate. | Not applicable. |
| Metrics | hub `/metrics`, agent `/metrics` | None. Network policy. | Open probe on the hub when no metrics port is set (G10). |

## 2. Design

### 2.1 One shared check

One module holds the rule. Both the hub and the TypeScript agent import it. The hub is the only place that decides.
The agent only says "I applied the rule".

Inputs: the caller identity, the route class and the agent response.
Output: allow, or a refusal with a status and body.

### 2.2 The agent confirmation header

- Name: `x-filedeck-access`. Value: `1`.
- It replaces `x-filedeck-disk-access`. It covers every route class that needs an account rule, not only disks.
- The worker sets it on every response, because a worker answer is the Unix user's answer by design.
- The root process sets it only through one helper, `confirmed(c)`. A route calls it after its own check
  (`sizeAccess`, `groupsAnswer`, the view routes, the owned job routes, the cleanup route).
- The root process never sets it for `asRoot` calls, nor with sign-in off.
- One middleware at the end removes the header from any root-process answer that did not call `confirmed(c)`.
  A new root route fails closed.
- The hub removes every client copy of the header before it forwards a request.
- The Rust agent sends no header until it verifies claims. It then serves non-root-capable callers with 503 `agent upgrade pending`.

### 2.3 The hub route table (deny by default)

A table, `AGENT_ROUTES`, lists every agent route and its class. A route that is not in the table gets 404
for a caller that is not root-capable.
`guardAgentResponse(id, node, route, res)` runs inside `agentCall`, not only inside `proxyNode`.
Internal callers then use it too: disk history, `/api/disks`, push `listJobs`, `cancelAgentJobs`, compares, transfers and MCP.

| Class | Routes | Required permission | Header needed |
|---|---|---|---|
| `open` | probes, `/api/info` with `node`, `version` and `sandbox` only | None. | No. |
| `own` | `/api/auth/*`, vault, share tokens, push settings | Signed-in owner. | No. |
| `account` | file, trash, archive, pdf, git, events, `transfer`, compare, ops, `jobs/size`, `jobs/:id` | `mayUse` on the node. | Yes, unless root-capable. |
| `jobs` | `GET /api/jobs`, push `listJobs`, `cancelAgentJobs` | `mayUse`. | Yes, unless root-capable. Without it the hub skips the agent. |
| `disk` | `mounts`, `stat`, `du`, `groups` restricted, disk history, `/api/disks` | `mayUse` and the grant rules of PR 460. | Yes, for every account that is not root-capable. This includes a virtual account with a grant for `/` (G6). |
| `fullview` | `/api/status`, `/api/v1/changes`, pressure, disk pressure, `groups` full, holders, all-job lists | `fullView(id)` (section 3). | No for `fullView`. Others use the view routes with the header. |
| `cleanup` | `GET /api/cleanup/recent` | `canReadWholeNode` and the signed run-as proof. | Signed proof instead of the header. |
| `admin` | `/api/admin/*`, `/api/debug/*` | Administrator. | No. |
| `none` | `/metrics`, SPA, assets | See open question O3 for `/metrics`. | No. |

Rule of `guardAgentResponse`:

1. If the caller is root-capable, pass the response through.
2. If the class needs the header and the response has `x-filedeck-access: 1`, pass it through.
3. If the header is missing, cancel the response body and answer the retryable 503 below.
4. If the route is not in the table, answer 404.

Presence rule: a lookup 404 means "absent", not "unknown". A system account no longer reaches a node that cannot look it up.

### 2.4 The retryable 503

When a bearer-only agent cannot confirm, the hub answers:

- Status 503.
- Body `{"error":"agent upgrade pending"}`.
- Header `Retry-After: 10`.

The web UI shows "This machine needs an upgrade before your account can use it." The CLI and API clients retry or fail with the same text.
Root-capable callers see no change.

### 2.5 The signed claim for cleanup

The cleanup route keeps the PR 461 design. The hub sends a signed claim and a fresh nonce.
The agent answers with a signed run-as proof that covers the node, the claim and the nonce.
The hub rejects any answer without a valid proof with 503. This proof is stronger than the header, so it stays.
No change is needed for safety. The route moves into the table as class `cleanup`.

### 2.6 Contract test plan

The contract test enumerates every route. It fails when a route is not classified.

1. Walk `app.routes` of the TypeScript agent and of the worker. Compare them with `AGENT_ROUTES`. Fail on any route that is missing or extra.
2. Walk the hub route registrations. Compare them with the hub class list. Fail on any route that is missing.
3. For each class and each agent kind (TypeScript sign-in on, TypeScript sign-in off, Rust list from `lib.rs`), assert the result for these callers:
   root-capable, system account with Act as root off, administrator with Act as root off, folder-only virtual account,
   virtual account with a grant for `/`.
4. Assert that a missing header gives 503 `agent upgrade pending` for `account`, `jobs` and `disk` routes, and that the body is cancelled.
5. Assert that no `confirmed(c)` call is needed to keep a new root route closed (a test route without the call has no header).
6. Assert that the hub strips a client-supplied `x-filedeck-access` and `x-filedeck-disk-access`.
7. Run the agent contract suite in `spawn` and `url` modes (see [Contract tests](contract-tests.md)) so that another agent can prove its header.
8. Assert that push `listJobs` and `cancelAgentJobs` skip an agent without the header.

## 3. Decisions by the owner (6 December 2026)

| Id | Decision | Effect |
|---|---|---|
| G1 | **YES.** Non-root accounts lose access now on bearer-only agents. | The Rust `filedeckd` on the Mac and any TypeScript agent with sign-in off serve only root-capable callers. Default is deny. A missing header gives 503 `agent upgrade pending`. |
| G3 | **KEEP.** Administrators with Act as root off keep the machine-wide views and all-job lists. | `fullView` includes them. No change to `mayReadChanges`, the `full` flag of `/api/groups` or `seesJob` for administrators. |
| G5 | **KEEP.** Administrators with Act as root off, and virtual accounts with a grant for `/`, keep the whole-node cleanup log. | `cleanup` stays as in PR 461. |

Consequences:

- `fullView(id)` replaces the scattered shortcuts (`mayReadChanges`, the `full` flag, `seesJob`, `canReadWholeNode`) with one definition.
  Because of G3 and G5 it is true for: sign-in off, an administrator (any Act as root state), and a virtual account with a grant for `/` where a class names it.
  The cleanup class keeps its own rule from PR 461.
- Administrators with Act as root off still run file operations as the Unix user. Only the machine-wide views are wider.
- The account model text changes. The old text said that system accounts with Act as root off, including administrators, run as the Unix user.
  The new text says: system accounts with Act as root off run file operations as the Unix user.
  Administrators also keep the machine-wide views, all-job lists and the whole-node cleanup log.
  A virtual account with a grant for `/` keeps the whole-node cleanup log.
  Non-root accounts get no access to a node whose agent cannot confirm the check. They see "agent upgrade pending".
- G2, G6, G7, G8 close in the shared check. G6 is a bug, not a policy choice: `diskAccess` must require the header for a grant for `/` too.

### Open questions (no decision yet)

| Id | Question | Options and effects |
|---|---|---|
| O1 | G9: what does `/api/info` show to a caller that is not root-capable? | (a) Only `node`, `version` and `sandbox`. The UI loses the root and read-only prefix list for those accounts. (b) Keep the full answer. No UI change, and the paths stay visible. |
| O2 | G11: the 30 s cache of `cachedOpen` in view streams. | (a) Accept the risk. A mode change shows events for up to 30 s. (b) Cut the cache to 5 s for streams. More access checks per stream. |
| O3 | G10: `/metrics` on the main hub port when no metrics port is set. | (a) Answer 404 on the main port when sign-in is on. Scrapers on that port break until they use the metrics port. (b) Always 404 on the main port. (c) Keep it. The chart sets a metrics port, so chart installs are safe. |
| O4 | Should the Mac node get a lookup route now, before the Rust agent verifies claims? | (a) Yes. System accounts can sign in there and the presence rule is exact, but the node stays closed to non-root callers. (b) No. Wait for the Rust claim check. Less work now. |
| O5 | Does an administrator with Act as root off still see an agent without the header in `fullview` routes? | (a) Yes. Administrators are root-capable for views only. (b) No. They get 503 like others. Safer, but the Mac node status disappears for them. |

## 4. Rollout plan

Order: agents first, then hub. Each step ships alone and keeps the previous step working.

| Step | Change | Old agent with new hub | New agent with old hub | What users see | Tests |
|---|---|---|---|---|---|
| 1 | Agent: send `x-filedeck-access` next to `x-filedeck-disk-access`. Add `confirmed(c)` and the closing middleware. Add the lookup route to the TypeScript agent with sign-in off. | Not applicable. | The old hub ignores the new header. | Nothing. | Header present on worker answers. Absent on root answers without `confirmed(c)`. |
| 2 | Hub: add `AGENT_ROUTES`, `guardAgentResponse` in `agentCall` in report-only mode. It logs would-be refusals and a metric. Treat a lookup 404 as absent. | The hub logs each missing header. Behaviour is unchanged. | Works. | Nothing. | The contract test of section 2.6. The log shows every missing header. |
| 3 | Hub: enforce. Missing header gives 503 `agent upgrade pending`. Accept `x-filedeck-disk-access` as an alias for disk routes only. | Non-root accounts see 503 on bearer-only nodes (the Mac node, TypeScript agents with sign-in off). Root-capable accounts see no change. | Works. The old hub is more open, as today. | Non-root accounts lose the Mac node until it upgrades. The UI shows the upgrade message. | Matrix of 2.6 point 3. A job list excludes the other accounts' jobs. |
| 4 | Rust agent: verify claims and send the header. Add the lookup route. | Works. The header appears. | Works. | Non-root accounts regain the Mac node. | Rust contract run in `url` mode. Header on every listed route. |
| 5 | Hub: drop the `x-filedeck-disk-access` alias. Replace administrator shortcuts with `fullView`. Update the account model text. | The alias agents from before step 1 get 503 on disk routes. Check that none run. | Works. | Nothing new. | `fullView` test for each caller. Docs check. |

Mixed-version rules:

- Old agent with new hub: closed for non-root-capable callers from step 3. This is the intended G1 change.
- New agent with old hub: the old hub sends no new rules, so behaviour equals today. The agent still enforces what it can.
- During a Helm rollout, a TypeScript agent that restarts with sign-in off gives a short 503 window, not an open window.
- Roll back by setting the hub back to report-only. Do this with a configuration flag, not a new image.

## 5. Status

Done (merged to `main`):

- PR 460: disk overview API and `x-filedeck-disk-access` for disk routes. Closes G7.
- PR 461: recent agent cleanup with a signed claim and run-as proof.
- PR 464: Mac metrics and cleanup events in the disk overview.
- PR 473: `/api/disks` hardening. Cleanup events and Mac metrics need `canReadWholeNode`. This closes G4.

Not done:

- The shared check, `AGENT_ROUTES` and `x-filedeck-access` (G1, G2, G6, G8).
- The lookup route and the presence rule (G1).
- `fullView` and the account model text (G3, G5 wording).
- The contract test that lists every route.
- Open questions O1 to O5 (G9, G10, G11 and two rollout points).
- The Rust agent claim check.
