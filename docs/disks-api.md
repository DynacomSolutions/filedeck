# Disk overview API

`GET /api/disks` returns the configured machines that the caller can use. If sign-in is disabled, the hub caches results for 10 seconds.
A signed-in account or a configured API token with the `fs-read` scope can use this route.

| Field | Value |
|---|---|
| `at` | Time of the overview in Unix milliseconds. |
| `nodes[]` | One entry per visible machine. Network sources do not appear. |
| `nodes[].node` | Configured machine name. |
| `nodes[].state` | `ok` if at least one mount has current capacity and recent history. Otherwise `no data`. |
| `nodes[].error` | Optional reason when the agent or part of its data is unavailable. An offline node has an empty mount list. |
| `nodes[].mounts[]` | Local data mounts from the grouped mount list. The hub excludes network mounts, pseudo-filesystems and grouped runtime mounts. |
| `nodes[].cleanup` | Up to 200 recent cleanup events, newest first. Scoped API tokens get an empty list. |
| `nodes[].mac` | Current metrics and history for `macbook-m3-max` only. If disabled, the value is `null`. |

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

`consumers.state` is `stored`, `not stored yet` or `unavailable`. The hub reads completed directory rows from the same store as `filedeck du --cached`.
Both the TypeScript and Rust agents support this read.
`children` lists up to 15 direct children by allocated bytes. `largestChildChildren` lists up to 15 direct children of the largest folder, if stored.
Each item has `path`, `bytes`, `scannedAt`, `mtime`, `owner` and `stale`. The two timestamps use Unix milliseconds.
`owner` contains a numeric `uid` and a name if available, or is `null` when the agent cannot verify ownership.
The agent marks a row stale if it predates watcher coverage, has no coverage or no longer matches the directory.
`truncated` indicates that the permission-filtered lookup reached its read limit before it could complete the ranking.

Run `filedeck disks --overview [node]` to print the same report as JSON. The CLI uses the hub for all rows, including stored sizes.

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
The hub queries the last 24 hours for each visible node in its configured inventory.
The timestamp uses UTC and `what` is plain text. An unknown amount is `null`.
VictoriaLogs supplies journal vacuum summaries and kubelet image GC messages.
The kubelet can log an image size before removal, so the hub reports `null` for these messages.
The hub merges the agent and VictoriaLogs results, removes exact duplicates and keeps events from a source if the other fails.
The overview has a 2 MiB limit. To fit the limit, the hub omits the oldest cleanup events and reports an error if the Mac data exceeds its share.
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
