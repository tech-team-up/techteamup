# People, access, owner, worker and watchers

TechTeamUp works for several people and several agents in one workspace. This is the basic version: enough for a small team to share the work safely, with each customer's data able to be kept apart later.

## People

Everyone signs in with their own email and password. A person is an **admin** or a **member**.

- **Admins** see every workspace, may use every agent, and manage people, agents and connections (Account > Admin settings).
- **Members** see only what an admin gives them, plus any task they own, work or watch.
- The **account owner** is the first admin (made in the setup after a new install, or with `npm run set-owner`). They are always an admin and can't be removed. Setting the owner again changes only their own email and password and signs out only their devices; everyone else keeps their login.

Add a person in Admin settings > People: name, email, a password of at least 12 characters and the role. The account owner's own name (My settings > Your name) is how the app and the agent address the owner. Give them their login yourself. A new member uses no agent until you tick one (May use ... when adding them, or Agents they may use on their card).

## Access

For each member an admin chooses:

- **Workspaces** they see: every task in them.
- **Processes**, or whole **departments** (a process's function, e.g. Finance): the tasks and routine runs linked to those processes' steps.
- **Agents** they may use: writing to a task an agent works, handing work to an agent and the Ask box all need it.

### What the agent may do for a member

A run of the agent started for a member (their Ask box question, their words on a task, any turn of a task they own) is a **member run**: it gets its own key, bound to that person, and the agent is told in that run's rules who asked and that they are a member (never the account owner's words). TechTeamUp's tools called with that key act with the member's access only: tasks they can't see are not found, changes outside the tasks they may change are refused (owner, worker and watchers are the task owner's to change), what the run files is theirs, and the account-wide tools (Hold all work, strategy, goals, scorecard, processes, routines, tags, projects, errors and feedback) are refused. The key ends with the run. Runs for admins and the agent's own work keep the account key and are unchanged. How this is enforced, and its limit with agents whose tool connection is fixed (Hermes), is in [security.md](security.md#member-runs).

A member sees only their own tasks in lists, counts, search and notifications, and reaches only their tasks, the files on them, search, the Ask box and their notifications. The overview, routines, processes, usage, runs, every chat (the Group chat and the workspace, project, routine and process chats) and Admin settings are an admin's; My settings are everyone's own. Anything else answers 403 or 404.

## Owner, worker and watchers

Every task has:

- **One owner**, a person. They get its Needs you cards and its urgent requests, answer its questions and approve it to Done. Needs you and Ready for review show what waits on the person looking: the tasks they own.
- **One worker**, an agent or a person. Never several.
- **Any number of watchers.** They are told about it and may read and write on it, but it is not theirs to do. A watcher's message to an agent arrives marked with their name, so the agent never takes it as the owner's say-so.

A task with no owner set belongs to the account owner, and one with no worker set is worked by the main agent, so a single-person install behaves exactly as before and nothing is rewritten when you upgrade.

On a task page (once the account has more than one person) the owner, worker and watchers show under the title. Anyone who can see the task can Watch it. Its owner or an admin can change the owner, the worker and the watchers.

### When a person works a task

- The agent gets no turns on it: no runs, reviews or nudges.
- What people write stays on the task, in the conversation, and the others on it are told.
- The worker moves it on with **Ask** (a Needs you card for the owner) or **Send for review**. The owner answers or approves as usual; their reply puts it back to the worker.

### Handing over

- To an agent: it gets a turn with the brief (if it never ran) and everything people said on the task, oldest first.
- To a person: the agent's going turn is stopped and the person is told.

## Who new tasks go to

Each workspace says (Admin settings > New tasks) whether its new tasks go to **an agent**, **a person** or **either** (the default), and who owns and works them by default. A task asked for in the Ask box is owned by the person who asked.

## For agents (MCP)

- `task_create`: `owner`, `worker` (an agent or a person, by name or email) and `watchers` (names or emails). Leave them out for the workspace defaults.
- `task_update`: `owner`, `worker`, `add_watchers`, `remove_watchers`.
- `task_get`/`task_list`: each task shows `owner`, `worker` (with `(agent)` or `(person)`) and `watchers`.
- A task's run rules name its own owner (and its watchers, when it has any).

## Notifications

A device's notifications belong to the person who turned them on. A task's alerts (Needs you, ready for review) go to its owner, as they chose in My settings: which alerts, Telegram or not, their quiet hours. Watchers follow it as closely as each chose: every update, status changes (the default), or only when it is finished. See [settings-and-connections.md](settings-and-connections.md).

## Keeping customers apart later

Every person, agent and workspace belongs to an account (`accounts`, and `account_id` on users, brands and agents). One install is one account today; a hosted version can keep each customer's data apart by account without changing the data model.

## Tables

- `users`: `name`, `role` (admin | member), `account_id`.
- `accounts`: `owner_user_id`.
- `agents`: the connected agents (`main` is the one the app's adapter connects to), each with its `name` and `rules` (Rules for every run).
- `access`: (person, kind workspace | process | function, value).
- `user_agents`: which agents each person may use.
- `tasks`: `owner_id` (NULL = account owner), `worker` (`agent:<id>` | `user:<id>`, NULL = main agent).
- `task_watchers`, `task_messages` (what people write on a person-worked task).
- `brands`: `assign_to`, `default_owner_id`, `default_worker`.
- `push_subs.user_id`, `asks.user_id`.

Code: `src/people.js` (rules and data), `src/viewer.js` (who is looking, per request), routes in `src/server.js`, screens in `src/views.js`. Tests: `test/people.test.js`.
