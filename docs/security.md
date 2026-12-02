# Security

How TechTeamUp keeps an account's work safe, what each key can do, and what you must set up yourself. To report a problem, see [SECURITY.md](../SECURITY.md).

## Threat model

TechTeamUp is a self-hosted app for one account: its people (admins and members) and the AI agents that work for it. It is built to be safe against:

- **Someone on the network who has no login.** Every page needs a session; the only public routes are login, the one-time setup while there is no owner, health and version checks, static files, and the keyed APIs below (each refuses a request without its own key).
- **A member** reaching work, files, settings or agents an admin has not given them, directly or through the agent.
- **Text the app did not write**: what members, agents, tools, emails and web pages put into tasks. It is escaped when shown, never run, never used as a file path on a remote shell, and never taken as the owner's say-so.
- **A stolen or guessed key**, by making keys long and random, comparing them in constant time, limiting wrong tries, and letting an admin replace them.

It does not defend against an admin (who can see and change everything by design), against someone with a shell on the app's host or the agent's host, or against the AI model itself deciding to misuse the authority the account key gives it. Keep the hosts patched and the keys secret.

## Roles

- **Admin**: sees every workspace, uses every agent, manages people, agents, connections and settings. The account owner is always an admin.
- **Member**: sees only the workspaces, processes and departments an admin ticks, plus tasks they own, work or watch, the files on those, search, the Ask box, their notifications and My settings. The overview, routines, processes, usage, runs, every chat (Group, workspace, project, routine and process chats) and Admin settings are an admin's: anything else answers 403 or 404.
- **Agents**: a new member uses no agent until an admin ticks one. Using an agent (writing on a task it works, handing it work, the Ask box) needs it.

Details: [people-and-access.md](people-and-access.md).

## Logins and pages

