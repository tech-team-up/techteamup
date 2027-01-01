#!/usr/bin/env bash
# TechTeamUp installer. Installs or updates TechTeamUp for the current user and runs it as a service.
#
#   curl -fsSL https://raw.githubusercontent.com/tech-team-up/techteamup/main/scripts/install.sh | bash
#
# Run it again at any time to update: your settings and data are kept, and the voice services you
# set up are updated with it. Nothing needs root: Node.js is downloaded into the install's own folder
# when the system's is missing or older than 24.
#
# Options (flags, or the TTU_* variables of the same name):
#   --name NAME      a name for this install (default techteamup): its folder, config and service
#   --port PORT      the port it listens on (default 3140)
#   --host HOST      the address it listens on (default 0.0.0.0, every network interface; use
#                    127.0.0.1 when a proxy on this machine puts HTTPS in front of it)
#   --url URL        its public address, e.g. https://tasks.example.com (default: set in the setup)
#   --repo REPO      where the code comes from (a git URL or path; default the public repo)
#   --ref REF        the branch or tag (default main)
#   --no-service     install only; print how to start it instead of making a service
#
# Linux with systemd runs it as a user service (systemctl --user). Elsewhere it is installed and you
# are told how to start it; on macOS and Windows the container image is the easy route (https://techteamup.com/docs/install/#docker).
set -euo pipefail

# All of it in one function, called on the last line: piped into bash, the whole script is read
# before anything runs (a command reading standard input can't swallow the rest of it).
main() {
NAME="${TTU_NAME:-techteamup}"
PORT="${TTU_PORT:-3140}"
HOST="${TTU_HOST:-0.0.0.0}"
URL="${TTU_URL:-}"
REPO="${TTU_REPO:-https://github.com/tech-team-up/techteamup.git}"
REF="${TTU_REF:-main}"
SERVICE=1
NODE_MAJOR=26  # downloaded when this computer has none it can use
NODE_MIN=24    # the oldest one already here that is accepted
PORT_GIVEN="${TTU_PORT:+1}"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="${2:?--name needs a value}"; shift 2 ;;
    --port) PORT="${2:?--port needs a value}"; PORT_GIVEN=1; shift 2 ;;
    --host) HOST="${2:?--host needs a value}"; shift 2 ;;
    --url) URL="${2:?--url needs a value}"; shift 2 ;;
    --repo) REPO="${2:?--repo needs a value}"; shift 2 ;;
    --ref) REF="${2:?--ref needs a value}"; shift 2 ;;
    --no-service) SERVICE=0; shift ;;
    -h|--help) sed -n '2,23p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (try --help)" ;;
  esac
done

