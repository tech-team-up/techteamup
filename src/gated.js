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
import { appClock, localeDate } from './clock.js';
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
  // A saved key, used on a site for the first time. It widens who can see what, so only an owner says yes.
  connect: 'Connections',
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
-- Who or what a request is about (its supplier, customer or order), written one way, so another for the same is found.
CREATE TABLE IF NOT EXISTS gated_about (request_id INTEGER NOT NULL, what TEXT NOT NULL, PRIMARY KEY (request_id, what)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS gated_about_what ON gated_about(what);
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
-- What an owner chose for one kind of action in one system: over = goes ahead up to each_pence, go = goes ahead.
-- No row = always ask. A changed choice is a new row, so what stood when is never lost.
CREATE TABLE IF NOT EXISTS gated_choices (
  id INTEGER PRIMARY KEY,
  system_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('over','go')),
  each_pence INTEGER,
  per_day INTEGER NOT NULL,
  version INTEGER NOT NULL,
  made_by INTEGER NOT NULL,
  made_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS gated_choices_one ON gated_choices(system_id, kind) WHERE ended_at IS NULL;
CREATE TABLE IF NOT EXISTS gated_choice_uses (request_id INTEGER PRIMARY KEY, choice_id INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS gated_choice_uses_choice ON gated_choice_uses(choice_id, at);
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

// Every amount and limit here is in pounds. An action can have a field that says the currency: anything but pounds in it
// is within nobody's limit, and is never shown as pounds.
const CURRENCY = /(currency|ccy)(_?code)?$/i;
const currencyIn = (details) => { const f = Object.keys(details || {}).find((k) => CURRENCY.test(k)); return f ? String(details[f]).trim() : ''; };
export const inPounds = (details) => /^(gbp|£|)$/i.test(currencyIn(details));
// A name written one way: "Hollis Freight", " HOLLIS freight Ltd." and "hollis-freight" are the same supplier.
const FIRM = /^(ltd|limited|plc|llp|llc|inc|co|company|corp|gmbh)$/;
export function plainName(v) {
  const words = String(v).normalize('NFKD').toLowerCase().replace(/[\p{C}\p{DI}\p{M}]/gu, '').replace(/&/g, ' and ').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  while (words.length > 1 && FIRM.test(words.at(-1))) words.pop();
  return words.join('') || String(v).trim();
}
const goodPath = (p) => typeof p === 'string' && /^\/(?!\/)/.test(p) && !/[?#\\]|\.\./.test(p);
const fill = (path, details) => path.replace(/\{(\w+)\}/g, (_, f) => encodeURIComponent(String(details[f])).replace(/\./g, '%2E'));

// What an owner wrote about a system's actions. fields = every detail the action takes, all shown to
// the approver; anything else the assistant sends is refused, so nothing is done that wasn't on screen.
// about = the fields that say which order, supplier or customer it is (every text one when it isn't said).
// check = where the record itself can be read, and which parts of it the approver is shown.
export function checkActions(actions) {
  const out = {};
  for (const [name, a] of Object.entries(actions || {})) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) throw refuse(`"${name}" isn't a name for an action.`, 400);
    if (!KINDS[a?.kind]) throw refuse(`${name}: kind must be one of ${Object.keys(KINDS).join(', ')}.`, 400);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(a.method)) throw refuse(`${name}: method must be POST, PUT, PATCH or DELETE.`, 400);
    if (!goodPath(a.path)) throw refuse(`${name}: path must start with one / and stay on the system.`, 400);
    const fields = a.fields || {};
    for (const [f, t] of Object.entries(fields)) if (!['text', 'number', 'money'].includes(t)) throw refuse(`${name}: ${f} must be text, number or money.`, 400);
    for (const [, f] of a.path.matchAll(/\{(\w+)\}/g)) if (!fields[f]) throw refuse(`${name}: ${f} is in the path but not in its fields.`, 400);
    if (a.amount && !fields[a.amount]) throw refuse(`${name}: the amount must be one of its fields.`, 400);
    if (a.kind === 'payment' && !a.amount) throw refuse(`${name}: a payment must say which field is the amount.`, 400);
    if (a.about !== undefined && !(Array.isArray(a.about) && a.about.length && a.about.every((f) => Object.hasOwn(fields, f) && f !== a.amount))) throw refuse(`${name}: about must list the fields that say which order, supplier or customer it is.`, 400);
    if (a.check !== undefined) {
      if (!goodPath(a.check?.path)) throw refuse(`${name}: the check's path must start with one / and stay on the system.`, 400);
      for (const [, f] of a.check.path.matchAll(/\{(\w+)\}/g)) if (!fields[f]) throw refuse(`${name}: ${f} is in the check's path but not in its fields.`, 400);
      const show = Object.entries(a.check.show || {});
      if (!show.length) throw refuse(`${name}: the check must say what to show.`, 400);
      for (const [f, t] of show) if (!/^[\w-]+(\.[\w-]+)*$/.test(f) || /(^|\.)(__proto__|prototype|constructor)(\.|$)/.test(f) || !['text', 'number', 'money'].includes(t)) throw refuse(`${name}: ${f} in the check must be text, number or money.`, 400);
    }
    out[name] = { kind: a.kind, label: String(a.label || name), method: a.method, path: a.path, fields, ...(a.amount ? { amount: a.amount } : {}), ...(a.about ? { about: a.about } : {}), ...(a.check ? { check: { path: a.check.path, show: a.check.show } } : {}) };
  }
  if (!Object.keys(out).length) throw refuse('Give at least one action.', 400);
  return out;
}

