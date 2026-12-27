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

### Native agents (the Mac)

The Rust agent `filedeckd` answers `GET /api/groups` with the same JSON as the TypeScript agent. It reads `FILEDECK_GROUPS_FILE` at start and refuses to start on a bad file. On a Mac the install script writes the file and sets the variable in the LaunchDaemon.

- The Mac maps drives from `mount` and `diskutil info -plist` (read only). The volumes of one APFS container (`/` and `/System/Volumes/Data`) share one pool of space, so they count as one file system on the container's physical store. Their used bytes are the container's used bytes, so "Unattributed" is the rest of the container.
- Use real paths. The system volume holds `/System`, `/usr`, `/bin`, `/sbin`. The data volume holds `/Users`, `/Library`, `/Applications`, `/private` and `/opt`, through firmlinks. A rule for `/System` needs `exclude: [/System/Volumes]`.
- At startup, the agent queues size scans for rule paths, exclusions and eligible mounts. It starts them when the foreground is idle.
- The agent has no sign-in. A call without a `x-filedeck-user` header gets the full view. A call with `storageGroups` gets the full view. A call with `storageView` gets one "Other (no access)" part per drive, because the agent cannot check what an account may open (the view fails closed).

A group's oldest contributing scan sets its date. A missing cached boundary can leave a known parent total unattributed until the next completed scan. A stale flag means the size store cannot confirm the total, or the scan reported errors. The chart includes unattributed filesystem usage and reports measured overage separately. Hard links count once per directory entry. The view flags heavily linked groups and keeps older link counts unknown until the scanner measures them.

Filedeck counts each filesystem's capacity once. A bind mount's path maps back to its visible source where possible. When Linux reports several physical drives for one device, the view shows them together.

## Fill the sizes

A group has no size until the size store holds a completed scan of each of its folders. The agent makes these scans itself, so a new group does not stay at "Not stored":

- When the agent loads its rules, it lists each folder that a group needs and that has no stored size, or a stale one. It loads them at start, and again when the rules file changes. The agent follows the file by file system events: it ignores the other files of the folder, reads a burst of events once, and watches the folder of the file, so the swap of a mounted ConfigMap counts. It has no timer. A file that does not parse leaves the rules as they were, and the agent logs it.
- A change of the `groups` value in the chart changes the rules checksum of the agent pods, so the chart restarts them. The agents then fill at start, and each rollout would scan again. To avoid this, at start the agent lists only the folders that have no stored size at all. It lists the stale ones when the change watcher is ready and the process holds the writer lease, because a stored size can be vouched for without a new walk only then. Besides this, a stale size that is younger than the revalidate interval (`FILEDECK_INDEX_REVALIDATE_MS`, 30 minutes) is not scanned again, and a stale size whose last walk had errors is not scanned again either. A folder with no size at all is always scanned.
- The folders are the rule paths, the exclusions, the other rule paths inside them, and each mount of another filesystem inside them. A folder that does not exist gets no scan.
- The list is the agent's own, not the job queue. The agent makes one size scan job (job origin `groups`, the lowest priority) only when no other job is queued or running, and the next one when that job ends. So no fill job waits in the queue with the lock of its folder held, and a person's scan of a parent folder, a `du`, the watcher and `refresh=auto` never wait for a fill that has not started. Just before a scan starts, the agent reads the stored size again, and drops a folder that a person scanned while it waited.
- A person or the CLI who asks for the same folder joins a running fill scan, and the job takes their origin. A person's scan of a folder above or below it, or a fresh rescan of the same folder, cancels the fill scan: the folder goes back to the end of the list, for later.
- The scan of the fill is in the shared job store only while it runs. It is never handed over: when the agent stops, it deletes the row, and a process that finds such a row from a process that died deletes it too. The next process lists the folders that still have no size.
- A folder is asked for once for the life of the process, so a rules change lists only the folders it adds. A scan that failed or was cancelled is asked for again at the next load.
- `FILEDECK_GROUPS_FILL=off` turns the fill off (`on` is the default; the chart value is `agent.groups.fill`): the agent then makes no scan for the groups, and a group stays "Not stored" until something else scans its folders.
- After the first scan the change watcher keeps the sizes current.

