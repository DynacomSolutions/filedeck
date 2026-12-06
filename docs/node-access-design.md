# Node access: one shared check (design draft)

Status: DRAFT. This file changes no behaviour. A separate PR builds the code and `docs/node-access.md`.

Source note: the route audit file of 6 Dec 2026 was not available to the author of this draft.
The route classes below come from reading `server/src/hub.ts`, `server/src/agent.ts` and `server/src/disk-overview.ts`.
The draft uses the finding names G1, G3 and G5 only. Other audit findings are not restated here.

## 1. Problem and current model

The hub and the agent each decide access in their own code.
Some agent routes confirm access to the hub. Many routes do not.
A bearer-only agent has no signed user claim. It serves a signed-in account as the agent process user.

| Route class | Hub check today | Agent confirmation today |
|---|---|---|
| `/api/disks`, `/api/disks/history` | `diskAccessFor` per node | `x-filedeck-disk-access` on `/api/mounts` and `/api/du`. Worker confirms `stat`. |
| `/api/nodes/:node/api/groups` | `groupAccessFor` | Header when the view is restricted |
| `/api/mounts`, `/api/fs/stat`, `/api/du` | `diskAccessFor`, path check for folder-only grants | Header, `503 agent upgrade pending` if missing |
| Cleanup log (`/api/cleanup/recent`) | `canReadWholeNode` | Signed claim and run-as proof (PR 461) |
| Status, changes, pressure, holders | Administrator, or the agent view routes | None |
| Debug routes | Administrator only, never with sign-in off | Claim or loopback |
| File, git, archive, upload, jobs, trash, vault routes (`/api/nodes/:node/*`) | `mayUse(node)` only | Agent sign-in and worker gate. None on bearer-only agents. |

## 2. Proposed design

1. One shared function, `nodeAccess(identity, node, route class)`. The hub and the agent both call it. It lives in one module so the two cannot drift.
2. The hub route table denies by default. Each route class lists one required permission. A route that is not in the table returns 403.
3. The agent confirms each successful gated read with one header. Name: `x-filedeck-node-access: 1`. It replaces `x-filedeck-disk-access` over time. Both are sent during rollout.
4. If the agent cannot confirm, the hub returns a retryable `503` with `{"error":"agent upgrade pending"}` and `Retry-After`. This applies to bearer-only agents.
5. The cleanup route keeps the signed claim and run-as proof from PR 461.
6. A contract test lists every agent route. Each route is either gated or in an explicit safe list.

Required permission per route class:

| Route class | Required permission |
|---|---|
| Node list, health, info | Signed in, node allowed |
| File, git, archive, upload, trash, vault | Signed in, node allowed, agent confirms |
| Mounts, stat, du, groups | Disk access of the account, agent confirms |
| Machine-wide views, all-job lists, cleanup log | Whole-node read (see section 3) |
| Status, changes, pressure, holders | Administrator, or the view routes of the account |
| Debug | Administrator, sign-in on |
| Agent sign-in routes | Never forwarded |

### Contract test plan

- Enumerate routes from the agent app. Fail when a route is neither in `GATED` nor in `SAFE`.
- For each `GATED` route, call it through a bearer-only agent. Expect `503 agent upgrade pending` from the hub and no data.
- For each `GATED` route, call it with a confirming agent. Expect the header and the data.
- For each role (root, non-root, administrator with Act as root off, virtual with and without a grant on `/`), assert the allowed set.
- Run the same file in `inprocess` and `spawn` modes. The Rust agent runs it in `url` mode (`docs/contract-tests.md`).

## 3. Decisions

DECIDED, 6 Dec 2026:

- **G1.** Non-root accounts lose access now to nodes whose agent is bearer-only (the Rust `filedeckd` on the Mac, and TypeScript agents with sign-in off). The hub denies by default. It returns the retryable `503 agent upgrade pending` when the confirmation header is missing.
- **G3.** An administrator with Act as root off keeps machine-wide views and all job lists. A virtual account with a grant on `/` does too. The account model text changes to match.
- **G5.** An administrator with Act as root off, and a virtual account with a grant on `/`, keep reading the whole-node cleanup log.

Still open: none from the first list. Open points that remain:

- **Q1.** Name of the header. Option A: `x-filedeck-node-access`. Option B: keep `x-filedeck-disk-access` for every route. A gives a clear name and needs a dual-send period. B has no rename and keeps a misleading name.
- **Q2.** `Retry-After` value for `agent upgrade pending`. Option A: 60 s. Option B: none. A helps clients back off. B is simpler.
- **Q3.** Safe list. Which routes may stay ungated (for example `/healthz`, `/api/info`)? Each entry needs an owner sign-off.

## 4. Rollout

| Step | Change | Mixed versions | What breaks for users | Tests |
|---|---|---|---|---|
| 1 | Add the shared module and the contract test in report-only mode | None | Nothing | Route enumeration test, unit tests of `nodeAccess` |
| 2 | Agents send `x-filedeck-node-access` on gated routes (also the old header) | Old hub ignores the new header. New agent with old hub works. | Nothing | Contract test for header presence |
| 3 | Hub reads the new header and denies by default | Old agents have no header, so the hub returns 503 for non-root accounts (G1 decided). New hub with old agent: 503 until upgrade. Old hub with new agent: works. | Non-root accounts lose bearer-only nodes until the agent is upgraded. Root and administrators keep access. | Hub tests per role, 503 body and `Retry-After` |
| 4 | Upgrade the Mac `filedeckd` and agents with sign-in off | Mixed fleet during the upgrade | Access returns per node | Live check per node |
| 5 | Remove the old header and the report-only mode | Agents older than step 2 get 503 | None if step 4 is complete | Full contract run |

## 5. Done and not done

Done:

- PR 460: cached disk overview API.
- PR 461: recent cleanup by node, with signed claim and run-as proof.
- PR 464: Mac metrics and cleanup events in the disk overview.
- PR 473: `/api/disks` hardening.

Not done:

- The shared function and the default-deny route table.
- The agent confirmation for file, git, archive, upload, trash, vault and job routes.
- The route-enumeration contract test.
- Upgrades of the Mac `filedeckd` and TypeScript agents with sign-in off.