// What no written permission ever covers.
export const ALWAYS_ASK = ['web', 'payment', 'connect'];

// The record's copy in a file of its own, one line each, in order. Each call writes whatever the file
// doesn't hold yet, so a line that couldn't be written (a full disk, a stop part way) goes in with the
// next one or at the next start. A gap would look the same as tampering to whoever checks the copy.
// Written off the app's thread, one call after another, never two at once, so the order in the file is the record's.
export function recordFile(db, file) {
  let last = null;
  const read = async () => {
    const text = await fs.promises.readFile(file, 'utf8').catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return '';
    });
    const whole = text.slice(0, text.lastIndexOf('\n') + 1);
    if (whole.length < text.length) await fs.promises.truncate(file, Buffer.byteLength(whole));
    if (!whole) return 0;
    const end = JSON.parse(whole.trimEnd().split('\n').at(-1));
    // Not this record's line: nothing here is put right, so the break stays to be seen.
    return db.prepare('SELECT seal FROM gated_log WHERE id = ?').get(end.id)?.seal === end.seal ? end.id : -1;
  };
  const write = async (row) => {
    last ??= await read();
    const rows = last < 0 ? (row ? [row] : []) : db.prepare('SELECT id, at, what, prev, seal FROM gated_log WHERE id > ? ORDER BY id').all(last);
    if (!rows.length) return;
    try {
      await fs.promises.appendFile(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 });
      if (last >= 0) last = rows.at(-1).id;
    } catch (e) {
      last = null; // read again next time: part of a line may be there
      throw e;
    }
  };
  let before = Promise.resolve();
  return (row = null) => {
    const mine = before.then(() => write(row));
    before = mine.catch(() => {}); // the caller of that one is told; the next still goes
    return mine;
  };
}

