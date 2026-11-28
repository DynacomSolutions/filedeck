# Agent health, CPU and memory

The agent serves `/healthz` and `/readyz` before any other route and any middleware. They run no sign-in check, write no audit line and start no worker. A probe that waits is a main thread that is stuck, so the probe tells the truth.

- `/healthz` answers `ok` while the process runs.
- `/readyz` answers `ok`, and `503 draining` from the first moment of a shutdown (SIGTERM). The agent chart still probes `/healthz`.

## Why an agent can look dead at its CPU limit

A container with a CPU limit is stopped by the kernel as a whole, for the rest of each 100 ms period, once its threads have used the limit. The threads are the main thread, the two SQLite workers, the libuv pool and the watcher helper. A size walk on a big host uses all of them. A probe in that time waits for the next period or two, although the event loop is free.

The agent therefore leaves headroom. While a size walk runs, it reads the process CPU time between folders. If the process used more than `FILEDECK_WALK_CPU_SHARE` (default 0.6) of the CPU limit, the walk waits (see `server/src/cpu-pace.ts`). A period in which the kernel stopped the container also makes the walk wait. The check needs no timer. Without a CPU limit nothing waits.

## Metrics

All of these are on the agent's `/metrics`, without a token. A scrape is the only clock: no timer runs while nobody scrapes.

| Metric | Meaning |
| --- | --- |
| `filedeck_event_loop_lag_seconds{quantile="0.5\|0.99\|1"}` | Delay of the main thread since the previous scrape. The delay histogram is switched on by a scrape and off two minutes after the last one. |
| `filedeck_process_heap_used_bytes`, `_heap_total_bytes`, `_rss_bytes`, `_external_bytes`, `_array_buffers_bytes` | Memory of the process. |
| `filedeck_process_cpu_seconds_total` | CPU time of all threads of the process. |
| `filedeck_cgroup_cpu_throttled_periods_total`, `_throttled_seconds_total`, `_periods_total` | How often and how long the kernel stopped the container. |
| `filedeck_cgroup_memory_current_bytes` | Memory charged to the cgroup: heap, buffers, page cache and kernel caches of the files and folders that were read. |
| `filedeck_cpu_limit_cores` | The CPU limit in cores, 0 when none. |
| `filedeck_walk_cpu_paced_seconds_total` | Time the walks waited to leave headroom. |

Heap and RSS stay flat over repeated size sessions (see `server/test/agent-busy-loop.test.ts`). A large `filedeck_cgroup_memory_current_bytes` with a small RSS is kernel cache from a big walk (see `server/src/memcg.ts`), which the kernel can free. Size the memory limit for it.
