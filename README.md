<p align="center">
  <img src="public/brand/ttu-logo.svg" alt="TechTeamUp" width="320">
</p>

<p align="center">
  The self-hosted task workspace for your AI agent.<br>
  <a href="https://techteamup.com/docs/install/">Install</a> ·
  <a href="https://techteamup.com/docs/how-it-works/">How it works</a> ·
  <a href="https://techteamup.com/docs/">Docs</a> ·
  <a href="VISION.md">Vision</a> ·
  <a href="https://techteamup.com/docs/contributing/">Contributing</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/tech-team-up/techteamup" alt="MIT licence"></a>
  <a href="https://github.com/tech-team-up/techteamup/releases"><img src="https://img.shields.io/github/v/release/tech-team-up/techteamup" alt="Latest release"></a>
  <a href="https://github.com/tech-team-up/techteamup/discussions"><img src="https://img.shields.io/github/discussions/tech-team-up/techteamup" alt="Discussions"></a>
</p>

<p align="center">
  <img src="docs/images/task-needs-you.webp" alt="A task waiting on its owner, with the agent's draft email ready to send" width="760">
</p>

# TechTeamUp

You ask your agent for work in any chat. It files each piece of work as a task, and every task lives in one place:

- **A chat about that job**, in the task's own agent session, so the agent keeps the full context and you can pick it up any time.
- **A timeline of what the agent did**, in plain words ("Read the supplier's pricing page", "Logged into the WordPress site"). Open any step to see the exact tool call and result.
- **A clear status**: Needs you, Working, Waiting on someone else, Ready for review, Done. Only you close a task.

When the agent needs you, you see exactly what it needs with everything required to decide (the email as it will be sent, the figures being compared) and answer with a tap. When it has finished, it sends the work for your review with the result and the evidence. It works on your phone and your computer.

## What's in it

- **Inbox**: what needs you first, then the work in progress, then what was finished.
- **Approvals and questions**: one-tap answers, approve an action with its full context in front of you, or several decisions asked one at a time.
- **Routines**: your agent's scheduled jobs, with every run that did something kept as a task.
- **Overview, projects and processes**: every workspace's projects, what's coming up, and each recurring process drawn as a map with its gaps.
- **People and agents**: each task has one owner, one worker (a person or an agent) and any watchers. Admins choose who sees which workspaces and processes, and who may use which agent.
- **Alerts your way**: phone and desktop notifications, Telegram, quiet hours, urgent codes and confirmations that need an answer now.
- **Optional extras**: voice notes typed up, voice calls with your agent, sharing from your phone's share menu.

## Your agent stays yours

TechTeamUp never installs anything into your agent or changes it. The agent reaches TechTeamUp through its MCP tools and the rules sent with each run, and TechTeamUp reaches the agent through the agent's own API. An adapter for [Hermes Agent](https://github.com/NousResearch/hermes-agent) ships today; adding another agent is one small module ([agent adapters](https://techteamup.com/docs/agent-adapters/)).

## Install

One line on Linux (no root, runs as a service for your user):

```bash
curl -fsSL https://raw.githubusercontent.com/tech-team-up/techteamup/main/scripts/install.sh | bash
```

Or with Docker:

```bash
curl -fsSLO https://raw.githubusercontent.com/tech-team-up/techteamup/main/compose.yaml && docker compose up -d
```

Open the setup link it prints (Docker: `docker compose logs techteamup`). The setup in the browser creates your admin login, connects your agent with a live check, asks where alerts go, and ends with one instruction you paste to your agent so it joins. Everything after the login can be skipped and done later.

Options, updating, backups and HTTPS are in the [install guide](https://techteamup.com/docs/install/).

## Documentation

Everything is at [techteamup.com/docs](https://techteamup.com/docs/).

- [Install](https://techteamup.com/docs/install/) and [connect your agent](https://techteamup.com/docs/connect-your-agent/)
- [How it works](https://techteamup.com/docs/how-it-works/), with tasks, answers, routines, alerts, Hold all work and Send later
- [People and access](https://techteamup.com/docs/people-and-access/) and [settings and connections](https://techteamup.com/docs/settings-and-connections/)
- [Security and HTTPS](https://techteamup.com/docs/security/) and [updating and backups](https://techteamup.com/docs/updating/)
- [Agent adapters](https://techteamup.com/docs/agent-adapters/), for connecting an agent other than Hermes

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [vision](VISION.md) first, then [contributing](https://techteamup.com/docs/contributing/). Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately ([SECURITY.md](SECURITY.md)).

## Licence

[MIT](LICENSE). You may run it, change it and use it in your own services.

Voice credit: the call voice is ElevenLabs; the local fallback voice is [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) by Kyutai, licensed CC BY 4.0; the `peter_yearsley` voice is from a public-domain LibriVox recording (Voice-Zero collection).
