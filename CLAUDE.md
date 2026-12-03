# TechTeamUp

A task workspace for an AI agent (an adapter for Hermes Agent ships; others plug in, https://techteamup.com/docs/agent-adapters/). If a deployment keeps internal notes, they are in `docs/SPEC.md`, `docs/PRINCIPLES.md` and `STATE.md` (git-ignored). The user documentation lives on https://techteamup.com/docs/, not in this repo: a change in behaviour names the page to update in its pull request. How the code works, with file and test names, is in `docs/internals.md`. Read the principles before building or reviewing anything: working first, simple always beats more, read jobs as written, and no extra options, toggles, badges, charts or help text.

- Stack: one Node 22 process (Express, better-sqlite3, server-rendered HTML, small browser modules for live task pages). No build step.
- Code map:
  - `src/server.js`: routes and boot.
  - `src/tasks.js`: task logic, runs and safety nets.
  - `src/mcp.js`: MCP tools for the assistant.
  - `src/workers.js`: sub-tasks.
  - `src/cronsync.js`: scheduled jobs.
  - `src/timeline.js`: turns a transcript into steps.
  - `src/views.js`: HTML.
  - `src/auth.js`: login.
  - `src/people.js` + `src/viewer.js`: people, access, each task's owner, worker and watchers, and who is looking in a request (https://techteamup.com/docs/people-and-access/).
  - `src/notify.js`: alerts.
  - `src/names.js` + `src/clock.js`: the owner's and the agent's names (from the database) and the install's time zone, its short name and reply language (Admin settings > Time and language).
  - `src/errors.js` + `public/errors.js`: the app's own errors (server and browser), grouped in its database; shown at /errors, reviewed with the errors_list / errors_mark MCP tools.
- The agent's session transcript (and each worker's own log) is the only store of what it did. Never copy steps into the app database.
- Before each release, run `npm run check` (lint, tests, and the voice service's tests when `voice/.venv` exists). Tests run on a fixed clock (`test/setup.js`). The same lint and tests run on every pull request (.github/workflows/ci.yml).
- Secrets and deployment details live in the env file (see `.env.example`) or the app's encrypted connections, never in tracked files. Readers of the agent's host (runs, usage, processes) are an optional add-on outside this repo; the app keeps only their hooks (the `*_SSH_*` settings).
