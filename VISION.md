# Vision

TechTeamUp is the place where people and their AI agents work together by task.

Working with an agent through a chat app is fine for a quick question. For real work it falls apart: jobs get mixed up in one long thread, you can't see what the agent actually did, and the things it needs from you get lost. TechTeamUp gives every piece of work its own task, with its own conversation, a plain-words timeline of what the agent did and a clear status, so you always know what needs you, what is moving and what is finished.

Every proposed change is judged against this page.

## What TechTeamUp is

- **A task workspace for AI agents.** The agent files and runs the work. People see it, steer it, answer what it needs and approve what it finished.
- **A control and interface layer on top of your agent.** It connects through standard routes only: its MCP tools and the rules it sends with each run, and the agent's own API. Nothing is installed in or patched into the agent.
- **Agent agnostic.** One small adapter sits between the app and the agent. Hermes Agent ships first; others plug in the same way.
- **For people and agents together.** Every task has one owner (a person), one worker (a person or an agent) and anyone else who wants to follow it. Admins decide who sees which workspaces and processes and who may use which agent.
- **Self-hosted, simple to run.** One install command or a container image, a short browser setup, one Node process and a SQLite file.
- **Phone first as much as desktop.** Every job works on a phone.

## What TechTeamUp is not

- **Not an agent.** It doesn't think, plan or call models for the work. Your agent does.
- **Not a general project management tool.** No Gantt charts, sprints, story points, time tracking or custom fields. Tasks exist because an agent is doing the work.
- **Not a chat app.** Conversations belong to a piece of work, not to a channel.
- **Not a place that copies the agent's data.** The agent's own session record is the history of what it did. The app reads it rather than storing a second copy.
- **Not tied to one agent, one model or one cloud.**

## How it should feel

- **Working first.** Every job works end to end, reliably, before anything is polished or added.
- **Simple always beats more.** Every option, screen or word is something every user has to understand. The smallest change that does the job wins. No settings "in case", no second way to do the same thing, no badges or charts nobody acts on, no help text explaining a screen (change the screen instead).
- **The owner's attention is precious.** The app asks for it only when the work truly needs a person, and when it does, everything needed to decide is in front of them with an answer one tap away.
- **Plain words.** Steps, statuses and messages read the way a person would describe their own work.
- **Nothing gets lost.** Work never goes quiet without someone being told, and nothing a person sends is dropped.

## How contributions are decided

- Fixes and small improvements that fit this page are reviewed, tested and merged.
- Anything that changes what the product does or how it feels is decided by the maintainers against this page. A clear "no" with the reason is a normal outcome, not a judgement of the work.
- Features are judged on real use. "Someone might want it" is not enough; "here is the job I couldn't do" is.
