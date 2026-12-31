// The install's commands for an agent's own settings (Agent keys, AI accounts) are the main agent's
// unless the install says they can serve added agents too: AGENT_COMMANDS_FOR lists those agents' keys
// ('a2', or 'a2,a3': an agent's key is its row's in Admin settings > Agents). For one of them the
// command gets `--agent a2` before its other words, and must act on that agent only.
export const AGENT_KEY = /^a[1-9]\d{0,8}$/;
export const commandAgents = (s) => [...new Set(String(s ?? '').split(/[\s,]+/).filter((x) => AGENT_KEY.test(x)))];
// A person's own browser (personbrowsers.js) takes 1Password too, as p and their number.
export const PERSON_KEY = /^p[1-9]\d{0,2}$/;
export const agentArgs = (agent) => {
  if (agent == null || agent === 'main') return [];
  if (!AGENT_KEY.test(agent) && !PERSON_KEY.test(agent)) throw new Error('No such agent.');
  return ['--agent', agent];
};

// The web gates in front of agents' own browsers: BROWSER_GATE_URL and BROWSER_GATE_KEY for the main agent's,
// the same with _A2 (its key in capitals) for an added agent's.
export function browserGates(env) {
  const out = [];
  for (const k of Object.keys(env).sort()) {
    const m = /^BROWSER_GATE_URL(?:_(A[1-9]\d{0,8}))?$/.exec(k);
    const key = m && env[m[1] ? `BROWSER_GATE_KEY_${m[1]}` : 'BROWSER_GATE_KEY'];
    // BROWSER_PEOPLE=1: the main agent's gate has a browser for each person behind it (personbrowsers.js).
    if (key && env[k]) out.push({ ...(!m[1] && env.BROWSER_PEOPLE === '1' ? { people: true } : {}), agent: m[1] ? m[1].toLowerCase() : 'main', url: env[k].replace(/\/$/, ''), key });
  }
  return out;
}
