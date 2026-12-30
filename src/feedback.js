// How the owner answered each Needs you question, recorded quietly so the assistant can learn
// from it later. One row per question: what was asked and offered, then what the owner did.
// Classified in code from the message that answered it, never by a model.
import { parseTranscript } from './timeline.js';
import { parseGrantTap } from './grants.js';
import { isSessionGone } from './agents/shared.js';
import { hideInStep } from './stepsecrets.js';

export const FEEDBACK_SCHEMA = `
CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  asked_at INTEGER NOT NULL,
  needs TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '[]',
  outcome TEXT,
  kind TEXT,
  answer TEXT,
  reply TEXT,
  via TEXT,
  answered_at INTEGER,
  ended_status TEXT,
  reviewed_at INTEGER,
  review_note TEXT
);
CREATE INDEX IF NOT EXISTS decisions_task ON decisions(task_id, asked_at);
CREATE INDEX IF NOT EXISTS decisions_review ON decisions(reviewed_at, asked_at);
CREATE INDEX IF NOT EXISTS decisions_ended ON decisions(COALESCE(answered_at, asked_at)) WHERE outcome IS NOT NULL;
-- What followed an answer, once it has settled (listFeedback), so no history is read for it again.
CREATE TABLE IF NOT EXISTS decision_after (
  decision_id INTEGER PRIMARY KEY REFERENCES decisions(id) ON DELETE CASCADE,
  answered_at INTEGER NOT NULL,
  version INTEGER NOT NULL,
  mark TEXT NOT NULL,
  steps TEXT,
  error TEXT
);
`;

// What each outcome says about the question.
export const OUTCOME_KINDS = {
  accepted: 'positive', // tapped the action or one of the options
  replied: 'mildly_negative', // wrote something instead of using the buttons
  took_over: 'neutral', // "I'll do it": the proposal was fine, the owner chose to do it
  answered: 'neutral', // a question with no buttons, answered in words (the only way to answer it)
  superseded: 'unknown', // the task moved on or closed without an answer
};

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!]+$/, '');
// A typed answer that just says yes to the one thing proposed.
const AFFIRMATIVE = /^(yes|yep|yeah|yup|y|ok|okay|sure|go|go ahead|approved?|do it|send it|ship it|sounds good|looks good|lgtm|perfect|great|👍|✅)( please| thanks| thank you)?$/;

// The answer to a question: { outcome, kind, answer }. question = { action, options }.
export function classifyAnswer(question, text) {
  const action = String(question?.action || '').trim();
  const options = Array.isArray(question?.options) ? question.options : [];
  const t = norm(text);
  const result = (outcome, answer = null) => ({ outcome, kind: OUTCOME_KINDS[outcome], answer });
  if (action) {
    if (t === norm(`Go ahead: ${action}`) || t === norm(action) || AFFIRMATIVE.test(t) || parseGrantTap(text, action)) return result('accepted', action);
    if (t === norm(`I'll do it myself: ${action}`) || t === norm("I'll do it") || t === norm(`I’ll do it myself: ${action}`)) return result('took_over', action);
    return result('replied');
  }
  if (options.length) {
    const hit = options.find((o) => norm(o) === t);
    return hit ? result('accepted', hit) : result('replied');
  }
  return result('answered');
}

const parseOptions = (s) => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const signature = (q) => JSON.stringify([q.needs || '', q.context || '', q.action || '', parseOptions(q.options)]);

export function openDecision(db, taskId) {
  return db.prepare('SELECT * FROM decisions WHERE task_id = ? AND outcome IS NULL ORDER BY id DESC LIMIT 1').get(taskId) || null;
}

function close(db, row, fields, at) {
  // ended_status: what the task did when the card went without an answer (the status it moved to,
  // 'replaced' by a new card, 'settled', or 'question' for a move inside an open question set).
  db.prepare('UPDATE decisions SET outcome = ?, kind = ?, answer = ?, reply = ?, via = ?, answered_at = ?, ended_status = ? WHERE id = ?')
    .run(fields.outcome, fields.kind, fields.answer ?? null, fields.reply ?? null, fields.via ?? null, at, fields.ended_status ?? null, row.id);
}

// The task now asks this question (after task_update). A changed question replaces the open one.
export function recordAsked(db, task, { at = Date.now() } = {}) {
  const q = { needs: task.needs || '', context: task.context || '', action: task.action || '', options: task.options || '[]' };
  const open = openDecision(db, task.id);
  if (open && signature(open) === signature(q)) return open.id;
  if (open) close(db, open, { outcome: 'superseded', kind: OUTCOME_KINDS.superseded, ended_status: 'replaced' }, at);
  return db.prepare('INSERT INTO decisions (task_id, asked_at, needs, context, action, options) VALUES (?, ?, ?, ?, ?, ?)')
    .run(task.id, at, q.needs, q.context, q.action, JSON.stringify(parseOptions(q.options))).lastInsertRowid;
}

// The task left Needs you without an answer from the owner.
// status = what the task moved to (shown with the card in the task's history).
export function recordSuperseded(db, taskId, { at = Date.now(), status = null } = {}) {
  const open = openDecision(db, taskId);
  if (open) close(db, open, { outcome: 'superseded', kind: OUTCOME_KINDS.superseded, ended_status: status }, at);
}

