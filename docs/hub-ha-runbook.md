# FileDeck hub HA cutover and drain proof

Use this procedure with the [approved HA design](hub-ha.md). Item numbers refer to its [work split](hub-ha.md#work-split).
Before production, replace each entry marked **to be built by item N** with the command from the landed change.
Run the full procedure in staging with production-sized data. Record the duration of each step in both directions.

## Who does what

| Work | FileDeck coordinator | Orchestrator | Owner |
| --- | --- | --- | --- |
| Prepare | Verify FileDeck revisions, fixtures, transfer tools and rehearsal evidence. | Verify database quorum, tenant, gateway policy, DNS and node capacity. | Approve the production window and the plan for shared node drains. |
| Cut over | Run the client probes, record fences and verify the transfer. | Sync the approved GitOps revisions, change routing and DNS, and drain the old hub. | Decide whether to proceed at the flip checkpoint. |
| Prove | Check existing sessions, durable state, request logs and job continuity. | Drain one node at a time. Record Argo, pod, gateway and database events. | Decide whether to continue after a failed proof. |
| Recover | Verify the active writer, reverse export and session continuity. | Restore the confirmed route and DNS. Keep the inactive backend fenced. | Authorise rollback and close the seven-day retention window. |

## Stop and ask

- Stop on any non-zero count of unexpected client probe failures, including a timeout or a lost session.
- Stop on a vault decryption failure or any checksum or manifest mismatch.
- Stop if a fence, write sequence, routing result or database promotion cannot be verified.
- Preserve the evidence and notify the orchestrator and owner. If the active writer is uncertain, keep both writers fenced.
- For a confirmed pre-flip abort, follow step 10. After Postgres accepts writes, use steps 12 to 16.

## Prepare the probe before step 1

Set the home node variables in drain order. Set `HOME_C` to the usual database primary node.
Use a trusted tailnet client outside the cluster. Use Bash and a private directory with mode 0700.
Substitute the values below. Use approved kubeconfig contexts on the operator workstation and verify the context before each change.
Keep the cookie file outside the evidence directory. Use the same valid, non-admin sign-in cookie throughout each proof.
Use a small, fixed file readable by that account. Place it on a source that stays available during all three drains.

```bash
umask 077
export HOME_A='<first-home-node>'
export HOME_B='<second-home-node>'
export HOME_C='<database-primary-home-node>'
export EVIDENCE='<private-evidence-directory>'
export HOST='<filedeck-host>'
export PROBE_COOKIE='<protected-Netscape-cookie-file>'
export PROBE_ACCOUNT='<fixture-account>'
export PROBE_PATH='/api/nodes/<fixture-node>/api/fs/read?path=<encoded-absolute-fixture-path>'
export PROBE_FIXTURE='<local-copy-of-fixture>'
export PROBE_TIMEOUT=1.5
export PROBE_PERIOD=$PROBE_TIMEOUT
export PROBE_ALLOWANCE_MS=500
mkdir -p -m 700 "$EVIDENCE"
printf '%s\n' '<currently-advertised-IPv4>' > "$EVIDENCE/edges"
```

Use one IPv4 address per line in `edges`. Use a fresh evidence directory for each proof.
Start the loop in a dedicated terminal. Keep it active until the last checkpoint for that proof.
Each cycle starts four checks against each target.
The version, session and stored-file checks use the fixture cookie. The readiness check is unauthenticated.
Start the next cycle after `PROBE_PERIOD` seconds or when all checks finish, whichever is later.
Use `PROBE_TIMEOUT` seconds for each request and disable retries.
The period plus `PROBE_ALLOWANCE_MS` gives a maximum request-start gap of 2 s.
Use GNU `date` for UTC epoch milliseconds. Use `flock` to protect the log and GNU `awk` to check it.
When DNS changes, replace the address file with `mv` from the same directory. Add new addresses before publication.
Keep the old addresses in the file until the previous TTL expires. Keep the normal hostname probe active throughout.

```bash
probe() (
  endpoint=$1
  edge=$2
  body=$(mktemp "$EVIDENCE/probe-body.XXXXXX") || exit 1
  trap 'rm -f -- "$body"' EXIT
  target=()
  if [[ $edge != dns ]]; then
    target=(--resolve "$HOST:443:$edge")
  fi
  cookie=()
  if [[ $endpoint != ready ]]; then
    cookie=(--cookie "$PROBE_COOKIE")
  fi
  case $endpoint in
    info) path=/api/info ;;
    ready) path=/readyz ;;
    session) path=/api/auth/me ;;
    stored) path=$PROBE_PATH ;;
  esac
  started=$(date -u +%s%3N) || exit 1
  result=$(curl --silent --noproxy '*' --retry 0 --max-time "$PROBE_TIMEOUT" \
    "${target[@]}" "${cookie[@]}" --output "$body" \
    --write-out '%{remote_ip}\t%{time_total}\t%{http_code}' "https://$HOST$path")
  rc=$?
  detail=-
  verdict=FAIL
  if [[ $rc == 0 && $result == *$'\t200' ]]; then
    case $endpoint in
      info)
        detail=$(jq -er '.version | strings | select(test("^[0-9A-Za-z.+-]+$"))' "$body" 2>/dev/null) &&
          verdict=PASS
        ;;
      ready)
        case $(cat "$body") in
          ready) detail=ready; verdict=PASS ;;
          'not ready') detail='not ready' ;;
          *) detail='unexpected body' ;;
        esac
        ;;
      session)
        jq -e --arg account "$PROBE_ACCOUNT" '.auth == true and .name == $account' \
          "$body" >/dev/null 2>&1 && verdict=PASS
        ;;
      stored)
        cmp -s "$PROBE_FIXTURE" "$body" && verdict=PASS
        ;;
    esac
  elif [[ $endpoint == ready && $(cat "$body") == 'not ready' ]]; then
    detail='not ready'
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$started" "$edge" "$endpoint" "$result" "$rc" "$verdict" "$detail"
)

(
  (set -o noclobber; : > "$EVIDENCE/probe.tsv") || exit 1
  cycle=0
  while :; do
    mapfile -t edges < "$EVIDENCE/edges" || exit 1
    ((cycle += 1))
    {
      flock -x 9 || exit 1
      cycle_time=$(date -u +%s%3N) || exit 1
      sleep "$PROBE_PERIOD" 9>&- &
      timer=$!
      probe_pids=()
      printf 'C\t%s\t%s' "$cycle" "$cycle_time"
      printf '\t%s' dns "${edges[@]}"
      printf '\n'
      for edge in dns "${edges[@]}"; do
        for endpoint in info ready session stored; do
          (
            row=$(probe "$endpoint" "$edge") || exit 1
            printf 'R\t%s\t%s\n' "$cycle" "$row"
          ) &
          probe_pids+=("$!")
        done
      done
      for pid in "${probe_pids[@]}"; do
        wait "$pid" || exit 1
      done
      cycle_end=$(date -u +%s%3N) || exit 1
      printf 'E\t%s\t%s\n' "$cycle" "$cycle_end"
    } 9>>"$EVIDENCE/probe.lock" >> "$EVIDENCE/probe.tsv" || exit 1
    wait "$timer" || exit 1
  done
)
```

Each `C` row records the cycle ID, UTC epoch milliseconds and expected targets from the address file.
Each `R` row records the cycle ID, request start in UTC epoch milliseconds, target, check, remote IP, latency, HTTP status, curl exit, verdict and detail.
Each `E` row records the cycle ID and completion time in UTC epoch milliseconds.
The detail gives the version or readiness answer. The log contains no cookie, identity response or stored file contents.
Use `tail -F "$EVIDENCE/probe.tsv"` to watch the results. Use step 21 to verify coverage.
Keep one instance of the probe running through all three planned drains.
Keep the DNS record history to verify the independent target schedule. Keep edge and request logs to detect failures between samples.
See the [hub probes](../server/src/hub.ts), [session check](../server/src/auth/routes.ts) and [file read](../server/src/agent-routes.ts).

## Cutover

1. **Verify the database and tenant.** Set `NS`, `DB_NS`, `POOLER`, `DB_CA`, `RUNTIME_ROLE` and `MIGRATOR_ROLE` for the target.
   Set `PGPASSFILE` to the mounted password file for the selected login. Use mode 0600.
   Use different mounted Secret references for the runtime and migrator logins.

   The tenant command is **to be built by item 11**. Run this form from the platform repository once item 11 lands.

   ```bash
   scripts/db-tenant-add filedeck "$NS" --app-secret-out '<sealed-runtime-secret-path>' \
     --cloudwarden --split-owner
   ```

   Apply the reviewed tenant and sealed Secret through GitOps. Check the cluster specification and the effective settings.

   ```bash
   kubectl -n "$DB_NS" get clusters.postgresql.cnpg.io pg-shared \
     -o jsonpath='{.spec.instances}{"\n"}{.spec.postgresql.synchronous}{"\n"}{.status.currentPrimary}{"\n"}'

   export PGHOST="$POOLER" PGPORT=5432 PGDATABASE=filedeck PGUSER="$RUNTIME_ROLE"
   export PGSSLMODE=verify-full PGSSLROOTCERT="$DB_CA"

   psql -X -v ON_ERROR_STOP=1 -v migrator="$MIGRATOR_ROLE" <<'SQL'
   SHOW synchronous_commit;
   SHOW synchronous_standby_names;
   SELECT current_user, pg_is_in_recovery();
   SELECT datdba::regrole AS database_owner
     FROM pg_database WHERE datname = current_database();
   SELECT rolsuper, rolcreaterole, rolcreatedb,
          pg_has_role(current_user, :'migrator', 'MEMBER') AS is_migrator,
          has_database_privilege(current_user, current_database(), 'CREATE') AS can_create_schema,
          has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_in_schema
     FROM pg_roles WHERE rolname = current_user;
   SQL
   ```

   As the platform diagnostic role, run the SQL below on the primary using its existing secure connection.
   Check the runtime transaction path for unsafe overrides. A session default alone cannot prove the transaction setting.

   ```sql
   SELECT application_name, state, sync_state, flush_lsn, replay_lsn
   FROM pg_stat_replication ORDER BY application_name;
   ```

   **Checkpoint.** Verify 3 instances, `any`, `number: 1`, `dataDurability: required` and `failoverQuorum: true`.
   Verify `ANY 1` lists both standbys and both are streaming members in state `quorum`.
   Verify `synchronous_commit` is `on` or `remote_apply` for auth transactions.
   Verify the pooler validates the CA and hostname with `verify-full`.
   Verify the pooler uses session pooling (`pool_mode = session`). A transaction pooler can leak the disk sampler session lock to a pooled server connection, and the other hub then cannot sample.
   In staging, configure a deployed hub with a wrong CA and verify it rejects the connection.
   Repeat with a trusted CA and a wrong pooler hostname. Verify the hub stays unready in both cases.
   Inspect hub errors and traces for both failures. Verify they redact connection strings.
   Verify the migrator owns the database. Verify the runtime login has only the required connection, schema, table and sequence privileges.

2. **Verify the deployment preconditions.** Use these checks with the reviewed resource names.
   Set `ARGO_NS`, `APP`, `SERVICE`, `ROUTE`, `OLD_DEPLOY`, `NEW_DEPLOY`, `SQLITE_CLAIM` and `NEW_SELECTOR`.

   ```bash
   kubectl config current-context
   kubectl -n "$NS" get networkpolicy,httproute,pdb
   kubectl -n "$NS" get pvc "$SQLITE_CLAIM" -o wide
   kubectl -n "$NS" get httproute "$ROUTE" -o yaml
   kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o wide
   kubectl -n "$ARGO_NS" get applications.argoproj.io "$APP" \
     -o jsonpath='{.status.sync.revision}{"\n"}{.status.operationState.phase}{"\n"}'
   ```

   Check the approved web access prerequisite with the orchestrator.
   Record the status of platform PR 4904 and board row 295, which tracks its replacement.
   Require the web NetworkPolicy in the deployed chart and proof that only authorised gateway peers reach the web port.
   Verify the authorised edge path and denial from an ordinary pod to the Service and each hub.
   Verify trusted hops and header replacement. Keep tailnet sign-in disabled until the approved identity proxy is available.
   Set `vault.persistence.protectFromPruning` to `true` in the approved SQLite sync before cutover.
   Verify the live SQLite claim and its bound PV before you proceed.

   ```bash
   sqlite_pv=$(kubectl -n "$NS" get pvc "$SQLITE_CLAIM" -o jsonpath='{.spec.volumeName}') &&
     test -n "$sqlite_pv" &&
     kubectl get pv "$sqlite_pv" -o jsonpath='{.spec.persistentVolumeReclaimPolicy}{"\n"}' &&
     kubectl -n "$NS" get pvc "$SQLITE_CLAIM" \
       -o jsonpath='{.metadata.annotations.argocd\.argoproj\.io/sync-options}{"\n"}'
   ```

   Require `Retain` on the first line and `Prune=false,Delete=false` on the second line.
   Stop the cutover if either value differs or the claim has no bound volume.
   Record the current Service revision and exact DNS records for rollback.
   Capture the Argo hook status from step 17 after each sync, including the cutover syncs.
   Inventory all configured store paths, existing companion files and feature flags. Preserve the accepted SFTP host keys.
   Run the controlled migrator before warming either hub. Its invocation is **to be built by item 1**.
   Set `EXPECTED_SCHEMA_VERSION` to the version required by the deployed hub revision.
   The version query is **to be built by item 1**. Use this form if item 1 defines a numeric `version` column.

   ```bash
   actual_schema_version=$(psql -XAt -v ON_ERROR_STOP=1 \
     -c 'SELECT max(version) FROM schema_migrations;') &&
     test -n "$EXPECTED_SCHEMA_VERSION" &&
     test "$actual_schema_version" = "$EXPECTED_SCHEMA_VERSION"
   ```

   Require the following staging evidence from the harness **to be built by item 9**.

   - Pause proof verification during a password change, key removal, tailnet unlink, deletion and recreation in separate tests.
     Resume each proof and verify it cannot issue a session.
     Verify both hubs reject new protected work as soon as the primary commits the revocation.
   - In separate tests, race a session touch against deletion and against expiry on each hub.
     After each race, verify that the primary reports the session as invalid.
     Verify that both hubs reject protected requests with that session.
   - Overlap auth transactions and record their commit order. Verify each transaction commits its mutation and event together.
     Verify that change IDs increase in commit order. Verify that each hub delivers the events in that order.
     Drop a notification and restart each reader at a different cursor. Verify each hub resumes from its own durable cursor.
     Replay an event and verify cancellation is idempotent. Verify later valid work stays active.
   - Measure stream and transfer closure on both hubs from revocation commit. Require closure within 5 seconds.
     Repeat with a disconnected reader. Verify its local deadline closes affected streams and transfers within 5 seconds.
   - Start concurrent root switches for one account on both hubs. Confirm the durable allocator gives them distinct IDs.
     Verify the revocation event identifies the ended switch. Verify that ID cannot authorise privileged calls.
     Repeat with clear, logout, expiry and restart. Verify the primary checks session, epoch, administrator membership, switch ID and deadline.
   - Start MCP on one hub and send a follow-up through the other. Verify both workloads authenticate.
     Verify the server issues the session ID and reserves grant capacity atomically.
     Verify the expiring lease records the current grant fingerprint and owner pod UID.
     Verify forwarding resolves that UID to a verified FileDeck hub on the fixed MCP port and binds the peer identity.
     Reject unauthenticated peers, caller destinations, redirects and extra hops.
     Verify the owner rejects an invalid bearer, changed fingerprint, expired lease, wrong owner UID or missing local session.

   **Checkpoint.** Fail if event IDs or delivery on either hub differ from commit order.
   Fail if a touch race leaves a valid session or either hub accepts it after the race.
   Confirm staging proof for both directions, including restart and unknown-flip cases.
   Confirm the schema version matches the deployed hub revision and the old hub still serves all client traffic.
   Confirm both chart modes, capacity on the third node, retained storage and the approved network access path.

3. **Warm two Postgres hubs in read-only mode.** Use the warm chart values **to be built by items 1 and 6**.
   Sync the reviewed GitOps revision with separate selectors for the old and warm hubs.
   Keep the production Service on SQLite. Use the authorised staging or warm route to check the Postgres hubs.

   ```bash
   kubectl -n "$NS" rollout status "deployment/$NEW_DEPLOY" --timeout=120s
   kubectl -n "$NS" get pods -l "$NEW_SELECTOR" -o wide
   kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
   ```

   Before the fence in step 4, rehearse browser affinity on the staging hostname with two Ready hubs.
   Open a fresh browser profile. Enable Preserve log in the Network panel, then open the staging hostname.
   Sign in with the staging fixture account. Before starting a compare, verify that a response sets the affinity cookie.
   Start a compare on the staging fixtures. Inspect the start request and its follow-up calls in the Network panel.
   Verify that the browser sends the affinity cookie on each call. Match the upstream addresses to the same Ready pod.
   Save this browser evidence with the staging cutover record.

   - Cookie name and header attributes, including whether `Domain` is present.
   - Status codes and upstream pod IDs for the compare start and each follow-up request.
   - Confirmation that the browser sends the affinity cookie on each compare request.

   Keep cookie values out of the evidence.

   **Checkpoint.** Verify two Ready hubs on distinct home nodes. Verify schema, pooler and vault read checks.
   Confirm no production writes or background writers on Postgres, including after a restart.
   Confirm the old SQLite hub remains the only production endpoint.

4. **Start the five-minute read-only window.** Write the UTC start, deadline and earlier abort decision time in the cutover record.
   Set the abort decision time from rehearsal. Reserve enough time to restore SQLite routing and writes within five minutes.
   Set the durable SQLite fence and stop new auth proofs. The fence and status invocations are **to be built by items 1 and 3**.
   Drain active write transactions and proofs. Convert all remaining SQLite connections to read-only.

   **Checkpoint.** Verify reads continue and writes return 503 with `Retry-After`.
   Confirm the fence covers restart, bootstrap, vault handover, session touches and expiry, and system-account epoch creation.
   Confirm it covers vault purges, the sampler, jobs, Web Push and maintenance.
   Confirm the old hub reports no active write transactions. Record the final SQLite write sequence.
   Keep the sequence or write ledger for every SQLite writer through the confirmed abort or reverse cutover.
   In staging, exercise reads and attempt writes during the fence. Verify the hub rejects writes without placing them in a queue.
   Verify neither reads nor rejected writes cause a deferred write after release.
   If a check fails or time is insufficient, stop before the flip and follow step 10.

5. **Capture the final WAL-consistent snapshot.** In the approved snapshot environment, mount the fenced databases and WAL companions together.
   Set `SNAPSHOT` to a new private directory. Set the five source variables to the inventoried absolute paths.
   Use the SQLite CLI backup API through `.backup`. Use a destination directory without whitespace or shell metacharacters.

   ```bash
   (
     set -euo pipefail
     umask 077
     mkdir -m 700 "$SNAPSHOT"
     cd "$SNAPSHOT"
     : > present.txt
     : > absent.txt
     for pair in "vault.sqlite=$VAULT_DB" "auth.sqlite=$AUTH_DB" \
                 "disk-history.sqlite=$HISTORY_DB" "jobs.sqlite=$JOBS_DB" "push.sqlite=$PUSH_DB"; do
       name=${pair%%=*}
       source=${pair#*=}
       if [[ ! -f $source ]]; then
         printf '%s\n' "$name" >> absent.txt
         continue
       fi
       sqlite3 -batch -bail -readonly "$source" ".backup $name"
       test "$(sqlite3 -batch -bail -readonly "$name" 'PRAGMA integrity_check;')" = ok
       printf '%s\n' "$name" >> present.txt
     done
     test -s vault.sqlite
     mapfile -t files < present.txt
     sha256sum present.txt absent.txt "${files[@]}" > SHA256SUMS
     sha256sum -c SHA256SUMS
   )
   ```

   **Checkpoint.** Match each absent file to the inventory. An unexpected missing file stops the cutover.
   Confirm the final write sequence stays unchanged. Keep the original files, companions, snapshots and SFTP key file.

6. **Import and verify the snapshot.** The import, ledger, manifest comparison and decryption commands are **to be built by item 8**.
   Check the snapshot before import with `(cd "$SNAPSHOT" && sha256sum -c SHA256SUMS)`.
   Run the controlled import with both production writers fenced. Use the final write sequence as the source boundary.
   Compare canonical checksums and counts for each store. Compare every vault row ID, metadata field and ciphertext against the source manifest.
   Verify every vault row decrypts in memory under the deployed key. Retain only counts, checksums and sanitised errors.

   The tool is `server/src/hub-store-transfer.ts` (`npm run transfer:hub`). Its exit codes are 0 verified, 1 mismatch or conflict, 2 usage, fence or connection error.
   Run `import --dry-run` first. It exits with code 1 if the target holds a conflicting or unexpected row, and with code 0 only if nothing blocks the import.
   A hub can be fenced late, or the fence can open again, after the tool starts. The tool checks the fence before it records each table in the ledger,
   and again after the last table. If the fence is not closed or a database file, `-wal` or `-journal` file changed, it exits with code 2 and prints
   "The SQLite fence or a source file changed during the import". It ignores `-shm`.
   Rows already inserted stay in Postgres, and the ledger lists the finished tables. Do not flip. Publish the fence again and run the drain check.
   If no source file changed, run `import` again with the same manifest and ledger. A repeat run skips the finished tables and checks every row.
   If a source file changed, the same manifest stops the run with "source differs from the manifest" (exit code 1). A new manifest alone also fails,
   because the rows of the old snapshot show as conflicts. Reset the target schema first, then take a new manifest, use a new ledger, and run `import` again.
   For `export`, the tool reads each store file again after it moves it into place, and the manifest after it writes it. A mismatch deletes the new files and exits with code 1.
   If the file system has no hard links, the tool copies the file, syncs it, and renames it. It never replaces a file that exists.

   Transfer the unexpired challenges, counter windows, reservations, streaks and block deadlines.
   If the state is unavailable, discard outstanding challenges. Deny new sign-in, challenge and root proofs for 16 minutes.
   Measure the hold from the last possible reservation. Persist the deadline and continue serving valid sessions.

   Require the following staging evidence from the harness **to be built by item 9**.

   - Submit a bad signature and try the same challenge on the other hub. Verify it was consumed before signature verification.
     Repeat for sign-in and root proofs. Race two consumers and verify only one can consume the challenge.
   - Split attempts across both hubs. Verify they share the configured limits and active blocks.
     Verify the 60-second challenge lifetime, five outstanding challenges per address and name pair, and 10,000 overall.
     Verify the limit of 20 challenge requests per address per minute and the 15-minute maximum block.
   - Race name and address reservations across hubs. Verify both reserve atomically before verification and neither reserves if either limit rejects.
     Verify the configured name and address limits and the caps on tracked keys.
     Verify IPv6 /64 grouping and separate key families for typed and tailnet names.
     Verify success clears the name and refunds only that attempt's address reservation. Verify concurrent failures retain their reservations.
   - Rehearse transfer in both directions with live challenges, counters, reservations, streaks and active blocks.
     Verify the destination enforces the transferred state and deadlines after restart.
     If a direction uses the hold, verify the destination discards outstanding challenges and persists the deadline across restart.
     Verify it denies new sign-in, challenge and root proofs for the full hold and continues to accept valid sessions.

   **Checkpoint.** Require matching checksums and manifests, zero vault failures and a complete import ledger.
   Verify the auth limits or the durable hold on both hubs. Verify the final sequence still matches.
   Before requesting the flip, confirm that the remaining time covers the flip and drain from rehearsal.

7. **Flip the Service and DNS.** Use the approved GitOps revision for the Service selector change.
   The selector and transition controls are **to be built by items 1 and 6**. Keep both production writers fenced.
   Check the HTTPRoute and EndpointSlices with the commands in step 2.
   Require only Ready Postgres endpoints and accepted route references. Use the backend identity from the durable cutover record.
   Verify the Envoy policy uses active `/readyz` checks and excludes an unhealthy endpoint. See [gateway requirements](hub-ha.md#chart-probes-and-edge).

   Rehearse affinity through the staging gateway with two Ready hubs and the same staging hostname for all three requests.
   Send a request to `/readyz` with an empty cookie jar. Require HTTP 200 and the affinity `Set-Cookie` header.
   Verify the configured cookie name. The chart default is `__Host-filedeck-affinity`.
   Verify `Secure`, `HttpOnly`, `Path=/` and `SameSite=Lax`. Verify that the header has no `Domain` attribute.
   Send a second request on a new connection with the affinity cookie from the first response. Require HTTP 200.
   Send a third request without cookies. Require HTTP 200 from either Ready hub.
   Use a distinct query parameter value on each request to identify it in the gateway access logs.
   Match the upstream addresses of the first two requests to the same Ready pod in the EndpointSlices.
   Record status codes and pod names. Keep cookie values out of the evidence.

   Review the browser affinity evidence from step 3.
   Confirm the cookie attributes and that the compare start and all follow-up requests reached the same Ready pod.

   Set `ZONE` and `AUTH_NS` to the DNS zone and one of its authoritative nameservers.
   Record the exact host records with `cf dns records list --zone "$ZONE" --name "$HOST"`.
   For each Ready home node, set `EDGE_IP` to its Tailscale IPv4. Create a missing record or edit the record by its verified ID.

   ```bash
   body=$(jq -nc --arg host "$HOST" --arg ip "$EDGE_IP" \
     '{type:"A",name:$host,content:$ip,ttl:60,proxied:false}')
   cf dns records create --zone "$ZONE" --body "$body"           # Missing record
   cf dns records edit "$RECORD_ID" --zone "$ZONE" --body "$body" # Existing record
   cf dns records delete "$STALE_ID" --zone "$ZONE"               # Obsolete host record
   dig @"$AUTH_NS" "$HOST" A +noall +answer
   dig "$HOST" A +noall +answer
   ```

   Run only the applicable create or edit command. Add destinations before removing obsolete records.
   Verify the name and address of each obsolete record before deletion. Keep the wildcard unchanged.

   **Checkpoint.** Verify one DNS-only A record per Ready home node at TTL 60. Verify TLS, SNI and access from each advertised address.
   Confirm normal hostname and pinned edge probes reach the Postgres Service without losing the original session.
   If the routing result is unknown, keep both fences active and reconcile the durable record against the live route.

8. **Drain the SQLite hub.** Sync the approved revision that removes the old pod from service and lets it exit on SIGTERM.
   The Postgres transition controls are **to be built by items 6 and 7**. Retain the old claim and snapshots.
   Use `kubectl -n "$NS" get pods -o wide` and the EndpointSlice check in step 2.

   **Checkpoint.** Verify the old hub withdrew readiness and finished admitted work before exit.
   Verify zero client read failures and zero SQLite writes since the final sequence. Confirm the durable flip.

9. **Enable Postgres production writes.** Record Postgres as the active writer before releasing its fence.
   The confirmed flip and release invocations are **to be built by item 1**.
   Verify a disposable write and read through the Service. Set `FIXTURE_NODE` to the fixture source.
   Set `TEST_PATH` to a new percent-encoded path there.

   ```bash
   fixture_url="https://$HOST/api/nodes/$FIXTURE_NODE/api/fs"
   curl --fail-with-body --silent --show-error --cookie "$PROBE_COOKIE" \
     --request PUT --data-binary @"$PROBE_FIXTURE" "$fixture_url/write?path=$TEST_PATH&create=1"
   curl --fail-with-body --silent --show-error --cookie "$PROBE_COOKIE" \
     "$fixture_url/read?path=$TEST_PATH" | cmp - "$PROBE_FIXTURE"
   ```

   Use a fixture account with write access for this test. Have the coordinator reconcile the test file before any retry.
   Verify a disposable hub-store mutation through the harness **to be built by item 9**.

   **Checkpoint.** Confirm the first Postgres write, original signed-in read and two Ready hubs.
   Measure the write pause from the start in step 4 to the first verified Postgres write.
   Record the end time and duration. Start the seven-day rollback window at the confirmed flip.
   Keep SQLite fenced. Fail the checkpoint if the pause exceeds five minutes.
   If the active writer is uncertain, keep both writers fenced.

10. **Abort before the flip if required.** Confirm that SQLite still owns the cutover record and Postgres accepted no production writes.
    Restore the recorded SQLite Service selector and DNS if either changed. Apply the auth transfer or hold in step 6 if needed.
    The durable abort and fence release invocations are **to be built by item 1**.
    If the flip result is unknown, reconcile the record, route and write ledgers before releasing either fence.
    The five-minute deadline never authorises a fence release.

    **Checkpoint before release.** Confirm the old route and the durable abort record.
    Use the SQLite sequence or write ledger to prove zero writes from the final sequence through the confirmed abort.
    Confirm no deferred writes from the window can run after release. Reject release if the proof fails.
    Release the SQLite fence. Keep Postgres fenced.

    Verify the original session and a disposable write through the confirmed SQLite writer. Record the failure and elapsed time.

11. **Revoke access after an external system password change or account disable.** Use this procedure for the affected system account.
    If the change already occurred, block new proofs immediately and continue with revocation.
    Rehearse a password change and an account disable separately in staging.
    Before each drill, verify that a disposable session and its root switch work through both authorised per-hub routes.

    Block new sign-in and root switch proofs for the account on both hubs before the external change.
    Drain or cancel proofs already in progress. Verify that neither hub can issue a new session or root switch.
    Change the system password or disable the system account.
    Revoke the account in FileDeck to advance its epoch on the writable primary.
    The proof control and epoch evidence invocations are **to be built by item 3**.
    Record the new epoch and its committed revocation event.

    **Checkpoint.** Use the old session on each authorised per-hub route. Require denial of protected requests on both hubs.
    Test the old root switch on both hubs. Require denial of privileged requests on both hubs.
    Keep proofs blocked if any check fails or the commit is uncertain.
    Restore proof access only after the checkpoint passes and only for an account that remains enabled.

## Seven-day rollback

12. **Keep the rollback inputs for seven days.** Retain the SQLite PVC, PV, original databases, companions, snapshots and deployed vault key.
    Keep the forward ledger and DNS records from steps 6 and 7. Keep the original SQLite writers fenced.
    If rollback is approved, use the confirmed backend state and write ledger to decide whether Postgres accepted any writes.
    Have the owner confirm retention closure after day seven.

    **Checkpoint.** Verify the retained claim and snapshots, protected key reference and confirmed writer sequence.

13. **Fence Postgres before rollback.** Recover Postgres first if it is unavailable.
    If SQLite cannot represent active root switch IDs, revoke those switches and verify cancellation before the final Postgres snapshot.
    Preserve the durable allocator state for a future re-import.
    Start the rehearsed five-minute reverse window. Record the UTC start before you stop writes.
    Stop new auth proofs and drain active write transactions and proofs.
    The Postgres fence and final sequence invocations are **to be built by items 1 and 3**.

    **Checkpoint.** Confirm the Postgres fence survives restart. Keep both production writers fenced while Postgres serves reads.

14. **Verify the reverse export.** If Postgres accepted writes, export the five stores from the final Postgres sequence into offline SQLite files.
    The reverse export and verification invocations are **to be built by item 8**.
    Apply deletions and verify row counts, canonical checksums, vault manifest equality and decryption as in step 6.
    For each file in the export manifest, set `EXPORTED_DB` to the offline path and run this check.

    ```bash
    test "$(sqlite3 -batch -bail -readonly "$EXPORTED_DB" 'PRAGMA integrity_check;')" = ok
    ```

    Transfer active auth limits or apply the 16-minute durable hold. Preserve root allocator state separately if SQLite cannot represent it.
    If the ledger proves zero Postgres writes, use the forward snapshot as the verified source.
    Use `(cd "$SNAPSHOT" && sha256sum -c SHA256SUMS)` to verify every snapshot file and both inventory lists.
    Verify the store counts, canonical checksums, vault manifest and decryption against the forward evidence.

    **Checkpoint.** Confirm every store and vault row passed verification. Confirm the auth limits or hold and allocator state.
    On error, keep SQLite fenced. Restore Postgres writes only after the record and route confirm a reverse abort.

15. **Install and route to SQLite.** Keep SQLite connections read-only or closed during installation.
    Install the verified reverse export if Postgres accepted writes.
    Otherwise, install the verified forward snapshot or verify the actual files on the SQLite claim against it.
    Verify the files at the effective store paths against the selected manifest before routing.
    Verify WAL companions cannot restore stale data and absent stores remain absent.
    The install and read-only warm controls are **to be built by items 6 and 8**.
    Use the reviewed SQLite GitOps revision. Wait for readiness and verify the Service selects only the SQLite pod.

    ```bash
    kubectl -n "$NS" rollout status "deployment/$OLD_DEPLOY" --timeout=120s
    kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
    ```

    Restore the recorded SQLite DNS set with the step 7 commands. Verify the route, DNS and original session.
    Keep both writers fenced if the reverse routing result is unknown.

    **Checkpoint.** Record the Ready endpoint, DNS answers and confirmed reverse flip.
    Use the original SQLite sequence or write ledger to prove zero SQLite writes from the forward fence through the confirmed reverse flip.
    Record the restored SQLite sequence separately. An offline export or install must not replace the original fence evidence.

16. **Restore SQLite writes.** The fence release invocation is **to be built by item 1**.

    **Checkpoint before release.** Verify the durable reverse flip names SQLite as the active writer.
    Recheck the zero-write evidence through the confirmed reverse flip. Confirm no deferred writes from either read-only window can run.
    Release the SQLite fence only if the checkpoint passes. Keep Postgres fenced and drain its hubs through GitOps.

    Perform the disposable file write and signed-in read from step 9 with a fresh test path.
    Use the harness **to be built by item 9** for a disposable SQLite-backed mutation through the Service.
    Read the result through the Service. Compare the SQLite sequence with the restored sequence from step 15.
    Verify the sequence advanced. Verify its ledger identifies the committed mutation.

    **Checkpoint.** Verify a single active writer, zero probe failures and continuity of the original session.
    Measure the write pause from the start in step 13 to the first verified SQLite write.
    Record the end time and duration. Fail the checkpoint if the pause exceeds five minutes.
    If the active writer is uncertain, keep both writers fenced.

## Node drain proof

17. **Capture the baseline.** Run the probe from before step 1 for the whole proof. Rehearse in staging before production cutover.
    Verify current Ready endpoints, PDB, primary, standbys, DNS set and remaining node capacity.
    Confirm the fixture account needs no sign-in or cookie renewal during the proof.
    Start the pod and event captures in separate terminals before any drain.
    Run the probe through one complete cycle before recording the first drain start.
    Start the drain within 2 s of the preceding request for every required target and check.
    Record each drain boundary in a separate file named `drain-<node>.tsv`.
    Use the same UTC clock as the probe. Record the start before eviction and the end after recovery.

    ```bash
    kubectl -n "$NS" get pods -l "$NEW_SELECTOR" -o wide --watch > "$EVIDENCE/pods.log"
    kubectl -n "$NS" get events --watch > "$EVIDENCE/events.log"
    ```

    Capture the Argo application status before and after each sync and each drain.
    Include hook phases and the sync revision. Save the results before another sync replaces the operation state.

    ```bash
    kubectl -n "$ARGO_NS" get applications.argoproj.io "$APP" -o json |
      jq '.status | {sync, health, operationState: (.operationState |
         {phase, startedAt, finishedAt, syncResult: (.syncResult |
         {revision, resources: [.resources[]? | {kind, name, syncPhase, hookPhase, status}]})})}'
    ```

    **Checkpoint.** Record UTC phase boundaries. Verify all planned probes pass. Require successful phases for each expected Argo hook.
    If no hook runs during a drain, record the active revision and that no new hook ran.

18. **Drain the first home node.** Set `NODE=$HOME_A`. Review all workloads on the node before eviction.

    ```bash
    kubectl get pods -A --field-selector "spec.nodeName=$NODE" -o wide
    ```

    Get approval for the loss of workload `emptyDir` contents.
    Respect disruption budgets. Treat a blocked eviction or timeout as a failed drain.
    Record the start from the probe workstation immediately before eviction.

    ```bash
    printf 'start\t%s\n' "$(date -u +%s%3N)" > "$EVIDENCE/drain-$NODE.tsv"
    kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=10m
    kubectl -n "$NS" rollout status "deployment/$NEW_DEPLOY" --timeout=120s
    kubectl -n "$NS" get pods -l "$NEW_SELECTOR" -o wide
    kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
    ```

    Refresh DNS as in step 7 when placement changes. Keep the probe on all cached addresses until expiry.
    Collect the drain evidence, then run `kubectl uncordon "$NODE"`.
    Verify node, database and FileDeck recovery before the next drain.
    For `HOME_C`, finish the promotion and failback checks in step 20 before you record the end.
    Record the end from the probe workstation after all recovery checks.

    ```bash
    printf 'end\t%s\n' "$(date -u +%s%3N)" >> "$EVIDENCE/drain-$NODE.tsv"
    ```

    **Checkpoint.** Require two Ready hubs on different home nodes, current DNS and zero failures.
    Apply step 21 for the current drain before continuing.

19. **Drain the second home node.** Repeat step 18 with `NODE=$HOME_B`. Record its own pod, Argo, route, replication and probe evidence.

    **Checkpoint.** Require two Ready hubs on different home nodes after recovery. Apply step 21 for `HOME_B` before continuing.

20. **Drain the database primary home node.** Confirm quorum and the failover plan with the database operator.
    Use step 22 to record a committed logout for a disposable cookie that works on both hubs.
    Repeat step 18 with `NODE=$HOME_C`. Let the drain trigger failover.
    If the primary changes, repeat step 1 and the commit checks from step 22 on the promoted primary.
    If commit proof is unavailable, keep authentication closed and record a failed proof.
    Record the primary and standby lag. Measure the time from switchover start to the first successful client read.
    Record the time to the first verified disposable write.
    After uncordon, confirm automatic failback to `HOME_C` and repeat the database and commit checks.
    Complete step 18 by recording the end after failback and recovery.

    **Checkpoint.** Require recovered placement, valid DNS and database quorum. Apply step 21 for `HOME_C` before declaring a pass.

21. **Verify the proof and retain evidence.** Keep the probe running during the check.
    Use the approved edge plan and actual DNS change times to prepare `targets-<node>.tsv` independently of the probe log.
    Record one row for each period when the probe must pin an IPv4 address. Use tab-separated start time, end time and address.
    Use UTC epoch milliseconds. The start is inclusive and the end is exclusive.
    Start each period when the probe must start pinning the address, before DNS publication.
    End each period after the last applicable TTL expires.
    Keep pinning addresses due at the drain end until a complete cycle records their closing requests.
    Include addresses already advertised or cached at the start of the drain.
    Include every address scheduled at the start of a cycle that overlaps the drain or its 2 s margins.
    Cover every millisecond from the drain start through the drain end.
    Periods for different addresses can overlap. Periods for the same address must be disjoint.

    Define the function below.
    After each drain, wait for a complete cycle with closing requests for DNS and each address due at the drain end.
    A closing request starts at or after the drain end.
    Run `check_drain "$NODE" "$EVIDENCE/targets-$NODE.tsv"`.
    A cycle is complete when it has a result for each check and target, and a valid `E` row.
    The checker stops at the first complete cycle that supplies the last required closing request.
    Require four results per cycle target. Check each result inside the drain and each required bracketing result.
    Each of these results must record HTTP 200, curl exit code 0 and `PASS`.
    Require each result to record a valid remote IPv4 address. A pinned result must reach its named IP.
    Require each readiness result to record exactly `ready` in the detail field.
    Require each request to start within its cycle.
    For these results, allow 100 ms above the configured curl timeout for timing variation.
    The curl duration must also stay within the cycle duration plus the scheduling allowance.
    Each cycle that overlaps the drain or its 2 s margins must list the addresses scheduled at its start.

    For each DNS check, require a request at or before the drain start and another at or after the drain end.
    Apply the same rule to pinned checks due at each drain boundary.
    Each of these requests must start within 2 s of its drain boundary. This also applies to drains shorter than one probe period.
    Use the last request before the drain and the first request after it as the outer points of the sequence.
    Require a gap of at most 2 s between successive request starts in the sequence.
    Ignore request starts outside the drain and its 2 s margins when you measure gaps.

    For each pinned check, measure gaps only in the part of its scheduled period inside the drain.
    Treat adjacent periods for the same address as one period.
    Use a schedule boundary inside the drain to measure the gap to the nearest request in the scheduled period.
    Require at least one real request for each check in a period that starts and ends inside the drain.
    A request at the end of a pinned period cannot count for that period.

    ```bash
    check_drain() (
      test "$#" -eq 2 || exit 1
      if ! exec 9>>"$EVIDENCE/probe.lock" || ! flock -s 9; then
        printf 'Drain %s FAIL - cannot lock the probe log\n' "$1"
        exit 1
      fi
      status=0
      verdict=$(gawk -F '\t' -v timeout="${PROBE_TIMEOUT:?}" -v timeout_tolerance_ms=100 \
        -v period_seconds="${PROBE_PERIOD:?}" \
        -v allowance="${PROBE_ALLOWANCE_MS:?}" '
        function report(location, reason) {
          print location ": " reason > "/dev/stderr"
          if (failure == "") failure = reason
        }
        function fail(reason) {
          report(FILENAME ":" FNR, reason)
        }
        function cycle_fail(reason) {
          cycle_errors[++cycle_error_count] = reason
          cycle_error_lines[cycle_error_count] = FNR
        }
        function finish_cycle(last_time, i) {
          if (last_time >= start - max_gap) {
            for (i = 1; i <= cycle_error_count; i++) {
              report(FILENAME ":" cycle_error_lines[i], cycle_errors[i])
            }
          }
          delete cycle_errors
          delete cycle_error_lines
          cycle_error_count = 0
        }
        function check_result(key, i) {
          if (key in probe_errors && i in probe_errors[key]) {
            report(FILENAME ":" probe_lines[key][i], probe_errors[key][i])
          }
        }
        function epoch(value) {
          return value ~ /^[0-9]{13}$/
        }
        function ipv4(value, parts, i) {
          if (split(value, parts, ".") != 4) return 0
          for (i = 1; i <= 4; i++) {
            if (parts[i] !~ /^(0|[1-9][0-9]{0,2})$/ || parts[i] + 0 > 255) return 0
          }
          return 1
        }
        function check_gaps(target, check, from, until, need_after, key, last, i, point, sampled, opening) {
          key = target SUBSEP check
          last = from == start ? 0 : from
          for (i = 1; i <= sample_count[key]; i++) {
            point = samples[key][i]
            if (point <= from && from == start) {
              last = point
              opening = i
              sampled = 1
              continue
            }
            if (point < from) continue
            if (point >= until && !need_after) break
            if (!last) fail("missing request at or before drain start for " target " " check)
            if (last && point - last > max_gap) fail("request gap for " target " " check)
            last = point
            sampled = 1
            if (point >= until) {
              if (point > end) check_result(key, i)
              break
            }
          }
          if (opening && samples[key][opening] < start) check_result(key, opening)
          if (need_after && last < end) {
            fail("missing request at or after drain end for " target " " check)
          }
          if (!need_after && until - last > max_gap) {
            fail("request gap at end of scheduled period for " target " " check)
          }
          if (!sampled) fail("no requests for " target " " check)
        }
        BEGIN {
          split("info ready session stored", checks, " ")
          max_gap = period_seconds * 1000 + allowance
          max_duration = timeout + timeout_tolerance_ms / 1000
        }
        ARGIND == 1 {
          if (NF != 2 || !epoch($2) ||
              (FNR == 1 && $1 != "start") || (FNR == 2 && $1 != "end") || FNR > 2) {
            fail("invalid drain boundary")
          } else if (FNR == 1) {
            start = $2 + 0
          } else {
            end = $2 + 0
          }
          next
        }
        ARGIND == 2 {
          if (NF != 3 || !epoch($1) || !epoch($2) || $2 <= $1 || !ipv4($3)) {
            fail("invalid expected target period")
          } else {
            period++
            pin_from[period] = $1 + 0
            pin_until[period] = $2 + 0
            pin_ip[period] = $3
          }
          next
        }
        ENDFILE {
          if (ARGIND == 1 && (!start || end <= start)) fail("invalid drain window")
          if (ARGIND == 2) {
            covered_until = start
            asorti(pin_from, schedule, "@val_num_asc")
            for (j = 1; j <= period; j++) {
              p = schedule[j]
              ip = pin_ip[p]
              if (pin_from[p] < previous_end[ip]) fail("overlapping periods for " ip)
              previous_end[ip] = pin_until[p]
              if (pin_from[p] > end || pin_until[p] <= start) continue
              from = pin_from[p] < start ? start : pin_from[p]
              until = pin_until[p] > end ? end : pin_until[p]
              window = last_window[ip]
              if (window && window_end[window] == from) {
                window_end[window] = until
              } else {
                window = ++window_count
                last_window[ip] = window
                window_ip[window] = ip
                window_start[window] = from
                window_end[window] = until
              }
              if (pin_until[p] > end) window_closes_after_drain[window] = 1
              if (pin_from[p] > covered_until) fail("gap in expected target schedule")
              if (pin_until[p] > covered_until) covered_until = pin_until[p]
            }
            if (covered_until <= end) fail("expected target schedule ends before covering the drain")
            for (c in checks) {
              closing["dns" SUBSEP checks[c]] = 1
              for (window = 1; window <= window_count; window++) {
                if (window_closes_after_drain[window]) closing[window_ip[window] SUBSEP checks[c]] = 1
              }
            }
          }
        }
        $1 == "C" {
          now = $3 + 0
          if (epoch($3) && now > end + max_gap) exit
          if (open) {
            cycle_fail("missing cycle end")
            finish_cycle(latest_request)
          }
          if (NF < 5 || $2 !~ /^[1-9][0-9]*$/ || ($2 "") != sprintf("%.0f", cycle_number + 1) ||
              !epoch($3) || $4 != "dns") cycle_fail("invalid or skipped cycle")
          if (cycle_number && (now <= cycle_start || now < completed)) cycle_fail("overlapping or unordered cycles")
          cycle_start = now
          cycle_number = $2 ~ /^[1-9][0-9]*$/ ? $2 + 0 : cycle_number + 1
          cycle_id = $2 ""
          open = 1
          delete targets
          delete seen
          delete cycle_durations
          target_count = 0
          results = 0
          latest_request = now
          for (i = 4; i <= NF; i++) {
            if ((i > 4 && !ipv4($i)) || $i in targets) {
              cycle_fail("invalid or duplicate target " $i)
            } else {
              targets[$i] = 1
              target_count++
            }
          }
          next
        }
        $1 == "R" {
          key = $4 SUBSEP $5
          pair = $4 " " $5
          request_time = $3 + 0
          if (!open || NF != 11 || ($2 "") != cycle_id || !($4 in targets) ||
              $5 !~ /^(info|ready|session|stored)$/ || key in seen) {
            cycle_fail("unexpected or duplicate probe result for " pair)
          } else {
            seen[key] = 1
            results++
            if (request_time >= start - max_gap && request_time <= end + max_gap) {
              sample = ++sample_count[key]
              seen[key] = sample
              samples[key][sample] = request_time
              probe_lines[key][sample] = FNR
              cycle_durations[key] = $7 + 0
              if (request_time >= end) delete closing[key]
              reason = ""
              if ($4 == "dns" && !ipv4($6)) reason = "invalid DNS remote IP"
              else if ($4 != "dns" && $6 != $4) reason = "pinned remote IP differs from target"
              else if ($7 !~ /^[0-9]+[.][0-9]+$/ || cycle_durations[key] > max_duration) {
                reason = "invalid curl duration or timeout"
              } else if ($8 !~ /^200$/ || $9 !~ /^0$/ || $10 != "PASS") reason = "probe failed"
              else if ($5 == "ready" && $11 != "ready") reason = "invalid readiness detail"
              if (reason != "") probe_errors[key][sample] = reason " for " pair
            }
          }
          if (!epoch($3) || request_time < cycle_start) cycle_fail("request time before cycle start for " pair)
          if (request_time > latest_request) latest_request = request_time
          next
        }
        $1 == "E" {
          valid_end = open && NF == 3 && ($2 "") == cycle_id && epoch($3) && $3 >= latest_request
          if (!valid_end) cycle_fail("invalid cycle end or request after cycle end")
          completed = $3 + 0
          open = 0
          cycle_duration_limit = (completed - cycle_start + allowance) / 1000
          for (key in cycle_durations) {
            sample = seen[key]
            if (cycle_durations[key] > cycle_duration_limit &&
                !(key in probe_errors && sample in probe_errors[key])) {
              split(key, pair_parts, SUBSEP)
              probe_errors[key][sample] = "curl duration exceeds cycle duration plus allowance for " pair_parts[1] " " pair_parts[2]
            }
            request_time = samples[key][sample]
            if (request_time >= start && request_time <= end) check_result(key, sample)
          }
          complete = results == 4 * target_count
          if (!complete) {
            for (target in targets) {
              for (c in checks) {
                if (!((target SUBSEP checks[c]) in seen)) {
                  cycle_fail("missing probe results for " target " " checks[c])
                }
              }
            }
          }
          if (cycle_start <= end + max_gap && completed >= start - max_gap) {
            expected_count = 0
            for (p = 1; p <= period; p++) {
              if (cycle_start < pin_from[p] || cycle_start >= pin_until[p]) continue
              ip = pin_ip[p]
              expected_count++
              if (!(ip in targets)) cycle_fail("missing expected target " ip)
            }
            if (target_count > expected_count + 1) cycle_fail("unexpected target in cycle header")
          }
          finish_cycle(completed > latest_request ? completed : latest_request)
          if (valid_end && complete && !length(closing)) {
            done = 1
            exit
          }
          next
        }
        { cycle_fail("unknown probe record") }
        END {
          finish_cycle(end)
          if (!done) fail("probe does not cover the drain")
          for (c in checks) {
            check_gaps("dns", checks[c], start, end, 1)
            for (window = 1; window <= window_count; window++) {
              check_gaps(window_ip[window], checks[c], window_start[window], window_end[window],
                         window_closes_after_drain[window])
            }
          }
          print failure == "" ? "PASS" : "FAIL - " failure
          exit failure == "" ? 0 : 1
        }
      ' "$EVIDENCE/drain-$1.tsv" "$2" "$EVIDENCE/probe.tsv") || status=$?
      printf 'Drain %s %s\n' "$1" "${verdict:-FAIL - cannot read the drain evidence}"
      exit "$status"
    )
    ```

    After the last drain, check all three against the same `probe.tsv` file.
    Each drain gives one verdict. A failed probe verdict identifies the target and check.
    The whole proof fails if any drain fails. Require each drain to end before the next drain starts.

    ```bash
    (
      status=0
      check_drain "$HOME_A" "$EVIDENCE/targets-$HOME_A.tsv" || status=1
      check_drain "$HOME_B" "$EVIDENCE/targets-$HOME_B.tsv" || status=1
      check_drain "$HOME_C" "$EVIDENCE/targets-$HOME_C.tsv" || status=1
      gawk -F '\t' '
        FNR == 1 && ARGIND > 1 && $2 <= previous_end {
          print FILENAME ": drain must start after the previous drain ends" > "/dev/stderr"
          exit 1
        }
        FNR == 2 { previous_end = $2 }
      ' "$EVIDENCE/drain-$HOME_A.tsv" "$EVIDENCE/drain-$HOME_B.tsv" "$EVIDENCE/drain-$HOME_C.tsv" || status=1
      exit "$status"
    )
    ```

    **Checkpoint.** Require zero non-200 replies, transport failures, excessive request gaps and lost sign-in sessions during the planned drains.
    A 200 with a wrong identity or file, a 401, a timeout, or a request error between samples fails the proof.
    Compare the independent target schedules with the DNS history. Include each advertised or still-cached address.
    Save the probe log, target schedules and each drain boundary file.
    Save the Argo hook phases, pod events, endpoint and DNS changes, job results and disk sample gaps.
    Record whether interrupted file operations require reconciliation. Compare acknowledged writes and sampler cycles on both hubs.
    Verify the final DNS set, primary, replication lag and session continuity after recovery.

22. **Test hard edge loss and database promotion separately.** Follow the approved [drain proof](hub-ha.md#drain-proof).
    Record address failover with warm and cold DNS caches for each supported client.
    In the hard edge loss test, the pinned request to the lost address must fail. Record it separately from the planned drain.
    Install the CloudNativePG kubectl plugin approved by the database operator before the promotion test.
    In the promotion test, use a disposable session separate from the continuity probe.
    Set `LOGOUT_COOKIE` to its protected cookie file.
    Use the authorised per-hub routes from step 3 to verify the cookie authenticates as the fixture account on both hubs.
    Submit logout once. Record and require HTTP 200 before you query the commit evidence.

    ```bash
    curl --fail --silent --show-error --cookie "$LOGOUT_COOKIE" \
      --output /dev/null --write-out '%{http_code}\n' \
      --header "Origin: https://$HOST" --request POST "https://$HOST/api/auth/logout"
    ```

    Use the commit evidence query **to be built by item 3** on the writable primary.
    Verify logout invalidated that session and committed its matching revocation event.
    Record the durable change ID as the commit boundary. Record only the event ID and sanitised evidence.
    A logout response of 200 alone does not prove that a logout committed.

    Set `TARGET_INSTANCE` to the standby approved by the database operator.
    Promote immediately after recording the logout commit boundary.

    ```bash
    kubectl cnpg promote pg-shared "$TARGET_INSTANCE" -n "$DB_NS"
    ```

    Recheck step 1 on the promoted primary. Verify synchronous commit and failover quorum.
    Require the database operator's proof that the promoted primary contains all acknowledged auth commits.
    Verify the promoted primary contains the recorded logout event. Verify the corresponding session is invalid.
    Use a protected read on each authorised per-hub route. Verify both hubs reject the old cookie with 401.
    Keep the original continuity probe active and verify its cookie still works.

    In a separate staging drill, withhold promotion commit evidence from both hubs using the harness **to be built by item 9**.
    Verify both hubs keep authentication closed while commit evidence is unavailable.
    Test new sign-in and protected requests with a different, previously valid cookie on both hubs.
    Restore valid evidence and verify authentication recovers. Record the denial and recovery on each hub.

    **Checkpoint.** Record time to the first client HTTP 200 through a surviving edge and all failed requests.
    Require the durable logout proof, both cookie rejections and continuity of the original session in the promotion test.
    Require both hubs to deny authentication during the separate missing-evidence drill.
