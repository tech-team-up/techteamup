// Keys for the agent: an agent asks for a key, token or password its work needs (an API key, an
// app token), and a person types it on a page of its own. The value goes straight to the install's
// delivery command (AGENT_KEYS_DELIVER), which puts it into the agent's own settings, and is then
// forgotten: it is never stored here, never logged, never shown again, and never passes through a
// task's conversation, a note, a card or the agent's own transcript. What the app keeps is only
// which keys were asked for and given, by whom and when, so the agent and admins can see the names.
//
// The delivery command is run with no shell: `<command...> set NAME` with the value on its standard
// input, or `<command...> remove NAME`. Exit 0 means the agent has it. Each install supplies its own
// (techteamup.com/docs/security/#agent-keys); with none set up the feature says so and asks for nothing.
import { spawn } from './spawner.js';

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
CREATE TABLE IF NOT EXISTS agent_key_names (
  name TEXT PRIMARY KEY,
  label TEXT NOT NULL DEFAULT '',
  set_by INTEGER,
  set_at INTEGER NOT NULL
);
`;

// A key's name is the environment variable the agent reads it from, e.g. LINNWORKS_TOKEN.
export const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
// Names the agent's own running depends on: a key given under one of these would break or take over
// the agent's link to this app, so they are refused here (and again by the delivery command).
export const RESERVED_RE = /^(API_SERVER_|HERMES_|TTU_|TECHTEAMUP_|MCP_|PATH$|HOME$|USER$|SHELL$|LD_|PYTHON|NODE_)/;
export const LABEL_MAX = 120;
export const WHY_MAX = 300;
export const VALUE_MAX = 8192;
const DELIVER_TIMEOUT_MS = 180_000;

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

export function nameProblem(name) {
  const n = String(name ?? '').trim();
  if (!NAME_RE.test(n)) return 'name is the setting the agent reads the key from: capital letters, digits and _, starting with a letter, e.g. LINNWORKS_TOKEN.';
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
function runDeliver(argv, action, name, value, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      resolve({ ok, why });
    };
    let child;
    try {
      child = spawn(argv[0], [...argv.slice(1), action, name], { stdio: ['pipe', 'ignore', 'ignore'], env: deliverEnv() });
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

export function createKeyAsks({ db, deliver = null, log = console, timeoutMs = DELIVER_TIMEOUT_MS, now = () => Date.now() }) {
  db.exec(KEYS_SCHEMA);
  const argv = Array.isArray(deliver) ? deliver : deliverArgv(deliver);
  const configured = () => argv.length > 0;
  const row = (id) => db.prepare('SELECT * FROM key_asks WHERE id = ?').get(Number(id)) || null;
  const pub = (r, taskRef = null) => (r ? { id: r.id, name: r.name, label: r.label, why: r.why || '', status: r.status, task: taskRef, page: `/keys/${r.id}`, created_at: new Date(r.created_at).toISOString(), ...(r.closed_at ? { closed_at: new Date(r.closed_at).toISOString() } : {}) } : null);
  const named = () => db.prepare('SELECT name, label, set_by, set_at FROM agent_key_names ORDER BY name').all();
  const notReady = () => bad("This install has no way to hand keys to its agent yet (AGENT_KEYS_DELIVER is not set: see the security notes in the TechTeamUp docs). Nothing was asked for. Don't ask for the key in chat instead: tell the person an admin needs to set this up.", 409);

  // Puts the value into the agent's settings. Throws with a reason that never contains the value.
  async function put(name, value) {
    if (!configured()) throw notReady();
    const p = nameProblem(name) || valueProblem(value);
    if (p) throw bad(p);
    const r = await runDeliver(argv, 'set', name, String(value).trim(), timeoutMs);
    if (!r.ok) {
      log.log?.(`agent key ${name}: not delivered, ${r.why}`);
      throw bad(`Your key was not saved: ${r.why}. Nothing was kept here; try again, or ask an admin to check the server.`, 502);
    }
  }
  const remember = (name, label, by) => db.prepare('INSERT INTO agent_key_names (name, label, set_by, set_at) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET label = excluded.label, set_by = excluded.set_by, set_at = excluded.set_at').run(name, label || '', by ?? null, now());

  return {
    configured,
    // The agent asks for a key on a task. The same key still open on the same task is returned again.
    ask({ taskId = null, name, label, why = '' }) {
      if (!configured()) throw notReady();
      const n = String(name ?? '').trim();
      const p = nameProblem(n);
      if (p) throw bad(p);
      const l = oneLine(label);
      if (!l) throw bad('label is required: one short line saying what the key is and where to find it, e.g. "Your Linnworks application token (Linnworks > Apps > My applications)".');
      if (l.length > LABEL_MAX) throw bad(`label is one short line (${LABEL_MAX} characters at most).`);
      const w = oneLine(why).slice(0, WHY_MAX);
      const open = db.prepare("SELECT * FROM key_asks WHERE status = 'open' AND name = ? AND task_id IS ?").get(n, taskId);
      if (open) return open;
      const id = db.prepare('INSERT INTO key_asks (task_id, name, label, why, created_at) VALUES (?, ?, ?, ?, ?)').run(taskId, n, l, w, now()).lastInsertRowid;
      return row(id);
    },
    get: row,
    pub,
    openFor: (taskId) => db.prepare("SELECT * FROM key_asks WHERE status = 'open' AND task_id = ? ORDER BY id").all(taskId),
    openAll: () => db.prepare("SELECT * FROM key_asks WHERE status = 'open' ORDER BY id").all(),
    names: named,
    // A person gives the key asked for. Returns the closed request; the value is not kept.
    async give(id, value, { by = null } = {}) {
      const r = row(id);
      if (!r || r.status !== 'open') throw bad('This request was already answered or cancelled.', 410);
      await put(r.name, value);
      db.prepare("UPDATE key_asks SET status = 'given', closed_at = ?, given_by = ? WHERE id = ? AND status = 'open'").run(now(), by, r.id);
      remember(r.name, r.label, by);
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
    async set({ name, label = '', value, by = null }) {
      const n = String(name ?? '').trim();
      const l = oneLine(label).slice(0, LABEL_MAX);
      await put(n, value);
      remember(n, l || db.prepare('SELECT label FROM agent_key_names WHERE name = ?').get(n)?.label || '', by);
      const closed = db.prepare("SELECT id, task_id FROM key_asks WHERE status = 'open' AND name = ?").all(n);
      db.prepare("UPDATE key_asks SET status = 'given', closed_at = ?, given_by = ? WHERE status = 'open' AND name = ?").run(now(), by, n);
      log.log?.(`agent key ${n}: set in Admin settings`);
      return closed;
    },
    async remove(name) {
      if (!configured()) throw notReady();
      const n = String(name ?? '').trim();
      const p = nameProblem(n);
      if (p) throw bad(p);
      const r = await runDeliver(argv, 'remove', n, null, timeoutMs);
      if (!r.ok) throw bad(`The key was not removed: ${r.why}.`, 502);
      db.prepare('DELETE FROM agent_key_names WHERE name = ?').run(n);
      log.log?.(`agent key ${n}: removed in Admin settings`);
    },
  };
}
