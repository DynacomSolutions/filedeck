# Recent agent cleanup

Use `GET /api/cleanup/recent?node=<name>` on the hub. The agent requires a signed claim for an administrator or an account with a grant for `/` on the node.
HTTP 403 means access denied. The hub or agent returns a JSON object with an `error` string.
When the hub or agent refuses access to the node, the body is `{"error":"no access to this machine"}`.
Use the HTTP status to show the access denied state.
Sharing tokens and scoped API tokens cannot read this route. If the agent is unreachable, the hub returns HTTP 502 with an error in JSON.

With sign-in on, the hub verifies a signed response from the agent before it returns cleanup data.
The signature covers the node, the signed claim and a fresh value for each request.
For a virtual account, the first cleanup request asks for a binding. The agent resolves the local user and returns HTTP 204 with the signed binding.
The hub saves the binding for that account, node and epoch before it asks for the cleanup data.
The agent checks the binding against the current local UID every time.
On Linux, the Rust agent reads accounts from `/etc/passwd` under the configured host root.
On macOS, the Rust agent uses Directory Services.

| Account type | Agent type | Hub type | Expected answer |
| --- | --- | --- | --- |
| System administrator | Updated TypeScript with sign-in on, or updated Rust | Updated with sign-in on | HTTP 200 after the hub verifies the response. |
| Virtual administrator or virtual account with a grant for `/` | Updated TypeScript with sign-in on, or updated Rust | Updated with sign-in on | HTTP 200 after the hub verifies the response and saves or finds the binding. |
| Virtual account with cleanup access and a changed UID, unknown local user or invalid binding | Updated TypeScript with sign-in on, or updated Rust | Updated with sign-in on | HTTP 403. |
| Virtual account with cleanup access and no saved binding | Updated TypeScript with sign-in on, or updated Rust | Updated with sign-in on and a read-only account store | HTTP 503. A saved binding still permits HTTP 200. |
| Signed-in account without cleanup access | Any | Updated with sign-in on | HTTP 403. |
| Signed-in account with cleanup access | Older agent without signed cleanup responses | Updated with sign-in on | HTTP 503 if the agent returns data without a valid proof or has no cleanup route. |
| Signed-in account with cleanup access | Updated TypeScript with sign-in off | Updated or older | HTTP 503 if the claim has the required permissions and fields. |
| Caller without a signed claim | Updated agent | Updated with sign-in off | HTTP 403. |
| Caller with agent-token access | Older agent without a cleanup route | Updated with sign-in off | HTTP 404. |
| Folder-only, pending or unknown account | Updated agent | Older hub using the generic node proxy | HTTP 403. |
| Virtual account with cleanup access | Updated agent | Older hub using the generic node proxy | HTTP 403 if the claim omits the binding. |
| System administrator | Updated TypeScript with sign-in on, or updated Rust | Older hub using the generic node proxy | HTTP 200 if the signed administrator claim is valid. |
| Any | Older agent | Older hub | The generic node proxy can reach routes that exist on the agent. |

The agent refuses requests with missing or invalid claims. It also refuses virtual claims that omit their binding.
A first-use claim requests only a binding and gets no cleanup data.
The node key is stored in `run-as/` under `FILEDECK_INDEX_DIR`, with mode `0600`.
Without an index directory, the TypeScript agent uses the job store directory if set. Both agents can use `~/.local/state/filedeck`.
Keep the key directory on persistent storage and keep its contents private.
The TypeScript agent saves a UID record per virtual account and epoch in the same directory.
An older hub can use a recorded binding only while the local UID stays the same.
If the agent already has a key but has no UID record for the account and epoch, use the updated hub first.
If the key is lost or rotated, saved bindings fail with HTTP 403 on the next request.
Both agents read the key for each signed binding check.
Advance the account epoch to allow a new binding.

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
