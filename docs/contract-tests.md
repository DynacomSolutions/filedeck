# Contract tests

The files in `server/test/contract/` test the agent protocol through HTTP only.
They run against any agent that speaks the protocol: the TS agent in this repository, or another one, for example the Rust agent.

## The helper

`server/test/contract/agent-under-test.ts` gives each test an `agentUnderTest({ root, env })`.
The result has `request(path, init)` (the same call as Hono's `app.request`, with the bearer token added when the agent has one), `anon(path, init)` (never a token), `listen()` (a loopback base URL), `close()`, `root` and `token`.
A test that must read the TS internals uses `raw`, and runs only in process (`inProcessOnly()`).
`fixtureRoot()` and `dropFixtureRoot()` make and remove the folder that the agent serves as `/`.
`contractTest` is `test`, and it skips a test when the agent cannot take the settings the test needs.

## Modes

Set `FILEDECK_CONTRACT_MODE`.

| Mode | What it does | Settings |
|---|---|---|
| `inprocess` (default) | Calls the Hono app of this repository in the test process. This is what `npm test` runs. | none |
| `spawn` | Starts one agent child process per `agentUnderTest` call, on `127.0.0.1` with a free port, and stops it at `close()`. Each call can have its own settings. | `FILEDECK_CONTRACT_SPAWN`: the command line of the agent. Default: the TS agent (`node --import tsx src/main.ts`). |
| `url` | Uses one agent that already runs. A test that needs its own settings is skipped, because one running agent cannot take them. | `FILEDECK_CONTRACT_AGENT_URL`, `FILEDECK_CONTRACT_AGENT_TOKEN` (empty when the agent has no token), `FILEDECK_CONTRACT_ROOT` (the folder the agent serves as `/`). |

In `spawn` mode the harness sets `FILEDECK_MODE=agent`, `FILEDECK_ROOT`, `FILEDECK_NODE`, `FILEDECK_HOST=127.0.0.1` and `PORT`, and adds the settings of the test (for example `FILEDECK_AGENT_TOKEN`, `FILEDECK_JOBS_FILE`, `FILEDECK_INDEX_DIR`).
The agent must answer `GET /healthz` with 200 when it is ready.
In `url` mode the harness empties `FILEDECK_CONTRACT_ROOT` before and after each test, so use a folder with nothing in it that you want to keep.

## Run them against another agent

```sh
cd server
# start the agent on its own, serving an empty folder, with a token
FILEDECK_CONTRACT_MODE=url \
FILEDECK_CONTRACT_AGENT_URL=http://127.0.0.1:8080 \
FILEDECK_CONTRACT_AGENT_TOKEN=secret \
FILEDECK_CONTRACT_ROOT=/path/the/agent/serves \
node --import tsx --test --test-concurrency=1 test/contract/*.test.ts

# or let the harness start the agent for each test
FILEDECK_CONTRACT_MODE=spawn FILEDECK_CONTRACT_SPAWN="/path/to/agent-binary" \
node --import tsx --test --test-concurrency=1 test/contract/*.test.ts
```

Use `--test-concurrency=1` for `url` mode, because the test files share the one folder.

## CI

- The `server` job runs the contract files in process, as part of `npm test`.
- The `contract` job runs them in `spawn` mode against a TS agent child process.
- The `contract-rust` job builds `filedeckd` (`agent/`) and runs the file route files (`fs-*.test.ts`) and the change watcher files (see below) in `spawn` mode against it, on `ubuntu-latest` and `macos-latest`.
  It runs when `agent/` or `server/test/contract/` changes, and it is part of the `aggregate` gate.
  Locally: `FILEDECK_CONTRACT_MODE=spawn FILEDECK_CONTRACT_SPAWN=$PWD/../agent/target/debug/filedeckd node --import tsx --test --test-concurrency=1 test/contract/fs-*.test.ts`.

- The `contract-ha` job runs `hub-ha.test.ts` against two hubs on one Postgres 17 service (see below).

An agent with no open mode (the Rust agent) needs a token for every test. Set `FILEDECK_CONTRACT_AGENT_NEEDS_TOKEN=1` and the harness gives the agent one
when the test asks for none. `agent-auth.test.ts` skips its "no token" case then. Files that need the file routes, or that pass their own short token,
run against the TS agent only until the Rust agent has them.

## Contract files

| File | Covers |
|---|---|
| `agent-auth.test.ts` | bearer token on the agent, `/healthz` open, hub supplies the token |
| `size-metrics.test.ts` | `/metrics` is open, other routes need the token |
| `size-jobs.test.ts` | size jobs, shared walks, entry cap, du request sharing |
| `du-totals.test.ts` | exact du totals for a big tree, cached answer after a restart, `/healthz` during a scan |
| `fs-paths.test.ts` | path rules: `..`, NUL, long paths, links to the outside, loops, status of a missing or wrong-type step (`paths.test.ts`) |
| `fs-symlinks.test.ts` | links in listings, broken links, links that point outside (`symlinks.test.ts`) |
| `fs-reserved-names.test.ts` | the agent's own names are hidden and refused (`reserved-names.test.ts`) |
| `fs-readonly.test.ts` | every change route answers 403 under a read-only prefix and changes nothing (`readonly.test.ts`) |
| `fs-list-scale.test.ts` | a folder of 50 020 names: the 20 000 cap, batches, the done line (`scale-readdir.test.ts`) |
| `fs-transfer-paging.test.ts` | what the hub's copy and move jobs need from a node: pages, links, ranges, unreadable items (`transfer-paging.test.ts`) |
| `fs-read.test.ts` | `read`, `download` and `text`: headers, ranges, HEAD, limits, special files |
| `fs-mounts.test.ts` | `/api/mounts` from a fixture mount table, including runtime mounts and completed stored usage (`mounts.test.ts`) |
| `fs-golden.test.ts` | 48 answers of the file routes on one fixture tree, recorded from the TS agent |

| `du-route.test.ts` | `GET /api/du`: shape, depth, `all`, `cachedOnly`, `oneFileSystem`, legacy device IDs, validation, changes, limits, wide folders and path order |
| `du-jobs.test.ts` | `refresh=auto`, the job view, the long poll, cancel and dismiss, vanished folders, the replay of a du (`size-store-fresh-api.test.ts`, `jobs-abandon.test.ts`, `size-store-rounds.test.ts`) |
| `du-queue.test.ts` | a queued du job that nobody asks about is forgotten, a live scan of an overlapping folder gives a `stale` answer, 202 and the repeat (needs a scan that lasts: a big tree) |
| `du-golden.test.ts` | the du answers of five fixture trees equal the JSON in `server/test/contract/golden/du/`, captured from the TS agent |

## Change watcher files

`change-events`, `macwatch-events`, `node-status` and `size-store-fresh-api` test the change stream (`/api/v1/changes`), the node report (`/api/node-status`) and the vouched `du` through HTTP,
with real file changes and a real watcher. `watch-support.ts` starts an agent and waits until `/api/node-status` says the watcher is ready.

- They need `spawn` mode. In process, or where no watcher runs (the TS agent without its fanotify helper), a test skips with the reason `no change watcher is ready on this agent here`; the TAP skip gate allows exactly that text.
- `FILEDECK_CONTRACT_REQUIRE_WATCHER=1` turns that skip into a failure. The `contract-rust` job sets it: FSEvents on the macOS leg, the interim inotify watcher (`FILEDECK_WATCH=inotify`) on the Linux leg.
- `size-store-fresh-api` also needs a watcher that covers the served folder (`/` shows `watched` in the node report).
- A few cases (the bad filter and bad cursor refusals, the node report without a watcher, the event socket) need no watcher and run everywhere.
- Locally: `FILEDECK_WATCH=inotify FILEDECK_CONTRACT_REQUIRE_WATCHER=1 FILEDECK_CONTRACT_AGENT_NEEDS_TOKEN=1 FILEDECK_CONTRACT_MODE=spawn FILEDECK_CONTRACT_SPAWN=$PWD/../agent/target/debug/filedeckd node --import tsx --test --test-concurrency=1 test/contract/change-events.test.ts ...`

The faults of the macOS watcher (a restart with replay, the overflow flags, a changed volume UUID, a mount and an unmount) are Rust tests, not HTTP contract tests: `agent/crates/fd-watch/tests/macos.rs`, run by the `rust` job on `macos-latest`.

## Golden du answers

`server/test/contract/golden/du/*.json` hold the du answers of the TS agent for five fixture trees (`du-golden.test.ts`). `scannedAt`, `ageMs` and `diskBytes` are left
out of the comparison (clock and file system). Record them again only when the TS agent changes on purpose:

```sh
cd server && FILEDECK_GOLDEN_UPDATE=1 FILEDECK_CONTRACT_MODE=spawn node --import tsx --test test/contract/du-golden.test.ts
```

## One store file, two agents

`server/test/rust/store-compat.test.ts` starts the TS agent and the Rust agent one after the other on the same state folder. Each reads the rows the other wrote
(same totals, same `scannedAt`), reuses them without reading a folder, and both give the same fresh answer for one tree, disk bytes included.
Run it with `FILEDECK_RUST_BIN=<filedeckd> node --import tsx --test test/rust/store-compat.test.ts`. The `rust` CI job runs it.

The `rust` CI job also builds `filedeckd` and runs the `du-*` files and `size-jobs.test.ts` against it in `spawn` mode, on `ubuntu-latest` and `macos-latest`.

The `fs-*` files always pass a token, because the Rust agent has no open mode.
The old tests in `server/test/` stay: they call TS functions, and these files give the same checks through HTTP.

## Golden answers

`server/test/contract/golden/fs.json` holds the answers of the TS agent to the requests in `fs-golden-lib.ts`.
Record them again only when the TS agent changes on purpose:

```sh
cd server && node --import tsx test/contract/fs-golden-capture.ts
```

The capture starts the TS agent as a child process. It normalises what differs by file system or run:
`mtime`, `etag`, the size of a folder, the mode of a link, and the order of the plain list.

The tests of the other release 1 files in the Rust agent plan (`readonly`, `request-guard`, `job-rebuild`, `jobs-abandon`, `node-status`, `change-events*`, `size-store*`, `du-cli`, `du-auth`) read TS internals (the job store, the event bus, the size store) or need sign-in on.
They stay in `server/test/` for now.
Move a test into `contract/` when it needs HTTP only.

## Two hubs on one Postgres (`contract-ha`)

`server/test/contract/hub-ha.test.ts` is the CI check of hub HA item 9 (`docs/hub-ha.md`). It starts no agent. It opens two hubs, "A" and "B", on one Postgres 17 database.
Each hub has its own connection pools and its own advisory-lock connection, as two pods have.
`createHub` cannot use the Postgres store yet, so the file drives the stores through their public interfaces: auth, vault and disk history.
It asserts only what two hubs can show. The per-store cases stay in `server/test/integration/`. Shared helpers are in `server/test/hub-store-helpers.ts`.

The file skips unless `FILEDECK_HA_CONTRACT=1`. The skip text is on the allow list of `scripts/check-test-skips.mjs`, so the `server` and `contract` jobs, which have no such database, still pass. The `contract-ha` job also asserts that the top-level case ran (`ok N - two hubs on one Postgres`), so a missing `FILEDECK_HA_CONTRACT` fails that job.

### The job

The `contract-ha` job in `.github/workflows/ci.yml` uses the same service image (pinned by digest) and the same setup as the `server` job.
The setup is the composite action `.github/actions/postgres-test-db`: TLS, the migrator and runtime logins, and two synchronous standbys.
The job runs the file with the TAP skip gate. It is diff-selected: the `changes` job sets `hub_ha` when the stores, their tests, `server/package.json`, the workflows or the actions change.
When the job is skipped, the always-running `aggregate` job still passes. A failed or cancelled run fails it.

### Run it locally

Use a Postgres 17 database set up like CI (a migrator login that owns the database, a restricted runtime login, TLS with `verify-full`, and two standbys named `filedeck-standby-1` and `filedeck-standby-2` with `synchronous_standby_names = 'ANY 1 (...)'`).

```sh
cd server
FILEDECK_HA_CONTRACT=1 FILEDECK_TEST_POSTGRES=1 FILEDECK_POSTGRES_RUNTIME_ROLE=filedeck_runtime \
FILEDECK_POSTGRES_CA_FILE=/path/server.crt \
FILEDECK_POSTGRES_MIGRATOR_URL='postgresql://filedeck_migrator:...@127.0.0.1:5432/filedeck_test?sslmode=verify-full' \
FILEDECK_POSTGRES_URL='postgresql://filedeck_runtime:...@127.0.0.1:5432/filedeck_test?sslmode=verify-full' \
node --import tsx --test --test-concurrency=1 test/contract/hub-ha.test.ts
```

Use a database that holds nothing you keep. Each case removes the rows it makes (names that start with `ha9-`) and clears the disk history tables.

### Cases

| Case | Requirement |
|---|---|
| A session made on A is valid on B. After a revocation on A, B refuses it at once, and the change reader of B sees the change within 5 s. A stale proof gets no session on either hub. | 2 |
| A challenge is used once across hubs. The limit of 20 challenge requests per address counts over both hubs. Five failed sign-ins from alternating hubs block the name and the address on both. | 9 |
| An entry written on A is read on B. A hub with the wrong vault key reads nothing, deletes nothing and logs one line. | vault wrong-key rule |
| Exactly one hub holds the disk sampler lock, only the holder collects and writes a cycle, and the other hub takes the lock when the holder stops. | item 4 |
| After `pg_terminate_backend` of the holder, exactly one hub holds the lock (either hub may win), the committed cycle is not written again and the next cycle is written once. | item 4 |
| A fenced hub does not collect, does not hold the lock and writes nothing. A fenced vault refuses puts and purges. The other hub keeps writing. | 10 |
| A hub with the wrong vault key cannot replace an entry it cannot read. The put throws `VaultKeyMismatch` and the row is unchanged. | vault wrong-key rule |
| `todo` (item 5, PR 470): a lease held by A is not claimed by B until it expires. | jobs |
| `todo` (item 5, PR 470): create a job after idle longer than 0.8 x lease. | jobs |
| `todo` (item 5, PR 470): a rejected heartbeat while another job renews. | jobs |

The jobs `todo` cases do not fail the job. Item 9 is not complete: the file has no two real hub processes and no jobs cases. Replace the jobs cases with real ones when item 5 is on `main`.
