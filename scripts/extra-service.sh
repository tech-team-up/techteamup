#!/usr/bin/env bash
# Runs one of TechTeamUp's optional services (transcribe = voice notes typed up by your own Whisper,
# voice = voice calls) as a service for your user, after its setup.sh has installed it:
#   transcribe/setup.sh --service      or      voice/setup.sh --service
# It keeps the service's settings in its own env file beside the app's (made the first time, with a
# new random token, readable by you only), installs the systemd --user unit with this checkout's real
# paths, starts it and prints what to enter in Admin settings > Connections.
# TTU_NAME: the install's name when it was installed under another one (install.sh --name).
set -euo pipefail
KIND="${1:?transcribe or voice}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NAME="${TTU_NAME:-techteamup}"
CONF="${XDG_CONFIG_HOME:-$HOME/.config}/$NAME"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT="$NAME-$KIND.service"
ENV_FILE="$CONF/$KIND.env"
case "$KIND" in
  transcribe) PORT_VAR=TRANSCRIBE_PORT; TOKEN_VAR=TRANSCRIBE_TOKEN; PORT_DEFAULT=3141; WHAT="Voice notes typed up" ;;
  voice) PORT_VAR=VOICE_PORT; TOKEN_VAR=VOICE_TOKEN; PORT_DEFAULT=3142; WHAT="Voice calls" ;;
  *) echo "transcribe or voice" >&2; exit 2 ;;
esac
token() { od -An -N32 -tx1 /dev/urandom | tr -d ' \n'; }
get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1; }

mkdir -p "$CONF"
if [ ! -f "$ENV_FILE" ]; then
  umask 077
  {
    echo "# $WHAT for TechTeamUp: https://techteamup.com/docs/settings-and-connections/#optional-extras"
    echo "$TOKEN_VAR=$(token)"
    echo "$PORT_VAR=$PORT_DEFAULT"
    if [ "$KIND" = voice ]; then
      app_port="$(sed -n 's/^PORT=//p' "$CONF/app.env" 2>/dev/null | tail -1)"
      echo "APP_INTERNAL_URL=http://127.0.0.1:${app_port:-3140}"
      echo "# How the call reaches its model: a Claude login on this machine (~/.claude/.credentials.json,"
      echo "# from Claude Code) is used when there is one; otherwise give an Anthropic API key."
      echo "# ANTHROPIC_API_KEY="
      echo "# Hearing and voice: hosted keys keep calls quick, and are the better choice without a GPU."
      echo "# Without them the service's own local models are used."
      echo "# DEEPGRAM_API_KEY="
      echo "# ELEVENLABS_API_KEY="
    fi
  } > "$ENV_FILE"
  umask 022
  echo "Settings: $ENV_FILE (a new token was made)"
elif [ -z "$(get "$TOKEN_VAR")" ]; then
  echo "$TOKEN_VAR=$(token)" >> "$ENV_FILE"
fi
PORT="$(get "$PORT_VAR")"; PORT="${PORT:-$PORT_DEFAULT}"

if command -v systemctl > /dev/null 2>&1 && systemctl --user show-environment > /dev/null 2>&1; then
  mkdir -p "$UNIT_DIR"
  if [ -L "$UNIT_DIR/$UNIT" ]; then
    echo "$UNIT_DIR/$UNIT is a link you made yourself: left as it is."
  else
    sed -e "s#%h/projects/techteamup#$ROOT#g" -e "s#%h/.config/techteamup#$CONF#g" "$ROOT/deploy/techteamup-$KIND.service" > "$UNIT_DIR/$UNIT"
  fi
  systemctl --user daemon-reload
  systemctl --user enable --quiet "$UNIT"
  systemctl --user restart "$UNIT"
  echo "Started $UNIT (logs: journalctl --user -u $UNIT -f)."
  # The first start loads the models, which takes a while on a small machine.
  for _ in $(seq 1 90); do curl -fsS -m 2 "http://127.0.0.1:$PORT/health" > /dev/null 2>&1 && break; sleep 2; done
  curl -fsS -m 2 "http://127.0.0.1:$PORT/health" > /dev/null 2>&1 || echo "It hasn't answered yet: check the log above before connecting it."
else
  echo "No systemd user services here. Start it yourself, with the settings in $ENV_FILE:"
  [ "$KIND" = voice ] && echo "  set -a; . $ENV_FILE; set +a; $ROOT/voice/run.sh" || echo "  set -a; . $ENV_FILE; set +a; $ROOT/transcribe/.venv/bin/python $ROOT/transcribe/server.py"
fi

cat <<EOF

Now connect it in TechTeamUp: Account > Admin settings > Connections > $WHAT.
  Address: http://127.0.0.1:$PORT
  Token:   $(get "$TOKEN_VAR")
EOF
