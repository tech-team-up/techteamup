#!/usr/bin/env bash
# Installs the WhatsApp reader beside the app. --service also makes the shared key and starts it.
set -euo pipefail
cd "$(dirname "$0")"
npm ci --omit=dev --no-audit --no-fund
[ "${1:-}" = --service ] || { echo "Installed. Run whatsapp/setup.sh --service to start it as a service."; exit 0; }

conf="${XDG_CONFIG_HOME:-$HOME/.config}/techteamup"
units="$HOME/.config/systemd/user"
port="${WHATSAPP_READER_PORT:-3147}"
umask 077
mkdir -p "$conf" "$units"
if ! grep -qs '^WHATSAPP_READER_KEY=' "$conf/whatsapp.env"; then
  key="$(node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))')"
  printf 'WHATSAPP_READER_KEY=%s\nWHATSAPP_READER_PORT=%s\n' "$key" "$port" >> "$conf/whatsapp.env"
fi
key="$(sed -n 's/^WHATSAPP_READER_KEY=//p' "$conf/whatsapp.env" | tail -1)"
port="$(sed -n 's/^WHATSAPP_READER_PORT=//p' "$conf/whatsapp.env" | tail -1)"
touch "$conf/app.env"
grep -q '^WHATSAPP_READER_KEY=' "$conf/app.env" || printf '\nWHATSAPP_READER_URL=http://127.0.0.1:%s\nWHATSAPP_READER_KEY=%s\n' "${port:-3147}" "$key" >> "$conf/app.env"
sed -e "s|%h/projects/techteamup/whatsapp|$PWD|" -e "s|/usr/bin/node|$(command -v node)|" ../deploy/techteamup-whatsapp.service > "$units/techteamup-whatsapp.service"
systemctl --user daemon-reload
systemctl --user enable techteamup-whatsapp
systemctl --user restart techteamup-whatsapp
echo "The WhatsApp reader is running. Restart TechTeamUp, then open My settings > WhatsApp."
