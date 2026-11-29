# Grouped storage

The hub and `filedeck groups` show allocated bytes from completed size-store rows. A request for them starts no scan. The agent itself fills the sizes (see "Fill the sizes").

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

A group's oldest contributing scan sets its date. A missing cached boundary can leave a known parent total unattributed until the next completed scan. A stale flag means the size store cannot confirm the total, or the scan reported errors. The chart includes unattributed filesystem usage and reports measured overage separately. Hard links count once per directory entry. The view flags heavily linked groups and keeps older link counts unknown until the scanner measures them.

Filedeck counts each filesystem's capacity once. A bind mount's path maps back to its visible source where possible. When Linux reports several physical drives for one device, the view shows them together.

## Fill the sizes

A group has no size until the size store holds a completed scan of each of its folders. The agent makes these scans itself, so a new group does not stay at "Not stored":

- When the agent loads its rules, it queues one size scan for each folder that a group needs and that has no stored size, or whose stored size is stale. It loads them at start, and again when the rules file changes. The agent follows the file by file system events (it watches the folder of the file, so the swap of a mounted ConfigMap counts). It has no timer. A file that does not parse leaves the rules as they were, and the agent logs it.
- The folders are the rule paths, the exclusions, the other rule paths inside them, and each mount of another filesystem inside them. A folder that does not exist gets no scan.
- A stale size is scanned again only when its last walk had no errors, because a walk that met unreadable folders would meet them again. A folder is asked for once for the life of the process, so a rules change queues only the folders it adds.
- The scans use the size job queue at its lowest priority (job origin `groups`). They start only when no other job waits for a slot, and one at a time. They keep the walk CPU pacing (`FILEDECK_WALK_CPU_SHARE`). A scan that is queued or running for the same folder, from a person or from the CLI, is never started again: the request joins it.
- After the first scan the change watcher keeps the sizes current.

While a group's folders are being scanned, the answer carries `scanning` on the group: `state` (`queued` or `scanning`), `folders`, `done`, and what the running walks have counted (`entries`, `bytes`). The Storage panel shows "Scanning" with this progress, or "Queued", in place of "Not stored", and asks again every 10 seconds while a group scans. `filedeck groups` shows `scanning` or `queued for a scan`. A group with no scan running and no stored size still shows "Not stored".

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
