<p align="center">
  <img src="public/brand/ttu-logo.svg" alt="TechTeamUp" width="320">
</p>

<p align="center">
  Project and task management for you, your team and your AI agent.<br>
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

TechTeamUp is where people and their AI agents work together. You ask your agent for work in any chat and it files each piece of work as a task, so you and your team can see every job in one place and stay on the same page. Each task keeps three things.

- **A chat about that job**, in the task's own agent session, so the agent keeps the full context and you can pick it up any time.
- **A timeline of what the agent did**, in plain words ("Read the supplier's pricing page", "Logged into the WordPress site"). Open any step to see the exact tool call and result.
- **A clear status**: Needs you, Working, Waiting on someone else, Ready for review, Done. Only you close a task.

When the agent needs you, you see exactly what it needs with everything required to decide (the email as it will be sent, the figures being compared) and answer with a tap. When it has finished, it sends the work for your review with the result and the evidence. It works on your phone and your computer.

## What's in it

- **Inbox**: what needs you first, then the work in progress, then what was finished.
- **Approvals and questions**: one-tap answers, approve an action with its full context in front of you, or several decisions asked one at a time.
- **Routines**: your agent's scheduled jobs, with every run that did something kept as a task.
- **Overview, projects and processes**: every workspace's projects, what's coming up, and each recurring process drawn as a map with its gaps.
- **People and agents**: each task has one owner, one worker (a person or an agent) and any watchers. Connect several agents, each with its own key and Call button, and hand a task from one to another with its conversation. Admins choose who sees which workspaces and processes, and who may use which agent.
- **Alerts your way**: phone and desktop notifications, Telegram, quiet hours, urgent codes and confirmations that need an answer now.
- **Optional extras**: email (alerts, Forgot password, invites), your agent's files in its tasks, voice notes typed up and voice calls with your agent, each set up with your own service, key or server. They show in the app from the start and say what they need until you connect them ([optional extras](https://techteamup.com/docs/settings-and-connections/#optional-extras)), and where only certain services work, Connections lists the ones we recommend ([recommended services](https://techteamup.com/docs/settings-and-connections/#recommended)). Sharing from your phone's share menu.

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

### Or let your agent install it

If your agent can run commands on a machine, copy this prompt into a private chat with it. It asks where TechTeamUp should run, suggests a machine, installs it, checks it works and sends you the setup link.

<details>
<summary>The install prompt</summary>

```text
Please install TechTeamUp for me. It's open source at https://github.com/tech-team-up/techteamup and the install guide is https://techteamup.com/docs/install/. Read the guide first and follow it.

Before you install anything, ask me where it should run and wait for my answer.
1. On the machine you run on. This is simplest, as long as the machine stays on.
2. On another Linux server I give you SSH access to.
3. In Docker, if I'd rather use containers.
Tell me which you'd pick for my setup and why. It needs 64-bit Linux (Intel/AMD or ARM) or Docker. For one person or a small team, 1 CPU core, 1 GB of memory and 10 GB of free disk is plenty. For a busy team, give it 2 cores, 2 GB of memory and 20 GB of disk.

Then do the install.
- Check the machine has curl and tar and that port 3140 is free. If it isn't, use another port.
- Install ffmpeg and poppler-utils if you're allowed to, so PDFs, videos and voice notes preview in the app.
- Run the install command from the guide as my normal user, never as root. Check it's running and that the page answers.
- Ask me if I want to use it from my phone or away from home. If I do, set up HTTPS the way https://techteamup.com/docs/security/#https shows, and check with me before you change anything on my network.
- If you're Hermes Agent, make sure your API server is switched on (https://techteamup.com/docs/connect-your-agent/#hermes). If that needs a restart, tell me what you changed and let me restart you. Don't restart yourself partway through. If you're a different agent, tell me whether TechTeamUp has an adapter for you yet (https://techteamup.com/docs/agent-adapters/).
- Send me the setup link in this private chat and nowhere else, with your API server's address and where to find its key. The link holds a one-time code that protects the first login.

When I've finished the setup in my browser, it gives me an instruction to send back to you. Once you've followed it, check you can see the workspace, then tell me how to update it, back it up and remove it.
```

</details>

## Documentation

Everything is at [techteamup.com/docs](https://techteamup.com/docs/).

- [Install](https://techteamup.com/docs/install/) and [connect your agent](https://techteamup.com/docs/connect-your-agent/)
- [How it works](https://techteamup.com/docs/how-it-works/), with tasks, answers, routines, alerts, Hold all work and Send later
- [People and access](https://techteamup.com/docs/people-and-access/) and [settings and connections](https://techteamup.com/docs/settings-and-connections/)
- [Security and HTTPS](https://techteamup.com/docs/security/) and [updating and backups](https://techteamup.com/docs/updating/)
- [Agent adapters](https://techteamup.com/docs/agent-adapters/), for connecting an agent other than Hermes

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [vision](VISION.md) first, then [contributing](https://techteamup.com/docs/contributing/). Everyone taking part follows the [code of conduct](.github/CODE_OF_CONDUCT.md). Report security problems privately ([SECURITY.md](.github/SECURITY.md)).

## Licence

[MIT](LICENSE). You may run it, change it and use it in your own services.

Voice credit: the call voice is ElevenLabs; the local fallback voice is [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) by Kyutai, licensed CC BY 4.0; the `peter_yearsley` voice is from a public-domain LibriVox recording (Voice-Zero collection).
