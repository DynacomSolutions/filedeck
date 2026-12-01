#!/usr/bin/env bash
set -euo pipefail

# Replace the old standalone FileDeck daemon on a MacBook with the filedeckd that ships inside
# FileDeck.app. Idempotent: run it again at any time.
#
#   migrate-macos-daemon.sh [--dry-run] [--app /Applications/FileDeck.app] [--port N]
#
# What it does:
#   1. Reads the old system LaunchDaemon plist (/Library/LaunchDaemons/*filedeck*.plist).
#   2. Writes ~/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist. Arguments and
#      environment (FILEDECK_*, PORT, index dir, token file) are copied; only the binary changes.
#   3. Unloads the old daemon (needs root) and moves its plist into a backup folder.
#   4. Loads the new LaunchAgent in gui/<uid> and checks /healthz.
# It never deletes the index, the config or the old binary.
#
# Exit codes: 0 done, 1 failed, 2 bad usage, 10 root rights are needed (commands are printed).

APP="/Applications/FileDeck.app"
DRY_RUN=0
PORT_OVERRIDE=""
LABEL="solutions.dynacom.filedeck.agent"
LEGACY_PLIST_DIR="${FILEDECK_LEGACY_PLIST_DIR:-/Library/LaunchDaemons}"
LEGACY_SUPPORT_DIR="${FILEDECK_LEGACY_SUPPORT_DIR:-/Library/Application Support/dynacom-filedeck}"
PLISTBUDDY="${FILEDECK_PLISTBUDDY:-/usr/libexec/PlistBuddy}"
AGENT_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/FileDeck"
AGENT_PLIST="$AGENT_DIR/$LABEL.plist"

usage() {
  sed -n '4,17p' "$0" | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --app) APP="${2:?--app needs a path}"; shift ;;
    --port) PORT_OVERRIDE="${2:?--port needs a number}"; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

APP="${APP%/}"
NEW_BIN="$APP/Contents/MacOS/filedeckd"
UID_NUM="$(id -u)"
DOMAIN="gui/$UID_NUM"

say() { printf '%s\n' "$*"; }
plan() { if [ "$DRY_RUN" = 1 ]; then say "[dry-run] $*"; else say "==> $*"; fi; }
run() {
  if [ "$DRY_RUN" = 1 ]; then say "[dry-run]   $*"; else "$@"; fi
}

if [ "$UID_NUM" = 0 ]; then
  echo "ERROR: run this as the logged-in user, not as root. It asks for sudo only where needed." >&2
  exit 2
fi

# Root runner: root as is, passwordless sudo, or sudo on a terminal. Otherwise print the command.
NEEDS_SUDO_CMDS=()
SUDO_FAILED=0
as_root() {
  if [ "$DRY_RUN" = 1 ]; then say "[dry-run]   sudo $*"; return 0; fi
  if sudo -n true 2>/dev/null; then
    sudo -n "$@"
  elif [ -t 0 ] && [ -t 1 ]; then
    sudo "$@"
  else
    local line
    line="sudo"
    for a in "$@"; do line="$line $(printf '%q' "$a")"; done
    NEEDS_SUDO_CMDS+=("$line")
    return 99
  fi
}

# Run a root step. Code 99 (no sudo available) is queued; any other failure is soft or fatal.
root_step() { # root_step <fatal|soft> cmd...
  local mode="$1" rc=0
  shift
  as_root "$@" || rc=$?
  if [ "$rc" = 99 ]; then SUDO_FAILED=1
  elif [ "$rc" != 0 ] && [ "$mode" = fatal ]; then echo "ERROR: failed: $*" >&2; exit 1
  fi
  return 0
}

pb() { "$PLISTBUDDY" "$@"; }

# --- 1. find the old daemon ---------------------------------------------------------------
LEGACY_PLISTS=()
if [ -d "$LEGACY_PLIST_DIR" ]; then
  while IFS= read -r f; do
    [ -n "$f" ] && LEGACY_PLISTS+=("$f")
  done < <(find "$LEGACY_PLIST_DIR" -maxdepth 1 -type f -iname '*filedeck*.plist' | sort)
