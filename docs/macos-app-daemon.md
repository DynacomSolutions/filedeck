# FileDeck.app as the MacBook daemon

`FileDeck.app` ships the agent daemon. This page describes how to replace the old standalone daemon on the MacBook.

## What the app contains

| Path in the bundle | Purpose |
|---|---|
| `Contents/MacOS/filedeck` | Desktop app |
| `Contents/MacOS/filedeckd` | Agent daemon, built from `agent/` for `aarch64-apple-darwin`. Signed before the bundle, so notarisation covers it |
| `Contents/Resources/migrate-macos-daemon.sh` | Migration helper |

`filedeck-desktop` also has two command-line modes:

- `FileDeck.app/Contents/MacOS/filedeck --daemon [args]` runs the bundled `filedeckd` with the other arguments.
- `FileDeck.app/Contents/MacOS/filedeck --migrate-daemon [--dry-run]` runs the migration helper.

## Migration route

Old install: system LaunchDaemon `/Library/LaunchDaemons/*filedeck*.plist` that runs `/Library/Application Support/dynacom-filedeck/bin/filedeckd`.
New install: user LaunchAgent `~/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist` that runs `/Applications/FileDeck.app/Contents/MacOS/filedeckd`.

1. Copy `FileDeck.app` to `/Applications`.
2. Preview: `/Applications/FileDeck.app/Contents/MacOS/filedeck --migrate-daemon --dry-run`. It changes nothing and prints each step and the new plist.
3. Apply: run the same command without `--dry-run`, or press **Replace legacy daemon** in Settings, MacBook Daemon.
4. Grant Full Disk Access: System Settings, Privacy & Security, Full Disk Access, add `FileDeck.app`. Then run `launchctl kickstart -k gui/$(id -u)/solutions.dynacom.filedeck.agent`.

What the helper does:

- Copies the old plist, so all arguments and environment (`FILEDECK_*`, `PORT`, index folder, token file) stay. Only the binary path and label change. `KeepAlive` and `RunAtLoad` are true. Root-only keys (`UserName`, `GroupName`) are removed. Logs go to `~/Library/Logs/FileDeck/`.
- Unloads the old daemon with `sudo launchctl bootout system/<label>` and moves its plist to `/Library/Application Support/dynacom-filedeck/legacy-plist-backup/`.
- Loads the new agent with `launchctl bootstrap gui/<uid>` and waits up to 15 seconds for `http://127.0.0.1:<PORT>/healthz`.
- Never deletes the index, the config or the old binary.
- Is idempotent: run it again at any time. With no old plist it writes a default agent plist (node name, root `/`, index in `~/Library/Application Support/dynacom-filedeck/index`, port 8080).

The old daemon often ran as root. If the index folder is not writable by your user, the helper warns and prints `sudo chown -R <user> <index folder>`.

### When sudo is needed

The app cannot show a password prompt. When the helper has no passwordless `sudo` and no terminal, it writes the LaunchAgent, does not load it, prints the exact `sudo` commands and exits with code 10. The app shows them in the card. Run them in Terminal, then press **Replace legacy daemon** again.

### Roll back

```sh
launchctl bootout gui/$(id -u)/solutions.dynacom.filedeck.agent
rm ~/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist
sudo cp "/Library/Application Support/dynacom-filedeck/legacy-plist-backup/"*.plist /Library/LaunchDaemons/
sudo launchctl bootstrap system /Library/LaunchDaemons/<the restored plist>
```

## Settings card

On macOS, Settings shows a **MacBook Daemon** card with:

- whether the legacy standalone daemon is detected,
- whether the daemon inside `FileDeck.app` runs (checks `GET /healthz` on `127.0.0.1:$PORT`, default 8080),
- **Start** and **Stop** for the bundled daemon (`launchctl kickstart` and `launchctl bootout`),
- **Replace legacy daemon** (or **Install app daemon** when there is no legacy daemon).

The `macbook-ops apply` path must stop installing the old daemon, or it can bring it back.
