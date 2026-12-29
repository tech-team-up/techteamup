// Question mode: the assistant puts several decisions on a task at once and the owner answers
// them one after another. The question on screen is mirrored into the task's own Needs you
// fields (needs, context, options), so every card, alert and answer button works unchanged;
// this module keeps the set, where the owner is in it and every answer.
import { countMax, NOT_APPLIED, textMax } from './limits.js';

export const QUESTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS question_sets (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  wake_on TEXT NOT NULL DEFAULT 'finish',
  status TEXT NOT NULL DEFAULT 'open',
  pos INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS question_sets_task ON question_sets(task_id, status);
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  set_id INTEGER NOT NULL REFERENCES question_sets(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  question TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '[]',
  recommended TEXT NOT NULL DEFAULT '',
  answer TEXT,
  via TEXT,
  skipped INTEGER NOT NULL DEFAULT 0,
  answered_at INTEGER,
  UNIQUE (set_id, n)
);
`;

export const MAX_QUESTIONS = 30;
export const QUESTIONS = countMax('questions', MAX_QUESTIONS, { of: 'questions', rest: 'ask the rest in a new set once these are answered', none: NOT_APPLIED });
export const QUESTION = textMax('question', 300, { rest: 'it is one short line, and the detail goes in its context', none: NOT_APPLIED });
export const OPTION = textMax('option', 80, { rest: 'each is a short button label, and the detail goes in context', none: NOT_APPLIED });
export const OPTIONS_MAX = 4;

// The answer-button rule, said once for every describe and refusal that mentions options.
// Agents asking for an approval inside a set reached for ONE button ("Send it", "Use this
// wording"), which the app refuses, so the rule says what to give instead.
export const optionsRule = (owner = 'the owner') => `2 to ${OPTIONS_MAX} short answers ${owner} can tap, or none (${owner} then types the answer); exactly one is never allowed. For a yes/no or an approval, give two answers, e.g. ["Send it", "Change it"]`;

// The refusal for a wrong number of options, or null when the count is fine.
// where = 'question 2' or 'options'; fix = the other way out for that place.
export function optionsRefusal(options, where, owner = 'the owner', fix = 'or leave options out and they type the answer') {
  const n = options.length;
  if (n !== 1 && n <= OPTIONS_MAX) return null;
  const shown = options.map((o) => `"${o}"`).join(', ');
  return `Nothing in this update was applied: ${where} has ${n} option${n === 1 ? '' : 's'} (${shown}); options needs 2 to ${OPTIONS_MAX} answers, or none (${owner} then types the answer). For a yes/no or an approval, give two answers, e.g. ["Send it", "Change it"], ${fix}. Send it again changed, not the same text.`;
}

const parse = (s) => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

// The questions as the assistant passed them, checked and tidied. Throws with a plain reason.
export function cleanQuestions(list, owner = 'the owner') {
  if (!Array.isArray(list) || !list.length) throw new Error('questions needs at least one question.');
  QUESTIONS.check(list);
  return list.map((q, i) => {
    const n = i + 1;
    const item = typeof q === 'string' ? { question: q } : q || {};
    const question = String(item.question || '').replace(/\s+/g, ' ').trim();
    if (!question) throw new Error(`Question ${n} has no question text (${QUESTION.most}).`);
    QUESTION.check(question, `question ${n}`);
    const options = (Array.isArray(item.options) ? item.options : []).map((o) => String(o).replace(/\s+/g, ' ').trim()).filter(Boolean);
    const wrong = optionsRefusal(options, `question ${n}`, owner);
    if (wrong) throw new Error(wrong);
    options.forEach((o, k) => OPTION.check(o, `question ${n}'s option ${k + 1}`));
    let recommended = String(item.recommended ?? '').trim();
    if (/^\d+$/.test(recommended) && options[Number(recommended) - 1] && !options.some((o) => norm(o) === norm(recommended))) recommended = options[Number(recommended) - 1];
    if (recommended && options.length) {
      const hit = options.find((o) => norm(o) === norm(recommended));
      if (!hit) throw new Error(`Question ${n}: recommended must be one of its options (${options.map((o) => `"${o}"`).join(', ')}).`);
      recommended = hit;
    }
    return { n, question, context: String(item.context || '').trim(), options, recommended };
  });
}

