import { appClock } from './clock.js';
// Standing approvals (idea from Meta Muse's scoped approvals). When the assistant
// expects to ask the same thing again on a task (follow-up emails, posting each listing), it can
// offer the owner a wider yes: "for all of this task" or "for today". After that tap, a later ask for
// the SAME action on the SAME task is approved by the app at once: no card, no alert, and the
// assistant is told to go ahead. Anything else still stops for the owner. The owner sees each
// standing approval on the task page and can stop it there.
export const GRANTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  ended_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS grants_task ON grants(task_id, ended_at);
`;

export const SCOPES = { task: 'for all of this task', today: 'for today' };
// The button label and the words the tap sends, e.g. "Yes to all on this task" and
// "Go ahead for all of this task: Send the email".
export const BUTTONS = { task: 'Yes to all on this task', today: 'Yes to all today' };
export const grantLabel = (action, scope) => BUTTONS[scope];
export const grantValue = (action, scope) => `Go ahead ${SCOPES[scope]}: ${action}`;

export const normAction = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!]+$/, '');

// The end of the owner's day: next midnight in UK time.
export function endOfUkDay(at = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: appClock.zone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(at)).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const sinceMidnight = (((parts.hour % 24) * 60 + parts.minute) * 60 + parts.second) * 1000 + (at % 1000);
  let end = at - sinceMidnight + 24 * 3600 * 1000;
  // A clock change that day moves midnight by an hour: step to the real one.
  for (const d of [0, -3600e3, 3600e3]) {
    const p = new Intl.DateTimeFormat('en-GB', { timeZone: appClock.zone, hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date(end + d));
    if (p === '00:00') return end + d;
  }
  return end;
}

// Which standing approval a tap gives, if any: { scope, action } from "Go ahead for ...: <action>".
export function parseGrantTap(text, action) {
  const t = normAction(text);
  for (const scope of Object.keys(SCOPES)) {
    if (t === normAction(grantValue(action, scope))) return { scope, action };
  }
  return null;
}

export function createGrant(db, taskId, action, scope, at = Date.now()) {
  if (!SCOPES[scope]) throw new Error(`Unknown approval scope ${scope}.`);
  const expires = scope === 'today' ? endOfUkDay(at) : null;
  const id = db.prepare('INSERT INTO grants (task_id, action, scope, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(taskId, String(action).trim(), scope, at, expires).lastInsertRowid;
  return db.prepare('SELECT * FROM grants WHERE id = ?').get(id);
}

export function activeGrants(db, taskId, at = Date.now()) {
  return db.prepare('SELECT * FROM grants WHERE task_id = ? AND ended_at IS NULL AND (expires_at IS NULL OR expires_at > ?) ORDER BY id').all(taskId, at);
}

// The standing approval that covers this action on this task, if one does.
export function grantFor(db, taskId, action, at = Date.now()) {
  const want = normAction(action);
  if (!want) return null;
  return activeGrants(db, taskId, at).find((g) => normAction(g.action) === want) || null;
}

export function useGrant(db, grantId, at = Date.now()) {
  db.prepare('UPDATE grants SET uses = uses + 1, last_used_at = ? WHERE id = ?').run(at, grantId);
}

export function endGrant(db, taskId, grantId, at = Date.now()) {
  const r = db.prepare('UPDATE grants SET ended_at = ? WHERE id = ? AND task_id = ? AND ended_at IS NULL').run(at, grantId, taskId);
  return r.changes > 0;
}

// Every standing approval ends with its task: Done, or a task that is no longer going.
export function endTaskGrants(db, taskId, at = Date.now()) {
  db.prepare('UPDATE grants SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL').run(at, taskId);
}
