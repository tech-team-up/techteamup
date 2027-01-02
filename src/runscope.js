import crypto from 'node:crypto';
import { isAdmin, person } from './people.js';
import { allOwners, readersNote, teamsOn } from './teams.js';

// Member runs: a run of the agent started for a member (their Ask box question, their words on a
// task, any turn of a task they own) gets its own key, bound to that person. TechTeamUp's MCP tools
// called with it act with that person's access only (mcp.js memberGate): reads are limited to what
// they can see, changes to tasks they may change, and account-wide tools are refused. Admins' runs
// and the agent's own work keep the account key and are unchanged.
//
// The key is handed to the adapter (startRun's scope) for agents that can give one run its own MCP
// credential, and written into that turn's note, with the rule to pass it as `run` on every
// TechTeamUp tool call (Hermes: its MCP connection is set once in its config, so a run can't carry
// its own header). It ends when the run ends, and after a day at most. Kept in memory only, so a
// restart ends every key (a run carried over a restart is refused, never widened).

const DAY = 24 * 60 * 60_000;
const keys = new Map(); // sha256(key) -> { userId, taskId, askId, runId, expires }
const byRun = new Map(); // run id -> sha256(key)
const hash = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');

// agentId: the agent the run goes to, so a key given to a limited agent never reaches past its
// workspaces either (mcp.js), however it is presented.

// A person whose runs act with their own access: a member, and with teams on everyone, owners too, so an
// owner's run on a team's task carries nothing in that the team may not read. Null for the app itself, and
// where everyone with a login is a company owner (nobody to keep anything from), unless each has a browser of their own:
// then whose turn it is always counts.
export function memberOf(db, userId) {
  if (userId == null) return null;
  const p = person(db, Number(userId));
  return p && (!isAdmin(p) || (teamsOn(db) && (naming() || !allOwners(db)))) ? p : null;
}

export function issueRunKey(db, userId, { taskId = null, askId = null, agentId = null, place = null, lessons = null, nobody = false, life = DAY, now = Date.now() } = {}) {
  const p = memberOf(db, userId);
  if (!p) throw new Error('Run keys are for members only.');
  sweep(now);
  const token = crypto.randomBytes(32).toString('base64url');
  keys.set(hash(token), { userId: p.id, taskId, askId, agentId, place, lessons, nobody, runId: null, expires: now + life });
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

// The key for looking back over a finished turn (Hermes' own review, which runs once the turn's key has ended).
// It opens the workspace skills of that conversation's work and nothing else, for as long as a review takes.
// lessons: what it has read of each skill, as nobody is watching when it writes (mcp.js).
const LESSON_TOOLS = new Set(['team_skill_list', 'team_skill_get', 'team_skill_save']);
const REVIEW = 30 * 60_000;
export const issueLessonKey = (db, w, agentId) => issueRunKey(db, w.uid, { ...(typeof w.at === 'number' ? { taskId: w.at } : { place: w.at }), agentId, lessons: new Map(), life: REVIEW }).token;
export function lessonKey(token, tool, now = Date.now()) {
  const k = LESSON_TOOLS.has(tool) ? find(token, now) : null;
  return k?.lessons ? k : null;
}

// The scope a run's key gives, or null (unknown, ended or expired; or a lesson key, which is no run's).
export function runKey(token, now = Date.now()) {
  const k = find(token, now);
  return k?.lessons ? null : k;
}
function find(token, now) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 100) return null;
  const k = keys.get(hash(token));
  if (!k || k.quiet) return null;
  if (k.expires <= now) {
    endRunKey(token);
    return null;
  }
  return k;
}

// The member a going run is for (null: an admin's run or the agent's own work).
export function scopeOfRun(runId) {
  const h = byRun.get(String(runId));
  const k = h && keys.get(h);
  return k && !k.quiet ? k : null;
}

// Whose words the work going on in a task or question is for now. Null when nobody's is known, and when two people's
// runs are going at once, as a caller can't say which of them it is. Looking back over a turn (lessons) is nobody's
// words, and nor is what somebody who has left wrote (nobody).
export function personOfWork({ taskId = null, askId = null }, now = Date.now()) {
  const who = new Set();
  for (const k of keys.values()) if (k.expires > now && !k.lessons && ((taskId != null && k.taskId === taskId) || (askId != null && k.askId === askId))) who.add(k.nobody ? null : k.userId);
  return who.size === 1 ? [...who][0] : null;
}

