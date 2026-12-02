// Quiet hours, per person: outside someone's working hours their phone is not
// buzzed. Everything still lands in the app as usual; urgent requests (codes, confirm now) always come
// through. What was held is told in one notification when their hours start (or, with summary off,
// just waits in the app). Times are UK local (Europe/London), so they follow the clocks changing.
//
// Each person's setting is part of their My settings (table user_prefs, see prefs.js; the account
// owner's row is 0, as NULL means the account owner elsewhere). What was held since their last
// summary is kept in meta: quiet_held / quiet_summary for the account owner (the names from before
// people existed), quiet_held:<id> / quiet_summary:<id> for anyone else.
import { accountOwnerId } from './people.js';
import { zoned } from './clock.js';

export const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
// Off until the person turns it on; these are the hours the page offers first.
export const DEFAULT_QUIET = { on: false, days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00', summary: true };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const ukParts = zoned({ weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, 'en-GB');

// Day 1-7 (Mon-Sun) and HH:MM in UK time.
export function ukNow(at = Date.now()) {
  const p = Object.fromEntries(ukParts.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { day: DAY_NAMES.indexOf(p.weekday) + 1, time: `${p.hour}:${p.minute}` };
}

// Phones (the devices quiet hours keep silent): Android and iPhone/iPad.
export const isPhone = (device) => /^(Android|iOS)\b/.test(String(device || ''));

export const PREFS_SCHEMA = `
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id INTEGER PRIMARY KEY,
  prefs TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
`;
const made = new WeakSet();
const ensure = (db) => {
  if (made.has(db)) return;
  db.exec(PREFS_SCHEMA);
  made.add(db);
};
// Whose row: the account owner (or nobody given) is 0.
export const prefsId = (db, userId) => (userId == null || Number(userId) === accountOwnerId(db) ? 0 : Number(userId));
export const isAccountOwner = (db, userId) => prefsId(db, userId) === 0;

export function readPrefsRaw(db, userId = null) {
  ensure(db);
  try {
    return JSON.parse(db.prepare('SELECT prefs FROM user_prefs WHERE user_id = ?').get(prefsId(db, userId))?.prefs || '{}') || {};
  } catch {
    return {};
  }
}
export function writePrefsRaw(db, userId, prefs) {
  ensure(db);
  db.prepare('INSERT INTO user_prefs (user_id, prefs, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs, updated_at = excluded.updated_at').run(prefsId(db, userId), JSON.stringify(prefs), Date.now());
}

export function readQuiet(db, userId = null) {
  const v = readPrefsRaw(db, userId).quiet;
  return v && typeof v === 'object' ? { ...DEFAULT_QUIET, ...v } : { ...DEFAULT_QUIET };
}

// Checks a setting; throws a plain message when it can't be used.
export function checkQuiet(input) {
  const days = [...new Set([].concat(input?.days ?? []).map(Number))].filter((d) => d >= 1 && d <= 7).sort();
  const q = { on: !!input?.on, days, start: String(input?.start || ''), end: String(input?.end || ''), summary: !!input?.summary };
  if (!TIME.test(q.start) || !TIME.test(q.end)) throw Object.assign(new Error('Pick a start and end time.'), { status: 400 });
  if (q.start >= q.end) throw Object.assign(new Error('Working hours must end after they start.'), { status: 400 });
  if (q.on && !q.days.length) throw Object.assign(new Error('Pick at least one working day.'), { status: 400 });
  return q;
}

export function saveQuiet(db, input, userId = null) {
  const q = checkQuiet(input);
  writePrefsRaw(db, userId, { ...readPrefsRaw(db, userId), quiet: q });
  return q;
}

// Before people had their own settings the account owner's quiet hours were meta.quiet_hours: moved
// into their settings once, at start-up.
export function migrateQuiet(db) {
  ensure(db);
  const old = db.prepare("SELECT value FROM meta WHERE key = 'quiet_hours'").get();
  if (!old) return false;
  db.transaction(() => {
    const p = readPrefsRaw(db, null);
    if (!p.quiet) {
      try {
        const v = JSON.parse(old.value || 'null');
        if (v) writePrefsRaw(db, null, { ...p, quiet: { ...DEFAULT_QUIET, ...v } });
      } catch {
        // unreadable: the default stands
      }
    }
    db.prepare("DELETE FROM meta WHERE key = 'quiet_hours'").run();
  })();
  return true;
}

// Is it outside working hours right now?
export function isQuiet(q, at = Date.now()) {
  if (!q?.on) return false;
  const { day, time } = ukNow(at);
  return !(q.days.includes(day) && time >= q.start && time < q.end);
}

const metaKey = (db, base, userId) => (isAccountOwner(db, userId) ? base : `${base}:${Number(userId)}`);
const readList = (db, key) => {
  try {
    return JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value || '[]');
  } catch {
    return [];
  }
};
const writeList = (db, key, list) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify([...new Set(list)]));

export const heldRefs = (db, userId = null) => readList(db, metaKey(db, 'quiet_held', userId));
export const setHeld = (db, refs, userId = null) => writeList(db, metaKey(db, 'quiet_held', userId), refs);
export const summaryRefs = (db, userId = null) => readList(db, metaKey(db, 'quiet_summary', userId));
export const setSummaryRefs = (db, refs, userId = null) => writeList(db, metaKey(db, 'quiet_summary', userId), refs);
// People with something held (the account owner as null).
export function peopleHolding(db) {
  const out = [];
  for (const r of db.prepare("SELECT key FROM meta WHERE key = 'quiet_held' OR key LIKE 'quiet_held:%'").all()) {
    const id = r.key === 'quiet_held' ? null : Number(r.key.split(':')[1]);
    if (heldRefs(db, id).length) out.push(id);
  }
  return out;
}
// The one notification telling someone what was held: its tag, and whose it is (undefined = not one).
export const SUMMARY_TAG = 'quiet-summary';
export const summaryTagOf = (db, userId = null) => (isAccountOwner(db, userId) ? SUMMARY_TAG : `${SUMMARY_TAG}-${Number(userId)}`);
export function summaryUserOf(tag) {
  if (tag === SUMMARY_TAG) return null;
  const m = /^quiet-summary-(\d+)$/.exec(String(tag));
  return m ? Number(m[1]) : undefined;
}
