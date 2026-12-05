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
If Tailscale sign-in is enabled later, prove trusted identity on both replicas with the existing edge. Source admission alone provides no user identity.
[Sidecar resources](../k8s/templates/hub-tailscale.yaml#L1) · [Sidecar defaults](../k8s/values.yaml#L70) · [Identity setup](../server/src/hub.ts#L212)

| State | Present storage and source | HA disposition |
| --- | --- | --- |
| Vault entries | `vault.sqlite` and WAL. AES-GCM key derivation and row IDs in [vault.ts:117](../server/src/vault.ts#L117) and [vault.ts:184](../server/src/vault.ts#L184). | Shared Postgres. Preserve IDs, owner, scope, paths, timestamps and encrypted bytes. |
| Vault handover | SQLite writer lock plus writer and successor JSON files. [vault-switch.ts:70](../server/src/vault-switch.ts#L70) · [Switchover protocol](vault-switchover.md#hand-over-step-by-step) | SQLite mode only. In Postgres mode, use transactions for vault writes and remove peer routes, peer variables and the metrics-port peer rule. |
| Accounts and sign-in sessions | `auth.sqlite` when enabled. Hub ID, accounts, keys, system users, retired epochs, flags, sessions, source grants and tailnet links. [store.ts:29](../server/src/auth/store.ts#L29) · [sessions.ts:101](../server/src/auth/sessions.ts#L101) · [source-grants.ts:20](../server/src/auth/source-grants.ts#L20) · [tailnet-links.ts:41](../server/src/auth/tailnet-links.ts#L41) | Shared Postgres. Preserve session hashes, idle and absolute bounds, binding, root expiry and account epochs. Cookies must work at either hub. |
| Sign-in challenges and rate limits | SSH challenges and indexes in [sshkey.ts:111](../server/src/auth/sshkey.ts#L111). Login failure and request windows in [limiter.ts:76](../server/src/auth/limiter.ts#L76) and [routes.ts:178](../server/src/auth/routes.ts#L178). | Shared Postgres with atomic challenge consumption, expiry and counters. Keep current identity and trusted-address keys. A new cookie must not reset a limit. |
| API and service tokens | API token and scopes come from configuration. Agent token signs hub-to-agent calls. Kubernetes TokenReview has a local TTL cache. [config.ts:503](../server/src/config.ts#L503) · [api-token.ts:44](../server/src/api-token.ts#L44) · [hub.yaml:195](../k8s/templates/hub.yaml#L195) · [k8s-auth.ts:76](../server/src/k8s-auth.ts#L76) | Mount identical Secret references and scope configuration. Keep the TokenReview cache local. Store future issued-token hashes and revocations in Postgres if that feature adds persistent tokens. |
| Disk history and sampler | `disk-history.sqlite` stores filesystem IDs, raw points, hourly points and last cycle. The local sampler currently checks the vault writer. [disk-history.ts:63](../server/src/disk-history.ts#L63) · [disk-history.ts:225](../server/src/disk-history.ts#L225) · [hub.ts:466](../server/src/hub.ts#L466) | Shared history. Only the hub that holds a Postgres advisory lock runs a sample cycle. |
| Job views and work | `jobs.sqlite` stores hub operation views, parameters, ownership, heartbeat and cancel state. The queue holds live jobs and waiters in memory. Agents own their own jobs. [config.ts:459](../server/src/config.ts#L459) · [job-store.ts:58](../server/src/job-store.ts#L58) · [ops-queue.ts:214](../server/src/ops-queue.ts#L214) · [agent-jobs.ts:122](../server/src/agent-jobs.ts#L122) | Share hub operation views, progress and control state. Keep execution handles on the worker replica. Read agent jobs from the owning agent. |
| Web Push | `push.sqlite` stores VAPID keys, subscriptions and send claims. The watcher holds poll state in memory. [config.ts:520](../server/src/config.ts#L520) · [push/store.ts:51](../server/src/push/store.ts#L51) · [push/watch.ts:213](../server/src/push/watch.ts#L213) | Share the key pair, subscriptions and claims. Both watchers can poll. An atomic claim admits one sender per delivery key. |
| Compare sessions | Session, owner, options, activity and revocation maps. Per-session SQLite spills under the cache volume. [diff-hub.ts:120](../server/src/diff-hub.ts#L120) · [diff-hub.ts:213](../server/src/diff-hub.ts#L213) | Keep local with a browser affinity cookie. After loss of the owner, restart the compare from its inputs. Recheck access on all calls. |
| MCP sessions | Sessions, transports, pending calls, subscriptions and grant counts sit in memory. Grants, tokens and TLS files come from mounts. [mcp/server.ts:130](../server/src/mcp/server.ts#L130) · [mcp/server.ts:383](../server/src/mcp/server.ts#L383) · [hub.yaml:484](../k8s/templates/hub.yaml#L484) | Keep transports and watches local. Share expiring session ownership and capacity reservations. Reinitialise and subscribe again after owner loss. |
| SSE and other long streams | Stream handles, access checks and agent cursors sit in memory. [auth/streams.ts:39](../server/src/auth/streams.ts#L39) · [hub-ready.ts:66](../server/src/hub-ready.ts#L66) · [hub.ts:1046](../server/src/hub.ts#L1046) | Keep sockets local. An agent feed resumes from its cursor where supported. A client must refresh current state when replay is unavailable. |
| Calls and revocation | Active account calls, root job starts and last observed root expiry use local maps. [hub.ts:141](../server/src/hub.ts#L141) · [auth/account-calls.ts:39](../server/src/auth/account-calls.ts#L39) · [auth/routes.ts:460](../server/src/auth/routes.ts#L460) | Keep abort handles local. Share account changes and revocations so each hub cancels its own affected work. Check shared epochs and root bounds before each privileged call. |
| Size gauges and node caches | Agents generate size gauges from node-local data. The hub caches source reachability, account presence and tailnet lookups. [agent.ts:325](../server/src/agent.ts#L325) · [size-gauges.ts:74](../server/src/size-gauges.ts#L74) · [hub.ts:521](../server/src/hub.ts#L521) · [auth/presence.ts:29](../server/src/auth/presence.ts#L29) · [auth/tailnet.ts:181](../server/src/auth/tailnet.ts#L181) | Keep size gauges and size stores with their agents. Keep bounded caches per replica. Use shared state for access decisions that require immediate revocation. |
| Source caches, temp files and runtime metrics | Network-source index SQLite, `sftp-hostkeys.json` beside the vault, SMB scratch, group I/O snapshots and local health counters. [source-app.ts:74](../server/src/sources/source-app.ts#L74) · [sources/registry.ts:79](../server/src/sources/registry.ts#L79) · [group-io.ts:94](../server/src/group-io.ts#L94) · [hub.yaml:502](../k8s/templates/hub.yaml#L502) · [hub.ts:551](../server/src/hub.ts#L551) | Keep disposable index and scratch files on bounded `emptyDir`. Verify the accepted SFTP keys and pin them in both replicas' configuration. Preserve the old JSON file with the SQLite backup. |
| Shared inputs and user data | Node inventory, groups, brand and web assets, source credentials, bootstrap admin, projected Kubernetes identity and MCP material. Actual files live with their agents or remote sources. [hub.yaml:176](../k8s/templates/hub.yaml#L176) · [hub.yaml:316](../k8s/templates/hub.yaml#L316) · [hub.yaml:473](../k8s/templates/hub.yaml#L473) | Supply equivalent config and Secret references to both replicas. Use each pod's own projected identity. Keep file data on its current source. |

The chart sets the vault file path, which also selects sibling files by default.
Inventory the actual mounted files and effective feature flags before import. Disabled stores can have data from an older deployment.
Import vault, auth, disk history, jobs and Web Push. Record each absent source file in the import manifest.
[Chart storage path](../k8s/templates/hub.yaml#L223) · [Job storage defaults](../server/src/config.ts#L459) · [Auth, push and history defaults](../server/src/config.ts#L519)

## Postgres storage and migration

Add `FILEDECK_HUB_STORE=sqlite|postgres` and a matching chart value. Keep SQLite as the default.
In Postgres mode, refuse startup for missing credentials or incompatible schema. Runtime connection loss makes readiness fail until the database returns.
Use `filedeck` for both the database and login role on the shared CloudNativePG cluster `pg-shared` in namespace `databases`.
The platform script uses the tenant name as both `username` and `dbname` (`.cluster`, `scripts/db-tenant-add:116,187`).
Connect through the writable pooler Service with certificate verification.

Use only the Cloudwarden-backed variant of `scripts/db-tenant-add` to provision the tenant.
Create and store the generated database password through Cloudwarden (`secret_request`).
Deliver it to the cluster through an approved Kubernetes Secret reference.
Never print the password or write it to a plaintext legacy store. Keep credentials and connection URIs with passwords out of Git.

The primary normally runs on `hq`. CNPG promotes a standby if the primary fails. The platform job returns the primary to `hq` automatically when the home replica is ready and caught up.
The pooler reconnects clients after a switchover (`.cluster`, `infra/databases/README.md:26,67-89,415-416`).

> The default of 15 s made the switchover of 18 Nov 2026 19:51 UTC pause writes for 30.4 s, although CNPG switched in about 13 s.

The database README records this measurement (`.cluster`, `infra/databases/README.md:418`, revision `e1a1ebcf04943`).
The current pooler sets `server_login_retry` to 1 s (line 419).
Measure FileDeck recovery through the current pooler in the drain proof.

| Postgres tables | Keys and constraints |
| --- | --- |
| `vault_entries` | Keep the entry ID primary key. Use a unique expression index on `coalesce(owner, ''), node, scope, path`. Index `(node, fid)`. Store ciphertext as `bytea`. |
| `hub_identity`, `accounts`, `account_keys`, `sys_users`, `retired_accounts`, `hub_flags`, `source_grants`, `tailnet_links`, `sessions` | Preserve the stable hub ID, identity keys, links, grants and unique session hashes. Index session ownership and expiry. Preserve epoch and root expiry checks. |
| `auth_challenges`, `rate_limits`, `auth_changes` | Use unique challenge IDs and an atomic delete that returns the consumed row. Key limits by rule and subject. Use a monotonic change ID for durable revocation delivery. |
| `disk_cycle`, `disk_fs`, `disk_sample`, `disk_hour` | Keep the singleton cycle row. Keep filesystem IDs and the unique node, mountpoint and device key. Keep sample and hour compound keys, foreign keys and retention indexes. |
| `hub_jobs`, `push_vapid`, `push_subs`, `push_sent` | Keep job IDs and ownership fields, singleton VAPID keys, subscription endpoint keys and delivery keys. Index job lease expiry, session subscriptions and claim expiry. |
| `mcp_owners`, `schema_migrations` | Store expiring session-to-replica ownership and grant capacity. Record schema versions. Keep credentials and transport objects outside these rows. |

Keep millisecond times and disk byte counters as `bigint`. Preserve SQL nulls, boolean meanings and original text bytes.
Advance identity sequences beyond the largest imported ID. Use parameterised SQL and validate any conversion of 64-bit values at the API boundary.
Apply migrations with one controlled migrator. Use additive changes while adjacent versions share a database. Verify supported schema versions at startup.
Use transactions for vault updates, auth changes, root expiry and job claims. Assign each job claim an increasing fencing value.
Match the fencing value on every update. Wait for a confirmed checkpoint before resuming operations with external file side effects.
An ambiguous file operation needs reconciliation against the source and destination before any retry.
Use the durable auth change log to find missed changes after reconnect. Use notifications only to wake readers.
Push claims need an expiry and a sent record. A crash between external delivery and its confirmation can produce a duplicate.

For each due sample cycle, use `pg_try_advisory_xact_lock` with a reserved key on one checked-out Postgres connection.
Read the last cycle inside that transaction. The holder makes bounded agent calls, then writes raw points, rollups, retention and the cycle marker together.
A lock miss skips the run. Connection loss rolls back the cycle and releases the lock. A surviving replica can claim the next due cycle.
Keep the sampler on a dedicated connection budget. Stop it before the pod completes its drain.

Use SQLite's backup API for a WAL-consistent copy of each store.
Record row counts and SHA-256 per table in primary key order. Canonicalise types, nulls and binary bytes the same way on both sides.
Verify foreign keys, disk totals and VAPID identity.
Test vault decryption under the deployed key without logging plaintext. Keep the HKDF settings, row IDs and authenticated context.
Keep the original files, companions and final snapshots. Use an import ledger with checksums so an interrupted import can resume safely.

## Chart, probes and edge

- Set two replicas in Postgres mode. Require node affinity to the home hostnames `hq`, `hq0` and `hq1`.
- Require pod anti-affinity by `kubernetes.io/hostname` across all revisions of the hub. Set hostname topology spread with `maxSkew: 1` and `DoNotSchedule`.
- Set a PodDisruptionBudget with `minAvailable: 1`. Use RollingUpdate with `maxUnavailable: 0` and `maxSurge: 1`.
- Reserve capacity on the third home node for the surge. With two eligible nodes, a strict anti-affinity rollout waits without evicting a Ready hub.
- In Postgres mode omit the vault mount, claim template and required same-node affinity. Protect the former claim and PV from GitOps pruning before the change.
- Keep the SQLite install at one replica with its current PVC and rollout behaviour. Leave node agents as independent workloads, one per node.
- Use startup probes on the client listeners. Warm `/readyz` must render the shell and check the schema, the connection to the writable pooler and vault reads without writing data.
- Keep liveness on `/healthz` on the client listener. Use `/mcp/healthz` with the MCP listener enabled. Database failure must not trigger a liveness restart.
- On SIGTERM, fail readiness immediately and stop taking new work. Close reconnectable streams, stop the sampler, drain in-flight requests and release database resources.
- Use the kubelet grace period as a ceiling. Use no fixed sleep in the drain. Keep the private MCP listener in the same drain sequence.

[Current probes](../k8s/templates/hub.yaml#L277) · [Current drain](../server/src/main.ts#L70) · [Readiness and streams](../server/src/hub-ready.ts#L1)

Extend the route's Envoy Gateway `BackendTrafficPolicy` with cookie consistent hash and active HTTP health checks on `/readyz`.
Use a host-only, Secure, HttpOnly affinity cookie if the installed policy supports those attributes. Verify the emitted cookie and health check in rendered Envoy config.
Use a distinct cookie from the sign-in cookie. Verify the browser obtains it before starting a compare and sends it on follow-up calls.
Check both endpoints from each edge. Exclude a failed endpoint and keep the panic threshold at zero.
Preserve the platform retries for connection failure and refused streams. Test that a retry can select the other Ready endpoint.
Retry only failures known to occur before the request reaches the hub. Never replay an ambiguous mutation or a response with a started body.
Keep current streaming timeouts. A broken stream reconnects through the client protocol.
[Current route policy](../k8s/templates/httproute.yaml#L33)

MCP uses a separate internal HTTPS port. The edge HTTPRoute serves only the web port. Direct MCP clients send `Mcp-Session-Id`.
A hash of a newly generated session ID cannot guarantee selection of its original owner. Use an internal, TLS-protected session dispatcher.
Register the owner before returning the ID. Route later requests to that owner and verify the request's grant at the destination. Use an atomic per-grant capacity check when reserving sessions.
Use the current peer restrictions and certificate trust. Preserve the Service name and keep MCP off the edge route.
Clean stale owner rows on drain or expiry. Return the existing session-not-found response when the owner disappears.
The owner accepts that losing a replica ends its local compare and MCP sessions. Clients restart compare sessions and reinitialise and resubscribe to MCP.
[Service ports](../k8s/templates/hub.yaml#L544) · [MCP session lookup](../server/src/mcp/server.ts#L582)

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

1. Rehearse the cutover and reverse export in staging. Verify capacity and backups. Time the final import and checks with production-sized data.
2. Provision the tenant and schema. Start the Postgres hubs on other home nodes in read-only mode for warm checks. Keep production traffic on SQLite.
3. Start a read-only window of at most 5 minutes. The SQLite hub continues to serve reads. Return HTTP 503 with a `Retry-After` header for writes.
   Wait for in-flight writes to finish. Pause background writes and write-on-read updates, including session touches, until cutover or abort.
4. Take final WAL-consistent snapshots with SQLite's backup API. Include `vault.sqlite`, `auth.sqlite`, `disk-history.sqlite`, `jobs.sqlite` and `push.sqlite`.
5. Import the snapshots. Compare row counts and SHA-256 per table in primary key order. Test vault decryption under the deployed key without logging plaintext.
6. If checks fail or the window cannot finish in 5 minutes, abort. Reserve time to restore SQLite routing and writes before the limit.
7. Switch the Service to the Ready Postgres hubs. Publish the home DNS records. Verify that reads reach Postgres, then drain the SQLite hub. Enable Postgres writes before the window ends.
8. Verify two Ready pods on distinct home nodes. Verify a signed-in read and a disposable write through the Service.

Keep read-only mode in effect across pod restarts during the window. Allow only one backend to accept production writes at a time.

### Rollback

Keep the SQLite claim, snapshots and key for 7 days after cutover.
If Postgres accepted no writes, switch the Service and DNS to the Ready SQLite hub and resume SQLite writes.
If Postgres accepted writes, stop its writes and let in-flight writes finish. Serve reads from Postgres during the checked reverse export.
Export all five stores into SQLite. Apply deletions and verify row counts, table checksums and vault decryption before the switch.
If Postgres is unavailable, recover it before the reverse export. Switch the Service and DNS to SQLite only after verification, then resume SQLite writes.

### Drain proof

1. Drain one hub node. Verify client reads through the surviving edge. Verify replacement readiness and refresh DNS. Repeat for the other hub node.
2. Remove reachability to one home edge in a separate drill. Test each supported client with warm and cold DNS caches.
3. Measure from edge loss to the client's first HTTP 200 through another A record. Record the address and any failed requests.
4. Drill a Postgres primary change through the pooler. Measure FileDeck recovery from switchover start to the first successful read and write.
5. Record which node becomes primary. Verify automatic failback to `hq`. Record replication lag and compare durable writes and disk cycles on both hubs.
6. Record probe results, session and job continuity, disk sample gaps and the final DNS set.

## Test plan

- Keep the existing SQLite tests. Test fresh and older schemas, WAL snapshots, absent stores, importer restart, repeat import and reverse export.
- Start two real hub child processes against one Postgres 17 CI service on `ubuntu-latest`. Start an independent test agent on loopback.
- Use the official `docker.io/library/postgres:17-bookworm` service image. Pin its verified multi-platform digest, `sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7`.
- Use runner-local credentials and a readiness check. Add a diff-selected contract job to the existing aggregate CI gate. Use no production database.
- Write on hub A and read on hub B. Cover vault, auth, existing cookies, job views, Web Push and history.
- Race conflicting writes and job claims. Verify global rate limits, one-time challenges and cross-hub logout and root revocation.
- Start both disk samplers. Pause or kill the lock holder during a cycle and prove one committed cycle with survivor takeover.
- Kill the owner of a compare, stream and MCP session. Verify compare restart, stream resume or refresh, and MCP reinitialisation.
- Exercise SIGTERM during a transfer. Verify readiness withdrawal, a new request on the other hub and completion of the in-flight transfer.
- Render both chart modes. Test scheduling, service endpoints, probe paths, PDB, retained SQLite objects and the absence of persistent hub mounts in Postgres mode.
- Verify two edge endpoints and cookie routing in staging. Test no duplicate mutation during retry and no access from a disallowed source.
- Rehearse the read-only cutover and reverse export under load. Record the two-second probe results, write pause and checksum evidence.
- Run the drain proof in staging before production cutover.

[Contract harness](contract-tests.md) · [CI job and aggregate](../.github/workflows/ci.yml#L359)

## Work split

Use one PR per item. Agree on the store interfaces and schema before the store PRs integrate.
The file list includes proposed new paths.

| Item | Files | Dependency |
| --- | --- | --- |
| 1. Store interface, Postgres schema and migrator | `server/src/hub-store/`, `server/src/config.ts`, `server/src/hub.ts` (store selection), `server/src/readonly.ts`, `server/package.json`, `package-lock.json` | None. Define backend selection and the read-only guard for cutover. |
| 2. Vault store | `server/src/vault.ts`, `server/src/vault-proxy.ts`, `server/test/vault.test.ts` | Item 1 store contract and vault schema. |
| 3. Auth store (accounts, sessions, challenges and rate limits) | `server/src/auth/`, `server/test/auth-*.test.ts` | Item 1 store contract and auth schema. |
| 4. Disk history store and advisory-lock sampler | `server/src/disk-history.ts`, `server/src/hub.ts` (sampler start and stop), `server/test/disk-history.test.ts` | Item 1 store contract and history schema. |
| 5. Jobs and push stores | `server/src/job-store.ts`, `server/src/ops-queue.ts`, `server/src/push/`, `server/test/job-store.test.ts`, `server/test/push-*.test.ts` | Item 1 store contract and job and push schemas. |
| 6. Chart replicas, anti-affinity, PDB, probes and no PVC in Postgres mode | `k8s/values.yaml`, `k8s/templates/hub.yaml`, `k8s/templates/hub-pdb.yaml`, `k8s/templates/vault-pvc.yaml`, `scripts/check-chart-render.sh` | Item 1 configuration contract. Coordinates probe and drain behaviour with item 7. |
| 7. Gateway cookie policy and drain | `k8s/templates/httproute.yaml`, `k8s/templates/hub-mcp-networkpolicy.yaml`, `server/src/main.ts`, `server/src/hub-ready.ts`, `server/src/mcp/server.ts`, `server/test/shutdown-drain.test.ts`, `server/test/mcp-drain.test.ts` | Existing gateway policy and item 1 schema for MCP ownership. Verify with item 6 chart. |
| 8. Import and reverse-export tool with checksums | `server/src/hub-store-transfer.ts`, `server/test/hub-store-transfer.test.ts` | Item 1 schema and the store mappings from items 2 to 5. Start with SQLite fixtures. |
| 9. CI two-hub contract job | `.github/workflows/ci.yml`, `server/test/contract/hub-ha.test.ts`, `docs/contract-tests.md` | Item 1 configuration contract to start. Verify both hubs with items 2 to 5 and 7. |
| 10. Cutover and drain-proof runbook | `docs/hub-ha-runbook.md` | This design to draft. Verify commands and the rehearsal with items 6 to 9 and 11. |
| 11. Cloudwarden-backed `db-tenant-add` variant | `.cluster` files `scripts/db-tenant-add-cloudwarden`, `infra/databases/README.md` | No FileDeck PR dependency. Submit a small separate `.cluster` PR for orchestrator review. |

## Risks

- A hard failure can interrupt a file operation on its source. Verify reconciliation and retry in the acceptance test.
- Add per-replica readiness, route health, database reconnects, sampler gaps and job ownership metrics. Update or retire SQLite writer alerts during the rollout.

## Open questions

- Does the installed Envoy Gateway policy support all required affinity cookie attributes?
- Which supported clients need a change to retry another A record after an edge fails?
- Which SFTP host keys from the SQLite hub must the Postgres hubs pin?