export function openSet(db, taskId) {
  return db.prepare("SELECT * FROM question_sets WHERE task_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(taskId) || null;
}

export function latestSet(db, taskId) {
  return db.prepare('SELECT * FROM question_sets WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId) || null;
}

export const itemsOf = (db, setId) => db.prepare('SELECT * FROM questions WHERE set_id = ? ORDER BY n').all(setId);
export const itemAt = (db, setId, n) => db.prepare('SELECT * FROM questions WHERE set_id = ? AND n = ?').get(setId, n) || null;

// A new set replaces any open one (which counts as dropped).
export function createSet(db, taskId, { title, items, at = Date.now() }) {
  return db.transaction(() => {
    db.prepare("UPDATE question_sets SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status = 'open'").run(at, taskId);
    const id = db.prepare('INSERT INTO question_sets (task_id, title, wake_on, created_at) VALUES (?, ?, ?, ?)').run(taskId, title, 'finish', at).lastInsertRowid;
    const ins = db.prepare('INSERT INTO questions (set_id, n, question, context, options, recommended) VALUES (?, ?, ?, ?, ?, ?)');
    for (const q of items) ins.run(id, q.n, q.question, q.context, JSON.stringify(q.options), q.recommended);
    return id;
  })();
}

export function cancelOpen(db, taskId, at = Date.now()) {
  return db.prepare("UPDATE question_sets SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status = 'open'").run(at, taskId).changes > 0;
}

// The question on screen, as the task's own Needs you fields.
export function asNeeds(item) {
  return { needs: item.question, context: item.context || '', options: parse(item.options), action: '' };
}

const isOpen = (q) => q.answer == null && !q.skipped;

// Where to go after the current question was answered or skipped: the next question still
// open after it, else one still open before it (left behind by going back), else none (finished).
export function nextPos(items, pos) {
  const after = items.find((q) => q.n > pos && isOpen(q));
  if (after) return after.n;
  const before = items.find((q) => q.n < pos && isOpen(q));
  return before ? before.n : null;
}

export function recordItemAnswer(db, set, text, via, at = Date.now()) {
  db.prepare('UPDATE questions SET answer = ?, via = ?, skipped = 0, answered_at = ? WHERE set_id = ? AND n = ?').run(text, via || 'app', at, set.id, set.pos);
}

export function skipItem(db, set) {
  // Skipping a question already answered keeps the answer; it just moves on.
  db.prepare('UPDATE questions SET skipped = 1 WHERE set_id = ? AND n = ? AND answer IS NULL').run(set.id, set.pos);
}

export function moveTo(db, setId, pos) {
  db.prepare('UPDATE question_sets SET pos = ? WHERE id = ?').run(pos, setId);
}

export function finishSet(db, setId, at = Date.now()) {
  db.prepare("UPDATE question_sets SET status = 'finished', finished_at = ? WHERE id = ?").run(at, setId);
}

// What the page needs to show the question on screen (null when no set is open).
export function questionView(db, taskId) {
  const set = openSet(db, taskId);
  if (!set) return null;
  const items = itemsOf(db, set.id);
  const cur = items.find((q) => q.n === set.pos);
  if (!cur) return null;
  return {
    title: set.title,
    pos: set.pos,
    total: items.length,
    answered: items.filter((q) => q.answer != null).length,
    recommended: cur.recommended || '',
    answer: cur.answer,
    skipped: !!cur.skipped,
    canBack: set.pos > 1,
  };
}

// The set as the assistant reads it back (task_get).
export function setForAgent(db, set) {
  if (!set) return null;
  const items = itemsOf(db, set.id);
  return {
    title: set.title,
    status: set.status, // open, finished (all answered or skipped), cancelled (replaced or dropped by a task_update)
    position: set.status === 'open' ? set.pos : null,
    total: items.length,
    answered: items.filter((q) => q.answer != null).length,
    skipped: items.filter((q) => q.answer == null && q.skipped).length,
    asked_at: new Date(set.created_at).toISOString(),
    finished_at: set.finished_at ? new Date(set.finished_at).toISOString() : null,
    items: items.map((q) => ({
      n: q.n,
      question: q.question,
      ...(q.context ? { context: q.context } : {}),
      options: parse(q.options),
      recommended: q.recommended || null,
      answer: q.answer,
      skipped: q.answer == null && !!q.skipped,
      ...(q.answer != null ? { via: q.via, answered_at: new Date(q.answered_at).toISOString() } : {}),
    })),
  };
}

const answerLine = (q) => {
  if (q.answer == null) return q.skipped ? 'Skipped' : 'Not answered';
  const rec = q.recommended && norm(q.answer) === norm(q.recommended) ? ' (your recommendation)' : '';
  return `${q.answer}${rec}`;
};

// All the answers, as the message the task's session receives when the owner finishes.
export function answersText(db, set) {
  const items = itemsOf(db, set.id);
  const skipped = items.filter((q) => q.answer == null).length;
  const head = `Answers to: ${set.title}`;
  const body = items.map((q) => `${q.n}. ${q.question}\nAnswer: ${answerLine(q)}`).join('\n\n');
  const foot = skipped ? `${items.length - skipped} of ${items.length} answered, ${skipped} skipped.` : `All ${items.length} answered.`;
  return `${head}\n\n${body}\n\n${foot}`;
}
