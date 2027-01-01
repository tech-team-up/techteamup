// Keys for the agent: an agent asks for a key, token or password its work needs (an API key, an
// app token), and a person types it on a page of its own. The value goes straight to the install's
// delivery command (AGENT_KEYS_DELIVER), which puts it into the agent's own settings, and is then
// forgotten: it is never stored here, never logged, never shown again, and never passes through a
// task's conversation, a note, a card or the agent's own transcript. What the app keeps is only
// which keys were asked for and given, by whom and when, so the agent and admins can see the names.
//
// The delivery command is run with no shell: `<command...> set NAME` with the value on its standard
// input, or `<command...> remove NAME`. For an added agent named in AGENT_COMMANDS_FOR the words
// `--agent <its key>` come first (agentcommand.js), so each agent's keys go to that agent alone. Exit 0 means the agent has it. Each install supplies its own
// (techteamup.com/docs/security/#agent-keys); with none set up the feature says so and asks for nothing.
import { countMax, textMax } from './limits.js';
import { spawn } from './spawner.js';
import { agentArgs } from './agentcommand.js';

export const KEYS_SCHEMA = `
CREATE TABLE IF NOT EXISTS key_asks (
  id INTEGER PRIMARY KEY,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  why TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  given_by INTEGER
);
CREATE INDEX IF NOT EXISTS key_asks_open ON key_asks(status, task_id);
CREATE INDEX IF NOT EXISTS key_asks_task ON key_asks(task_id);
-- One row per agent and key name (agent: the agents table's key, 'main' or 'a<id>').
CREATE TABLE IF NOT EXISTS agent_keys_held (
  agent TEXT NOT NULL DEFAULT 'main',
  name TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  set_by INTEGER,
  set_at INTEGER NOT NULL,
  PRIMARY KEY (agent, name)
);
`;

// Keys were once the main agent's only (agent_key_names): moved over once, under it.
function migrateKeys(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('key_asks') WHERE name = 'agent'").get()) db.exec("ALTER TABLE key_asks ADD COLUMN agent TEXT NOT NULL DEFAULT 'main'");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('key_asks') WHERE name = 'steps'").get()) db.exec("ALTER TABLE key_asks ADD COLUMN steps TEXT NOT NULL DEFAULT '[]'");
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_key_names'").get()) return;
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'agent_keys_moved'").get()) return;
  db.transaction(() => {
    db.exec("INSERT OR IGNORE INTO agent_keys_held (agent, name, label, set_by, set_at) SELECT 'main', name, label, set_by, set_at FROM agent_key_names");
    db.prepare("INSERT INTO meta (key, value) VALUES ('agent_keys_moved', '1')").run(); // the old list stays, for a version before this one
  })();
}

// A key's name is the environment variable the agent reads it from, e.g. WEATHER_API_KEY.
export const NAME_MAX = 64;
export const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
// Names the agent's own running depends on: a key given under one of these would break or take over
// the agent's link to this app, so they are refused here (and again by the delivery command).
export const RESERVED_RE = /^(API_SERVER_|HERMES_|TTU_|TECHTEAMUP_|MCP_|PATH$|HOME$|USER$|SHELL$|LD_|PYTHON|NODE_)/;
export const LABEL_MAX = 120;
export const VALUE_MAX = 8192;
const DELIVER_TIMEOUT_MS = 180_000;

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const NOT_ASKED = { none: 'Nothing was asked', fail: bad };
export const KEY_NAME = textMax('name', NAME_MAX, { rest: 'it is the name of the setting you read the key from', ...NOT_ASKED });
export const KEY_LABEL = textMax('label', LABEL_MAX, { rest: 'it is one short line, and what the key is for goes in why', ...NOT_ASKED });
export const KEY_WHY = textMax('why', 300, { rest: 'it is one line, and more about it goes in the task', ...NOT_ASKED });

// Where to get the key, a step at a time: what to do, and the page it's done on.
export const KEY_STEPS = countMax('steps', 8, { of: 'steps', rest: 'put what is done on one page in one step', ...NOT_ASKED });
export const KEY_LINK = textMax('link', 500, { rest: 'give the plain address, without the tracking after it', ...NOT_ASKED });
export const KEY_STEP = textMax('steps', 240, { rest: 'each step is one thing to do, in the words on the page', ...NOT_ASKED });
export function readSteps(steps) {
  const list = [].concat(steps || []);
  KEY_STEPS.check(list);
  return list.map((x) => {
    const text = oneLine(x?.text);
    if (!text) throw bad(`Each step needs text (${KEY_STEP.most}). Nothing was asked.`);
    KEY_STEP.check(text);
    if (!x.link) return { text };
    KEY_LINK.check(x.link);
    let u;
    try {
      u = new URL(x.link);
    } catch {
      throw bad(`“${String(x.link).slice(0, 80)}” isn't a web address. Nothing was asked.`);
    }
    // A name before an @, or one made of look-alike letters, could show the person a site it isn't.
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') || /(^|\.)xn--/.test(u.hostname)) throw bad('A step’s link is an ordinary https:// address. Nothing was asked.');
    return { text, link: u.href };
  });
}

