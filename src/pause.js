// Pause and Delay: the owner stops a task's work now. Pause holds it until they resume it;
// Delay holds it until a time, then it carries on by itself. Either way everything going on
// for the task stops at once (its run, its helpers, its workers, its scheduled checks) and
// nothing the app would start by itself (a nudge, a review, helpers' results, a worker ending)
// starts while it is held. Stored as an overlay on the task's status (paused_at, paused_until,
// paused_note), like a snooze, so the status and any question stay as they were.
import { WAKE_HOUR, ukParts, ukToMs } from './snooze.js';
import { appClock, localeDate } from './clock.js';

const DAY = 86400_000;
export const HOUR = 3600_000;

export const isPaused = (t) => !!t && (t.status !== 'done' || pauseNote(t).via === 'hold') && t.status !== 'chat' && Number(t.paused_at || 0) > 0;

export function pauseNote(t) {
  try {
    const v = JSON.parse(t?.paused_note || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

// The stop its agent still has to take ({ since, tries, next_at, why }), or null: everything it was asked to
// stop has been told. tries: how many times it didn't get through.
export function stopOwed(t) {
  try {
    return JSON.parse(t?.stopping || 'null');
  } catch {
    return null;
  }
}

// What the task page says of work a stop hasn't ended. workers: the task's own, each with its status now, so a
// worker is only ever called stopped once it has ended. '' when there is nothing to say.
export function stopLine(t, workers = [], { agent = 'the assistant', nowMs = Date.now() } = {}) {
  const owed = stopOwed(t);
  const going = workers.filter((w) => w.kind !== 'cron_job' && w.status === 'running').map((w) => `“${w.title}”`);
  // Several are listed by name in the rows under it.
  const left = going.length > 1 ? `${going.length} jobs are still running.` : going.length ? `Still running: ${going[0]}.` : '';
  if (!owed) return left;
  if (!owed.tries) return 'Stopping what was running…';
  const again = owed.next_at > nowMs ? `Trying again at ${clock(owed.next_at)}.` : 'Trying again now.';
  return `The message to stop hasn’t reached ${agent} yet. ${left || 'What it was doing may still be running.'} ${again}`;
}

const clock = (ms) => {
  const p = ukParts(ms);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
};

// "today 17:20", "tomorrow 08:00", "Mon 27 Oct 08:00" (UK time).
export function ukWhen(ms, nowMs = Date.now()) {
  const a = ukParts(nowMs);
  const b = ukParts(ms);
  const days = Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY);
  if (days === 0) return `today ${clock(ms)}`;
  if (days === 1) return `tomorrow ${clock(ms)}`;
  const d = localeDate(ms, 'en-GB', { timeZone: appClock.zone, weekday: 'short', day: 'numeric', month: 'short', ...(Math.abs(days) > 300 ? { year: 'numeric' } : {}) }); // the year only when the day alone could be this year's
  return `${d.replace(',', '')} ${clock(ms)}`;
}

// Hold check: a pause with no end date comes back to the owner after a week, at 8am UK, as
// a question (carry on, keep holding, or drop it), so nothing put on hold is forgotten. Open-ended
// pauses never resurfaced before, so tasks could sit held for days, some of them already meant
// to be dropped. A week, so nothing held goes more than a week without the owner seeing it.
export const HOLD_DAYS = 7;
export const HOLD_KEEP = 'Keep holding';
export const HOLD_OPTIONS = ['Carry on', HOLD_KEEP, 'Drop it'];
export function holdCheckAt(fromMs = Date.now(), days = HOLD_DAYS) {
  const p = ukParts(fromMs);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return ukToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), WAKE_HOUR);
}
// Held, and its hold check has put the question to the owner: it shows where they act on it.
export const holdAsked = (t) => isPaused(t) && Number(t.hold_asked_at || 0) > 0;

// The line on lists and the task page.
export function pauseLabel(t, nowMs = Date.now()) {
  if (!isPaused(t)) return '';
  return t.paused_until ? `Delayed until ${ukWhen(t.paused_until, nowMs)}` : `Paused since ${ukWhen(t.paused_at, nowMs)}`;
}

// The quick delay choices: an hour, 8am tomorrow, 8am Monday (UK time).
export function delayChoices(nowMs = Date.now()) {
  const p = ukParts(nowMs);
  const at8 = (addDays) => {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + addDays));
    return ukToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), WAKE_HOUR);
  };
  const dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(); // 0 Sunday
  const toMonday = ((8 - dow) % 7) || 7;
  return [
    { key: 'hour', label: '1 hour', at: nowMs + HOUR },
    { key: 'tomorrow', label: 'Tomorrow 8am', at: at8(1) },
    { key: 'monday', label: 'Monday 8am', at: at8(toMonday) },
  ];
}

// When a delay asked for ends: a quick choice, an ISO time with a timezone, a time in ms, or a
// browser date-time picker value ("2026-10-27T09:00", read as UK time). Throws on anything else.
export function parseUntil(v, nowMs = Date.now()) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  const choice = delayChoices(nowMs).find((c) => c.key === s);
  if (choice) return choice.at;
  const local = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/);
  if (local) return ukToMs(+local[1], +local[2], +local[3], +local[4], +local[5]);
  const ms = Date.parse(s);
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(s) || !Number.isFinite(ms)) throw new Error('until must be a time with a timezone, e.g. 2026-10-27T09:00:00+00:00 (or leave it out to pause until resumed).');
  return ms;
}

// The owner's message asks to stop, pause, hold off or put something off. Said while a turn is
// going, the turn is cut short so the message reaches the assistant now instead of after the turn
// has finished the very work it asks to stop. A false match only costs the turn restarting with
// the message in front of it.
export const PAUSE_WORDS = /\b(pause|paused|pausing|stop|stopped|halt|hold (?:off|on|it|this|that|fire)|on hold|put (?:it|this|that) on hold|delay|delayed|postpone|defer|wait (?:until|till|til|for)|leave (?:it|this|that) (?:until|till|for)|not (?:yet|now|today)|cancel)\b/i;
export const asksToPause = (text) => PAUSE_WORDS.test(String(text || ''));
