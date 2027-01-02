// People, access, and who owns, works and watches each task.
//
// Several people and several agents share one workspace:
// - A person signs in. An admin sees and changes everything; a member sees only the workspaces,
//   processes and areas of processes an admin gave them, plus any task they own, work or watch.
// - Each person may use only the agents an admin allows (admins may use all).
// - Every task has one owner (a person: their Needs you cards, their approval to Done), one worker
//   (an agent or a person, never several) and any number of watchers (they follow it and may write
//   on it, but it is not theirs to do).
// - Each workspace says whether its new tasks go to an agent, a person, or either, and who owns and
//   works them by default.
//
// Defaults keep a single-owner install exactly as it was: a task with no owner set is owned by the
// account's owner, and one with no worker set is worked by the main agent. Nothing is rewritten.
//
// Every person, agent and workspace belongs to an account, so a hosted install can keep each
// customer's data apart later (decision 9). One install is one account today (id 1).
//
// Once an owner switches teams on (teams.js), who sees what is decided there; the functions below stay
// the one place everything asks.
import { viewer } from './viewer.js';
import { agentOff, openTeams, personReach, team, teamScope, teamsOf, teamsOn, viaProcess } from './teams.js';

export const ROLES = ['admin', 'member'];
export const ROLE_LABELS = { admin: 'Admin', member: 'Member' };
// Who a workspace's new tasks go to.
export const ASSIGN = ['agent', 'person', 'both'];
export const ASSIGN_LABELS = { agent: 'An agent', person: 'A person', both: 'An agent or a person' };
export const ACCESS_KINDS = ['workspace', 'process', 'function'];
export const MAIN_AGENT = 'main';

const now = () => Date.now();
const hasColumn = (db, table, name) => db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(name);
const addColumn = (db, table, name, def) => {
  if (!hasColumn(db, table, name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
    return true;
  }
  return false;
};

export const PEOPLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  owner_user_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
-- What a member may see: a workspace (brand id), a process (process id) or every process of an area (function: the area's key).
CREATE TABLE IF NOT EXISTS access (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('workspace', 'process', 'function')),
  value TEXT NOT NULL,
  PRIMARY KEY (user_id, kind, value)
);
CREATE TABLE IF NOT EXISTS user_agents (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, agent_id)
);
-- The workspaces an added agent is limited to (agents.limited = 1). None listed = it reaches nothing.
CREATE TABLE IF NOT EXISTS agent_workspaces (
  agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  workspace_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  PRIMARY KEY (agent_id, workspace_id)
);
CREATE TABLE IF NOT EXISTS task_watchers (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, user_id)
);
CREATE INDEX IF NOT EXISTS task_watchers_user ON task_watchers(user_id);
-- What people write on a task a person works: there is no agent session to hold it.
CREATE TABLE IF NOT EXISTS task_messages (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_messages_task ON task_messages(task_id, id);
-- Each person's own settings (My settings, quiet.js and prefs.js). The account owner's row is 0.
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id INTEGER PRIMARY KEY,
  prefs TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
`;

export function setupPeople(db) {
  db.exec(PEOPLE_SCHEMA);
  // People: a name, admin or member, their account. Whoever could sign in before this is an admin.
  addColumn(db, 'users', 'name', "TEXT NOT NULL DEFAULT ''");
  if (addColumn(db, 'users', 'role', "TEXT NOT NULL DEFAULT 'member'")) db.exec("UPDATE users SET role = 'admin'");
  addColumn(db, 'users', 'account_id', 'INTEGER NOT NULL DEFAULT 1');
  addColumn(db, 'brands', 'account_id', 'INTEGER NOT NULL DEFAULT 1');
  // Who a workspace's new tasks may go to: either until an admin narrows it; its default worker stays the main agent.
  addColumn(db, 'brands', 'assign_to', "TEXT NOT NULL DEFAULT 'both'");
  addColumn(db, 'brands', 'default_owner_id', 'INTEGER');
  addColumn(db, 'brands', 'default_worker', "TEXT NOT NULL DEFAULT ''");
  // NULL owner = the account's owner; NULL worker = the main agent. 'agent:<id>' or 'user:<id>'.
  addColumn(db, 'tasks', 'owner_id', 'INTEGER');
  addColumn(db, 'tasks', 'worker', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS tasks_owner ON tasks(owner_id) WHERE owner_id IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS tasks_worker ON tasks(worker) WHERE worker IS NOT NULL');
  // A device's notifications belong to the person who turned them on (NULL = the account's owner).
  addColumn(db, 'push_subs', 'user_id', 'INTEGER');
  // Who asked in the Ask box: the task it files is theirs.
  addColumn(db, 'asks', 'user_id', 'INTEGER');
  if (!db.prepare('SELECT 1 FROM accounts WHERE id = 1').get()) db.prepare('INSERT INTO accounts (id, name, created_at) VALUES (1, ?, ?)').run('', now());
  fixAccountOwner(db);
  if (!db.prepare('SELECT 1 FROM agents LIMIT 1').get()) db.prepare('INSERT INTO agents (key, name, kind, created_at) VALUES (?, ?, ?, ?)').run(MAIN_AGENT, DEFAULT_AGENT_NAME, '', now());
  // Rules this install gives the agent with every run, as well as the app's own (Admin settings > Agents).
  addColumn(db, 'agents', 'rules', "TEXT NOT NULL DEFAULT ''");
  // Several agents (Admin settings > Agents): paused ones take no new turns; each added agent has
  // its own key to the workspace's tools (only its hash is kept; the main agent keeps the account key).
  addColumn(db, 'agents', 'paused_at', 'INTEGER');
  addColumn(db, 'agents', 'key_hash', 'TEXT');
  // limited: the agent's key reaches only the workspaces in agent_workspaces (an added agent only).
  addColumn(db, 'agents', 'limited', 'INTEGER NOT NULL DEFAULT 0');
  // A person who deleted their own account (deleteOwnAccount): the row stays, anonymised, so the work
  // they did keeps its history.
  addColumn(db, 'users', 'deleted_at', 'INTEGER');
}

export const DEFAULT_AGENT_NAME = 'Assistant';
export const AGENT_NAME_MAX = 40;
export const AGENT_RULES_MAX = 8000;

// The account's owner: the first admin, once there is one (kept if they stay an admin).
function fixAccountOwner(db) {
  const a = db.prepare('SELECT owner_user_id FROM accounts WHERE id = 1').get();
  const still = a?.owner_user_id && db.prepare("SELECT 1 FROM users WHERE id = ? AND role = 'admin'").get(a.owner_user_id);
  if (still) return;
  const first = db.prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
  db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(first?.id ?? null);
}

export const accountOwnerId = (db) => db.prepare('SELECT owner_user_id FROM accounts WHERE id = 1').get()?.owner_user_id ?? null;

// The main agent is the one the app's adapter connects to; its kind comes from the adapter at start-up,
// its name and rules from Admin settings > Agents.
export function setMainAgentKind(db, kind) {
  db.prepare('UPDATE agents SET kind = ? WHERE key = ?').run(String(kind || ''), MAIN_AGENT);
}

// An agent's name and the rules the install gives it with every run, as an admin set them.
export function saveAgentAbout(db, id, { name, rules } = {}) {
  const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(Number(id));
  if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
  const n = String(name ?? a.name).replace(/\s+/g, ' ').trim();
  if (!n) throw Object.assign(new Error('Give the agent a name.'), { status: 400 });
  if (n.length > AGENT_NAME_MAX) throw Object.assign(new Error(`An agent's name is ${AGENT_NAME_MAX} characters at most.`), { status: 400 });
  if (db.prepare('SELECT 1 FROM agents WHERE lower(name) = lower(?) AND id != ?').get(n, a.id)) throw Object.assign(new Error(`Another agent is already called ${n}.`), { status: 400 });
  const r = String(rules ?? a.rules ?? '').replace(/\r\n?/g, '\n').trim();
  if (r.length > AGENT_RULES_MAX) throw Object.assign(new Error(`Rules are ${AGENT_RULES_MAX} characters at most.`), { status: 400 });
  db.prepare('UPDATE agents SET name = ?, rules = ? WHERE id = ?').run(n, r, a.id);
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id);
}