While a group's folders wait or are being scanned, the answer carries `scanning` on the group: `state` (`queued` or `scanning`), `folders`, `done`, and what the running walks have counted (`entries`, `bytes`). The Storage panel shows "Scanning" with this progress, or "Queued", in place of "Not stored", and asks again every 10 seconds while a group scans. `filedeck groups` shows `scanning` or `queued for a scan`. A group with no scan waiting or running and no stored size still shows "Not stored".

## Fill data mount sizes

The Linux and macOS agents discover local data mounts at startup and when their mount watcher reports a change.
This fill also runs on nodes without group rules.
The queue's idle event starts scans of missing trees at the lowest priority.
The TypeScript agent runs one automatic mount scan or repair at a time.
It pauses between batches and gives foreground jobs priority.
The walks measure the full child trees, so cached reads have totals through depth three and below.
Each walk includes Btrfs subvolumes on the same mount. A nested data mount gets its own walk.
The agent checks the mount table during a walk and before it stores the final total.
If the mount layout changes within the tree, the agent discards the affected results and retries the walk.
The fill excludes temporary filesystems, network filesystems and container runtime bind mounts.
On the TypeScript agent, the fill honours `FILEDECK_SCAN_DENY`.
On macOS, the fill includes the APFS Data volume and excludes the system cryptex images.

The change watcher updates stored sizes after the first scan.
When watcher coverage starts, the fill checks for mount rows from before that coverage.
It reads those trees again at idle so missed events do not leave old totals in the store.
Use `filedeck du` for an on-demand refresh and `filedeck du --cached` to read stored results.
The mount fill uses queue and filesystem events. It has no refresh timer or cron schedule.
`FILEDECK_MOUNT_FILL=off` disables automatic mount scans. On-demand scans and repairs still run.

## Read storage totals

Use `GET /api/groups` on the hub. Add `?node=workstation` to request one node. When sign-in is on, every signed-in account may ask, and each one gets only what it may view in the file panels:

- A system administrator who uses Act as root gets the full view. A virtual administrator gets the full view on nodes where its grant includes `/`. A read-only token omits group paths.
- Any other account sees the nodes it may use. On them it sees the groups whose folders it may open, with the same check as folder sizes (the account's own rights, and for a virtual account its grants). A group needs every one of its folders open.
- A drive shows only when the account may open one of its mount points or one of its visible groups. Its mount points show only where the account may open them. A shown drive keeps its sizes and its "Unattributed" part.
- The bytes of every part that the account has no access to go into "No access": one part per shown drive for hidden groups, and one node-level part for hidden drives. Such a part has a size only, with no group, device, model, mount, capacity, overage or Unattributed figure, so the totals stay right and nothing leaks.
- A rule may not be named "No access" or "Unattributed": the hub refuses the rules file.
- A node the account may not use does not appear: not its drives, sizes or group names. `?node=` for such a node answers 404, as for a node that does not exist.
- An account with no node gets an empty view, not an error.
- When the hub requests a restricted view, the agent must confirm that it applied the view. An unconfirmed reply causes HTTP 503 with `Retry-After: 10`. Upgrade the agents first, then the hub. See [Disk overview API](disks-api.md).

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
The hub HTTP port never serves `/metrics`: it answers 404, with sign-in on or off. The hub serves metrics only on the metrics port. Without Helm, set `FILEDECK_HUB_METRICS_PORT` to get metrics. Leave it unset and the hub has no metrics.
Agent metrics cover grouped storage reads. Hub metrics cover IO queries. Both include errors and the time of the last successful collection.