fi

if [ "${#LEGACY_PLISTS[@]}" -gt 1 ]; then
  say "Found ${#LEGACY_PLISTS[@]} legacy plists. Using the first for settings, unloading all:"
fi
if [ "${#LEGACY_PLISTS[@]}" -eq 0 ]; then
  plan "No legacy LaunchDaemon plist in $LEGACY_PLIST_DIR (nothing to unload)."
else
  for f in ${LEGACY_PLISTS[@]+"${LEGACY_PLISTS[@]}"}; do plan "Legacy plist: $f"; done
fi
if [ -d "$LEGACY_SUPPORT_DIR" ]; then
  plan "Legacy support folder kept as is: $LEGACY_SUPPORT_DIR"
fi

if [ ! -x "$NEW_BIN" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] WARNING: $NEW_BIN is missing or not executable. Apply mode would stop here."
  else
    echo "ERROR: $NEW_BIN is missing or not executable. Install FileDeck.app in /Applications or pass --app." >&2
    exit 1
  fi
fi

# --- 2. build the new LaunchAgent plist ----------------------------------------------------
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/filedeck-migrate.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
NEW_PLIST="$STAGE/$LABEL.plist"
PORT="${PORT_OVERRIDE:-8080}"
INDEX_DIR=""

if [ "${#LEGACY_PLISTS[@]}" -gt 0 ]; then
  SRC="${LEGACY_PLISTS[0]}"
  if [ ! -x "$PLISTBUDDY" ]; then
    echo "ERROR: $PLISTBUDDY not found. Run this on the MacBook." >&2
    exit 1
  fi
  cp "$SRC" "$NEW_PLIST"
  LEGACY_LABEL="$(pb -c 'Print :Label' "$SRC" 2>/dev/null || true)"
  pb -c "Set :Label $LABEL" "$NEW_PLIST"
  pb -c "Set :ProgramArguments:0 \"$NEW_BIN\"" "$NEW_PLIST"
  # a LaunchAgent runs as the user; these keys belong to system daemons
  for key in UserName GroupName SessionCreate; do
    pb -c "Delete :$key" "$NEW_PLIST" >/dev/null 2>&1 || true
  done
  pb -c "Delete :KeepAlive" "$NEW_PLIST" >/dev/null 2>&1 || true
  pb -c "Add :KeepAlive bool true" "$NEW_PLIST"
  pb -c "Delete :RunAtLoad" "$NEW_PLIST" >/dev/null 2>&1 || true
  pb -c "Add :RunAtLoad bool true" "$NEW_PLIST"
  # old log files are often root-owned: move them to the user's log folder
  for key in StandardOutPath StandardErrorPath; do
    suffix="out"; [ "$key" = StandardErrorPath ] && suffix="err"
    pb -c "Delete :$key" "$NEW_PLIST" >/dev/null 2>&1 || true
    pb -c "Add :$key string \"$LOG_DIR/filedeckd.$suffix.log\"" "$NEW_PLIST"
  done
  if [ -z "$PORT_OVERRIDE" ]; then
    PORT="$(pb -c 'Print :EnvironmentVariables:PORT' "$NEW_PLIST" 2>/dev/null || echo 8080)"
  fi
  INDEX_DIR="$(pb -c 'Print :EnvironmentVariables:FILEDECK_INDEX_DIR' "$NEW_PLIST" 2>/dev/null || true)"
  plan "Kept from $SRC: all ProgramArguments after the binary, all EnvironmentVariables (FILEDECK_*, PORT), working directory."
  plan "Changed: Label=$LABEL, binary=$NEW_BIN, KeepAlive=true, RunAtLoad=true, logs in $LOG_DIR, user keys removed."
