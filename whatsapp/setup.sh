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
get() { sed -n "s/^$1=//p" "$2" 2>/dev/null | tail -1; }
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
systemctl --user daemon-reload
systemctl --user enable "$unit"
systemctl --user restart "$unit"
echo "The WhatsApp reader is running. Restart TechTeamUp, then open My settings > WhatsApp."
