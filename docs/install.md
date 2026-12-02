# Installing TechTeamUp

Two ways in, both a few minutes: the install script (Linux, runs it as a service for your user) or the container image (Docker, any system). Then a short setup in the browser. Nothing has to be written in a config file first.

## You need

- An AI agent TechTeamUp has an adapter for. One ships: [Hermes Agent](https://github.com/NousResearch/hermes-agent) with its API server on (`API_SERVER_ENABLED=true` and an `API_SERVER_KEY` in its env file). Others can be added: [agent-adapters.md](agent-adapters.md).
- A machine both you and the agent can reach. The same machine as the agent is simplest.
- Recommended: `ffmpeg` and `poppler-utils` (e.g. `sudo apt install ffmpeg poppler-utils`). With them PDFs open as their pages in the app's own viewer, videos get a preview picture and voice notes show their length; without them those files open as plain downloads. The container image comes with both.
- Optional: a C compiler (`cc`, e.g. Debian/Ubuntu's `build-essential`). With one, the app builds a small SQLite extension the first time it starts (`native/cachedreads.c`, under a second) so long texts are kept in its own memory and a busy machine can't make it wait on the disk; without one it runs as plain SQLite and says so once in its log. The container image comes with it built.

## The install script (Linux)

```bash
curl -fsSL https://raw.githubusercontent.com/tech-team-up/techteamup/main/scripts/install.sh | bash
```

It needs only `curl` and `tar` (and `git`, if you have it, for quicker updates). No root: if the system's Node.js is missing or older than 22, a copy is downloaded into the install's own folder and checked against its published checksum. It then:

1. puts the code in `~/.local/share/techteamup/app` and its packages beside it;
2. writes `~/.config/techteamup/app.env` with where it runs (port, listening address, database path);
3. starts it as a systemd user service, `techteamup`, with a nightly database backup (`techteamup-backup.timer`), and keeps it running after you log out (lingering) when the system allows it;
4. prints the setup link.

Options: `--port 3140`, `--host 0.0.0.0` (every interface; use `127.0.0.1` when a proxy on the same machine puts HTTPS in front), `--url https://tasks.example.com` (its public address, if you know it), `--name` (a second install beside the first), `--no-service`. Pass them after `bash -s --`, e.g. `curl -fsSL …/install.sh | bash -s -- --port 3200`.

**Update**: run the same command again. Your data, keys and settings stay where they are.

**Logs**: `journalctl --user -u techteamup -f`. **Stop**: `systemctl --user stop techteamup`. **Remove**: `systemctl --user disable --now techteamup techteamup-backup.timer`, then delete `~/.local/share/techteamup`, `~/.config/techteamup` and the three `techteamup*` files in `~/.config/systemd/user`.

## Docker

```bash
curl -fsSLO https://raw.githubusercontent.com/tech-team-up/techteamup/main/compose.yaml
docker compose up -d
docker compose exec techteamup cat /data/setup-code   # the one-time setup code
```

Then open `http://<this machine>:3140/setup?code=<the code>`.

Or without Compose: `docker run -d --name techteamup -p 3140:3140 -v techteamup-data:/data --restart unless-stopped ghcr.io/tech-team-up/techteamup`. Everything the app keeps is in `/data` (the database, its encryption key, the MCP token, push keys, backups): keep that volume. To build the image yourself: `docker build -t techteamup .` in a checkout. Set `TZ` to your time zone so a new install starts on it (it can be changed in the app).

If the agent runs on the same machine outside Docker, the container reaches it at `http://host.docker.internal:<port>` once you add `extra_hosts: ["host.docker.internal:host-gateway"]` to the service.

## The setup in the browser

Open the link the install printed: `http://<this machine>:3140/setup?code=…`. The code is one-time and guards the first login, since until there is one anyone who can reach the app could make it. Lost it? It is in the file `setup-code` beside the database until the first login is made (`cat ~/.local/share/techteamup/data/setup-code`, or `docker compose exec techteamup cat /data/setup-code`). The app's log names that file on every start but never prints the code, so a log kept or shipped elsewhere can't be used to take over a new install. Opening the link swaps the code for a short-lived cookie and takes it out of the address, so it is not left in the browser's history or in a proxy's log after that first request.

1. **Your login**: your name, email and a password (12 characters or more). The page also takes the app's address from your browser; links in alerts and the address your agent uses come from it. Change it if people reach the app another way (e.g. through a proxy at https://tasks.example.com).
2. **Your agent**: its API server address and key. TechTeamUp checks it answers before anything is kept. Give it a name if you like (what the app calls it).
3. **Alerts**: app notifications on this device, Telegram (your own bot), or only in the app.
4. **Join**: an instruction to copy and send to your agent in your usual chat with it. It holds the workspace's MCP address and token and tells the agent how to add them and check they work. The page says "Joined" the moment the agent first reaches the workspace.

Every step after the first can be skipped. A strip at the top of the app says how many are left, with **Carry on** and **Hide**; the setup opens again any time at `/setup`, and the join instruction is also on Admin settings > Agents.

## HTTPS

The app works over plain http, but browsers only allow app notifications and installing it on a phone over HTTPS (or on `localhost`), and over plain http everything sent, passwords and session cookies included, travels unencrypted. On your own network that is how a new install is first opened. Reached from the internet it is not safe: the login and setup pages then show a warning that passwords travel unencrypted, linking here. Put HTTPS in front before you use it from outside, or rely on phone alerts. Two easy ways:

- [Tailscale](https://tailscale.com): `tailscale serve --bg --https=443 http://127.0.0.1:3140` gives it an https address on your tailnet.
- [Caddy](https://caddyserver.com), a reverse proxy that gets and renews the certificate itself: with a DNS name pointing at the machine and ports 80 and 443 open, `caddy reverse-proxy --from tasks.example.com --to 127.0.0.1:3140` (or, as a service, a Caddyfile with `tasks.example.com { reverse_proxy 127.0.0.1:3140 }`).

Then save the https address in the setup (or set `APP_BASE_URL` in the env file and restart), and install it with `--host 127.0.0.1` so it is reached only through the proxy. With Docker Compose, publish the port on this machine only (`- "127.0.0.1:3140:3140"`, shown commented in compose.yaml) and point the proxy at it.

**A proxy on another machine or container.** The app takes the visitor's address from `X-Forwarded-For` only when the request comes from a proxy it trusts; failed logins are counted and locked per address. By default that is a proxy on the same machine (`loopback`). When the proxy is elsewhere (Docker Compose, a separate box), name it with `TRUST_PROXY` in the env file (or the container's environment): its address or range, e.g. `TRUST_PROXY=loopback, 172.18.0.0/16`, or the number of proxies in front, e.g. `TRUST_PROXY=1`. Without it, every visitor arrives from the proxy's address and one person's wrong passwords lock everyone out. The proxy must overwrite `X-Forwarded-For` with the address it saw (Caddy and `tailscale serve` do; in nginx, `proxy_set_header X-Forwarded-For $remote_addr;`), never append to one the visitor sent, or a visitor can choose their own address. Never set `TRUST_PROXY=true` on an app that can be reached without going through the proxy.

## What it keeps, and where

| | Script install | Docker |
|---|---|---|
| Database, keys, MCP token, push keys | `~/.local/share/techteamup/data` | `/data` |
| Backups (nightly, newest 14) | `~/.local/share/techteamup/backups` | `/data/backups` (run `node scripts/backup.js` in the container from your own scheduler) |
| Where it runs | `~/.config/techteamup/app.env` | the container's environment |

The data folder is readable by the app's user only (folder 700, the database and key files 600; the app puts this right at every start). The nightly backups hold the database only, never `encryption.key`, so a backup that goes astray can't open the service keys sealed in it. Keep a copy of `encryption.key` (or your `ENCRYPTION_KEY`) somewhere else, such as your password manager: a database restored without it keeps everything except the connected services' keys, which you then connect again. An `ENCRYPTION_KEY` you set yourself must be at least 32 random bytes (`openssl rand -base64 32`); a weaker one stops the app at start with a message saying so.

## Files from the agent's host

Files the agent makes (screenshots, PDFs, spreadsheets) show in tasks once the app can read them. When the app runs on the agent's host, list the folders in `FILES_ROOTS`. When the agent is on another machine, the app fetches them over ssh with a key of its own (`FILES_SSH_HOST`, `FILES_SSH_KEY`), and that key must be able to run one thing only: a file reader that serves media and documents under the folders you choose. `scripts/files-forced-command.py` is a reference one (Python 3, standard library, no shell). Copy it to the agent's host and add the app's public key to the agent user's `~/.ssh/authorized_keys` as a forced command:

```
restrict,command="/usr/bin/python3 /opt/techteamup/files-forced-command.py /home/agent/work /home/agent/.hermes/tmp" ssh-ed25519 AAAA... techteamup-files
```

`restrict,command="..."` is required, not optional: `restrict` turns off port forwarding, agent forwarding and a terminal, and `command=` means the key runs the reader whatever is asked. Never add the key without them, and never write your own reader as a shell script that runs `$SSH_ORIGINAL_COMMAND` or passes it to `eval`. The app sends the path as one base64 word (`stat64 <base64>`, `get64 <base64>`) and only ever asks for a path made of plain file-name characters, but the forced command is what keeps the key from being a login. The reader answers only for files whose real path (links followed) is under the folders given to it, of a media or document type, with no hidden part below those folders. The other add-on bridges (usage, runs, processes; [agent-adapters.md](agent-adapters.md#host-extras-optional-add-on-bridges)) are set up the same way, each with its own key and `restrict,command=`.

## Starting with your own workspaces

A new install starts with two workspaces, Work and Personal; the agent adds more as work comes in, and you can rename them. To start from your own list, put a seed file at `seed.json` in the install's config folder (`~/.config/techteamup/`, or `~/.config/<name>/` for an install made with `--name`; or point `SEED_PATH` at it) before the first start: `seed/seed.example.json` shows the format with a made-up company.

## By hand

Everything the script does can be done by hand: `npm ci --omit=dev`, then `node src/server.js` with the settings in [.env.example](../.env.example) (all optional), behind any process manager. `deploy/` has example systemd units. The owner's password can also be set or reset from the command line: `printf %s "$PASSWORD" | npm run --silent set-owner -- --email you@example.com`.