export function nameProblem(name) {
  const n = String(name ?? '').trim();
  if (!NAME_RE.test(n)) return `name is the setting the agent reads the key from: capital letters, digits and _, starting with a letter (${KEY_NAME.most}), e.g. WEATHER_API_KEY.`;
  if (RESERVED_RE.test(n)) return `${n} is one of the agent's own settings and can't be given as a key: choose another name, e.g. ${n.replace(RESERVED_RE, 'MY_')}.`;
  return null;
}

export function valueProblem(value) {
  const v = String(value ?? '');
  if (!v.trim()) return 'Type or paste the key.';
  if (v.length > VALUE_MAX) return `That is longer than any key (${VALUE_MAX} characters at most).`;
  if (/[\r\n\0]/.test(v)) return 'A key is one line: paste it again without line breaks.';
  return null;
}

// AGENT_KEYS_DELIVER as an argument list (split on spaces; no shell, so no quoting or expansion).
export const deliverArgv = (s) => String(s ?? '').trim().split(/\s+/).filter(Boolean);

// What the delivery command runs with: the app's own PATH, HOME and USER (a command may keep its
// files under its owner's home), never the app's secrets or anything else from its environment.
const deliverEnv = () => ({ PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.USER ? { USER: process.env.USER } : {}) });

// Runs the delivery command. Only its exit status is used: its output is never read, so a command
// that echoes its input can't leak the value into the app's log or a page.
function runDeliver(argv, action, name, value, timeoutMs, agent = 'main') {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      resolve({ ok, why });
    };
    let child;
    try {
      child = spawn(argv[0], [...argv.slice(1), ...agentArgs(agent), action, name], { stdio: ['pipe', 'ignore', 'ignore'], env: deliverEnv() });
    } catch (e) {
      return finish(false, `the delivery command could not start (${e.code || 'error'})`);
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(false, 'the delivery command took too long');
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      finish(false, `the delivery command could not start (${e.code || 'error'})`);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0, code === 0 ? '' : `the delivery command failed (exit ${code})`);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(value == null ? '' : `${value}\n`);
  });
}

