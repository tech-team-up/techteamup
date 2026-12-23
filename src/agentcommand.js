// The install's commands for an agent's own settings (Agent keys, AI accounts) are the main agent's
// unless the install says they can serve added agents too: AGENT_COMMANDS_FOR lists those agents' keys
// ('a2', or 'a2,a3': an agent's key is its row's in Admin settings > Agents). For one of them the
// command gets `--agent a2` before its other words, and must act on that agent only.
export const AGENT_KEY = /^a[1-9]\d{0,8}$/;
export const commandAgents = (s) => [...new Set(String(s ?? '').split(/[\s,]+/).filter((x) => AGENT_KEY.test(x)))];
export const agentArgs = (agent) => {
  if (agent == null || agent === 'main') return [];
  if (!AGENT_KEY.test(agent)) throw new Error('No such agent.');
  return ['--agent', agent];
};
