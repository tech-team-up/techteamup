<p align="center">
  <img src="public/brand/ttu-logo.svg" alt="TechTeamUp" width="320">
</p>

<p align="center">
  Project and task management for you, your team and your AI agent.<br>
  <a href="https://techteamup.com/docs/install/">Install</a> ·
  <a href="https://techteamup.com/docs/how-it-works/">How it works</a> ·
  <a href="https://techteamup.com/docs/">Docs</a> ·
  <a href="https://techteamup.com/managed/">Managed service</a> ·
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
- **Actions that need a person's yes**: put payments, orders, price changes and deletions in another system behind a tap. TechTeamUp holds the key, the agent can only ask, and an owner chooses who can approve what. Give the agent read-only access of its own, as it can still act with any other key or signed-in browser it has ([approvals](https://techteamup.com/docs/approvals/)).
- **Routines**: your agent's scheduled jobs, with every run that did something kept as a task (for agents with a scheduler TechTeamUp can read, Hermes Agent today).
- **Repeating jobs**: ask in a task for work every morning, every Monday or once on a date, and TechTeamUp starts it there each time, with any agent. It uses only the access of the person who leads the task. Off until you set `REPEATING_JOBS=on` ([how to turn it on](https://techteamup.com/docs/how-it-works/#repeating-jobs)).
- **Chats**: each project's and workspace's chat in one list, with what needs you in each. Its tasks' questions show in the chat as the same cards, answered there, and a task opens beside the chat on a computer.
- **Overview, projects and processes**: every workspace's projects, what's coming up, and each recurring process drawn as a map with its gaps.
- **Change things where you see them**: rename, move, tag, finish, archive or delete workspaces, projects and tasks from one short menu, with Undo. Your agent keeps what you set by hand ([how it works](https://techteamup.com/docs/how-it-works/#change)).
- **Who sees what**: shape workspaces like your company, with any names and any nesting, and a person in as many as needed. Each task shows who can see it, and can be kept private. Each workspace has its own skills. With a guard in your agent, an owner also chooses which workspaces use each of its connected accounts ([one for Hermes Agent](scripts/hermes-team-guard) is included).
- **Who gets what** (not ready to use yet): a whole team shares one agent, and each person gets what their job needs from what people write, their files and your connected systems. Off until an owner switches it on, and needs Hermes Agent with our guard ([how](https://techteamup.com/docs/people-and-access/#who-gets-what)).
- **People and agents**: each task has one lead, one worker (a person or an agent) and any watchers. Connect several agents, each with its own key and Call button and, if you choose, limited to its own workspaces, and hand a task from one to another with its conversation. Admins choose who sees which workspaces and processes, and who may use which agent.
- **Your own look**: put your company's logo and brand colours on the app, its sign-in page and its emails, and give each agent the name it answers to ([how](https://techteamup.com/docs/settings-and-connections/#admin)).
- **Alerts your way**: phone and desktop notifications, Telegram, quiet hours, urgent codes and confirmations that need an answer now.
- **Optional extras**: email (alerts, Forgot password, invites), your agent's files in its tasks, voice notes typed up and voice calls with your agent, each set up with your own service, key or server. They show in the app from the start and say what they need until you connect them ([optional extras](https://techteamup.com/docs/settings-and-connections/#optional-extras)), and where only certain services work, Connections lists the ones we recommend ([recommended services](https://techteamup.com/docs/settings-and-connections/#recommended)). Sharing from your phone's share menu.
- **WhatsApp chats, read only**: people link their own WhatsApp and tick the chats the agent may look things up in. It's a separate program that you set up. WhatsApp doesn't allow linking like this and can close an account that does, so read [what it means](https://techteamup.com/docs/settings-and-connections/#whatsapp) first.

## Works with the agent you already use

The setup asks which agent you use, and you can switch later or run several side by side.

| Agent | How TechTeamUp connects | Setup |
|---|---|---|
| [Claude Code](https://github.com/anthropics/claude-code) | Anthropic's Claude Agent SDK, on the same machine | [Connect Claude Code](https://techteamup.com/docs/connect-your-agent/#claude-code) |
| [Codex](https://github.com/openai/codex) | Codex's app server | [Connect Codex](https://techteamup.com/docs/connect-your-agent/#codex) |
| [OpenClaw](https://github.com/openclaw/openclaw) | The OpenClaw Gateway | [Connect OpenClaw](https://techteamup.com/docs/connect-your-agent/#openclaw) |
| [OpenCode](https://github.com/anomalyco/opencode) | `opencode serve` | [Connect OpenCode](https://techteamup.com/docs/connect-your-agent/#opencode) |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | Hermes' API server | [Connect Hermes Agent](https://techteamup.com/docs/connect-your-agent/#hermes) |

TechTeamUp never installs anything into your agent or changes it. It reaches the agent through the interface the agent's makers provide, and the agent reaches TechTeamUp through its MCP tools and the rules sent with each run. Claude Code, Codex, OpenClaw and OpenCode are given those tools by TechTeamUp itself, so there is nothing to paste. Adding another agent is one small module ([agent adapters](https://techteamup.com/docs/agent-adapters/)).

## Install

One line on Linux (no root, runs as a service for your user):

```bash
curl -fsSL https://raw.githubusercontent.com/tech-team-up/techteamup/main/scripts/install.sh | bash
```

Or with Docker:

```bash
curl -fsSLO https://raw.githubusercontent.com/tech-team-up/techteamup/main/compose.yaml && docker compose up -d
```

Open the setup link it prints (Docker: `docker compose logs techteamup`). The setup in the browser creates your admin login, asks which agent you use and connects it with a live check, then asks where alerts go. Hermes Agent ends with one instruction you paste to it, and the other agents need nothing pasted. Everything after the login can be skipped and done later.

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
- Find your own section on https://techteamup.com/docs/connect-your-agent/ (Claude Code, Codex, OpenClaw, OpenCode or Hermes Agent) and do what it says on your side, such as starting your server. If that needs a restart, tell me what you changed and let me restart you. Don't restart yourself partway through. If you're a different agent, tell me whether TechTeamUp has an adapter for you yet (https://techteamup.com/docs/agent-adapters/).
- Send me the setup link in this private chat and nowhere else, with what the setup will ask for about you (your address and where to find your key or token, if you have one). The link holds a one-time code that protects the first login.

If the setup gives me an instruction to send back to you, follow it and check you can see the workspace. Then tell me how to update it, back it up and remove it.
```

</details>

## Have it hosted for you

TechTeamUp is free and open source, and hosting it yourself gives you the whole app. If you'd like someone else to look after it, there is a [managed service](https://techteamup.com/managed/). Your team gets a private server with TechTeamUp, Hermes Agent and its memory already set up, updated and backed up, and you connect your own Claude or ChatGPT account. [Tell us about your team](https://techteamup.com/managed/#enquire) and we'll reply by email.

## Documentation

Everything is at [techteamup.com/docs](https://techteamup.com/docs/).

- [Install](https://techteamup.com/docs/install/) and [connect your agent](https://techteamup.com/docs/connect-your-agent/)
- [How it works](https://techteamup.com/docs/how-it-works/), with tasks, answers, routines, alerts, Hold all work and Send later
- [People and access](https://techteamup.com/docs/people-and-access/), [approvals](https://techteamup.com/docs/approvals/) and [settings and connections](https://techteamup.com/docs/settings-and-connections/)
- [Security and HTTPS](https://techteamup.com/docs/security/) and [updating and backups](https://techteamup.com/docs/updating/)
- [The phone apps](https://techteamup.com/docs/mobile-app/), free [on Google Play](https://play.google.com/store/apps/details?id=com.techteamup.app) for Android and [on the App Store](https://apps.apple.com/app/techteamup/id6850646248) for iPhone and iPad, with your own server or the managed service
- [Agent adapters](https://techteamup.com/docs/agent-adapters/), how each agent is connected and how to add another

## Contributing

Bug reports, ideas and pull requests are welcome. Read the [vision](VISION.md) first, then [contributing](https://techteamup.com/docs/contributing/). Everyone taking part follows the [code of conduct](.github/CODE_OF_CONDUCT.md). Report security problems privately ([SECURITY.md](.github/SECURITY.md)).

## Licence

[MIT](LICENSE). You may run it, change it and use it in your own services.

Voice credit: the call voice is ElevenLabs; the local fallback voice is [Pocket TTS](https://github.com/kyutai-labs/pocket-tts) by Kyutai, licensed CC BY 4.0; the `peter_yearsley` voice is from a public-domain LibriVox recording (Voice-Zero collection).
