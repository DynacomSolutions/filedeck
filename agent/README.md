# FileDeck agent (Rust)

`filedeckd` is the Rust agent of FileDeck. It replaces the TypeScript agent step by step, Mac first.
The agent has bearer authentication, `/healthz`, `/metrics`, `/api/info`, the read only file routes (mounts, list, stat, read, download, text), the folder sizes (`du`, size jobs and the job list)
the storage groups (`/api/groups`) and the change events (a change watcher, `/api/v1/changes`, `/api/events`, `/api/node-status`, the event socket).
On macOS the change watcher is FSEvents. A folder that the watcher keeps current is answered by `du` at once, with no job.
The web app and the hub do not change.

## Layout

| Crate | What it holds |
|---|---|
| `crates/fd-core` | configuration, start-up errors, the agent token and its file checks, build facts |
| `crates/fd-events` | the change events: the bus, the journal, filters, labels, the Unix socket. Port of `server/src/events/*` |
| `crates/fd-fs` | confined file access: path resolution under the root, list, stat, ranges, text, mounts |
| `crates/fd-store` | the folder size store (SQLite), the walker and the `du` tree. Synchronous: the HTTP side runs it on blocking threads |
| `crates/fd-watch` | the change watcher: FSEvents on macOS, an interim inotify watcher on Linux. The rules (flags, renames, replay, coverage) are plain Rust and tested everywhere |
| `crates/fd-groups` | the storage groups: the rules file, the engine (totals per rule, the remainder), the access filter, the Linux drive map and the macOS APFS drive map. Port of `server/src/group-*.ts`. No I/O of its own besides `sysfs` |
| `crates/fd-http` | the axum router, bearer authentication, `/healthz`, `/metrics`, `/api/info`, the file routes, `du`, the size jobs, the job queue, the change routes and the glue between the watcher, the bus and the store |
| `crates/filedeckd` | the binary: config load, listener, signal handling |

`tests/golden/` holds answers of the TypeScript agent that the Rust tests compare against.

## Build

The toolchain is pinned in `rust-toolchain.toml`. With `rustup` it installs itself.

```sh
cd agent
cargo build --release          # target/release/filedeckd
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo deny check               # needs cargo-deny
```

Set `CARGO_TARGET_DIR` to keep build output outside the checkout.

## Run

The agent needs a token. Put it in a file that only its owner can read:

```sh
umask 077
openssl rand -hex 32 > /etc/filedeck/agent-token
FILEDECK_NODE=macbook FILEDECK_ROOT=/ FILEDECK_AGENT_TOKEN_FILE=/etc/filedeck/agent-token PORT=8080 filedeckd
curl -s localhost:8080/healthz
curl -s -H "Authorization: Bearer $(cat /etc/filedeck/agent-token)" localhost:8080/api/info
```

The agent stops on SIGTERM or SIGINT. It fails readiness (`/healthz?ready=1`), stops accepting and finishes the requests in flight.
It runs no timer.

## Settings

The names match the TypeScript agent. An environment setting wins over the file.
The file is TOML, named by `--config <file>` or `FILEDECK_CONFIG`. Its keys are the lower case names without the prefix.

