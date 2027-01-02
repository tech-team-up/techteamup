// What an agent may use for a team, once teams are on (teams.js decides who reads what):
//
// - Team skills: how a team does its work, saved from its tasks and read only where that team's work is
//   read. They are kept here and not in the agent's own skill files, because an agent shows every file's
//   name to everybody it works for.
// - Connections: the agent's connected accounts (its MCP servers). An owner says which teams may use each.
//   One nobody has set yet is used only in work that company owners alone read. A guard in the agent asks
//   here before every such call (server.js /api/agent/may), so it never rests on what the agent decides.
import { textMax } from './limits.js';
import { POOL_SCHEMA } from './agents/pool.js';
import { getTaskById } from './db.js';
import { agentWorkspaces, isMainAgent, mainAgent, ownerIdOf, person } from './people.js';
import { knowsOn } from './knows.js';
import { allOwners, isOutside, memoryScopes, mustBeOwner, openTeams, sharesByDefault, noteChange, ownersOnly, runTeams, startsIn, team, teachesTeam, teamsOn } from './teams.js';

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const line = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const SKILL_NAME = textMax('name', 60, { fail: bad });
export const SKILL_ABOUT = textMax('about', 200, { rest: 'it is one line on when to use it, and the steps go in body', fail: bad });
// Read whole into a run each time it is used, and by the person who checks it.
export const SKILL_BODY = textMax('body', 20_000, { rest: 'long reference material goes in a file on the task, given in files', fail: bad });
export const USES = ['owners', 'everyone', 'teams'];

export function setupTeamUse(db) {
  db.exec(POOL_SCHEMA); // which agent holds a conversation (workOf)
  db.exec(`CREATE TABLE IF NOT EXISTS team_skills (
    id INTEGER PRIMARY KEY,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    about TEXT NOT NULL,
    body TEXT NOT NULL,
    from_ref TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    UNIQUE (brand_id, name)
  );
  -- What a skill said before each change, so a bad save can be put right.
  CREATE TABLE IF NOT EXISTS team_skill_past (id INTEGER PRIMARY KEY, brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE, name TEXT NOT NULL, about TEXT NOT NULL, body TEXT NOT NULL, from_ref TEXT NOT NULL, ended_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS agent_connections (
    agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    used_by TEXT NOT NULL DEFAULT 'owners' CHECK (used_by IN ('owners', 'everyone', 'teams')),
    seen_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, name)
  );
  CREATE TABLE IF NOT EXISTS agent_connection_teams (
    agent_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    brand_id INTEGER NOT NULL REFERENCES teams(brand_id) ON DELETE CASCADE,
    PRIMARY KEY (agent_id, name, brand_id),
    FOREIGN KEY (agent_id, name) REFERENCES agent_connections(agent_id, name) ON DELETE CASCADE
  );`);
}

// --- Team skills -----------------------------------------------------------------------------------
// The teams whose skills a run reads. at: its task's id, or the place chosen for an ask ({ team, own }).
function readable(db, { uid = null, at = null, agent = null } = {}) {
  if (!teamsOn(db)) throw bad('Workspace skills need workspace access, and it is not switched on.');
  const ids = uid == null ? null : runTeams(db, uid, at);
  const its = agent ? agentWorkspaces(db, agent) : null;
  return { has: (id) => (!ids || ids.has(id)) && (!its || its.has(id)) };
}
const COLS = 'SELECT s.*, b.name AS team FROM team_skills s JOIN brands b ON b.id = s.brand_id';
const pub = (s, body = false) => ({ team: s.team, name: s.name, about: s.about, updated_at: new Date(s.updated_at).toISOString(), ...(body ? { body: s.body, from_task: s.from_ref || null } : {}) });