// The account owner's own name ('' when they gave none).
export const ownerName = (db) => {
  const id = accountOwnerId(db);
  return id == null ? '' : db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || '';
};

// Older installs named the owner and the agent in the server file (OWNER_NAME, ASSISTANT_NAME): moved
// into the database once, where they are only filled in when still blank or the default. After that the
// names are changed in the app (My settings, Admin settings > Agents) and the server file lines can go.
export function migrateNames(db, env = process.env) {
  const moved = [];
  const owner = cleanName(env.OWNER_NAME);
  const id = accountOwnerId(db);
  if (owner && id != null && !ownerName(db)) {
    db.prepare('UPDATE users SET name = ? WHERE id = ?').run(owner, id);
    moved.push('OWNER_NAME');
  }
  const agent = String(env.ASSISTANT_NAME || '').trim().slice(0, AGENT_NAME_MAX);
  if (agent && db.prepare('SELECT 1 FROM agents WHERE key = ? AND name = ?').get(MAIN_AGENT, DEFAULT_AGENT_NAME)) {
    db.prepare('UPDATE agents SET name = ? WHERE key = ?').run(agent, MAIN_AGENT);
    moved.push('ASSISTANT_NAME');
  }
  return moved;
}
export const mainAgent = (db) => db.prepare('SELECT * FROM agents WHERE key = ?').get(MAIN_AGENT);
export const listAgents = (db) => db.prepare('SELECT * FROM agents ORDER BY id').all();
export const agentById = (db, id) => (id == null ? null : db.prepare('SELECT * FROM agents WHERE id = ?').get(Number(id)) || null);
export const isMainAgent = (a) => a?.key === MAIN_AGENT;
// An added agent counts as connected once its address and key are saved (Admin settings > Agents);
// the main agent may also be connected in the server file.
export const agentConnected = (db, a) => !!a && (isMainAgent(a) || !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'connections'").get() && !!db.prepare('SELECT 1 FROM connections WHERE key = ?').get(`agent:${a.key}`));
// Whether new work may go to it now: connected and not paused.
export const agentReady = (db, a) => !!a && !a.paused_at && agentConnected(db, a);
// Agents work may be handed to now (an admin: all; a member: those they may use).
export const readyAgents = (db, user = null) => listAgents(db).filter((a) => agentReady(db, a) && mayUseAgent(db, user, a.id));
// More than one agent in the workspace: words that named the one agent name the right one, or say "agent".
export const severalAgents = (db) => (db.prepare('SELECT COUNT(*) AS n FROM agents').get()?.n || 0) > 1;

// A new agent: its name and kind of adapter. It works nothing until it is connected. Its key in the
// agents table is its own ('a<id>'), so its connection is kept under 'agent:a<id>'.
export function addAgent(db, { name, kind = '' } = {}) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!n) throw Object.assign(new Error('Give the agent a name.'), { status: 400 });
  if (n.length > AGENT_NAME_MAX) throw Object.assign(new Error(`An agent's name is ${AGENT_NAME_MAX} characters at most.`), { status: 400 });
  if (db.prepare('SELECT 1 FROM agents WHERE lower(name) = lower(?)').get(n)) throw Object.assign(new Error(`Another agent is already called ${n}.`), { status: 400 });
  return db.transaction(() => {
    const id = Number(db.prepare('INSERT INTO agents (key, name, kind, created_at) VALUES (?, ?, ?, ?)').run(`new-${now()}-${Math.random().toString(36).slice(2)}`, n, String(kind || ''), now()).lastInsertRowid);
    db.prepare('UPDATE agents SET key = ? WHERE id = ?').run(`a${id}`, id);
    return agentById(db, id);
  })();
}

