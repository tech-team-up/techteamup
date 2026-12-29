// Urgent requests: an agent needs the owner right now for something only they can do
// in a minute or two (a sign-in code sent to their phone, approving a login prompt, confirming a
// step). Not a task status: a short-lived record of its own, shown above the inbox tabs on every
// page, pushed at once, answered with one tap or a typed code without opening any task, handed
// straight back to the agent call that is waiting for it, and gone when answered, cancelled or
// out of time. It names the task it is for, so the owner can open it for context.
import { SEND_AGAIN, textMax } from './limits.js';
import { accountOwnerId } from './people.js';
import { noTask } from './unknownref.js';

export const URGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS urgent_asks (
  id INTEGER PRIMARY KEY,
  task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'code',
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  numeric INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  answer TEXT,
  answered_at INTEGER,
  closed_at INTEGER,
  delivered_at INTEGER,
  delivered_via TEXT,
  doing TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS urgent_open ON urgent_asks(status, expires_at);
CREATE INDEX IF NOT EXISTS urgent_task ON urgent_asks(task_id);
`;

export const KINDS = ['code', 'confirm'];
export const CANT = "Can't now";
const NOT_ASKED = { none: 'Nothing was asked' };
export const URGENT_QUESTION = textMax('question', 200, { rest: 'it is one short line, read on a phone notification', ...NOT_ASKED });
export const URGENT_OPTION = textMax('option', 30, { rest: 'each is a short button label, also on the phone notification', ...NOT_ASKED });
export const FROM_MAX = 40;
const OPTIONS_MOST = 4;
const MIN_MINUTES = 1;
const MAX_MINUTES = 60;
export const DEFAULT_MINUTES = 10;
// One agent call waits at most this long (MCP clients give a tool call 120s).
export const MAX_WAIT_S = 100;
// An answer no agent call is waiting for goes to the task's own session after this long, so a
// call that is just about to ask again still gets it first. It was 20s; an agent asking again
// does so within a model step (a few seconds), and the owner is waiting on the other end.
const HANDOVER_MS = 5_000;
// What the owner is told happens now, per answer (an armed request).
const DOING = textMax('doing', 60, { rest: 'it is one short line for each answer', ...NOT_ASKED });
export const ANY = '*';

const parse = (s) => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
export const urgentTag = (id) => `urgent-${id}`;
export const urgentIdOf = (tag) => {
  const m = /^urgent-(\d+)$/.exec(String(tag || ''));
  return m ? Number(m[1]) : null;
};

// The request as the agent passed it, checked and tidied. Throws with a plain reason.
export function cleanRequest(a = {}, nowMs = Date.now()) {
  const kind = String(a.kind || (Array.isArray(a.options) && a.options.length ? 'confirm' : 'code')).toLowerCase();
  if (!KINDS.includes(kind)) throw new Error('kind is "code" (the owner types a code) or "confirm" (the owner taps one of the options).');
  const question = oneLine(a.question);
  if (!question) throw new Error(`question is required: one short line (${URGENT_QUESTION.most}) saying exactly what to do, e.g. "Wise sign-in code sent to your phone".`);
  URGENT_QUESTION.check(question);
  let options = (Array.isArray(a.options) ? a.options : a.options ? String(a.options).split(/[|,]/) : []).map(oneLine).filter(Boolean);
  if (kind === 'code') options = [];
  if (kind === 'confirm') {
    if (!options.length) options = ['Done', CANT];
    if (options.length < 2 || options.length > OPTIONS_MOST) throw new Error(`Nothing was asked: options has ${options.length} ${options.length === 1 ? 'answer' : 'answers'}; it takes 2 to ${OPTIONS_MOST} short answers to tap, or none (then ${`"Done" and "${CANT}"`}). ${SEND_AGAIN}`);
    options.forEach((o, k) => URGENT_OPTION.check(o, `option ${k + 1}`));
  }
  // doing: what happens the moment the owner gives an answer, shown to them straight away ("On it:
  // ringing you now"). Keys are answers (any of the options, or "*" for any answer / any code).
  const doing = {};
  if (a.doing != null && a.doing !== '') {
    if (typeof a.doing !== 'object' || Array.isArray(a.doing)) throw new Error('doing is {answer: what happens now}, e.g. {"Ring me": "Ringing you now"} ("*" = any answer).');
    for (const [k0, v0] of Object.entries(a.doing)) {
      const k = oneLine(k0);
      const v = oneLine(v0);
      if (!k || !v) continue;
      if (k !== ANY && kind === 'confirm' && !options.includes(k) && k !== CANT) throw new Error(`doing: "${k}" is not one of the options.`);
      DOING.check(v, `doing for "${k}"`);
      doing[k] = v;
    }
  }
  const minutes = a.expires_in_minutes == null || a.expires_in_minutes === '' ? DEFAULT_MINUTES : Number(a.expires_in_minutes);
  if (!Number.isFinite(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) throw new Error(`expires_in_minutes is ${MIN_MINUTES} to ${MAX_MINUTES}: how long the code or prompt stays valid.`);
  return { kind, question, options, doing, numeric: kind === 'code' && a.numeric === false ? 0 : 1, source: oneLine(a.from || a.source || '').slice(0, FROM_MAX), expires_at: nowMs + Math.round(minutes * 60_000) };
}

// What the owner is told after giving this answer: the armed action, or that it went to the agent.
export function doingFor(r, answer = r?.answer) {
  if (!r || answer == null) return null;
  let doing;
  try {
    doing = JSON.parse(r.doing || '{}') || {};
  } catch {
    doing = {};
  }
  if (answer === CANT) return doing[CANT] || null;
  return doing[answer] || doing[ANY] || null;
}

export function publicUrgent(r, task = null) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    question: r.question,
    options: parse(r.options),
    from: r.source || null,
    task: task ? { ref: task.ref, title: task.title } : null,
    status: r.status,
    created_at: new Date(r.created_at).toISOString(),
    expires_at: new Date(r.expires_at).toISOString(),
    ...(r.status === 'answered' ? { answer: r.answer, answered_at: new Date(r.answered_at).toISOString(), doing: doingFor(r) } : {}),
  };
}

// Open requests, oldest first (the one that runs out first is usually the oldest).
// ownerId: only the requests for that person, the owner of the task each is on (a task
// with no owner set, or a request on no task, is the account owner's). null = every request.
const forOwner = (db, ownerId) => (ownerId == null ? { sql: '', args: [] } : { sql: ' AND COALESCE(t.owner_id, ?) = ?', args: [accountOwnerId(db), ownerId] });
export const openUrgent = (db, at = Date.now(), ownerId = null) => {
  const f = forOwner(db, ownerId);
  return db.prepare(`SELECT u.*, t.ref AS task_ref, t.title AS task_title FROM urgent_asks u LEFT JOIN tasks t ON t.id = u.task_id WHERE u.status = 'open' AND u.expires_at > ? AND t.deleted_at IS NULL${f.sql} ORDER BY u.expires_at, u.id`).all(at, ...f.args);
};
export const urgentCount = (db, at = Date.now(), ownerId = null) => {
  const f = forOwner(db, ownerId);
  return db.prepare(`SELECT COUNT(*) AS n FROM urgent_asks u LEFT JOIN tasks t ON t.id = u.task_id WHERE u.status = 'open' AND u.expires_at > ? AND t.deleted_at IS NULL${f.sql}`).get(at, ...f.args).n;
};

// What the task's session is told once a request is answered, and what a person reading the task sees in its
// place: the rest is instructions for the assistant, and it stood there as if they had written it.
const answeredText = (r) =>
  r.kind === 'code'
    ? `Your urgent request ${r.id} "${r.question}" was answered. The code is not written here: call urgent_wait with id ${r.id} now to get it (it is cleared once collected, or when its time is up). They are waiting on what happens next: act on it now.`
    : `Answer to your urgent request "${r.question}" (urgent_wait ${r.id} returns it too): ${r.answer}. They are waiting on what happens next: act on it now.`;
export function answeredWords(text) {
  const s = String(text || '');
  const code = /^Your urgent request \d+ "([\s\S]*)" was answered\. The code is not written here: /.exec(s);
  if (code) return `Answered “${code[1]}”. The code isn’t kept here.`;
  const said = /^Answer to your urgent request "([\s\S]*)" \(urgent_wait \d+ returns it too\): ([\s\S]*)\. They are waiting on what happens next: act on it now\.$/.exec(s);
  return said ? `Answer to “${said[1]}”: ${said[2]}` : s;
}

// notifier: { urgent(row), sweepSoon() }; deliver(task, text): the answer to the task's own session
// (into the turn going there, if any); report(task, text): what an armed action did, to the task as
// a note; changed(): every page refreshes its list and counts.
// What an answer reads once it has been delivered or its time is up (urgent.js clear).
export const CLEARED = '[cleared]';

export function createUrgent({ db, notifier = null, deliver = null, report = null, changed = () => {}, log = console, now = () => Date.now(), handoverMs = HANDOVER_MS }) {
  const get = (id) => db.prepare('SELECT * FROM urgent_asks WHERE id = ?').get(Number(id)) || null;
  const taskOf = (r) => (r?.task_id ? db.prepare('SELECT id, ref, title, session_id FROM tasks WHERE id = ?').get(r.task_id) : null);
  const view = (r) => publicUrgent(r, taskOf(r));
  // Agent calls waiting for an answer, by request id.
  const waiters = new Map();
  const wake = (id) => {
    for (const fn of waiters.get(id) || []) fn();
    waiters.delete(id);
  };
  const timers = new Set();
  const later = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    timers.add(t);
  };

  function raise(a = {}, { raisedWith = 'mcp' } = {}) {
    const c = cleanRequest(a, now());
    let task = null;
    if (a.ref) {
      task = db.prepare('SELECT id, ref, title FROM tasks WHERE ref = ? COLLATE NOCASE').get(String(a.ref).trim());
      if (!task) throw noTask(a.ref, { rule: 'ref is the task this request is for (leave it out for a routine with no task).' });
    }
    const id = Number(db.prepare('INSERT INTO urgent_asks (task_id, kind, question, options, numeric, source, created_at, expires_at, doing, raised_with) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(task?.id ?? null, c.kind, c.question, JSON.stringify(c.options), c.numeric, c.source, now(), c.expires_at, JSON.stringify(c.doing), raisedWith === 'urgent' ? 'urgent' : 'mcp').lastInsertRowid);
    const r = get(id);
    log.log(`urgent ${id} raised${task ? ` for ${task.ref}` : ''}${c.source ? ` by ${c.source}` : ''}: ${c.kind}, ${Math.round((c.expires_at - now()) / 60_000)} min`);
    changed();
    Promise.resolve(notifier?.urgent?.({ ...r, task_ref: task?.ref, task_title: task?.title })).catch((e) => log.error(`urgent ${id} alert: ${e.message}`));
    expireSoon();
    return view(r);
  }

  // Close a request (answered, cancelled, expired): off every page and every device's tray.
  function close(id, status, fields = {}) {
    const at = now();
    const ok = db.prepare(`UPDATE urgent_asks SET status = ?, closed_at = ?${fields.answer != null ? ', answer = ?, answered_at = ?' : ''} WHERE id = ? AND status = 'open'`).run(status, at, ...(fields.answer != null ? [fields.answer, at] : []), Number(id)).changes;
    if (!ok) return false;
    changed();
    notifier?.sweepSoon?.();
    wake(Number(id));
    return true;
  }

  // The owner's answer. Throws a plain reason when it can't be taken (already answered, out of time).
  function answer(id, text, { via = 'app' } = {}) {
    const r = get(id);
    if (!r) throw Object.assign(new Error('No such request.'), { status: 404 });
    if (r.status !== 'open') throw Object.assign(new Error(r.status === 'answered' ? 'Already answered.' : r.status === 'cancelled' ? 'No longer needed.' : 'Out of time.'), { status: 409 });
    if (r.expires_at <= now()) {
      expireDue();
      throw Object.assign(new Error('Out of time.'), { status: 409 });
    }
    if (r.task_id && db.prepare('SELECT deleted_at FROM tasks WHERE id = ?').get(r.task_id)?.deleted_at) throw Object.assign(new Error('No longer needed: its task was deleted.'), { status: 409 });
    const body = oneLine(text);
    if (!body) throw Object.assign(new Error(r.kind === 'code' ? 'Type the code.' : 'Pick an answer.'), { status: 400 });
    if (r.kind === 'confirm' && !parse(r.options).includes(body) && body !== CANT) throw Object.assign(new Error('Pick one of the answers.'), { status: 400 });
    const waiting = (waiters.get(r.id) || []).length > 0;
    close(r.id, 'answered', { answer: body.slice(0, 200) });
    log.log(`urgent ${r.id} answered (${via})${waiting ? ', agent call waiting' : ''}`);
    if (waiting) markDelivered(r.id, 'call');
    // No agent call collected it: it goes to the task's own session, which resumes the task.
    later(() => handOver(r.id), handoverMs);
    return view(get(r.id));
  }

  function markDelivered(id, how) {
    return db.prepare('UPDATE urgent_asks SET delivered_at = ?, delivered_via = ? WHERE id = ? AND delivered_at IS NULL').run(now(), how, Number(id)).changes > 0;
  }

  // A code ('code' kind) is kept only until it reaches the asker, or its time is up: then the words
  // go (the row and its status stay, for the record), and it is never written anywhere else. A
  // tapped answer (one of the agent's own options, not a secret) stays until the request's time is
  // up, so an armed action's report can still say which was chosen.
  const clear = (id) => db.prepare(`UPDATE urgent_asks SET answer = ? WHERE id = ? AND kind = 'code' AND status = 'answered' AND answer IS NOT NULL AND answer != ?`).run(CLEARED, Number(id), CLEARED).changes > 0;
  // Answered and out of time, or handed over in full (to the waiting call or a tapped answer to the
  // task): cleared. 'told' = only told the task a code is waiting (urgent_wait collects it).
  const clearDone = () => db.prepare(`UPDATE urgent_asks SET answer = ? WHERE status = 'answered' AND answer IS NOT NULL AND answer != ? AND expires_at <= ?`).run(CLEARED, CLEARED, now()).changes;

  async function handOver(id) {
    const r = get(id);
    if (!r || r.status !== 'answered' || r.delivered_at) return false;
    const task = taskOf(r);
    if (!task || !deliver) return false;
    const code = r.kind === 'code';
    if (!markDelivered(id, code ? 'told' : 'task')) return false;
    // A code is not written into the task's conversation (it would stay in its transcript): the task
    // is told to collect it with urgent_wait, which hands it over once.
    const text = answeredText(r);
    try {
      await deliver(task, text);
      log.log(`urgent ${id} answer ${code ? 'waiting for collection, task told' : 'handed to'} ${task.ref}`);
      return true;
    } catch (e) {
      db.prepare('UPDATE urgent_asks SET delivered_at = NULL, delivered_via = NULL WHERE id = ?').run(id);
      log.error(`urgent ${id} hand-over to ${task.ref}: ${e.message}`);
      return false;
    }
  }

  // Wait up to seconds for the request to be answered (or to close). Returns its state.
  async function wait(id, seconds = 60, { signal } = {}) {
    const r0 = get(id);
    if (!r0) throw Object.assign(new Error(`No urgent request ${id}.`), { status: 404 });
    expireDue();
    const done = () => {
      const r = get(id);
      return !r || r.status !== 'open';
    };
    if (!done()) {
      const ms = Math.max(0, Math.min(MAX_WAIT_S, Number(seconds) || 0)) * 1000;
      const left = Math.max(0, get(id).expires_at - now());
      await new Promise((resolve) => {
        let t = null;
        const finish = () => {
          clearTimeout(t);
          const list = (waiters.get(Number(id)) || []).filter((f) => f !== finish);
          if (list.length) waiters.set(Number(id), list);
          else waiters.delete(Number(id));
          signal?.removeEventListener?.('abort', finish);
          resolve();
        };
        waiters.set(Number(id), [...(waiters.get(Number(id)) || []), finish]);
        t = setTimeout(() => {
          expireDue();
          finish();
        }, Math.min(ms, left + 250));
        t.unref?.();
        signal?.addEventListener?.('abort', finish);
      });
    }
    const r = get(id);
    if (r.status !== 'answered') return view(r);
    // Handed to the asker now: the answer is read, then cleared from the database.
    const out = view(r);
    if (r.answer !== CLEARED) {
      db.prepare("UPDATE urgent_asks SET delivered_at = COALESCE(delivered_at, ?), delivered_via = 'call' WHERE id = ?").run(now(), r.id);
      clear(r.id);
    }
    return out;
  }

  // An armed action's runner says what it did once it has acted on the answer: a note on the task,
  // which gives the task a turn to carry on. Only for a request that was answered.
  async function reportOn(id, text) {
    const r = get(id);
    if (!r) throw Object.assign(new Error(`No urgent request ${id}.`), { status: 404 });
    const body = String(text ?? '').trim().slice(0, 4000);
    if (!body) throw Object.assign(new Error('text is required: what was done with the answer.'), { status: 400 });
    const task = taskOf(r);
    if (!task || !report) return { id: r.id, reported: false };
    // The answer is repeated for a tapped one only: a code never goes into a task's notes.
    const said = r.answer != null && r.kind !== 'code' && r.answer !== CLEARED ? `: ${r.answer}` : '';
    await report(task, `Urgent request ${r.id} "${r.question}" (${r.status}${said}): ${body}`);
    log.log(`urgent ${r.id} report to ${task.ref}`);
    return { id: r.id, reported: true };
  }

  function cancel(id) {
    const r = get(id);
    if (!r) throw Object.assign(new Error(`No urgent request ${id}.`), { status: 404 });
    if (r.status === 'open') {
      close(r.id, 'cancelled');
      log.log(`urgent ${r.id} cancelled by the agent`);
    }
    return view(get(r.id));
  }

  // Requests whose time is up leave the page and the tray; their waiting calls answer "expired".
  function expireDue() {
    const ids = db.prepare("SELECT id FROM urgent_asks WHERE status = 'open' AND expires_at <= ?").all(now()).map((r) => r.id);
    for (const id of ids) {
      close(id, 'expired');
      log.log(`urgent ${id} ran out of time`);
    }
    // Answers delivered or out of time leave the database.
    clearDone();
    return ids.length;
  }
  // One timer for the soonest expiry (plus a minute-by-minute safety pass from the server).
  let expTimer = null;
  function expireSoon() {
    const next = db.prepare("SELECT MIN(expires_at) AS at FROM urgent_asks WHERE status = 'open'").get().at;
    clearTimeout(expTimer);
    expTimer = null;
    if (!next) return;
    expTimer = setTimeout(() => {
      expTimer = null;
      expireDue();
      expireSoon();
    }, Math.max(0, next - now()) + 200);
    expTimer.unref?.();
  }

  // After a restart: answers no agent collected go to their tasks, and expiry timers start again.
  function resume() {
    expireDue();
    expireSoon();
    for (const r of db.prepare("SELECT id FROM urgent_asks WHERE status = 'answered' AND delivered_at IS NULL AND answered_at > ?").all(now() - 6 * 3600_000)) later(() => handOver(r.id), handoverMs);
  }

  function stop() {
    clearTimeout(expTimer);
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const id of [...waiters.keys()]) wake(id);
  }

  return { raise, answer, wait, cancel, report: reportOn, expireDue, expireSoon, resume, handOver, stop, get: (id) => view(get(id)), raisedWith: (id) => get(id)?.raised_with ?? null, open: () => openUrgent(db, now()), waiting: (id) => (waiters.get(Number(id)) || []).length };
}
