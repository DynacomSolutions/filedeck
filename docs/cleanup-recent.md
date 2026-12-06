# Recent agent cleanup

Use `GET /api/cleanup/recent?node=<name>` on the hub. The agent requires a signed claim for an administrator or an account with a grant for `/` on the node. An administrator with Act as root off reads the whole-node log, as does a virtual account with a grant for `/` (decision, see [Node access check](node-access.md)).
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

| Account | Hub | Agent | Cleanup data | File worker routes |
| --- | --- | --- | --- | --- |
| System administrator | New, sign-in on | New (TypeScript or Rust) | HTTP 200 after the hub verifies the signed proof. | Not applicable. |
| System administrator | New, sign-in off | New (TypeScript or Rust) | HTTP 200. The hub signs an administrator claim for the call. | Not applicable. |
| System administrator | Old | New | HTTP 200 if the forwarded signed claim is valid. | Unchanged. |
| System account that is not an administrator, pending or unknown | Any | New | HTTP 403. | Unchanged. |
| Virtual account with a grant for `/` | New, sign-in on | New | HTTP 200 after a verified binding. First use needs one write to the account store. | Allowed while the UID matches the recorded binding. |
| Virtual account with a grant for `/` | New, read-only account store, no saved binding | New | HTTP 503. A saved binding still gives HTTP 200. | Not applicable. |
| Virtual account with a grant for `/` | Old | New | HTTP 403. The old hub sends no binding. | Allowed only while the UID matches the record. TypeScript agent only. |
| Virtual account with a grant for `/` | New, sign-in on | New TypeScript agent with sign-in off | HTTP 503. This agent cannot verify a local account. | Not applicable. |
| Folder-only, pending or unknown virtual account | Any | New | HTTP 403. | Per folder grant, as before. |
| Virtual account with replaced UID | Any | New | HTTP 403, with or without a hub binding, after a restart or eviction. | HTTP 403 on every route that reaches a worker or a root job. |
| Virtual account after key loss | New or old | New | HTTP 403. A claim with a binding cannot create the key. | Recorded UID still applies (TypeScript). The next epoch can bind again. |
| Caller without a claim, or with a claim signed by another key | Any | New | HTTP 403. | Unchanged. |
| Signed-in account with cleanup access | New | Old (no signed proof) | HTTP 503 if the agent returns data without a valid proof, or if it has no route. The hub turns every agent status other than 400, 401 and 403 into HTTP 503. | Unchanged. |
| Any | Old | Old | The generic node proxy reaches the routes that exist on the agent. | Unchanged. |

An older hub reaches the new agent only through its generic node proxy. The agent refuses cleanup unless the claim proves the permission.
Every HTTP 503 from the binding check carries `Retry-After: 10`.
A hub account change reaches only `GET /api/jobs` and `POST /api/jobs/<id>/cancel` through a separate claim.
This claim never starts a worker and never binds a UID.

The agent refuses requests with missing or invalid claims. It also refuses virtual claims that omit their binding.
A first-use claim requests only a binding and gets no cleanup data.
The node key is stored in `run-as/` under `FILEDECK_INDEX_DIR`, with mode `0600`.
Without an index directory, the TypeScript agent uses the job store directory if set. Both agents can use `~/.local/state/filedeck`.
Keep the key directory on persistent storage and keep its contents private.
The TypeScript agent saves a UID record per virtual account and epoch in the same directory.
An older hub can use a recorded binding only while the local UID stays the same.
If the agent already has a key but has no UID record for the account and epoch, use the updated hub first.
If the key is lost or rotated, saved bindings fail with HTTP 403 on the next request.
The TypeScript agent keeps no key in memory. It reads the key file for each signed binding check, and the Rust agent does the same.
A lost key stops signed bindings at once, with no restart needed. A restart does not bring them back.
Advance the account epoch to allow a new binding.

On an agent, use `GET /api/cleanup/recent` with the usual agent credentials.
Both routes accept `sinceMs` (inclusive Unix time in milliseconds) and `limit` (a positive integer).
The hub gives each read an 8 second limit. The route `/api/nodes/<node>/api/cleanup/recent` has the same limit, and it forwards only `sinceMs` and `limit`.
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
