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
- For a confirmed pre-flip abort, follow step 10. After Postgres accepts writes, use steps 11 to 15.

## Prepare the probe before step 1

Use a trusted tailnet client outside the cluster. Use Bash and a private directory with mode 0700.
Substitute the values below. Use approved kubeconfig contexts on the operator workstation and verify the context before each change.
Keep the cookie file outside the evidence directory. Use the same valid, non-admin sign-in cookie throughout each proof.
Use a small, fixed file readable by that account. Place it on a source that stays available during all three drains.

```bash
umask 077
export EVIDENCE='<private-evidence-directory>'
export HOST='<filedeck-host>'
export PROBE_COOKIE='<protected-Netscape-cookie-file>'
export PROBE_ACCOUNT='<fixture-account>'
export PROBE_PATH='/api/nodes/<fixture-node>/api/fs/read?path=<encoded-absolute-fixture-path>'
export PROBE_FIXTURE='<local-copy-of-fixture>'
mkdir -p -m 700 "$EVIDENCE"
printf '%s\n' '<currently-advertised-IPv4>' > "$EVIDENCE/edges"
```

Use one IPv4 address per line in `edges`. Start this loop in a dedicated terminal.
The loop sends each endpoint request every 2 s. On each request it applies a 1.5 s timeout and uses no retries.
When DNS changes, replace the address file with `mv` from the same directory. Add new addresses before publication.
Keep the old addresses in the file until the previous TTL expires. Keep the normal hostname probe active throughout.

```bash
probe() (
  endpoint=$1
  edge=$2
  started=$(date -u +%FT%T.%3NZ)
  body=$(mktemp "$EVIDENCE/probe-body.XXXXXX") || exit 1
  trap 'rm -f -- "$body"' EXIT
  target=()
  if [[ $edge != dns ]]; then
    target=(--resolve "$HOST:443:$edge")
  fi
  cookie=()
  if [[ $endpoint == session || $endpoint == stored ]]; then
    cookie=(--cookie "$PROBE_COOKIE")
  fi
  case $endpoint in
    info) path=/api/info ;;
    ready) path=/readyz ;;
    session) path=/api/auth/me ;;
    stored) path=$PROBE_PATH ;;
  esac
  result=$(curl --silent --noproxy '*' --max-time 1.5 \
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
    "$started" "$edge" "$endpoint" "$result" "$rc" "$verdict" "$detail" >> "$EVIDENCE/probe.tsv"
)

while :; do
  mapfile -t edges < "$EVIDENCE/edges" || break
  sleep 2 &
  tick=$!
  for edge in dns "${edges[@]}"; do
    for endpoint in info ready session stored; do
      probe "$endpoint" "$edge" &
    done
  done
  wait "$tick"
  wait
done
```

The log columns are UTC time, requested edge, check, remote IP, seconds, HTTP status, curl exit, result and detail.
The detail gives the version or readiness answer. The log contains no cookie, identity response or stored file contents.
In another terminal, use `tail -F "$EVIDENCE/probe.tsv"`. Check all four rows per target per cycle.
Treat a missing row or probe gap as failed evidence. Keep edge and request logs to detect failures between samples.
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
   Verify the pooler validates the CA and hostname with `verify-full`. In staging, a wrong CA and hostname must fail.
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
   Protect the SQLite claim and PV against pruning. Record the current Service revision and exact DNS records for rollback.
   Capture the Argo hook status from step 16 after each sync, including the cutover syncs.
   Inventory all configured store paths, existing companion files and feature flags. Preserve the accepted SFTP host keys.
   Run the controlled migrator before warming either hub. Its invocation is **to be built by item 1**.

   ```bash
   psql -X -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM schema_migrations;'
   ```

   **Checkpoint.** Confirm staging proof for both directions, including restart and unknown-flip cases.
   Confirm the expected migration version with the migrator result. Confirm the old hub still serves all client traffic.
   Confirm both chart modes, capacity on the third node, retained storage and the approved network access path.

3. **Warm two Postgres hubs in read-only mode.** Use the warm chart values **to be built by items 1 and 6**.
   Sync the reviewed GitOps revision with separate selectors for the old and warm hubs.
   Keep the production Service on SQLite. Use the authorised staging or warm route to check the Postgres hubs.

   ```bash
   kubectl -n "$NS" rollout status "deployment/$NEW_DEPLOY" --timeout=120s
   kubectl -n "$NS" get pods -l "$NEW_SELECTOR" -o wide
   kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
   ```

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
   Confirm the old hub reports no active write transactions. Record the final write sequence.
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

   Transfer the unexpired challenges, counter windows, reservations, streaks and block deadlines.
   If the state is unavailable, discard outstanding challenges. Deny new sign-in, challenge and root proofs for 16 minutes.
   Measure the hold from the last possible reservation. Persist the deadline and continue serving valid sessions.

   **Checkpoint.** Require matching checksums and manifests, zero vault failures and a complete import ledger.
   Verify the auth limits or the durable hold on both hubs. Verify the final sequence still matches.
   Before requesting the flip, confirm that the remaining time covers the flip and drain from rehearsal.

