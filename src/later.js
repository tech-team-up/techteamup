// Send later: the owner writes a message now (in the Ask box or a task's message box)
// and picks when it goes, UK time. It is held here, in the database, so it survives restarts and
// releases, and at that moment it is sent exactly as if typed then: an ask starts its intake (a
// task is made then), a task message goes to the task.
// Until then it shows where it was written and can be changed, sent now or cancelled.
import crypto from 'node:crypto';
import { getTask, getTaskById } from './db.js';
import { accountOwnerId, canSee, isAdmin, mayUseAgent, ownerIdOf, person, workerOf } from './people.js';
import { parseUntil, ukWhen } from './pause.js';
import { askPlace } from './teams.js';
import { ukParts } from './snooze.js';
import { appClock } from './clock.js';
import { cardKey } from './cards.js';
import { noTask } from './unknownref.js';

const DAY = 86400_000;
const AGAIN = 60_000;
// The soonest a message can be held for: anything sooner is just sending it.
export const MIN_AHEAD = 1;
// A fired ask stays listed (on any device) until its outcome has been seen, for this long.
const SHOW_FIRED = 3 * DAY;

const pad = (n) => String(n).padStart(2, '0');
// The value a date-time picker shows for a time (UK wall clock).
export const ukLocalValue = (ms) => {
  const p = ukParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
};

// When a held message goes: a quick choice (hour, tomorrow, monday), a picker value (UK time),
// an ISO time with a timezone or ms. Must be in the future.
export function sendAt(v, nowMs = Date.now()) {
  if (v == null || v === '') throw Object.assign(new Error('Pick when to send it.'), { status: 400 });
  let at;
  try {
    at = parseUntil(v, nowMs);
  } catch {
    throw Object.assign(new Error('Pick a date and time to send it.'), { status: 400 });
  }
  if (at < nowMs + MIN_AHEAD) throw Object.assign(new Error('That time has passed. Pick a later one, or just send it now.'), { status: 400 });
  const local = String(v).match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  if (local && (ukLocalValue(at) !== v || ukLocalValue(at - 3600_000) === v || ukLocalValue(at + 3600_000) === v)) {
    throw Object.assign(new Error(`That ${appClock.label} time is skipped or repeated when the clocks change. Pick another time.`), { status: 400 });
  }
  if (!Number.isFinite(at)) throw Object.assign(new Error('Pick a date and time to send it.'), { status: 400 });
  return at;
}

