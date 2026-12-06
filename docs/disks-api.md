# Disk overview API

`GET /api/disks` returns the configured machines that the caller can use. The hub caches the result for 10 seconds when sign-in is off.
With sign-in on, the hub checks access for each request so changes to folder permissions take effect on the next read.
A signed-in account or a configured API token with the `fs-read` scope can use this route.

## Rollout

Upgrade the agents first, then the hub. Every other agent route has the same rule: see [Node access check](node-access.md). A bearer-only agent also gets `agent upgrade pending` for files and jobs, not only for the disk routes. Only the agent's response header `x-filedeck-disk-access: 1` confirms that the agent applied the caller's access rules.
The hub removes any copy from the client request. Agents can supply the header even if their `/api/info` response lacks the `accessHeader` flag.

| Account | Success with header `1` | Bearer-only reply, any status | Reply with another header value | Error with header `1` |
|---|---|---|---|---|
| Act as root on, or sign-in off | Routes return data. History reads the hub store. | Same. Direct routes preserve the agent status. | Same as bearer-only. | Direct routes preserve the agent status. History reads the hub store. |
| System account, Act as root off | Routes use results checked by the agent. | Direct reads and history return the same retryable 503 for 200, 403, 404 and 5xx. The overview omits that node's mounts. | Same as bearer-only. | Direct routes preserve the status. History returns 403 for refusals and retryable 503 for 5xx. The overview omits data where a check fails. |
| Administrator, Act as root off | Same as other system accounts. | Same as other system accounts. | Same as other system accounts. | Same as other system accounts. |
| Folder-only virtual account | Mounts, overview and history use the folder grant. Stat, folder sizes and consumer reads also require the header. | Mounts and history use the grant. Stat, folder sizes and consumer reads return retryable 503. The overview keeps mount totals and omits consumer rows. | Same as bearer-only. | Stat, folder sizes and consumer reads preserve the status. Mount list errors return 502. History uses the grant. |
| Identity pending or unknown | The sign-in gate returns 503 when Tailscale cannot verify the session, or 401 for an unknown session. | Same. | Same. | Same. |

Direct reads and history return `agent upgrade pending` with `Retry-After: 10` when they need the header and the agent does not confirm the check.
The overview returns HTTP 200 with a per-node error. A checked mount list error leaves the node's list empty.
A checked stat error omits that mount. A checked consumer error leaves its consumer data unavailable.
The hub returns 403 before contacting the agent for a path outside a folder grant or a node hidden from the account.

## Route audit

This audit lists the routes that this change covers. It is not a full audit of every hub route. The section "Not covered by this change" names the routes that it leaves out.

| Hub route or caller | Agent answer and access rule |
|---|---|
| `GET /api/disks` | Reads `/api/mounts?all=1`, checks each mount with `/api/fs/stat` for system accounts with Act as root off, and reads cached consumers from `/api/du`. |
| `GET /api/v1/disk-history` | For system accounts with Act as root off, checks the mount with `/api/fs/stat` before it reads the hub store. |
| Node proxy `GET /api/mounts`, with or without `all=1` | Checks the response header for system accounts with Act as root off. Filters paths and aliases by grant for folder-only accounts. |
| Node proxy `GET /api/fs/stat` | Checks folder grants before the request. Requires the header for system accounts with Act as root off and folder-only accounts. |
| Node proxy `GET /api/du` | Covers ordinary reads, `cachedOnly=1`, `children=1`, `fresh=1` and `refresh=auto`. Checks the requested folder and response paths against the folder grant. Requires the header for folder-only accounts and system accounts with Act as root off. |
| Node proxy `GET /api/du?cachedOnly=1&topConsumers=1` | Uses the same grant checks for the request and both ranks of returned rows. Requires the header for all virtual accounts and system accounts with Act as root off. |
| MCP `filedeck_du` | Calls the cached `du` proxy as the account behind the MCP grant. An unconfirmed reply appears as an unavailable tool result. |
| MCP `filedeck_stat` | Calls the stat proxy as the account behind the MCP grant. The same path and header checks apply. |
| MCP `filedeck_storage_groups` | Calls the aggregate groups route as the account behind the MCP grant. The groups matrix below applies. |
| Overview cleanup and Mac metrics | The hub returns an empty cleanup list and no Mac metrics field where applicable. These fields make no agent calls. |
| Background capacity sampler | Reads the mount list with its internal sampling credential. The hub applies the caller's access rules when serving stored samples or alerts. |

The node proxy uses the same handler for `/api/nodes/:node`, `/api/dot-nodes/@.` and `/api/dot-nodes/@..`.
For folder-only `du` reads, the hub removes rows and mount references outside the grant.
The hub reads such a reply with a limit of 8 MiB (8,388,608 bytes). It uses the same limit for mount lists. If the agent sends more, the hub cancels the agent reply. A folder-only `du` read returns 413 with the fixed text `folder size answer is too large; reduce --max-depth`, no path data and no `Retry-After`, because a retry cannot help. Reduce `--max-depth` or ask for a smaller folder. A larger mount list returns 503 with `Retry-After: 10`.
The hub allows 8 folder-only `du` reads at the same time. A ninth request gets 503 with `Retry-After: 5`.
A `du` response without stored data (204) or with a pending scan (202) still needs confirmation when the matrix requires it.
The CLI and API tokens with the `du` scope use the same proxy and account checks.
A virtual account with a grant for `/` can read mount lists and stat across that node. A grant for `/` also permits ordinary folder size reads. Consumer reads still require the header.
A mount response with an error gives a folder-only account a generic 502. The overview reports the mount list as unavailable.