[[ "$NAME" =~ ^[a-z][a-z0-9-]{0,39}$ ]] || die "--name: lowercase letters, digits and dashes, starting with a letter"
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port: a number from 1 to 65535"
if [ -n "$URL" ]; then [[ "$URL" =~ ^https?://[^/]+/?$ ]] || die "--url: an address like https://tasks.example.com"; URL="${URL%/}"; fi
[ "$(id -u)" -ne 0 ] || die "run this as the user who will own TechTeamUp, not as root"
[ -d "$REPO" ] && REPO="file://$(cd "$REPO" && pwd)"
export NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false
for c in curl tar; do command -v "$c" >/dev/null || die "$c is needed (install it with your package manager)"; done

HOME_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/$NAME"
APP_DIR="$HOME_DIR/app"
DATA_DIR="$HOME_DIR/data"
NODE_DIR="$HOME_DIR/node"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/$NAME"
ENV_FILE="$CONF_DIR/app.env"
MARK="# Made by the TechTeamUp install script."
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

# Another TechTeamUp (set up by hand) may already use this config folder: never take it over.
if [ -f "$ENV_FILE" ] && ! grep -qF "$MARK" "$ENV_FILE"; then
  die "$ENV_FILE belongs to a TechTeamUp set up another way. Install this one under another name: --name techteamup2"
fi

# --- Node.js ---------------------------------------------------------------------------------------
node_ok() { "$1" -e "process.exit(+process.versions.node.split('.')[0] >= $NODE_MIN ? 0 : 1)" 2>/dev/null; }
NODE=""
if [ -x "$NODE_DIR/bin/node" ] && node_ok "$NODE_DIR/bin/node"; then NODE="$NODE_DIR/bin/node"
elif command -v node >/dev/null && node_ok "$(command -v node)"; then NODE="$(command -v node)"
fi
# The system's package manager never updates a copy downloaded here, so each run brings it to the newest
# release of its line. With nodejs.org out of reach, the copy already here stays.
fetch_node() {
  local base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x" file
  curl -fsSL --connect-timeout 15 "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || return 1
  file="$(grep -oE "node-v[0-9.]+-$os-$arch\.tar\.gz" "$tmp/SHASUMS256.txt" | head -1)" || true
  [ -n "$file" ] || { note "no Node.js download found for $os-$arch"; return 1; }
  [ -n "$NODE" ] && [ "$file" = "node-$("$NODE" -v)-$os-$arch.tar.gz" ] && return 0
  say "Downloading Node.js $NODE_MAJOR (only for TechTeamUp, in $NODE_DIR)"
  curl -fsSL "$base/$file" -o "$tmp/$file" || return 1
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c --status) || die "the Node.js download did not match its checksum"
  rm -rf "$NODE_DIR.new" && mkdir -p "$NODE_DIR.new" && tar -xzf "$tmp/$file" -C "$NODE_DIR.new" --strip-components=1 || return 1
  rm -rf "$NODE_DIR" && mv "$NODE_DIR.new" "$NODE_DIR"
}
if [ -z "$NODE" ] || [ "$NODE" = "$NODE_DIR/bin/node" ]; then
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) die "no Node.js $NODE_MIN+ here: install it, then run this again" ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) die "no Node.js $NODE_MIN+ for $(uname -m): install it, then run this again" ;; esac
  tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
  if fetch_node; then NODE="$NODE_DIR/bin/node"
  elif [ -n "$NODE" ]; then note "Couldn't check for a newer Node.js, so this one stays"
  else die "couldn't download Node.js (above): run this again, or install Node.js $NODE_MIN or newer first"
  fi
fi
NODE_BIN="$(dirname "$NODE")"
export PATH="$NODE_BIN:$PATH"
note "Node.js $("$NODE" -v) at $NODE"

# --- The code ---------------------------------------------------------------------------------------
mkdir -p "$HOME_DIR" "$DATA_DIR" "$CONF_DIR"
# Only this user can read the install: its database, keys and settings.
chmod 700 "$HOME_DIR" "$DATA_DIR" "$CONF_DIR"
UPDATE=0
# A fresh copy of the code takes the old one's place. What setup.sh installed for the optional
# services is in that folder and isn't part of the code, so it moves across: it takes minutes and
# gigabytes to make again, and without it a running service can't start.
swap_code() {
  local p
  for p in voice/.venv voice/.venv-pocket voice/models transcribe/.venv transcribe/models whatsapp/node_modules; do
    if [ -d "$APP_DIR/$p" ] && [ ! -e "$APP_DIR.new/$p" ]; then mkdir -p "$APP_DIR.new/${p%/*}" && mv "$APP_DIR/$p" "$APP_DIR.new/$p"; fi
  done
  rm -rf "$APP_DIR" && mv "$APP_DIR.new" "$APP_DIR"
}
if [ -d "$APP_DIR/.git" ]; then
  UPDATE=1
  say "Updating TechTeamUp in $APP_DIR"
  command -v git >/dev/null || die "git is needed to update (install it with your package manager)"
  git -C "$APP_DIR" fetch --quiet --depth 1 origin "$REF"
  git -C "$APP_DIR" reset --quiet --hard FETCH_HEAD
elif command -v git >/dev/null; then
  say "Downloading TechTeamUp into $APP_DIR"
  if [ -d "$APP_DIR" ]; then UPDATE=1; fi  # installed when this machine had no git
  rm -rf "$APP_DIR.new"
  git clone --quiet --depth 1 --branch "$REF" "$REPO" "$APP_DIR.new"
  swap_code
