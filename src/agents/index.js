// Which agent this TechTeamUp works with: AGENT in the env file (default hermes). Each adapter is a
// factory taking { env, ...test options } and returning an object kept to ./contract.js; to add an
// agent, write src/agents/<name>/index.js and list it here (https://techteamup.com/docs/agent-adapters/#adding).
import { CAPABILITIES, defineAgent } from './contract.js';
import { createHermesAgent, HERMES_CONNECTION } from './hermes/index.js';

export const ADAPTERS = Object.freeze({
  hermes: createHermesAgent,
});

// How each kind of agent is connected in Admin settings > Agents (fields, env names, live test).
export const AGENT_CONNECTIONS = Object.freeze({
  hermes: HERMES_CONNECTION,
});
export const agentKind = (env = process.env) => String(env.AGENT || 'hermes').trim().toLowerCase();

// The agents people can pick from, in the order the setup lists them: the name people know it by,
// one line on what it is, and where its own setup is explained. Only kinds with an adapter in
// ADAPTERS are offered (kindsOffered), so a new adapter shows here once it is listed above.
const DOCS = 'https://techteamup.com/docs/connect-your-agent/';
export const AGENT_KINDS = Object.freeze([
  { id: 'hermes', name: 'Hermes Agent', by: 'Nous Research', blurb: 'An open-source agent that keeps its own memory and skills and runs on your own machine or server.', docs: `${DOCS}#hermes` },
  { id: 'openclaw', name: 'OpenClaw', by: 'open source', blurb: 'The open-source personal assistant you run on your own machine and message from your chat apps.', docs: `${DOCS}#openclaw` },
  { id: 'claude-code', name: 'Claude Code', by: 'Anthropic', blurb: "Anthropic's agent, signed in with your Claude plan or an API key. Runs on the same machine as TechTeamUp.", docs: `${DOCS}#claude-code` },
  { id: 'codex', name: 'Codex', by: 'OpenAI', blurb: "OpenAI's agent, signed in with your ChatGPT plan. TechTeamUp connects to its app server.", docs: `${DOCS}#codex` },
  { id: 'opencode', name: 'OpenCode', by: 'open source', blurb: 'The open-source agent that works with most model providers. TechTeamUp connects to its server.', docs: `${DOCS}#opencode` },
]);
export const kindsOffered = () => AGENT_KINDS.filter((k) => ADAPTERS[k.id]);
export const kindInfo = (id) => AGENT_KINDS.find((k) => k.id === String(id || '').toLowerCase()) || (ADAPTERS[id] ? { id, name: id, by: '', blurb: '', docs: DOCS } : null);
// The kind the main agent uses: the one picked in the app (setup or Admin settings > Agents), else
// AGENT in the env file, else hermes. A picked kind whose adapter has gone falls back the same way.
export function mainKind(picked, env = process.env) {
  const p = String(picked || '').trim().toLowerCase();
  return p && ADAPTERS[p] ? p : agentKind(env);
}
// Whether TechTeamUp gives this kind of agent its tools itself (on every run, or through the
// agent's own API), so there is no instruction for the owner to send it.
export const joinsItself = (kind) => AGENT_CONNECTIONS[String(kind || '').toLowerCase()]?.joinsItself === true;
// Whether a member's runs with this kind of agent rest on it following its rules: true unless its
// connection says the adapter sends a member run's key as that run's own credential (runCredential).
export const limitedByRules = (kind) => AGENT_CONNECTIONS[String(kind || '').toLowerCase()]?.runCredential !== true;

export function createAgent(env = process.env, options = {}) {
  const kind = agentKind(env);
  const make = ADAPTERS[kind];
  if (!make) throw new Error(`AGENT=${kind}: there is no adapter by that name (known: ${Object.keys(ADAPTERS).join(', ')}). https://techteamup.com/docs/agent-adapters/ says how to add one.`);
  return defineAgent(make({ env, ...options }));
}

// One line per capability for the start-up log: what this agent turns on, and what stays off.
export function describeAgent(adapter) {
  const on = [...adapter.capabilities];
  const off = Object.keys(CAPABILITIES).filter((c) => !adapter.capabilities.has(c));
  return `agent: ${adapter.name} (${adapter.id}); on: ${on.join(', ') || 'core only'}${off.length ? `; off: ${off.join(', ')}` : ''}`;
}

export { CAPABILITIES, REQUIRED, defineAgent } from './contract.js';
