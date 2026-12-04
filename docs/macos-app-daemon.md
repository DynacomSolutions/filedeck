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
3. Apply: run the same command without `--dry-run`. The app has no button for this step.
4. Grant Full Disk Access: System Settings, Privacy & Security, Full Disk Access, add `FileDeck.app`. Then run `launchctl kickstart -k gui/$(id -u)/solutions.dynacom.filedeck.agent`.

What the helper does:

- Copies the old plist, so all arguments and environment (`FILEDECK_*`, `PORT`, index folder, token file) stay. Only the binary path and label change. `KeepAlive` and `RunAtLoad` are true. Root-only keys (`UserName`, `GroupName`) are removed. Logs go to `~/Library/Logs/FileDeck/`.
- Unloads the old daemon with `sudo launchctl bootout system/<label>` and moves its plist to `/Library/Application Support/dynacom-filedeck/legacy-plist-backup/`.
- Loads the new agent with `launchctl bootstrap gui/<uid>` and waits up to 15 seconds for `http://127.0.0.1:<PORT>/healthz`.
- Never deletes the index, the config or the old binary.
- Is idempotent: run it again at any time. With no old plist it writes a default agent plist (node name, root `/`, index in `~/Library/Application Support/dynacom-filedeck/index`, port 8080).

The old daemon often ran as root. If the index folder is not writable by your user, the helper warns and prints `sudo chown -R <user> <index folder>`.

### When sudo is needed

The app cannot show a password prompt. When the helper has no passwordless `sudo` and no terminal, it writes the LaunchAgent, does not load it, prints the exact `sudo` commands and exits with code 10. The app shows them in the card. Run them in Terminal, then run the command again.

### Roll back

```sh
launchctl bootout gui/$(id -u)/solutions.dynacom.filedeck.agent
rm ~/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist
sudo cp "/Library/Application Support/dynacom-filedeck/legacy-plist-backup/"*.plist /Library/LaunchDaemons/
sudo launchctl bootstrap system /Library/LaunchDaemons/<the restored plist>
```

## Sharing card

The migration has no UI. Sharing is automatic and has no **Start** or **Stop** button. The Settings sharing card shows a read-only summary (`Private — not shared with any server`, or `Sharing with <server names>`), a red line for each server whose sharing failed, the shared folder and **Save folder**. A new shared folder restarts every running sharing service.

Each server that has **Share this device** on gets its own bundled `filedeckd` child process of the app. It has the agent token of that server, its own port and its own state folder (`sharing/<server id>` in the app config folder), so two servers never share a database. Turning the switch off, or removing the server, stops only that process. The app starts the services of all shared servers at launch and stops them all when it quits. A server with a missing or short agent token (under 16 characters) gets no service and shows the error on its card.

The app does not use the LaunchAgent for sharing. The migration still installs it for the old daemon path.

The `macbook-ops apply` path must stop installing the old daemon, or it can bring it back.