// --- What an agent may reach -------------------------------------------------------------------------
// An added agent can be limited to chosen workspaces. The limit is on its key: every tool call, file
// and list made with it is checked here, on the server, whatever the agent was asked or passes
// (mcp.js, agentscope.js, server.js mayOpenFile). Any number of agents, each with its own workspaces.
// The main agent holds the account key and reaches everything, so it can't be limited.
export const isLimited = (a) => !!a && !isMainAgent(a) && !!a.limited;
// The workspaces (brand ids) a limited agent reaches; null = not limited.
export function agentWorkspaces(db, a) {
  const row = a && typeof a === 'object' ? a : agentById(db, a);
  if (!isLimited(row)) return null;
  return new Set(db.prepare('SELECT workspace_id FROM agent_workspaces WHERE agent_id = ?').all(row.id).map((r) => r.workspace_id));
}
// The tasks a limited agent's key reaches, as a condition on tasks t (like scopeFor); null = all.
// With sharing on it also reads the open teams' shared work (own: only its own workspaces, as for a change).
export function agentScopeFor(db, a, { own = false } = {}) {
  const ids = agentWorkspaces(db, a);
  if (!ids) return null;
  const open = own ? [] : openTeams(db).map(Number);
  const also = open.length ? ` OR (t.brand_id IN (${open.join(', ')}) AND NOT EXISTS (SELECT 1 FROM private_tasks y WHERE y.task_id = t.id))` : '';
  return { sql: `(t.status IS NOT 'chat' AND (t.brand_id IN (SELECT workspace_id FROM agent_workspaces WHERE agent_id = ?)${also}))`, args: [(typeof a === 'object' ? a : agentById(db, a)).id] };
}
// The workspaces a limited agent reads: its own and the open ones. null = all.
export const agentReads = (db, a) => {
  const ids = agentWorkspaces(db, a);
  return ids ? new Set([...ids, ...openTeams(db)]) : null;
};
export function agentCanSee(db, a, task, how) {
  if (!task) return false;
  const s = agentScopeFor(db, a, how);
  if (!s) return true;
  return !!db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND ${s.sql}`).get(task.id, ...s.args);
}

// Limit an added agent to workspaces, or lift the limit.
// Work already with it outside its new workspaces has to be handed on first, so nothing is left
// where it can't be carried on; a workspace that sent it new work it may no longer take stops doing so.
export function saveAgentAccess(db, id, { limited, workspaces } = {}) {
  const a = agentById(db, id);
  if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  db.transaction(() => {
    if (limited != null) {
      if (isMainAgent(a)) throw bad(`${a.name} is the main agent and reaches every workspace. Add another agent and limit that one.`);
      const known = new Set(db.prepare('SELECT id FROM brands').all().map((b) => b.id));
      const ids = [...new Set([].concat(workspaces ?? []).map(Number))];
      if (ids.some((x) => !known.has(x))) throw bad('No such workspace.');
      if (limited && !ids.length) throw bad(`Tick at least one workspace for ${a.name}.`);
      db.prepare('UPDATE agents SET limited = ? WHERE id = ?').run(limited ? 1 : 0, a.id);
      db.prepare('DELETE FROM agent_workspaces WHERE agent_id = ?').run(a.id);
      if (limited) {
        for (const x of ids) db.prepare('INSERT INTO agent_workspaces (agent_id, workspace_id) VALUES (?, ?)').run(a.id, x);
        const out = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE worker = ? AND status NOT IN ('done', 'chat') AND brand_id NOT IN (SELECT workspace_id FROM agent_workspaces WHERE agent_id = ?)`).get(`agent:${a.id}`, a.id).n;
        if (out) throw bad(`${a.name} works ${out} open ${out === 1 ? 'task' : 'tasks'} in other workspaces. Hand ${out === 1 ? 'it' : 'them'} to another agent first.`);
        db.prepare("UPDATE brands SET default_worker = '' WHERE default_worker = ? AND id NOT IN (SELECT workspace_id FROM agent_workspaces WHERE agent_id = ?)").run(`agent:${a.id}`, a.id);
      }
    }
  })();
  return agentById(db, a.id);
}

// Pause (no new turns start on it; a turn already going finishes) or carry on.
export function pauseAgent(db, id, on = true) {
  const a = agentById(db, id);
  if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
  db.prepare('UPDATE agents SET paused_at = ? WHERE id = ?').run(on ? now() : null, a.id);
  return agentById(db, a.id);
}

// The tasks an agent works, open ones first (handed over before it is removed).
export const tasksWorkedBy = (db, id) => db.prepare("SELECT * FROM tasks WHERE worker = ? ORDER BY CASE WHEN status = 'done' THEN 1 ELSE 0 END, id").all(`agent:${Number(id)}`);

// Removing an added agent (never the main one): workspaces that sent it new work send it to the main
// agent, and nobody may use it any more. The caller hands its open tasks over first (tasks.assign),
// so each carries on with its conversation; any left (done ones) read as the main agent's.
export function removeAgent(db, id) {
  const a = agentById(db, id);
  if (!a) throw Object.assign(new Error('No such agent.'), { status: 404 });
  if (isMainAgent(a)) throw Object.assign(new Error('The main agent cannot be removed: connect a different one in its place instead.'), { status: 400 });
  db.transaction(() => {
    db.prepare("UPDATE brands SET default_worker = '' WHERE default_worker = ?").run(`agent:${a.id}`);
    db.prepare('UPDATE tasks SET worker = NULL WHERE worker = ?').run(`agent:${a.id}`);
    db.prepare('DELETE FROM connections WHERE key = ?').run(`agent:${a.key}`);
    db.prepare('DELETE FROM agents WHERE id = ?').run(a.id); // user_agents go with it
  })();
  return a;
}

