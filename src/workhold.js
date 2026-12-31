// Hold all work: the owner's one switch for everything the assistant does. Turned on,
// whatever is running stops (a task's turn, helpers and workers through the task's own pause, a
// routine run through its next beat) and nothing starts by itself: task turns, reviews, nudges,
// routine notes, delays ending, new tasks and routine runs all wait in the run line. Turned off
// (by the owner, or when the end time they chose passes), the tasks it paused carry on and the line
// moves again. Anything the owner does himself goes ahead meanwhile: Resume on a task, Run now in
// the line, a message on a task or a task he files from the Ask box. Such a task stays let through
// for the rest of the hold (tasks.owner_resumed_at at or after the hold's start).
//
// It replaces the separate Claude usage hold: that was a marker in meta
// set by an incident controller cron that paused every task and job one by one from outside the
// app. Holding everything until Claude is back is now this switch, with the next Claude reset as
// the suggested end time.
//
// Kept in meta as JSON: { since, until (ms or null), note, by, routines: [session ids let through] }.
// Its own pauses carry via 'hold' in the pause note, so the owner's own pauses and delays are never
// lifted by it.
import { isPaused, parseUntil, pauseNote, ukWhen } from './pause.js';
import { appClock } from './clock.js';

const KEY = 'work_hold';
const LAST = 'work_hold_last';
const OLD_KEY = 'claude_usage_hold';
export const HOLD_VIA = 'hold';
// The furthest ahead an end time may be set: a hold meant to last longer has no end time.
export const MAX_HOLD_MS = 31 * 86400_000;

const read = (db, key) => {
  try {
    return JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value || 'null');
  } catch {
    return null;
  }
};

export function workHold(db) {
  const v = read(db, KEY);
  if (!v || !Number.isFinite(v.since)) return null;
  return { since: v.since, until: Number.isFinite(v.until) ? v.until : null, note: String(v.note || ''), by: String(v.by || 'owner'), routines: Array.isArray(v.routines) ? v.routines.map(String) : [] };
}

export function saveHold(db, hold) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(hold));
  return workHold(db);
}

// The hold ends: gone from meta, and the last one kept for the record (when, how).
export function endHold(db, record) {
  db.transaction(() => {
    db.prepare('DELETE FROM meta WHERE key = ?').run(KEY);
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(LAST, JSON.stringify(record));
  })();
}
export const lastHold = (db) => read(db, LAST);

// A Claude usage hold left in meta by the old incident controller becomes this hold, open-ended
// (the controller's no-clock rule), so nothing it held is let go by the change.
export function migrateUsageHold(db) {
  const old = read(db, OLD_KEY);
  if (!old) return;
  if (!workHold(db) && Number.isFinite(old.since)) saveHold(db, { since: old.since, until: null, note: 'Claude usage hold', by: 'controller', routines: [] });
  db.prepare('DELETE FROM meta WHERE key = ?').run(OLD_KEY);
}

// The owner let this task through during this hold (Resume, Run now, a message, an Ask).
export const holdExempt = (task, hold) => !!hold && Number(task?.owner_resumed_at || 0) >= hold.since;

// Whether a pause on a task is the hold's own, not one a person put there.
export const pausedByHold = (task) => isPaused(task) && !!pauseNote(task).hold;

// The step booked on a held task (repeats.js) that should have run by now, in words for its card; '' when there is none.
export const heldStep = (task, nowMs = Date.now()) => (task?.held_step_due && (!isPaused(task) || pausedByHold(task)) ? `The step booked for ${ukWhen(task.held_step_due, nowMs)} hasn't run, because all work is on hold` : '');

// When a hold may end: a quick choice or picker value as for a delay (pause.js parseUntil), more
// than a minute ahead and within MAX_HOLD_MS. Empty = no end time.
export function holdUntil(v, nowMs = Date.now()) {
  if (v == null || v === '') return null;
  const at = parseUntil(v, nowMs);
  if (at <= nowMs + 60_000) throw Object.assign(new Error(`The end time ${at <= nowMs ? 'has passed' : 'is less than a minute away'} (${ukWhen(at, nowMs)} ${appClock.label}).`), { status: 400 });
  if (at > nowMs + MAX_HOLD_MS) throw Object.assign(new Error('The end time is more than a month away. Leave it empty to hold until you turn it off.'), { status: 400 });
  return at;
}

// The suggested end time: the next Claude reset the usage host knows of, i.e. the soonest time a
// Claude account at its limit comes back (its own until, from the provider's reading). null when
// no reading is current or no Claude account is at its limit (nothing known to wait for).
export function nextReset(u, nowMs = Date.now()) {
  const times = (u?.accounts || [])
    .filter((a) => a.claude && a.state && a.until)
    .map((a) => Date.parse(a.until))
    .filter((t) => Number.isFinite(t) && t > nowMs + 60_000 && t <= nowMs + MAX_HOLD_MS);
  return times.length ? Math.min(...times) : null;
}

// Said in the run instructions of a task the owner let through during a hold. Which model
// answers is the agent's own business, so the turn carries on with whatever does and never waits for
// one or holds itself again.
export function holdInstructions(task, hold) {
  if (!holdExempt(task, hold)) return '';
  return 'All other work is on hold right now (the owner\'s Hold all work switch). The owner let THIS task through by hand, so carry on with it: do not pause it, wait for the hold to end, wait for a particular model, or ask for the same exception again. If your usual model is out, your fallback carries the turn. Restart only this task\'s own work. Leave every other task, routine and schedule held, and any review or approval already required for this work still applies.';
}