// agents: the added agents (their keys) the delivery command can hand keys to, besides the main one.
export function createKeyAsks({ db, deliver = null, agents = [], log = console, timeoutMs = DELIVER_TIMEOUT_MS, now = () => Date.now() }) {
  db.exec(KEYS_SCHEMA);
  migrateKeys(db);
  const argv = Array.isArray(deliver) ? deliver : deliverArgv(deliver);
  const configured = (agent = 'main') => argv.length > 0 && (agent === 'main' || agents.includes(agent));
  const row = (id) => db.prepare('SELECT * FROM key_asks WHERE id = ?').get(Number(id)) || null;
  const pub = (r, taskRef = null) => (r ? { id: r.id, name: r.name, label: r.label, why: r.why || '', status: r.status, ...(r.agent && r.agent !== 'main' ? { agent: r.agent } : {}), task: taskRef, page: `/keys/${r.id}`, created_at: new Date(r.created_at).toISOString(), ...(r.closed_at ? { closed_at: new Date(r.closed_at).toISOString() } : {}) } : null);
  const named = (agent = 'main') => db.prepare('SELECT name, label, set_by, set_at FROM agent_keys_held WHERE agent = ? ORDER BY name').all(agent);
  // What is missing for keys to reach this agent, in one sentence ('' when they can).
  const missing = (agent = 'main') => (configured(agent) ? '' : argv.length ? "This install's key delivery doesn't serve this agent (it isn't listed in AGENT_COMMANDS_FOR)." : 'This install has no way to hand keys to its agent yet (AGENT_KEYS_DELIVER is not set).');
  const notReady = (agent) => bad(`${missing(agent)} An admin sets that up on the server: see the security notes in the TechTeamUp docs.`, 409);

  // Puts the value into the agent's settings. Throws with a reason that never contains the value.
  async function put(name, value, agent = 'main') {
    if (!configured(agent)) throw notReady(agent);
    const p = nameProblem(name) || valueProblem(value);
    if (p) throw bad(p);
    const r = await runDeliver(argv, 'set', name, String(value).trim(), timeoutMs, agent);
    if (!r.ok) {
      log.log?.(`agent key ${name}: not delivered, ${r.why}`);
      throw bad(`Your key was not saved: ${r.why}. Nothing was kept here; try again, or ask an admin to check the server.`, 502);
    }
  }
  const remember = (name, label, by, agent = 'main') => db.prepare('INSERT INTO agent_keys_held (agent, name, label, set_by, set_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(agent, name) DO UPDATE SET label = excluded.label, set_by = excluded.set_by, set_at = excluded.set_at').run(agent, name, label || '', by ?? null, now());

  return {
    configured, missing,
    // The agent asks for a key on a task. The same key still open on the same task is returned again.
    ask({ taskId = null, name, label, why = '', steps = [], agent = 'main' }) {
      if (!configured(agent)) throw notReady(agent);
      const n = String(name ?? '').trim();
      KEY_NAME.check(n);
      const p = nameProblem(n);
      if (p) throw bad(p);
      const l = oneLine(label);
      if (!l) throw bad(`label is required: one short line (${KEY_LABEL.most}) saying what the key is and where to find it, e.g. "Your weather service key (its site > Account > API keys)".`);
      KEY_LABEL.check(l);
      const w = oneLine(why);
      KEY_WHY.check(w);
      const open = db.prepare("SELECT * FROM key_asks WHERE status = 'open' AND name = ? AND task_id IS ? AND agent = ?").get(n, taskId, agent);
      const how = JSON.stringify(readSteps(steps));
      if (open) {
        if (how !== '[]' && how !== open.steps) db.prepare('UPDATE key_asks SET steps = ? WHERE id = ?').run(how, open.id);
        return row(open.id);
      }
      const id = db.prepare('INSERT INTO key_asks (task_id, name, label, why, steps, created_at, agent) VALUES (?, ?, ?, ?, ?, ?, ?)').run(taskId, n, l, w, how, now(), agent).lastInsertRowid;
      return row(id);
    },
    get: row,
    pub,
    openFor: (taskId) => db.prepare("SELECT * FROM key_asks WHERE status = 'open' AND task_id = ? ORDER BY id").all(taskId),
    openAll: (agent = null) => db.prepare("SELECT * FROM key_asks WHERE status = 'open' AND (? IS NULL OR agent = ?) ORDER BY id").all(agent, agent),
    names: named,
    // A key found to be in the agent's settings with no record of it here.
    saved: (name, by = null, agent = 'main') => { if (!named(agent).some((k) => k.name === name)) remember(name, '', by, agent); },
    // A person gives the key asked for. Returns the closed request; the value is not kept.
    async give(id, value, { by = null } = {}) {
      const r = row(id);
      if (!r || r.status !== 'open') throw bad('This request was already answered or cancelled.', 410);
      await put(r.name, value, r.agent);
      db.prepare("UPDATE key_asks SET status = 'given', closed_at = ?, given_by = ? WHERE id = ? AND status = 'open'").run(now(), by, r.id);
      remember(r.name, r.label, by, r.agent);
      log.log?.(`agent key ${r.name}: given for request ${r.id}`);
      return row(r.id);
    },
    cancel(id) {
      const r = row(id);
      if (!r) throw bad(`No key request ${id}.`, 404);
      if (r.status === 'open') db.prepare("UPDATE key_asks SET status = 'cancelled', closed_at = ? WHERE id = ?").run(now(), r.id);
      return row(r.id);
    },
    // An admin adds or replaces a key directly (Admin settings > Agent keys). Any open request for
    // the same name is answered by it.
    async set({ name, label = '', value, by = null, agent = 'main' }) {
      const n = String(name ?? '').trim();
      const l = oneLine(label).slice(0, LABEL_MAX);
      await put(n, value, agent);
      remember(n, l || db.prepare('SELECT label FROM agent_keys_held WHERE agent = ? AND name = ?').get(agent, n)?.label || '', by, agent);
      const closed = db.prepare("SELECT id, task_id FROM key_asks WHERE status = 'open' AND name = ? AND agent = ?").all(n, agent);
      db.prepare("UPDATE key_asks SET status = 'given', closed_at = ?, given_by = ? WHERE status = 'open' AND name = ? AND agent = ?").run(now(), by, n, agent);
      log.log?.(`agent key ${n}: set in Admin settings`);
      return closed;
    },
    async remove(name, agent = 'main') {
      if (!configured(agent)) throw notReady(agent);
      const n = String(name ?? '').trim();
      const p = nameProblem(n);
      if (p) throw bad(p);
      const r = await runDeliver(argv, 'remove', n, null, timeoutMs, agent);
      if (!r.ok) throw bad(`The key was not removed: ${r.why}.`, 502);
      db.prepare('DELETE FROM agent_keys_held WHERE agent = ? AND name = ?').run(agent, n);
      log.log?.(`agent key ${n}: removed in Admin settings`);
    },
  };
}
