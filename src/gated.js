// Actions only a person can set off: payments, prices, orders, stock, deletions, messages outside.
//
// The assistant holds no key that can do these. It asks (request), which only writes down exactly what
// would be done. A signed-in person who may approve it taps, and this module, not the assistant, does
// that one thing once with a key the assistant never sees. Every step goes in a log that can't be
// changed in place, each line sealed to the one before it, and copied off the server by `ship`.
//
// Nothing here takes a yes from words, a call, a relayed message or the assistant's own key: approve()
// needs the person's login session, and the caller (server.js) gets that from the cookie alone.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { hide, hideIn, carriesLogin } from './recordsecrets.js';

export const KINDS = {
  payment: 'Payments',
  price: 'Price changes',
  order: 'Orders',
  stock: 'Stock changes',
  deletion: 'Deletions',
  message: 'Messages outside the business',
  // A form, payment or sign-in the agent's own browser was stopped from sending. What it is can't be known
  // from the outside, so it never goes ahead under a written permission.
  web: 'Sending on a website',
};

export const GATED_SCHEMA = `
CREATE TABLE IF NOT EXISTS gated_systems (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  base_url TEXT NOT NULL,
  secret TEXT NOT NULL,
  actions TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  off_at INTEGER
);
CREATE TABLE IF NOT EXISTS gated_approvers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  max_pence INTEGER,
  PRIMARY KEY (user_id, kind)
);
CREATE TABLE IF NOT EXISTS gated_requests (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL,
  system_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  hash TEXT NOT NULL,
  pence INTEGER,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting','doing','done','failed','unknown','declined','replaced')),
  asked_at INTEGER NOT NULL,
  answered_by INTEGER,
  answered_at INTEGER,
  outcome TEXT
);
CREATE INDEX IF NOT EXISTS gated_requests_task ON gated_requests(task_id, status);
CREATE INDEX IF NOT EXISTS gated_requests_status ON gated_requests(status);
CREATE INDEX IF NOT EXISTS gated_requests_action ON gated_requests(system_id, action);
CREATE TABLE IF NOT EXISTS gated_permits (
  id INTEGER PRIMARY KEY,
  system_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  words TEXT NOT NULL,
  fixed TEXT NOT NULL DEFAULT '{}',
  most TEXT NOT NULL DEFAULT '{}',
  per_day INTEGER NOT NULL,
  pence_day INTEGER,
  version INTEGER NOT NULL,
  made_by INTEGER NOT NULL,
  made_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS gated_permits_action ON gated_permits(system_id, action);
CREATE TABLE IF NOT EXISTS gated_permit_uses (
  request_id INTEGER PRIMARY KEY,
  permit_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  pence INTEGER
);
CREATE INDEX IF NOT EXISTS gated_permit_uses_permit ON gated_permit_uses(permit_id, at);
CREATE TABLE IF NOT EXISTS gated_log (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  what TEXT NOT NULL,
  prev TEXT NOT NULL,
  seal TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS gated_log_no_update BEFORE UPDATE ON gated_log BEGIN SELECT RAISE(ABORT, 'the approvals log is never changed'); END;
CREATE TRIGGER IF NOT EXISTS gated_log_no_delete BEFORE DELETE ON gated_log BEGIN SELECT RAISE(ABORT, 'the approvals log is never changed'); END;
`;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// One text for one set of details, whatever order they were given in.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const refuse = (message, status = 403) => Object.assign(new Error(message), { status });

// "480", 480, "480.5" -> pence. Anything else is null: an amount that can't be read is never within a limit.
export function toPence(v) {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(s);
  return m ? Number(m[1]) * 100 + Number((m[2] || '').padEnd(2, '0')) : null;
}

