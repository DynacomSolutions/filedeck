# Postgres auth store (HA item 3)

This page describes the Postgres side of `HubAuthStore` (`server/src/hub-store/auth.ts`). Read [hub-ha.md](hub-ha.md) for the design and the ten security requirements.

## Parts

| File | Job |
| --- | --- |
| `server/src/hub-store/postgres-auth-store.ts` | `createPostgresAuthStore(db, options)`. Accounts, sessions, tokens, challenges, limits and the change feed. |
| `server/src/hub-store/postgres-auth.ts` | The change lock (`authChangeTransaction`), and the root switch allocator. |
| `server/src/hub-store/auth-changes.ts` | `AuthChangeReader`. It applies the change feed to the streams and transfers of one hub. |
| `server/src/auth/limiter.ts` | The failure rule. The in-memory limiter and the Postgres limiter both call it. |

SQLite stays the default. The SQLite hub still uses `server/src/auth/*.ts` as before. The hub does not select the Postgres store yet. `createHub` still refuses `FILEDECK_HUB_STORE=postgres` until the items 2 to 5 land and the chart helper allows it.

## Rules the store keeps

- Every read of auth state runs on the writable primary and first proves the synchronous commit setting. If the proof fails, the call fails. Authentication stays closed.
- Time comes from the database clock (`statement_timestamp`). No hub clock decides whether a session, a challenge, a limit or a switch is valid. The one input from a hub is the `requestedUntil` of a root switch (`switches.allocate`). The store never uses it as given: it caps it at the database time plus `maxSwitchMs` and at the session limit, so a hub with a wrong clock cannot make a switch longer than the cap or a session older than its limit.
- Pruning of sign-in keys takes a try-lock (`LIMIT_PRUNE_LOCK`). A second hub that prunes at the same time skips the work, so two prunes cannot deadlock.
- Every change that publishes an event takes `AUTH_CHANGE_LOCK` and holds it to commit. So event IDs follow the commit order.
- The change lock waits at most 3 s (`lock_timeout`). One statement, the commit included, runs at most 8 s (`statement_timeout`). A commit that waits too long for a standby is cancelled, and the call fails closed: it is denied and no session is issued. So one stuck commit cannot hold every auth write of every hub for long.
- A session insert, an account change and a token insert run under that lock. They recheck the account kind, the credential and the epoch in their own transaction.
- A challenge is deleted and committed before the caller checks the signature.
- A reservation counts the name and the address together in one transaction. `succeed` clears the name and gives back only the address count of that attempt.

## Wire the reader into a hub

1. Choose one stable reader name for each hub pod, for example the pod name.
2. Create `new AuthChangeReader({ store: auth.changes, reader, apply, onStale })` and call `start()`.
3. In `apply`, end the streams, transfers and jobs that the change names. A change with `key` ends one session. A change with `asRoot` and `switchId` ends one switch. A change with `kind`, `name` and `throughEpoch` ends the work of that account at epoch `throughEpoch` or lower. The call must be safe to repeat.
4. In `onStale`, close every stream and transfer. Refuse new protected work while `reader.current()` is false.
5. Call `auth.switches.expire()` about once a second. It publishes the ID of each switch whose deadline has passed.

The reader marks itself stale 3 s after its last confirmed poll. This limit holds even when the database cannot answer. The limit for a revocation is 5 s.

## Schema

Migration 3 adds `rate_limits.times` and four columns on `rate_reservations`. They keep the sliding window and the data that a refund needs. The migration is additive. A hub of the previous version ignores the new columns.
