# Settings and connections

Settings come in two levels, both in the app (Account menu):

- **My settings**: what each person decides for themselves.
- **Admin settings**: what admins decide for everyone: people and access, agents, where new tasks go, the install's time and language, and connections to outside services.

## My settings

Every person, admin or member, has their own (`/settings`).

| Setting | What it does |
| --- | --- |
| Your name | How they show on tasks (owner, worker, watcher, messages). The account owner's is also how the app, its alerts and the agent's rules address the owner. |
| Alerts: tell me when | Something needs me (a question or an approval), work is ready for my review, someone writes to me on a task or hands one to me. Each can be turned off. Urgent requests (a code or a confirm-now) always come through. |
| App notifications | On each device where the person turned notifications on (the bell in the app). The page lists their devices. |
| Telegram | Once an admin has connected Telegram: their own chat ID, and when it is used: only when app notifications have not reached them in the last 7 days (the default), always as well, or never. |
| Quiet hours | Their working days and hours, in the install's time zone. Outside them their phone is not buzzed and nothing goes by Telegram; computers still get alerts, and one summary goes to the phone when their hours start. Urgent requests always come through. |
| Tasks I watch | How closely to follow a task they watch: every update (a new summary or message), when its status changes (the default), or only when it is finished. Nobody is told of their own change. |

**Send me a test alert** saves the page and sends a test through exactly what their real alerts use, and says where it went.

Defaults are what a one-person install always had, so nothing changes until someone changes it.

## Admin settings

Admins only (`/admin`), in five tabs:

- **People**: add people (admin or member), what each member sees (workspaces, processes, departments) and which agents they may use. See [people-and-access.md](people-and-access.md).
- **Agents**: each agent, how it is connected (its API address and key, tested live, kept encrypted), a live test, and which members may use it. A new address or key is used from the next call on, without a restart. Also:
  - **Name**: what the app calls the agent ("Max is on it"). In a process step, this name makes the step the agent's.
  - **Rules for every run**: text the install gives that agent with every task, chat and Ask run, after the app's own rules: house rules, tools only this install has, anything it should always know.
- **New tasks**: for each workspace, whether its new tasks go to an agent, a person or either, and who owns and works them unless the task says otherwise.
- **Time and language**: one setting for the whole install.
  - **Time zone**: every time in the app, in alerts and in the agent's rules is in it.
  - **Its short name**: shown after times, e.g. "UK" or "New York" (the zone's city until one is given).
  - **Replies in**: the language the agent replies in, e.g. "UK English".

  A new install starts on its host's time zone. An older install with work in it and nothing saved keeps Europe/London, "UK" and "UK English", which is what it always used. The voice service gets the names, zone and language with each call's context.
- **Connections**: the outside services the app's features use.

## Connections

Each connection shows what it turns on, whether it is connected, when it was last tested and what the test said.

- **Connect** (or **Change settings**) asks for its address and key. It is tested live first: nothing is saved unless the test passes, and the page says why when it fails.
- **Keys are stored encrypted and never shown again.** The page only says a key is saved; leave the field blank to keep it when changing anything else, except the address: a saved key is never sent to a new address, so changing the address means giving the key again.
- **Tests are bounded.** A test (and the agent client) never follows a redirect, has a time limit, and reads at most 1 MB of a test's answer, so a wrong or hostile address can't hold the app or fill its memory. The voice service is reached over TLS when its address is https.
- **Test now** runs the live test again on what is saved.
- **Disconnect** deletes its settings and key; the feature stops until it is connected again.
- A feature whose connection is missing stays off and says what it needs: no Call buttons without Voice calls, voice notes say under each note that they are not typed up, My settings says Telegram is off for everyone.

| Connection | Turns on | Live test |
| --- | --- | --- |
| Telegram alerts | Alerts by Telegram, for each person who adds their chat ID in My settings. | Asks Telegram who the bot is; with your own chat ID set, sends you a test message. |
| Voice calls | The Call button on every task and at the top of every page (the voice service in `voice/`). | The service's health, and that it accepts the token. |
| Voice notes typed up | Voice notes recorded in the app are typed up (the speech-to-text service in `transcribe/`). | Types up a short silent recording with the token. |

The agent's own connection works the same way, on the Agents tab, with the test its adapter gives (Hermes: an authenticated call to its API server).

### Where keys are kept

The server's env file keeps only the app's own master secrets: `ENCRYPTION_KEY` (locks every connected key), `MCP_TOKEN`, `URGENT_TOKEN`, the push keys (`VAPID_*`), and where the app runs. All of them are optional: a new install makes its own on first start and keeps them beside the database (`encryption.key`, `mcp.token`, `vapid.json`, readable by the app's user only; docs/install.md). Connected keys are in the database's `connections` table, sealed with AES-256-GCM under a key derived from `ENCRYPTION_KEY` (a fresh nonce per value). Without `ENCRYPTION_KEY` the app makes one on first start and keeps it in `encryption.key` beside the database (readable by the app's user only). One you set yourself must be at least 32 random bytes (`openssl rand -base64 32`): a password or phrase stops the start with a message saying so. Keep a copy of the key apart from your database backups (the backup script copies the database only): a database restored without its key keeps everything except connected keys, which the page then asks you to connect again.

The voice and speech-to-text services are separate programs with their own env files (`~/.config/techteamup/voice.env`, `transcribe.env`), like any outside service holding its own keys.

### Upgrading an install that kept keys in its env file

On start, any connection not yet in the database is filled once from the env names an older install used (`AGENT_URL`/`AGENT_KEY` or `HERMES_API_URL`/`HERMES_API_KEY`, `TELEGRAM_BOT_TOKEN`, `VOICE_URL`/`VOICE_TOKEN`, `TRANSCRIBE_URL`/`TRANSCRIBE_TOKEN`/`TRANSCRIBE_LANGUAGE`/`TRANSCRIBE_WORDS`), and `TELEGRAM_ALERT_CHAT_ID` becomes the account owner's Telegram chat in their My settings. The log names what moved. Nothing stops in between: after a restart with those lines still there, the database copy is used; then remove them from the env file. The account owner's quiet hours from before move into their My settings the same way. `OWNER_NAME` and `ASSISTANT_NAME` move too: into the account owner's Your name and the main agent's Name, only while those are still blank or the default.

## Adding a connection

One entry in `SERVICES` in `src/connections.js`: `key`, `name`, `gives` (what it turns on), `needs` (what it asks for), `fields` (each `{ name, label, secret?, required?, help?, default? }`), `env` (older env names, if any) and `test(cfg, { fetchImpl })` returning `{ ok, message }` from a real call with exactly those settings. The feature reads it with `connections.config(key)` each time it needs it (null = not connected) and turns itself off without it.

Code: `src/connections.js`, `src/secretbox.js`, `src/prefs.js`, `src/quiet.js`, `src/clock.js` (time and language), `src/names.js`, `src/notify.js` (who gets what), routes in `src/server.js`, screens in `src/views.js`. Tests: `test/settings-connections.test.js`.
