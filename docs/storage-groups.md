# Grouped storage

The hub and `filedeck groups` show allocated bytes from completed size-store rows. They do not start a scan.

## Configure groups

Set `groups` in the Helm values. Use each agent's Filedeck name as the key. The chart mounts the rules as a ConfigMap on the agents.

```yaml
groups:
  workstation:
    - name: Build data
      paths: [/data/builds]
      exclude: [/data/builds/tmp]
      labels:
        container: builder
    - name: Build cache
      paths: [/data/builds/cache]
```

Use absolute folder paths relative to the agent root. The longest prefix takes precedence. An exclusion removes its subtree unless a more specific rule includes it. Without Helm, set `FILEDECK_GROUPS_FILE` on the agent to a JSON file with the same structure.

### Native agents (the Mac)

The Rust agent `filedeckd` answers `GET /api/groups` with the same JSON as the TypeScript agent. It reads `FILEDECK_GROUPS_FILE` at start and refuses to start on a bad file. On a Mac the install script writes the file and sets the variable in the LaunchDaemon.

- The Mac maps drives from `mount` and `diskutil info -plist` (read only). The volumes of one APFS container (`/` and `/System/Volumes/Data`) share one pool of space, so they count as one file system on the container's physical store. Their used bytes are the container's used bytes, so "Unattributed" is the rest of the container.
- Use real paths. The system volume holds `/System`, `/usr`, `/bin`, `/sbin`. The data volume holds `/Users`, `/Library`, `/Applications`, `/private` and `/opt`, through firmlinks. A rule for `/System` needs `exclude: [/System/Volumes]`.
- When the agent starts, it queues a size scan for each rule path, exclusion and mount point that has no completed row. The scans run one at a time, and only when no other job of the agent is queued or running. No timer starts them.
- The agent has no sign-in. A call without a `x-filedeck-user` header gets the full view. A call with `storageGroups` gets the full view. A call with `storageView` gets one "Other (no access)" part per drive, because the agent cannot check what an account may open (the view fails closed).

A group's oldest contributing scan sets its date. A missing cached boundary can leave a known parent total unattributed until the next completed scan. A stale flag means the size store cannot confirm the total, or the scan reported errors. The chart includes unattributed filesystem usage and reports measured overage separately. Hard links count once per directory entry. The view flags heavily linked groups and keeps older link counts unknown until the scanner measures them.

Filedeck counts each filesystem's capacity once. A bind mount's path maps back to its visible source where possible. When Linux reports several physical drives for one device, the view shows them together.

## Read storage totals

Use `GET /api/groups` on the hub. Add `?node=workstation` to request one node. When sign-in is on, every signed-in account may ask, and each one gets only what it may view in the file panels:

- An administrator sees every group of every node. The read-only token sees what its account sees (everything for an admin account), and never folder paths.
- Any other account sees the nodes it may use. On them it sees the groups whose folders it may open, with the same check as folder sizes (the account's own rights, and for a virtual account its grants). A group needs every one of its folders open.
- A drive shows only when the account may open one of its mount points or one of its visible groups. Its mount points show only where the account may open them. A shown drive keeps its sizes and its "Unattributed" part.
- The bytes of every part that the account may not open go into "Other (no access)": one part per shown drive for hidden groups, and one node-level part for hidden drives. Such a part has a size only, with no group, device, model, mount, capacity, overage or Unattributed figure, so the totals stay right and nothing leaks.
- A rule may not be named "Other (no access)" or "Unattributed": the hub refuses the rules file.
- A node the account may not use does not appear: not its drives, sizes or group names. `?node=` for such a node answers 404, as for a node that does not exist.
- An account with no node gets an empty view, not an error.
- An agent that is older than the hub answers 403 to this request, so a non-admin sees its node as unavailable. Roll the agents first, then the hub.

The Storage panel of the app (the Storage button in the sidebar, or Alt+S) shows this answer. A group that the account may open also lists its folders, and a click opens one in a file panel.

Enable the `groups` token scope to allow the CLI to read sizes. Configure `FILEDECK_URL` and `FILEDECK_TOKEN` as for `filedeck du`. Add `--json` for machine-readable output.

```sh
filedeck groups
filedeck groups --json workstation
```

## Enable IO pressure

Set `hub.victoriaMetricsUrl`, or set `FILEDECK_VICTORIA_METRICS_URL` on the hub. Leave it empty to disable the join. Without Helm, set `FILEDECK_GROUPS_FILE` on the hub to the same rules file as the agents.

The hub requests one hour of samples, with one sample per minute. It limits each reply to 8 MiB and keeps the last samples when a reply exceeds the limit. It refreshes the samples at most once per minute. Drive values use disk series. Groups use container filesystem series with exact label matches on the same node and device. Busy time for a set of devices is the highest member value at each sample. Resting is the median of the lowest quarter of samples. Missing series stay unavailable. Container throughput and utilisation need separate series. The CLI token receives storage totals only.

Scrape `/metrics` on the named `http` port of agent pods and the named `metrics` port of hub pods.
Set `hub.metricsPort` to change the hub port from 9091.
When the hub NetworkPolicy is on, `metrics.scrapeFrom` grants access to the metrics port only.
Without Helm, set `FILEDECK_HUB_METRICS_PORT` to use a separate port. Leave it unset to serve metrics on the hub HTTP port.
Agent metrics cover grouped storage reads. Hub metrics cover IO queries. Both include errors and the time of the last successful collection.
