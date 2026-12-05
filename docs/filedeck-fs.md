# `filedeck ls`, `stat`, `cat` and `cp`

Read-only file access from the command line, through the hub. Use them to look at a folder on a node, to read some bytes of a file, or to download a file or a folder. They never change anything on a node.

```sh
filedeck ls [-l] [-a] [--json] node:/path
filedeck stat [--json] node:/path
filedeck cat [--range START-END] node:/path
filedeck cp [-r] [--progress] node:/path local
```

| Command | What it does |
|---|---|
| `ls` | Lists a folder, one name per line. `-l` adds type and mode, size in bytes and time (UTC). `-a` also lists names that start with a dot. `--json` prints the hub's answer. |
| `stat` | Prints the path, type, size, mode and time of one path. `--json` prints the hub's answer. |
| `cat` | Writes the bytes of a file to stdout. `--range START-END` is an inclusive byte range, and `END` is optional (`--range 0-1048575` gives the first MiB). A range that ends after the file gives the bytes up to its end. |
| `cp` | Downloads a file to `local`, or a folder with `-r`. `--progress` writes progress lines to stderr. |

Paths are `node:/path`, where `node` is a node name from the sidebar.

## Mount usage API

Use `GET /api/nodes/<node>/api/mounts` on the hub or `GET /api/mounts` on the agent.
The hub also reports the sampled high-use alert. See [Disk history](disk-history.md).
Add `?all=1` to include runtime mounts. The existing usage fields use bytes.

The agents group runtime mounts such as tmpfs and overlay by filesystem type and shared runtime folder.
Each group uses that folder as its `mountpoint` and the filesystem type as its `device`.
Regular block and network filesystems and single-member groups appear as individual rows.

| Field | Meaning |
|---|---|
| `runtime` | `true` for a runtime mount or group |
| `group` | `true` for a row that represents multiple runtime mounts |
| `count` | Number of mount points in the group |
| `sampled` | `true` when the group has more than 64 members |

Group usage fields sum the successful probes among the first 64 members in mount point order.
The agents omit stored scan fields for group rows.

When a completed stored scan matches the current filesystem at a mount point, the mount also has these fields.

| Field | Meaning |
|---|---|
| `walkedBytes` | Allocated bytes counted by the folder walk on that filesystem |
| `walkedAt` | Time of the stored result in milliseconds since the Unix epoch |
| `unaccountedBytes` | Current used bytes minus `walkedBytes`, with a minimum of zero |

The route reads the size store and never starts a scan. All three fields are absent without a matching completed scan.
The gap can include deleted but open files, space held by other mounts, or data not scanned yet.

## Resume and checks

`cp` and `cat` use `Range` requests.

- `cp` writes to `<local>.part` and renames it to `<local>` only when its size is the size on the node. A copy that stops (Ctrl-C, a kill, a lost connection) leaves the `.part` file. Run the same command again to continue from its size.
- If `<local>` exists and is smaller than the file on the node, `cp` continues from its size. If it has the same size, `cp` does nothing. If it is larger, `cp` stops and asks you to remove it.
- A 5xx answer and a network error are tried again 5 times, with a wait of 1, 2, 4, 8 and 15 seconds. A try that makes progress starts the count again. An answer 4xx is not tried again. A body that sends no data for 60 seconds is dropped and asked for again from the next byte.
- If the file changes on the node while it is read, the command stops with an error.
- `cp -r` copies hidden names too. When `local` is an existing folder, the copy goes into a folder with the name of the source, as in `cp -r`. It copies files and folders only: a link or another kind of entry is named on stderr and skipped, and the exit status is 1.
- The hub lists at most 20000 names of one folder and has no paging. When a folder has more, `ls` and `cp -r` say so on stderr.

Exit status: 0 success, 1 an argument failed, 2 usage error, 130 interrupted (Ctrl-C).

## Environment

- `FILEDECK_URL`: the hub base URL. The default is `https://files.dynacom.dev`.
- `FILEDECK_TOKEN`, or `FILEDECK_TOKEN_FILE` (a file that holds it): when set, the CLI sends it as `Authorization: Bearer <token>`, for a proxy in front of the hub. With sign-in off, the hub needs no token.
- The `filedeck du` token (`X-Filedeck-Token`) can read folder sizes only. These commands never send it, and never send `FILEDECK_AGENT_TOKEN`.

## Run it from the image

The agent image holds `cli.ts` and the files it imports. `cli.ts` needs `du-cli.ts`, `cli-auth.ts`, `groups-cli.ts` and `fs-cli.ts` at run time, and Node runs them with type stripping, with no install step.