| Other disk routes | Access rule |
|---|---|
| `GET /api/v1/disk-pressure`, `GET /api/v1/disk-pressure/stream`, `GET /api/v1/disk-pressure/nodes` and the node proxy forms | Sign-in off and administrators use the full diagnostics routes. Other signed-in accounts use the agent's view routes. |
| Node proxy `GET /api/v1/pressure` | Uses the same full or limited diagnostics view. |

The diagnostics use their own view routes.
MCP `filedeck_disk_pressure`, `filedeck_disk_pressure_nodes` and `filedeck_pressure_levels` use those routes under the MCP account. See [Disk pressure](disk-pressure.md).

### Related file and job reads

| Hub route or caller | Access rule |
|---|---|
| Node proxy `GET /api/fs/list` and MCP `filedeck_list` | The signed agent uses the account's file worker to list the requested folder. This route has no disk response header check. |
| Node proxy `GET /api/fs/props` | The signed agent uses the account's file worker to read the properties. This route has no disk response header check. |
| Node proxy `POST /api/jobs/size`, `GET /api/jobs` and `GET /api/jobs/:id` | The signed agent checks access when it starts a size job. Job reads use the agent's owner and follower rules. These routes have no disk response header check. |
| MCP `filedeck_jobs_list`, `filedeck_job_get`, `filedeck_disk_verify_list` and `filedeck_disk_verify_get` | Use the job routes with the MCP node grant. Verification tools select drive verification jobs. |

With sign-in off or Act as root on, the file and job routes use the agent's full view.
A bearer-only agent does not apply the signed account's file worker or job ownership rules.
The disk response matrix applies to the disk and folder size reads in the preceding table.

### Not covered by this change

This change does not alter these routes. Their gap is older than this change. A separate full route audit tracks them.

- File search.
- Git reads.
- PDF reads.
- Archive listing.
- The change feed.
- Events and event streams.
- Other file routes and other job routes that the tables above do not name.

Do not read this document as a statement that these routes apply the disk response check.

### Routes that return storage group paths

| Hub route or caller | How it gets group paths |
|---|---|
| `GET /api/groups` and `GET /api/groups?node=<node>` | Sends a signed claim for the required view. If any requested agent replies without the required header, the hub returns retryable 503 for the full request. |
| `GET /api/nodes/:node/api/groups` | Sends a signed `storageView` claim when the caller needs a restricted view. The hub checks the header before forwarding the status or body. |
| `GET /api/dot-nodes/@./api/groups` and `GET /api/dot-nodes/@../api/groups` | Use the same node proxy handler and checks. |
| MCP `filedeck_storage_groups` | Calls `GET /api/groups` under the MCP account after it checks the grant for the requested nodes. |
| Groups API token | Uses the account's access rules through `GET /api/groups`. The hub omits group paths, and the token cannot use the node proxy for groups. |

| Account | Agent replies with `1` | Bearer-only reply or any other header value |
|---|---|---|
| Sign-in off, Act as root on, or a virtual administrator with a grant for `/` | The hub requests the full view on the aggregate route. The direct proxy uses the agent's normal routes. | Same. The direct proxy preserves the agent status. An agent with sign-in on refuses direct full-view calls without a group claim. |
| System account with Act as root off, including administrators | The hub uses the agent's restricted view. | The hub returns `agent upgrade pending` with status 503 and `Retry-After: 10`. |
| Folder-only virtual account, including administrators, or any non-admin virtual account | The hub uses the restricted view. The agent uses the account's own worker and grant. | The hub returns the same retryable 503. |
| Identity pending or unknown | The sign-in gate refuses the request. | Same. |

The TypeScript agent sends the group header after it applies the restricted view. A full report or a failure before the filter finishes carries no confirmation.
The Rust agent cannot confirm the account's permissions. Its restricted group replies carry no confirmation, so the hub gives a retryable 503.

### Agent routes that send confirmation

| TypeScript agent route | When the agent sends `x-filedeck-disk-access: 1` |
|---|---|
| `GET /api/mounts` | On a successful signed account read with Act as root off. The internal capacity sampler gets no confirmation. |
| `GET /api/du` | On a successful signed account read with Act as root off, after the folder size route checks the account's access. |
| `GET /api/fs/stat` | On 200, 403 or 404 from the account worker after it applies the caller's access rules. |
| `GET /api/groups` | On a successful restricted view after the agent applies the account's folder checks. |