// --- People ---------------------------------------------------------------------------------------
const cleanEmail = (e) => String(e || '').trim().toLowerCase();
export const validEmail = (e) => /^[^@\s]+@[^@\s]+$/.test(cleanEmail(e));
// A person's name is one line of plain words, at most 60 characters: no line breaks, tabs, other
// control characters or bidi overrides (joiners stay: some scripts spell names with them), and no
// square brackets. Names go into the agent's rules ("This run is for <name>, a member"), so a name
// that could start a new line, or a [TechTeamUp] line of its own, could write rules the app never
// gave. Kept on every save, and applied when shown, for a name stored before.
export const cleanName = (n) => String(n ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069\s[\]]+/gu, ' ').trim().slice(0, 60).trim();
const displayName = (u, fallback) => (u ? cleanName(u.name) || fallback || u.email.split('@')[0] : '');

// Who a question or a review is waiting for, when that isn't the person looking: the name of the one leading the task.
// '' when it is theirs, when nobody is signed in to look, and for a task that isn't waiting on a person.
export function waitsFor(db, t, me = viewer()) {
  if (!me?.id || !t || t.at_work || (t.status !== 'needs_you' && t.status !== 'review')) return '';
  const lead = t.owner_id ?? accountOwnerId(db);
  return lead == null || lead === me.id ? '' : person(db, lead)?.label || 'the lead';
}

export function person(db, id) {
  const u = id == null ? null : db.prepare('SELECT id, email, name, role, account_id, created_at FROM users WHERE id = ?').get(id);
  if (!u) return null;
  const owner = accountOwnerId(db);
  return { ...u, is_owner: u.id === owner, label: displayName(u, '') };
}

// Who wrote a turn, as the agent's memory files it: each person under their own memory (a Hermes
// /v1/runs `author`, which only labels memory and grants nothing). The id is the person's account
// id, which never changes (an email or name can); the name is only a label. null: no such person.
export function memoryAuthor(db, id) {
  const p = person(db, id);
  return p ? { id: String(p.id), name: p.label || `Person ${p.id}`, is_bot: false } : null;
}

export function listPeople(db) {
  return db.prepare('SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id').all().map((r) => {
    const p = person(db, r.id);
    return { ...p, access: accessOf(db, p.id), agents: db.prepare('SELECT agent_id FROM user_agents WHERE user_id = ?').all(p.id).map((a) => a.agent_id) };
  });
}

export function accessOf(db, userId) {
  const out = { workspace: [], process: [], function: [] };
  for (const r of db.prepare('SELECT kind, value FROM access WHERE user_id = ? ORDER BY kind, value').all(userId)) out[r.kind].push(r.value);
  return out;
}

// Display names are unique in the account (any case), so nobody can write under another's name,
// the owner's included. A blank name is fine (the email shows instead).
export function nameTaken(db, name, exceptId = null) {
  const n = cleanName(name);
  if (!n) return false;
  return !!db.prepare('SELECT 1 FROM users WHERE lower(trim(name)) = lower(?) AND id IS NOT ?').get(n, exceptId);
}
const takenError = (name) => new Error(`Someone already has the name "${cleanName(name)}": choose another.`);

// A person's id is never given to anyone else. SQLite hands the id of the last person out again once they
// are removed, and whatever still carried it (their phone's alerts, a message they scheduled, what they
// asked) became the next person's. Above every id in use or named anywhere, and the highest ever given.
const LAST_ID = 'last_person_id';
function nextPersonId(db) {
  const ids = [db.prepare('SELECT MAX(id) AS n FROM users').get().n, Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(LAST_ID)?.value)];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const c of ['user_id', 'author_id', 'owner_id', 'uploaded_by', 'for_user', 'by_user', 'from_user', 'edited_by']) if (hasColumn(db, name, c)) ids.push(db.prepare(`SELECT MAX(${c}) AS n FROM "${name}"`).get().n);
  }
  const id = Math.max(0, ...ids.map((n) => Number(n) || 0)) + 1;
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(LAST_ID, String(id));
  return id;
}

