// Who may have what (one agent for a whole team).
//
// The company's information is in kinds (sales orders, supplier invoices, days off). The kinds come from
// what the company has: its connected systems' record types and what its messages and files hold. None is
// named in this code. For each person and kind an owner confirms: all, some or none. "Some" says whose
// records (everyone's or their own) and which details are left out. AI only suggests that, from the
// person's job in a sentence; what stands is these rows, and every check below is code alone.
//
// Where several people read the same work, it carries only what every one of them may have.
import { audience as audienceOf, isOutside, isOwner, isPrivate, personReach, personSees, teamsOn } from './teams.js';

import { getTaskById } from './db.js';

export const LEVELS = ['all', 'some', 'none'];
export const WHOSE = ['everyone', 'own'];
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const now = () => Date.now();
const list = (v) => {
  try {
    const a = typeof v === 'string' ? JSON.parse(v || '[]') : v;
    return Array.isArray(a) ? a.map((x) => String(x).trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};
export const norm = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export const KNOWS_SCHEMA = `
CREATE TABLE IF NOT EXISTS info_kinds (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, about TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'said', open_all INTEGER NOT NULL DEFAULT 0, never INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS info_jobs (user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, job TEXT NOT NULL, at INTEGER NOT NULL);
-- on_at NULL: suggested, and in force for nobody until an owner confirms it.
CREATE TABLE IF NOT EXISTS info_access (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind_id INTEGER NOT NULL REFERENCES info_kinds(id) ON DELETE CASCADE, level TEXT NOT NULL CHECK (level IN ('all','some','none')), whose TEXT NOT NULL DEFAULT 'everyone', leaves TEXT NOT NULL DEFAULT '[]', saw TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL CHECK (state IN ('suggested','on')), by_id INTEGER, at INTEGER NOT NULL, PRIMARY KEY (user_id, kind_id, state));
-- One plain fact each. about_id: the person it is about. subject_ok: that person may be told it.
-- outside: from a message or page from outside, so it is what somebody said and not confirmed.
CREATE TABLE IF NOT EXISTS info_facts (id INTEGER PRIMARY KEY, kind_id INTEGER NOT NULL REFERENCES info_kinds(id) ON DELETE CASCADE, text TEXT NOT NULL, details TEXT NOT NULL DEFAULT '[]', about_id INTEGER, subject_ok INTEGER NOT NULL DEFAULT 0, said_by TEXT NOT NULL DEFAULT '', outside INTEGER NOT NULL DEFAULT 0, own_id INTEGER, task_id INTEGER, file_id TEXT, at INTEGER NOT NULL, said_id INTEGER, team_id INTEGER, apart INTEGER NOT NULL DEFAULT 0);
-- Opened to somebody by a person, whatever the task is about.
CREATE TABLE IF NOT EXISTS info_given (task_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (task_id, user_id));
CREATE INDEX IF NOT EXISTS info_facts_task ON info_facts(task_id);
CREATE TABLE IF NOT EXISTS info_files (file_id TEXT PRIMARY KEY, kinds TEXT NOT NULL, at INTEGER NOT NULL);
-- What the part with the full picture passed on for a task: slots, never free words (steer.js).
CREATE TABLE IF NOT EXISTS info_steers (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, slots TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
-- What a task asks about: [{ kind, details }]. Whoever may not have all of it doesn't see the task.
CREATE TABLE IF NOT EXISTS info_about (task_id INTEGER PRIMARY KEY, asks TEXT NOT NULL);
-- Said to one person until they press OK. Never holds what was left out.
CREATE TABLE IF NOT EXISTS info_told (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, text TEXT NOT NULL, href TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
-- How a connected system's answer is laid out, worked out once for each layout (records.js).
CREATE TABLE IF NOT EXISTS info_layouts (key TEXT PRIMARY KEY, tool TEXT NOT NULL, layout TEXT NOT NULL, at INTEGER NOT NULL);
-- Chats from before it was switched on: what the agent was told there was cut for nobody.
CREATE TABLE IF NOT EXISTS info_uncut (session_id TEXT PRIMARY KEY);
CREATE INDEX IF NOT EXISTS info_facts_kind ON info_facts(kind_id);
CREATE INDEX IF NOT EXISTS info_steers_task ON info_steers(task_id);
CREATE INDEX IF NOT EXISTS info_told_user ON info_told(user_id);
-- Somebody needs more, or their job has changed: waits for an owner (wants.js). kinds: what the suggestion touched.
CREATE TABLE IF NOT EXISTS info_wants (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, by_id INTEGER NOT NULL, task_id INTEGER, what TEXT NOT NULL, job TEXT NOT NULL DEFAULT '', kinds TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL, ended_at INTEGER, said TEXT NOT NULL DEFAULT '', answered_by INTEGER, gave TEXT NOT NULL DEFAULT '[]');
CREATE INDEX IF NOT EXISTS info_wants_open ON info_wants(user_id, ended_at);
CREATE TABLE IF NOT EXISTS info_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, by_id INTEGER, user_id INTEGER, what TEXT NOT NULL);
`;
// Somebody new, or whose standing has changed: sorted work is closed to them at once and looked at again on the next
// request (settle), so nobody sees any of it in between. Work they lead stays theirs.
const SHUT = (who) => `INSERT INTO info_hidden (task_id, user_id) SELECT a.task_id, ${who} FROM info_about a JOIN tasks t ON t.id = a.task_id WHERE t.owner_id IS NOT ${who} AND NOT EXISTS (SELECT 1 FROM info_hidden h WHERE h.task_id = a.task_id AND h.user_id = ${who});
  INSERT OR REPLACE INTO meta (key, value) SELECT 'knows_look', '1' WHERE EXISTS (SELECT 1 FROM info_about);`;
const TRIGGERS = [['new', 'INSERT ON users', 'NEW.id'], ['back', 'UPDATE OF deleted_at ON users', 'NEW.id'], ['stands', 'INSERT ON team_standing', 'NEW.user_id'], ['changed', 'UPDATE ON team_standing', 'NEW.user_id'], ['stood', 'DELETE ON team_standing', 'OLD.user_id']]
  .map(([n, on, who]) => `DROP TRIGGER IF EXISTS info_${n}; CREATE TRIGGER info_${n} AFTER ${on} BEGIN ${SHUT(who)} END;`).join('\n');
// Somebody has gone: their job, what they could have and their private notes go, and their name comes off the rest.
const GONE_ROWS = (who) => `DELETE FROM info_jobs WHERE user_id = ${who}; DELETE FROM info_access WHERE user_id = ${who}; DELETE FROM info_told WHERE user_id = ${who}; DELETE FROM info_wants WHERE user_id = ${who} OR by_id = ${who}; DELETE FROM info_given WHERE user_id = ${who}; DELETE FROM info_hidden WHERE user_id = ${who}; DELETE FROM info_log WHERE user_id = ${who}; UPDATE info_log SET by_id = NULL WHERE by_id = ${who}; DELETE FROM info_facts WHERE own_id = ${who}; UPDATE info_facts SET said_by = 'Somebody who has left', said_id = NULL WHERE said_id = ${who};`;
const LEAVES = `DROP TRIGGER IF EXISTS info_left; CREATE TRIGGER info_left AFTER UPDATE OF deleted_at ON users WHEN NEW.deleted_at IS NOT NULL BEGIN ${GONE_ROWS('NEW.id')} END;
DROP TRIGGER IF EXISTS info_gone; CREATE TRIGGER info_gone AFTER DELETE ON users BEGIN ${GONE_ROWS('OLD.id')} END;`;
export const setupKnows = (db) => { db.exec(KNOWS_SCHEMA); if (!db.prepare('PRAGMA table_info(info_facts)').all().some((c) => c.name === 'said_id')) db.exec('ALTER TABLE info_facts ADD COLUMN said_id INTEGER');
  for (const c of ['team_id INTEGER', 'apart INTEGER NOT NULL DEFAULT 0']) if (!db.prepare('PRAGMA table_info(info_facts)').all().some((x) => x.name === c.split(' ')[0])) db.exec(`ALTER TABLE info_facts ADD COLUMN ${c}`);
  db.exec(TRIGGERS); db.exec(LEAVES); };
export function settle(db) {
  if (db.prepare("SELECT value FROM meta WHERE key = 'knows_look'").get()?.value !== '1') return;
  db.transaction(() => { db.prepare("DELETE FROM meta WHERE key = 'knows_look'").run(); rehide(db); })();
}
export const knowsOn = (db) => teamsOn(db) && db.prepare("SELECT value FROM meta WHERE key = 'knows_on'").get()?.value === '1';
export const note = (db, by, uid, what) => db.prepare('INSERT INTO info_log (at, by_id, user_id, what) VALUES (?, ?, ?, ?)').run(now(), by ?? null, uid ?? null, what);

// Somebody here by their name, only when one person has it: two of the same name are nobody, never a guess.
export const personNamed = (db, name) => { const n = norm(name); const got = n ? db.prepare('SELECT id, name FROM users WHERE deleted_at IS NULL').all().filter((p) => norm(p.name) === n) : []; return got.length === 1 ? got[0].id : null; };

// --- Kinds ---
const kindRow = (k) => k && { ...k, details: list(k.details) };
// What somebody says in private has no kind of its own: a heading or a detail made from it would tell an owner about it.
export const OWN = 'Your private notes';
export const kinds = (db) => db.prepare("SELECT * FROM info_kinds WHERE source != 'own' ORDER BY name").all().map(kindRow);
const ownKind = (db) => {
  const get = () => kindRow(db.prepare("SELECT * FROM info_kinds WHERE source = 'own'").get());
  if (!get()) db.prepare("INSERT INTO info_kinds (name, source, at) VALUES (?, 'own', ?)").run(OWN, now());
  return get();
};
export const kindNamed = (db, name) => kinds(db).find((k) => norm(k.name) === norm(name)) || null;
// A kind met again gains the details it didn't have; nobody's access widens by that (see allowed()).
export function addKind(db, { name, about = '', details = [], source = 'said', openAll = false, never = false }) {
  const n = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!n) throw bad('A kind of information needs a name.');
  const shown = n.charAt(0).toUpperCase() + n.slice(1);
  const had = kindNamed(db, n);
  if (had) {
    const more = [...new Set([...had.details, ...list(details)])];
    if (more.length > had.details.length) db.prepare('UPDATE info_kinds SET details = ? WHERE id = ?').run(JSON.stringify(more), had.id);
    return kindNamed(db, n);
  }
  db.prepare('INSERT INTO info_kinds (name, about, details, source, open_all, never, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(shown, String(about).slice(0, 200), JSON.stringify(list(details)), source, openAll ? 1 : 0, never ? 1 : 0, now());
  return kindNamed(db, n);
}

// --- What one person may have of a kind, as confirmed ---
// { level, whose, leaves }. An owner has everything. Nothing confirmed: what is for the whole company, and
// their own records. Someone from outside the company has only what is confirmed for them.
export function accessTo(db, uid, kind) {
  if (kind.never) return { level: 'none', whose: 'everyone', leaves: [] };
  if (isOwner(db, uid)) return { level: 'all', whose: 'everyone', leaves: [] };
  const r = db.prepare("SELECT * FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'on'").get(uid, kind.id);
  // A detail the kind has gained since an owner confirmed this was never put to them, so it is left out too.
  if (r) { const saw = list(r.saw).map(norm); return { level: r.level, whose: r.whose, leaves: r.level === 'some' ? [...list(r.leaves), ...kind.details.filter((d) => !saw.includes(norm(d)))] : [] }; }
  if (kind.open_all && !isOutside(db, uid)) return { level: 'all', whose: 'everyone', leaves: [] };
  return { level: 'none', whose: 'everyone', leaves: [] };
}
const live = (db, uid) => !!db.prepare('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL').get(uid);

// Whether one person may have one fact or record: { ok, leaves } where leaves are the details to take out.
// x: { kind, details: the details it holds, aboutId, subjectOk, ownId }
export function allowed(db, uid, x) {
  const no = { ok: false, leaves: [] };
  if (!live(db, uid) || !x.kind || x.kind.never) return no;
  // Said in somebody's private work: theirs alone, owners included.
  if (x.ownId != null) return x.ownId === uid ? { ok: true, leaves: [] } : no;
  const a = accessTo(db, uid, x.kind);
  if (x.aboutId === uid && x.subjectOk) return { ok: true, leaves: a.level === 'some' ? a.leaves : [] };
  if (a.level === 'none') return no;
  if (a.level === 'all') return { ok: true, leaves: [] };
  if (a.whose === 'own' && x.aboutId !== uid) return no;
  if (a.whose === 'own' && !x.subjectOk) return no;
  return { ok: true, leaves: a.leaves };
}
// The same for everyone who reads the work: every one of them, and what any of them must not have goes.
export function allowedAll(db, uids, x) {
  if (!uids.length) return { ok: false, leaves: [] };
  const out = new Set();
  for (const u of uids) {
    const a = allowed(db, u, x);
    if (!a.ok) return { ok: false, leaves: [] };
    a.leaves.forEach((l) => out.add(l));
  }
  return { ok: true, leaves: [...out] };
}
const hits = (details, leaves) => leaves.some((l) => details.some((d) => norm(d) === norm(l)));

// Words can't have a detail cut out of them, so everybody has to have the kind and every detail the words hold.
export const mayHave = (db, uids, x) => { const a = allowedAll(db, uids, x); return a.ok && !hits(list(x.details), a.leaves); };

// --- Facts ---
const factKind = (db, f) => kindRow(db.prepare('SELECT * FROM info_kinds WHERE id = ?').get(f.kind_id));
const asX = (db, f, kind = factKind(db, f)) => ({ kind, details: list(f.details), aboutId: f.about_id, subjectOk: !!f.subject_ok, ownId: f.own_id });
// A fact is one sentence, so a detail can't be cut out of it: one that holds a left-out detail isn't given.
// Where it was said stays part of it: words from a closed workspace are for people who reach that workspace, and words
// from a private task others follow for those who see that task. It goes by where the task is now, so making it private or
// moving it moves what was learned from it. One said nowhere in particular (a connected system) has no place.
const taskNow = (db, id) => (id == null ? null : db.prepare('SELECT id, brand_id, deleted_at FROM tasks WHERE id = ?').get(id));
function reaches(db, uid, f, kept = new Map()) {
  const t = taskNow(db, f.task_id);
  if (t ? isPrivate(db, t.id) : f.apart) return t ? personSees(db, uid, t.id) : f.said_id === uid;
  const team = t ? t.brand_id : f.team_id;
  if (team == null) return true;
  if (!kept.has(uid)) kept.set(uid, personReach(db, uid));
  return kept.get(uid).has(team);
}
export function factFor(db, uids, f, kept = new Map()) {
  const x = asX(db, f);
  const a = allowedAll(db, uids, x);
  return a.ok && !hits(x.details, a.leaves) && (f.own_id != null || uids.every((u) => reaches(db, u, f, kept)));
}
export const facts = (db) => db.prepare('SELECT * FROM info_facts ORDER BY at DESC, id DESC').all();
export const factsFor = (db, uids) => { const kept = new Map(); return facts(db).filter((f) => factFor(db, uids, f, kept)); };
// What somebody can look over on their own page: what they may be told, and whatever they wrote or sent themselves.
export const factsListed = (db, uid) => { const kept = new Map(); return facts(db).filter((f) => f.said_id === uid || factFor(db, [uid], f, kept)); };
// Words from a request get their task once it has one.
export const factsOfTask = (db, ids, taskId) => { for (const id of ids || []) db.prepare('UPDATE info_facts SET task_id = ? WHERE id = ? AND task_id IS NULL').run(taskId, id); };
export const fullPicture = (db) => facts(db).filter((f) => f.own_id == null && !factKind(db, f).never && !(taskNow(db, f.task_id) ? isPrivate(db, f.task_id) : f.apart));
export function addFact(db, f) {
  const kind = f.ownId != null ? ownKind(db) : addKind(db, { name: f.kind, about: f.kindAbout, details: f.details, openAll: !!f.openAll });
  if (kind.never) return null;
  const text = String(f.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!text) return null;
  const same = db.prepare('SELECT id FROM info_facts WHERE kind_id = ? AND lower(text) = lower(?) AND own_id IS ? AND team_id IS ? AND apart = ? AND said_id IS ?').get(kind.id, text, f.ownId ?? null, f.teamId ?? null, f.apart ? 1 : 0, f.saidId ?? null); // each writer has their own, to remove
  if (same) return same.id;
  return db.prepare('INSERT INTO info_facts (kind_id, text, details, about_id, subject_ok, said_by, outside, own_id, task_id, file_id, at, said_id, team_id, apart) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(kind.id, text, JSON.stringify(list(f.details)), f.aboutId ?? null, f.subjectOk ? 1 : 0, String(f.saidBy || '').slice(0, 80), f.outside ? 1 : 0, f.ownId ?? null, f.taskId ?? null, f.fileId ?? null, now(), f.saidId ?? null, f.teamId ?? null, f.apart ? 1 : 0).lastInsertRowid;
}
const STOP = new Set('the a an of to in on for and or is are was were be do does did what when who which how much many our we i you it its this that with from at by can have has had there any all my me us as if not no so about tell show find list'.split(' '));
export const words = (s) => norm(s).split(' ').filter((w) => w && !STOP.has(w));
const stem = (w) => w.replace(/(ies)$/, 'y').replace(/(es|s)$/, '');
// Best matches first: words in common, a kind's name counting too.
export function findFacts(db, uids, q, limit = 20) {
  const ws = words(q).map(stem);
  return factsFor(db, uids)
    .map((f) => {
      const hay = new Set(words(`${f.text} ${factKind(db, f).name}`).map(stem));
      return { f, n: ws.filter((w) => hay.has(w)).length };
    })
    .filter((r) => r.n || !ws.length)
    .sort((a, b) => b.n - a.n || b.f.at - a.f.at)
    .slice(0, limit)
    .map((r) => r.f);
}
// uids: who will read it. A file's name can give away what was kept back from it ("warning.png"), so a file is named
// only when all of them may open it. null: the part with the full picture, which passes no words on.
export const sayFact = (db, f, uids = null) => {
  if (!f.outside) return f.text;
  const named = f.file_id == null || uids == null || (uids.length > 0 && uids.every((u) => mayFile(db, u, f.file_id)));
  const who = named ? f.said_by || 'Someone outside' : 'A file';
  return `${who.charAt(0).toUpperCase()}${who.slice(1)} said, not confirmed: ${f.text}`;
};

// --- Records from a connected system: { kind, about, fields: { name: value } } -> the same, with only what these people may have
export function trimRecord(db, uids, rec) {
  const kind = kindNamed(db, rec.kind);
  if (!kind) return null; // a record type nobody has decided on yet is an owner's alone
  const aboutId = personNamed(db, rec.about);
  const a = allowedAll(db, uids, { kind, details: Object.keys(rec.fields), aboutId, subjectOk: rec.told === true });
  if (!a.ok) return null;
  // A detail this kind isn't known to have was never put to the owner, so someone with "some" doesn't get it.
  const partial = uids.some((u) => !isOwner(db, u) && accessTo(db, u, kind).level === 'some' && aboutId !== u);
  const known = kind.details.map(norm);
  const fields = Object.fromEntries(Object.entries(rec.fields).filter(([k]) => !a.leaves.some((l) => norm(l) === norm(k)) && (!partial || known.includes(norm(k)))));
  return { kind: rec.kind, fields };
}

// --- Files: opened whole, so only by someone who may have all that is in it
// When it was last switched on (0: never).
export const sinceOf = (db) => Number(db.prepare("SELECT value FROM meta WHERE key = 'knows_since'").get()?.value || 0);
export function mayFile(db, uid, fileId) {
  const r = db.prepare('SELECT kinds FROM info_files WHERE file_id = ?').get(fileId);
  if (isOwner(db, uid) || db.prepare('SELECT uploaded_by FROM files WHERE id = ?').get(fileId)?.uploaded_by === uid) return true;
  const f = db.prepare('SELECT created_at, sent_with, task_id FROM files WHERE id = ?').get(fileId);
  // What the agent hands over was made from what everybody on the task may have.
  if (f?.sent_with === 'agent') return f.task_id != null && personSees(db, uid, f.task_id);
  // From before it was switched on: whoever could open it still can.
  if (!r && f && f.created_at < sinceOf(db)) return true;
  if (!r) return false; // not looked at yet, or it couldn't be read
  return JSON.parse(r.kinds).every((k) => {
    const kind = kindNamed(db, k.kind);
    const a = allowed(db, uid, { kind, details: list(k.details), aboutId: k.aboutId ?? null, subjectOk: !!k.subjectOk, ownId: null });
    return a.ok && !hits(list(k.details), a.leaves);
  });
}
// What a file holds, as what a task about it asks for. One that couldn't be read is its sender's and the owners'.
export const fileAsks = (db, fileId) => { const r = db.prepare('SELECT kinds FROM info_files WHERE file_id = ?').get(fileId); return r ? JSON.parse(r.kinds).map((k) => ({ kind: k.kind, details: list(k.details) })) : [{ kind: '', details: [], own: true }]; };
export const setFile = (db, fileId, held) => db.prepare('INSERT OR REPLACE INTO info_files (file_id, kinds, at) VALUES (?, ?, ?)').run(fileId, JSON.stringify(held), now());

// --- Suggested, then confirmed by an owner ---
export const jobOf = (db, uid) => db.prepare('SELECT job FROM info_jobs WHERE user_id = ?').get(uid)?.job || '';
const mustOwn = (db, by) => { if (!isOwner(db, by)) throw bad('Only a company owner can decide who may have what.', 403); };
// A new job: what was confirmed for the old one stops at once, as it was given for work they no longer do.
export function setJob(db, by, uid, job) {
  mustOwn(db, by);
  const j = String(job || '').replace(/\s+/g, ' ').trim();
  if (!j) throw bad('Say what they do, in a sentence.');
  const had = jobOf(db, uid);
  db.transaction(() => {
    db.prepare('INSERT INTO info_jobs (user_id, job, at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET job = excluded.job, at = excluded.at').run(uid, j.slice(0, 500), now());
    if (had && norm(had) !== norm(j)) db.prepare("DELETE FROM info_access WHERE user_id = ? AND state = 'on'").run(uid);
    rehide(db);
    note(db, by, uid, had ? `changed their job to "${j}"` : `set their job: "${j}"`);
  })();
}
export function suggest(db, uid, rows, only = null) {
  db.transaction(() => {
    if (only) for (const k of only) db.prepare("DELETE FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'suggested'").run(uid, k.id);
    else db.prepare("DELETE FROM info_access WHERE user_id = ? AND state = 'suggested'").run(uid);
    for (const r of rows) {
      const kind = kindNamed(db, r.kind);
      if (!kind || kind.never || !LEVELS.includes(r.level)) continue;
      // Only details this kind has: a made-up one would leave nothing out while saying it did.
      const leaves = list(r.leaves).map((l) => kind.details.find((d) => norm(d) === norm(l)));
      if (r.level === 'some' && leaves.includes(undefined)) r.level = 'none';
      const whose = WHOSE.includes(r.whose) ? r.whose : 'everyone';
      const level = r.level === 'some' && !leaves.length && whose === 'everyone' ? 'all' : r.level;
      db.prepare("INSERT INTO info_access (user_id, kind_id, level, whose, leaves, saw, state, at) VALUES (?, ?, ?, ?, ?, ?, 'suggested', ?)").run(uid, kind.id, level, level === 'some' ? whose : 'everyone', JSON.stringify(level === 'some' ? leaves.filter(Boolean) : []), JSON.stringify(kind.details), now());
    }
  })();
}
export const rowsOf = (db, uid, state) => db.prepare('SELECT a.*, k.name, k.about, k.open_all FROM info_access a JOIN info_kinds k ON k.id = a.kind_id WHERE a.user_id = ? AND a.state = ? ORDER BY k.name').all(uid, state).map((r) => ({ ...r, leaves: list(r.leaves) }));
// seen: the hash of what the owner was looking at, so what they confirm is what they read.
export const stamp = (rows) => rows.map((r) => `${r.kind_id}:${r.level}:${r.whose}:${r.leaves.join(',')}${r.level === 'some' ? `:${list(r.saw).map(norm).sort().join(',')}` : ''}`).join('|');
// Details they would have now and didn't before, for somebody who has part of a kind.
export const gains = (r, was) => (r.level !== 'some' || was?.level !== 'some' ? [] : list(r.saw).filter((d) => !list(was.saw).some((y) => norm(y) === norm(d)) && !r.leaves.some((y) => norm(y) === norm(d))));
export const sayNew = (r, was) => { const g = gains(r, was); return `${sayLevel(r)}${g.length ? `, now with ${g.length > 1 ? `${g.slice(0, -1).join(', ')} and ${g.at(-1)}` : g[0]}` : ''}`; };
export function confirm(db, by, uid, seen) {
  mustOwn(db, by);
  const rows = rowsOf(db, uid, 'suggested');
  if (!rows.length) throw bad('There is nothing to confirm.');
  if (seen !== stamp(rows)) throw bad('This changed while you were reading it. Have another look, then confirm.', 409);
  db.transaction(() => {
    for (const r of rows) {
      db.prepare("DELETE FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'on'").run(uid, r.kind_id);
      db.prepare("UPDATE info_access SET state = 'on', by_id = ?, at = ? WHERE user_id = ? AND kind_id = ? AND state = 'suggested'").run(by, now(), uid, r.kind_id);
    }
    rehide(db);
    note(db, by, uid, `confirmed what they can have: ${rows.map((r) => `${r.name} ${sayLevel(r)}`).join('; ')}`);
  })();
}
export function sayLevel(r) {
  if (r.level !== 'some') return r.level === 'all' ? 'all of it' : 'nothing';
  const l = (w) => (r.leaves.length > 1 ? `${r.leaves.slice(0, -1).join(', ')} ${w} ${r.leaves.at(-1)}` : r.leaves.join(''));
  if (r.whose === 'own') return r.leaves.length ? `only their own, without the ${l('or')}` : 'only their own';
  return `everything except ${l('and')}`;
}

// --- Who reads a piece of work ---
export const readersOfTask = (db, taskId) => audienceOf(db, taskId);
export const alone = (db, taskId) => readersOfTask(db, taskId).length === 1;
export const privateWork = (db, taskId) => isPrivate(db, taskId) && alone(db, taskId);
// Everyone who would read shared work in a workspace: its people, owners, and whoever it is open to or shared with.
export const readersIn = (db, teamId) => db.prepare('SELECT id FROM users WHERE deleted_at IS NULL').all().map((r) => r.id).filter((u) => personReach(db, u).has(Number(teamId)));

// --- What a task is about, and so who sees it
// asks: [{ kind, details }] as sorted. Only what its own person may have counts, as they get no more than that.
export function askedOf(db, uid, asks) {
  const out = [];
  for (const a of asks) {
    const kind = kindNamed(db, a?.kind);
    if (!kind || kind.never) continue;
    const mine = accessTo(db, uid, kind);
    // Their own payslip or holiday: nobody else's business, whoever may have the kind.
    if (mine.level === 'none') { if (a.own) out.push({ kind: kind.name, details: [], own: true }); continue; }
    out.push({ kind: kind.name, details: list(a.details).filter((d) => kind.details.some((k) => norm(k) === norm(d)) && !hits([d], mine.leaves)), own: mine.whose === 'own' && mine.level === 'some' });
  }
  return out;
}
// Someone from outside sees only work about something they were given.
export const covers = (db, uid, asked) => !(isOutside(db, uid) && !asked.length) && asked.every((a) => {
  const kind = kindNamed(db, a.kind);
  if (isOwner(db, uid)) return true;
  if (a.own || !kind) return false;
  const r = accessTo(db, uid, kind);
  return r.level === 'all' || (r.level === 'some' && r.whose !== 'own' && !hits(a.details, r.leaves));
});
export function setAbout(db, taskId, asked) {
  db.prepare('INSERT INTO info_about (task_id, asks) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET asks = excluded.asks').run(taskId, JSON.stringify(asked));
  hideFor(db, taskId, asked);
}
const given = (db, taskId, uid) => !!db.prepare('SELECT 1 FROM info_given WHERE task_id = ? AND user_id = ?').get(taskId, uid);
// A person put them on the task (its lead, worker or a watcher), so it opens to them, and stays open. New answers there
// are then cut to what they may have as well.
export function give(db, taskId, uid) {
  if (uid == null || !(knowsOn(db) || sinceOf(db))) return;
  db.prepare('INSERT OR IGNORE INTO info_given (task_id, user_id) VALUES (?, ?)').run(taskId, uid);
  db.prepare('DELETE FROM info_hidden WHERE task_id = ? AND user_id = ?').run(taskId, uid);
}
function hideFor(db, taskId, asked) {
  const t = getTaskById(db, taskId);
  if (!t) return;
  const lead = t.owner_id ?? db.prepare('SELECT owner_user_id AS id FROM accounts WHERE id = 1').get()?.id;
  db.prepare('DELETE FROM info_hidden WHERE task_id = ?').run(taskId);
  for (const { id } of db.prepare('SELECT id FROM users WHERE deleted_at IS NULL').all()) if (id !== lead && !given(db, taskId, id) && !covers(db, id, asked)) db.prepare('INSERT INTO info_hidden (task_id, user_id) VALUES (?, ?)').run(taskId, id);
}
// After anybody's access changes, every task is looked at again: a new job opens and closes work at once.
export const rehide = (db) => db.transaction(() => { for (const r of db.prepare('SELECT * FROM info_about').all()) hideFor(db, r.task_id, JSON.parse(r.asks)); })();
export const aboutOf = (db, taskId) => JSON.parse(db.prepare('SELECT asks FROM info_about WHERE task_id = ?').get(taskId)?.asks || '[]');

// --- Taking something out for good: the fact, wherever it was kept. Returns how many went.
export function removeFacts(db, by, ids) {
  const some = JSON.stringify(ids);
  const n = db.prepare('DELETE FROM info_facts WHERE id IN (SELECT value FROM json_each(?))').run(some).changes;
  note(db, by, null, `removed ${n} thing${n === 1 ? '' : 's'} from what the company knows`);
  return n;
}
export const taskOf = (db, id) => getTaskById(db, id);

// Everywhere the app keeps words about a task, as cells that can be read and changed: its request, brief,
// summary, messages, turns, and the ask it came from. Search follows from these.
export const GONE = '[removed]';
const q = (n) => `"${n}"`;
export function cellsOf(db, taskId) {
  const t = getTaskById(db, taskId);
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) {
    if (/^(search_docs|tasks_text|tasks_words|info_|sessions$)/.test(name)) continue;
    const cols = db.prepare(`PRAGMA table_info(${q(name)})`).all();
    const link = name === 'tasks' ? ['id', taskId] : cols.some((c) => c.name === 'task_id') ? ['task_id', taskId] : name === 'asks' ? ['filed_ref', t.ref] : null;
    if (!link) continue;
    const text = cols.filter((c) => /TEXT/i.test(c.type) && !/(_id|_key|^id|^ref|^status|^kind|run_agent)$/.test(c.name)).map((c) => c.name);
    if (!text.length) continue;
    for (const r of db.prepare(`SELECT rowid AS __r, ${text.map(q).join(', ')} FROM ${q(name)} WHERE ${q(link[0])} = ?`).all(link[1])) for (const c of text) if (typeof r[c] === 'string' && r[c].length > 5) out.push({ table: name, row: r.__r, col: c, text: r[c] });
  }
  return out;
}
// The words without these, or null when none of them is there as written (spaces and line breaks aside) or taking them
// out would break something kept as JSON. A value with no space in it is a setting, not something said.
export function without(text, cuts) {
  if (!/\s/.test(text.trim())) return null;
  let out = text;
  for (const c of cuts.map((x) => String(x).trim()).filter((x) => x.length > 3)) out = out.replace(new RegExp(c.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'g'), GONE);
  if (out === text) return null;
  if (/^\s*[[{]/.test(text)) { try { JSON.parse(text); } catch { return out; } try { JSON.parse(out); } catch { return null; } }
  return out;
}
// The tasks with any of these words in anything kept about them.
export function tasksSaying(db, near) {
  const like = near.slice().sort((a, b) => b.length - a.length).slice(0, 6).map((w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const out = new Set();
  if (!like.length) return [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all()) {
    if (/^(search_docs|tasks_text|tasks_words|info_|sessions$)/.test(name)) continue;
    const cols = db.prepare(`PRAGMA table_info(${q(name)})`).all();
    const id = name === 'tasks' ? 'id' : cols.some((c) => c.name === 'task_id') ? 'task_id' : name === 'asks' ? "(SELECT t.id FROM tasks t WHERE t.ref = asks.filed_ref)" : null;
    const text = cols.filter((c) => /TEXT/i.test(c.type)).map((c) => c.name);
    if (!id || !text.length) continue;
    const any = text.flatMap((c) => like.map(() => `${q(c)} LIKE ? ESCAPE '\\'`)).join(' OR ');
    for (const r of db.prepare(`SELECT DISTINCT ${id} AS id FROM ${q(name)} WHERE ${any}`).all(...text.flatMap(() => like))) if (r.id != null) out.add(r.id);
  }
  return [...out].filter((id) => db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(id));
}
export const putCell = (db, c, text) => db.prepare(`UPDATE ${q(c.table)} SET ${q(c.col)} = ? WHERE rowid = ?`).run(text, c.row);

export const HEALTH_LEFT = 'Health details aren’t kept here, so that part wasn’t saved or passed on. If somebody needs to know it, tell them another way.';
export const tell = (db, uid, text, href = '') => db.prepare('INSERT INTO info_told (user_id, text, href, at) VALUES (?, ?, ?, ?)').run(uid, text, href, now());
export const tellOnce = (db, uid, text, href = '') => { if (!db.prepare('SELECT 1 FROM info_told WHERE user_id = ? AND text = ?').get(uid, text)) tell(db, uid, text, href); };
export const toldTo = (db, uid) => db.prepare('SELECT id, text, href FROM info_told WHERE user_id = ? ORDER BY id').all(uid);
export const read = (db, uid, id) => db.prepare('DELETE FROM info_told WHERE id = ? AND user_id = ?').run(id, uid);
export const owners = (db) => db.prepare('SELECT id FROM users WHERE deleted_at IS NULL').all().map((r) => r.id).filter((u) => isOwner(db, u));
// Kinds nobody has decided on for this person, and those that have gained a detail since somebody did.
export const undecided = (db, uid) => kinds(db).filter((k) => {
  if (k.never || k.open_all || db.prepare("SELECT 1 FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'suggested'").get(uid, k.id)) return false;
  const r = db.prepare("SELECT level, saw FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'on'").get(uid, k.id);
  return !r || (r.level === 'some' && k.details.some((d) => !list(r.saw).map(norm).includes(norm(d))));
});
export const forgetChat = (db, session) => db.prepare('INSERT OR REPLACE INTO memory_forget (session_id, agent_id, created_at) SELECT ?, id, ? FROM agents').run(session, now());
// A task the agent starts from work some people don't see is about the same, so the same people don't see it.
export function sameAbout(db, from, to) {
  const asks = db.prepare('SELECT asks FROM info_about WHERE task_id = ?').get(from)?.asks;
  if (asks) setAbout(db, to, JSON.parse(asks));
}
// Taken off everybody's list, a kind is nobody's until an owner says who gets it, so each person's part is asked for next.
export function setOpen(db, by, open, close) {
  mustOwn(db, by);
  const done = [];
  db.transaction(() => {
    for (const [names, v] of [[open, 1], [close, 0]]) for (const name of names) { const k = kindNamed(db, name); if (k && !k.never && k.open_all !== v) { db.prepare('UPDATE info_kinds SET open_all = ? WHERE id = ?').run(v, k.id); done.push(`${k.name} ${v ? 'is for everyone now' : 'isn’t for everyone now'}`); } }
    if (done.length) { rehide(db); note(db, by, null, done.join('; ')); }
  })();
  return done;
}
// Whether nobody but its lead has written on a task or been asked to follow it.
// Work from before it was switched on was everybody's already, so it never closes to them: answers there are cut instead.
export const onlyLead = (db, taskId, uid) => Number(db.prepare('SELECT created_at FROM tasks WHERE id = ?').get(taskId)?.created_at || 0) >= sinceOf(db) && !db.prepare('SELECT 1 FROM task_messages WHERE task_id = ? AND user_id IS NOT NULL AND user_id != ?').get(taskId, uid) && !db.prepare('SELECT 1 FROM task_watchers WHERE task_id = ? AND user_id != ?').get(taskId, uid);
export const readHref = (db, uid, href) => db.prepare('DELETE FROM info_told WHERE user_id = ? AND href = ?').run(uid, href);
// A file with something in it that is never kept (health details, unless an owner says so): no assistant opens it.
// Files of theirs (an owner: anybody's) no assistant opens, for the page where they can be removed.
export const sickFiles = (db, uid) => db.prepare("SELECT f.id, f.name, f.uploaded_by, f.created_at FROM files f JOIN info_files i ON i.file_id = f.id WHERE f.source = 'upload' ORDER BY f.created_at DESC").all().filter((f) => (isOwner(db, uid) || f.uploaded_by === uid) && sickFile(db, f.id));
export const dropFileFacts = (db, fileId) => { db.prepare('DELETE FROM info_facts WHERE file_id = ?').run(fileId); db.prepare('DELETE FROM info_files WHERE file_id = ?').run(fileId); };
export const sickFile = (db, fileId) => { const r = db.prepare('SELECT kinds FROM info_files WHERE file_id = ?').get(fileId); return !!r && JSON.parse(r.kinds).some((k) => kindNamed(db, k.kind)?.never); };
