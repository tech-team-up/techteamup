// Teams: who sees what, set by the company's owners (Admin settings > Teams).
//
// A team is a workspace (a brands row) with a place in the structure, people and settings. It can have
// any name, sit inside another team, and a person can be in several. Nothing here knows a department,
// a branch or a client: the structure is rows, so any company shape is settings alone.
//
// Teams are off until an owner switches them on, and until then people.js decides as before. Switching
// on changes nobody's view: every workspace becomes a team with the people who already saw it, and
// whoever saw everything (an admin) becomes a company owner.
//
// One rule, asked by every list, count, search, file, alert and tool:
// - a team's shared work is read by its people, by everyone when it is open, and by the teams it is
//   shared with (the one above, those inside it, or named ones);
// - a private task is read by its lead, its worker and its watchers;
// - a company owner reads all shared work. How they reach private tasks is each team's setting;
// - someone from outside the company reads only the teams they were put in.
// A run of an agent reads less than its person: only what everyone who can read its task may read
// (runSees), so nothing one person knows is carried into a task others read.
import { agentOffBefore } from './people.js';

const now = () => Date.now();
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

// open: everyone in the company reads its shared work. closed: its people. hidden: its people, and
// nobody else is told it exists.
export const ENTRY = ['closed', 'open', 'hidden'];
export const NEW_TASKS = ['team', 'private'];
// logged: an owner opens one by giving a reason, and its people are told. all: owners read them. none: they can't.
export const OWNER_VIEW = ['logged', 'all', 'none'];
export const TEAM_DEFAULTS = { parent_id: null, entry: 'closed', new_tasks: 'team', owner_view: 'logged', share_up: 0, share_down: 0, own_agent: 0 };
export const REASON_MAX = 300;
const ON = 'teams_on';
// Sharing by default: what isn't closed is for the whole company, people and assistants alike. Set when teams
// are switched on; an install that had them on before it existed keeps what it had until an owner turns it on.
const SHARE = 'teams_share';