| Environment | File key | Default | Note |
|---|---|---|---|
| `FILEDECK_MODE` | | `agent` | any other value is refused |
| `FILEDECK_NODE` | `node` | `local` | |
| `FILEDECK_ROOT` | `root` | `/host` | absolute path |
| `FILEDECK_HOST` | `host` | all addresses | |
| `PORT` | `port` | `8080` | `0` picks a free port |
| `FILEDECK_INDEX_DIR` | `index_dir` | none | state folder; the size store is `sizes-<node>.db` in it. Without it the store is a private temporary file that goes with the process |
| `FILEDECK_DU_WAIT_MS` | `du_wait_ms` | `10000` | how long a `du` request waits for its scan before it answers 202 |
| `FILEDECK_WALK_MAX_ENTRIES` | `walk_max_entries` | `500000` | cap on the entries of one `du` answer |
| `FILEDECK_INDEX_REVALIDATE_MS` | `index_revalidate_ms` | `1800000` | a stored folder that did not change is reused for this long |
| `FILEDECK_JOB_CONCURRENCY` | `job_concurrency` | `2` | jobs that run at once (a scan that runs for 30 s stops counting, so a small one can start) |
| `FILEDECK_DU_ABANDON_MS` | `du_abandon_ms` | `120000` | a queued `du` job that no client asked about for this long is forgotten; `0` = never |
| `FILEDECK_READONLY` | `read_only` | none | comma separated absolute prefixes, checked at start |
| `FILEDECK_PROC_MOUNTS` | `proc_mounts` | system table | a mount table in `/proc/mounts` format, read instead of the system's own |
| `FILEDECK_MAX_EDIT` | `max_edit` | `5242880` | the largest file `/api/fs/text` returns, in bytes |
| `FILEDECK_WATCH` | `watch` | `auto` | `auto`: FSEvents on macOS, no watcher elsewhere. `inotify`: the interim Linux watcher (one inotify watch for each folder, so it is limited by `fs.inotify.max_user_watches`). `off`: none |
| `FILEDECK_WATCH_SETTLE_MS` | `watch_settle_ms` | `1000` | a changed folder is read again this long after its last change |
| `FILEDECK_WATCH_MODIFY_MS` | `watch_modify_ms` | `30000` | a folder with a write that goes on is read again at most this often |
| `FILEDECK_SIZE_EXCLUDE` | `size_exclude` | `pg_wal,node_modules,target,.git/objects,cargo-target` | folders whose changes never reach the size store (the event stream still has them) |
| `FILEDECK_GROUPS_FILE` | `groups_file` | none | the JSON file of storage group rules, `{ "<node>": [ { name, paths, exclude?, labels? } ] }`. The agent reads the entry of its own `FILEDECK_NODE` and stops at start when the file is not valid. See `docs/storage-groups.md` |
| `FILEDECK_EVENTS_JOURNAL_BYTES` | `events_journal_bytes` | 2 GiB | size limit of the event journal; `0` = memory only |
| `FILEDECK_EVENTS_JOURNAL_HOURS` | `events_journal_hours` | `24` | age limit of the event journal |
| `FILEDECK_EVENTS_LABELS` | `events_labels` | none | path templates that give events labels, for example `/srv/repos/{org}/{repo}` |
| `FILEDECK_EVENTS_SOCKET`, `FILEDECK_EVENTS_SOCKET_GROUP` | `events_socket`, `events_socket_group` | off | the node-local Unix socket (folder 0750, socket 0660) |
| `FILEDECK_AGENT_TOKEN_FILE` | `agent_token_file` | none | see below |
| `FILEDECK_AGENT_TOKEN` | | none | the token itself; prefer the file |
| `FILEDECK_AUTH` | | off | `on` is refused: sign-in is not ported |

Exactly one of the two token settings must be set. The agent has no open mode.
The token has at least 16 characters and no space.
The token file must be a plain file (not a symbolic link), owned by root or by the agent user, with no group or other
permission bits (mode 0600 or 0400). The agent refuses to start otherwise, and never prints the token.

## Routes

| Route | Auth | Answer |
|---|---|---|
| `GET /healthz` | open | `ok`; `?ready=1` gives 503 before start and after SIGTERM |
| `GET /metrics` | open | Prometheus text 0.0.4: `filedeck_agent_build_info`, `filedeck_agent_start_timestamp_seconds` |
| `GET /api/info` | bearer | `{node, root, watches, readOnly, sandbox}`, as the TypeScript agent |
| `GET /api/mounts` | bearer | `{mounts: [...]}`: device, mount point, type, sizes, network kind. Every mount is `readOnly`. |
| `GET /api/fs/list` | bearer | `{path, entries, truncated}`; `stream=1` gives NDJSON batches. Folders first, natural order, at most 20000 entries. |
| `GET /api/fs/stat` | bearer | one entry; a final link is not followed |
| `GET,HEAD /api/fs/read`, `/api/fs/download` | bearer | file bytes with `Range`, `Last-Modified` and a sandbox CSP |
| `GET /api/fs/text` | bearer | `{path, content, size, mtime, etag}`; 413 over `FILEDECK_MAX_EDIT`, 415 for a binary file |
| routes that change files | bearer | 403 `{"error":"this agent is read-only"}` |
| `GET /api/node-status` | bearer | `{sampledAt, sizeStore, roots, watcher, journal}`, kept for 10 s, never starts a walk |
| `GET /api/v1/changes` | bearer | NDJSON change events: filters `prefix`, `glob`, `kind`, `type`, `label`; `since=<cursor>`; `ping` after 15 s of silence |
| `GET /api/events` | bearer | SSE `ready`, `change` (one for a burst, after 250 ms), `ping` (25 s) for one folder |
| `GET /api/du` | bearer | `path`, `depth` (0 to 64), `all`, `fresh`, `cachedOnly`, `refresh=auto`: the folder sizes (see below) |
| `POST /api/jobs/size` | bearer | `{path, fresh?}`: a size job, 202 and the job view |
| `GET /api/jobs` | bearer | `{jobs: [...]}`, newest first |
| `GET /api/jobs/:id` | bearer | the job view; `?wait=<0 to 30>` holds the answer until the job has ended |
| `POST /api/jobs/:id/cancel`, `DELETE /api/jobs/:id` | bearer | cancel; forget a finished job |
| anything else | bearer | 404 `{"error":"not found"}` |

Unknown routes answer the plain text `404 Not Found` (after the bearer check), as the TypeScript agent's web framework does. The plain list is in the order of the directory; the streamed list is in the default order.

Paths follow the TypeScript agent: `..` is refused (400), an absolute link is re-based on the root, a link that climbs above
the root is clamped, and the agent's own names (`.filedeck-trash`, `.filedeck-work`, `.filedeck-work-*`) are hidden and refused.
Each folder on the way is opened with `openat` and `O_NOFOLLOW`, so a swapped folder cannot lead out of the root.
The mount table is `/proc/mounts` on Linux (or `FILEDECK_PROC_MOUNTS`) and the output of `mount(8)` on macOS.

