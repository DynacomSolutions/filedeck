# Vault switchover

The hub keeps saved passwords in a SQLite file (`FILEDECK_VAULT_FILE`) on a ReadWriteOnce volume. During a rollout two hub pods run
beside each other on one node and mount that volume. The writer switch makes sure that only one of them writes at a time, that the new
pod takes the role directly from the old one, and that no write is refused while the role moves.

## The rule

- One pod holds the **writer role**. Only that pod changes the vault file.
- The role is an exclusive lock on `vault.sqlite.writer-lock`, a tiny SQLite database next to the vault (`BEGIN EXCLUSIVE`, never waited on).
  The kernel drops the lock when the process ends, so a crash never leaves the role stuck.
- The pod without the role opens the vault read only (`PRAGMA query_only`). It reads the file as before. A write method on it throws.
- A write on the pod without the role goes to the pod that holds it (`POST /internal/vault/write`). The caller waits for the answer, so no
  write is refused. Passwords travel only on the metrics port of the pod network, with the peer token below.

## Hand-over, step by step

1. The new pod starts. The lock is taken, so it is a follower. It serves nothing: its readiness probe fails until the next step.
2. `GET /readyz` is a warm check: the page shell renders and the vault answers a read. When it answers 200 for the first time, the pod
   asks the holder to hand over (`POST /internal/vault/handoff` on the old pod's metrics port, found in `vault.sqlite.writer.json`).
3. The old pod flushes the write-ahead log, makes its connection read only and releases the lock. Then it answers.
4. The new pod takes the lock, makes the table current if needed, and writes `vault.sqlite.writer.json` with its own address.
5. From step 3 a write on the old pod is forwarded to the new pod. Until the new pod holds the lock, the forward waits and tries again
   (a few milliseconds).
6. The old pod gets SIGTERM when the new pod is Ready. It fails `/readyz` and stops accepting, finishes the requests in flight, and then
   exits (no timers: the grace period is only a ceiling). If a ready pod is still waiting (`vault.sqlite.next.json`), the role goes to it at
   the SIGTERM, before the drain. Otherwise the old pod keeps the role until the end of its drain and releases the lock then.

Cases:

| Case | What happens |
|---|---|
| The new pod never becomes ready | It never asks. The old pod keeps the role and keeps writing. |
| The old pod crashes | The lock is free at once. The next write on the other pod takes it. The pod waits up to 10 s for a writer. |
| The new pod asks and the old pod does not answer | The new pod looks again for 15 s, then stays a follower. Its writes wait for the lock. The old pod hands over at its SIGTERM. |
| No `FILEDECK_VAULT_PEER_URL`, no vault key, or no metrics port | There is nothing to share. The pod is always the writer, as before. |

The first rollout to a version with the switch still has one old-version pod without it, which does not know the lock. Both pods may write
then, as they did before. SQLite keeps the file consistent. The switch applies from the next rollout.

Only the saved-password vault is covered. The other files on the volume (accounts, jobs, push) keep SQLite's own locking.

## Peer calls

The three calls are on the **metrics port** only (never in the public route), need `Authorization: Bearer <peer token>`, and answer 404 to
anything else, also to a request that carries a forwarded-for header. The peer token comes from the vault key that both pods share (HKDF
over `FILEDECK_VAULT_KEY`), so there is no new secret. With the network policy on, the chart lets the hub pods reach each other's metrics
port. The chart sets `FILEDECK_VAULT_PEER_URL` to `http://<pod IP>:<metrics port>`.

## Probes

- Liveness: unchanged. `/healthz` on the hub listener, or `/mcp/healthz` with the MCP server on. Both are the paths that clients use.
- Readiness: `GET /readyz` on the hub listener, or `/mcp/readyz` with the MCP server on (it asks `/readyz` on loopback). 503 from the
  first moment of a drain and while the warm check fails.

## Metrics

Served on the hub metrics port with the other hub metrics.

| Metric | Meaning |
|---|---|
| `filedeck_vault_writer` | 1 on the pod that holds the writer role |
| `filedeck_vault_persistent` | 1 when the switch is on (a shared vault file and a peer address) |
| `filedeck_vault_handoff_total{result}` | `initial`, `handed_over`, `lock_free`, `refused`, `unreachable` |
| `filedeck_vault_handoff_seconds` | histogram: from asking for the role to holding it |
| `filedeck_vault_write_failed_total` | vault writes that failed or found no writer |
| `filedeck_vault_writes_forwarded_total` | writes this pod sent to the writer pod |

## Alert rules

The chart ships no rules, so these are for the cluster repository. A planned roll must fire none of them: the role moves in
milliseconds, and each rule has a `for` that is longer than a roll.

```yaml
- alert: FileDeckVaultNoWriter
  expr: sum(filedeck_vault_writer) == 0 and on() sum(filedeck_vault_persistent) > 0
  for: 5m
- alert: FileDeckVaultTwoWriters
  expr: sum(filedeck_vault_writer) > 1
  for: 2m
- alert: FileDeckVaultWriteFailed
  expr: increase(filedeck_vault_write_failed_total[10m]) > 0
- alert: FileDeckVaultHandoffStuck
  expr: increase(filedeck_vault_handoff_total{result=~"refused|unreachable"}[15m]) > 5
```
