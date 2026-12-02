# Agent adapters: how TechTeamUp works with your AI agent

TechTeamUp is a control and interface layer on top of an AI agent you already run. It never modifies the agent: nothing is installed in it or patched into it. The two talk through standard connections only:

- **TechTeamUp to the agent:** the agent's own API, through an **adapter** (this page).
- **The agent to TechTeamUp:** TechTeamUp's MCP tools (`task_create`, `task_update`, ...) and the rules TechTeamUp sends with each run (the `instructions` of every run).

One adapter ships: **Hermes** (`src/agents/hermes/`), for [Hermes Agent](https://github.com/NousResearch/hermes-agent) through its API server. Adapters for other agents (Claude Code, Codex, OpenClaw, ...) are welcome: see [Adding an agent](#adding-an-agent).

## Choosing the agent

In the server's env file, which adapter:

```
AGENT=hermes                         # which adapter (default hermes)
```

Where the agent is and its key are connected in the app: Account > Admin settings > Agents (its API server's address and API_SERVER_KEY for Hermes). Connect tests them live first and keeps them only if the agent answers; the key is stored encrypted and never shown again, and a change is used from the next call on, without a restart. An install that already had `AGENT_URL` and `AGENT_KEY` in its env file (or `HERMES_API_URL` and `HERMES_API_KEY`, the names earlier installs used) has them read into the app once, on start, after which those lines can go. On start the server logs one line naming the agent, the capabilities it offers and those that stay off, e.g.

```
agent: Hermes (hermes); on: steer, fork, rename, remove, lostRuns, restarts, subagents, sessionInfo, labels, jobs, jobControl, jobRuns
```

On the Hermes side, switch the API server on (`API_SERVER_ENABLED=true`, `API_SERVER_KEY=...` in its env) and add TechTeamUp's MCP server to its config ([how-it-works.md](how-it-works.md#connect-the-agent)). Nothing else.

## The agent's key

The agent reaches TechTeamUp with one key, the MCP key (`MCP_TOKEN` in the env file, else the `mcp.token` the app made beside its database). The key works for the whole account, by design: the agent works for the account, not for one person, so with it the agent can use every MCP tool on every task, download any file in the workspace (`/files`), take run slots (`/api/slots`) and raise urgent requests (`/api/urgent`). People's access rules (docs/people-and-access.md) limit what people see in the app; on their own they do not limit the agent. A run started for a member is limited by its own run key instead (`scope` in [Starting runs](#starting-runs), and [security.md](security.md#member-runs)). Treat the key like an admin password: keep it in the agent's secret settings, not in plain config or shared chats.

If the key may have leaked, an admin replaces it in Account > Admin settings > Agents > Issue a new key. The new key (256 random bits) is kept where the old one was (`mcp.token` beside the database, readable by the app's user only), the old key stops working at once for MCP, file downloads, run slots and urgent requests, with no restart, and the page shows the updated instruction to send to the agent. A key issued in the app also wins over an `MCP_TOKEN` still in the env file at the next start (the start log says so), so remove that line when convenient. The helper key for urgent requests (`URGENT_TOKEN`), when one is set, is replaced the same way (Issue a new helper key, kept in `urgent.token`); it can only raise and follow its own urgent requests.

## The contract

An adapter is a plain object of async functions with an `id` (lowercase, e.g. `hermes`) and a `name` to show people (`Hermes`). `src/agents/contract.js` holds the contract and checks every adapter against it when the server starts (`defineAgent`): a missing required method, or half a capability, stops the start with a message naming what is missing.

### Required: what every agent must do

| Method | What it does |
| --- | --- |
| `createSession(title, { id })` -> session id | One conversation per task. The app picks the id (`ttu-task-<uuid>`); creating the same id twice returns it, never a second conversation (an app restart mid-create is then safe). |
| `startRun({ input, sessionId, instructions, idempotencyKey, priority, signal, onWait, onSend, author, urgent })` -> run id | One turn of the agent in that conversation. `input` is the owner's words (a string, or chat content parts with images); `instructions` are the rules for this run (the task, its status rules, the owner's strategy). The same `idempotencyKey` never starts two runs. See [Starting runs](#starting-runs) for the rest. |
| `getRun(runId)` -> `{ status, error?, output? }` | `status`: `queued`, `running`, `completed`, `failed`, `cancelled`, `interrupted`, or `unknown` (the agent lost track of it, e.g. in a restart). `error`/`output` say why a run that didn't complete ended. The app polls this every few seconds while a run goes. |
| `streamRun(runId, onEvent, signal, afterSeq)` | The run's live events (below), oldest first, from after `afterSeq` when reconnecting; resolves when the stream ends. A stream that can't be opened throws with `status` (404: the agent no longer holds the run's events; the app then shows the run from its stored conversation). |
| `stopRun(runId)` | Interrupts a run. Safe on a run that has already ended. |
| `messages(sessionId)` -> messages | The whole conversation, oldest first (below), including anything the agent compacted out of the model's view. |

### Messages

Chat messages in the common chat-completions shape, one object per message:

```js
{ role: 'user', content: 'Check the prices', timestamp: 1764672000.5 }
{ role: 'assistant', content: 'Reading the page now.', tool_calls: [{ id: 'c1', function: { name: 'browser', arguments: '{"url":"..."}' } }], timestamp: 1764672003 }
{ role: 'tool', tool_call_id: 'c1', tool_name: 'browser', content: '...result...', timestamp: 1764672009 }
```

- `timestamp` is in **seconds** since 1970 (fractions allowed).
- `tool_calls[].function.arguments` is a JSON string. The app turns each call and its result into a step ("Read the supplier's pricing page") and shows the exact call and result when the step is opened.
- Each message the owner sent mid-turn (see `steerRun`) is a `user` message at the point the agent read it.
- Optional: `id`, `display_kind: 'hidden'` (left out of the conversation shown).

### Run events

`streamRun` calls `onEvent` with objects like these; anything else is ignored.

| `event` | Fields | What the app does with it |
| --- | --- | --- |
| `tool.started` | `tool`, `preview` (short text of what it was given) | Shows the step as going. |
| `tool.completed` | `tool` | Marks it done. |
| `message.delta` | `delta` | The agent's words as they stream. |
| `message.interim` | `text`, `already_streamed` | Words said between steps. |
| `subagent.start` / `subagent.complete` | `subagent_id`, `child_session_id`, `goal` | A helper the agent started (with the `subagents` capability it becomes a sub-task). |
| `replay.truncated` | | The agent kept only the newer part of the events: the page shows the run from its stored conversation instead. |
| `run.completed` / `run.failed` / `run.cancelled` / `run.interrupted` | `error`, `output`, `pending_steer` | The run ended. `pending_steer` is owner text the run could not take before it ended; it goes in the next turn. |

Every event may carry `seq` (an increasing number; a reconnect passes the last one as `afterSeq`, and repeats are dropped) and `timestamp` (seconds, when it happened, so a replay keeps real times).

### Errors

- **Unreachable** (the agent down, restarting, no answer in time): throw with `unreachable: true` (or `status` 502/503/504, or a network error). The app waits it out and reports one outage, not one error per call.
- **Full** (the agent is at its limit of runs at once): throw with `status: 429`. Starts wait their turn in priority order (see `createRunGate`).
- **Gone** (the agent no longer has that conversation): throw with `gone: true` (or `status: 404` with `session_not_found` in the message). Known and permanent, so it is never logged as a fault.

### Starting runs

- `priority`: who the run is for. `owner` (the owner's own words) and `work` (a task carrying on by itself) wait for a free slot when the agent is full or unreachable, owner first; `background` (reviews, step labels) is refused at once with `busy: true` and tried again later; `now` (the owner pressed Run now) goes first of all. An agent with no limit of its own can ignore it.
- `signal` ends a wait (the owner cancelled, the app is stopping). `onWait()` is called once if the start has to wait, so the caller can answer "queued" straight away. `urgent()` turns true when the owner presses Run now on a waiting start.
- `onSend(true)` just before the request goes out, `onSend(false)` when the agent plainly didn't take it: until then the owner can still edit or withdraw the words.
- `author`: who wrote the input (`{ name, ... }`), for agents that attribute memory by person. Optional.
- `scope`: given only for a **member run** (a run started for a member: see [people-and-access.md](people-and-access.md#what-the-agent-may-do-for-a-member)): `{ token, person: { id, name, role } }`. `token` is a key for this run alone, bound to that person, which ends when the run ends. An adapter whose agent can give one run its own MCP credential sends `token` as that run's bearer to TechTeamUp's `/mcp` instead of the account key (the hard form). Every adapter also gets it in the run's `instructions`, which tell the agent to pass it as the `run` argument on every TechTeamUp tool call of the run; every tool takes `run`, and a call with it acts with that person's access only. The Hermes adapter relies on that second form: Hermes sets its MCP servers and their headers once in its config, so one run can't carry its own header. An adapter must never widen a scoped run (for example by retrying it without `scope`).
- `src/agents/shared.js` has the run queue (`createRunGate`), outage reporting (`createOutage`) and error tests (`isUnreachable`, `isSessionGone`) any adapter can use; the Hermes adapter uses them all.

### Capabilities: the optional extras

Each capability is offered when the adapter has all of its methods, and the app turns the matching feature on. Without it the feature stays off and the app does the next best thing.

| Capability | Methods | On | Off |
| --- | --- | --- | --- |
| `steer` | `steerRun(runId, text)` | **Send now**: the owner's words reach a running turn after its current step. Refused (409) when the run no longer takes input. | Words sent while a turn runs wait for it to end, then start the next turn. |
| `fork` | `forkSession(sourceId, { id, title })` | A routine run opened as a task carries on in a copy of the run's own conversation. | The task starts its own conversation; what the run reported is in the task's result. |
| `rename` | `renameSession(id, title)` | The agent's own list of conversations shows each task's reference and title. | Conversations keep the title they were made with. |
| `remove` | `deleteSession(id)` | Throwaway conversations are deleted afterwards. | They are left in place. |
| `lostRuns` | `resolveUnknownRun(runId, admissionId, generation)` | A run lost in a restart (`unknown`) is closed, so later turns in its conversation can start. | An unknown run is treated as interrupted. |
| `restarts` | `instanceId()` -> id or null | Runs cut off by the agent restarting are spotted at once (a different id than when the run started). | Spotted when the run reports it ended, or by the hung-run check. |
| `subagents` | `children()` -> sessions with `parent_session_id` | Helpers the agent starts show as sub-tasks with their own steps. | Their work shows in the task's own steps. |
| `sessionInfo` | `session(id)` -> `{ id, title, started_at, ended_at, last_active, ... }` | Worker and routine-run pages show when a conversation started, ended and was last active. | Those pages go by the messages alone. |
| `labels` | `complete(system, user)` -> text | Steps are worded in plain words by a one-off model call (`src/labeller.js` writes the prompt and reads the reply). | Steps keep the app's own wording, worked out from each call ("Ran the outreach script"). |
| `jobs` | `jobs()` -> jobs | **Routines**: the agent's scheduled jobs, listed and tied to processes and projects. Each job: `id`, `name`, `enabled`, `state`, `schedule_display`, `next_run_at`, `last_run_at`, `last_status`, `last_error`, `timezone`, `repeat`, `paused_reason`. | No routines. |
| `jobControl` | `pauseJob(id)`, `resumeJob(id)` | A scheduled check watching a paused task is paused with it, and resumed when it carries on. | Checks keep their own schedule. |
| `jobRuns` | `jobRuns(limit, offset)` -> `{ data, has_more }`, `jobOfSession(sessionId)` -> job id or null | Each routine's runs and what they reported. `data` rows: `id` (the run's session), `job_id`, `started_at`, `ended_at`, `last_active`, `title`, `message_count`, newest activity first. | Routine pages show the schedule and last status only. |

`recentMessages(sessionId, n)` (newest first) and `lastMessage(sessionId)` are optional quick reads; without them they are taken from `messages()`.

### Host extras: optional add-on bridges

Some views need more than an agent's API offers, so they read the agent's host directly. Reading an agent's own files, or installing into it, is not something this app does, so those readers are not in this repo: they are an optional add-on bridge on the agent's host, each a read-only program run as an ssh forced command with its own key. The app keeps the hooks, and each feature is off unless its settings are in the env file (the host defaults to `FILES_SSH_HOST`):

| Setting | Turns on |
| --- | --- |
| `USAGE_SSH_KEY` (+ `USAGE_SSH_HOST`) | The model usage figure: the account the next reply uses and how much is left. |
| `RUNS_SSH_KEY` (+ `RUNS_SSH_HOST`) | The Runs tab: every run on every agent on the host, and what each task and routine used. |
| `LEDGER_SSH_KEY` (+ `LEDGER_SSH_HOST`) | The Usage page, from a per-call usage ledger. |
| `PROCS_SSH_KEY` (+ `PROCS_SSH_HOST`) | Background process workers followed live, by PID. |
| `LABEL_SSH_KEY` (+ `LABEL_SSH_HOST`) | Old steps worded through a lean label bridge. |
| `DOCNAMES_SSH_KEY` (+ `DOCNAMES_SSH_HOST`) | Google file names on links in tasks. |
| `SELF_AGENT` (default `main`) | The id these bridges report the app's own agent under; any other id is another agent on the same host. |

Routine runs taking a run slot (and being cancelled by Hold all work) also need the agent's scheduler to ask the app first (`POST /api/slots/routine`, how-it-works.md, "Run slots"); for Hermes that is part of the same add-on. Files the agent makes are simpler and generic: `FILES_SSH_HOST` + `FILES_SSH_KEY` reach a forced command answering `stat64 <base64 path>` and `get64 <base64 path>` (`scripts/files-forced-command.py` is a reference one; set it up with `restrict,command=` as [install.md](install.md#files-from-the-agents-host) shows), or the app reads the local disk when it runs on the agent's host. Every ssh request word is refused before ssh runs if it holds a shell character (`; | $ \` & < >`, quotes, backslash, a line break), so a bridge request never changes the remote command.

## Adding an agent

1. Make `src/agents/<id>/index.js` exporting a factory `create<Name>Agent({ env, ...testOptions })` that reads its own settings from `env` (`AGENT_URL`, `AGENT_KEY`: the app fills them from Admin settings > Agents) and returns the adapter object: `id`, `name`, the six required methods, and whichever capabilities the agent's API supports. Use only the agent's normal, documented API.
   - To be connected in Admin settings > Agents, also export its connection (like `HERMES_CONNECTION`): `fields` (each `{ name, label, secret?, required?, help? }`; `url` and `key` are what the factory reads as `AGENT_URL` and `AGENT_KEY`), `env` (the env names an older install kept them under), `test(cfg)` returning `{ ok, message }` from a real call with those settings, and `runCredential: true` only when the adapter sends a member run's `scope.token` as that run's own bearer (without it, Admin settings tells an admin allowing the agent for a member that the member's runs rest on the agent following its rules). List it in `AGENT_CONNECTIONS` in `src/agents/index.js`, and give the adapter `configure({ url, key })` so a change takes effect without a restart.
2. List it in `ADAPTERS` in `src/agents/index.js`.
3. Copy the "bare agent" tests in `test/agents-contract.test.js` for yours: it must pass `defineAgent`, and a task must run end to end against a stand-in of its API.
4. Document its settings and what it offers on this page.

If the agent has no API that takes a run and streams its events, it can't be connected yet: TechTeamUp never runs the agent's command line itself or reads its private files to make up for a missing API.
