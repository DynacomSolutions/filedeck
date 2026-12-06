# Node access: design of the shared check

Status: shipped in PR 483 (squash `4235192` on `main`), with its review fixes. Source: the route audit of 6 December 2026 (findings G1 to G11).
This page records why the check has its shape, what changed from the first plan, and the owner decisions.
The behaviour of the code is in `docs/node-access.md`. If the two pages differ, the code and `docs/node-access.md` win.
Sections 1 and 2 keep the first plan for history. Section 3 says what shipped.

## 1. The problem (as found)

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

## 2. First plan (history)

This section is the plan before the build. Section 3 lists each change from it.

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

## 3. What shipped (PR 483)

Check each line against `server/src/node-access.ts` and `server/src/hub.ts` on `main`.

### 3.1 Changes from the first plan

| First plan | Shipped |
|---|---|
| Agent sends `x-filedeck-access` on each response. | The hub asks `GET /api/info` of each agent, as the caller. The flag `accessHeader: true` means that the agent applies account rules. The TypeScript agent with sign-in on says it (`agent.ts`). The Rust agent has no such flag, so it does not confirm. A TypeScript agent with sign-in off says `false`. |
| `guardAgentResponse` checks each response. | `decideNodeAccess` decides before the call. `needsConfirmation` tells the hub to probe first. A change never runs on an agent that cannot confirm. |
| Unknown route gives 404. | A route that is not in the table gives 403, except for sign-in off and a caller that acts as root. |
| Nine classes. | Eight classes (section 3.2). |
| Report-only step, then enforce. | One step. The hub enforces. Roll back with the previous image. |
| Lookup 404 means "absent" (presence rule). | Not shipped. An unknown answer still keeps a node open for a system account (`canUseNode`). The agent refuses a name it does not know. |
| `fullView(id)` replaces the shortcuts. | Not shipped as one function. The shared check uses `canReadWholeNode` (an administrator, or a grant for exactly `/`). |
| Contract test for every route. | Done: `server/test/node-access-routes.test.ts` (section 3.5). |

### 3.2 Route classes

`AGENT_ROUTES` has **77 entries** (counted by running the table on `main`). Each entry has one exact method, a class and a reason.

| Class | Entries | Routes |
|---|---|---|
| `public` | 3 | `/healthz`, `/readyz`, `/api/info` |
| `cleanup-log` | 1 | `/api/cleanup/recent` |
| `whole-node-read` | 5 | `/api/node-status`, `/api/v1/changes`, `/api/v1/pressure`, `/api/v1/disk-pressure`, `/api/v1/disk-pressure/stream` |
| `whole-node-view` | 1 | `/api/groups` |
| `folder-read` | 39 | file and folder reads, `/api/mounts`, `/api/du`, `/api/events`, git, archive, PDF, trash list, upload status, `/api/fs/zip-ticket`, the five `/api/v1/view/*` routes |
| `folder-write` | 18 | file and trash changes, uploads, `/api/jobs/compress`, `/extract`, `/drive-test` |
| `own-jobs` | 5 | `GET /api/jobs`, `POST /api/jobs/size`, `GET` and `DELETE /api/jobs/:id`, `POST /api/jobs/:id/cancel` |
| `admin` | 5 | `/api/v1/holders`, `/api/debug/heap`, `/api/debug/cpu-profile`, `/api/debug/heap-sample`, `/metrics` |

Total: 3 + 1 + 5 + 1 + 39 + 18 + 5 + 5 = 77.
`docs/node-access.md` showed 4 for `own-jobs`. The code has 5. That page is corrected in this branch.

### 3.3 The relaxed rule (G3 and G5)

The first plan made every account that is not root-capable wait for a confirming agent. The shipped rule is wider for one group.
A caller that may read the whole node (`canReadWholeNode`: an administrator, or a virtual account with a grant on exactly `/`) needs **no confirmation** for:

- `whole-node-read` routes, from any agent.
- `whole-node-view` (`/api/groups`), from any agent. The disk rules of `docs/disks-api.md` still apply to this route.
- `cleanup-log`. The agent signs a proof and the hub checks it.

Reason: the agents apply no account rule to the `whole-node-read` routes. The hub's check is the guard. An old agent changes nothing for them.
Every other route still needs a confirming agent (`pending`, 503), an administrator with Act as root off included.
An administrator keeps the machine-wide views on a Mac node. Files, folders, jobs and the holders list on that node need Act as root.

### 3.4 Review fixes M1 and M2

- **M1.** The hub refuses (403) a path that holds an escaped slash, backslash, question mark, hash or percent sign (`%2F`, `%5C`, `%3F`, `%23`, `%25`). It also refuses a path whose class changes when it is decoded. The agent is not asked. The agent reads these escapes another way than the hub. A path could otherwise look `public` and reach a private route. A route is `public` only by its plain name.
- **M2.** The agent `/metrics` through the hub is for callers that act as root and for administrators. Other accounts get 403, a grant on `/` included. The class is `admin`. `/healthz` and `/readyz` stay public.

### 3.5 The probe cache

The hub keeps the answer of `GET /api/info` for each node (`CONFIRM_MS` and `NOT_CONFIRM_MS` in `hub.ts`):