// A new person. passHash comes from auth (argon2), so this module never sees a password.
export function insertPerson(db, { email, name = '', role = 'member', passHash }) {
  const e = cleanEmail(email);
  if (!validEmail(e)) throw new Error('A valid email is required.');
  if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}.`);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) throw new Error(`${e} already has a login.`);
  if (nameTaken(db, name)) throw takenError(name);
  const id = nextPersonId(db);
  db.prepare('INSERT INTO users (id, email, pass_hash, created_at, name, role) VALUES (?, ?, ?, ?, ?, ?)').run(id, e, passHash, now(), cleanName(name), role);
  fixAccountOwner(db);
  return id;
}

// An admin's change to a person: name, role, what they see and which agents they may use.
// The account's owner always stays an admin, and there is always at least one admin.
export function savePerson(db, id, { name, role, access, agents } = {}) {
  const p = person(db, id);
  if (!p) throw new Error('No such person.');
  db.transaction(() => {
    if (name != null) {
      if (nameTaken(db, name, id)) throw takenError(name);
      db.prepare('UPDATE users SET name = ? WHERE id = ?').run(cleanName(name), id);
    }
    if (role != null) {
      if (!ROLES.includes(role)) throw new Error(`role must be one of ${ROLES.join(', ')}.`);
      if (role !== 'admin' && p.is_owner) throw new Error('The account owner is always an admin.');
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
      if (!db.prepare("SELECT 1 FROM users WHERE role = 'admin'").get()) throw new Error('There must always be an admin.');
    }
    if (access) {
      db.prepare('DELETE FROM access WHERE user_id = ?').run(id);
      const add = db.prepare('INSERT OR IGNORE INTO access (user_id, kind, value) VALUES (?, ?, ?)');
      for (const kind of ACCESS_KINDS) for (const v of [].concat(access[kind] || [])) if (String(v).trim()) add.run(id, kind, String(v).trim());
    }
    if (agents) {
      db.prepare('DELETE FROM user_agents WHERE user_id = ?').run(id);
      const add = db.prepare('INSERT OR IGNORE INTO user_agents (user_id, agent_id) SELECT ?, id FROM agents WHERE id = ?');
      for (const a of [].concat(agents)) add.run(id, Number(a));
    }
  })();
  return person(db, id);
}

// Pictures they sent with private help reports (help.js) go when they leave, where this install keeps any.
function dropHelpPictures(db, id) {
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'help_pictures'").get()) db.prepare('DELETE FROM help_pictures WHERE report_id IN (SELECT id FROM help_reports WHERE user_id = ?)').run(id);
}

// Removing a person: never the account's owner. Their tasks go to the account's owner (owned) or
// to each task's owner (worked); their watching ends with them.
export function removePerson(db, id) {
  const p = person(db, id);
  if (!p) throw new Error('No such person.');
  if (p.is_owner) throw new Error('The account owner cannot be removed.');
  const owner = accountOwnerId(db);
  db.transaction(() => {
    db.prepare("UPDATE tasks SET worker = 'user:' || CASE WHEN owner_id IS NULL OR owner_id = ? THEN ? ELSE owner_id END WHERE worker = ?").run(id, owner, `user:${id}`);
    db.prepare('UPDATE tasks SET owner_id = NULL WHERE owner_id = ?').run(id);
    db.prepare('UPDATE brands SET default_owner_id = NULL WHERE default_owner_id = ?').run(id);
    db.prepare("UPDATE brands SET default_worker = '' WHERE default_worker = ?").run(`user:${id}`);
    db.prepare('DELETE FROM push_subs WHERE user_id = ?').run(id);
    // Their own settings (My settings) and anything held for their quiet hours.
    db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(`quiet_held:${id}`, `quiet_summary:${id}`);
    dropHelpPictures(db, id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id); // sessions, access, agents and watching go with it
  })();
}

// --- Deleting your own account (My settings > Delete my account; the app stores require it) ----------
// What a person who deletes their account is shown as afterwards, on the work they did.
export const FORMER_NAME = 'Former member';

// Why this person can't delete their own account now, or ''. The account's owner can't: the install's
// tasks, routines and settings would have nobody in charge. Nor can the only admin.
export function deleteBlockOf(db, id) {
  const p = person(db, id);
  if (!p) return 'No such person.';
  if (p.is_owner) return "You own this TechTeamUp, so your account can't be deleted on its own. To close it, delete the whole install, or ask whoever hosts it for you to do that.";
  if (p.role === 'admin' && !db.prepare("SELECT 1 FROM users WHERE role = 'admin' AND id != ? AND deleted_at IS NULL").get(id)) return "You're the only admin. Make someone else an admin in Admin settings, People, then delete your account.";
  return '';
}

// Their own rows go (sign-ins, password links, devices, settings, access, watching); the person row stays,
// anonymised, so tasks and messages keep their history and point at a former member. Open work they
// owned or did goes to the account's owner, as when an admin removes someone.
export function deleteOwnAccount(db, id, at = now()) {
  const block = deleteBlockOf(db, id);
  if (block) throw new Error(block);
  const owner = accountOwnerId(db);
  db.transaction(() => {
    db.prepare("UPDATE tasks SET worker = 'user:' || CASE WHEN owner_id IS NULL OR owner_id = ? THEN ? ELSE owner_id END WHERE worker = ? AND status != 'done'").run(id, owner, `user:${id}`);
    db.prepare("UPDATE tasks SET owner_id = NULL WHERE owner_id = ? AND status != 'done'").run(id);
    db.prepare('UPDATE brands SET default_owner_id = NULL WHERE default_owner_id = ?').run(id);
    db.prepare("UPDATE brands SET default_worker = '' WHERE default_worker = ?").run(`user:${id}`);
    db.prepare('DELETE FROM push_shown WHERE endpoint IN (SELECT endpoint FROM push_subs WHERE user_id = ?)').run(id);
    db.prepare('DELETE FROM push_subs WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM native_devices WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(`quiet_held:${id}`, `quiet_summary:${id}`);
    for (const t of ['sessions', 'password_links', 'access', 'user_agents', 'task_watchers']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(id);
    dropHelpPictures(db, id);
    db.prepare('UPDATE task_messages SET author = ? WHERE user_id = ?').run(FORMER_NAME, id);
    db.prepare("UPDATE users SET email = ?, name = ?, pass_hash = '!deleted', role = 'member', deleted_at = ? WHERE id = ?").run(`deleted-${id}@deleted.invalid`, FORMER_NAME, at, id);
  })();
}

export const isAdmin = (user) => !user || user.role === 'admin';

// --- What a person may see ---------------------------------------------------------------------------
// null = everything (an admin, or the app itself). Otherwise a SQL condition on tasks t.
export function scopeFor(db, user) {
  if (user?.id != null && teamsOn(db)) return teamScope(db, user.id);
  if (isAdmin(user)) return null;
  const id = user.id;
  // Chats (the Group chat, workspace, project, routine and process chats) are an admin's: never a
  // member's, whichever workspace they carry.
  return {
    // A task the Ask box is still filing has no workspace of its own yet: only its owner sees it.
    sql: `(t.status IS NOT 'chat' AND ((t.sorting IS NULL AND t.brand_id IN (SELECT CAST(value AS INTEGER) FROM access WHERE user_id = ? AND kind = 'workspace'))
      OR t.owner_id = ? OR t.worker = ? OR EXISTS (SELECT 1 FROM task_watchers w WHERE w.task_id = t.id AND w.user_id = ?)
      OR ${viaProcess('t.task_type_id', id)} OR ${viaProcess('t.ref', id)}))`,
    args: [id, id, `user:${id}`, id],
  };
}

export function canSee(db, user, task) {
  if (!task) return false;
  const s = scopeFor(db, user);
  if (!s) return true;
  return !!db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND ${s.sql}`).get(task.id, ...s.args);
}