## Folder sizes

`fd-store` keeps the schema and the meaning of the TypeScript store (`server/src/size-store.ts`), table for table. One file can be read by
either agent: the Rust agent reuses the rows the TS agent wrote, and the other way round (`server/test/rust/store-compat.test.ts` proves it).

- One row per folder, with its own counters and the totals of its subtree. Hard links count once per link. Symbolic links are counted, never followed.
  Another device is a mount point: counted, not entered. The trash and the work folders are skipped.
- A stored folder is reused while its inode, device and mtime match a fresh `lstat` and it is younger than `FILEDECK_INDEX_REVALIDATE_MS`.
  A change inside a file does not change its folder, and neither does a new name for a file in another folder (`links` is exact after a rescan).
  With a change watcher this gap is closed: see "The change watcher". `fresh=1` always reads from disk.
- One process writes the file. It holds an OS file lock (`<file>.lock`), which goes with the process: no heartbeat and no timer. The `writer` table
  still gets a new epoch at each start, and every commit checks it. A second process reads and answers `stale`, and starts no job.
- Scans of overlapping folders run one after the other, in the order they were asked for. Scans of other folders run side by side.
- Timers: a running scan arms one deadline (30 s, then it stops counting against the job limit), and a queued `du` job arms one deadline
  for its grace period. Nothing else wakes the agent.

Differences from the TypeScript agent: no job file (a job does not survive a restart), no writer lease hand-over between two processes,
no self-heal of a damaged file (it answers from memory and `filedeck_size_store_damaged` says 1), and a scan of a folder below a running scan waits for it
(the TS store lets it go beside).

## The change watcher

macOS: one FSEvents stream for the volume that holds the root and one for each local mount below it, with file events. The agent saves the last event id of each volume (with the volume UUID) in the
size store file, in the same transaction as the folders that changed. After a restart each stream continues from its id, so nothing that happened while the agent was down is lost.
The id is not used, and the volume is marked not current, when the UUID changed, the id is newer than the system's (a restored volume), or it is older than three days.
`MustScanSubDirs`, `UserDropped`, `KernelDropped` and wrapped ids mark only the named subtree (or the volume, when no folder is named) stale and start one targeted re-read of it.
Mounts and unmounts come from DiskArbitration and from the FSEvents `Mount` and `Unmount` flags. Nothing polls, and no free-running timer exists:
the applier waits for a signal or for one deadline, the due time of the earliest changed folder.

- A changed folder goes to the `pending` table of the store (it survives a restart). When it settles, the agent reads that one folder again and rolls the difference up to its parents. This is no job.
- A folder is "vouched for" when the watcher covers it, nothing is pending, dirty or being read for it, it still has the stored inode and mtime, and a clean walk that began after the watcher was ready validated it
  (`validated`) after every stale mark. A vouched folder is answered by `du` from the stored rows at once (`cached: true`, `watched: true`). The answer is checked again after the last entry and gets `stale: true` if a change came meanwhile.
- A restart that replayed with no gap keeps the validation of the last run. Any other start needs a new walk before a folder is vouched for.
- Event kinds: `create`, `delete`, `modify`, `attrib`, `move`. FSEvents has no `close_write`, so the Mac never sends it (the TypeScript Mac agent does not either).
  A move is two renamed events with consecutive ids, an old path that is gone and a new path that exists; a lone renamed event is a create or a delete, by whether the entry exists.
- Linux: the fanotify watcher of the TypeScript agent is not ported yet. `FILEDECK_WATCH=inotify` starts an interim watcher so the agent can be run and tested on Linux. It has no replay (a restart starts a new chain).

Differences from the TypeScript agent that remain:

- There is no fanotify watcher, and no `filedeck_fanwatch_*` metrics.
- The interim Linux inotify watcher watches each folder: it needs a tree that fits `fs.inotify.max_user_watches`, and it does not follow a mount point.
- `GET /api/events` for a folder that no watcher covers answers an `error` event and ends. The TypeScript agent falls back to a watch of its own (inotify, 256 folders).
- A `du` that follows a change by less than the FSEvents latency (50 ms) can still be answered from the stored rows: the agent does not flush the stream before it answers.
- The event journal is written to its file at once for each batch, not every 50 ms, and there is no writer lease hand-over between two processes (launchd stops the old process first).
- The order of the streamed list is the ICU root order for ASCII and Latin-1 only (`crates/fd-fs/src/collate.rs`). Other accented letters can sort differently from `Intl.Collator`.

A request without a valid `Authorization: Bearer <token>` gets 401 `{"error":"unauthorized"}`.
The token is compared in constant time (SHA-256 of both sides, then a constant time compare).

Set `FILEDECK_BUILD_COMMIT` at build time to put a commit in `filedeck_agent_build_info`.