- A positive answer (`accessHeader: true`) is kept **15 seconds**.
- A negative answer is kept **10 seconds**.
- The hub keeps only a 200 answer in JSON. A 401, a 500 or text that is not JSON is not kept. The caller gets the agent's own 401, or a 502 with `agent unavailable`. The next caller is asked again.
- The hub drops the kept answer after a connection error on the call, and after a 401 from the agent.

The brief for this update said 60 seconds for a positive answer. The code on `main` says 15 seconds. This page follows the code. Change the constant and this line together if the owner wants 60.

### 3.6 Tests that prove it

All are in `server/test/node-access-routes.test.ts` unless named.

| Claim | Test |
|---|---|
| Every route of the TypeScript agent, its worker and the Rust agent is in the table. No stale entry. | The first four tests of the file. The Rust ones skip when the Rust sources are missing. |
| M1 | `M1:` tests (a class test and a hub test that asserts 403 and "the agent was not asked"). |
| M2 | `M2:` tests (class, and hub 403 for three account kinds). |
| Fail closed for an administrator with Act as root off | `hub: an administrator with Act as root off is treated as any account ...` |
| Probe: only a 200 JSON answer is kept | `L1:` |
| Probe: a 401 drops the kept answer | `L2:` |
| Client copies of the confirmation headers do not make an agent confirm | `hub: a client's own copy of a confirmation header ...` |

Gaps (no test today):

- The 15 s and 10 s lifetimes. No test checks the two times.
- The drop of the kept answer after a **connection error**. `L2:` covers the 401 case only.

## 4. Decisions by the owner (6 December 2026)

| Id | Decision | Effect |
|---|---|---|
| G1 | **YES.** Non-root accounts lose access now on bearer-only agents. | The Rust `filedeckd` and any TypeScript agent with sign-in off serve a non-root caller only the `public` routes and, for an administrator or a grant on `/`, the machine-wide views. A missing confirmation gives 503 `agent upgrade pending`. |
| G3 | **KEEP.** Administrators with Act as root off keep the machine-wide views. | See section 3.3. |
| G5 | **KEEP.** Administrators and a grant on `/` keep the whole-node cleanup log. | Class `cleanup-log`. |

Administrators with Act as root off still run file operations as the Unix user. Only the machine-wide views are wider.
G2, G6, G7 and G8 close in the shared check. G6 was a bug: a grant on `/` does not skip the confirmation on disk routes.

## 5. Open questions: the defaults the owner accepted

| Id | Question | Accepted default | State and proof |
|---|---|---|---|
| O1 | G9: what does `/api/info` show to a caller that does not act as root? | Version and health only. | **Shipped.** The hub answers `{ ok, version, accessHeader }` (`hub.ts`, the `/api/info` branch of the proxy). No path, host or node id. Test: `O1:`. The hub's own `/api/info` is unchanged. |
| O2 | G11: the 30 s cache of `cachedOpen` in view streams. | The cache is made for one caller. A root view is never served to a non-root caller. | **Shipped.** `status-view.ts` calls `cachedOpen(mayOpenFor(c, ...))` for each request, from the caller's own claim. No cache is shared. Test: `O2:` (a root cache and a plain cache give different answers, and the source has one `cachedOpen(` call with the caller's claim). There is no end-to-end test with two callers on one hub. |
| O3 | G10: `/metrics` on the main hub port. | Not on the public hub port. | **Not shipped.** Board row 297. Today `hub.ts` serves the hub's own `/metrics` on the main port when `FILEDECK_HUB_METRICS_PORT` is not set. The chart sets the port. M2 covers only the agent `/metrics` through the hub. |
| O4 | A lookup route on the Mac node. | Later. | **Not shipped.** Board row 298. The Mac agent keeps "agent upgrade pending" for non-root callers until the Rust agent verifies claims and confirms. |
| O5 | An agent without the confirmation, and an administrator with Act as root off. | Fail closed. | **Shipped, with one limit.** Files, folders, jobs and the holders list give 503. The machine-wide views (`whole-node-read` and `whole-node-view`) stay open to that administrator on every agent (section 3.3). Test: `O5:` and the administrator test in section 3.6. |

Note on O5: the owner text said "no fullview routes". The code keeps the machine-wide views for administrators (the G3 decision). This page follows the code. Ask the owner if "no fullview routes" must also close those views.

## 6. Release note

Upgrade the agents first, then the hub.

- Non-root users see "agent upgrade pending" on the Mac node and on nodes with sign-in off, until the agents on those nodes are upgraded.
- The web app shows "This machine's agent is being upgraded. Try again soon." It does not show an offline state.
- Administrators with Act as root off keep the machine-wide views on those nodes. Files, folders and jobs need Act as root.
- A root-acting user and a hub with sign-in off see no change.
- An older hub does not read the flag, so it keeps its old behaviour.

## 7. Status

Done (merged to `main`):

- PR 460: disk overview API. Closes G7.
- PR 461: recent agent cleanup with a signed claim and proof.
- PR 464: Mac metrics and cleanup events in the disk overview.
- PR 473: `/api/disks` hardening. Closes G4.
- PR 483: the shared check, the route table, the probe, M1 and M2, and the contract tests. Closes G1, G2, G6 and G8.

Not done:

- Hub `/metrics` off the public port (O3, row 297).
- The lookup route and the presence rule for the Mac node (O4, row 298).
- The Rust agent claim check, so that the Mac node can confirm.
- Tests for the probe lifetimes and the connection-error drop.