export const skillsOf = (db, brandId) => db.prepare(`${COLS} WHERE s.brand_id = ? ORDER BY s.name`).all(brandId);
export function listSkills(db, who) {
  const ok = readable(db, who);
  return db.prepare(`${COLS} ORDER BY b.sort, b.id, s.name`).all().filter((s) => ok.has(s.brand_id)).map((s) => pub(s));
}
export function getSkill(db, who, { name, team: t = null }) {
  const ok = readable(db, who);
  const all = db.prepare(`${COLS} WHERE s.name = ? ORDER BY b.sort, b.id`).all(line(name)).filter((s) => ok.has(s.brand_id) && (!t || s.team.toLowerCase() === line(t).toLowerCase()));
  // Two teams can each have one of the same name: the task's own team's first.
  const home = who.at == null ? null : typeof who.at === 'object' ? Number(who.at.team) : db.prepare('SELECT brand_id FROM tasks WHERE id = ?').get(who.at)?.brand_id;
  const s = all.find((x) => x.brand_id === home) || all[0];
  if (!s) throw bad(`No workspace skill called "${line(name)}" here.`, 404);
  who.lessons?.set(s.id, s.updated_at);
  return pub(s, true);
}
// Where a run may save: its task's own team, and only when everyone who will read the skill can read the
// task it was learned on (so nothing private, or shared with fewer people, is taught to the whole team).
// checked: a person looks at it before it is saved, so it goes here even where the agent keeps its own skills.
function saveTo(db, { uid = null, at = null, agent = null }, named, checked = false) {
  if (!teamsOn(db)) throw bad('Workspace skills need workspace access, and it is not switched on.');
  if (uid == null) {
    const b = db.prepare('SELECT b.id FROM brands b JOIN teams t ON t.brand_id = b.id WHERE b.name = ? COLLATE NOCASE OR b.key = ? COLLATE NOCASE').get(line(named), line(named));
    if (!b) throw bad('Say which workspace it is for (team).');
    return b.id;
  }
  const id = teachesTeam(db, uid, at);
  if (id == null) throw bad('This work is read by fewer people than the workspace, so what was learned on it can\'t be saved as a workspace skill.', 403);
  if (!checked && learnsItself(db, agent || mainAgent(db), id)) throw bad('Save this in your own skills (skill_manage): this workspace\'s work is open to everyone you work for.', 409);
  const its = agent ? agentWorkspaces(db, agent) : null;
  if (its && !its.has(id)) throw bad('That workspace is not one of yours.', 403);
  return id;
}
const keepPast = (db, s) => db.prepare('INSERT INTO team_skill_past (brand_id, name, about, body, from_ref, ended_at) VALUES (?, ?, ?, ?, ?, ?)').run(s.brand_id, s.name, s.about, s.body, s.from_ref, Date.now());
// The checked words of a skill and the team it would go in: { id, name, about, body }.
export function skillPlace(db, who, { name, about, body, team: named = null }, checked = false) {
  const n = line(name);
  const a = line(about);
  const text = String(body ?? '').trim();
  if (!n) throw bad(`name is required: what the skill is called (${SKILL_NAME.most}).`);
  if (!a) throw bad(`about is required: one line on when to use it (${SKILL_ABOUT.most}).`);
  if (!text) throw bad(`body is required: the steps (${SKILL_BODY.most}).`);
  SKILL_NAME.check(n);
  SKILL_ABOUT.check(a);
  SKILL_BODY.check(text);
  return { id: saveTo(db, who, named, checked), name: n, about: a, body: text };
}
export function saveSkill(db, who, given) {
  const { id, name: n, about: a, body: text } = skillPlace(db, who, given);
  // A save replaces the whole skill. A review after the turn has nobody watching, so it must have read this version.
  if (who.lessons) {
    const now = db.prepare('SELECT id, updated_at FROM team_skills WHERE brand_id = ? AND name = ?').get(id, n);
    if (now && who.lessons.get(now.id) !== now.updated_at) throw bad(`There is a skill called "${n}" already. Read it with team_skill_get, then save all of it again with your change in it.`, 409);
  }
  const ref = typeof who.at === 'number' ? db.prepare('SELECT ref FROM tasks WHERE id = ?').get(who.at)?.ref || '' : '';
  return db.transaction(() => {
    const old = db.prepare('SELECT * FROM team_skills WHERE brand_id = ? AND name = ?').get(id, n);
    if (old) keepPast(db, old);
    db.prepare(`INSERT INTO team_skills (brand_id, name, about, body, from_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(brand_id, name) DO UPDATE SET about = excluded.about, body = excluded.body, from_ref = excluded.from_ref, updated_at = excluded.updated_at`).run(id, n, a, text, ref, Date.now());
    const s = db.prepare(`${COLS} WHERE s.brand_id = ? AND s.name = ?`).get(id, n);
    who.lessons?.set(s.id, s.updated_at);
    return { ...pub(s), saved: old ? 'changed' : 'new' };
  })();
}
// An owner takes one away on the team's page.
export function removeSkill(db, id, by) {
  mustBeOwner(db, by);
  const s = db.prepare(`${COLS} WHERE s.id = ?`).get(Number(id));
  if (!s) throw bad('That skill has gone.', 404);
  db.transaction(() => {
    keepPast(db, s);
    db.prepare('DELETE FROM team_skills WHERE id = ?').run(s.id);
    noteChange(db, by, `${s.team}: skill removed, ${s.name}`);
  })();
  return s;
}