// The workspaces a person sees (brand ids), null = all.
export function visibleWorkspaces(db, user) {
  if (user?.id != null && teamsOn(db)) return personReach(db, user.id);
  if (isAdmin(user)) return null;
  return new Set(db.prepare("SELECT CAST(value AS INTEGER) AS id FROM access WHERE user_id = ? AND kind = 'workspace'").all(user.id).map((r) => r.id));
}

// The agent that does a team's work: its own (an added one, limited to the teams it was given), or the main one. null: it
// has its own, but none is set up yet, and its work waits rather than going to another.
export function teamAgent(db, brandId) {
  if (!team(db, brandId)?.own_agent) return mainAgent(db);
  const w = parseWorker(workspaceRule(db, brandId)?.default_worker);
  const a = w?.type === 'agent' ? agentById(db, w.id) : null;
  return a && !walledFrom(db, brandId, a) ? a : null;
}
// Whether a team keeps its work from this agent: it has its own, and this isn't one given to it. One agent may be
// several teams' own (staff's, say, beside the owner's private one): giving it a second must not stop the first.
export function walledFrom(db, brandId, agent) {
  if (!team(db, brandId)?.own_agent) return false;
  const ids = agent ? agentWorkspaces(db, agent) : null;
  return !(ids && ids.has(Number(brandId)));
}

// The agents a workspace can be given: the main one, and each one limited to workspaces. One that isn't ready is
// still listed (agentAway says why it can't be picked): left out, the main one would look like the only choice.
export const agentsToGive = (db) => listAgents(db).filter((a) => isMainAgent(a) || isLimited(a));
export const agentAway = (db, a) => (isMainAgent(a) || agentReady(db, a) ? '' : a.paused_at ? 'paused' : 'not connected');

// A workspace given its own agent brings its tasks along: any still with another agent would be refused every turn.
// No turn starts; the next one makes its conversation on the new agent, told to read the task first (tasks.js).
export function ownTakesTasks(db, brandId) {
  const own = team(db, brandId)?.own_agent ? teamAgent(db, brandId) : null;
  if (!own) return 0;
  return db.prepare("UPDATE tasks SET worker = ? WHERE id IN (SELECT x.task_id FROM tags g JOIN task_tags x ON x.tag_id = g.id WHERE g.brand_id = ?) AND brand_id = ? AND status NOT IN ('done', 'chat') AND (worker IS NULL OR (worker LIKE 'agent:%' AND worker != ?))").run(`agent:${own.id}`, Number(brandId), Number(brandId), `agent:${own.id}`).changes;
}

// The same for one task as it is about to be worked: a finished one keeps the agent that did it until somebody
// writes on it again.
export function ownTakesTask(db, id) {
  const t = teamsOn(db) ? db.prepare('SELECT id, ref, status, brand_id, worker FROM tasks WHERE id = ?').get(id) : null;
  if (!t || t.status === 'chat' || workerOf(db, t).type !== 'agent' || !walledFrom(db, t.brand_id, workerOf(db, t).agent)) return false;
  const own = teamAgent(db, t.brand_id);
  return !!own && db.prepare('UPDATE tasks SET worker = ? WHERE id = ?').run(`agent:${own.id}`, t.id).changes > 0;
}

// Before teams are switched on: whether someone may not use the agent some of their workspaces' work goes to.
export const agentOffBefore = (db, uid, brandIds) => {
  const may = (id) => !!db.prepare('SELECT 1 FROM user_agents WHERE user_id = ? AND agent_id = ?').get(uid, id);
  return brandIds.length ? !may(mainAgent(db).id) : !db.prepare('SELECT 1 FROM user_agents WHERE user_id = ?').get(uid);
};
export function mayUseAgent(db, user, agentId) {
  if (isAdmin(user)) return !!agentById(db, agentId);
  // Being in a team gives its people the use of its agent.
  if (user?.id != null && teamsOn(db) && !agentOff(db, user.id) && teamsOf(db, user.id).some((b) => teamAgent(db, b)?.id === Number(agentId))) return true;
  return !!db.prepare('SELECT 1 FROM user_agents WHERE user_id = ? AND agent_id = ?').get(user.id, agentId);
}

// --- Owner, worker, watchers ------------------------------------------------------------------------------
export const parseWorker = (w) => {
  const m = String(w || '').match(/^(agent|user):(\d+)$/);
  return m ? { type: m[1] === 'user' ? 'person' : 'agent', id: Number(m[2]) } : null;
};

export function ownerIdOf(db, task) {
  return task?.owner_id ?? accountOwnerId(db);
}

export function workerOf(db, task) {
  const w = parseWorker(task?.worker);
  if (w?.type === 'person') {
    const p = person(db, w.id);
    if (p) return { type: 'person', id: p.id, name: p.label, key: `user:${p.id}` };
  }
  const a = (w?.type === 'agent' && db.prepare('SELECT * FROM agents WHERE id = ?').get(w.id)) || chatAgent(db, task) || mainAgent(db);
  return { type: 'agent', id: a.id, name: a.name, key: `agent:${a.id}`, agent: a };
}

