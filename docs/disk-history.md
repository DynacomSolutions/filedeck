# Disk history

The hub reads the agents' mount lists every five minutes. It records total, used and free bytes for each filesystem. Bind mounts share one series. The poll includes real filesystems under runtime directories.

The hub skips grouped rows and runtime pseudo-filesystems, and samples up to 200 mounts per node in mount-point order.

The poll starts after the hub passes readiness. An offline node or an unreachable network mount contributes no sample. The poll uses filesystem capacity counters and starts no folder scan.

The hub keeps the full sampling interval for seven days, down to a whole UTC hour. It keeps the last measured sample of each older UTC hour. The default retention is 90 days. The hourly records keep their original timestamps.

The SQLite file uses the hub's existing vault volume. A hub rollout shares committed samples and alert state through this file. The hub writer commits each completed poll in one transaction. A restart can lose the poll in progress.

## Hub settings

| Environment variable | Default | Values |
|---|---:|---|
| `FILEDECK_DISK_HISTORY_INTERVAL_SECONDS` | 300 | Whole seconds from 60 to 86400 |
| `FILEDECK_DISK_HISTORY_RETENTION_DAYS` | 90 | Whole days from 1 to 365 |
| `FILEDECK_DISK_HISTORY_HIGH_PERCENT` | 85 | Whole percentage from 2 to 100 |
| `FILEDECK_DISK_HISTORY_CLEAR_PERCENT` | 80 | Whole percentage below the high threshold, at least 1 |
| `FILEDECK_DISK_HISTORY_FILE` | `disk-history.sqlite` beside the configured vault file | Path on the hub's persistent volume |

A standalone hub without a configured vault file uses `$XDG_STATE_HOME/filedeck/disk-history.sqlite`. If `XDG_STATE_HOME` is unset, it uses `~/.local/state`.

A sample at or above the high threshold sets the alert. A sample at or below the clear threshold clears it. For example, 85% raises the default alert and 82% keeps it active.

## HTTP API

Use `GET /api/v1/disk-history` on the hub.

| Parameter | Meaning |
|---|---|
| `node` | Name of a configured machine |
| `mount` | Absolute mount point, URL-encoded |
| `since`, `until` | Inclusive bounds, both required. Use Unix milliseconds or an RFC 3339 timestamp with a time zone. |
| `step` | Optional bucket width in whole seconds. The default is the sampling interval. |

The route returns at most one point per step, aligned to `since`. The point is the last sample in its bucket. Empty buckets have no point. The hub rejects ranges over 365 days or queries with more than 2,000 buckets.

Each point contains `time`, `total`, `used` and `free`. Time is in Unix milliseconds. Capacity is in bytes. Points with a high alert have `"alert": "high"`.

The top-level `delta` is the change in used bytes. It compares the last samples at or before each bound. It is `null` if a bound has no sample, the range has no points, or the device changed between the two bounds. The top-level `alert` reflects the last sample at or before `until`. It is present only when high.

The grant rules for the mounts list apply to history. With sign-in on, the hub checks a system account's mount path through its agent. Virtual accounts can read history for mounts at or below their grants. API tokens need `fs-read` or `disk-pressure`. The configured token account still needs access.

The hub adds `"alert": "high"` to permitted rows from `GET /api/nodes/<node>/api/mounts` while the sampled alert is active.

## Web, desktop and CLI

The web drive popover and the desktop drive details show the last 24 hours in four-hour buckets. They show the byte change when there are samples to compare.

```sh
filedeck disks
filedeck disks --json --since 2d node-a
```

The CLI defaults to 24 hours. It accepts a duration in whole minutes, hours or days with the suffix `m`, `h` or `d`. The CLI uses `FILEDECK_URL` and the existing `FILEDECK_TOKEN` or `FILEDECK_TOKEN_FILE` settings. Use a token with `fs-read` to list mounts and read their history. Offline nodes are reported on standard error. Rows with an unreachable mount show unknown capacity and change.

## Prometheus

The hub exports these gauges on its metrics port (`FILEDECK_HUB_METRICS_PORT`, `hub.metricsPort`), never on the hub HTTP port. Each has the labels `node`, `mount` and `device`.

| Gauge | Value |
|---|---|
| `filedeck_fs_used_bytes` | Used bytes |
| `filedeck_fs_total_bytes` | Total bytes |
| `filedeck_fs_used_ratio` | Used bytes divided by total bytes |
| `filedeck_fs_alert` | 1 for a high alert, 0 otherwise |

Every successful sample refreshes the gauges. A missed poll keeps the last values. A successful mount list can confirm that a filesystem has been removed. The hub then removes its gauges and retains its history until it expires.

Operators can use `filedeck_fs_alert == 1` as the alert rule expression. Use the existing hub metrics listener for the scrape.
