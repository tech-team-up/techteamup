import { appClock, zoned } from './clock.js';
// Snooze: a task waiting on the owner (a question, or work ready for review) leaves Needs you
// until the next morning, UK time, then comes back on its own and alerts again.
export const WAKE_HOUR = 8;
// Snoozing in the small hours means "this coming morning", not the morning after.
const SMALL_HOURS = 5;
const DAY = 86400_000;

const fmt = zoned({ year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }, 'en-GB');
function parts(ms) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).filter((x) => x.type !== 'literal').map((x) => [x.type, Number(x.value)]));
  return p;
}
export const ukParts = parts;

// A UK wall-clock time as a timestamp (correct either side of the clock change).
export function ukToMs(y, m, d, h, min = 0) {
  const want = Date.UTC(y, m - 1, d, h, min);
  let ms = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(ms);
    const diff = want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    if (!diff) break;
    ms += diff;
  }
  return ms;
}

// When a snooze made now ends: 8am tomorrow, UK time.
export function snoozeEnd(nowMs = Date.now()) {
  const p = parts(nowMs);
  const day = new Date(Date.UTC(p.year, p.month - 1, p.day + (p.hour < SMALL_HOURS ? 0 : 1)));
  return ukToMs(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), WAKE_HOUR);
}

export const SNOOZABLE = ['needs_you', 'review'];
export const isSnoozed = (t, nowMs = Date.now()) => !!t && SNOOZABLE.includes(t.status) && Number(t.snoozed_until || 0) > nowMs;

// "Snoozed until 8am tomorrow" (or today, or a weekday).
export function snoozeLabel(until, nowMs = Date.now()) {
  const a = parts(nowMs);
  const b = parts(until);
  const days = Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY);
  const time = `${b.hour % 12 || 12}${b.minute ? `:${String(b.minute).padStart(2, '0')}` : ''}${b.hour < 12 ? 'am' : 'pm'}`;
  const day = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : new Date(until).toLocaleDateString('en-GB', { timeZone: appClock.zone, weekday: 'long' });
  return `Snoozed until ${time} ${day}`;
}