// The chat of a workspace that has its own agent, or of a project in it or a routine tagged with it, is with that
// agent. A chat that covers every workspace is not: the Group chat, an agent's all-work chat, a process's, and a
// routine's with no workspace. Their rows sit in some workspace only because every row needs one.
export function allWorkChat(db, t) {
  const ref = String(t?.ref || '');
  if (/^(CHAT-0|(ACHAT|PCHAT)-\d+)$/i.test(ref)) return true;
  return /^RCHAT-\d+$/i.test(ref) && !db.prepare("SELECT 1 FROM type_tags y JOIN tags g ON g.id = y.tag_id WHERE y.type_id = ? AND g.kind = 'brand' LIMIT 1").get(t.task_type_id ?? Number(ref.slice(6)));
}
const chatAgent = (db, t) => (t?.status === 'chat' && t.brand_id != null && teamsOn(db) && !allWorkChat(db, t) ? teamAgent(db, t.brand_id) : null);

export const personWorked = (db, task) => workerOf(db, task).type === 'person';

export function watchersOf(db, taskId) {
  return db.prepare('SELECT user_id FROM task_watchers WHERE task_id = ? ORDER BY created_at').all(taskId).map((r) => person(db, r.user_id)).filter(Boolean);
}

export function taskPeople(db, task) {
  const owner = person(db, ownerIdOf(db, task));
  return { owner, worker: workerOf(db, task), watchers: watchersOf(db, task.id) };
}

// Everyone a task's news goes to: its owner and its watchers (ids, no repeats).
export function recipientsOf(db, task) {
  // The owner stays in even as null: an install with no login yet still alerts its one owner.
  return [...new Set([ownerIdOf(db, task), ...db.prepare('SELECT user_id FROM task_watchers WHERE task_id = ?').all(task.id).map((r) => r.user_id)])];
}

// A person named by id, email or name (as an agent or a form gives it).
export function findPerson(db, s) {
  const v = String(s ?? '').trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) return person(db, Number(v));
  const byEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(v.toLowerCase());
  if (byEmail) return person(db, byEmail.id);
  const byName = db.prepare('SELECT id FROM users WHERE lower(name) = lower(?) AND deleted_at IS NULL').all(v);
  if (byName.length === 1) return person(db, byName[0].id);
  return null;
}

function findAgent(db, s) {
  const v = String(s ?? '').trim().toLowerCase();
  if (!v) return null;
  return db.prepare('SELECT * FROM agents WHERE lower(key) = ? OR lower(name) = ? OR CAST(id AS TEXT) = ?').get(v, v, v) || null;
}

// A worker named by a person or an agent: 'agent:2', 'user:3', a person's email or name, or an
// agent's name. Returns the stored form ('agent:<id>' / 'user:<id>').
export function resolveWorker(db, s) {
  const v = String(s ?? '').trim();
  if (parseWorker(v)) {
    const w = parseWorker(v);
    if (w.type === 'person' ? person(db, w.id) : db.prepare('SELECT 1 FROM agents WHERE id = ?').get(w.id)) return v;
    throw new Error(`No ${w.type} ${w.id}.`);
  }
  const p = findPerson(db, v);
  const a = findAgent(db, v);
  if (p && a) throw new Error(`"${v}" names both a person and an agent: use user:${p.id} or agent:${a.id}.`);
  if (p) return `user:${p.id}`;
  if (a) return `agent:${a.id}`;
  throw new Error(`No person or agent called "${v}". People: ${listPeople(db).map((x) => x.label).join(', ') || 'none'}. Agents: ${listAgents(db).map((x) => x.name).join(', ')}.`);
}

export function workspaceRule(db, brandId) {
  return db.prepare('SELECT id, name, assign_to, default_owner_id, default_worker FROM brands WHERE id = ?').get(brandId);
}

// Whether a workspace lets this worker take its tasks.
export function checkWorkerFits(db, brandId, worker) {
  const b = workspaceRule(db, brandId);
  const w = parseWorker(worker) || { type: 'agent' };
  const a = w.type === 'agent' && w.id != null ? agentById(db, w.id) : null;
  if (isLimited(a) && !agentWorkspaces(db, a).has(Number(brandId))) throw Object.assign(new Error(`${a.name} is limited to other workspaces, so it can't take work in ${b?.name || 'this one'} (an admin can change this in Admin settings, Agents).`), { status: 400 });
  if (b?.assign_to === 'agent' && w.type === 'person') throw new Error(`Tasks in ${b.name} go to an agent, not a person (an admin can change this on the People page).`);
  if (b?.assign_to === 'person' && w.type === 'agent') throw new Error(`Tasks in ${b.name} go to a person, not an agent (an admin can change this on the People page).`);
}