// --- Connections -----------------------------------------------------------------------------------
// The web: every team's until an owner limits it. (Pages it opens can carry words out in their address.)
export const WEB = 'web';
export const CONNECTION_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export function listConnections(db, agentId) {
  return db.prepare('SELECT * FROM agent_connections WHERE agent_id = ? ORDER BY name').all(agentId).map((c) => ({ ...c, teams: db.prepare('SELECT brand_id FROM agent_connection_teams WHERE agent_id = ? AND name = ?').all(agentId, c.name).map((r) => r.brand_id) }));
}
export function sawConnections(db, agentId, names) {
  const add = db.prepare('INSERT INTO agent_connections (agent_id, name, seen_at, used_by) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, name) DO UPDATE SET seen_at = excluded.seen_at');
  for (const n of new Set([].concat(names ?? []).map(String))) if (CONNECTION_RE.test(n)) add.run(agentId, n, Date.now(), n === WEB ? 'everyone' : 'owners');
}
export function setConnection(db, agentId, name, { used_by, teams = [] }, by) {
  mustBeOwner(db, by);
  if (!USES.includes(used_by)) throw bad('Choose who uses it.');
  if (!db.prepare('SELECT 1 FROM agent_connections WHERE agent_id = ? AND name = ?').get(agentId, name)) throw bad('No such connection.', 404);
  const ids = used_by === 'teams' ? [...new Set([].concat(teams).map(Number))].filter((x) => team(db, x)) : [];
  if (used_by === 'teams' && !ids.length) throw bad('Tick at least one workspace.');
  db.transaction(() => {
    db.prepare('UPDATE agent_connections SET used_by = ? WHERE agent_id = ? AND name = ?').run(used_by, agentId, name);
    db.prepare('DELETE FROM agent_connection_teams WHERE agent_id = ? AND name = ?').run(agentId, name);
    for (const x of ids) db.prepare('INSERT INTO agent_connection_teams (agent_id, name, brand_id) VALUES (?, ?, ?)').run(agentId, name, x);
    noteChange(db, by, `Connection ${name}: used by ${used_by === 'teams' ? ids.map((x) => team(db, x).name).join(', ') : used_by === 'everyone' ? 'every workspace' : 'company owners only'}`);
  })();
}