// What an owner wrote about a system's actions. fields = every detail the action takes, all shown to
// the approver; anything else the assistant sends is refused, so nothing is done that wasn't on screen.
export function checkActions(actions) {
  const out = {};
  for (const [name, a] of Object.entries(actions || {})) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw refuse(`"${name}" isn't a name for an action.`, 400);
    if (!KINDS[a?.kind]) throw refuse(`${name}: kind must be one of ${Object.keys(KINDS).join(', ')}.`, 400);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(a.method)) throw refuse(`${name}: method must be POST, PUT, PATCH or DELETE.`, 400);
    if (!/^\/(?!\/)/.test(a.path || '') || /[?#\\]|\.\./.test(a.path)) throw refuse(`${name}: path must start with one / and stay on the system.`, 400);
    const fields = a.fields || {};
    for (const [f, t] of Object.entries(fields)) if (!['text', 'number', 'money'].includes(t)) throw refuse(`${name}: ${f} must be text, number or money.`, 400);
    for (const [, f] of a.path.matchAll(/\{(\w+)\}/g)) if (!fields[f]) throw refuse(`${name}: ${f} is in the path but not in its fields.`, 400);
    if (a.amount && !fields[a.amount]) throw refuse(`${name}: the amount must be one of its fields.`, 400);
    if (a.kind === 'payment' && !a.amount) throw refuse(`${name}: a payment must say which field is the amount.`, 400);
    out[name] = { kind: a.kind, label: String(a.label || name), method: a.method, path: a.path, fields, ...(a.amount ? { amount: a.amount } : {}) };
  }
  if (!Object.keys(out).length) throw refuse('Give at least one action.', 400);
  return out;
}

// What no written permission ever covers.
export const ALWAYS_ASK = ['web', 'payment'];

// The record's copy in a file of its own, one line each, in order. Each call writes whatever the file
// doesn't hold yet, so a line that couldn't be written (a full disk, a stop part way) goes in with the
// next one or at the next start. A gap would look the same as tampering to whoever checks the copy.
export function recordFile(db, file) {
  let last = null;
  const read = () => {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const whole = text.slice(0, text.lastIndexOf('\n') + 1);
    if (whole.length < text.length) fs.truncateSync(file, Buffer.byteLength(whole));
    if (!whole) return 0;
    const end = JSON.parse(whole.trimEnd().split('\n').at(-1));
    // Not this record's line: nothing here is put right, so the break stays to be seen.
    return db.prepare('SELECT seal FROM gated_log WHERE id = ?').get(end.id)?.seal === end.seal ? end.id : -1;
  };
  return (row = null) => {
    last ??= read();
    const rows = last < 0 ? (row ? [row] : []) : db.prepare('SELECT id, at, what, prev, seal FROM gated_log WHERE id > ? ORDER BY id').all(last);
    try {
      for (const r of rows) {
        fs.appendFileSync(file, `${JSON.stringify(r)}\n`, { mode: 0o600 });
        if (last >= 0) last = r.id;
      }
    } catch (e) {
      last = null; // read again next time: part of a line may be there
      throw e;
    }
  };
}