The stat worker can confirm both a missing path and a refusal. A rejection during sign-in, account lookup, worker start or routing carries no stat confirmation.
For stat, mounts and folder sizes, an Act as root call needs no confirmation. A bearer-only TypeScript or Rust agent supplies no proof of the caller's access.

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
| `nodes[].cleanup` | Up to 200 recent cleanup events, newest first, and at most 32 KiB of JSON for each node. Empty unless the caller may read the whole node (see below). |
| `nodes[].cleanupError` | A fixed text. `cleanup events unavailable` means a cleanup source failed to answer. `cleanup events unreadable` means VictoriaLogs returned lines but the hub could not read any of them. The events of the other source still appear. The text holds no path data or log content. |
| `nodes[].mac` | Current metrics and history for `macbook-m3-max` only. If the metrics source is off, the value is `null`. Absent unless the caller may read the whole node and the hub uses its sources for that caller (see below). A scoped API token never gets this field. |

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

## Mac metrics and cleanup events

Set the following environment variables on the hub or use their Helm values.
Each source is off by default.

| Environment variable | Helm value | Value |
|---|---|---|
| `FILEDECK_VM_QUERY_URL` | `hub.vmQueryUrl` | Base URL of the read-only query gateway for VictoriaMetrics. |
| `FILEDECK_VLOGS_QUERY_URL` | `hub.vlogsQueryUrl` | Base URL of the same read-only query gateway for VictoriaLogs. |
| `FILEDECK_DISK_AGENT_CLEANUP` | `hub.diskAgentCleanup` | Set to `on` (Helm `true`) when the agents serve `GET /api/cleanup/recent`. |

For both URLs, use `http://<service>.<namespace>.svc.<cluster-domain>:8427`.
The Service is `vm-query` in `monitoring`. The gateway forwards PromQL and LogsQL to their respective stores.
Set the URLs to the gateway base without an API path.
The Mac exporter only needs to be reachable from the metrics collector.

`mac.current` contains `metric`, `time` and `value` for each series, plus `pod` if present.
`mac.day` and `mac.week` contain `metric` and `points`, with each point giving `time` and `value`.
History covers the free-space and image-cache metrics at five-minute steps for 24 hours and 30-minute steps for seven days.
Times use Unix milliseconds. VictoriaMetrics retains the history.
An empty result gives empty arrays. If a query fails, `mac` contains an `error` string and the overview still returns HTTP 200.

Each cleanup event contains `ts`, `source`, `what` and `bytesFreed`.
The hub adds cleanup events and Mac metrics only for a caller who may read the whole node.
Event text holds journal paths and image IDs, and Mac metrics hold pod names.
A caller may read the whole node in these cases:

- Sign-in is off.
- The account is a virtual account with a grant on `/` for that node.
- The account is a system account (including an administrator) with Act as root on.

Folder-only virtual accounts, system accounts with Act as root off and scoped API tokens get `cleanup: []` and no `mac` field. No error is returned.

The hub queries the last 24 hours for each such node in its configured inventory.
The timestamp uses UTC and `what` is plain text. An unknown amount is `null`.
VictoriaLogs supplies journal vacuum summaries and kubelet image GC messages.
The kubelet can log an image size before removal, so the hub reports `null` for these messages.
The hub merges the agent and VictoriaLogs results, removes exact duplicates and keeps events from a source if the other fails.
If a source fails, the node has the field `cleanupError`. A log line that the hub cannot read is skipped. The other lines still count. If VictoriaLogs returns lines and the hub reads none of them (for example, the log shipper renamed a field), the node has `cleanupError` with the text `cleanup events unreadable`.
The response has a limit of 2 MiB (`DISK_OVERVIEW_BYTES`). Cleanup events and Mac metrics count against it.
For each node that may get them, the hub reserves 32 KiB for cleanup events, and 128 KiB more for the Mac node.
The hub reserves the 32 KiB only when VictoriaLogs or agent cleanup is on. With both off, the reserve is zero.
The hub drops the oldest events that do not fit. If the Mac metrics are larger than their allowance, `mac` is `{ "error": "metrics too large" }`.
The reserve can raise `omittedNodes` when many nodes are configured.
The text of `what` has at most 512 characters.
The Mac and cleanup queries each have a five-second deadline. Each upstream response has a 1 MiB limit.

The journal shipper must collect vacuum completion messages with the matching `node`, `unit=systemd-journald` and the message in `_msg`.
The current shipper allowlist omits this unit. The baseline vacuum command also discards its output.
Configure the shipper or emit the vacuum result in that schema before expecting journal events from VictoriaLogs.
The shipper already includes `k3s` and `k3s-agent`, which carry the kubelet messages on those nodes.

### Network access

Both backends use the read-only query gateway. The hub requires one network path for both query types.
The gateway ingress already permits TCP 8427 from namespace `dynacom` and pods labelled
`app.kubernetes.io/name: filedeck` and `app.kubernetes.io/component: hub`.
If egress is restricted, add this entry under `spec.egress` of the existing policy for those hub pods.
Keep the existing rules that permit DNS and agent access.

```yaml
- to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: monitoring
      podSelector:
        matchLabels:
          app.kubernetes.io/name: vm-query
  ports:
    - protocol: TCP
      port: 8427
```
