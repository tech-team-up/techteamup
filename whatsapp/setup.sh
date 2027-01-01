#!/usr/bin/env bash
# Installs the WhatsApp reader beside the app. --service also makes the shared key and starts it. An update of
# TechTeamUp (scripts/install.sh) runs this again by itself where the service is on, then restarts it.
# TTU_NAME: the install's name when it was installed under another one (install.sh --name).
set -euo pipefail
cd "$(dirname "$0")"
# Beside the packages in use, which it takes the place of only once they are all there.
rm -rf .new; mkdir .new; trap 'rm -rf "$PWD/.new"' EXIT
cp package.json package-lock.json .new/
(cd .new && npm ci --omit=dev --no-audit --no-fund)
rm -rf node_modules; mv .new/node_modules node_modules
[ "${1:-}" = --service ] || { echo "Installed. Run whatsapp/setup.sh --service to start it as a service."; exit 0; }

name="${TTU_NAME:-techteamup}"
base="${XDG_CONFIG_HOME:-$HOME/.config}"
conf="$base/$name"
units="$base/systemd/user"
unit="$name-whatsapp.service"
[ -f "$conf/app.env" ] || echo "No settings at $conf/app.env yet. If TechTeamUp was installed under another name, run: TTU_NAME=<name> whatsapp/setup.sh --service"
umask 077
mkdir -p "$conf" "$units"
get() { sed -n "s/^$1=//p" "$2" 2>/dev/null | tail -1 || true; }

# The first release knew no other name, so an install made with --name got its reader as techteamup-whatsapp.
# One that runs from this folder becomes $name-whatsapp, with its key, links and messages. What the old one ran
# on is removed last, once the new one answers, so a move cut short is finished by the next run.
of() { systemctl --user show -p "$1" --value "${2:-techteamup-whatsapp.service}" 2>/dev/null || true; }
old="" spent=()
if [ "$name" != techteamup ]; then
  dir="$(of WorkingDirectory)"
  [ -z "$dir" ] || [ "$(cd "$dir" 2>/dev/null && pwd -P)" != "$(pwd -P)" ] || old="$(of FragmentPath)"
