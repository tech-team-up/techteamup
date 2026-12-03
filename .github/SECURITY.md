# Security

## Reporting a problem

Please report security issues privately to the maintainers (open a GitHub security advisory on the repository, or email the address in the repository profile). Don't open a public issue. We aim to reply within a week.

The full picture (roles, what each key can do, member runs, files, voice, proxies and HTTPS) is at [techteamup.com/docs/security](https://techteamup.com/docs/security/).

## Threat model in short

1. Each person signs in with their own email and password (Argon2id). Sessions are random tokens in an HttpOnly, Secure, SameSite=Lax cookie, stored hashed, with a 30-day sliding expiry. Failed logins are slowed down and locked after repeated attempts. Members reach only what an admin gives them ([people and access](https://techteamup.com/docs/people-and-access/)).
2. State-changing requests must come from the app's own origin (Origin/Referer check), on top of SameSite cookies.
3. The agent reaches the app only through `/mcp` with a separate Bearer token. Treat that token like a password: anyone holding it can create and update tasks. `URGENT_TOKEN`, if set, can only raise and wait on urgent requests.
4. The app holds the agent's API key and can start agent runs. Run it on a private network or behind a reverse proxy with TLS. It reads worker logs from the local disk (`~/.claude`, `~/.codex`), so run it as a user that should see them.
5. The env file keeps only the app's own master secrets (`ENCRYPTION_KEY`, `MCP_TOKEN`, `URGENT_TOKEN`, the push keys). Keys connected in the app (the agent, Telegram, voice services) are stored in the database sealed with AES-256-GCM under `ENCRYPTION_KEY`, and never shown again. Keep `ENCRYPTION_KEY` (or `encryption.key` beside the database) apart from copies of the database, backups included.
6. Optional add-on bridges on the agent's host and the files reader are reached over ssh. Give each its own key, restricted on the host to one read-only forced command.