7. **Flip the Service and DNS.** Use the approved GitOps revision for the Service selector change.
   The selector and transition controls are **to be built by items 1 and 6**. Keep both production writers fenced.
   Check the HTTPRoute and EndpointSlices with the commands in step 2.
   Require only Ready Postgres endpoints and accepted route references. Use the backend identity from the durable cutover record.
   Verify the Envoy policy uses active `/readyz` checks and excludes an unhealthy endpoint. See [gateway requirements](hub-ha.md#chart-probes-and-edge).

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
   Record end time and write pause. Start the seven-day rollback window and keep SQLite fenced.

10. **Abort before the flip if required.** Confirm that SQLite still owns the cutover record and Postgres accepted no production writes.
    Restore the recorded SQLite Service selector and DNS if either changed. Apply the auth transfer or hold in step 6 if needed.
    The durable abort and fence release invocations are **to be built by item 1**.
    Release the SQLite fence only after the old route and writer are confirmed. Keep Postgres fenced.
    If the flip result is unknown, reconcile the record, route and write ledgers before releasing either fence.
    The five-minute deadline never authorises a fence release.

    **Checkpoint.** Verify the original session, a disposable write and the confirmed SQLite writer. Record the failure and elapsed time.

## Seven-day rollback

11. **Keep the rollback inputs for seven days.** Retain the SQLite PVC, PV, original databases, companions, snapshots and deployed vault key.
    Keep the forward ledger and DNS records from steps 6 and 7. Keep the original SQLite writers fenced.
    If rollback is approved, use the confirmed backend state and write ledger to decide whether Postgres accepted any writes.
    Have the owner confirm retention closure after day seven.

    **Checkpoint.** Verify the retained claim and snapshots, protected key reference and confirmed writer sequence.

12. **Fence Postgres before rollback.** Recover Postgres first if it is unavailable.
    If SQLite cannot represent active root switch IDs, revoke those switches and verify cancellation before the final Postgres snapshot.
    Preserve the durable allocator state for a future re-import.
    Start the rehearsed five-minute reverse window. Stop new auth proofs and drain active write transactions and proofs.
    The Postgres fence and final sequence invocations are **to be built by items 1 and 3**.

    **Checkpoint.** Confirm the Postgres fence survives restart. Keep both production writers fenced while Postgres serves reads.

13. **Verify the reverse export.** If Postgres accepted writes, export the five stores from the final Postgres sequence into offline SQLite files.
    The reverse export and verification invocations are **to be built by item 8**.
    Apply deletions and verify row counts, canonical checksums, vault manifest equality and decryption as in step 6.
    For each file in the export manifest, set `EXPORTED_DB` to the offline path and run this check.

    ```bash
    test "$(sqlite3 -batch -bail -readonly "$EXPORTED_DB" 'PRAGMA integrity_check;')" = ok
    ```

    Transfer active auth limits or apply the 16-minute durable hold. Preserve root allocator state separately if SQLite cannot represent it.
    If the ledger proves zero Postgres writes, verify the retained SQLite files against the forward snapshot instead.
    Use `(cd "$SNAPSHOT" && sha256sum -c SHA256SUMS)` to verify the retained snapshot.

    **Checkpoint.** Confirm every store and vault row passed verification. Confirm the auth limits or hold and allocator state.
    On error, keep SQLite fenced. Restore Postgres writes only after the record and route confirm a reverse abort.

14. **Install and route to SQLite.** Install the verified offline files while SQLite connections are read-only or closed.
    The install and read-only warm controls are **to be built by items 6 and 8**.
    Use the reviewed SQLite GitOps revision. Wait for readiness and verify the Service selects only the SQLite pod.

    ```bash
    kubectl -n "$NS" rollout status "deployment/$OLD_DEPLOY" --timeout=120s
    kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
    ```

    Restore the recorded SQLite DNS set with the step 7 commands. Verify the route, DNS and original session.
    Keep both writers fenced if the reverse routing result is unknown.

    **Checkpoint.** Record the verified SQLite sequence, Ready endpoint, DNS answers and confirmed reverse flip.

15. **Restore SQLite writes.** Release the SQLite fence only after the durable reverse flip names SQLite as the active writer.
    The fence release invocation is **to be built by item 1**. Keep Postgres fenced and drain its hubs through GitOps.
    Perform the disposable write and signed-in read from step 9 with a fresh test path.

    **Checkpoint.** Verify a single active writer, zero probe failures and continuity of the original session. Record the reverse write pause.

## Node drain proof

16. **Capture the baseline.** Run the probe from before step 1 for the whole proof. Rehearse in staging before production cutover.
    Verify current Ready endpoints, PDB, primary, standbys, DNS set and remaining node capacity.
    Confirm the fixture account needs no sign-in or cookie renewal during the proof.
    Start the pod and event captures in separate terminals before any drain.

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

17. **Drain hq0.** Set `NODE=hq0` and run the block below in order. Review all workloads on the node before eviction.
    Obtain approval for the loss of their `emptyDir` contents. Respect disruption budgets. Treat a blocked eviction or timeout as a failed drain.

    ```bash
    NODE=hq0
    kubectl get pods -A --field-selector "spec.nodeName=$NODE" -o wide
    kubectl drain "$NODE" --ignore-daemonsets --delete-emptydir-data --timeout=10m
    kubectl -n "$NS" rollout status "deployment/$NEW_DEPLOY" --timeout=120s
    kubectl -n "$NS" get pods -l "$NEW_SELECTOR" -o wide
    kubectl -n "$NS" get endpointslices -l "kubernetes.io/service-name=$SERVICE" -o yaml
    ```

    Refresh DNS as in step 7 when placement changes. Keep the probe on all cached addresses until expiry.
    After collecting the evidence, run `kubectl uncordon "$NODE"`. Verify node, database and FileDeck recovery before the next drain.

    **Checkpoint.** Require two Ready hubs on different home nodes, current DNS and zero failures. Apply step 20 before continuing.

18. **Drain hq1.** Repeat step 17 with `NODE=hq1`. Record its own pod, Argo, route, replication and probe evidence.

    **Checkpoint.** Uncordon hq1 and verify recovery. Require two Ready hubs on different home nodes and apply step 20.

19. **Drain hq.** Repeat step 17 with `NODE=hq`. Confirm quorum and the failover plan with the database operator before eviction.
    If the primary changes, repeat step 1 on the promoted primary. Prove that it contains all acknowledged auth commits.
    If this proof is unavailable, keep authentication closed and record a failed proof. Record primary and standby lag.
    Measure the time from switchover start to the first successful client read and verified disposable write.
    After uncordon, confirm automatic failback to hq and repeat the database checks.

    **Checkpoint.** Require recovered placement, valid DNS and database quorum. Apply step 20 before declaring a pass.

20. **Verify the proof and retain evidence.** Use the log field count and result to detect recorded failures.

    ```bash
    awk -F '\t' 'NF != 9 || $6 != 200 || $7 != 0 || $8 != "PASS" { print; failed++ }
      END { exit (!NR || failed) }' "$EVIDENCE/probe.tsv"
    ```

    **Checkpoint.** Require zero non-200 replies, transport failures, missing samples and lost sign-in sessions during the planned drains.
    A 200 with a wrong identity or file, a 401, a timeout, or a request error between samples fails the proof.
    Record the full probe log, Argo hook phases, pod events, endpoint and DNS changes, job results and disk sample gaps.
    Record whether interrupted file operations require reconciliation. Compare acknowledged writes and sampler cycles on both hubs.
    Verify the final DNS set, primary, replication lag and session continuity after recovery.

21. **Test hard edge loss and database promotion separately.** Follow the approved [drain proof](hub-ha.md#drain-proof).
    Record address failover with warm and cold DNS caches for each supported client.
    In the hard edge loss test, the pinned request to the lost address must fail. Record it separately from the planned drain.
    In the promotion test, use a separate disposable session. Set `LOGOUT_COOKIE` to its protected cookie file.
    Set `TARGET_INSTANCE` to the standby approved by the database operator.

    ```bash
    curl --fail-with-body --silent --show-error --cookie "$LOGOUT_COOKIE" \
      --header "Origin: https://$HOST" --request POST "https://$HOST/api/auth/logout" &&
      kubectl cnpg promote pg-shared "$TARGET_INSTANCE" -n "$DB_NS"
    ```

    Verify each hub rejects the old cookie with 401 through the authorised edge path.
    Use the staging route for each hub from step 3. Check both replicas explicitly.
    Use a different cookie for this deliberate revocation. Keep the original continuity probe running.
    Recheck the replication settings and prove the new primary holds the acknowledged logout.

    **Checkpoint.** Record time to the first client HTTP 200 through a surviving edge and all failed requests.
    Confirm the deliberate logout survives promotion and the original session survives the test.