export function createGate({ db, box, person, isOwner, secondStep, send = fetch, ship = null, now = Date.now, log = console }) {
  db.exec(GATED_SCHEMA);
  // Cut off while acting: it may or may not have happened. Never tried again by itself.
  for (const r of db.prepare("SELECT * FROM gated_requests WHERE status = 'doing'").all()) finish(r, 'unknown', 'The app stopped while this was being done. Check the system itself before asking again.');

  // The keys it holds: in the values of the headers they are sent in.
  function keys() {
    return db.prepare("SELECT secret FROM gated_systems WHERE secret <> ''").all().flatMap((s) => {
    try {
      return Object.values(box.open(s.secret)).map((v) => String(v).replace(/^(Bearer|Basic) /i, ''));
    } catch {
      return [];
    }
  }).sort((a, b) => b.length - a.length);
  }

  // Written for good and copied elsewhere, so without passwords or keys. The hash still stands for every detail.
  function write(what) {
    const held = keys();
    const row = db.transaction(() => {
      const prev = db.prepare('SELECT seal FROM gated_log ORDER BY id DESC LIMIT 1').get()?.seal || '';
      const at = now();
      const text = canonical(hideIn(what, held));
      const seal = sha(`${prev}\n${at}\n${text}`);
      const id = Number(db.prepare('INSERT INTO gated_log (at, what, prev, seal) VALUES (?, ?, ?, ?)').run(at, text, prev, seal).lastInsertRowid);
      return { id, at, what: text, prev, seal };
    })();
    if (ship) Promise.resolve().then(() => ship(row)).catch((e) => log.error(`approvals log: line ${row.id} not copied off the server: ${e.message}`));
    return row;
  }
  // The first line that doesn't follow from the one before it, or null.
  function brokenAt() {
    let prev = '';
    let n = 0;
    for (const r of db.prepare('SELECT * FROM gated_log ORDER BY id').all()) {
      if (r.id !== ++n || r.prev !== prev || r.seal !== sha(`${prev}\n${r.at}\n${r.what}`)) return r.id;
      prev = r.seal;
    }
    return null;
  }
  function finish(r, status, answer) {
    const outcome = hide(answer, keys()).slice(0, 2000);
    db.prepare('UPDATE gated_requests SET status = ?, outcome = ? WHERE id = ?').run(status, outcome, r.id);
    write({ event: status, request: r.id, task: r.task_id, hash: r.hash, by: r.answered_by, outcome });
  }
  const owner = (user, session) => {
    if (!user || !isOwner(user)) throw refuse('Only an owner sets this.');
    if (!session || !secondStep(user, session)) throw Object.assign(refuse('Confirm it’s you first.', 401), { secondStep: true });
    return user;
  };
  const get = (id) => db.prepare('SELECT * FROM gated_requests WHERE id = ?').get(Number(id));

  // One the server comes with (the assistant's browser): its address and key are the server's, set at start.
  // agent: whose it is (an agents table key). Several agents can each have a browser: each calls its own
  // "Browser" (as), and one agent's is never asked for by another, whatever name it gives.
  const builtIns = new Set();
  const owned = new Map(); // system name -> { agent, as }
  function builtIn({ name, baseUrl, headers, actions, agent = 'main', as = name }) {
    owned.set(name, { agent, as });
    const acts = JSON.stringify(checkActions(actions));
    const old = db.prepare('SELECT * FROM gated_systems WHERE name = ?').get(name);
    builtIns.add(name);
    let same = false;
    try {
      same = !!old && !old.off_at && old.base_url === baseUrl && old.actions === acts && canonical(box.open(old.secret)) === canonical(headers);
    } catch {
      // sealed with another key: saved again below
    }
    if (same) return;
    if (old) db.prepare('UPDATE gated_systems SET base_url = ?, secret = ?, actions = ?, version = version + 1, off_at = NULL WHERE id = ?').run(baseUrl, box.seal(headers), acts, old.id);
    else db.prepare('INSERT INTO gated_systems (name, base_url, secret, actions) VALUES (?, ?, ?, ?)').run(name, baseUrl, box.seal(headers), acts);
    write({ event: 'system set', system: name, actions: JSON.parse(acts), by: null, name: 'this server' });
  }
  const mayKind = (user, kind) => !!user && (isOwner(user) || !!db.prepare('SELECT 1 FROM gated_approvers WHERE user_id = ? AND kind = ?').get(user.id, kind));

  // ---- what an owner sets (never the assistant: no tool reaches these) ----
  function saveSystem(user, session, { name, baseUrl, headers, actions }) {
    owner(user, session);
    if (!/^[\w][\w .&'-]{0,59}$/.test(name || '')) throw refuse('Give the system a short name.', 400);
    if (builtIns.has(name)) throw refuse('That name is taken by one that comes with the server.', 400);
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(u.hostname)) throw refuse('The address must start with https://.', 400);
    const acts = checkActions(actions);
    const old = db.prepare('SELECT * FROM gated_systems WHERE name = ?').get(name);
    if (!headers && !old) throw refuse('Give the key it signs in with.', 400);
    // A key saved for one address is never sent to another.
    if (!headers && new URL(old.base_url).origin !== u.origin) throw refuse('The address changed, so give the key again.', 400);
    const secret = headers ? box.seal(headers) : old.secret;
    if (old) db.prepare('UPDATE gated_systems SET base_url = ?, secret = ?, actions = ?, version = version + 1, off_at = NULL WHERE id = ?').run(u.href.replace(/\/$/, ''), secret, JSON.stringify(acts), old.id);
    else db.prepare('INSERT INTO gated_systems (name, base_url, secret, actions) VALUES (?, ?, ?, ?)').run(name, u.href.replace(/\/$/, ''), secret, JSON.stringify(acts));
    write({ event: 'system set', system: name, address: u.origin, actions: acts, by: user.id });
  }
  function systemOff(user, session, name) {
    owner(user, session);
    const s = db.prepare('SELECT * FROM gated_systems WHERE name = ? AND off_at IS NULL').get(name);
    if (!s) throw refuse('No such system.', 404);
    // Its key goes with it.
    db.prepare("UPDATE gated_systems SET off_at = ?, secret = '', version = version + 1 WHERE id = ?").run(now(), s.id);
    write({ event: 'system removed', system: name, by: user.id });
  }
  // What a client told us in writing: this action may go ahead without asking, within these limits.
  // fixed = details that must be exactly this; most = the highest each number may be.
  function permit(user, session, { system, action, words, fixed = {}, most = {}, perDay, penceDay = null, endsAt }) {
    owner(user, session);
    const s = db.prepare('SELECT * FROM gated_systems WHERE name = ? AND off_at IS NULL').get(String(system));
    const acts = s ? JSON.parse(s.actions) : {};
    const a = Object.hasOwn(acts, action) ? acts[action] : null;
    if (!a) throw refuse('Choose one of the actions.', 400);
    if (a.kind === 'web') throw refuse('What the browser sends is always checked by a person.', 400);
    if (a.kind === 'payment') throw refuse('A payment is always checked by a person.', 400);
    if (String(words || '').trim().length < 10) throw refuse('Put in what the client wrote, and when.', 400);
    if (!(Number.isSafeInteger(perDay) && perDay > 0)) throw refuse('Say the most times a day.', 400);
    if (a.amount && !(Number.isSafeInteger(penceDay) && penceDay > 0)) throw refuse('Say the most it can come to in a day.', 400);
    if (!(endsAt > now() && endsAt <= now() + 366 * 86_400_000)) throw refuse('Give an end date within a year.', 400);
    for (const [f, v] of Object.entries(fixed)) if (!Object.hasOwn(a.fields, f) || typeof v !== (a.fields[f] !== 'text' ? 'number' : 'string') || v === '') throw refuse(`${f} isn't a detail of this action.`, 400);
    for (const [f, v] of Object.entries(most)) if (!a.fields[f] || a.fields[f] === 'text' || !Number.isFinite(v)) throw refuse(`${f} isn't a number in this action.`, 400);
    // Every detail that is a number has a limit, so "the most it can spend or change" is always said.
    const loose = Object.entries(a.fields).filter(([f, t]) => t !== 'text' && !Object.hasOwn(fixed, f) && !Object.hasOwn(most, f)).map(([f]) => f);
    if (loose.length) throw refuse(`Say the most for ${loose.join(', ')}.`, 400);
    const id = Number(db.prepare('INSERT INTO gated_permits (system_id, action, words, fixed, most, per_day, pence_day, version, made_by, made_at, ends_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, action, String(words).trim(), JSON.stringify(fixed), JSON.stringify(most), perDay, penceDay, s.version, user.id, now(), endsAt).lastInsertRowid);
    write({ event: 'permission given', permit: id, system: s.name, action, words: String(words).trim(), fixed, most, perDay, penceDay, endsAt, by: user.id });
    return id;
  }
  function endPermit(user, session, id) {
    owner(user, session);
    if (!db.prepare('UPDATE gated_permits SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(now(), Number(id)).changes) throw refuse('That has already ended.', 409);
    write({ event: 'permission ended', permit: Number(id), by: user.id });
  }
  // The permission that covers this request, or null. A repeat, or anything past a limit, goes to a person.
  function permitFor(r) {
    const { version, details } = JSON.parse(r.detail);
    if (view(r).doneBefore) return null;
    if (ALWAYS_ASK.includes(r.kind)) return null;
    for (const p of db.prepare('SELECT * FROM gated_permits WHERE system_id = ? AND action = ? AND ended_at IS NULL AND ends_at > ? ORDER BY id').all(r.system_id, r.action, now())) {
      if (p.version !== version) continue;
      if (!Object.entries(JSON.parse(p.fixed)).every(([f, v]) => details[f] === v)) continue;
      if (!Object.entries(JSON.parse(p.most)).every(([f, v]) => details[f] >= 0 && details[f] <= v)) continue;
      const used = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(pence), 0) pence FROM gated_permit_uses WHERE permit_id = ? AND at > ?').get(p.id, now() - 86_400_000);
      if (used.n + 1 > p.per_day || (p.pence_day != null && used.pence + (r.pence ?? Infinity) > p.pence_day)) continue;
      return p;
    }
    return null;
  }
  function setApprover(user, session, userId, kind, maxPence) {
    owner(user, session);
    if (!KINDS[kind]) throw refuse('No such kind of action.', 400);
    if (maxPence === false) db.prepare('DELETE FROM gated_approvers WHERE user_id = ? AND kind = ?').run(userId, kind);
    else {
      if (maxPence != null && !(Number.isSafeInteger(maxPence) && maxPence >= 0)) throw refuse('That limit is not an amount.', 400);
      db.prepare('INSERT INTO gated_approvers VALUES (?, ?, ?) ON CONFLICT (user_id, kind) DO UPDATE SET max_pence = excluded.max_pence').run(userId, kind, maxPence ?? null);
    }
    write({ event: 'approver set', person: userId, kind, max: maxPence, by: user.id });
  }
  // null = may approve it; otherwise why not.
  function whyNot(user, r) {
    if (!user) return 'Sign in to approve this.';
    if (isOwner(user)) return null;
    const rule = db.prepare('SELECT * FROM gated_approvers WHERE user_id = ? AND kind = ?').get(user.id, r.kind);
    if (!rule) return `You can't approve ${KINDS[r.kind].toLowerCase()}. An owner can.`;
    if (rule.max_pence != null && r.pence == null) return 'This has no amount to check against your limit. An owner can approve it.';
    if (rule.max_pence != null && r.pence > rule.max_pence) return 'This is over your limit. An owner can approve it.';
    return null;
  }

  // ---- what the assistant may do: ask ----
  const mineOf = (agent, name) => !owned.has(name) || owned.get(name).agent === agent;
  const calledBy = (agent, system) => [...owned].find(([, o]) => o.agent === agent && o.as === system)?.[0] || system;
  function request({ taskId, system, action, details, agent = 'main' }) {
    const found = db.prepare('SELECT * FROM gated_systems WHERE name = ? AND off_at IS NULL').get(calledBy(agent, String(system)));
    const s = found && mineOf(agent, found.name) ? found : null;
    if (!s) throw refuse(`No system called "${system}" is set up for approvals.`, 404);
    const acts = JSON.parse(s.actions);
    const a = Object.hasOwn(acts, action) ? acts[action] : null;
    if (!a) throw refuse(`"${action}" isn't set up for ${system}.`, 404);
    const given = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
    const extra = Object.keys(given).filter((k) => !Object.hasOwn(a.fields, k));
    if (extra.length) throw refuse(`Not details of this action: ${extra.join(', ')}.`, 400);
    const d = {};
    const held = keys();
    for (const [f, type] of Object.entries(a.fields)) {
      const v = given[f];
      if (type !== 'text' ? !(typeof v === 'number' && Number.isFinite(v)) : !(typeof v === 'string' && v.trim())) throw refuse(`${f} is missing or isn't ${type !== 'text' ? 'a number' : 'text'}.`, 400);
      d[f] = v;
    }
    const login = Object.keys(d).find((f) => a.fields[f] === 'text' && carriesLogin(f, d[f], held));
    if (login) throw refuse(`${login} has a password, a sign-in code, a key or a card number in it. Those never go in an approval. Leave it out, or ask a person to do this step themselves.`, 400);
    const pence = a.amount ? toPence(d[a.amount]) : null;
    if (a.amount && pence == null) throw refuse(`${a.amount} isn't an amount.`, 400);
    const detail = { system: s.name, version: s.version, action, label: a.label, details: d };
    const hash = sha(canonical({ task: taskId, ...detail }));
    const open = db.prepare("SELECT * FROM gated_requests WHERE task_id = ? AND hash = ? AND status = 'waiting'").get(taskId, hash);
    if (open) return view(open);
    const id = Number(db.prepare('INSERT INTO gated_requests (task_id, system_id, kind, action, detail, hash, pence, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(taskId, s.id, a.kind, action, canonical(detail), hash, pence, now()).lastInsertRowid);
    write({ event: 'asked', request: id, task: taskId, hash, ...detail });
    return view(get(id));
  }
  // Goes ahead only under a written permission; otherwise it stays waiting for a person.
  async function tryPermit(id) {
    const r = get(id);
    if (!r || r.status !== 'waiting') return null;
    const p = db.transaction(() => {
      const found = permitFor(r);
      if (!found || !db.prepare("UPDATE gated_requests SET status = 'doing', answered_at = ? WHERE id = ? AND status = 'waiting'").run(now(), r.id).changes) return null;
      // Counted before it is done, so one that fails or hangs still uses up the day's limit.
      db.prepare('INSERT INTO gated_permit_uses VALUES (?, ?, ?, ?)').run(r.id, found.id, now(), r.pence);
      return found;
    })();
    if (!p) return null;
    write({ event: 'went ahead under a permission', request: r.id, task: r.task_id, hash: r.hash, permit: p.id });
    return act(get(r.id));
  }
  function withdraw(id, taskId) {
    const r = get(id);
    if (!r || r.task_id !== taskId || r.status !== 'waiting') throw refuse('Not waiting for an answer.', 409);
    finish(r, 'replaced', 'Withdrawn by the assistant.');
  }

  // ---- what a person does ----
  function answerable(id, user, session, hash) {
    const r = get(id);
    if (!r) throw refuse('No such request.', 404);
    const no = whyNot(user, r);
    if (no) throw refuse(no);
    if (!session || !secondStep(user, session)) throw Object.assign(refuse('Confirm it’s you first.', 401), { secondStep: true });
    if (r.status !== 'waiting') throw refuse('This was already answered.', 409);
    if (!hash || hash !== r.hash) throw refuse('The details changed since you opened this. Check them again.', 409);
    return r;
  }
  function decline({ id, user, session, hash }) {
    const r = answerable(id, user, session, hash);
    const at = now();
    if (!db.prepare("UPDATE gated_requests SET answered_by = ?, answered_at = ?, status = 'declined' WHERE id = ? AND status = 'waiting'").run(user.id, at, r.id).changes) throw refuse('This was already answered.', 409);
    write({ event: 'declined', request: r.id, task: r.task_id, hash: r.hash, by: user.id, name: person(user) });
    return view(get(r.id));
  }
  async function approve({ id, user, session, hash }) {
    const r = answerable(id, user, session, hash);
    const s = db.prepare('SELECT * FROM gated_systems WHERE id = ?').get(r.system_id);
    const { version } = JSON.parse(r.detail);
    // What was shown must still be what would be done.
    if (!s || s.off_at || s.version !== version || sha(canonical({ task: r.task_id, ...JSON.parse(r.detail) })) !== r.hash) {
      finish(r, 'replaced', 'The system’s settings changed after this was asked.');
      throw refuse('This system’s settings changed since it was asked. The assistant has to ask again.', 409);
    }
    // Said first and once: a second tap, another device or a retry finds it taken.
    if (!db.prepare("UPDATE gated_requests SET status = 'doing', answered_by = ?, answered_at = ? WHERE id = ? AND status = 'waiting'").run(user.id, now(), r.id).changes) throw refuse('This was already answered.', 409);
    write({ event: 'approved', request: r.id, task: r.task_id, hash: r.hash, by: user.id, name: person(user) });
    return act(get(r.id));
  }
  // The one place anything is done, for a request already marked 'doing'.
  async function act(mine) {
    const r = mine;
    const s = db.prepare('SELECT * FROM gated_systems WHERE id = ?').get(r.system_id);
    const { details } = JSON.parse(r.detail);
    const a = JSON.parse(s.actions)[r.action];
    const path = a.path.replace(/\{(\w+)\}/g, (_, f) => encodeURIComponent(String(details[f])).replace(/\./g, '%2E'));
    let res;
    try {
      res = await send(s.base_url + path, {
        method: a.method, redirect: 'manual', signal: AbortSignal.timeout(60_000),
        headers: { 'content-type': 'application/json', ...box.open(s.secret), 'idempotency-key': `ttu-${r.id}-${r.hash.slice(0, 24)}` },
        body: a.method === 'DELETE' ? undefined : JSON.stringify(details),
      });
    } catch (e) {
      finish(mine, 'unknown', `No answer from ${s.name} (${e.name}). It may have gone through: check there before asking again.`);
      return view(get(r.id));
    }
    const said = await res.text().catch(() => '');
    // A 5xx can come after the work was done, and many systems answer a form that worked by sending you
    // to another page (never followed here), so neither is called a failure.
    finish(mine, res.status < 300 ? 'done' : res.status < 400 || res.status >= 500 ? 'unknown' : 'failed', `${s.name} answered ${res.status}. ${said}`.trim());
    return view(get(r.id));
  }

  // Everything the approver sees and the assistant may read. The key is never in it.
  function view(r) {
    const same = db.prepare("SELECT id, answered_at FROM gated_requests WHERE id <> ? AND system_id = ? AND action = ? AND status IN ('done','unknown','doing') AND json_extract(detail, '$.details') = json_extract(?, '$.details') ORDER BY id DESC LIMIT 1").get(r.id, r.system_id, r.action, r.detail);
    return { id: r.id, taskId: r.task_id, kind: r.kind, hash: r.hash, pence: r.pence, status: r.status, ...JSON.parse(r.detail), askedAt: r.asked_at, answeredBy: r.answered_by, answeredAt: r.answered_at, fields: JSON.parse(db.prepare('SELECT actions FROM gated_systems WHERE id = ?').get(r.system_id)?.actions || '{}')[r.action]?.fields || {}, amountField: JSON.parse(db.prepare('SELECT actions FROM gated_systems WHERE id = ?').get(r.system_id)?.actions || '{}')[r.action]?.amount || null, permit: r.answered_by ? null : (db.prepare('SELECT permit_id FROM gated_permit_uses WHERE request_id = ?').get(r.id)?.permit_id ?? null), outcome: r.outcome, doneBefore: same?.answered_at || null };
  }
  const waiting = (taskId) => db.prepare("SELECT * FROM gated_requests WHERE task_id = ? AND status = 'waiting' ORDER BY id").all(taskId).map(view);
  const canAsk = (agent = 'main') => db.prepare('SELECT name, actions FROM gated_systems WHERE off_at IS NULL ORDER BY name').all().filter((s) => mineOf(agent, s.name)).map((s) => ({ system: owned.get(s.name)?.as || s.name, actions: Object.fromEntries(Object.entries(JSON.parse(s.actions)).map(([k, a]) => [k, { label: a.label, kind: a.kind, details: a.fields }])) }));
  const everyWaiting = () => db.prepare("SELECT * FROM gated_requests WHERE status = 'waiting' ORDER BY id").all().map(view);
  const systems = () => db.prepare('SELECT name, base_url, actions FROM gated_systems WHERE off_at IS NULL ORDER BY name').all().map((s) => ({ name: s.name, builtIn: builtIns.has(s.name), address: s.base_url, actions: JSON.parse(s.actions) }));
  const approvers = () => db.prepare('SELECT * FROM gated_approvers ORDER BY user_id, kind').all();
  const permits = () => db.prepare('SELECT p.*, s.name system FROM gated_permits p JOIN gated_systems s ON s.id = p.system_id WHERE p.ended_at IS NULL AND p.ends_at > ? ORDER BY p.id').all(now());
  const recent = (n = 50) => db.prepare('SELECT * FROM gated_log ORDER BY id DESC LIMIT ?').all(n);
  // Who may approve this one, so the right people are told.
  const mayApprove = (id, users) => users.filter((u) => !whyNot(u, get(id)));
  return { builtIn, mayKind, record: write, mayApprove, everyWaiting, systems, systemOff, approvers, permits, permit, endPermit, tryPermit, recent, canAsk, saveSystem, setApprover, whyNot: (user, id) => whyNot(user, get(id)), request, withdraw, approve, decline, waiting, view: (id) => view(get(id)), brokenAt, history: () => db.prepare('SELECT * FROM gated_log ORDER BY id').all() };
}
