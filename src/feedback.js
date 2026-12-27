// How the owner answered each Needs you question, recorded quietly so the assistant can learn
// from it later. One row per question: what was asked and offered, then what the owner did.
// Classified in code from the message that answered it, never by a model.
import { parseTranscript } from './timeline.js';
import { parseGrantTap } from './grants.js';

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

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');

// What happened in the task after the answer: the next few things said and done, from a session's
// parsed entries (parse it once, however many answers it holds).
export function afterEntries(entries, fromMs, limit = 15) {
  const out = [];
  let skippedAnswer = false;
  for (const e of entries) {
    if (e.ts == null || e.ts < fromMs - 2000) continue;
    if (!skippedAnswer && e.kind === 'owner') {
      skippedAnswer = true; // the answer itself is already in the row
      continue;
    }
    if (e.kind === 'owner') out.push({ at: iso(e.ts), who: 'owner', text: clip(e.text, 1500), ...(e.via ? { via: e.via } : {}) });
    else if (e.kind === 'assistant') out.push({ at: iso(e.ts), who: 'assistant', text: clip(e.text, 800) });
    else if (e.kind === 'call') out.push({ at: iso(e.ts), who: 'assistant', did: clip(`${e.tool}${e.preview ? `: ${e.preview}` : ''}`, 200), ...(e.note ? { said: clip(e.note, 300) } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

export const afterAnswer = (messages, fromMs, limit = 15) => afterEntries(parseTranscript(messages, { lite: true }), fromMs, limit);

// Let pages and live streams in between sessions: one long review must not hold the server.
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

// Answered questions for the reviewer, oldest first, with what followed each answer.
export async function listFeedback(db, { since, unreviewed_only = false, include_open = false, limit = 100, messages } = {}) {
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
    .prepare(`SELECT d.*, t.ref, t.title, t.session_id, t.status AS task_status,
      (SELECT json_group_array(tg.name) FROM task_tags x JOIN tags tg ON tg.id = x.tag_id WHERE x.task_id = t.id) AS tags_json
      FROM decisions d JOIN tasks t ON t.id = d.task_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.asked_at LIMIT ?`)
    .all(...args, Math.min(Math.max(1, limit | 0 || 100), 500));
  const cache = new Map();
  const out = [];
  for (const r of rows) {
    const options = parseOptions(r.options);
    let after = null;
    let afterError;
    if (r.answered_at && r.session_id && messages) {
      try {
        if (!cache.has(r.session_id)) {
          cache.set(r.session_id, parseTranscript(await messages(r.session_id), { lite: true }));
          await nextTurn();
        }
        after = afterEntries(cache.get(r.session_id), r.answered_at);
      } catch (e) {
        afterError = e.message;
      }
    }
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