// The work a conversation of an agent's is for: { uid, at, home }, or null (a scheduled job, a chat outside
// the app). Only a conversation this agent holds counts.
export function workOf(db, agent, sessionId) {
  const sid = String(sessionId ?? '');
  if (!sid) return null;
  const holder = db.prepare('SELECT agent_id FROM agent_sessions WHERE session_id = ? ORDER BY since DESC, rowid DESC LIMIT 1').get(sid)?.agent_id;
  if (holder != null ? holder !== agent.id : !isMainAgent(agent)) return null;
  const t = db.prepare('SELECT * FROM tasks WHERE session_id = ? LIMIT 1').get(sid);
  if (t) return { uid: ownerIdOf(db, t), at: t.id, home: t.brand_id };
  const a = db.prepare('SELECT user_id, team_id, own FROM asks WHERE session_id = ? ORDER BY started DESC LIMIT 1').get(sid);
  if (a?.team_id != null) return { uid: a.user_id ?? db.prepare('SELECT owner_user_id AS id FROM accounts WHERE id = 1').get()?.id, at: { team: a.team_id, own: !!a.own }, home: a.team_id };
  return null;
}
// Whether a conversation may use a connection. A refusal says why, for the agent to pass on.
export function mayUse(db, agent, sessionId, name) {
  if (!teamsOn(db) || allOwners(db)) return { ok: true };
  if (!CONNECTION_RE.test(String(name))) return { ok: false, why: 'No such connection.' };
  const c = db.prepare('SELECT used_by FROM agent_connections WHERE agent_id = ? AND name = ?').get(agent.id, name);
  if (!c) sawConnections(db, agent.id, name);
  if (!c && name === WEB) return { ok: true };
  const signedIn = knowsOn(db) && ['web-browser', 'web-held'].includes(name);
  if (c?.used_by === 'everyone' && !signedIn && !knowsOn(db)) return { ok: true };
  const w = workOf(db, agent, sessionId);
  // The signed-in browser's pages are cut to what everyone reading may have, so there has to be somebody reading.
  if (signedIn && !(w && w.at != null)) return { ok: false, why: 'TechTeamUp can’t tell whose work this is, so the signed-in browser stays shut. Read public pages with web_extract. Nothing was done.' };
  // Someone who left the team keeps the tasks they own, not the use of its accounts, even in a turn already going.
  if (w && !startsIn(db, w.uid).some((t) => t.brand_id === w.home)) return { ok: false, why: `${name} is for people in this workspace, and the person this work is for isn't in it. Nothing was done; don't look for another way to reach it.` };
  // What it answers is cut to who reads the work, so with nobody's work behind it the answer could go to nobody: it isn't called.
  // Public pages are nobody's account, so looking something up on the web stays open.
  if (knowsOn(db) && name !== WEB && !(w && w.at != null)) return { ok: false, why: `TechTeamUp can’t tell whose work this is, so ${name} wasn’t used. Nothing was done. Ask for it in a task.` };
  if (c?.used_by === 'everyone') return { ok: true };
  if (c?.used_by === 'teams' && w && db.prepare('SELECT 1 FROM agent_connection_teams WHERE agent_id = ? AND name = ? AND brand_id = ?').get(agent.id, name, w.home)) return { ok: true };
  if (w && ownersOnly(db, w.uid, w.at)) return { ok: true };
  return { ok: false, why: `${name} isn't connected for this workspace. A company owner chooses who uses it: ask for that on the task with connection_request where you have that tool, else say an owner can in Admin settings, Connections. Nothing was done; don't look for another way to reach it.` };
}

// --- The agent's own skills ------------------------------------------------------------------------
// With sharing on, an agent learns in its own skills (Hermes: skill_manage) wherever everyone it works for may
// know what it learned: a workspace of its own, or an open one. It shows every skill's name to all of them, so a
// closed workspace that shares its agent keeps its skills here instead (team_skill_save).
const theirs = (db, agent, home) => agentWorkspaces(db, agent)?.size === 1 && agentWorkspaces(db, agent).has(home);
const outsiders = (db) => db.prepare('SELECT DISTINCT user_id AS id FROM team_people').all().some((r) => isOutside(db, r.id));
export function learnsItself(db, agent, home) {
  // With Who gets what on, what it learns is kept here, where its words are looked at first (knowsrun.js mayStand). Its
  // own skill files are read by everybody's work, and nobody looks at what goes into them.
  if (!sharesByDefault(db) || knowsOn(db)) return false;
  return theirs(db, agent, home) || (openTeams(db).includes(home) && !outsiders(db));
}
export function mayLearn(db, agent, sessionId) {
  if (!teamsOn(db) || allOwners(db)) return { ok: true };
  const here = 'Save how a job is done with team_skill_save.';
  if (!sharesByDefault(db)) return { ok: false, why: `Skill files are read by everyone this assistant works for. ${here}` };
  const w = workOf(db, agent, sessionId);
  const home = w && teachesTeam(db, w.uid, w.at);
  if (home == null) return { ok: false, why: "This work is private, or read by fewer people than its workspace, so nothing is learned from it. Don't save it anywhere else." };
  if (learnsItself(db, agent, home)) return { ok: true };
  if (knowsOn(db)) return { ok: false, why: `Everybody’s work reads your own skill files, so nothing is saved in them here. ${here}` };
  return { ok: false, why: `This workspace is closed and shares its assistant, which shows its skills to everyone it works for. ${here}` };
}

// Whether an agent may look back over this conversation once its turn is over, to save what it learned: asked
// before that costs anything. work: a closed workspace's, whose skills are kept here, so the review needs a key.
export function mayReview(db, agent, sessionId) {
  if (mayLearn(db, agent, sessionId).ok) return { ok: true, work: null };
  const w = workOf(db, agent, sessionId);
  const home = w && teachesTeam(db, w.uid, w.at);
  const its = agentWorkspaces(db, agent);
  return home == null || (its && !its.has(home)) ? { ok: false } : { ok: true, work: w };
}

