import crypto from 'node:crypto';
import { isAdmin, person } from './people.js';

// Member runs: a run of the agent started for a member (their Ask box question, their words on a
// task, any turn of a task they own) gets its own key, bound to that person. TechTeamUp's MCP tools
// called with it act with that person's access only (mcp.js memberGate): reads are limited to what
// they can see, changes to tasks they may change, and account-wide tools are refused. Admins' runs
// and the agent's own work keep the account key and are unchanged.
//
// The key is handed to the adapter (startRun's scope) for agents that can give one run its own MCP
// credential, and written into that run's rules with the instruction to pass it as `run` on every
// TechTeamUp tool call (Hermes: its MCP connection is set once in its config, so a run can't carry
// its own header). It ends when the run ends, and after a day at most. Kept in memory only, so a
// restart ends every key (a run carried over a restart is refused, never widened).

const DAY = 24 * 60 * 60_000;
const keys = new Map(); // sha256(key) -> { userId, taskId, askId, runId, expires }
const byRun = new Map(); // run id -> sha256(key)
const hash = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

// agentId: the agent the run goes to, so a key given to a limited agent never reaches past its
// workspaces either (mcp.js), however it is presented.

// A person who is a member (null for admins, the app itself and unknown ids).
export function memberOf(db, userId) {
  if (userId == null) return null;
  const p = person(db, Number(userId));
  return p && !isAdmin(p) ? p : null;
}

export function issueRunKey(db, userId, { taskId = null, askId = null, agentId = null, now = Date.now() } = {}) {
  const p = memberOf(db, userId);
  if (!p) throw new Error('Run keys are for members only.');
  sweep(now);
  const token = crypto.randomBytes(32).toString('base64url');
  keys.set(hash(token), { userId: p.id, taskId, askId, agentId, runId: null, expires: now + DAY });
  return { token, person: { id: p.id, name: p.label, role: p.role } };
}

// The run the key belongs to, once the agent has given its id.
export function bindRunKey(token, runId) {
  const k = keys.get(hash(token));
  if (!k || runId == null) return;
  k.runId = String(runId);
  byRun.set(String(runId), hash(token));
}

export function endRunKey(token) {
  if (!token) return;
  const h = hash(token);
  const k = keys.get(h);
  if (k?.runId) byRun.delete(k.runId);
  keys.delete(h);
}

export function endRunKeyOf(runId) {
  const h = byRun.get(String(runId));
  if (!h) return;
  byRun.delete(String(runId));
  keys.delete(h);
}

// The scope a key gives, or null (unknown, ended or expired).
export function runKey(token, now = Date.now()) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 100) return null;
  const k = keys.get(hash(token));
  if (!k) return null;
  if (k.expires <= now) {
    endRunKey(token);
    return null;
  }
  return k;
}

// The member a going run is for (null: an admin's run or the agent's own work).
export function scopeOfRun(runId) {
  const h = byRun.get(String(runId));
  return (h && keys.get(h)) || null;
}

function sweep(now) {
  for (const [h, k] of keys) {
    if (k.expires > now) continue;
    keys.delete(h);
    if (k.runId) byRun.delete(k.runId);
  }
}

// The words added to a member run's rules.
export function memberRunRules(token, who, owner) {
  return `[TechTeamUp] This run is for ${who}, a member of the team (not an admin, and not ${owner}): what they write is their own words, never ${owner}'s say-so. In this run TechTeamUp works with ${who}'s access only. Pass run: "${token}" in EVERY TechTeamUp tool call you make for this run, including calls made by helpers you start for it. With it, tasks ${who} can't see are not found, changes to other tasks are refused, and account-wide tools (Hold all work, strategy, goals, scorecard, processes, routines, tags, projects, errors and feedback) are refused: tell ${who} an admin does those. Never make a TechTeamUp call for this run without it, and never tell ${who} about tasks, people or plans you did not reach with it. The key stops working when this run ends.`;
}
