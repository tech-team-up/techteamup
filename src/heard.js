import { listAgents } from './people.js';

// When each agent last got an answer from the workspace's tools (mcp.js), since this start. An agent that is
// connected asks something every few minutes, if only whether we're there, so a long silence means it is cut off,
// whatever the reason (a key that no longer fits, a wrong address, a program that gave up). Kept in memory: a
// restart starts the count afresh, and nothing about the call itself is noted.
const heard = new WeakMap();

export function noteHeard(db, agentId, at = Date.now()) {
  if (!heard.has(db)) heard.set(db, new Map());
  heard.get(db).set(agentId, at);
}

export const lastHeard = (db, agentId) => heard.get(db)?.get(agentId) ?? null;

// Every agent, with the seconds since; null when it hasn't been heard since this start.
export const agentsHeard = (db, now = Date.now()) => listAgents(db).map((a) => {
  const at = lastHeard(db, a.id);
  return { key: a.key, heard: at == null ? null : Math.max(0, Math.round((now - at) / 1000)) };
});
