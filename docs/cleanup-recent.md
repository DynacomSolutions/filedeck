# Recent agent cleanup

Use `GET /api/cleanup/recent?node=<name>` on the hub. With sign-in on, the account needs administrator rights or a grant for `/` on the node.
HTTP 403 means access denied. The hub or agent returns a JSON object with an `error` string.
When the hub or agent refuses access to the node, the body is `{"error":"no access to this machine"}`.
Use the HTTP status to show the access denied state.
Sharing tokens and scoped API tokens cannot read this route. If the agent is unreachable, the hub returns HTTP 502 with an error in JSON.

With an updated hub and TypeScript agent, the first request for a virtual account binds its local UID for that node and account epoch.
The agent signs the binding with HMAC-SHA256. The hub saves it in the account store before the agent handles the request.
The hub negotiates on the requested GET route. For other methods it uses a separate GET before forwarding the request.
The agent compares the binding with the current UID in constant time. A different UID gives HTTP 403.
A hub with read-only access to the store returns HTTP 503 for first use. Requests with saved bindings continue.

The agent keeps its node key in `run-as/` under `FILEDECK_INDEX_DIR`, with mode `0600`.
Without an index directory, it uses the job store directory or `~/.local/state/filedeck`.
Keep that directory on persistent storage. The key must stay private.
If the key is lost or rotated, saved bindings fail with HTTP 403. Advance the account epoch to allow a new binding.
Older agents ignore the added claim field. For older hubs, the TypeScript agent keeps a limited set of recent bindings in memory.

On an agent, use `GET /api/cleanup/recent` with the usual agent credentials.
Both routes accept `sinceMs` (inclusive Unix time in milliseconds) and `limit` (a positive integer).
The default start is 24 hours before the request. The default and maximum limits are 500 events.

The response contains `node`, `windowStartMs`, `events`, `sources`, `truncated` and `skipped`.
Each event contains `ts`, `source`, `what` and `bytesFreed`.
The newest events come first. The agent removes control characters from `what` and keeps up to 512 characters.
The UI must render `what` as plain text. A null `bytesFreed` means that the size is unknown.

The agent reads fixed paths under its configured host root. It reads `/var/lib/agent-cleanup/events.jsonl` and rotations `.1` to `.3`.
On macOS the event log path starts with `/private/var`. The agent also reads `/Library/Application Support/dynacom-mac-node/logs/cache-gc.log`. The Mac log gives estimated sizes. The agent skips Mac entries with invalid sizes.

Each entry in `sources` gives the file name in `name`, its `available` status, `oldestTs` from the part read, and a `note`.
Missing files show `available: false` and `no cleanup record`. The agent refuses symbolic links and special files.
When two paths refer to the same open file, the agent reads it once and marks the later source with `same file as an earlier cleanup record`.
The agent reads the last 4 MiB of each file and checks one preceding byte for a line boundary.
`truncated` indicates a clipped tail, an unreadable file or more events than the limit. `skipped` counts rejected records in the part read.
The agent scans each file from newest to oldest and counts up to 50,000 non-blank lines across the files.
Blank lines do not count towards `skipped`. The agent sets `truncated` if the line limit stops the scan.
The TypeScript agent also sets `truncated` if the 500 ms request deadline stops parsing.
The agent skips lines over 8 KiB and records more than five minutes ahead of the request time.
The agent also skips JSON records with more than 64 levels of nested objects or arrays.
Write RFC 3339 timestamps with `T` or `t`, up to nine fractional digits, and a `Z` or `+00:00` suffix.
The readers also accept lowercase `z` and `-00:00` for compatibility. They reject leap seconds and offsets away from UTC.

On macOS, root must own each directory that holds a cleanup log, and only root may write to it.
The Rust agent checks and opens the entry relative to a held directory descriptor.
The TypeScript agent checks and opens by path because Node.js does not provide directory-relative file APIs on macOS.
Both agents check for a regular file before opening it and check its identity again after the open.
Creating a device entry requires additional privileges. If a device replaces the file between the check and the open, the open can still have side effects.
