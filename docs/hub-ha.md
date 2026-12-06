# FileDeck hub high availability

Design for FileDeck board row 294.

On 6 December 2026 at 03:12 ICT (5 December at 20:12 GMT), hq0 rebooted. The hub was unavailable for nine minutes.
The deployment values select hq0. The chart runs one hub and uses a local-path ReadWriteOnce claim.
The chart places both pods on the same hostname during a rollout. They use the [SQLite vault writer handover](vault-switchover.md).
The target is two Ready hubs on distinct home nodes. The loss of any one home node must leave a working hub and ingress path.

## Current paths and state

The platform deployment selects `files.dynacom.dev` in namespace `dynacom` (`.cluster`, `apps/filedeck/values.yaml:681–716,854–857`).
The platform DNS guide at revision `1cefc91b9953` records that Envoy Gateway replaced Emissary at the edge on 29 November 2026.
The chart still renders the legacy Mapping. The HTTPRoute sends traffic from Gateway `edge` to the hub ClusterIP Service.
The Service selects hub pods by labels and has no node-local traffic restriction. Both Ready endpoints can receive requests from each edge node.
The hub calls each node agent through its configured Service or native URL. Agents serve node data and jobs independently of hub placement.
Agent files on a failed node remain unavailable until that agent returns.
[Mapping](../k8s/templates/mapping.yaml#L16) · [HTTPRoute](../k8s/templates/httproute.yaml#L14) · [Service](../k8s/templates/hub.yaml#L535) · [Agent targets](../k8s/templates/managed-reconciler.yaml#L8) · [Hub proxy](../server/src/hub.ts#L395)

The optional Tailscale sidecar supplies tailnet identity and can publish a pod through Tailscale Serve.
Its ConfigMap and optional single state Secret do not provide a shared ingress endpoint. Two pods must never share a tailscaled identity.
The existing edge and agent paths can serve replica 2. Keep the platform source gate, current identity checks and TLS. Add no sidecar or hub hostPath.
Keep tailnet sign-in disabled until an identity-aware proxy attests the user and both hubs verify that identity.
[Sidecar resources](../k8s/templates/hub-tailscale.yaml#L1) · [Sidecar defaults](../k8s/values.yaml#L70) · [Identity setup](../server/src/hub.ts#L212)

| State | Present storage and source | HA disposition |
| --- | --- | --- |
| Vault entries | `vault.sqlite` and WAL. AES-GCM key derivation and row IDs in [vault.ts:117](../server/src/vault.ts#L117) and [vault.ts:184](../server/src/vault.ts#L184). | Shared Postgres. Copy ciphertext and verify each row against the source manifest. AES-GCM binds only the row ID as metadata. |
| Vault handover | SQLite writer lock plus writer and successor JSON files. [vault-switch.ts:70](../server/src/vault-switch.ts#L70) · [Switchover protocol](vault-switchover.md#hand-over-step-by-step) | SQLite mode only. In Postgres mode, use transactions for vault writes and remove peer routes, peer variables and the metrics-port peer rule. |
| Accounts and sign-in sessions | `auth.sqlite` when enabled. Hub ID, accounts, keys, system users, retired epochs, flags, sessions, source grants and tailnet links. [store.ts:29](../server/src/auth/store.ts#L29) · [sessions.ts:101](../server/src/auth/sessions.ts#L101) · [source-grants.ts:20](../server/src/auth/source-grants.ts#L20) · [tailnet-links.ts:41](../server/src/auth/tailnet-links.ts#L41) | Shared Postgres. Preserve session hashes, expiry, binding, root state and account epochs. Both hubs must accept valid cookies and reject stale proofs and touches. |
| Sign-in challenges and rate limits | SSH challenges and indexes in [sshkey.ts:111](../server/src/auth/sshkey.ts#L111). Login failure and request windows in [limiter.ts:76](../server/src/auth/limiter.ts#L76) and [routes.ts:178](../server/src/auth/routes.ts#L178). | Shared Postgres with committed challenge consumption and atomic rate reservations. Transfer active limits in both directions. A new cookie must not reset a limit. |
| API and service tokens | API token and scopes come from configuration. Agent token signs hub-to-agent calls. Kubernetes TokenReview has a local TTL cache. [config.ts:503](../server/src/config.ts#L503) · [api-token.ts:44](../server/src/api-token.ts#L44) · [hub.yaml:195](../k8s/templates/hub.yaml#L195) · [k8s-auth.ts:76](../server/src/k8s-auth.ts#L76) | Mount identical Secret references and scope configuration. Each replica caches TokenReview approvals for up to 5 minutes or until token expiry, whichever is earlier. It caches denials for 30 s. A replica with old configuration still accepts its old static API token. Remove those replicas from service on token rotation. |
| Disk history and sampler | `disk-history.sqlite` stores filesystem IDs, raw points, hourly points and last cycle. The local sampler currently checks the vault writer. [disk-history.ts:63](../server/src/disk-history.ts#L63) · [disk-history.ts:225](../server/src/disk-history.ts#L225) · [hub.ts:466](../server/src/hub.ts#L466) | Shared history. Only the hub that holds a Postgres advisory lock runs a sample cycle. |
| Job views and work | `jobs.sqlite` stores hub operation views, parameters, ownership, heartbeat and cancel state. The queue holds live jobs and waiters in memory. Agents own their own jobs. [config.ts:459](../server/src/config.ts#L459) · [job-store.ts:58](../server/src/job-store.ts#L58) · [ops-queue.ts:214](../server/src/ops-queue.ts#L214) · [agent-jobs.ts:122](../server/src/agent-jobs.ts#L122) | Share hub operation views, progress and control state. Keep execution handles on the worker replica. Read agent jobs from the owning agent. |
| Web Push | `push.sqlite` stores VAPID keys, subscriptions and send claims. The watcher holds poll state in memory. [config.ts:520](../server/src/config.ts#L520) · [push/store.ts:51](../server/src/push/store.ts#L51) · [push/watch.ts:213](../server/src/push/watch.ts#L213) | Share the key pair, subscriptions and claims. Both watchers can poll. An atomic claim admits one sender per delivery key. |
| Compare sessions | Session, owner, options, activity and revocation maps. Per-session SQLite spills under the cache volume. [diff-hub.ts:120](../server/src/diff-hub.ts#L120) · [diff-hub.ts:213](../server/src/diff-hub.ts#L213) | Keep local with a browser affinity cookie. After loss of the owner, restart the compare from its inputs. Recheck access on all calls. |
| MCP sessions | Sessions, transports, pending calls, subscriptions and grant counts sit in memory. Grants, tokens and TLS files come from mounts. [mcp/server.ts:130](../server/src/mcp/server.ts#L130) · [mcp/server.ts:383](../server/src/mcp/server.ts#L383) · [hub.yaml:484](../k8s/templates/hub.yaml#L484) | Keep transports and watches local. Store the grant fingerprint and owner pod UID under an expiring lease. Share capacity reservations. Reinitialise and subscribe again after owner loss. |
| SSE and other long streams | Stream handles, access checks and agent cursors sit in memory. [auth/streams.ts:39](../server/src/auth/streams.ts#L39) · [hub-ready.ts:66](../server/src/hub-ready.ts#L66) · [hub.ts:1046](../server/src/hub.ts#L1046) | Keep sockets local. Close revoked streams and transfers within 5 s, including when a reader loses contact. An agent feed resumes from its cursor where supported. A client must refresh current state when replay is unavailable. |
| Calls and revocation | Active account calls, root job starts and last observed root expiry use local maps. [hub.ts:141](../server/src/hub.ts#L141) · [auth/account-calls.ts:39](../server/src/auth/account-calls.ts#L39) · [auth/routes.ts:460](../server/src/auth/routes.ts#L460) | Keep abort handles local. Each hub replays revocations from its own durable cursor. Use durable switch IDs and recheck privileges on the writable primary. |
| Size gauges and node caches | Agents generate size gauges from node-local data. The hub caches source reachability, account presence and tailnet lookups. [agent.ts:325](../server/src/agent.ts#L325) · [size-gauges.ts:74](../server/src/size-gauges.ts#L74) · [hub.ts:521](../server/src/hub.ts#L521) · [auth/presence.ts:29](../server/src/auth/presence.ts#L29) · [auth/tailnet.ts:181](../server/src/auth/tailnet.ts#L181) | Keep size gauges and size stores with their agents. Keep bounded caches per replica. Use shared state for access decisions that require immediate revocation. |
| Source caches, temp files and runtime metrics | Network-source index SQLite, `sftp-hostkeys.json` beside the vault, SMB scratch, group I/O snapshots and local health counters. [source-app.ts:74](../server/src/sources/source-app.ts#L74) · [sources/registry.ts:79](../server/src/sources/registry.ts#L79) · [group-io.ts:94](../server/src/group-io.ts#L94) · [hub.yaml:502](../k8s/templates/hub.yaml#L502) · [hub.ts:551](../server/src/hub.ts#L551) | Keep disposable index and scratch files on bounded `emptyDir`. Verify the accepted SFTP keys and pin them in both replicas' configuration. Preserve the old JSON file with the SQLite backup. |
| Shared inputs and user data | Node inventory, groups, brand and web assets, source credentials, bootstrap admin, projected Kubernetes identity and MCP material. Actual files live with their agents or remote sources. [hub.yaml:176](../k8s/templates/hub.yaml#L176) · [hub.yaml:316](../k8s/templates/hub.yaml#L316) · [hub.yaml:473](../k8s/templates/hub.yaml#L473) | Supply equivalent config and Secret references to both replicas. Use each pod's own projected identity. Keep file data on its current source. |

The chart sets the vault file path, which also selects sibling files by default.
Inventory the actual mounted files and effective feature flags before import. Disabled stores can have data from an older deployment.
Import vault, auth, disk history, jobs and Web Push. Record each absent source file in the import manifest.
[Chart storage path](../k8s/templates/hub.yaml#L223) · [Job storage defaults](../server/src/config.ts#L459) · [Auth, push and history defaults](../server/src/config.ts#L519)

## Security requirements

1. **Session issuance.** Insert a session only if its account kind, credential and epoch still match the proof. Use one transaction or an epoch compare-and-set. Apply the same rule across password changes, key removal, tailnet unlink, and account deletion or recreation. Touch only a live row. Apply revocation on the writable primary with zero grace.
2. **Revocation delivery.** Commit each mutation with its event in commit order. Give each hub its own durable cursor and make cancellation idempotent. Close affected streams and transfers within 5 s of revocation, even if the reader loses contact.
3. **Root switches.** Serialise allocation per system account in Postgres. Use a durable switch ID that is unique across clear, logout and restart. Recheck the session, epoch, admin membership and deadline before each privileged call. Include the ended switch ID in the revocation event.
4. **Edge access.** Enable the web NetworkPolicy on both replicas and allow only authorised gateway peers. Set the exact trusted hop count. Replace untrusted forwarding and tailnet identity headers at the edge. Enable tailnet sign-in only after an identity-aware proxy attests the user.
5. **Vault migration.** AES-GCM authenticates the ciphertext with only the row ID as associated data. Copy ciphertext unchanged and verify all metadata and ciphertext against a source manifest in both directions. Verify decryption in memory. Report only counts, checksums and sanitised errors.
6. **MCP forwarding.** Authenticate both workloads and issue session IDs on the server. Store the grant fingerprint and owner pod UID in an expiring lease. Resolve verified FileDeck hub endpoints on the fixed MCP port. Reject caller-supplied destinations, redirects and extra forwarding hops. The owner must verify the bearer, current grant fingerprint, lease and local session.
7. **Database access.** Use `sslmode=verify-full` on the writable pooler. Give hubs a non-owner runtime login with only the required table and sequence privileges. Restrict DDL to one migrator role. Keep credentials in Cloudwarden and a mounted Secret. Redact connection strings from errors and traces.
8. **Database failover.** Require zero loss of acknowledged authentication changes. Keep authentication closed if a promoted database cannot prove this guarantee.
9. **Challenges and rate limits.** Commit challenge consumption before signature verification, even if the proof then fails. Reserve the name and address together before verification. Preserve the current bounds, key families and active blocks across a deployment.
10. **Read-only window.** Require a durable fence for all SQLite writers, including startup and writes during reads. After the final snapshot, permit zero writes to SQLite until a confirmed abort or reverse cutover. Keep warm Postgres production writers disabled until the confirmed flip.

   The Postgres vault store has no drain of its own. The wiring item must add a drain for this requirement: it must stop vault writes at the fence and let in-flight writes finish.

   A hub never deletes a vault row it cannot decrypt (a wrong or new `FILEDECK_VAULT_KEY`). Both vault stores (SQLite and Postgres) behave the same way. A lookup skips the row. Each store logs one line, once per process, when more than three rows fail. No table holds a key check value, so a wrong key is found by that log line until a later migration adds one.

   A hidden row is skipped in a lookup. A hidden file row does not block the file-ID match or the folder entry above it. The list still shows the row, marked `undecryptable`, and Settings says "Cannot decrypt, forget it". The list never decrypts it and never shows plaintext. A forget by ID, path or "forget all" removes it. The file menu action "Forget saved password" removes it too.

   A save refuses to replace a row the hub cannot decrypt. It fails with a clear error (`VaultKeyMismatch`) and keeps the old row. The proxy still serves the response, but it does not save the typed password. It logs one line per row, once per process (the row ID only, no path, key or password). On a follower pod the writer returns status 422 with the code `VaultKeyMismatch`. The follower maps it back to the same error, so the proxy behaves the same on every pod. Forget the entry first to save a new one. The Postgres upsert also changes a row only when the ciphertext is still the one it read, so a save from another hub is never lost.

   Rolling-update caveat: a hub from before this change deletes a row it cannot decrypt in SQLite mode. It also ignores `ifCreated` on a forget, so a late 401 can remove a password that another hub saved again. During a rolling update, keep the same `FILEDECK_VAULT_KEY` on all pods. Mixed-version pods then do not meet an undecryptable row.

## Postgres storage and migration

Add `FILEDECK_HUB_STORE=sqlite|postgres` and a matching chart value. Keep SQLite as the default.
In Postgres mode, refuse startup for missing credentials or incompatible schema. Runtime connection loss makes readiness fail until the database returns.
Use the `filedeck` database on the shared CloudNativePG cluster `pg-shared` in namespace `databases`.
The tenant template makes the tenant role the database owner (`.cluster`, `infra/databases/templates/databases.yaml:21`).
Use `db-tenant-add --cloudwarden --split-owner` for FileDeck. The split separates the owner and migrator role from the non-owner runtime login.
Preserve the existing default for other tenants.
Only the migrator role can run DDL. Grant the runtime login database connect, FileDeck schema usage and the required object privileges.
Revoke runtime access to the public schema. Keep the standard PostgreSQL catalogue access for the restricted runtime login.
Startup checks the routine ACLs against the stock PostgreSQL 17 catalogue from the pinned test image.
When you update the image, verify the routine ACL digest as an unprivileged login on a clean cluster.
Give the runtime login no superuser, `CREATEROLE`, `CREATEDB` or membership in the owner or migrator role.

Connect to the writable pooler with `sslmode=verify-full`. Verify the server CA and the pooler hostname against the certificate SANs.
The current helper generates `sslmode=require`, which encrypts the connection without verifying the server (`.cluster`, `scripts/db-tenant-add:188`).
Use only the Cloudwarden-backed helper to provision the tenant. Store each credential in Cloudwarden and supply it through a mounted Kubernetes Secret reference.
Redact database connection strings from all errors and traces.

The primary normally runs on `hq`. CNPG promotes a standby if the primary fails. The platform job returns the primary to `hq` automatically when the home replica is ready and caught up.
The pooler reconnects clients after a switchover (`.cluster`, `infra/databases/README.md:26,67-89,415-416`).
The pooler uses session pooling (`.cluster`, `infra/databases/values.yaml:112`). A notification listener needs a dedicated connection. Poll the durable log within the revocation deadline.

The platform configures three CNPG instances (`.cluster`, `infra/databases/values.yaml:16-18`).
It uses `synchronous.method: any` and `number: 1` with `dataDurability: required` and `failoverQuorum: true` (`infra/databases/values.yaml:67-77`).
Before cutover and after each promotion, verify the effective standby and failover quorum settings.
Check that `synchronous_standby_names` shows `ANY 1` across both standbys. Check that they report quorum membership (`infra/databases/README.md:408-409`).
Through the writable pooler as the FileDeck runtime login, check that `synchronous_commit` is `on` or `remote_apply` for auth transactions.
The tenant guard resets unsafe database and role overrides. It cannot detect per-transaction overrides (`infra/databases/README.md:360-366`).
If FileDeck bypasses synchronous commit, correct the database or role default and remove unsafe transaction overrides before cutover.
If standby membership or quorum is wrong, correct the cluster settings before cutover.
Acknowledge logout and other auth changes only after the synchronous commit succeeds.
A cancelled replication wait returns a retryable error. Retry the requested change until PostgreSQL confirms a synchronous commit.
A retry writes a WAL record even if the primary already applied the change. Require proof that the promoted primary contains those commits. If the quorum cannot prove this, keep authentication closed.

> The default of 15 s made the switchover of 18 Nov 2026 19:51 UTC pause writes for 30.4 s, although CNPG switched in about 13 s.

The database README records this measurement (`.cluster`, `infra/databases/README.md:418`, revision `e1a1ebcf04943`).
The current pooler sets `server_login_retry` to 1 s (line 419).
Measure FileDeck recovery through the current pooler in the drain proof.

| Postgres tables | Keys and constraints |
| --- | --- |
| `vault_entries` | Keep the entry ID primary key. Use a unique expression index on `coalesce(owner, ''), node, scope, path`. Index `(node, fid)`. Store ciphertext as `bytea`. |
| `hub_identity`, `accounts`, `account_keys`, `sys_users`, `retired_accounts`, `hub_flags`, `source_grants`, `tailnet_links`, `sessions` | Preserve the stable hub ID, identity keys, links, grants and unique session hashes. Index session ownership and expiry. Preserve epoch and root expiry checks. |
| `sharing_tokens` | Keep the digest, public ID, owner and epoch, node scope and expiry. Index expiry. |
| `auth_challenges`, `rate_limits` | Use unique challenge IDs. Key limits by rule and subject. Give each reservation its own ID for refunds. |
| `auth_changes`, reader cursors, root switches | Use commit-ordered change IDs and one durable cursor per hub. Keep the per-account switch allocator independent of session rows. |
| `disk_cycle`, `disk_fs`, `disk_sample`, `disk_hour` | Keep the singleton cycle row. Keep filesystem IDs and the unique node, mountpoint and device key. Keep sample and hour compound keys, foreign keys and retention indexes. |
| `hub_jobs`, `push_vapid`, `push_subs`, `push_sent` | Keep job IDs and ownership fields, singleton VAPID keys, subscription endpoint keys and delivery keys. Index job lease expiry, session subscriptions and claim expiry. |
| `mcp_owners`, `schema_migrations` | Store the session ID, grant fingerprint, owner pod UID, lease expiry and grant capacity. Record schema versions. Keep credentials and transport objects outside these rows. |

Keep millisecond times and disk byte counters as `bigint`. Preserve SQL nulls, boolean meanings and original text bytes.
Advance identity sequences beyond the largest imported ID. Use parameterised SQL and validate any conversion of 64-bit values at the API boundary.
Apply migrations with one controlled migrator. Use additive changes while adjacent versions share a database. Verify supported schema versions at startup.
Use transactions for vault updates, auth changes, root expiry and job claims. Assign each job claim an increasing fencing value.
Match the fencing value on every update. Wait for a confirmed checkpoint before resuming operations with external file side effects.
An ambiguous file operation needs reconciliation against the source and destination before any retry.

The Postgres job store (`server/src/hub-store/postgres-jobs.ts`) applies these rules as follows:

- **Lease time.** A hub measures the lease of each live job with a monotonic clock, from the moment before the last committed write that took or renewed that row (a heartbeat or a claim). A new job starts its clock when the hub makes it, before its insert. A read, a claim that took nothing and a late commit do not renew it. A hub that holds no live job has no lease to keep, so it can start a job after any idle time. The hub starts no new item for a job, and aborts its agent requests, at 80% of the lease of that job. A live write of the owner that changes no row (another hub took the job, or the row is gone) ends the lease of that job at once, and the queue refuses the job even when other jobs of the hub still renew.
- **Running mark.** The queue waits until the database holds the "running" mark of an item before it starts the file work of that item. It starts no item while queued writes wait. A store in a file has written the mark already. One kind of item does not wait: a delete or a trash (`runRemove` in `server/src/ops-queue.ts`) never waits for the mark, so it can start before the insert of its job commits. This is safe because a repeated delete or trash changes nothing more: a retry that finds nothing (a 404) counts as done.
- **Closed fence.** A closed fence stops every write to Postgres, also the writes that were queued before it closed. The queue keeps them and writes them when the fence opens.
- **Time limits.** Each database call has a client limit of 8 s and a server limit (`SET LOCAL statement_timeout` and `lock_timeout`, set for each transaction, so a pooler accepts them), and the connection uses TCP keepalive. The job routes wait 3 s for a load, then answer from the copy that the hub holds. A hub with no copy answers 503 with `Retry-After`. The tick checks the lease before it waits for the database.
- **Inserts.** Only the hub that made a job may insert its row. A stale owner can only update a row that it still owns. A finished job that a peer pruned or dismissed is not inserted again. A new job whose insert committed after a read began is not counted as pruned, so its finish still reaches the table. A cancel clear and a release name the owner and the fence.
- **Open items.** (1) The push store has no per-call limit. (2) The flush has no drain of in-flight writes and no gate check between the fallback transactions, which requirement 10 needs. (3) Every tick reads the whole table, with the job params, once each 1 s (queue) or 5 s (idle watch). Item 9 measures this.
Read session and epoch validity from the writable primary. Capture the account kind, credential or binding, and epoch before verification.
Recheck that snapshot in the session insert transaction. Reject issuance if the account changed during verification.
A slower verifier can use an epoch compare-and-set if all relevant hub credential and account-kind changes invalidate its snapshot.
Condition a touch on an existing row, its current epoch and its unexpired idle and absolute bounds at database time.
External system password changes or account disables do not raise the hub epoch. The runbook must explicitly revoke the account in FileDeck.
Block new proofs during the external change, then bump the hub epoch and verify session and switch revocation on both hubs.
[Sign-in](../server/src/auth/routes.ts#L324) · [Sessions](../server/src/auth/sessions.ts#L187) · [Account changes](../server/src/auth/admin-routes.ts#L356) · [System verification](../server/src/auth/system.ts#L52)

The Postgres token store must serialise concurrent sharing token inserts for each owner. Use a row lock or advisory lock on the owner to enforce the per-owner limit.

Allocate each change ID under a Postgres transaction lock that serialises auth changes through commit. A bare sequence can expose IDs out of commit order.
Poll the writable primary even when notifications are available. Notifications only wake readers.
Persist each hub's cursor after it applies cancellation. Scope cancellation to the revoked account epoch, session or switch so replay preserves later valid work.
Allow at most 5 s from revocation commit to closing affected streams and transfers. Include poll time, query time and cancellation in that deadline.
Use a local deadline independent of database calls. If the reader cannot confirm it is current for 5 s, close all streams and transfers that depend on it.
Reject new protected work while validity is unknown. Today ordinary event streams check every 60 s and keep a stream open on a store error.
[Stream checks](../server/src/auth/streams.ts#L170)

Lock the system account row to allocate the next root switch and its deadline. Store the unique switch ID separately from the deadline.
Use that ID on calls and jobs. Include it in revocation events for replacement, clear, logout, expiry or account revocation. Persist the allocator across clear, logout and restart.
Before each privileged call, use the primary to verify the live session, current epoch, current administrator membership, matching switch ID and database-time deadline.
Today the hub uses a local map and stored session expiries to assign switch deadlines. It identifies the jobs to cancel by the ended deadline.
[Root allocation](../server/src/auth/routes.ts#L495) · [Job cancellation](../server/src/hub.ts#L323) · [Privileged call check](../server/src/hub.ts#L399)

Consume a challenge with one committed `DELETE ... RETURNING` that matches the account name, challenge and unexpired database-time deadline.
Commit the delete before checking the signature. A failed proof leaves the challenge consumed. Apply this to sign-in and root switch proofs.
Keep the 60 s lifetime, 5 outstanding challenges per address and name pair, 10,000 overall and 20 challenge requests per address per minute.
Check and reserve the name and address in one transaction before verification. On success, clear the name and refund only that attempt's address reservation.
Keep IPv6 /64 grouping, the separate tailnet name family and the 15 minute maximum block.
[Challenges](../server/src/auth/sshkey.ts#L104) · [Limits](../server/src/auth/limiter.ts#L56) · [Challenge rate](../server/src/auth/routes.ts#L178)

Push claims need an expiry and a sent record. A crash between external delivery and its confirmation can produce a duplicate.

One hub samples at a time. Each hub keeps one dedicated connection to the writable pooler and tries `pg_try_advisory_lock` on the reserved key `DISK_CYCLE_LOCK` every 5 s.
The pooler uses session pooling, so the lock belongs to that client connection. The server drops the lock when the connection ends. A dead hub never blocks sampling.
The cluster Postgres and PgBouncer set no `tcp_keepalives_*`, `tcp_user_timeout`, `client_idle_timeout` or `idle_session_timeout`. After a power loss or partition of the holder's node, the Linux defaults (7200 s plus 9 probes of 75 s) keep the server backend and its lock for up to about 2 h 11 min.
To bound this, the lock connection sets `idle_session_timeout` and `idle_in_transaction_session_timeout` on its own session after it connects. The value is the larger of 3 x the retry interval and 15 s. These settings are user-settable, so the runtime role needs no extra grant.
A live holder runs a bounded `SELECT pg_backend_pid()` every 5 s, so its session is never idle for that long. Postgres ends a silent session itself, also behind a session-mode PgBouncer. The takeover time after a power loss is then at most 15 s plus one retry interval, not 2 h 11 min.
The hub treats a session that the server ended as lost: it clears the held flag, writes nothing and connects again. If the settings cannot be applied, the hub does not take the lock.
Session pooling is required (`pool_mode = session`). A transaction pooler can leak the lock: the lock stays on a server connection that goes back to the pool, so the next hub cannot take it until that server connection ends. The ping checks that the backend pid does not change and drops the lock if it does.
The constructor rejects an `idleTimeoutMs` below 2 x `retryMs`, because one late ping would then end a live holder's session and move the lock.
A hub that a write fence holds read-only releases the lock and does not take it again until the fence ends. A write that runs longer than 60 s drops the connection, which rolls back the cycle and releases the lock. An error of SQLSTATE class 25 or 42 during a write also drops the connection, so the other hub takes over. The hub then waits 2^n x the retry interval before its next try (n counts the failures in a row), up to 60 s, so a persistent error does not move the lock every 5 s. A committed write resets the wait. The lock logs one line for each change of SQLSTATE.
A hub that holds the lock checks it on each try. A hub that is not the holder keeps trying and takes over within one try after the lock is free.
The holder reads the last cycle, makes bounded agent calls, and then writes raw points, rollups, retention and the cycle marker in one transaction on the lock connection.
The transaction checks `pg_locks` for the lock and re-reads the last cycle before it writes. Connection loss rolls back the cycle. A lost lock skips the cycle, so no write can follow a loss.
A write fence skips the cycle before and during collection. On a drain, the hub stops the sampler, releases the lock and then closes the connections. The other hub takes over on its next try.
Wiring item: add `overviewHistory` and `overviewHistories` to the `HubDiskHistoryStore` port, because the hub reads them today from the SQLite store. `metricLines` on the Postgres store is async, but `extraMetrics` in `hub.ts` is synchronous, so the wiring must make the metrics path async or cache the lines.
Sampler metrics: `filedeck_disk_sampler_lock_held` (0 or 1), `filedeck_disk_sampler_takeovers_total` and `filedeck_disk_sampler_gap_seconds` (seconds since the last committed cycle on any hub). Alert on a gap above two intervals.

Use SQLite's backup API for a WAL-consistent copy of each store.
Record row counts and SHA-256 per table in primary key order. Canonicalise types, nulls and binary bytes the same way on both sides.
Verify foreign keys, disk totals and VAPID identity.
For vault transfer in either direction, record a source manifest that covers each row ID, owner, node, scope, path and all timestamps.
Include `fid`, the remembered flag and the exact ciphertext bytes in the manifest checksums. Compare the destination with the manifest, including missing and extra rows.
Keep the HKDF settings, row IDs and ciphertext. AES-GCM uses the row ID alone as associated data. The tag does not bind owner, node, scope or path.
Verify decryption of all migrated vault rows in memory under the deployed key. The importer and reverse exporter emit only counts, checksums and sanitised errors.
[Vault sealing](../server/src/vault.ts#L247) · [Vault reads](../server/src/vault.ts#L326)
Keep the original files, companions and final snapshots. Use an import ledger with checksums so an interrupted import can resume safely.

## Chart, probes and edge

- Set two replicas in Postgres mode. Require node affinity to the home hostnames `hq`, `hq0` and `hq1`.
- Require pod anti-affinity by `kubernetes.io/hostname` across all revisions of the hub. Set hostname topology spread with `maxSkew: 1` and `DoNotSchedule`.
- Set a PodDisruptionBudget with `minAvailable: 1`. Use RollingUpdate with `maxUnavailable: 0` and `maxSurge: 1`.
- Reserve capacity on the third home node for the surge. With two eligible nodes, a strict anti-affinity rollout waits without evicting a Ready hub.
- In Postgres mode omit the vault mount, claim template and required same-node affinity. Protect the former claim and PV from GitOps pruning before the change.
- Keep the SQLite install at one replica with its current PVC and rollout behaviour. Leave node agents as independent workloads, one per node.
- Require the platform web NetworkPolicy before cutover. It enables `hub.networkPolicy.enabled` after the edge moves to the pod network. The DynacomSolutions/.cluster repository holds the platform gateway configuration.
- The draft also admits labelled Agent Runtime clients directly. For HA, route those clients through the authorised gateway and remove the direct web-port exception.
- Verify that only authorised gateway peers can reach the web port on both HA replicas. Check enforcement on the actual gateway path.
- The deployment inherits the chart default of `false`. With that default, the MCP policy allows the web and metrics ports from any peer.
- Remove the metrics-port vault handover rule in Postgres mode. Keep scraper access on the metrics port only.
- Set `hub.trustedProxies` to the exact verified hop count. Use 1 for a direct Envoy Gateway-to-hub path. Verify the actual path before cutover.
- At the edge, strip client-supplied forwarding and Tailscale identity headers. Replace forwarding headers with values from trusted connection data.
- Keep tailnet sign-in disabled until the identity-aware proxy replaces identity headers with attested values. Trust identity headers only from that proxy.
- Use startup probes on the client listeners. Warm `/readyz` must render the shell and check the schema, the connection to the writable pooler and vault reads without writing data.
- Keep liveness on `/healthz` on the client listener. Use `/mcp/healthz` with the MCP listener enabled. Database failure must not trigger a liveness restart.
- On SIGTERM, fail readiness immediately and stop taking new work. Close reconnectable streams, stop the sampler, drain in-flight requests and release database resources.
- Before startup admits requests, SIGTERM cancels listener setup and exits with code 0 after cleanup.
- If SQLite is migrating the vault, let its synchronous transaction finish before processing SIGTERM. A migration error rolls back the transaction.
- Use the kubelet grace period as a ceiling. Use no fixed sleep in the drain. Keep the private MCP listener in the same drain sequence.
- In HA mode, give admitted requests, compares and MCP calls up to 80 s to finish.
- Send the final SSE reconnect frame when the web drain finishes. Close sockets still open at 85 s and exit by 95 s after SIGTERM.
- The 5 s preStop hook and the 95 s hard limit leave 20 s of the kubelet grace period.

[Web NetworkPolicy](../k8s/templates/hub-networkpolicy.yaml) · [MCP policy fallback](../k8s/templates/hub-mcp-networkpolicy.yaml#L23) · [Current probes](../k8s/templates/hub.yaml#L277) · [Current drain](../server/src/main.ts#L70) · [Readiness and streams](../server/src/hub-ready.ts#L1)

Extend the route's Envoy Gateway `BackendTrafficPolicy` with cookie consistent hash and active HTTP health checks on `/readyz`.
Set `Secure`, `SameSite=Lax` and `Path=/` on the host-only affinity cookie.
Envoy generates the value and adds `HttpOnly` when it builds the affinity cookie. Verify the response header and the rendered Envoy health check in staging.
Run `scripts/check-chart-render.sh` with `egctl` v1.10.0 on the path to verify the translated route and health check offline.
Use a distinct cookie from the sign-in cookie. Verify the browser obtains it before starting a compare and sends it on follow-up calls.
Check both endpoints from each edge. Exclude a failed endpoint and keep the panic threshold at zero.
Preserve the platform retries for connection failure and refused streams. Test that a retry can select the other Ready endpoint.
Retry only failures known to occur before the request reaches the hub. Never replay an ambiguous mutation or a response with a started body.
Keep current streaming timeouts. A broken stream reconnects through the client protocol.
[Current route policy](../k8s/templates/httproute.yaml#L33)

MCP uses a separate internal HTTPS port. The edge HTTPRoute serves only the web port. Direct MCP clients send `Mcp-Session-Id`.
Use an internal session dispatcher with mutual TLS or equivalent workload authentication. Retain the server-generated session ID.
Reserve grant capacity atomically. Register the session ID, current grant fingerprint and owner pod UID under an expiring lease before returning the ID.
Resolve the UID to a verified FileDeck hub endpoint on the fixed MCP port, 9092 in the deployment. Bind the peer identity to that endpoint.
Reject caller-supplied destinations, redirects and extra forwarding hops. Allow dispatcher traffic only between authorised hub peers on the MCP port.
At the owner, verify the bearer against the current grant. Match its fingerprint, the unexpired lease and owner UID, and the local session before dispatch.
Preserve existing MCP client peer restrictions, certificate trust and the Service name. Keep MCP off the edge route.
Remove stale leases on drain or expiry. Return the existing session-not-found response when the owner disappears.
The owner accepts that losing a replica ends its local compare and MCP sessions. Clients restart compare sessions and reinitialise and resubscribe to MCP.
[Service ports](../k8s/templates/hub.yaml#L544) · [MCP TLS](../server/src/mcp/server.ts#L190) · [Session IDs](../server/src/mcp/server.ts#L383) · [MCP session lookup](../server/src/mcp/server.ts#L598)

HA item 3 defines the `mcp_owners` lease fields once in the store schema. The grant ID, expiry, owner pod UID and grant fingerprint must match this contract.
The [dispatcher interface](../server/src/mcp/session-owner.ts) takes the owner pod UID and the MCP request.

| Column | Type | Constraint |
| --- | --- | --- |
| `session_id` | `text` | Primary key. Generate each ID on the server. |
| `grant_id` | `text` | Required. Count live sessions by this ID for the grant limit. |
| `grant_fingerprint` | `text` | Required. Match the grant revision at the owner. |
| `owner_pod_uid` | `text` | Required. Match the authenticated owner pod. |
| `expires_at_ms` | `bigint` | Required. Unix time in milliseconds from the writable primary. |

Index expiry, grant ID with expiry, and owner pod UID. Serialise the global and grant capacity checks with each reservation.
Only rows with expiry greater than database time use capacity. Renewal must match the live row and its previous expiry.
The table holds lease and capacity state. Keep bearer tokens, endpoints and transports in their respective request or pod state.

## DNS and ingress

Apply the home-first rule in the platform DNS guide.

> If the app has ready endpoints on a home node (hq, hq0, hq1), the host has
> one grey-cloud A record per home node only.

The guide gives no TTL for these records (`.cluster`, `docs/operations/dynacom-dev-dns.md:36-37`, revision `e1a1ebcf04943`).
Publish each Ready home node's Tailscale IPv4 as a DNS-only A record with a 60 s TTL. Keep the wildcard as it is.
Verify the 60 s TTL at the authoritative DNS server. Refresh the record set when placement changes.
Check the HTTPRoute and EndpointSlices directly if the placement checker relies on the legacy Mapping.
Preserve wildcard TLS, SNI, source admission and private access on each edge. Verify the route and policies report accepted references.
A client can cache a failed edge address. Clients must retry another A record when a connection fails.
Gateway retries begin only after the client reaches a live edge. Measure client recovery in the drain proof.

## Cutover and rollback

Start a continuous client-path probe before the first deployment change. Issue requests every two seconds to both `/api/info` and `/readyz`.
Use a trusted external-to-cluster tailnet client. Record UTC time, selected IP, latency, status, version and readiness body.
Probe the normal hostname and each advertised edge IP with the normal Host and SNI. Include one signed-in read of a stored path per cycle.
Keep the probe loop active through the whole cutover, including the read-only window and drain.
Require zero non-200 answers for reads during the planned cutover, rollout and drain. During a hard failure, expect the failed IP probe to report failure.
A two-second probe is a sampled measure. Keep request and edge logs to detect failures between samples.

### Cutover

1. Rehearse both directions in staging. Measure backup, import and verification with production-sized data.
2. Verify that the SQLite PV has reclaim policy `Retain`.
3. Sync the SQLite deployment with `vault.persistence.protectFromPruning=true` before cutover.
4. Verify that the live claim has `argocd.argoproj.io/sync-options: Prune=false,Delete=false`.
5. Provision the tenant and schema. Warm the Postgres hubs for read-only checks. Keep production traffic on SQLite.
6. Record the durable SQLite write fence. Continue serving reads. Return HTTP 503 with `Retry-After` for writes during the read-only window.
7. Drain all SQLite write transactions. Make every old connection read-only. Verify that every writer observes the fence.
8. Record the final write sequence. Use the SQLite backup API to take WAL-consistent snapshots of all five stores.
9. Import the snapshots and active auth limits. Verify counts, checksums and vault decryption before the flip.
10. Switch the Service to the Ready Postgres hubs. Publish the home DNS records. Verify that reads reach Postgres.
11. Drain the SQLite hub. Confirm the flip before you enable Postgres production writes.
12. Verify both hubs on distinct home nodes. Verify a signed-in read and a disposable write through the Service.

The five stores are `vault.sqlite`, `auth.sqlite`, `disk-history.sqlite`, `jobs.sqlite` and `push.sqlite`.
Set `FILEDECK_SQLITE_FENCE_FILE` to the same file on the SQLite volume for every hub that can write to it.
Complete the rollout with this setting before you start the cutover. Keep the state file and its companion lock in a protected directory.
The controller publishes `sqlite-writable\n` or `fenced\n` by atomic replacement. Sync the replacement file and its parent directory.
Missing or unknown state denies writes, including on restart.
Keep both companion files at the same paths and inodes while any hub runs.
The files are `<fence-file>.lock.sqlite` and `<fence-file>.lock.sqlite.writers`.
The controller must pass the configured paths for all five stores to `sqliteWriteFence(file).drained(storeFiles)`.
Require a successful result before you record the final write sequence.
Every admitted writer holds the companion lock through commit or rollback. Each writable connection holds a shared lock on the writer registry until it closes.
The controller must acquire both locks in exclusive mode before it confirms the drain.
A hot rollback journal or any WAL with frames blocks the drain and fenced reads.
A fenced reader opens the store in immutable mode after it acquires the writer registry lock in exclusive mode.
Retry the read if a writer still holds the registry lock.
Keep the database and sidecars together. Abort the cutover through the confirmed pre-flip abort procedure.
After you confirm that SQLite can write again, recover any hot journal and run `PRAGMA wal_checkpoint(TRUNCATE)` on each store with retained WAL frames.
Require a successful checkpoint with no busy readers. Then close the recovery connections, publish the fence again and repeat the drain.
Use immutable source connections for the SQLite backup API.
Record a SHA-256 digest for each database and each present `-wal`, `-shm` and `-journal` file at the final snapshot. The tool compares the digests of the database, `-wal` and `-journal`. It does not compare `-shm`, because SQLite makes and changes that index file for any reader and it holds no durable data.
Record absent files and verify that the digests and file presence stay the same during the fence.
The transfer tool records these digests in the manifest. After the import it calls the drain check again and compares the digests. If the fence, a database file or a sidecar changed, it exits with code 2. It also checks the fence before each ledger entry, so a fence that opens during the import stops the import at the next table and not only at the end. Data already inserted stays in Postgres. The ledger shows how far the import went, and the next run starts from the new fence state.
The import compares Postgres with the manifest before it writes. It stops with code 1 and writes nothing if a row conflicts or is unexpected. A `--dry-run` that finds a conflicting or unexpected row exits with code 1 too, and writes nothing.
The tool creates its export files, manifest and ledger with mode 0600. It creates a new export directory with mode 0700.
Hub file jobs retain the lock until the admitted agent mutation returns and SQLite records its checkpoint.
Jobs pause before the next agent request when the fence closes. The controller reports a pending drain while that work or its checkpoint remains active.
Use a volume with working SQLite file locks. Restart any hub started in read-only mode after a confirmed return to SQLite writes.
Cover startup migrations and bootstrap, vault handover, background jobs, sampling, Web Push and maintenance. Apply the fence at the store boundary as well as request admission.
Signed-in reads can touch sessions or delete invalid sessions. A system epoch lookup can insert a row, and a vault read can purge expired entries.
During the window, use read-only validity and expiry checks with no deferred write. Make a missing system epoch read side-effect free.
[Session reads and touches](../server/src/auth/sessions.ts#L274) · [System epoch lookup](../server/src/auth/store.ts#L294) · [Vault read](../server/src/vault.ts#L326)

Set a 5 minute limit for the planned read-only window. Abort before the flip if verification fails or time is insufficient.
Reserve time to restore SQLite routing and writes after a confirmed pre-flip abort.
Keep SQLite fenced if the flip result is unknown. Reconcile the durable backend state before unblocking either writer. The 5 minute limit does not override the fence.
Require zero SQLite writes between the final write sequence and a confirmed abort or reverse cutover. Keep warm Postgres production writers disabled until the flip.

The SQLite hub keeps its login limiter, challenge request counters and outstanding challenges in memory today.
Stop new auth proofs and challenge issuance, then drain in-flight proofs before capturing that state during the fence.
Transfer unexpired challenges, counter windows, reservation state, streaks and block deadlines to the destination before it accepts new proofs.
If the state is unavailable, discard outstanding challenges and deny new sign-in, challenge and root proofs for 16 minutes after the last possible reservation.
Persist the hold deadline across restarts. The hold covers the 15 minute block plus the 60 s streak window. Existing valid sessions can still serve reads.

### Rollback

Keep the SQLite claim, snapshots and key for 7 days after cutover.
Use a confirmed cutover record to identify the active writer. Before rollback, fence Postgres against further writes and drain its write transactions.
If Postgres accepted no writes, confirm the route to SQLite and preserve the auth limits before releasing its fence.
If Postgres accepted writes, serve reads from Postgres during the checked reverse export. Verify that the Postgres fence survives restarts.
If Postgres is unavailable, recover it before export. Keep production SQLite fenced until the reverse flip is confirmed.
Export all five stores into offline SQLite files while both production writers are fenced. Apply deletions and verify checksums, the vault manifest and vault decryption.
Transfer active auth limits or apply the same persisted hold. Preserve the root allocator state across rollback and re-import.
If SQLite cannot represent active root switch IDs, revoke those switches before the final Postgres snapshot and verify cancellation.
Install the verified SQLite files while production connections remain read-only or closed.
Switch the Service and DNS to the Ready SQLite hub. Confirm the reverse flip before enabling SQLite writes. Keep Postgres fenced if the outcome is unknown.

### Drain proof

1. Drain one hub node. Verify client reads through the surviving edge. Verify replacement readiness and refresh DNS. Repeat for the other hub node.
2. Remove reachability to one home edge in a separate drill. Test each supported client with warm and cold DNS caches.
3. Measure from edge loss to the client's first HTTP 200 through another A record. Record the address and any failed requests.
4. Drill a Postgres primary change through the pooler. Measure FileDeck recovery from switchover start to the first successful read and write.
5. In a separate drill, promote a standby immediately after an acknowledged logout. Verify that both hubs still reject the old cookie.
6. Prove the promoted database meets the synchronous commit guarantee. Verify authentication stays closed when that proof is unavailable.
7. Record the primary and replication lag. Verify automatic failback to `hq`. Compare durable writes and disk cycles on both hubs.
8. Record probe results, session and job continuity, disk sample gaps and the final DNS set.

## Test plan

- Keep the existing SQLite tests. Test fresh and older schemas, WAL snapshots, absent stores, importer restart, repeat import and reverse export.
- Start two real hub child processes against one Postgres 17 CI service on `ubuntu-latest`. Start an independent test agent on loopback.
- Use the official `docker.io/library/postgres:17-bookworm` service image. Pin its verified multi-platform digest, `sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7`.
- Use runner-local credentials and a readiness check. Add a diff-selected contract job to the existing aggregate CI gate. Use no production database.
- Write on hub A and read on hub B. Cover vault, auth, existing cookies, job views, Web Push and history.
- Race conflicting writes and job claims. Race session issuance against password changes, key removal, tailnet unlink and account deletion or recreation.
- Race session touches against deletion and expiry. Verify zero revocation grace on the writable primary for new protected work.
- Drop a notification and disconnect a reader in separate tests. Verify affected streams and transfers close within 5 s in both cases.
- Force overlapping auth mutations and replay their events. Verify commit order, independent durable cursors and idempotent cancellation.
- Race root switches on both hubs. Test replacement, clear, logout, expiry and restart. Verify an old switch cannot authorise a privileged call.
- Verify global challenge caps and expiry. Race consumption across hubs and reject replay after a failed signature.
- Race sign-in reservations and refunds. Verify only the successful attempt's address reservation is refunded and that active blocks survive both migration directions.
- Reject a pooler with the wrong CA or hostname. Verify the runtime login cannot execute DDL and that diagnostics redact connection strings.
- Change a vault manifest field or ciphertext in each transfer direction. Verify detection and check that diagnostics contain only counts, checksums and sanitised errors.
- Rotate the static API token and confirm only updated replicas serve traffic. Verify TokenReview approval and denial expiry on each replica.
- Revoke a system account in the runbook after an external password change or disable. Verify both hubs reject its old sessions and root switches.
- Start both disk samplers. Pause or kill the lock holder during a cycle and prove one committed cycle with survivor takeover.
- Kill the owner of a compare, stream and MCP session. Verify compare restart, stream resume or refresh, and MCP reinitialisation.
- Verify MCP rejects an unauthenticated workload, changed grant, expired lease or wrong owner UID. Test destination, redirect and forwarding-hop rejection.
- Exercise SIGTERM during a transfer. Verify readiness withdrawal, a new request on the other hub and completion of the in-flight transfer.
- Render both chart modes. Test scheduling, service endpoints, probe paths, PDB, retained SQLite objects and the absence of persistent hub mounts in Postgres mode.
- Verify two edge endpoints and cookie routing in staging. Test no duplicate mutation during retry and no access from a disallowed source.
- From an unauthorised workload, verify that the web port denies both direct Service access and direct access to either pod. Check the authorised edge path.
- Verify that the edge replaces untrusted forwarding and tailnet identity headers. Check the hop count and address-based rate keys on both hubs.
- Rehearse both read-only windows under load. Restart pods and test an unknown flip result. Verify the durable fence on both backends.
- Exercise reads that touch sessions, create system epochs or purge vault rows. Verify zero writes to SQLite after the final sequence.
- Record the two-second probe results, write pause, final sequence and checksum evidence in both directions.
- Run the drain proof in staging before production cutover.

[Contract harness](contract-tests.md) · [CI job and aggregate](../.github/workflows/ci.yml#L359)

## Work split

Use one PR per item. Agree on the store interfaces and schema before the store PRs integrate.
The file list includes proposed new paths.

The chart blocks Postgres mode until the server supports it.
After items 2 to 5 pass the warm readiness checks, set `$postgresServerSupported` in the chart helper to `true`.
Set the minimum chart app version and hub image tag to the first supported server version.
The warm readiness check must verify the writable pooler and the required schema.

| Item | Files | Dependency |
| --- | --- | --- |
| 1. Store interface, Postgres schema and migrator | `server/src/hub-store/`, `server/src/config.ts`, `server/src/hub.ts` (store selection), `server/src/readonly.ts`, `server/package.json`, `package-lock.json` | None. Define backend selection and the read-only guard for cutover. |
| 2. Vault store | `server/src/vault.ts`, `server/src/vault-proxy.ts`, `server/test/vault.test.ts` | Item 1 store contract and vault schema. |
| 3. Auth store (accounts, sessions, challenges and rate limits) | `server/src/auth/`, `server/test/auth-*.test.ts` | Item 1 store contract and auth schema. Implement the account mutation, bootstrap and owner token limits. Test concurrent token insertion. |
| 4. Disk history store and advisory-lock sampler | `server/src/disk-history.ts`, `server/src/hub.ts` (sampler start and stop), `server/test/disk-history.test.ts` | Item 1 store contract and history schema. |
| 5. Jobs and push stores | `server/src/job-store.ts`, `server/src/ops-queue.ts`, `server/src/push/`, `server/test/job-store.test.ts`, `server/test/push-*.test.ts` | Item 1 store contract and job and push schemas. |
| 6. Chart replicas, anti-affinity, PDB, probes and no PVC in Postgres mode | `k8s/values.yaml`, `k8s/templates/hub.yaml`, `k8s/templates/hub-pdb.yaml`, `k8s/templates/vault-pvc.yaml`, `scripts/check-chart-render.sh` | Item 1 configuration contract. Coordinates probe and drain behaviour with item 7. |
| 7. Gateway cookie policy and drain | `k8s/templates/httproute.yaml`, `k8s/templates/hub-mcp-networkpolicy.yaml`, `server/src/main.ts`, `server/src/hub-ready.ts`, `server/src/mcp/server.ts`, `server/test/shutdown-drain.test.ts`, `server/test/mcp-drain.test.ts` | Existing gateway policy and item 3 schema for MCP ownership. Verify with item 6 chart. |
| 8. Import and reverse-export tool with checksums | `server/src/hub-store-transfer.ts`, `server/test/hub-store-transfer.test.ts` | Item 1 schema and the store mappings from items 2 to 5. Start with SQLite fixtures. |
| 9. CI two-hub contract job | `.github/workflows/ci.yml`, `server/test/contract/hub-ha.test.ts`, `docs/contract-tests.md` | Item 1 configuration contract to start. Verify both hubs with items 2 to 5 and 7. |
| 10. Cutover and drain-proof runbook | `docs/hub-ha-runbook.md` | This design to draft. Verify commands and the rehearsal with items 6 to 9 and 11. |
| 11. Cloudwarden-backed `db-tenant-add` variant | `.cluster` files `scripts/db-tenant-add`, `infra/databases/README.md` | Add an opt-in flag for split ownership and runtime roles. Supply a verified pooler connection. Complete the separate `.cluster` PR before cutover. |

## Risks

- A hard failure can interrupt a file operation on its source. Verify reconciliation and retry in the acceptance test.
- Add per-replica readiness, route health, database reconnects, sampler gaps and job ownership metrics. Update or retire SQLite writer alerts during the rollout.

## Open questions

- Which supported clients need a change to retry another A record after an edge fails?
- Which SFTP host keys from the SQLite hub must the Postgres hubs pin?

## Later: versioned authenticated format

Keep the existing vault format for this release. Use the source manifest to verify owner, node, scope and path against each row ID.

Track the format change in a later board row. The versioned format must authenticate owner, node, scope and path with the row ID.
Require a verified reverse migration to the current SQLite vault format.