export const TEAMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS teams (
  brand_id INTEGER PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES teams(brand_id) ON DELETE SET NULL,
  entry TEXT NOT NULL DEFAULT 'closed' CHECK (entry IN ('closed', 'open', 'hidden')),
  new_tasks TEXT NOT NULL DEFAULT 'team' CHECK (new_tasks IN ('team', 'private')),
  owner_view TEXT NOT NULL DEFAULT 'logged' CHECK (owner_view IN ('logged', 'all', 'none')),
  share_up INTEGER NOT NULL DEFAULT 0,
  share_down INTEGER NOT NULL DEFAULT 0,
  own_agent INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS team_people (
  brand_id INTEGER NOT NULL REFERENCES teams(brand_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (brand_id, user_id)
);
CREATE INDEX IF NOT EXISTS team_people_user ON team_people(user_id);
CREATE TABLE IF NOT EXISTS team_shares (
  from_id INTEGER NOT NULL REFERENCES teams(brand_id) ON DELETE CASCADE,
  to_id INTEGER NOT NULL REFERENCES teams(brand_id) ON DELETE CASCADE,
  PRIMARY KEY (from_id, to_id)
);
-- owner: a company owner. outside: someone from outside the company. Neither: staff.
CREATE TABLE IF NOT EXISTS team_standing (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  standing TEXT NOT NULL CHECK (standing IN ('owner', 'outside'))
);
-- People whose job doesn't cover what a task is about (knows.js works these out; code only).
CREATE TABLE IF NOT EXISTS info_hidden (task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, PRIMARY KEY (task_id, user_id));
CREATE TABLE IF NOT EXISTS private_tasks (task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);
-- An owner who opened someone's private task, and why.
CREATE TABLE IF NOT EXISTS private_opens (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS private_opens_task ON private_opens(task_id, user_id);
-- Conversations whose memory has to be forgotten before anything more is recalled: a shared task made private.
CREATE TABLE IF NOT EXISTS memory_forget (session_id TEXT NOT NULL, agent_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id));
-- A task moved to another workspace: what was said in it is no longer this one's to recall. A trigger, so no way of
-- moving one is missed.
CREATE TRIGGER IF NOT EXISTS memory_moved AFTER UPDATE OF brand_id ON tasks WHEN OLD.brand_id IS NOT NEW.brand_id AND COALESCE(NEW.session_id, '') != ''
  AND EXISTS (SELECT 1 FROM meta WHERE key = 'teams_on' AND value = '1') AND EXISTS (SELECT 1 FROM task_runs WHERE task_id = NEW.id)
BEGIN
  INSERT OR REPLACE INTO memory_forget (session_id, agent_id, created_at) SELECT NEW.session_id, a.id, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM agents a
    WHERE a.id IN (SELECT agent_id FROM agent_sessions WHERE session_id = NEW.session_id) OR (a.key = 'main' AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE session_id = NEW.session_id));
END;
-- Conversations already put in their place in an agent's memory. Those from before sharing was on are put there a
-- few at a time.
CREATE TABLE IF NOT EXISTS memory_filed (session_id TEXT NOT NULL, agent_id INTEGER NOT NULL, PRIMARY KEY (session_id, agent_id));
-- A workspace an assistant made, hidden until an owner says who sees it (whosees.js).
CREATE TABLE IF NOT EXISTS team_asks (brand_id INTEGER PRIMARY KEY REFERENCES teams(brand_id) ON DELETE CASCADE, created_at INTEGER NOT NULL);
-- Someone in a team who may not use its shared agent (an owner's choice on their card).
CREATE TABLE IF NOT EXISTS team_agent_off (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
-- Every change to who sees what. Names are kept as words, so the record outlives a removed person or team.
CREATE TABLE IF NOT EXISTS team_log (id INTEGER PRIMARY KEY, user_id INTEGER, who TEXT NOT NULL DEFAULT '', what TEXT NOT NULL, created_at INTEGER NOT NULL);
`;

export function setupTeams(db) {
  db.exec(TEAMS_SCHEMA);
  const has = new Set(db.prepare('PRAGMA table_info(team_asks)').all().map((c) => c.name));
  for (const c of ['made_by', 'made_agent']) if (!has.has(c)) db.exec(`ALTER TABLE team_asks ADD COLUMN ${c} INTEGER`);
}

const knows = new WeakMap(); // db -> whether it has the tables (a bare test database may not)
export function teamsOn(db) {
  if (!knows.get(db)) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'teams'").get()) return false;
    knows.set(db, true);
  }
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(ON)?.value === '1';
}

export const sharesByDefault = (db) => teamsOn(db) && db.prepare('SELECT value FROM meta WHERE key = ?').get(SHARE)?.value === '1';
const putShare = (db, on) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SHARE, on ? '1' : '0');
// The teams whose shared work is for the whole company's assistants, a team's own one included.
export const openTeams = (db) => (sharesByDefault(db) ? allTeams(db).filter((t) => t.entry === 'open').map((t) => t.brand_id) : []);

const nameOf = (db, uid) => {
  const u = uid == null ? null : db.prepare('SELECT name, email FROM users WHERE id = ?').get(uid);
  return u ? u.name || u.email.split('@')[0] : '';
};
const teamName = (db, id) => db.prepare('SELECT name FROM brands WHERE id = ?').get(id)?.name || '';
const note = (db, by, what) => db.prepare('INSERT INTO team_log (user_id, who, what, created_at) VALUES (?, ?, ?, ?)').run(by ?? null, nameOf(db, by), what, now());
export const noteChange = note;
export const teamLog = (db, limit = 100) => db.prepare('SELECT * FROM team_log ORDER BY id DESC LIMIT ?').all(limit);

// --- Reading the structure -------------------------------------------------------------------------
const TEAM = 'SELECT t.*, b.name, b.key FROM teams t JOIN brands b ON b.id = t.brand_id';
export const allTeams = (db) => db.prepare(`${TEAM} ORDER BY b.sort, b.id`).all();
export const team = (db, id) => (id == null ? null : db.prepare(`${TEAM} WHERE t.brand_id = ?`).get(Number(id)) || null);
export const peopleIn = (db, id) => db.prepare('SELECT user_id FROM team_people WHERE brand_id = ? ORDER BY user_id').all(id).map((r) => r.user_id);
export const teamsOf = (db, uid) => db.prepare('SELECT brand_id FROM team_people WHERE user_id = ?').all(uid).map((r) => r.brand_id);
export const standing = (db, uid) => (uid == null ? null : db.prepare('SELECT standing FROM team_standing WHERE user_id = ?').get(uid)?.standing || null);
export const isOwner = (db, uid) => standing(db, uid) === 'owner';
export const isOutside = (db, uid) => standing(db, uid) === 'outside';
export const ownerIds = (db) => db.prepare("SELECT s.user_id AS id FROM team_standing s JOIN users u ON u.id = s.user_id WHERE s.standing = 'owner' AND u.deleted_at IS NULL ORDER BY u.id").all().map((r) => r.id);
export const isPrivate = (db, taskId) => !!db.prepare('SELECT 1 FROM private_tasks WHERE task_id = ?').get(taskId);

// The teams whose shared work reaches a team's people: itself, those above that share down, those inside
// it that share up (and on through), and any named one that shares with it.
export function teamReach(db, id, all = allTeams(db)) {
  const by = new Map(all.map((t) => [t.brand_id, t]));
  if (!by.has(id)) return new Set();
  const out = new Set([id]);
  for (let p = by.get(id).parent_id; p != null && by.has(p); p = by.get(p).parent_id) if (by.get(p).share_down) out.add(p);
  const inside = (x) => {
    for (const t of all) if (t.parent_id === x && t.share_up && !out.has(t.brand_id)) {
      out.add(t.brand_id);
      inside(t.brand_id);
    }
  };
  inside(id);
  for (const r of db.prepare('SELECT from_id FROM team_shares WHERE to_id = ?').all(id)) out.add(r.from_id);
  // Someone from outside the company reads none of it: runTeams narrows to what every reader may read.
  for (const x of openTeams(db)) out.add(x);
  return out;
}

// The teams a person reads.
export function personReach(db, uid, all = allTeams(db)) {
  if (isOwner(db, uid)) return new Set(all.map((t) => t.brand_id));
  const mine = teamsOf(db, uid);
  if (isOutside(db, uid)) return new Set(mine);
  const out = new Set(all.filter((t) => t.entry === 'open').map((t) => t.brand_id));
  for (const m of mine) for (const x of teamReach(db, m, all)) out.add(x);
  return out;
}

// The teams a person may be told of: those they read, and closed ones (they exist, their work stays shut).
export function personKnows(db, uid, all = allTeams(db)) {
  const out = personReach(db, uid, all);
  if (!isOutside(db, uid)) for (const t of all) if (t.entry !== 'hidden') out.add(t.brand_id);
  return out;
}
// The teams a person can start work in: their own (an owner: every one).
export const startsIn = (db, uid, all = allTeams(db)) => (isOwner(db, uid) ? all : all.filter((t) => teamsOf(db, uid).includes(t.brand_id)));

const list = (ids) => [...ids].map(Number).filter(Number.isInteger).join(', ') || '-1';
const accountOwner = (db) => Number(db.prepare('SELECT owner_user_id FROM accounts WHERE id = 1').get()?.owner_user_id ?? 0);

// The tasks linked to the processes, and to every process of the areas, someone was given (access
// kinds process and function: function holds an area's key). An owner gives these to staff besides their teams. col: t.ref or t.task_type_id.
export const viaProcess = (col, uid) => `${col} IN (SELECT l.${col === 't.task_type_id' ? 'type_id' : 'task_ref'} FROM step_links l JOIN process_steps s ON s.id = l.step_id JOIN processes p ON p.id = s.process_id
      WHERE p.id IN (SELECT CAST(value AS INTEGER) FROM access WHERE user_id = ${Number(uid)} AND kind = 'process') OR p.function IN (SELECT value FROM access WHERE user_id = ${Number(uid)} AND kind = 'function'))`;
export const processAccess = (db, uid) => db.prepare("SELECT kind, value FROM access WHERE user_id = ? AND kind IN ('process', 'function') ORDER BY kind, value").all(uid);
export const agentOff = (db, uid) => !!db.prepare('SELECT 1 FROM team_agent_off WHERE user_id = ?').get(uid);
export function setAgentOff(db, uid, off, by = null) {
  mustBeOwner(db, by);
  if (agentOff(db, uid) === !!off) return;
  db.prepare(off ? 'INSERT INTO team_agent_off (user_id) VALUES (?)' : 'DELETE FROM team_agent_off WHERE user_id = ?').run(uid);
  note(db, by, `${nameOf(db, uid)} ${off ? 'can no longer use' : 'can use'} their workspaces' assistant`);
}
// Keeps only these of the process access someone has (kind:value words). More is not given here.
export function keepProcessAccess(db, uid, keep, by = null) {
  mustBeOwner(db, by);
  for (const r of processAccess(db, uid)) if (!keep.includes(`${r.kind}:${r.value}`)) {
    db.prepare('DELETE FROM access WHERE user_id = ? AND kind = ? AND value = ?').run(uid, r.kind, r.value);
    note(db, by, `${nameOf(db, uid)} no longer sees the work of a ${r.kind === 'function' ? 'whole area of processes' : 'process'}`);
  }
}

// The rule as a condition on tasks t. A chat of a team is read with the team; the Group chat (no team
// of its own, whole = its marker) and process chats are the owners'.
export function teamScope(db, uid) {
  const id = Number(uid);
  const own = isOwner(db, id);
  const seen = list(personReach(db, id));
  const opened = own
    ? `OR t.brand_id IN (SELECT brand_id FROM teams WHERE owner_view = 'all')
      OR (t.brand_id IN (SELECT brand_id FROM teams WHERE owner_view = 'logged') AND EXISTS (SELECT 1 FROM private_opens o WHERE o.task_id = t.id AND o.user_id = ${id}))`
    : '';
  const given = !own && !isOutside(db, id) && processAccess(db, id).length
    ? `OR (NOT EXISTS (SELECT 1 FROM private_tasks y WHERE y.task_id = t.id) AND (${viaProcess('t.task_type_id', id)} OR ${viaProcess('t.ref', id)}))`
    : '';
  return {
    sql: `(NOT EXISTS (SELECT 1 FROM info_hidden ih WHERE ih.task_id = t.id AND ih.user_id = ${Number(id)}) AND ${own ? '1' : "t.status IS NOT 'chat'"} AND ((t.brand_id IN (${seen}) AND (NOT EXISTS (SELECT 1 FROM private_tasks x WHERE x.task_id = t.id) ${opened}))
      OR COALESCE(t.owner_id, ${accountOwner(db)}) = ? OR t.worker = ? OR EXISTS (SELECT 1 FROM task_watchers w WHERE w.task_id = t.id AND w.user_id = ?) ${given}))`,
    args: [id, `user:${id}`, id],
  };
}
export function personSees(db, uid, taskId) {
  const s = teamScope(db, uid);
  return !!db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND ${s.sql}`).get(taskId, ...s.args);
}
// Everyone who can read a task.
export const audience = (db, taskId) => db.prepare('SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id').all().map((u) => u.id).filter((u) => personSees(db, u, taskId));

// --- What a run may read ---------------------------------------------------------------------------
// Where a run is (at): a task's id, or for an ask not filed yet the place chosen for it ({ team, own }:
// own = private to them), or null.
const isPlace = (at) => at != null && typeof at === 'object';
const placeReaders = (db, uid, at) => (at.own ? [uid] : everyone(db).filter((u) => u === uid || personReach(db, u).has(Number(at.team))));
export const readers = (db, uid, at) => (isPlace(at) ? placeReaders(db, uid, at) : audience(db, at));
// The people a run's task is written for: everyone who can read it. Owners who read it only because they
// are owners are left out (they read everything it could name anyway).
const readersOf = (db, at, uid) => readers(db, uid, at).filter((u) => u === uid || !isOwner(db, u));
// One piece of work's own memory. When it was made is part of the name, so a later task given the same number (the app
// put back or started over beside an older memory) never finds what was said on this one.
const workScope = (db, id) => `task-${id}-${Number(db.prepare('SELECT created_at FROM tasks WHERE id = ?').get(id)?.created_at || 0).toString(36)}`;
const taskRow = (db, id) => db.prepare('SELECT id, brand_id, owner_id FROM tasks WHERE id = ?').get(id);

// Whether only company owners read what this run writes: their own chats, and work no staff can read. (An
// owner's ask, before it is filed, is theirs alone.) Such a run may use everything they may.
export const ownersOnly = (db, uid, forTask) => isOwner(db, uid) && (forTask == null || readers(db, uid, forTask).every((u) => isOwner(db, u)));
// Whether everybody with a login is a company owner, so there is nobody to keep anything from.
export const allOwners = (db) => !db.prepare("SELECT 1 FROM users u WHERE u.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM team_standing s WHERE s.user_id = u.id AND s.standing = 'owner')").get();
// What work with no person behind it (a scheduled job using the account key alone) may read: what everyone
// with a login reads.
const everyone = (db) => db.prepare('SELECT id FROM users WHERE deleted_at IS NULL').all().map((r) => r.id);
export function commonTeams(db) {
  const all = allTeams(db);
  let out = new Set(all.map((t) => t.brand_id));
  for (const u of everyone(db)) {
    const r = personReach(db, u, all);
    out = new Set([...out].filter((x) => r.has(x)));
  }
  return out;
}
export const commonSees = (db, id) => everyone(db).every((u) => personSees(db, u, id));

// What a run is told about who reads its work: '' when teams don't apply.
export function readersNote(db, uid, at) {
  const who = readers(db, uid, at);
  const place = team(db, isPlace(at) ? at.team : taskRow(db, at)?.brand_id);
  const others = who.filter((u) => u !== uid).map((u) => nameOf(db, u));
  if (!others.length) return `Only ${nameOf(db, uid)} reads this (private, in ${place?.name}).`;
  return `This is read by everyone here: ${[nameOf(db, uid), ...others].slice(0, 25).join(', ')}${others.length > 24 ? ` and ${others.length - 24} more` : ''} (${place?.name}). Write only what all of them may know.`;
}
// Shared work that company owners alone read. A private task somebody follows is never that: it keeps its own memory.
const ownersWork = (db, uid, at) => !(!isPlace(at) && isPrivate(db, at)) && ownersOnly(db, uid, at);
// Whose memory a turn is filed under and recalls: a private task its person's, shared work its team's, so
// what someone said in private never comes back in a task others read. null: the person's, as ever.
export function memoryPlace(db, uid, at) {
  if (at == null || !teamsOn(db) || allOwners(db) || readers(db, uid, at).every((u) => u === uid)) return null;
  // Work only company owners read stays its own owner's: a second owner joining must not leave the first one's
  // assistant without what it knows about them. (With sharing on, memoryScopes does this and owners share a place.)
  if (!sharesByDefault(db) && !sorted(db) && ownersWork(db, uid, at)) return null;
  if (!isPlace(at) && sorted(db)) return { id: workScope(db, at), name: 'This task', is_bot: false };
  if (!isPlace(at) && isPrivate(db, at)) return { id: `task-${at}`, name: 'A private task', is_bot: false };
  const t = team(db, isPlace(at) ? at.team : taskRow(db, at)?.brand_id);
  return t ? { id: `team-${t.brand_id}`, name: t.name, is_bot: false } : null;
}

// The assistant's memory by place (Honcho scopes): where a conversation's words are kept, and which places it
// recalls from. { keep, read }, or null when teams don't apply.
export const scopeOf = (id) => `team-${Number(id)}`;
export const ownScope = (uid) => `private-${Number(uid)}`;
// With Who gets what on (knows.js), what was said in one piece of shared work may not be for everybody in the
// workspace, so it is recalled in that work alone. What the company knows comes from its own facts instead.
const sorted = (db) => db.prepare("SELECT value FROM meta WHERE key = 'knows_on'").get()?.value === '1';
export function memoryScopes(db, uid, at) {
  if (at == null || !teamsOn(db) || allOwners(db)) return null;
  if (sorted(db)) {
    if (readers(db, uid, at).every((u) => u === uid)) return { keep: ownScope(uid), read: [ownScope(uid)] };
    return isPlace(at) ? { keep: null, read: [] } : { keep: workScope(db, at), read: [workScope(db, at)] };
  }
  const alone = readers(db, uid, at).every((u) => u === uid);
  const home = isPlace(at) ? Number(at.team) : taskRow(db, at)?.brand_id;
  if (home == null) return null;
  // Something private is recalled only in work nobody else reads; a private task others follow keeps its own.
  const keep = alone ? ownScope(uid) : !isPlace(at) && isPrivate(db, at) ? `task-${at}` : scopeOf(home);
  // An owner's own is recalled in owners' work too, as their private tasks are read there (runSees).
  return { keep, read: [...new Set([...[...runTeams(db, uid, at)].map(scopeOf), keep, ...(ownersWork(db, uid, at) ? [ownScope(uid)] : [])])] };
}

// The teams a run may read and name: its task's place, narrowed to what every reader of the task reads.
export function runTeams(db, uid, forTask) {
  const all = allTeams(db);
  let out = personReach(db, uid, all);
  if (forTask == null || ownersOnly(db, uid, forTask)) return out;
  const home = isPlace(forTask) ? Number(forTask.team) : taskRow(db, forTask)?.brand_id;
  const place = home == null ? new Set() : teamReach(db, home, all);
  out = new Set([...out].filter((x) => place.has(x)));
  for (const u of readersOf(db, forTask, uid)) {
    const r = personReach(db, u, all);
    out = new Set([...out].filter((x) => r.has(x)));
  }
  return out;
}

// Whether a run (for this person, on this task; forTask null = their ask, before it is filed) may read a task.
export function runSees(db, uid, forTask, id) {
  if (!personSees(db, uid, id)) return false; // its own task too: someone moved out mid-run loses it at once
  if (id === forTask) return true;
  if (isPrivate(db, id)) {
    // Someone's private work is read only from private work of their own that nobody else reads.
    const t = taskRow(db, id);
    if ((t.owner_id ?? accountOwner(db)) !== uid) return false;
    return forTask == null || (((isPlace(forTask) ? forTask.own : isPrivate(db, forTask)) || ownersOnly(db, uid, forTask)) && readersOf(db, forTask, uid).every((u) => personSees(db, u, id)));
  }
  if (forTask == null || ownersOnly(db, uid, forTask)) return true;
  const t = taskRow(db, id);
  if (!runTeams(db, uid, forTask).has(t.brand_id)) return false;
  return readersOf(db, forTask, uid).every((u) => personSees(db, u, id));
}

// The team a run may teach (its task's own), when everyone who would read the skill reads the task too;
// null when fewer people read the task than the team (private work, or work moved away from its person).
export function teachesTeam(db, uid, at) {
  if (at == null) return null;
  const home = isPlace(at) ? Number(at.team) : taskRow(db, at)?.brand_id;
  if (home == null || (!isPlace(at) && !personSees(db, uid, at))) return null;
  const here = new Set(readers(db, uid, at));
  return everyone(db).filter((u) => personReach(db, u).has(home)).every((u) => here.has(u)) ? home : null;
}

// Whether a run may write on a task: everyone who reads it must be able to read where the run is, or what
// the run learned there would reach people who may not have it.
export function runWrites(db, uid, at, id) {
  if (!runSees(db, uid, at, id)) return false;
  if (at == null || id === at) return true;
  const here = new Set(readers(db, uid, at));
  // With Who gets what on, private work goes nowhere anyone else reads, owners included.
  const mine = sorted(db) && (isPlace(at) ? !!at.own : isPrivate(db, at));
  return audience(db, id).every((u) => here.has(u) || (!mine && isOwner(db, u)));
}
// The same for a task it would start in a team (own: private to its person).
export function runStarts(db, uid, at, teamId, own) {
  if (!startsIn(db, uid).some((t) => t.brand_id === Number(teamId))) return false;
  if (at == null) return true;
  if (isPlace(at)) return Number(at.team) === Number(teamId);
  // Some of the workspace doesn't see this work: what it starts there is kept from the same people (sameAbout).
  if (sorted(db) && !isPrivate(db, at) && taskRow(db, at)?.brand_id === Number(teamId) && db.prepare('SELECT 1 FROM info_about WHERE task_id = ?').get(at)) return true;
  const here = new Set(readers(db, uid, at));
  return placeReaders(db, uid, { team: teamId, own }).every((u) => here.has(u) || isOwner(db, u));
}
// Whether an ask has to say which workspace it goes in: once someone who isn't a company owner has a login, or a team
// has its own agent. Until then the agent files it where it belongs, as with teams off.
export const asksWho = (db) => teamsOn(db) && (!allOwners(db) || !!db.prepare('SELECT 1 FROM teams WHERE own_agent = 1 LIMIT 1').get());
// The workspace a person's last ask went in, for the box to start on; null when they can't start work there any more.
export function lastAskedIn(db, uid, mine = startsIn(db, uid)) {
  const last = db.prepare('SELECT team_id FROM asks WHERE user_id = ? AND team_id IS NOT NULL ORDER BY started DESC, rowid DESC LIMIT 1').get(uid)?.team_id;
  return mine.find((t) => t.brand_id === last) || null;
}
// Where an ask goes: the team its person chose (theirs to start work in), and whether it is private.
export function askPlace(db, uid, { team: id, own } = {}) {
  const mine = startsIn(db, uid);
  if (!mine.length) throw bad("You aren't in a workspace yet. A company owner adds you in Admin settings, Workspaces.", 403);
  const t = id == null || id === '' ? (mine.length === 1 ? mine[0] : null) : mine.find((x) => x.brand_id === Number(id));
  if (!t) throw bad(id == null || id === '' ? 'Choose a workspace.' : 'You can\'t start work in that workspace.', id == null || id === '' ? 400 : 403);
  return { team: t.brand_id, own: own == null ? t.new_tasks === 'private' : !!own };
}

// --- Changing it -----------------------------------------------------------------------------------
// Owners change the structure and who is in it. An admin who isn't one runs the app's settings: letting
// them put themselves in a team, or make themselves an owner, would hand them what they may not read.
export function mustBeOwner(db, by) {
  if (by != null && teamsOn(db) && !isOwner(db, by)) throw bad('Only a company owner can change this.', 403);
}

const clean = (db, id, set) => {
  const old = team(db, id) || { brand_id: id, ...TEAM_DEFAULTS };
  const t = { ...old, ...Object.fromEntries(Object.entries(set).filter(([k, v]) => k in TEAM_DEFAULTS && v !== undefined)) };
  if (!ENTRY.includes(t.entry)) throw bad(`Who can see its work is one of: ${ENTRY.join(', ')}.`);
  if (!NEW_TASKS.includes(t.new_tasks)) throw bad(`New tasks start as one of: ${NEW_TASKS.join(', ')}.`);
  if (!OWNER_VIEW.includes(t.owner_view)) throw bad(`Private tasks and owners is one of: ${OWNER_VIEW.join(', ')}.`);
  t.parent_id = t.parent_id == null || t.parent_id === '' ? null : Number(t.parent_id);
  if (t.parent_id != null && !team(db, t.parent_id)) throw bad('The workspace it is part of no longer exists.');
  for (let p = t.parent_id; p != null; p = team(db, p)?.parent_id ?? null) if (p === id) throw bad("A workspace can't be part of itself or of one inside it.");
  for (const k of ['share_up', 'share_down', 'own_agent']) t[k] = Number(t[k]) ? 1 : 0;
  return { old, t };
};
const WORDS = { parent_id: 'part of', entry: 'who can see its work', new_tasks: 'new tasks start', owner_view: 'private tasks and owners', share_up: 'shared with the workspace above', share_down: 'shared with every workspace inside it', own_agent: 'its own assistant' };

export function saveTeam(db, id, set = {}, by = null) {
  mustBeOwner(db, by);
  return db.transaction(() => {
    const { old, t } = clean(db, Number(id), set);
    db.prepare(`INSERT INTO teams (brand_id, parent_id, entry, new_tasks, owner_view, share_up, share_down, own_agent) VALUES (@brand_id, @parent_id, @entry, @new_tasks, @owner_view, @share_up, @share_down, @own_agent)
      ON CONFLICT(brand_id) DO UPDATE SET parent_id = @parent_id, entry = @entry, new_tasks = @new_tasks, owner_view = @owner_view, share_up = @share_up, share_down = @share_down, own_agent = @own_agent`).run({ ...Object.fromEntries(Object.keys(TEAM_DEFAULTS).map((k) => [k, t[k]])), brand_id: Number(id) });
    for (const k of Object.keys(TEAM_DEFAULTS)) if ((old[k] ?? null) !== (t[k] ?? null)) note(db, by, `${teamName(db, id)}: ${WORDS[k]} changed to ${k === 'parent_id' ? teamName(db, t[k]) || 'nothing' : ['share_up', 'share_down', 'own_agent'].includes(k) ? (t[k] ? 'yes' : 'no') : t[k]}`);
    if (by != null) db.prepare('DELETE FROM team_asks WHERE brand_id = ?').run(Number(id)); // an owner has now said who sees it
    return team(db, id);
  })();
}
// A workspace an assistant made is the owners' alone, its name too, until one of them says who sees it.
// With nobody but owners and one agent there is nothing to ask: it stays closed for whoever joins later.
// by: the owner who added it with the + instead, so the card says so. agent: the id of the assistant that made it.
export function askWhoSees(db, id, by = null, agent = null) {
  if (!teamsOn(db) || !team(db, id)) return false;
  if (allOwners(db) && db.prepare('SELECT COUNT(*) AS n FROM agents').get().n < 2) return false;
  db.transaction(() => {
    db.prepare("UPDATE teams SET entry = 'hidden' WHERE brand_id = ?").run(id);
    db.prepare('INSERT OR IGNORE INTO team_asks (brand_id, created_at, made_by, made_agent) VALUES (?, ?, ?, ?)').run(id, now(), by, agent);
    note(db, by, `${teamName(db, id)} ${by ? 'added' : 'made by an assistant'}: only owners see it until one of them says who can`);
  })();
  return true;
}
// The ones still waiting for that answer. user null = the app itself; anyone but an owner has none.
export const needsAsking = (db, user = null) => (teamsOn(db) && (!user || isOwner(db, user.id)) ? db.prepare('SELECT b.id, b.key, b.name, a.created_at, a.made_by, a.made_agent FROM team_asks a JOIN brands b ON b.id = a.brand_id WHERE b.archived_at IS NULL ORDER BY a.created_at').all() : []);
export function setPeople(db, id, uids, by = null) {
  mustBeOwner(db, by);
  const want = new Set([].concat(uids ?? []).map(Number).filter((u) => db.prepare('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL').get(u)));
  db.transaction(() => {
    const had = new Set(peopleIn(db, id));
    for (const u of had) if (!want.has(u)) {
      db.prepare('DELETE FROM team_people WHERE brand_id = ? AND user_id = ?').run(id, u);
      // What they watched in it goes too (watching is a way in). Tasks they lead or work on stay theirs.
      db.prepare('DELETE FROM task_watchers WHERE user_id = ? AND (SELECT brand_id FROM tasks WHERE id = task_watchers.task_id) = ?').run(u, id);
      note(db, by, `${nameOf(db, u)} taken out of ${teamName(db, id)}`);
    }
    for (const u of want) if (!had.has(u)) {
      db.prepare('INSERT INTO team_people (brand_id, user_id) VALUES (?, ?)').run(id, u);
      note(db, by, `${nameOf(db, u)} added to ${teamName(db, id)}`);
    }
  })();
}
export function setShares(db, id, toIds, by = null) {
  mustBeOwner(db, by);
  const want = new Set([].concat(toIds ?? []).map(Number).filter((x) => x !== Number(id) && team(db, x)));
  db.transaction(() => {
    const had = new Set(db.prepare('SELECT to_id FROM team_shares WHERE from_id = ?').all(id).map((r) => r.to_id));
    for (const x of had) if (!want.has(x)) {
      db.prepare('DELETE FROM team_shares WHERE from_id = ? AND to_id = ?').run(id, x);
      note(db, by, `${teamName(db, id)} no longer shares with ${teamName(db, x)}`);
    }
    for (const x of want) if (!had.has(x)) {
      db.prepare('INSERT INTO team_shares (from_id, to_id) VALUES (?, ?)').run(id, x);
      note(db, by, `${teamName(db, id)} shares with ${teamName(db, x)}`);
    }
  })();
}
export const sharesOf = (db, id) => db.prepare('SELECT to_id FROM team_shares WHERE from_id = ?').all(id).map((r) => r.to_id);
// Whether a workspace is for more than company owners: open to everyone, somebody else in it, or shared with another.
export function forStaff(db, id) {
  const t = team(db, id);
  return !!t && (t.entry === 'open' || !!t.share_up || !!t.share_down || sharesOf(db, id).length > 0
    || !!db.prepare("SELECT 1 FROM team_people p JOIN users u ON u.id = p.user_id WHERE p.brand_id = ? AND u.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM team_standing s WHERE s.user_id = u.id AND s.standing = 'owner') LIMIT 1").get(id));
}

// 'owner', 'outside' or null (staff). There is always a company owner, and the account's owner is one.
export function setStanding(db, uid, value = null, by = null) {
  mustBeOwner(db, by);
  if (value != null && !['owner', 'outside'].includes(value)) throw bad('No such standing.');
  if (value !== 'owner' && Number(uid) === accountOwner(db)) throw bad('The account owner is always a company owner.');
  if (value !== 'owner' && isOwner(db, uid) && ownerIds(db).length <= 1) throw bad('There must always be a company owner.');
  if (standing(db, uid) === value) return;
  db.transaction(() => {
    db.prepare('DELETE FROM team_standing WHERE user_id = ?').run(uid);
    if (value) db.prepare('INSERT INTO team_standing (user_id, standing) VALUES (?, ?)').run(uid, value);
    note(db, by, `${nameOf(db, uid)} is now ${{ owner: 'a company owner', outside: 'from outside the company' }[value] || 'staff'}`);
  })();
}

// Switching on: nobody's view changes. Off again: people.js decides as before (the structure is kept).
// off(uid, brandIds): whether someone may not use every agent of these workspaces now (people.js); that stays so.
export function switchOn(db, by = null, off = agentOffBefore) {
  if (teamsOn(db)) return;
  db.transaction(() => {
    for (const b of db.prepare('SELECT id FROM brands ORDER BY sort, id').all()) db.prepare('INSERT OR IGNORE INTO teams (brand_id) VALUES (?)').run(b.id);
    db.prepare(`INSERT OR IGNORE INTO team_people (brand_id, user_id) SELECT CAST(a.value AS INTEGER), a.user_id FROM access a JOIN teams t ON t.brand_id = CAST(a.value AS INTEGER)
      JOIN users u ON u.id = a.user_id WHERE a.kind = 'workspace' AND u.role != 'admin' AND u.deleted_at IS NULL`).run();
    db.prepare("INSERT OR IGNORE INTO team_standing (user_id, standing) SELECT id, 'owner' FROM users WHERE role = 'admin' AND deleted_at IS NULL").run();
    db.prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run(ON);
    for (const u of db.prepare("SELECT id FROM users WHERE role != 'admin' AND deleted_at IS NULL").all()) if (off(db, u.id, teamsOf(db, u.id))) db.prepare('INSERT OR IGNORE INTO team_agent_off (user_id) VALUES (?)').run(u.id);
    putShare(db, true);
    note(db, by, 'Workspace access switched on');
  })();
}

// --- Starting, adding and removing teams ------------------------------------------------------------
// Starting shapes: [key, name, set, parent]. Only a head start: every one can be renamed, moved or removed.
const ALL = ['all', 'Company-wide', { entry: 'open', share_down: 1 }];
export const STARTS = {
  none: [],
  keep: [ALL],
  one: [ALL],
  departments: [ALL, ['a', 'Sales', {}, 'all'], ['b', 'Finance', {}, 'all'], ['c', 'Operations', {}, 'all']],
  companies: [['all', 'Group', { entry: 'open', share_down: 1 }], ['a', 'First company', { share_down: 1 }, 'all'], ['b', 'Second company', { share_down: 1 }, 'all'], ['c', 'First company sales', {}, 'a'], ['d', 'First company finance', {}, 'a'], ['e', 'Second company sales', {}, 'b'], ['f', 'Second company finance', {}, 'b']],
  branches: [ALL, ['a', 'First branch', {}, 'all'], ['b', 'Second branch', {}, 'all'], ['c', 'Third branch', {}, 'all'], ['d', 'Fourth branch', {}, 'all']],
  projects: [ALL, ['a', 'First project', {}, 'all'], ['b', 'Second project', {}, 'all']],
  clients: [ALL, ['a', 'First client', { entry: 'closed' }], ['b', 'Second client', { entry: 'closed' }], ['c', 'Third client', { entry: 'closed' }]],
};
// make(name) -> the workspace's id (db.js makes one, or gives the one of that name).
export function startTeams(db, shape, make, by = null) {
  const rows = STARTS[shape];
  if (!rows) throw bad('Choose how the company is set up.');
  db.transaction(() => {
    switchOn(db, by);
    const ids = {};
    for (const [key, name, set, parent] of rows) {
      ids[key] = make(name);
      saveTeam(db, ids[key], { entry: 'open', ...set, parent_id: parent ? ids[parent] : null }, by);
      if (key === 'all') setPeople(db, ids[key], db.prepare('SELECT id FROM users WHERE deleted_at IS NULL').all().map((u) => u.id).filter((u) => !isOutside(db, u)), by);
    }
  })();
}
// Why a team can't be removed, or ''. A task keeps its number, which carries its team, for good.
export function removeBlock(db, id) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE brand_id = ?').get(id).n;
  return n ? `${teamName(db, id)} has ${n} ${n === 1 ? 'task or chat' : 'tasks and chats'}, and their numbers belong to it, so it can't be removed. To close it, take its people out and hide it.` : '';
}
export function removeTeam(db, id, by = null) {
  mustBeOwner(db, by);
  const why = removeBlock(db, id);
  if (why) throw bad(why, 409);
  if (!team(db, id)) throw bad('That workspace has gone.', 404);
  try {
    db.transaction(() => {
      note(db, by, `${teamName(db, id)} removed`);
      db.prepare('UPDATE teams SET parent_id = (SELECT parent_id FROM teams WHERE brand_id = ?) WHERE parent_id = ?').run(id, id);
      db.prepare('DELETE FROM projects WHERE brand_id = ?').run(id);
      db.prepare('DELETE FROM tags WHERE brand_id = ?').run(id);
      db.prepare('DELETE FROM brands WHERE id = ?').run(id);
    })();
  } catch (e) {
    if (/FOREIGN KEY/.test(e.message)) throw bad(`${teamName(db, id)} still has goals, routines or strategy, so it can't be removed. To close it, take its people out and hide it.`, 409);
    throw e;
  }
}
// Things done to a person outside the teams screens that change who reads what.
export const recordPerson = (db, uid, what, by = null) => teamsOn(db) && note(db, by, `${nameOf(db, uid)} ${what}`);

export function setSharing(db, on, by = null) {
  mustBeOwner(db, by);
  if (sharesByDefault(db) === !!on) return;
  db.transaction(() => {
    putShare(db, on);
    note(db, by, on ? 'Sharing across the company switched on' : 'Sharing across the company switched off');
  })();
}

// --- Private tasks ---------------------------------------------------------------------------------
// Honcho keeps answering from a conversation taken out of a scope, so its memory is deleted, not moved.
// Its own conversation, once something was said in it, and those of the asks that filed it (the same words); in
// the memory of every agent that has held it, as each has its own.
const forget = (db, taskId) => db.prepare(`INSERT OR REPLACE INTO memory_forget (session_id, agent_id, created_at)
  SELECT x.s, COALESCE(h.agent_id, (SELECT id FROM agents WHERE key = 'main')), ? FROM (SELECT t.session_id AS s FROM tasks t WHERE t.id = ? AND EXISTS (SELECT 1 FROM task_runs r WHERE r.task_id = t.id)
    UNION SELECT a.session_id FROM asks a JOIN tasks t ON a.filed_ref = t.ref WHERE t.id = ? AND a.own IS NOT 1) x LEFT JOIN agent_sessions h ON h.session_id = x.s WHERE COALESCE(x.s, '') != ''`).run(now(), taskId, taskId);
export function setPrivate(db, taskId, on, by = null) {
  if (isPrivate(db, taskId) === !!on) return;
  const ref = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(taskId)?.ref;
  db.transaction(() => {
    db.prepare(on ? 'INSERT INTO private_tasks (task_id) VALUES (?)' : 'DELETE FROM private_tasks WHERE task_id = ?').run(taskId);
    if (!on) db.prepare('DELETE FROM private_opens WHERE task_id = ?').run(taskId);
    if (on) forget(db, taskId);
    note(db, by, `${ref} ${on ? 'made private' : 'shared with its workspace'}`);
  })();
}
// Whether this owner could open a private task they can't read yet.
export const mayOpenPrivate = (db, uid, taskId) => isOwner(db, uid) && isPrivate(db, taskId) && !personSees(db, uid, taskId) && team(db, taskRow(db, taskId)?.brand_id)?.owner_view === 'logged';
export function openPrivate(db, uid, taskId, reason) {
  if (!mayOpenPrivate(db, uid, taskId)) throw bad("This task can't be opened.", 403);
  const why = String(reason ?? '').replace(/\s+/g, ' ').trim();
  if (!why) throw bad('Give your reason for opening it.');
  if (why.length > REASON_MAX) throw bad(`The reason is ${REASON_MAX} characters at most.`);
  const t = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(taskId);
  db.transaction(() => {
    db.prepare('INSERT INTO private_opens (task_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)').run(taskId, uid, why, now());
    note(db, uid, `Opened the private task ${t.ref}. Reason given: ${why}`);
  })();
  return why;
}
export const opensOf = (db, taskId) => db.prepare('SELECT * FROM private_opens WHERE task_id = ? ORDER BY id').all(taskId).map((o) => ({ ...o, who: nameOf(db, o.user_id) }));