// The owner and worker a new task in a workspace starts with. by = the person who asked for it
// (the Ask box), who then owns it.
// caller: the agent filing it with its own key: with no worker named and no workspace default, it works it.
export function newTaskRoles(db, brandId, { owner = null, worker = null, by = null, caller = null } = {}) {
  const b = workspaceRule(db, brandId);
  const ownerId = owner != null ? owner : by?.id ?? b?.default_owner_id ?? null;
  const callerAgent = caller != null ? agentById(db, caller) : null;
  // A limited agent files only its own work: a workspace that sends new tasks to another agent never
  // lets it start that one.
  const own = isLimited(callerAgent) && !worker && b?.assign_to !== 'person' ? `agent:${callerAgent.id}` : null;
  let w = worker || own || b?.default_worker || (callerAgent && !isMainAgent(callerAgent) && b?.assign_to !== 'person' ? `agent:${callerAgent.id}` : null);
  if (!w && b?.assign_to === 'person') w = `user:${ownerId ?? accountOwnerId(db)}`;
  if (w) checkWorkerFits(db, brandId, w);
  // A named agent must be ready; a workspace default that was paused since gives way to the main agent.
  if (w && worker) checkAgentReady(db, w);
  else if (w && parseWorker(w)?.type === 'agent' && !agentReady(db, agentById(db, parseWorker(w).id))) w = null;
  const main = mainAgent(db);
  // A team with its own agent: that agent or a person, never another (kept as its worker even before it is
  // ready, so the work waits for it).
  if (teamsOn(db) && team(db, brandId)?.own_agent && parseWorker(w)?.type !== 'person') {
    const own = teamAgent(db, brandId);
    if (!own) throw Object.assign(new Error(`${team(db, brandId).name} has its own assistant, which isn't set up yet: a company owner does that in Admin settings, Workspaces.`), { status: 400 });
    return { owner_id: ownerId != null && ownerId !== accountOwnerId(db) ? ownerId : null, worker: `agent:${own.id}` };
  }
  // A member's task with no worker named never lands on an agent they may not use (their words would
  // reach it, and they couldn't write on it): one they may use takes it, a ready one first.
  if (!worker && parseWorker(w)?.type !== 'person') {
    const p = person(db, ownerId);
    const now = parseWorker(w)?.id ?? main.id;
    if (p && !isAdmin(p) && !mayUseAgent(db, p, now)) {
      const fits = listAgents(db).filter((a) => mayUseAgent(db, p, a.id) && agentConnected(db, a) && (!isLimited(a) || agentWorkspaces(db, a).has(Number(brandId))));
      const pick = fits.find((a) => !a.paused_at) || fits[0];
      if (pick) w = `agent:${pick.id}`;
    }
  }
  // Stored only when it differs from the defaults (account owner, main agent).
  return {
    owner_id: ownerId != null && ownerId !== accountOwnerId(db) ? ownerId : null,
    worker: w && w !== `agent:${main.id}` ? w : null,
  };
}

export function setTaskOwner(db, task, who) {
  const p = findPerson(db, who);
  if (!p) throw new Error(`No person called "${who}".`);
  db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(p.id === accountOwnerId(db) ? null : p.id, task.id);
  // The owner is never also a watcher.
  db.prepare('DELETE FROM task_watchers WHERE task_id = ? AND user_id = ?').run(task.id, p.id);
  return p;
}

// Work goes to an agent only while it is connected and not paused.
export function checkAgentReady(db, worker) {
  const w = parseWorker(worker);
  if (w?.type !== 'agent') return;
  const a = agentById(db, w.id);
  if (!agentConnected(db, a)) throw Object.assign(new Error(`${a?.name || 'That agent'} isn't connected yet: an admin connects it in Admin settings, Agents.`), { status: 400 });
  if (a.paused_at) throw Object.assign(new Error(`${a.name} is paused: an admin can carry it on in Admin settings, Agents.`), { status: 400 });
}

export function setTaskWorker(db, task, who) {
  const w = resolveWorker(db, who);
  checkWorkerFits(db, task.brand_id, w);
  const to = parseWorker(w);
  // Its workspace has its own agent: another would take the task and then be refused every turn on it.
  if (to?.type === 'agent' && w !== workerOf(db, task).key && teamsOn(db) && !allWorkChat(db, task) && walledFrom(db, task.brand_id, agentById(db, to.id))) throw Object.assign(new Error(`${team(db, task.brand_id).name} has its own assistant, so its tasks go to that one or a person. Nothing was changed.`), { status: 400 });
  if (w !== workerOf(db, task).key) checkAgentReady(db, w);
  const main = mainAgent(db);
  db.prepare('UPDATE tasks SET worker = ? WHERE id = ?').run(w === `agent:${main.id}` ? null : w, task.id);
  return workerOf(db, { ...task, worker: w });
}

export function watch(db, task, who, on = true) {
  const p = typeof who === 'object' && who?.id ? who : findPerson(db, who);
  if (!p) throw new Error(`No person called "${who}".`);
  if (on) {
    if (p.id === ownerIdOf(db, task)) return false;
    db.prepare('INSERT OR IGNORE INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, ?)').run(task.id, p.id, now());
  } else db.prepare('DELETE FROM task_watchers WHERE task_id = ? AND user_id = ?').run(task.id, p.id);
  return true;
}

// Workspace rule set by an admin: who its new tasks go to, and its default owner and worker.
export function saveWorkspaceRule(db, brandId, { assign_to, default_owner, default_worker }) {
  const b = workspaceRule(db, brandId);
  if (!b) throw new Error('No such workspace.');
  const assign = assign_to ?? b.assign_to;
  if (!ASSIGN.includes(assign)) throw new Error(`New tasks go to one of: ${ASSIGN.join(', ')}.`);
  const owner = default_owner === '' || default_owner == null ? null : findPerson(db, default_owner)?.id;
  if (default_owner && owner == null) throw new Error(`No person called "${default_owner}".`);
  const worker = default_worker ? resolveWorker(db, default_worker) : '';
  if (worker && worker !== b.default_worker) checkAgentReady(db, worker);
  db.transaction(() => {
    db.prepare('UPDATE brands SET assign_to = ?, default_owner_id = ?, default_worker = ? WHERE id = ?').run(assign, owner, worker, brandId);
    if (worker) checkWorkerFits(db, brandId, worker);
    if (teamsOn(db)) ownTakesTasks(db, brandId);
  })();
}

// --- Messages on a task a person works ---------------------------------------------------------------------
export function addTaskMessage(db, task, user, text) {
  const body = String(text || '').trim();
  if (!body) throw new Error('text is required.');
  const p = user?.id ? person(db, user.id) : null;
  return Number(db.prepare('INSERT INTO task_messages (task_id, user_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)').run(task.id, p?.id ?? null, p?.label || String(user?.name || ''), body.slice(0, 20000), now()).lastInsertRowid);
}
export const taskMessages = (db, taskId) => db.prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY id').all(taskId);
