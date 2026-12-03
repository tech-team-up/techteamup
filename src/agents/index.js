// Which agent this TechTeamUp works with: AGENT in the env file (default hermes). Each adapter is a
// factory taking { env, ...test options } and returning an object kept to ./contract.js; to add an
// agent, write src/agents/<name>/index.js and list it here (https://techteamup.com/docs/agent-adapters/#adding).
import { CAPABILITIES, defineAgent } from './contract.js';
import { createHermesAgent, HERMES_CONNECTION } from './hermes/index.js';
import { createClaudeCodeAgent, CLAUDE_CODE_CONNECTION } from './claude-code/index.js';

export const ADAPTERS = Object.freeze({
  hermes: createHermesAgent,
  'claude-code': createClaudeCodeAgent,
});

// How each kind of agent is connected in Admin settings > Agents (fields, env names, live test).
export const AGENT_CONNECTIONS = Object.freeze({
  hermes: HERMES_CONNECTION,
  'claude-code': CLAUDE_CODE_CONNECTION,
});
export const agentKind = (env = process.env) => String(env.AGENT || 'hermes').trim().toLowerCase();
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
