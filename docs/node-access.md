# Node access check

The hub calls agents for every file, folder, job and status route. One shared check decides each call.
The check is in `server/src/node-access.ts`. The hub runs it in `agentCall`, so proxy routes, hub jobs, compares, transfers, push, account-change cleanup and MCP tools all use it.

## What the check reads

- The caller: sign-in off, a system account (with or without Act as root), an administrator, or a virtual account with its grants. A scoped API token or a share link is judged as the account behind it.
- The agent: whether it applies the caller's account rules. The hub asks `GET /api/info` for each node, as the caller, and keeps the answer for 15 seconds (10 seconds when the answer is no). It keeps only a 200 answer in JSON. For any other answer (a 401, a 500, text that is not JSON) it keeps nothing: that caller gets the agent's own 401 or a 502, and the next caller is asked fresh. It also drops the kept answer after a connection error or a 401 from the agent. The flag `accessHeader: true` means yes. A TypeScript agent with sign-in on says yes. The Rust agent and a TypeScript agent with sign-in off do not say it, so they are bearer-only agents. The Rust agent has `POST /api/auth/lookup` (the hub's account lookup for presence and Tailscale sign-in), but it does not apply the caller's account rules on its other routes. So it still does not say `accessHeader: true`.
- The route class, from the route table.

The hub asks before it sends the call. A change never runs on an agent that cannot confirm.
Tests only: `createHub(cfg, ..., { agentsConfirm: true })` skips the question. The default is false.

## Route table

`AGENT_ROUTES` lists every agent route with a class and a reason. A route that is not in the table is denied (403) for every caller except a system administrator with Act as root on, and a hub with sign-in off.
Each entry has one exact method (`GET` also covers `HEAD`). A new method on a known path is not in the table, so it is denied.
The hub refuses (403) a path that holds an escaped slash, backslash, question mark, hash or percent sign (`%2F`, `%5C`, `%3F`, `%23`, `%25`), and a path that has another class once it is decoded. A route is `public` only by its plain name.
The test `server/test/node-access-routes.test.ts` reads the TypeScript agent, its account worker and the Rust agent router. It fails when a route is missing from the table.

| Class | Routes | Meaning |
|---|---|---|
| `public` (3) | `/healthz`, `/readyz`, `/api/info` | No account data. Never checked. |
| `cleanup-log` (1) | `/api/cleanup/recent` | Whole-node cleanup log. The agent checks a signed claim and the hub checks its proof, so no confirmation is needed. |
| `whole-node-read` (5) | `/api/node-status`, `/api/v1/changes`, `/api/v1/pressure`, `/api/v1/disk-pressure` (and stream) | Machine-wide data. Needs an administrator or a grant for `/`. Any agent serves it: the agents apply no account rule to these routes, so the hub's check is the guard. |
| `whole-node-view` (1) | `/api/groups` | Full for the callers above (from any agent, subject to the disk rules of `docs/disks-api.md`), a filtered view for other accounts (only from an agent that confirms). |
| `folder-read` (39) | `/api/fs/*` reads, `/api/mounts`, `/api/du`, `/api/events`, `/api/git/*`, `/api/archive/list`, `/api/pdf/*`, `/api/trash/list`, `/api/v1/view/*` | Data of files and folders. |
| `folder-write` (18) | `/api/fs/*` changes, uploads, trash changes, `/api/jobs/compress`, `/extract`, `/drive-test` | Changes to files. |
| `own-jobs` (5) | `/api/jobs`, `/api/jobs/size`, `/api/jobs/:id` (read and dismiss), `/api/jobs/:id/cancel` | The jobs of the caller. |
| `admin` (5) | `/api/v1/holders`, `/api/debug/*`, `/metrics` | Administrators only, and an agent that confirms. The hub proxies `/metrics` for administrators only. Scrapers use the pod address. |

## Outcome

| Caller | `public` | `cleanup-log` | `whole-node-read` | `whole-node-view` | `admin` | `folder-read`, `folder-write`, `own-jobs` | Not in the table |
|---|---|---|---|---|---|---|---|
| Sign-in off, or system administrator with Act as root on | allow | allow | allow | allow | allow | allow | allow |
| Administrator, Act as root off (system or virtual) | allow | allow | allow | allow | agent confirms: allow. Else 503 | agent confirms: allow. Else 503 | 403 |
| Virtual account with a grant for `/` | allow | allow | allow | allow | 403 | agent confirms: allow. Else 503 | 403 |
| Virtual account inside folder grants | allow | 403 | 403 | agent confirms: folders only. Else 503 | 403 | agent confirms: folders only. Else 503 | 403 |
| System account, Act as root off | allow | 403 | 403 | agent confirms: allow. Else 503 | 403 | agent confirms: allow. Else 503 | 403 |

Fail closed: an agent that does not confirm serves no file, folder, job or administrator route to anyone who does not act as root, an administrator included. Only a caller that may read the whole node (an administrator, or a grant for `/`) gets the machine-wide views from such an agent.

- The 503 text is fixed: `{"error":"agent upgrade pending"}` with `Retry-After: 10`. It holds no agent data and no path. The agent is not asked.
- A virtual account inside its folder grants is "folders only". The hub and the agent keep it to its folders, as before.
- A caller that does not act as root gets only `ok`, `version` and the `accessHeader` flag from `/api/info`. No path, host or node id.
- The 30 s folder cache of the view routes is made for each request, from the caller's own claim. It is never shared between callers.
- The proxy removes `x-filedeck-disk-access` from the client request. A client cannot make an agent confirm.

## Behaviour by agent

| Agent | Root-acting caller, sign-in off | Other callers |
|---|---|---|
| TypeScript, sign-in on | As today. | As today (disk routes keep the checks of `docs/disks-api.md`). |
| TypeScript, sign-in off | As today. | 503 `agent upgrade pending` for files, folders, jobs and administrator routes. `public` and the machine-wide views for an administrator or a grant for `/` are served. The cleanup log depends on the hub's account binding: where the hub cannot bind the account it answers 503 "local account binding unavailable" (a virtual account with a grant for `/` gets that answer). |
| Rust `filedeckd` (Mac) | As today. | Same as the line above. |

This closes two gaps. A plain system account or a folder-only account no longer reads files through a bearer-only agent, which serves them as its own process user. `GET /api/jobs` on such an agent no longer lists the jobs of every account.

## Account model: what each account sees

Decision: administrators with Act as root off keep the machine-wide views and the whole-node cleanup log. They also see the hub jobs and compares of other accounts (copy, move, compare). They do not open other users' files: files, folders and jobs go as the Unix user, and need Act as root for more.

- Machine-wide views for administrators, from any agent that serves them (the holders list needs an agent that confirms): change events, node status, disk pressure, holders, storage groups with paths, and the whole-node cleanup log.
- A virtual account with a grant for `/` also reads the whole-node cleanup log and the full storage groups.
- Every other account sees only what its Unix user, or its folder grants, can open.

## Rolling update

Upgrade the agents first, then the hub.

- While a Mac node (Rust agent) or a node with sign-in off is not upgraded, accounts that do not act as root see `agent upgrade pending` for files, folders and jobs on that node. The web app shows "This machine's agent is being upgraded. Try again soon.", not an offline state.
- Administrators with Act as root off keep the machine-wide views on those nodes. They get 503 for files, folders, jobs and the holders list.
- To keep full access during the wait, an administrator turns on Act as root. Plain accounts wait until the agent runs a version that confirms.
- An older hub does not read the flag, so it keeps its old behaviour.