export function createGate({ db, box, person, isOwner, secondStep, send = fetch, ship = null, still = null, before = null, now = Date.now, log = console }) {
  const older = !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'gated_about'").get();
  db.exec(GATED_SCHEMA);
  // record = what the outside record said when it was asked, seen = what it said when last read.
  for (const c of ['record', 'seen']) if (!db.prepare("SELECT 1 FROM pragma_table_info('gated_requests') WHERE name = ?").get(c)) db.exec(`ALTER TABLE gated_requests ADD COLUMN ${c} TEXT`);
  // What it comes to: { n, cur }, or null when the action has no amount.
  const amountOf = (r) => {
    const f = actionOf(r)?.amount;
    const { details } = JSON.parse(r.detail);
    return f && details[f] != null ? { n: Number(details[f]), cur: inPounds(details) ? '£' : currencyIn(details).toUpperCase() } : null;
  };
  const actionOf = (r) => JSON.parse(db.prepare('SELECT actions FROM gated_systems WHERE id = ?').get(r.system_id)?.actions || '{}')[r.action] || null;
  function keepAbout(r, a) {
    const { details } = JSON.parse(r.detail);
    // A page's own words change each time; the site is what it is about.
    const f = ['web', 'connect'].includes(r.kind) ? ['site'] : a?.about || Object.keys(details).filter((k) => typeof details[k] === 'string' && !CURRENCY.test(k));
    for (const k of f) if (details[k] != null) db.prepare('INSERT OR IGNORE INTO gated_about VALUES (?, ?)').run(r.id, plainName(details[k]));
  }
  if (older) db.transaction(() => db.prepare('SELECT * FROM gated_requests').all().forEach((r) => keepAbout(r, actionOf(r))))();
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
    db.prepare('UPDATE gated_requests SET status = ?, outcome = ?, answered_at = COALESCE(answered_at, ?) WHERE id = ?').run(status, outcome, now(), r.id);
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
  // A written permission from before there were choices (setChoice): no new ones, and those left run to their end.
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
  // ---- an owner's choice for a kind of action in a system: ask, ask above a limit, or go ahead and tell ----
  const openChoice = (systemId, kind) => db.prepare('SELECT * FROM gated_choices WHERE system_id = ? AND kind = ? AND ended_at IS NULL').get(systemId, kind);
  function setChoice(user, session, { system, kind, mode, eachPence = null, perDay = null }) {
    owner(user, session);
    const s = db.prepare('SELECT * FROM gated_systems WHERE name = ? AND off_at IS NULL').get(String(system));
    const acts = s && !builtIns.has(s.name) ? Object.values(JSON.parse(s.actions)).filter((a) => a.kind === kind) : [];
    if (!acts.length) throw refuse('Choose a system and one of its actions.', 400);
    if (!['ask', 'over', 'go'].includes(mode)) throw refuse('Choose one of the three.', 400);
    if (mode !== 'ask' && ALWAYS_ASK.includes(kind)) throw refuse(`${KINDS[kind]} always need a person’s yes.`, 400);
    if (mode === 'over' && !acts.some((a) => a.amount)) throw refuse('These have no amount to set a limit on. Choose one of the other two.', 400);
    if (mode === 'over' && !(Number.isSafeInteger(eachPence) && eachPence > 0)) throw refuse('Say the amount above which it asks.', 400);
    if (mode !== 'ask' && !(Number.isSafeInteger(perDay) && perDay > 0)) throw refuse('Say the most times a day.', 400);
    const was = openChoice(s.id, kind);
    // An older written permission for this kind would still let it through, so any choice ends those first.
    const old = db.prepare('SELECT id, action FROM gated_permits WHERE system_id = ? AND ended_at IS NULL').all(s.id).filter((p) => JSON.parse(s.actions)[p.action]?.kind === kind);
    if (mode === 'ask' && !was && !old.length) return;
    db.transaction(() => {
      for (const p of old) {
        db.prepare('UPDATE gated_permits SET ended_at = ? WHERE id = ?').run(now(), p.id);
        write({ event: 'permission ended', permit: p.id, system: s.name, action: p.action, kind, why: 'An owner chose for this kind of action', by: user.id, name: person(user) });
      }
      if (mode === 'ask' && !was) return;
      if (was) db.prepare('UPDATE gated_choices SET ended_at = ? WHERE id = ?').run(now(), was.id);
      const id = mode === 'ask' ? null : Number(db.prepare('INSERT INTO gated_choices (system_id, kind, mode, each_pence, per_day, version, made_by, made_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, kind, mode, mode === 'over' ? eachPence : null, perDay, s.version, user.id, now()).lastInsertRowid);
      // Who switched what off or back on, and when: the record has to be able to show it.
      write({ event: mode === 'ask' ? 'asking switched on' : 'asking switched off', system: s.name, kind, mode, eachPence: mode === 'over' ? eachPence : null, perDay: mode === 'ask' ? null : perDay, was: was ? { mode: was.mode, eachPence: was.each_pence, perDay: was.per_day } : { mode: 'ask' }, choice: id, by: user.id, name: person(user) });
    })();
  }
  const choices = () => db.prepare('SELECT c.*, s.name system FROM gated_choices c JOIN gated_systems s ON s.id = c.system_id WHERE c.ended_at IS NULL AND s.off_at IS NULL AND c.version = s.version').all();
  // The choice that lets this go ahead, or null. A system changed since the choice asks until it is chosen again.
  function choiceFor(r) {
    if (ALWAYS_ASK.includes(r.kind)) return null;
    const c = openChoice(r.system_id, r.kind);
    if (!c || c.version !== JSON.parse(r.detail).version) return null;
    if (c.mode === 'over' && !(r.pence != null && r.pence <= c.each_pence)) return null;
    // The same thing again within a day may be a slip, so a person looks. Next week's regular order isn't.
    const same = view(r).doneBefore;
    if (same && now() - same < 20 * 3_600_000) return null;
    if (db.prepare('SELECT COUNT(*) n FROM gated_choice_uses WHERE choice_id = ? AND at > ?').get(c.id, now() - 86_400_000).n + 1 > c.per_day) return null;
    return c;
  }
  // Written permissions from before never cover a payment: any that did ends here, and the record says so.
  for (const p of db.prepare('SELECT p.id, p.action, s.name, s.actions FROM gated_permits p JOIN gated_systems s ON s.id = p.system_id WHERE p.ended_at IS NULL').all()) {
    if (!ALWAYS_ASK.includes(JSON.parse(p.actions)[p.action]?.kind)) continue;
    db.prepare('UPDATE gated_permits SET ended_at = ? WHERE id = ?').run(now(), p.id);
    write({ event: 'permission ended', permit: p.id, system: p.name, action: p.action, why: 'Payments always ask', by: null, name: 'this server' });
  }
  function setApprover(user, session, userId, kind, maxPence) {
    owner(user, session);
    if (!KINDS[kind] || kind === 'connect') throw refuse('No such kind of action.', 400);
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
    if (r.kind === 'connect') return 'An owner can connect this. They’ve been asked.';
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
    const pence = a.amount && inPounds(d) ? toPence(d[a.amount]) : null;
    if (a.amount && pence == null && (inPounds(d) || d[a.amount] < 0)) throw refuse(`${a.amount} isn't an amount.`, 400);
    const detail = { system: s.name, version: s.version, action, label: a.label, details: d };
    const hash = sha(canonical({ task: taskId, ...detail }));
    const open = db.prepare("SELECT * FROM gated_requests WHERE task_id = ? AND hash = ? AND status = 'waiting'").get(taskId, hash);
    if (open) return view(open);
    const id = Number(db.prepare('INSERT INTO gated_requests (task_id, system_id, kind, action, detail, hash, pence, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(taskId, s.id, a.kind, action, canonical(detail), hash, pence, now()).lastInsertRowid);
    keepAbout(get(id), a);
    write({ event: 'asked', request: id, task: taskId, hash, ...detail });
    return view(get(id));
  }
  // ---- others like it ----
  const SAME = 'EXISTS (SELECT 1 FROM gated_about x JOIN gated_about y ON y.what = x.what WHERE x.request_id = @id AND y.request_id = q.id)';
  // The earlier one that keeps this one waiting for a person, or null: one like it that is waiting, was turned down or
  // was taken back. Without this, asking again a little under the limit would get past the person who was asked first.
  // Like it = the same kind, for the same order, supplier or customer. On the same task one that was turned down or taken
  // back counts whatever the new one names, and so does the same action when it names nothing.
  // Another kind for the same supplier, customer or order counts when both have an amount, so an order that was refused
  // doesn't come back as a stock change, and an email to them isn't held up. Payments always wait, so one only waiting
  // says nothing about the rest.
  // It lasts until a person says yes to a later one, for as much as they said yes to, however long that is.
  const covers = (yes, now) => !now || (!!yes && yes.cur === now.cur && yes.n >= now.n);
  function earlier(r) {
    const at = { id: r.id, kind: r.kind, task: r.task_id, system: r.system_id, action: r.action };
    const same = `(${SAME} OR (q.system_id = @system AND q.action = @action AND NOT EXISTS (SELECT 1 FROM gated_about WHERE request_id = @id)))`;
    const amount = amountOf(r);
    const other = (status, not = '') => (amount ? db.prepare(`SELECT q.*, 1 same FROM gated_requests q WHERE q.id <> @id AND q.kind <> @kind ${not} AND ${SAME} AND q.status IN (${status}) ORDER BY q.id DESC`).all({ id: r.id, kind: r.kind }).filter(amountOf) : []);
    const of = (what, status) => db.prepare(`SELECT q.*, ${same} same FROM gated_requests q WHERE q.id <> @id AND q.kind = @kind AND ${what} AND q.status IN (${status}) ORDER BY q.id DESC`).all(at);
    const open = of(same, "'waiting'")[0] || other("'waiting'", "AND q.kind <> 'payment'")[0];
    if (open) return open;
    const no = [...of(`(${same} OR q.task_id = @task)`, "'declined','replaced'"), ...other("'declined','replaced'")];
    if (!no.length) return null;
    const said = of(`(${same} OR q.task_id = @task)`, "'done','unknown','doing','failed'").filter((q) => q.answered_by && covers(amountOf(q), amount));
    return no.find((q) => !said.some((y) => (y.same || !q.same) && y.answered_at >= (q.answered_at ?? q.asked_at))) || null;
  }
  // For the approver only: what else went or is waiting to go to the same supplier, customer or order. Nothing is stopped by it.
  const dayOf = (ms) => localeDate(ms, 'en-CA', { timeZone: appClock.zone });
  function others(id, user) {
    const r = get(id);
    const past = earlier(r);
    const all = db.prepare(`SELECT q.* FROM gated_requests q WHERE q.id <> @id AND q.asked_at > @from AND ${SAME} ORDER BY q.asked_at DESC, q.id DESC`).all({ id: r.id, from: now() - 7 * 86_400_000 });
    const mine = all.filter((q) => mayKind(user, q.kind));
    const sum = (l) => ({ n: l.length, pence: l.reduce((n, q) => n + (q.pence ?? 0), 0) });
    const counts = mine.filter((q) => !['declined', 'replaced', 'failed'].includes(q.status));
    const brief = (q) => ({ id: q.id, label: JSON.parse(q.detail).label, pence: q.pence, cost: costOf(q), status: q.status, at: q.answered_at ?? q.asked_at, askedAt: q.asked_at });
    return { earlier: past ? brief(past) : null, list: mine.map(brief), unseen: mine.length < all.length, today: sum(counts.filter((q) => dayOf(q.asked_at) === dayOf(now()))), week: sum(counts) };
  }

  // ---- the outside record ----
  // What an owner listed from it, as it is now. Throws when the system gives no plain answer.
  async function read(r, a, wait) {
    const s = db.prepare('SELECT * FROM gated_systems WHERE id = ?').get(r.system_id);
    const res = await send(s.base_url + fill(a.check.path, JSON.parse(r.detail).details), { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(wait), headers: { accept: 'application/json', ...box.open(s.secret) } });
    if (res.status === 404 || res.status === 410) return canonical({ gone: true });
    if (res.status !== 200) throw new Error(`answered ${res.status}`);
    const j = JSON.parse(await res.text());
    const held = keys();
    return canonical({ facts: Object.fromEntries(Object.keys(a.check.show).map((f) => {
      const v = f.split('.').reduce((x, k) => (x && typeof x === 'object' && Object.hasOwn(x, k) ? x[k] : null), j);
      return [f, v == null || typeof v === 'number' ? v : hide(typeof v === 'object' ? canonical(v) : String(v), held)];
    })) });
  }
  function keepSeen(r, text) {
    const was = get(r.id).seen;
    if (was === text) return;
    db.prepare("UPDATE gated_requests SET record = COALESCE(record, ?), seen = ? WHERE id = ? AND status = 'waiting'").run(text, text, r.id);
    if (was) write({ event: 'record changed', request: r.id, task: r.task_id, system: JSON.parse(r.detail).system, was: JSON.parse(was), now: JSON.parse(text) });
  }
  // Read when it is asked and when its page opens. False when it couldn't be: a yes then waits until it can.
  async function look(id) {
    const r = get(id);
    const a = r?.status === 'waiting' ? actionOf(r) : null;
    if (!a?.check) return true;
    try {
      keepSeen(r, await read(r, a, 8_000));
      return true;
    } catch {
      return false;
    }
  }

  // Goes ahead only where an owner chose that, or under a written permission; otherwise it waits for a person.
  async function tryPermit(id) {
    const r = get(id);
    if (!r || r.status !== 'waiting') return null;
    const p = db.transaction(() => {
      // Nothing to pay often means a price is missing.
      if (amountOf(r)?.n === 0 || earlier(r)) return null;
      const chosen = choiceFor(r);
      const found = chosen || permitFor(r);
      if (!found || !db.prepare("UPDATE gated_requests SET status = 'doing', answered_at = ? WHERE id = ? AND status = 'waiting'").run(now(), r.id).changes) return null;
      // Counted before it is done, so one that fails or hangs still uses up the day's limit.
      if (chosen) db.prepare('INSERT INTO gated_choice_uses VALUES (?, ?, ?)').run(r.id, found.id, now());
      else db.prepare('INSERT INTO gated_permit_uses VALUES (?, ?, ?, ?)').run(r.id, found.id, now(), r.pence);
      return { ...found, chosen: !!chosen };
    })();
    if (!p) return null;
    write({ event: p.chosen ? 'went ahead without asking' : 'went ahead under a permission', request: r.id, task: r.task_id, hash: r.hash, ...(p.chosen ? { choice: p.id, setBy: p.made_by } : { permit: p.id }) });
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
  // What was shown must still be what would be done.
  function asSetUp(r) {
    const s = db.prepare('SELECT * FROM gated_systems WHERE id = ?').get(r.system_id);
    if (s && !s.off_at && s.version === JSON.parse(r.detail).version && sha(canonical({ task: r.task_id, ...JSON.parse(r.detail) })) === r.hash) return;
    finish(r, 'replaced', 'The system’s settings changed after this was asked.');
    throw refuse('This system’s settings changed since it was asked. The assistant has to ask again.', 409);
  }
  // Everything a yes is checked for, with nothing done yet.
  async function ready({ id, user, session, hash, seen }) {
    let r = answerable(id, user, session, hash);
    asSetUp(r);
    const no = still?.(r.task_id, JSON.parse(r.detail));
    if (no) {
      finish(r, 'replaced', no);
      throw refuse(no, 409);
    }
    const a = actionOf(r);
    if (a?.check) {
      const where = JSON.parse(r.detail).system;
      let text;
      try {
        text = await read(r, a, 30_000);
      } catch {
        throw refuse(`TechTeamUp couldn’t read this in ${where} just now, so nothing was done. Try again in a minute.`, 502);
      }
      keepSeen(r, text);
      if (sha(text) !== seen) throw refuse(`This changed in ${where} since you opened it, so nothing was done. Check it again.`, 409);
      // Reading takes a moment, so who may answer, and whether anyone has, is looked at again.
      r = answerable(id, user, session, hash);
      asSetUp(r);
    }
    return r;
  }
  // at: when they said it, for a yes that waited its few seconds for Undo.
  async function approve({ id, user, session, hash, seen, at = null }) {
    const r = await ready({ id, user, session, hash, seen });
    // Said first and once: a second tap, another device or a retry finds it taken.
    if (!db.prepare("UPDATE gated_requests SET status = 'doing', answered_by = ?, answered_at = ? WHERE id = ? AND status = 'waiting'").run(user.id, at ?? now(), r.id).changes) throw refuse('This was already answered.', 409);
    write({ event: 'approved', request: r.id, task: r.task_id, hash: r.hash, by: user.id, name: person(user) });
    return act(get(r.id));
  }
  // The one place anything is done, for a request already marked 'doing'.
  async function act(mine) {
    const r = mine;
    const s = db.prepare('SELECT * FROM gated_systems WHERE id = ?').get(r.system_id);
    const { details } = JSON.parse(r.detail);
    const a = JSON.parse(s.actions)[r.action];
    const no = before?.(r.task_id, { ...JSON.parse(r.detail), answeredBy: r.answered_by }, r.id);
    if (no) {
      finish(mine, 'failed', no);
      return view(get(r.id));
    }
    let res;
    try {
      res = await send(s.base_url + fill(a.path, details), {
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
  const costOf = (r) => { const a = amountOf(r); return a && a.cur !== '£' ? `${a.n} ${a.cur}` : null; };
  function view(r) {
    const a = actionOf(r);
    const same = db.prepare("SELECT id, answered_at FROM gated_requests WHERE id <> ? AND system_id = ? AND action = ? AND status IN ('done','unknown','doing') AND json_extract(detail, '$.details') = json_extract(?, '$.details') ORDER BY id DESC LIMIT 1").get(r.id, r.system_id, r.action, r.detail);
    return { id: r.id, taskId: r.task_id, kind: r.kind, hash: r.hash, pence: r.pence, cost: costOf(r), status: r.status, ...JSON.parse(r.detail), askedAt: r.asked_at, answeredBy: r.answered_by, answeredAt: r.answered_at, fields: a?.fields || {}, amountField: a?.amount || null, show: a?.check?.show || null, record: r.record ? JSON.parse(r.record) : null, now: r.seen ? JSON.parse(r.seen) : null, seen: r.seen ? sha(r.seen) : '', permit: r.answered_by ? null : (db.prepare('SELECT permit_id FROM gated_permit_uses WHERE request_id = ?').get(r.id)?.permit_id ?? null), choice: r.answered_by ? null : (db.prepare('SELECT choice_id FROM gated_choice_uses WHERE request_id = ?').get(r.id)?.choice_id ?? null), outcome: r.outcome, doneBefore: same?.answered_at || null };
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
  return { builtIn, look, others, setChoice, choices, mayKind, record: write, mayApprove, everyWaiting, systems, systemOff, approvers, permits, endPermit, tryPermit, recent, canAsk, saveSystem, setApprover, whyNot: (user, id) => whyNot(user, get(id)), request, withdraw, ready, approve, decline, waiting, view: (id) => view(get(id)), brokenAt, history: () => db.prepare('SELECT * FROM gated_log ORDER BY id').all() };
}