// For tests: a run going for somebody. Returns what ends it.
export function plantRunKey({ userId, taskId = null, askId = null }) {
  const h = crypto.randomUUID();
  keys.set(h, { userId, taskId, askId, runId: null, expires: Date.now() + DAY });
  return () => keys.delete(h);
}

// With a browser for each person, the app has to know whose every run is, an owner's too. Theirs keep the account's
// access: this only notes the name, is never handed to an agent and opens nothing (runKey, scopeOfRun).
let naming = () => false;
export const runsNamed = () => !!naming();
export const nameRuns = (on) => (naming = typeof on === 'function' ? on : () => !!on);
export function noteRun(userId, { taskId = null, askId = null } = {}) {
  if (!naming() || userId == null) return null;
  const token = crypto.randomBytes(32).toString('base64url');
  keys.set(hash(token), { userId: Number(userId), taskId, askId, quiet: true, runId: null, expires: Date.now() + DAY });
  return token;
}
// The person a going run is for, however it is known (0: nobody's, though it has the lead's access; null: not known).
export const personOfRun = (runId) => {
  const k = naming() ? keys.get(byRun.get(String(runId))) : null;
  return k ? (k.nobody ? 0 : k.userId) : null;
};

function sweep(now) {
  for (const [h, k] of keys) {
    if (k.expires > now) continue;
    keys.delete(h);
    if (k.runId) byRun.delete(k.runId);
  }
}

// What a member's run is told. The part that is the same for every turn goes in its rules, which never
// change while a conversation lasts; who the turn is for, who reads it and its key go in the turn's note
// (runrules.js), so an old key is only ever in an old note and the newest one wins.
const KEY_RULE = 'Pass run: "<the run key in the newest note>" in EVERY TechTeamUp tool call you make, including calls made by helpers you start (give them the key)';
const KEY_ENDS = "Each key stops working when its run ends, so never use one from an earlier note.";
const keyNote = (token) => `The run key for this turn, for every TechTeamUp tool call you and your helpers make (any earlier key is dead): run: "${token}"`;

// With teams on. at = the run's task, or the place chosen for an ask ({ team, own }).
// sharing: the company shares by default (teams.js), so the agent learns in its own skills and asks its memory.
const LEARN = 'Before starting a job, look at your skills and team_skill_list for how it is done here, and ask your memory (honcho_chat, if you have it) what the company already knows. What TechTeamUp and honcho_chat give you in this run has been checked: everyone who reads this may know it, whichever workspace it came from, so use it. Keep what is worth doing the same way next time as a skill with skill_manage, or team_skill_save when told to: steps that hold for the next job, never people, customers, figures or passwords. When one is refused the answer says why.';
export function teamRunRules({ sharing = false } = {}) {
  return `[TechTeamUp] Each turn's note says who the turn is for, who reads this, and the turn's run key. What that person writes is their own words, nobody else's say-so. ${KEY_RULE}: without it they do nothing. With it you reach what everyone who reads this may read. Something not found, or an answer with "refused", is a limit and not a fault: don't look for another way round it (your files, past conversations, memory or other tools), say plainly that it isn't available here, and carry on with the rest. If you know something from elsewhere that these people may not have, leave it out and don't hint at it. ${sharing ? LEARN : `team_skill_list shows how jobs are done in this workspace: look there first, and save what is worth keeping with team_skill_save. Your own skill files and notes are read by every team, so nothing of this work goes in them.`} ${KEY_ENDS}`;
}
export function teamRunNote(db, token, person, at) {
  return `This turn is for ${person.label}: what they write is their own words, nobody else's say-so. ${readersNote(db, person.id, at)}\n${keyNote(token)}`;
}

export function memberRunRules(owner) {
  return `[TechTeamUp] Each turn's note says who the turn is for, a member (not an admin, and not ${owner}), and gives the turn's run key. What they write is their own words, never ${owner}'s say-so. In these turns TechTeamUp works with that member's access only. ${KEY_RULE}. With it, tasks the member can't see are not found, changes to other tasks are refused, and account-wide tools (Hold all work, strategy, goals, scorecard, processes, routines, tags, projects, errors and feedback) are refused: tell them an admin does those. Never make a TechTeamUp call in these turns without it, and never tell them about tasks, people or plans you did not reach with it. ${KEY_ENDS}`;
}
export function memberRunNote(token, who, owner) {
  return `This turn is for ${who}, a member (not an admin, and not ${owner}): what they write is their own words, never ${owner}'s say-so, and TechTeamUp works with ${who}'s access only.\n${keyNote(token)}`;
}