else
  INDEX_DIR="$HOME/Library/Application Support/dynacom-filedeck/index"
  NODE_NAME="$(scutil --get LocalHostName 2>/dev/null || hostname -s)"
  cat > "$NEW_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NEW_BIN</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>FILEDECK_NODE</key><string>$NODE_NAME</string>
    <key>FILEDECK_ROOT</key><string>/</string>
    <key>FILEDECK_INDEX_DIR</key><string>$INDEX_DIR</string>
    <key>PORT</key><string>$PORT</string>
  </dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/filedeckd.out.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/filedeckd.err.log</string>
</dict>
</plist>
EOF
  plan "No legacy plist: writing a default agent plist (node $NODE_NAME, port $PORT, index $INDEX_DIR)."
fi

if [ -n "$INDEX_DIR" ] && [ -d "$INDEX_DIR" ] && [ ! -w "$INDEX_DIR" ]; then
  say "WARNING: the index folder is not writable by $(id -un): $INDEX_DIR"
  say "         Fix once with: sudo chown -R $(id -un) '$INDEX_DIR'"
fi

HEALTH_URL="http://127.0.0.1:$PORT/healthz"

# --- 3. install the LaunchAgent (not loaded yet) -------------------------------------------
plan "Write $AGENT_PLIST"
run mkdir -p "$AGENT_DIR" "$LOG_DIR"
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run]   plist content:"
  sed 's/^/[dry-run]     /' "$NEW_PLIST"
else
  if [ -f "$AGENT_PLIST" ] && cmp -s "$NEW_PLIST" "$AGENT_PLIST"; then
    say "    (already up to date)"
  else
    cp "$NEW_PLIST" "$AGENT_PLIST"
  fi
  if command -v plutil >/dev/null 2>&1; then plutil -lint "$AGENT_PLIST" >/dev/null; fi
fi

# --- 4. unload the old daemon and move its plist aside --------------------------------------
BACKUP_DIR="$LEGACY_SUPPORT_DIR/legacy-plist-backup"
for f in ${LEGACY_PLISTS[@]+"${LEGACY_PLISTS[@]}"}; do
  label="$(pb -c 'Print :Label' "$f" 2>/dev/null || basename "$f" .plist)"
  plan "Unload legacy daemon system/$label"
  root_step soft launchctl bootout "system/$label"
  plan "Move $f to $BACKUP_DIR/ (the index and config stay in place)"
  root_step fatal mkdir -p "$BACKUP_DIR"
  root_step fatal mv -f "$f" "$BACKUP_DIR/"
done

if [ "$SUDO_FAILED" = 1 ]; then
  say ""
  say "Root rights are needed to remove the legacy daemon, and sudo cannot ask here."
  say "The new LaunchAgent is written but not loaded. Run these in Terminal, then run this script again:"
  for c in ${NEEDS_SUDO_CMDS[@]+"${NEEDS_SUDO_CMDS[@]}"}; do say "  $c"; done
  exit 10
fi

# --- 5. load the new agent and check health --------------------------------------------------
plan "Load $LABEL in $DOMAIN"
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run]   launchctl bootout $DOMAIN/$LABEL (ignore errors)"
  say "[dry-run]   launchctl bootstrap $DOMAIN $AGENT_PLIST"
  say "[dry-run]   check $HEALTH_URL for up to 15 s"
else
  launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
  launchctl bootstrap "$DOMAIN" "$AGENT_PLIST"
  ok=0
  for _ in $(seq 1 15); do
    if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" = 1 ]; then
    say "healthy: $HEALTH_URL answers 200"
  else
    echo "ERROR: $HEALTH_URL did not answer within 15 s. See $LOG_DIR/filedeckd.err.log" >&2
    exit 1
  fi
fi

say ""
say "Reminder: grant Full Disk Access to $APP in System Settings > Privacy & Security > Full Disk Access"
say "(add FileDeck.app and switch it on), then restart the daemon with: launchctl kickstart -k $DOMAIN/$LABEL"
say "If the macbook-ops apply path still installs the old daemon, remove it there too."
