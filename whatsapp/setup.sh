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
# One that runs from this folder is this install's own, and becomes $name-whatsapp with its key, links and
# messages. Its unit file goes last, so a move cut short is finished by the next run.
was="$base/techteamup"
old=""
if [ "$name" != techteamup ]; then
  for f in "$HOME/.config/systemd/user/techteamup-whatsapp.service" "$units/techteamup-whatsapp.service"; do
    dir="$(sed -n 's/^WorkingDirectory=//p' "$f" 2>/dev/null | tail -1 || true)"
    if [ -n "$dir" ] && [ "$(cd "$dir" 2>/dev/null && pwd -P)" = "$(pwd -P)" ]; then old="$f"; break; fi
  done
fi
if [ -n "$old" ]; then
  if grep -qsvE '^[[:space:]]*(#|$)|^WHATSAPP_READER_(URL|KEY)=' "$was/app.env"; then
    echo "Nothing was changed. The WhatsApp reader here is called techteamup-whatsapp, and another TechTeamUp has its settings in $was, so this can't tell whose WhatsApp links it holds."
    echo "To start this install's own reader, where people link WhatsApp again: move $old out of the way, run systemctl --user daemon-reload, then TTU_NAME=$name WHATSAPP_READER_PORT=3148 whatsapp/setup.sh --service"
    exit 1
  fi
  systemctl --user disable --now techteamup-whatsapp.service
  ! systemctl --user is-active --quiet "$unit" || systemctl --user stop "$unit"
  mine="$HOME/.local/share/$name-whatsapp"
  from="$(get WHATSAPP_READER_DIR "$was/whatsapp.env")"
  from="${from:-$HOME/.local/share/techteamup-whatsapp}"
  key="$(get WHATSAPP_READER_KEY "$conf/whatsapp.env")"
  if [ -n "$key" ] && [ "$key" = "$(get WHATSAPP_READER_KEY "$conf/app.env")" ] && [ "$key" != "$(get WHATSAPP_READER_KEY "$was/whatsapp.env")" ]; then
    # The app already works with one of its own, so that one stays.
    [ ! -d "$from" ] || echo "The reader that ran as techteamup-whatsapp is switched off. What it kept is in $from and $was/whatsapp.env: delete both if nobody needs them."
  else
    if [ -d "$from" ] && [ "$from" != "$mine" ]; then
      # A second reader started under the new name took the folder, but the app never had its key.
      if [ -e "$mine" ]; then aside="$mine.unused-$(date +%s)"; mv "$mine" "$aside"; echo "A second reader had started and was never used. Its folder is now $aside, and can be deleted."; fi
      mv "$from" "$mine"
    fi
    if [ -f "$was/whatsapp.env" ]; then
      { grep -v '^WHATSAPP_READER_DIR=' "$was/whatsapp.env" || true; echo "WHATSAPP_READER_DIR=$mine"; } > "$conf/whatsapp.env.new"
      mv "$conf/whatsapp.env.new" "$conf/whatsapp.env"
      rm "$was/whatsapp.env"
    fi
    if [ "$(get WHATSAPP_READER_KEY "$conf/app.env")" != "$(get WHATSAPP_READER_KEY "$conf/whatsapp.env")" ]; then
      { grep -vE '^WHATSAPP_READER_(URL|KEY)=' "$conf/app.env" || true; } > "$conf/app.env.new"
      mv "$conf/app.env.new" "$conf/app.env"
    fi
    # Only the reader's own lines are in it, and a later install called techteamup would take it for its own.
    rm -f "$was/app.env"
    rmdir "$was" 2>/dev/null || true
    echo "The WhatsApp reader was called techteamup-whatsapp. It is now $name-whatsapp, with everything it had."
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
grep -q '^WHATSAPP_READER_KEY=' "$conf/app.env" || printf '\nWHATSAPP_READER_URL=http://127.0.0.1:%s\nWHATSAPP_READER_KEY=%s\n' "${port:-3147}" "$key" >> "$conf/app.env"
sed -e "s|%h/projects/techteamup/whatsapp|$PWD|" -e "s|%h/.config/techteamup/|$conf/|" -e "s|/usr/bin/node|$(command -v node)|" ../deploy/techteamup-whatsapp.service > "$units/$unit"
[ -z "$old" ] || rm -f "$old"
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
echo "The WhatsApp reader is running. Restart TechTeamUp, then open My settings > WhatsApp."