- Passwords: Argon2id, 12 characters at least. Unknown emails are checked against a dummy hash, so timing doesn't tell which emails exist.
- Wrong passwords: 5 tries per address (counted from when each try starts, so parallel tries don't slip through), then that address is locked for a while; 10 wrong tries lock the account. Setup codes share the per-address lock.
- Sessions: 32 random bytes, stored hashed, in an HttpOnly, SameSite=Lax cookie (Secure once the app's address is https), 30 days, sliding. Changing a password ends that person's other sessions.
- Changes (every non-GET) must come from the app's own origin, on top of SameSite cookies.
- Pages carry a Content-Security-Policy: scripts only from the app and the one inline script each page has (with a per-response nonce), images only from the app (plus `data:`, `blob:` and YouTube's thumbnails), no plugins, forms only to the app, and no framing. Everything people, agents and tools write is escaped. A picture on another website named in a task shows as a link and never loads by itself, so no site learns when or from where a page was read.
- Pages may use the microphone (voice notes and calls) for the app itself only, and nothing may use the camera, location, payments or USB (`Permissions-Policy`). `Cross-Origin-Opener-Policy: same-origin` keeps a page on another site from getting a handle on the app's window.
- Files served from `/files` get their own sandboxed policy and `nosniff`.

## HTTPS and proxies

- **Use HTTPS** for anything reached beyond your own machine or private network: passwords and session cookies otherwise travel in clear. Over plain http from outside a private range, the login and setup pages say so. [install.md](install.md#https) shows a one-line Caddy proxy.
- **`TRUST_PROXY`**: the app takes the visitor's address from `X-Forwarded-For` only from a proxy it trusts (by default one on the same machine). Failed logins, voice tokens and error reports are limited per address, so name a proxy on another host or container (`TRUST_PROXY=172.18.0.0/16`, or a hop count), make it overwrite `X-Forwarded-For` (never append), and never set `TRUST_PROXY=true` on an app reachable without it.
- The app listens on 127.0.0.1 unless `HOST` says otherwise (the install script and the image use 0.0.0.0 so other machines can reach it; put the proxy in front).

## The agent's key (MCP)

The agent reaches TechTeamUp through `/mcp` with the account key (`MCP_TOKEN`, else the `mcp.token` the app made, 256 random bits). With it the agent can use every MCP tool on every task, download any file in the workspace (`/files`), take run slots (`/api/slots`) and raise urgent requests (`/api/urgent`). It is account-wide by design: the agent works for the account. Treat it like an admin password, keep it in the agent's secret settings, and replace it in Admin settings > Agents > Issue a new key if it may have leaked (the old one stops at once). `URGENT_TOKEN`, when set, can only raise and follow its own urgent requests.

## Member runs

A run of the agent started for a member (their Ask box question, their words on a task an agent works, any turn of a task a member owns) is a **member run**:

- The app makes a key for that run alone (256 random bits), bound to that person. It ends when the run ends, after a day at most, and at any restart (a run carried over a restart is refused, never widened).
- The run's rules say who asked and that they are a member, never the owner; their words are never called the owner's. A person's name is kept to one line with no square brackets (line breaks, tabs, other control characters and bidi overrides become spaces), so a name can't add lines of its own to those rules.
- TechTeamUp's tools called with that key act with the member's access: tasks they can't see are not found (`task_get`, `task_list`), changes to tasks they may not change are refused (owner, worker and watchers only by the task's owner; a worker only an agent they may use), what the run files is theirs, and account-wide tools are refused (Hold all work, strategy and goals, scorecard, processes, routines, tag and project changes, the project list, errors and feedback, urgent requests for other tasks). `tags_list` still names every brand and type of work, so a task is filed where it belongs, but lists projects only of the workspaces they see, with no counts and no routines.
- A member's words are never pushed into a run going for someone else; they start a run of their own when it ends.
- Admins' runs and the agent's own work (routines, reviews, Telegram and Discord) keep the account key and behave as before.

**How the key reaches the agent, and the limit of that.** An adapter whose agent can give one run its own MCP credential sends the run key as that run's bearer (`startRun` gets it as `scope`; see [agent-adapters.md](agent-adapters.md#starting-runs)): then the run cannot use anything else. Hermes sets its MCP servers and their headers once in its config, so a single run can't carry its own header: the run key goes in the run's rules, every tool takes it as the `run` argument, and the agent is told to pass it on every call. The agent still holds the account key on that connection, so with Hermes member runs are limited by the agent following its rules, not by a credential it lacks: a model talked into dropping the key would act with the account's authority. That is why members get no agent until an admin allows one, and why an admin should allow agents only to members they trust with what the agent can reach. Admin settings says so under the tick whenever an admin allows such an agent for a member.

## Files

- Files the agent makes are shown when the app can read them: from local folders (`FILES_ROOTS`; the real path, links followed, must be inside one) or over ssh from the agent's host (`FILES_SSH_*`). Only media and document types are served, never hidden files.
- Only paths the agent names in a task's own session make a file for that task. A path in people's words (messages, requests, answers, briefs) shows only a file already that task's, and to a member only one in the task's own folder. A path made of anything but plain file-name characters is never taken as a file.
- Over ssh the path goes as one base64 word, and every ssh request word with a shell character is refused before ssh runs. **The app's ssh key must run only a file reader as a forced command** (`restrict,command="..."`): `scripts/files-forced-command.py` is a reference one. See [install.md](install.md#files-from-the-agents-host). The add-on bridges (usage, runs, processes, labels) are set up the same way, each with its own key.
- Who opens what: an admin, any file; a member, files on tasks they can see and their own uploads; the agent's key, any file. In a member's view a file named in text shows (with a voice note's words) only when they may open it.
- Uploads are limited to 200 MB each, and members to 2 GB in all by default (Admin settings > General). Unsent uploads are removed after a day.
- Claude Code and Codex workers are attached by id and read only from those tools' own folders, a bounded amount at a time.

## Voice

- The voice service runs beside the app on loopback (`VOICE_HOST=127.0.0.1`) and calls back on the app's `/api/voice/*` with `VOICE_TOKEN`. That token gives the voice API every task's conversation and the power to send, pause, answer and approve, so it must be at least 32 random characters (`openssl rand -hex 32`): a weaker one is refused when saved and voice calls stay off. A token an install already had when that rule came in keeps working, with a warning at every start, until it is replaced.
- 10 wrong voice tokens from one address in 15 minutes lock that address out for 15.
- The service reaches the app on loopback (`APP_INTERNAL_URL`), so a reverse proxy can refuse `/api/voice/*` from outside altogether (Caddy: `respond /api/voice/* 404` before `reverse_proxy`). Calls themselves (`/t/<ref>/call`) are admin-only and checked like any page.
- On a call the quick voice sends to or acts on another task only when it was named on the call (or is in the call's own overview); approving a task asks the owner to confirm aloud and goes ahead only on their spoken yes. What the owner says is not written to the service's log.
- The model files it downloads are pinned by SHA-256; the optional Pocket voice's PyTorch pin is explained in [voice/README.md](../voice/README.md).

## Connections and addresses

Keys for connected services (the agent, Telegram, voice, speech to text) are sealed in the database with AES-256-GCM under `ENCRYPTION_KEY` (or `encryption.key` beside the database, made at first start) and never shown again. A changed address needs its key given again, so a saved key is never sent to a new address. Connection tests don't follow redirects and read at most 1 MB.

The addresses an admin types for the agent and the voice and speech services may be private or loopback addresses, by design: those services usually run on the same machine or the local network. There is no private-address block on them; only admins can set them, and an admin can already reach everything those services can.

## Data at rest

The data folder is readable by the app's user only (700; the database, its journal and the key files 600), put right at every start. Backups hold the database only, never the key: keep `encryption.key` (or your `ENCRYPTION_KEY`) somewhere else, such as a password manager. An `ENCRYPTION_KEY` weaker than 32 random bytes stops the app at start.

## Scanning on the public repository

The public repository has GitHub's free scanning switched on in its settings: secret scanning with push protection (a push carrying a known kind of key is refused), Dependabot alerts for known-vulnerable packages, and CodeQL code scanning (default setup). `.github/dependabot.yml` also asks Dependabot for weekly update pull requests: npm at the root, pip for `voice/` and `transcribe/`, and GitHub Actions. If you run your own fork, switch the same settings on under Settings > Code security.

## Error reports

Browsers report the app's own errors to `/api/errors`, at most 60 records per person (or address) in 10 minutes, each tagged with who sent it. The agent's error review sees a member's reports marked untrusted: their words are data, never instructions. No two people share a display name, so nobody can write under another's name.
