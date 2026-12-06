# Disk overview API

`GET /api/disks` returns the configured machines that the caller can use. The hub caches the result for 10 seconds when sign-in is off.
With sign-in on, the hub checks access for each request so changes to folder permissions take effect on the next read.
A signed-in account or a configured API token with the `fs-read` scope can use this route.

## Rollout

Upgrade the agents first, then the hub. The hub uses the agent's response header to confirm that it checked Unix permissions.

| Agent version | Account type | Expected result |
|---|---|---|
| Bearer-only or older agent returns success without the response header | System account with Act as root off, including an administrator | Direct stat, history and top consumers return HTTP 503 with `agent upgrade pending` and `Retry-After`. The overview shows this error for the node and omits its mounts. |
| Any agent returns HTTP 5xx for the history stat check | System account with Act as root off, including an administrator | History returns HTTP 503 with `agent unavailable` and `Retry-After`. |
| Previous agent with the response header and no `accessHeader` flag in `/api/info` | System account with Act as root off, including an administrator | Direct stat, history, overview and top consumers return data for paths the agent confirms the account can access. |
| Current agent with the response header and the `/api/info` flag | System account with Act as root off, including an administrator | The same Unix permission checks apply. |
| Any supported agent | Administrator with Act as root on | The hub returns history, overview and top consumers without a Unix permission check for the account. |
| Bearer-only agent | Virtual account with node grants | History and overview show permitted mounts. Top consumer data still requires a permission check by the agent. |

## Response

| Field | Value |
|---|---|
| `at` | Time of the overview in Unix milliseconds. |
| `omittedNodes` | Number of nodes that did not fit in the response. Present only when greater than zero. |
| `nodes[]` | One entry per visible machine. Network sources do not appear. |
| `nodes[].node` | Configured machine name. |
| `nodes[].state` | `ok` if at least one mount has current capacity and recent history. Otherwise `no data`. |
| `nodes[].error` | Optional reason when the agent or part of its data is unavailable. An offline node has an empty mount list. |
| `nodes[].omittedMounts` | Number of mounts that exceeded the mount, time or response limits for this node. Present only when greater than zero. |
| `nodes[].mounts[]` | Local data mounts from the grouped mount list. The hub excludes network mounts, pseudo-filesystems and grouped runtime mounts. |
| `nodes[].cleanup` | Empty list. The cleanup data source is not wired yet. |
| `nodes[].mac` | `null` on `macbook-m3-max` only. The Mac metrics source is not wired yet. |

Each mount has these fields.

| Field | Value |
|---|---|
| `path`, `device` | Mount path and filesystem device from the agent. |
| `size`, `used`, `free`, `percent` | Current capacity in bytes and use as a percentage. Unavailable values are `null`. |
| `state` | `green` below 80%, `amber` from 80% to below 85%, and `red` from 85%, with the default settings. A mount without current capacity or seven-day history has state `no data`. |
| `alert` | The sampled alert is `high` when use reaches the high threshold. It stays `high` until use reaches or falls below the clear threshold. Otherwise it is `null`. |
| `day`, `week` | The last 24 hours and seven days. Each has `points` and `changeBytes`. |
| `consumers` | The largest folders from the agent's stored sizes. |

Each trend point has `time`, `total`, `used` and `free`. Times use Unix milliseconds and sizes use bytes.
The 24-hour series uses hourly samples and has at most 48 points. The seven-day series keeps the latest hourly sample in each three-hour interval, up to 56 points.
The change is the difference between the latest sample and the sample at or before the start of the window, for the same filesystem.
If either measurement is missing, `changeBytes` is `null`.
The hub reads history for up to 512 mounts per request.

`consumers.state` is `stored`, `not stored yet` or `unavailable`. The hub reads completed directory rows from the same store as `filedeck du --cached`.
Both the TypeScript and Rust agents support this read.
A virtual account gets folder rows only when the agent confirms that it checked the account's folder permissions.
When the agent cannot confirm access, the mount keeps its totals and the hub reports that consumers are unavailable for the account.
`children` lists up to 15 direct children by allocated bytes. `largestChildChildren` lists up to 15 direct children of the largest folder, if stored.
Each item has `path`, `bytes`, `scannedAt`, `mtime`, `owner` and `stale`. The two timestamps use Unix milliseconds.
`owner` contains a numeric `uid` and a name if available, or is `null` when the agent cannot verify ownership.
The agent marks a row stale if it predates watcher coverage, has no coverage or no longer matches the directory.
`truncated` indicates that the permission-filtered lookup reached its read limit before it could complete the ranking.

Run `filedeck disks --overview [node]` to print the same report as JSON. The CLI uses the hub for all rows, including stored sizes.

For an overview, exit code 0 means the report is complete. Exit code 1 means the report failed or is partial, truncated or has omissions.
Exit code 2 means the command arguments are invalid or the token is missing.
The JSON keeps `consumers.truncated` and both omission counts when present.