export function setupLater(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS later (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    task_id INTEGER,
    text TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '[]',
    due_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    fired_at INTEGER,
    ask_id TEXT,
    error TEXT,
    seen INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS later_due ON later(status, due_at);`);
  // Who wrote it (null: the account's owner), and with teams on the team it is for.
  // waits: it couldn't be checked while the agent was away (knowsrun.js), so it is tried again each minute. 1: sent just
  // then, and it keeps the id it was sent with. 2: one held for a time.
  // card: what was up on the task when it was written (cards.js), so it never answers a question asked since.
  for (const [c, def] of [['user_id', 'INTEGER'], ['team_id', 'INTEGER'], ['own', 'INTEGER'], ['card', 'TEXT'], ['waits', 'INTEGER']]) if (!db.prepare("SELECT 1 FROM pragma_table_info('later') WHERE name = ?").get(c)) db.exec(`ALTER TABLE later ADD COLUMN ${c} ${def}`);
}

export function createLater({ db, ask = null, tasks = null, attachments = async () => null, claim = () => {}, discard = () => {}, onChange = () => {}, log = console, everyMs = 15_000 }) {
  setupLater(db);
  const row = (id) => db.prepare('SELECT * FROM later WHERE id = ?').get(String(id));
  const filesOf = (r) => {
    try {
      return JSON.parse(r.files || '[]');
    } catch {
      return [];
    }
  };
  const changed = (r) => onChange(r.kind, r.task_id);
  // Only its writer's (who: { id, account }; one from before writers were kept is the account owner's).
  const theirs = (r, who) => !who || (r.user_id ?? who.account) === who.id;
  // What a page shows for one: the words, when it goes, and what came of it once sent.
  const view = (r, nowMs = Date.now()) => {
    const out = { id: r.id, kind: r.kind, text: r.text, files: filesOf(r).map((f) => ({ id: f.id, name: f.name, kind: f.kind })), due_at: r.due_at, when: ukWhen(r.due_at, nowMs), at: ukLocalValue(r.due_at), status: r.status };
    if (r.kind === 'message') out.ref = getTaskById(db, r.task_id)?.ref || null;
    if (r.ask_id) out.ask_id = r.ask_id;
    if (r.waits) out.waits = true;
    if (r.error) out.error = r.error;
    return out;
  };

  function add({ kind = 'ask', ref = null, text = '', files = [], at, userId = null, place = null, nowMs = Date.now(), waits = false, id = crypto.randomUUID(), card = null }) {
    if (!['ask', 'message'].includes(kind)) throw Object.assign(new Error('kind must be ask or message.'), { status: 400 });
    const body = String(text || '').trim();
    const list = (Array.isArray(files) ? files : []).filter((f) => f && typeof f.id === 'string').slice(0, 20).map((f) => ({ id: f.id, name: String(f.name || 'file').slice(0, 200), kind: String(f.kind || 'file').slice(0, 20) }));
    if (!body && !list.length) throw Object.assign(new Error('Write the message first.'), { status: 400 });
    let taskId = null;
    if (kind === 'message') {
      const t = getTask(db, ref);
      if (!t) throw noTask(ref, { status: 404 });
      taskId = t.id;
      card ??= cardKey(t);
    }
    if (row(id)) { // the same send again, or by chance somebody else's number
      const r = row(id);
      if (waits && r.waits === 1 && r.kind === kind && r.task_id === taskId && r.user_id === userId) return view(r, nowMs);
      id = crypto.randomUUID();
    }
    const due = waits ? nowMs + AGAIN : sendAt(at, nowMs);
    db.prepare('INSERT INTO later (id, kind, task_id, text, files, due_at, created_at, user_id, team_id, own, card, waits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, kind, taskId, body, JSON.stringify(list), due, nowMs, userId, place?.team ?? null, place?.own == null ? null : place.own ? 1 : 0, card, waits ? 1 : 0);
    const r = row(id);
    log.log?.(`send later: ${kind}${ref ? ` ${ref}` : ''} held until ${new Date(due).toISOString()}`);
    changed(r);
    return view(r, nowMs);
  }

  // Still held: the owner can change it, send it now or cancel it.
  const held = (id) => {
    const r = row(id);
    if (!r) throw Object.assign(new Error('Not found.'), { status: 404 });
    if (r.status !== 'pending') throw Object.assign(new Error('It has already been sent.'), { status: 409, sent: true });
    return r;
  };

  function edit(id, { text, at } = {}, nowMs = Date.now()) {
    const r = held(id);
    const body = text == null ? r.text : String(text).trim();
    if (!body && !filesOf(r).length) throw Object.assign(new Error('Write the message first, or cancel it.'), { status: 400 });
    const due = r.waits ? nowMs : at == null || at === '' ? r.due_at : sendAt(at, nowMs);
    const n = db.prepare("UPDATE later SET text = ?, due_at = ? WHERE id = ? AND status = 'pending'").run(body, due, r.id).changes;
    if (!n) throw Object.assign(new Error('It has already been sent.'), { status: 409, sent: true });
    changed(r);
    return view(row(id), nowMs);
  }

  function cancel(id) {
    const r = held(id);
    const n = db.prepare("UPDATE later SET status = 'cancelled', seen = 1 WHERE id = ? AND status = 'pending'").run(r.id).changes;
    if (!n) throw Object.assign(new Error('It has already been sent.'), { status: 409, sent: true });
    // Its files were never sent anywhere: they go with it.
    for (const f of filesOf(r)) discard(f.id);
    changed(r);
    return view(row(id));
  }

  // Send one: claimed first (pending -> sending), so two passes never send it twice.
  async function fire(r, nowMs = Date.now()) {
    if (!db.prepare("UPDATE later SET status = 'sending', fired_at = ? WHERE id = ? AND status = 'pending'").run(nowMs, r.id).changes) return false;
    return deliver(row(r.id)); // as it reads now: it may have been changed since the list was made
  }

  async function deliver(r) {
    const ids = filesOf(r).map((f) => f.id);
    try {
      if (r.kind === 'ask') {
        if (!ask) throw new Error('The Ask box is not available.');
        // Its writer still has a login and may still start work in the team they chose.
        if (r.user_id != null && !person(db, r.user_id)) throw new Error('whoever wrote it no longer has a login.');
        if (r.user_id != null && r.team_id != null) askPlace(db, r.user_id, { team: r.team_id, own: !!r.own });
        // The ask's id comes from this one, so a restart mid-send finds it rather than asking twice.
        // One that waited keeps the id it was first sent with, so the two are never both taken.
        const askId = r.waits === 1 ? r.id : `later-${r.id}`;
        await (ask.begin || ask.start)(r.text, { files: ids, id: askId, userId: r.user_id ?? null, team: r.team_id ?? null, own: r.own == null ? null : !!r.own });
        db.prepare("UPDATE later SET status = 'sent', ask_id = ? WHERE id = ?").run(askId, r.id);
      } else {
        const t = getTaskById(db, r.task_id);
        if (!t) throw new Error('Its task no longer exists.');
        if (!tasks) throw new Error('Tasks are not available.');
        // Whoever wrote it is who says it, with the access they have now: never the task's owner's words
        // because someone else held them back, and nothing from someone who can't see the task any more.
        const by = r.user_id == null ? null : person(db, r.user_id);
        const w = workerOf(db, t);
        if (r.user_id != null && (!by || !canSee(db, by, t) || (w.type === 'agent' && !mayUseAgent(db, by, w.id)))) throw new Error('whoever wrote it no longer has access to this task.');
        claim(ids, t.id);
        // Sent as the owner's own message at this moment (a held message carries the files it was written with).
        await tasks.message(t.ref, r.text, { files: ids.length ? await attachments(ids) : null, receipt: r.waits === 1 ? r.id : `later-${r.id}`, byHand: false, card: r.card, user: by, bystander: !!by && !isAdmin(by) && ownerIdOf(db, t) !== by.id });
        db.prepare("UPDATE later SET status = 'sent', seen = 1 WHERE id = ?").run(r.id);
      }
      log.log?.(`send later: sent ${r.kind} ${r.id}`);
    } catch (e) {
      // Nobody there to check it: it stays its writer's, and goes by itself when the agent is back.
      if (e.away) {
        db.prepare("UPDATE later SET status = 'pending', waits = CASE waits WHEN 1 THEN 1 ELSE 2 END, due_at = ? WHERE id = ?").run(Date.now() + AGAIN, r.id);
        changed(r);
        return true;
      }
      log.error(`send later ${r.id}: ${e.message}`);
      db.prepare("UPDATE later SET status = 'failed', error = ? WHERE id = ?").run(`Could not send it: ${e.message}`, r.id);
    }
    changed(r);
    return true;
  }

  async function sendNow(id) {
    const r = held(id);
    await fire(r);
    return view(row(id));
  }

  // Everything due goes, oldest first (at start-up, any that fell due while the app was down).
  let ticking = null;
  async function tick(nowMs = Date.now()) {
    if (ticking) return ticking;
    ticking = (async () => {
      let n = 0;
      for (const r of db.prepare("SELECT * FROM later WHERE status = 'pending' AND due_at <= ? ORDER BY due_at, created_at").all(nowMs)) if (await fire(r, nowMs)) n++;
      return n;
    })().finally(() => (ticking = null));
    return ticking;
  }

  // Start-up: one left half-sent by a restart is finished. An ask is found by its id (never asked
  // twice); task messages use a receipt committed atomically with their queue/question answer.
  async function recover() {
    const rows = db.prepare("SELECT * FROM later WHERE status = 'sending'").all();
    for (const r of rows) await deliver(r);
    return rows.length;
  }

  let timer = null;
  return {
    add,
    edit,
    cancel,
    sendNow,
    tick,
    recover,
    view,
    // What waits under the id it was sent with: that person's, for that task (null: the Ask box).
    waiting: (id, userId, taskId = null) => { const r = id && row(id); return r && r.waits === 1 && r.user_id === userId && r.task_id === taskId ? view(r) : null; },
    get: (id) => (row(id) ? view(row(id)) : null),
    writer: (id) => row(id)?.user_id ?? accountOwnerId(db),
    // The Ask box's list: held asks, then sent ones whose outcome hasn't been seen yet.
    asks(nowMs = Date.now(), who = null) {
      return db
        .prepare("SELECT * FROM later WHERE kind = 'ask' AND (status IN ('pending', 'sending') OR (status IN ('sent', 'failed') AND seen = 0 AND COALESCE(fired_at, due_at) > ?)) ORDER BY due_at, created_at")
        .all(nowMs - SHOW_FIRED)
        .filter((r) => theirs(r, who))
        .map((r) => view(r, nowMs));
    },
    // A task's held messages, soonest first: only theirs, as nobody else may read, change or send one.
    forTask(taskId, who = null, nowMs = Date.now()) {
      return db.prepare("SELECT * FROM later WHERE kind = 'message' AND task_id = ? AND status IN ('pending', 'sending', 'failed') AND seen = 0 ORDER BY due_at, created_at").all(taskId).filter((r) => theirs(r, who)).map((r) => view(r, nowMs));
    },
    seen(id) {
      const r = row(id);
      if (!r) throw Object.assign(new Error('Not found.'), { status: 404 });
      if (r.status === 'pending') return view(r);
      db.prepare('UPDATE later SET seen = 1 WHERE id = ?').run(r.id);
      changed(r);
      return view(row(id));
    },
    start() {
      recover()
        .then(() => tick())
        .catch((e) => log.error(`send later: ${e.message}`));
      timer = setInterval(() => tick().catch((e) => log.error(`send later: ${e.message}`)), everyMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