// --- Memory ----------------------------------------------------------------------------------------
// Where this conversation's memory is kept and which places it may recall from (teams.js memoryScopes), with the
// conversations of this agent's to forget first. on: false = no teams, so memory works as the agent set it up.
// facts: whose stored facts a conversation may open with, its own first (scripts/hermes-team-guard, first turn).
export function memoryFor(db, agent, sessionId) {
  const forget = db.prepare('SELECT session_id FROM memory_forget WHERE agent_id = ? ORDER BY created_at LIMIT 200').all(agent.id).map((r) => r.session_id);
  // Sharing off: each memory is the workspace's or the person's, as the turn's author says, and nothing is placed.
  if ((!sharesByDefault(db) && !knowsOn(db)) || allOwners(db)) return { on: false, apart: teamsOn(db) && !allOwners(db), forget, facts: [ownFacts(db, agent, sessionId)].filter(Boolean) };
  const w = workOf(db, agent, sessionId);
  // A conversation TechTeamUp doesn't know keeps to itself and recalls nothing.
  const places = (w && memoryScopes(db, w.uid, w.at)) || { keep: null, read: [] };
  return { on: true, ...places, forget, file: unfiled(db, agent), facts: places.keep ? placedFacts(db, agent, sessionId, w.uid, places.read).map((x) => (knowsOn(db) ? { ...x, card: false } : x)) : [] };
}

// Who each conversation's going turn is written by, as the agent's memory was told (Hermes `author`). Kept in memory
// only: after a restart a conversation simply opens without them.
const writers = new Map();
export function noteWriter(sessionId, author) {
  if (!sessionId) return;
  writers.delete(sessionId);
  if (author?.id && !author.is_bot) writers.set(sessionId, { id: String(author.id), name: String(author.name || '') });
  if (writers.size > 5000) writers.delete(writers.keys().next().value);
}
// The writer's own memory: what this turn is itself filed under. card: their profile may go with it, which only a
// person has here, as a workspace's can hold what came from work since moved out of it.
function ownFacts(db, agent, sessionId) {
  const x = workOf(db, agent, sessionId) && writers.get(String(sessionId));
  return x ? { ...x, card: /^\d+$/.test(x.id) } : null;
}
// And with sharing on, that of every place this work may recall from, plus what its person said there before places
// were kept. The guard asks Honcho for each within the same places as honcho_chat, so a name here opens nothing.
function placedFacts(db, agent, sessionId, uid, read) {
  const place = (x) => {
    const [, kind, n] = /^(team|private|task)-(\d+)(?:-[a-z0-9]+)?$/.exec(x);
    return kind === 'team' ? { id: x, name: team(db, n)?.name || '' } : kind === 'task' ? { id: x, name: 'This task' } : { id: n, name: person(db, n)?.label || '' };
  };
  const all = [ownFacts(db, agent, sessionId), ...read.map(place), { id: String(uid), name: person(db, uid)?.label || '' }];
  return all.filter((x, i) => x && all.findIndex((y) => y?.id === x.id) === i);
}
// Past conversations of this agent's still to be put in their place: [{ session, keep }].
const FILE_AT_ONCE = 10;
function unfiled(db, agent) {
  const rows = db.prepare(`SELECT t.id, t.session_id FROM tasks t WHERE t.session_id IN (SELECT h.session_id FROM agent_sessions h WHERE h.agent_id = ? AND NOT EXISTS (SELECT 1 FROM memory_filed f WHERE f.session_id = h.session_id AND f.agent_id = h.agent_id)
    ORDER BY h.since DESC LIMIT ?) AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id)`).all(agent.id, FILE_AT_ONCE);
  return rows.map((t) => ({ session: t.session_id, keep: memoryScopes(db, ownerIdOf(db, getTaskById(db, t.id)), t.id)?.keep })).filter((x) => x.keep);
}
export const filed = (db, agent, ids) => {
  const add = db.prepare('INSERT OR IGNORE INTO memory_filed (session_id, agent_id) VALUES (?, ?)');
  for (const x of [].concat(ids ?? []).map(String).slice(0, 50)) add.run(x, agent.id);
};
export const forgotten = (db, agent, ids) => {
  const del = db.prepare('DELETE FROM memory_forget WHERE session_id = ? AND agent_id = ?');
  for (const x of [].concat(ids ?? []).map(String).slice(0, 200)) del.run(x, agent.id);
};
