# Team guard for Hermes

Keeps teams apart on one Hermes agent that several TechTeamUp teams share. Before every use of a connected account (an MCP server) or the web, it asks TechTeamUp whether this conversation's team may, and refuses the tools that read other conversations or change what every team shares. Anything but a clear yes is a no.

With Honcho memory it also holds what the agent recalls to what the task's readers may know, and refuses a memory the agent names that isn't the one this work is filed in. When workspace access has sharing off, it refuses a question across everyone's memory too. Each new conversation opens with the stored facts that fit its first message: Honcho's own answer arrives after the first turn, so without this a one-turn task has no memory. With workspace access and sharing on, they come only from those same places. With sharing off, they come only from the memory the work is filed in, and with workspace access off, from the memory of the person who wrote, whoever else can read the task. Nothing is looked up when `honcho.json` sets `pinUserPeer` or `runtimePeerPrefix`.

Install, as the agent's user:

```
cp -r scripts/hermes-team-guard ~/.hermes/plugins/ttu-team-guard
hermes plugins enable ttu-team-guard
hermes gateway restart
```

Where you can, make the folder root's, so the agent can't change it. It uses the `techteamup` MCP server's address and `TECHTEAMUP_MCP_TOKEN` from the agent's own settings. A company owner then chooses who uses each account in Admin settings › Connections.

Use it with these Hermes settings, which close what TechTeamUp can't see: `agent.disabled_toolsets: [session_search, cronjob, kanban, browser, computer_use]`, `terminal.backend: docker`, `terminal.container_persistent: false` and `terminal.docker_network: false`. Leave the `memory` tool group on, since switching it off also stops recall from a memory plugin. The guard refuses the shared notes itself. Work that repeats is set up in TechTeamUp instead (`task_repeat`, with `REPEATING_JOBS=on` in the app's settings), where each run is a turn of its task.

After a long turn Hermes looks back over it to save what it learned as a skill, on the same AI account. In a workspace whose skills TechTeamUp keeps, let that review use them, and switch off its reminder about shared notes, which the guard refuses:

```yaml
memory:
  nudge_interval: 0
auxiliary:
  background_review:
    extra_tools:
      - mcp__techteamup__team_skill_list
      - mcp__techteamup__team_skill_get
      - mcp__techteamup__team_skill_save
      - tool_describe
```

`tool_describe` lets it read how those tools are called, which Hermes leaves out of a long tool list. TechTeamUp gives each review a key that opens that workspace's skills and nothing else, for 30 minutes. The guard leaves the review out, before it uses any AI, when it could save nothing: private work, no answer from TechTeamUp, a skill saved in the last few steps, or `team_skill_save` missing from `extra_tools`. Without `nudge_interval: 0` Hermes can still run a review for its shared notes, which uses AI and saves nothing. Hermes' own line on a finished review says `result=none` for a skill saved this way, so the guard writes a line of its own.

An MCP server called `web-browser` is taken in turns: one conversation at a time, free again as soon as its turn ends. A conversation that has started helpers keeps it until it has been left alone for 90 seconds, because they may still be using it. With Who gets what on, its pages go to TechTeamUp before the agent sees them, and a picture passes only when everyone reading the work may have everything.
