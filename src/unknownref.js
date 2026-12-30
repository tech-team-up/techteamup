// "No task X": the one refusal for a ref no task has, and what an agent is told with it.
//
// Agents are given numbers from other systems (a support ticket, an order, an invoice) and look them
// up as if they were a task's ref. The task about one usually has the number in its title, so the
// tools' refusal names that task (mcp.js). It stays a refusal: a title is a hint, and a note or an
// update must never land on a task that was guessed.
import { notTest } from './testview.js';

// Said where a tool takes a ref, so a number from another system is searched for in the first place.
export const REF_RULE = 'Its ref in this app, e.g. SC-14. A number from another system (a ticket, an order) is not a ref: task_list with that number as query finds a task about it.';

// rule: more words for this caller's refusal; status: the HTTP status where a page's route throws it.
export function noTask(ref, { rule = '', status } = {}) {
  const e = new Error(`No task ${ref}.${rule && ` ${rule}`}`);
  Error.captureStackTrace(e, noTask); // the caller's line, which the error log groups by
  return Object.assign(e, { unknownRef: { ref, rule } }, status ? { status } : null);
}

const NAMED = 3; // tasks named in one refusal
const LOOKED_AT = 50; // a number in more titles than this is no reference: only the newest are tried
const TITLE = 100;

// What to look for in titles, or null. A ticket or order number holds a digit, whoever's it is; a
// plain word ("website") is in any number of titles. The title index holds pieces of 3 or more.
function numberIn(ref) {
  const s = String(ref ?? '').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  return /\p{N}/u.test(s) && !/\p{Cc}/u.test(s) && [...s].length >= 3 && s.length <= 64 ? s : null;
}

// The number whole: T-3 is not in "T-37", "T-3-9", "T-3.5" or "A-T-3", but is in "T-3/T-4" and "(T-3).".
const whole = (s) => new RegExp(`(?<![\\p{L}\\p{N}]|[\\p{L}\\p{N}][-_]|\\p{N}\\.)${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}]|[-_.]\\p{N})`, 'iu');

// The newest tasks with the number in their title that the caller may read (sees), one more than are
// named so the refusal can say there are others. Read from the text index (db.js tasks_text).
function titled(db, ref, sees) {
  const s = numberIn(ref);
  if (!s) return [];
  const re = whole(s);
  const rows = db
    .prepare(`SELECT t.id, t.ref, t.title FROM tasks t WHERE t.id IN (SELECT rowid FROM tasks_text WHERE tasks_text MATCH ?)
      AND ${notTest()} AND t.run_key IS NULL AND t.status != 'chat' AND t.sorting IS NULL ORDER BY t.updated_at DESC, t.id DESC`)
    .all(`title : "${s.replace(/"/g, '""')}"`)
    .filter((t) => re.test(t.title))
    .slice(0, LOOKED_AT);
  const out = [];
  for (const t of rows) if (sees(t) && out.push(t) > NAMED) break;
  return out;
}

const said = ({ ref, title }) => {
  const s = title.replace(/\s+/g, ' ').trim();
  return `${ref} (${s.length > TITLE ? `${s.slice(0, TITLE - 1).trimEnd()}…` : s})`;
};

// The refusal as the caller gets it: e itself, naming the tasks it may read whose title holds the
// number. Any other error, and a number in no such title, is left as it is (a task the caller may not
// read is never hinted at). e.named: a task was named. e.logged: the words for the error log, which groups
// by them, so no titles.
export function nameByNumber(db, e, sees) {
  if (!e?.unknownRef) return e;
  const { ref, rule } = e.unknownRef;
  const found = titled(db, ref, sees);
  if (!found.length) return e;
  const more = found.length > NAMED;
  const names = found.slice(0, NAMED).map(said);
  const list = more ? `${names.join(', ')} and others` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const use = more ? 'use the ref of the one you mean, or task_list with it as the query for them all' : names.length > 1 ? 'use the ref of the one you mean' : 'use that ref if it is the task you mean';
  e.stack = String(e.stack); // as it reads now: left alone, it is written on first use, from the message below
  e.named = true;
  e.logged = `No task ${ref}. The answer named the task with it in the title.`;
  e.message = `No task ${ref}. It is in the title${names.length > 1 ? 's' : ''} of ${list}: ${use}.${rule && ` ${rule}`}`;
  return e;
}