// The assistant says the open question is no longer live and how it was settled: it went
// without an answer here, so it counts as superseded, with the reason kept.
export function recordSettled(db, taskId, reason, { at = Date.now() } = {}) {
  const open = openDecision(db, taskId);
  if (open) close(db, open, { outcome: 'superseded', kind: OUTCOME_KINDS.superseded, reply: String(reason || ''), via: 'settled', ended_status: 'settled' }, at);
}

// The owner's message answers the open question.
export function recordAnswer(db, taskId, text, { via = null, at = Date.now() } = {}) {
  const open = openDecision(db, taskId);
  if (!open) return null;
  const c = classifyAnswer({ action: open.action, options: parseOptions(open.options) }, text);
  const reply = c.outcome === 'replied' || c.outcome === 'answered' ? String(text || '') : null;
  close(db, open, { ...c, reply, via: via || 'app' }, at);
  return { id: open.id, ...c };
}

// The words of a voice note that answered it, once they are typed up: without them a spoken answer is kept
// as a blank one. Which answer it was is not judged again from them, so nothing said counts as a tap.
export function addSpoken(db, id, words) {
  const said = String(words || '').trim();
  if (!Number.isInteger(id) || !said) return; // a message held by the release before kept true here
  db.prepare("UPDATE decisions SET reply = CASE WHEN COALESCE(reply, '') = '' THEN ? ELSE reply || char(10) || char(10) || ? END WHERE id = ? AND outcome IN ('replied', 'answered')").run(said, said, id);
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

// What happened in the task after the answer: the next few things said and done, from a session's
// parsed entries (parse it once, however many answers it holds). Passwords and keys are taken out as they
// are on the task page (stepsecrets.js): these steps are kept in the database, so they reach its backups too.
const AFTER_STEPS = 15;
export function afterEntries(entries, fromMs, limit = AFTER_STEPS) {
  const out = [];
  const known = new Set();
  // A little more than is shown, so one cut off at the end is still known for what it is.
  const seen = (s, n) => clip(hideInStep(String(s || '').slice(0, n + 400), known), n);
  let skippedAnswer = false;
  for (const e of entries) {
    if (e.ts == null || e.ts < fromMs - 2000) continue;
    if (!skippedAnswer && e.kind === 'owner') {
      skippedAnswer = true; // the answer itself is already in the row
      continue;
    }
    if (e.kind === 'owner') out.push({ at: iso(e.ts), who: 'owner', text: seen(e.text, 1500), ...(e.via ? { via: e.via } : {}) });
    else if (e.kind === 'assistant') out.push({ at: iso(e.ts), who: 'assistant', text: seen(e.text, 800) });
    else if (e.kind === 'call') out.push({ at: iso(e.ts), who: 'assistant', did: seen(`${e.tool}${e.preview ? `: ${e.preview}` : ''}`, 200), ...(e.note ? { said: seen(e.note, 300) } : {}) });
    if (out.length >= limit) break;
  }
  // One recognised only later on goes from the earlier steps too.
  if (known.size) for (const s of out) for (const k of ['text', 'did', 'said']) if (s[k]) s[k] = hideInStep(s[k], known);
  return out;
}

export const afterAnswer = (messages, fromMs, limit = AFTER_STEPS) => afterEntries(parseTranscript(messages, { lite: true }), fromMs, limit);

// Let pages and live streams in between sessions: one long review must not hold the server.
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

// What followed an answer is read from the task's whole history, so it is kept once it can't change:
// with all its steps there, for good; with fewer, until the task does something again. Nothing is kept
// within an hour of the last thing that happened, while a turn may still be writing. A history the
// agent no longer has is kept as that. AFTER_VERSION goes up when afterEntries shows a step differently.
const AFTER_VERSION = 2; // 2: passwords and keys hidden
const SETTLED_MS = 3_600_000;
// Steps kept by an older version are never shown again. They go at start, wiped rather than only let go, so
// what they said is not left in the file for a backup to copy.
export function dropOldAfter(db) {
  db.pragma('secure_delete = ON');
  db.prepare('DELETE FROM decision_after WHERE version <> ?').run(AFTER_VERSION);
  db.pragma('secure_delete = OFF');
}

function keptAfter(db, now) {
  const get = db.prepare('SELECT * FROM decision_after WHERE decision_id = ?');
  const put = db.prepare('INSERT OR REPLACE INTO decision_after (decision_id, answered_at, version, mark, steps, error) VALUES (?, ?, ?, ?, ?, ?)');
  const runs = db.prepare("SELECT MAX(COALESCE(ended_at, created_at)) AS last, MAX(status = 'running') AS going FROM task_runs WHERE task_id = ?");
  const standing = (r) => {
    const { last, going } = runs.get(r.task_id);
    return { mark: `${r.session_id} ${last || 0} ${r.task_updated}`, last: Math.max(last || 0, r.task_updated), going };
  };
  return {
    get(r) {
      const k = get.get(r.id);
      if (!k || k.answered_at !== r.answered_at || k.version !== AFTER_VERSION) return null;
      if (k.mark && k.mark !== standing(r).mark) return null;
      return k.error ? { error: k.error } : { steps: JSON.parse(k.steps) };
    },
    // before: how the task stood when its history was asked for.
    standing,
    put(r, before, { steps = null, error = null }) {
      const full = steps?.length >= AFTER_STEPS;
      const last = Math.max(steps?.length ? Date.parse(steps.at(-1).at) : 0, full ? 0 : before.last);
      if ((!full && before.going) || now() - last < SETTLED_MS) return;
      // The question can have been deleted while its history was read.
      if (db.prepare('SELECT 1 FROM decisions WHERE id = ?').get(r.id)) put.run(r.id, r.answered_at, AFTER_VERSION, full ? '' : before.mark, steps && JSON.stringify(steps), error);
    },
  };
}

// Answered questions for the reviewer, oldest first. after: with what followed each answer (false:
// no history is read).
export async function listFeedback(db, { since, unreviewed_only = false, include_open = false, limit = 100, after: withAfter = true, messages, now = Date.now } = {}) {
  const where = [];
  const args = [];
  if (since != null && since !== '') {
    const ms = typeof since === 'number' ? since : Date.parse(since);
    if (Number.isNaN(ms)) throw new Error(`since "${since}" is not a date (use e.g. 2026-10-21 or an ISO time).`);
    where.push('d.asked_at >= ?');
    args.push(ms);
  }
  if (unreviewed_only) where.push('d.reviewed_at IS NULL');
  if (!include_open) where.push('d.outcome IS NOT NULL');
  const rows = db
    .prepare(`SELECT d.*, t.ref, t.title, t.session_id, t.status AS task_status, t.updated_at AS task_updated,
      (SELECT json_group_array(tg.name) FROM task_tags x JOIN tags tg ON tg.id = x.tag_id WHERE x.task_id = t.id) AS tags_json
      FROM decisions d JOIN tasks t ON t.id = d.task_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.asked_at LIMIT ?`)
    .all(...args, Math.min(Math.max(1, limit | 0 || 100), 500));
  const kept = keptAfter(db, now);
  const followed = new Map(); // decision id -> { steps } or { error }
  const toRead = new Map(); // session -> its answers not kept
  for (const r of rows) {
    if (!withAfter || !messages || !r.answered_at || !r.session_id) continue;
    const k = kept.get(r);
    if (k) followed.set(r.id, k);
    else toRead.set(r.session_id, [...(toRead.get(r.session_id) || []), r]);
  }
  for (const [sid, asked] of toRead) {
    const before = asked.map((r) => kept.standing(r));
    try {
      const entries = parseTranscript(await messages(sid), { lite: true });
      asked.forEach((r, i) => {
        const got = { steps: afterEntries(entries, r.answered_at) };
        followed.set(r.id, got);
        kept.put(r, before[i], got);
      });
    } catch (e) {
      asked.forEach((r, i) => {
        followed.set(r.id, { error: e.message });
        if (isSessionGone(e)) kept.put(r, before[i], { error: e.message });
      });
    }
    await nextTurn();
  }
  const out = [];
  for (const r of rows) {
    const options = parseOptions(r.options);
    const { steps: after, error: afterError } = followed.get(r.id) || {};
    out.push({
      id: r.id,
      task: { ref: r.ref, title: r.title, tags: JSON.parse(r.tags_json || '[]'), status_now: r.task_status },
      asked_at: iso(r.asked_at),
      question: { needs: r.needs, ...(r.context ? { context: clip(r.context, 4000) } : {}) },
      offered: r.action ? { action: r.action, buttons: [r.action, "I'll do it", 'Reply'] } : options.length ? { options, buttons: [...options, 'Reply'] } : { buttons: [] },
      outcome: r.outcome,
      kind: r.kind,
      ...(r.answer ? { answer: r.answer } : {}),
      ...(r.reply != null ? { reply: r.reply } : {}),
      ...(r.via ? { via: r.via } : {}),
      answered_at: iso(r.answered_at),
      response_seconds: r.answered_at ? Math.round((r.answered_at - r.asked_at) / 1000) : null,
      reviewed_at: iso(r.reviewed_at),
      ...(r.review_note ? { review_note: r.review_note } : {}),
      ...(after ? { after } : {}),
      ...(afterError ? { after_error: afterError } : {}),
    });
  }
  return out;
}

export const REVIEW_NOTE_MAX = 2000;
export function markReviewed(db, ids, note = '') {
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!list.length) throw new Error('ids: give the ids from feedback_list.');
  const at = Date.now();
  const stmt = db.prepare('UPDATE decisions SET reviewed_at = ?, review_note = ? WHERE id = ? AND outcome IS NOT NULL');
  const done = db.transaction(() => list.filter((id) => stmt.run(at, String(note || '').slice(0, REVIEW_NOTE_MAX) || null, id).changes))();
  const missing = list.filter((id) => !done.includes(id));
  return { reviewed: done.length, ...(missing.length ? { not_found_or_open: missing } : {}) };
}