fi
if [ -n "$old" ]; then
  was="$HOME/.config/techteamup/whatsapp.env"
  stay() { echo "Nothing was moved. The WhatsApp reader here is called techteamup-whatsapp, and $1. Ask for help at https://github.com/tech-team-up/techteamup/issues"; exit 1; }
  # Only as the first release left it: anything else is somebody's own doing, and theirs to move.
  [ "$(of EnvironmentFiles)" = "$was (ignore_errors=no)" ] && [ -z "$(of DropInPaths)" ] || stay "its service has been changed by hand"
  ! grep -qsvxE 'WHATSAPP_READER_(KEY=[0-9a-f]{64}|PORT=[0-9]+)' "$was" || stay "its settings in $was have been changed by hand"
  dir="$(sed -n 's/^WorkingDirectory=//p' "$units/$unit" 2>/dev/null | tail -1 || true)"
  [ -z "$dir" ] || [ "$(cd "$dir" 2>/dev/null && pwd -P)" = "$(pwd -P)" ] && [ -z "$(of DropInPaths "$unit")" ] || stay "$unit already runs something else"
  key="$(get WHATSAPP_READER_KEY "$was")"
  # Its first setup gave the key to the install called techteamup, real or not, and others could copy it.
  for f in "$base"/*/app.env; do
    [ "$f" != "$conf/app.env" ] && [ -n "$key" ] && grep -qsF "$key" "$f" || continue
    if grep -qvE '^[[:space:]]*(#|$)|^WHATSAPP_READER_(URL|KEY)=' "$f"; then
      stay "another TechTeamUp uses it too ($f), so this can't tell whose WhatsApp links it holds"
    fi
    spent+=("$f") # only the reader's own lines: a later install of that name would take it for its own
  done
  mine="$HOME/.local/share/$name-whatsapp" first="$HOME/.local/share/techteamup-whatsapp"
  own="$(get WHATSAPP_READER_KEY "$conf/whatsapp.env")"
  : > "$conf/whatsapp.moving" # so an update finishes a move cut short, and leaves a reader you switched off alone
  if [ -n "$own" ] && [ "$own" != "$key" ] && [ "$own" = "$(get WHATSAPP_READER_KEY "$conf/app.env")" ]; then
    systemctl --user disable --now techteamup-whatsapp.service
    # Out of the places a later install called techteamup would look in, or it would carry on with these links.
    aside="$mine.older-$(date +%s)"; mkdir -p "$aside"
    [ ! -d "$first" ] || mv "$first" "$aside/"
    [ ! -f "$was" ] || mv "$was" "$aside/"
    rm -f "$old" ${spent[@]+"${spent[@]}"} "$conf/whatsapp.moving"; old=""
    systemctl --user daemon-reload
    echo "TechTeamUp already uses a reader called $name-whatsapp, so the older one is switched off. What it kept is in $aside: delete it if nobody needs it."
    systemctl --user is-enabled --quiet "$unit" || { echo "$unit was switched off and stays off. Run this again to switch it on."; exit 0; }
  else
    systemctl --user disable --now techteamup-whatsapp.service
    ! systemctl --user is-active --quiet "$unit" || systemctl --user stop "$unit"
    if [ -d "$first" ]; then
      if [ -e "$mine" ]; then aside="$mine.before-$(date +%s)"; mv "$mine" "$aside"; echo "A second reader had been started. What it kept is now in $aside: delete it if nobody needs it."; fi
      mv "$first" "$mine"
    fi
    if [ -n "$key" ]; then
      { cat "$was"; echo "WHATSAPP_READER_DIR=$mine"; } > "$conf/whatsapp.env.new"
      mv "$conf/whatsapp.env.new" "$conf/whatsapp.env"
      spent+=("$was")
    fi
  fi
fi
if [ -z "$(get WHATSAPP_READER_KEY "$conf/whatsapp.env")" ]; then
  key="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  printf 'WHATSAPP_READER_KEY=%s\nWHATSAPP_READER_PORT=%s\n' "$key" "${WHATSAPP_READER_PORT:-3147}" >> "$conf/whatsapp.env"
  # An install under another name keeps its links apart.
  [ "$name" = techteamup ] || printf 'WHATSAPP_READER_DIR=%s\n' "$HOME/.local/share/$name-whatsapp" >> "$conf/whatsapp.env"
fi
key="$(get WHATSAPP_READER_KEY "$conf/whatsapp.env")"
port="$(get WHATSAPP_READER_PORT "$conf/whatsapp.env")"
touch "$conf/app.env"
if [ -n "$old" ] && { [ "$(get WHATSAPP_READER_KEY "$conf/app.env")" != "$key" ] || [ "$(get WHATSAPP_READER_URL "$conf/app.env")" != "http://127.0.0.1:${port:-3147}" ]; }; then
  { grep -vE '^WHATSAPP_READER_(URL|KEY)=' "$conf/app.env" || true; } > "$conf/app.env.new"
  mv "$conf/app.env.new" "$conf/app.env"
fi
grep -q '^WHATSAPP_READER_KEY=' "$conf/app.env" || printf '\nWHATSAPP_READER_URL=http://127.0.0.1:%s\nWHATSAPP_READER_KEY=%s\n' "${port:-3147}" "$key" >> "$conf/app.env"
sed -e "s|%h/projects/techteamup/whatsapp|$PWD|" -e "s|%h/.config/techteamup/|$conf/|" -e "s|/usr/bin/node|$(command -v node)|" ../deploy/techteamup-whatsapp.service > "$units/$unit"
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
if [ -n "$old" ]; then
  ok=""
  for _ in $(seq 1 60); do
    if printf 'header = "Authorization: Bearer %s"\n' "$key" | curl -fsS -m 2 -o /dev/null -K - "http://127.0.0.1:${port:-3147}/person-1" 2>/dev/null && systemctl --user is-active --quiet "$unit"; then ok=1; break; fi
    sleep "${WAIT:-1}"
  done
  [ -n "$ok" ] || { echo "$unit doesn't answer yet (journalctl --user -u $unit). Run this again to finish the move."; exit 1; }
  rm -f "$old" ${spent[@]+"${spent[@]}"}
  [ "${#spent[@]}" = 0 ] || rmdir "$(dirname "$was")" 2>/dev/null || true
  rm -f "$conf/whatsapp.moving"
  systemctl --user daemon-reload
  echo "The WhatsApp reader was called techteamup-whatsapp. It is now $unit."
fi
echo "The WhatsApp reader is running. Restart TechTeamUp, then open My settings > WhatsApp."