else
  [[ "$REPO" =~ ^https://github\.com/([^/]+)/([^/.]+)(\.git)?$ ]] || die "git is needed to download from $REPO"
  say "Downloading TechTeamUp into $APP_DIR (no git here: updates will download it again)"
  rm -rf "$APP_DIR.new" && mkdir -p "$APP_DIR.new"
  curl -fsSL "https://codeload.github.com/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}/tar.gz/$REF" | tar -xz -C "$APP_DIR.new" --strip-components=1
  if [ -d "$APP_DIR" ]; then UPDATE=1; fi
  swap_code
fi
VERSION="$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo "$REF")"

missing_tools=""
for t in ffmpeg pdftoppm; do command -v "$t" >/dev/null || missing_tools="$missing_tools $t"; done
if [ -n "$missing_tools" ]; then
  say "Recommended:$missing_tools not found. Install ffmpeg and poppler-utils with your package manager so PDFs open as pages and videos and voice notes get previews (https://techteamup.com/docs/install/)."
fi
say "Installing its packages (a minute or two the first time)"
# Ready-built native modules, so no compiler is needed (scripts/check-native.js says why).
(cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null) || die "npm could not install the packages (above). Run the script again; if it fails the same way, see https://techteamup.com/docs/install/"
(cd "$APP_DIR" && "$NODE" scripts/check-native.js >/dev/null) || die "its packages don't run on this machine (above): see https://techteamup.com/docs/install/, or use the container image"

# --- Settings ---------------------------------------------------------------------------------------
# Only what the app needs to start. Its secrets are made on first start beside the database, and
# everything else (the agent, alerts, names) is set in the app.
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  {
    echo "$MARK"
    echo "# Most settings are in the app (Account > Admin settings). This file is only where it runs; see .env.example."
    echo "PORT=$PORT"
    echo "HOST=$HOST"
    echo "DB_PATH=$DATA_DIR/techteamup.db"
    echo "BACKUP_DIR=$HOME_DIR/backups"
    echo "CONFIG_DIR=$CONF_DIR"
    [ -n "$URL" ] && echo "APP_BASE_URL=$URL"
  } > "$ENV_FILE"
  umask 022
  note "Settings: $ENV_FILE"
else
  # An update keeps the file; a flag given now still changes its line.
  setline() { if grep -q "^$1=" "$ENV_FILE"; then sed -i.bak "s|^$1=.*|$1=$2|" "$ENV_FILE" && rm -f "$ENV_FILE.bak"; else echo "$1=$2" >> "$ENV_FILE"; fi; }
  [ -n "$PORT_GIVEN" ] && setline PORT "$PORT" || true
  setline CONFIG_DIR "$CONF_DIR"
  [ -n "$URL" ] && setline APP_BASE_URL "$URL" || true
  PORT="$(sed -n 's/^PORT=//p' "$ENV_FILE" | tail -1)"; PORT="${PORT:-3140}"
fi
chmod 600 "$ENV_FILE"

# --- The service ------------------------------------------------------------------------------------
health() { curl -fsS -m 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; }
# The optional services (voice/, transcribe/, whatsapp/) run beside the app from its folder, each as a service
# of its own once its setup.sh --service has run. An update changes their code too, so each one that is
# switched on is restarted, after setting it up again when what it installs has changed (or was never
# noted). One that can't be updated keeps running as it was and never stops the app's own update.
# The first release of the WhatsApp reader called it techteamup-whatsapp whatever the install was called.
# Its setup.sh moves it to this install's name, where update_extra looks for it.
name_reader() {
  local dir="$APP_DIR/whatsapp" before
  [ "$NAME" != techteamup ] && [ -f "$dir/setup.sh" ] || return 0
  [ "$(systemctl --user show -p WorkingDirectory --value techteamup-whatsapp.service 2>/dev/null || true)" = "$dir" ] || return 0
  # One you switched off stays off. A move cut short has switched it off too, and is finished.
  systemctl --user is-enabled --quiet techteamup-whatsapp.service 2>/dev/null || [ -e "$CONF_DIR/whatsapp.moving" ] || return 0
  say "Moving WhatsApp reading to this install's own name"
  before="$(cat "$CONF_DIR/app.env")"
  TTU_NAME="$NAME" bash "$dir/setup.sh" --service </dev/null || note "WhatsApp reading was not moved (above). Everything else is updated."
  [ "$before" = "$(cat "$CONF_DIR/app.env")" ] || systemctl --user restart "$NAME.service"
}
update_extra() {
  local kind="$1" what="$2" unit="$NAME-$1.service" dir="$APP_DIR/$1" mark="$APP_DIR/$1/.venv/.set-up" want k v
  [ "$kind" != whatsapp ] || mark="$dir/node_modules/.set-up"
  systemctl --user is-enabled --quiet "$unit" 2>/dev/null || return 0
  # Only the one that runs from this install's folder (a unit of your own may run another checkout's).
  [ "$(systemctl --user show -p WorkingDirectory --value "$unit")" = "$dir" ] || return 0
  want="$({ cat "$dir"/setup.sh "$dir"/requirements*.txt "$dir"/*.pins "$dir"/models.sha256 "$dir"/package-lock.json 2>/dev/null || true; [ "$kind" != whatsapp ] || "$NODE" -v; } | sha256sum)"
  if [ "$(cat "$mark" 2>/dev/null || true)" != "$want" ]; then
    say "Updating $what (it can take a few minutes)"
    if ! (
      # The model named in its settings, and the build it has now (GPU or not), stay as they are.
      for k in WHISPER_MODEL VOICE_STT_MODEL; do
        v="$(sed -n "s/^$k=//p" "$CONF_DIR/$kind.env" 2>/dev/null | tail -1 | tr -d "\"'")"
        [ -z "$v" ] || export "$k=$v"
      done
      if [ -z "${VOICE_GPU:-}" ] && [ -x "$dir/.venv/bin/python" ]; then
        VOICE_GPU=0
        for v in "$dir"/.venv/lib/python3*/site-packages/onnxruntime_gpu-*; do if [ -e "$v" ]; then VOICE_GPU=1; fi; done
        export VOICE_GPU
      fi
      bash "$dir/setup.sh" >/dev/null </dev/null
    ); then
      note "$what couldn't be updated (above), so it runs as it was. Try again with: TTU_NAME=$NAME $dir/setup.sh --service"
      return 0
    fi
    printf '%s' "$want" > "$mark"
  fi
  systemctl --user restart "$unit" && note "$what: restarted on the new version" || note "$what didn't restart: journalctl --user -u $unit"
}
START_CMD="cd '$APP_DIR' && set -a && . '$ENV_FILE' && set +a && '$NODE' src/server.js"
if [ "$SERVICE" = 1 ] && command -v systemctl >/dev/null && systemctl --user show-environment >/dev/null 2>&1; then
  if [ "$UPDATE" = 0 ] && health; then die "something already answers on port $PORT: pick another with --port"; fi
  say "Setting it up as a service: $NAME (systemctl --user)"
  mkdir -p "$UNIT_DIR"
  # Its own slice keeps the app's memory, and its database file in the host's file cache, from being
  # taken back when the host runs short (src/memprotect.js): a hard floor (MemoryMin), on the slice so
  # it also covers what the service read before a restart. A quarter of the machine's memory at most.
  # MemorySwapMax=0: nothing in the slice goes to swap. With the database in memory (DB_RAM_DIR) its
  # pages are tmpfs pages, which swap like any program's memory once the slice holds more than
  # MemoryMin; a read or write of a swapped-out page then waits on the disk on the app's thread.
  # (A slice name has no dashes: a dash would put it inside another slice.)
  SLICE="$(printf '%s' "$NAME" | tr -cd 'A-Za-z0-9_').slice"
  MEM_KB=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
  MIN_MB=3072
  [ "${MEM_KB:-0}" -gt 0 ] && [ $((MEM_KB / 4096)) -lt $MIN_MB ] && MIN_MB=$((MEM_KB / 4096))
  cat > "$UNIT_DIR/$SLICE" <<EOF
[Unit]
Description=TechTeamUp ($NAME): memory kept for the app and its database

[Slice]
MemoryMin=${MIN_MB}M
MemorySwapMax=0
EOF
  cat > "$UNIT_DIR/$NAME.service" <<EOF
[Unit]
Description=TechTeamUp ($NAME)
After=network-online.target

[Service]
Slice=$SLICE
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE src/server.js
Restart=always
RestartSec=3
# Last in line for an out-of-memory kill. A user manager holds this at its own floor (100, against 200
# for every other user service); a system manager allows the full value.
OOMScoreAdjust=-900

[Install]
WantedBy=default.target
EOF
  cat > "$UNIT_DIR/$NAME-backup.service" <<EOF
[Unit]
Description=TechTeamUp ($NAME) nightly database backup

[Service]
Type=oneshot
WorkingDirectory=$APP_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE scripts/backup.js
EOF
  cat > "$UNIT_DIR/$NAME-backup.timer" <<EOF
[Unit]
Description=TechTeamUp ($NAME) nightly database backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=900
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --quiet "$NAME.service" "$NAME-backup.timer"
  systemctl --user restart "$NAME.service"
  systemctl --user start "$NAME-backup.timer"
  # Keep running after logging out, and start when the machine starts.
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || echo no)" != yes ]; then
    loginctl enable-linger "$USER" 2>/dev/null || note "To keep it running after you log out, ask an admin to run: sudo loginctl enable-linger $USER"
  fi
  for _ in $(seq 1 60); do health && break; sleep 1; done
  health || { journalctl --user -u "$NAME" -n 30 --no-pager 2>/dev/null || true; die "it did not start (the log is above)"; }
  if [ "$UPDATE" = 1 ]; then update_extra voice "Voice calls"; update_extra transcribe "Typing up voice notes"; name_reader; update_extra whatsapp "WhatsApp reading"; fi
  LOGS="journalctl --user -u $NAME -f"
  # earlyoom ignores the memory floor and kills by size, so the app (often the biggest program) goes first
  # unless it is on its avoid list. Only root can change that list (docs/internals.md, Host settings).
  if command -v earlyoom >/dev/null 2>&1 && ! grep -qs "techteamup" /etc/default/earlyoom; then
    note "earlyoom runs here: ask an admin to add techteamup.* to its --avoid list in /etc/default/earlyoom, or it can kill the app when memory runs short"
  fi
  # Programs asking for huge pages move the app's memory themselves, at their own priority, and on a busy
  # machine they stop halfway while the app waits. Only root can hand that to the kernel's own thread
  # (docs/internals.md, Host settings).
  if grep -qsE '\[(always|madvise|defer\+madvise)\]' /sys/kernel/mm/transparent_hugepage/defrag; then
    note "If this machine also runs other busy programs, they can freeze the app for seconds. An admin can stop that: echo 'w /sys/kernel/mm/transparent_hugepage/defrag - - - - defer' | sudo tee /etc/tmpfiles.d/hugepages.conf && sudo systemd-tmpfiles --create hugepages.conf"
  fi
else
  [ "$SERVICE" = 1 ] && note "No systemd user services here, so it is not set up as a service."
  say "Installed. Start it with:"
  note "$START_CMD"
  note "(or run it in Docker instead: https://techteamup.com/docs/install/#docker)"
  exit 0
fi

# --- Done ---------------------------------------------------------------------------------------------
say "TechTeamUp $VERSION is running on port $PORT"
CODE="$(cat "$DATA_DIR/setup-code" 2>/dev/null || true)"
if [ -n "$CODE" ]; then
  if [ -n "$URL" ]; then at=("$URL"); else
    at=("http://localhost:$PORT")
    if [ "$HOST" != 127.0.0.1 ]; then
      for ip in $(hostname -I 2>/dev/null || true); do [[ "$ip" =~ ^[0-9.]+$ ]] && at+=("http://$ip:$PORT"); done
    fi
  fi
  echo
  echo "  Finish setting it up in your browser:"
  for a in "${at[@]}"; do echo "    $a/setup?code=$CODE"; done
  echo
  note "The code works once, to create your admin login. Phone notifications need HTTPS in front of it (https://techteamup.com/docs/security/#https)."
else
  note "Open it at ${URL:-http://localhost:$PORT}"
fi
note "Logs: $LOGS"
note "Update: run this script again. Your data is in $DATA_DIR."
}

main "$@"
