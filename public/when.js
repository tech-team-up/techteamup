// Times on screen, in the install's own time zone (Admin settings > General), from the record's own
// time. Shared by the server views and the live page so both read the same: the server sets the zone
// with setZone, a page reads it from <html data-tz>.
let TZ = (typeof document !== 'undefined' && document.documentElement?.dataset?.tz) || 'UTC';

// One formatter per format, made once per zone: building an Intl.DateTimeFormat (which every
// toLocale*String call with options does) costs far more than using one, and a list
// page formats thousands of times.
const FORMATS = {
  day: { year: 'numeric', month: '2-digit', day: '2-digit' },
  hm: { hour: '2-digit', minute: '2-digit' },
  year: { year: 'numeric' },
  dayMonth: { day: 'numeric', month: 'short' },
  dayMonthYear: { day: 'numeric', month: 'short', year: 'numeric' },
  parts: { year: 'numeric', month: 'numeric', day: 'numeric' },
  weekdayDayMonth: { weekday: 'long', day: 'numeric', month: 'short' },
  weekdayDayMonthYear: { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' },
  weekday: { weekday: 'long' },
  longDate: { day: 'numeric', month: 'long', year: 'numeric' },
  fullTime: { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' },
};
let made = null;
const fm = () => (made ||= Object.fromEntries(Object.entries(FORMATS).map(([k, o]) => [k, new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...o })])));
export const zoneOf = () => TZ;
export function setZone(zone) {
  if (zone && zone !== TZ) {
    TZ = zone;
    made = null;
  }
}

// Records may hold a number or a date string, as new Date() takes either.
const at = (ms) => (typeof ms === 'number' ? ms : new Date(ms));
const dayKey = (ms) => fm().day.format(at(ms));
export const hm = (ms) => (ms ? fm().hm.format(at(ms)) : '');

// "11:40" today, "Yesterday 18:05", "20 Oct" (or "20 Oct 18:05" with time), year when not this year.
export function stamp(ms, { time = false, nowMs = Date.now() } = {}) {
  if (!ms) return '';
  const day = dayKey(ms);
  if (day === dayKey(nowMs)) return hm(ms);
  if (day === dayKey(nowMs - 86400_000)) return `Yesterday ${hm(ms)}`;
  const date = (fm().year.format(at(ms)) === fm().year.format(at(nowMs)) ? fm().dayMonth : fm().dayMonthYear).format(at(ms));
  return time ? `${date} ${hm(ms)}` : date;
}

// The UK day a time falls on, for headings over a list of coming times: "Today",
// "Tomorrow", "Thursday 23 Oct" (with the year when not this year).
const ukParts = (ms) => {
  const p = Object.fromEntries(fm().parts.formatToParts(at(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day };
};
export function dayLabel(ms, nowMs = Date.now()) {
  if (!ms) return '';
  const now = ukParts(nowMs);
  // Noon UTC is the same calendar day in the UK all year, so this is tomorrow even on a 25-hour day.
  const tomorrow = Date.UTC(now.y, now.m - 1, now.d + 1, 12);
  const day = dayKey(ms);
  if (day === dayKey(nowMs)) return 'Today';
  if (day === dayKey(tomorrow)) return 'Tomorrow';
  return (ukParts(ms).y === now.y ? fm().weekdayDayMonth : fm().weekdayDayMonthYear).format(at(ms)).replace(',', '');
}

// How long until a coming time: "in 12 min", "in 2 h 5 min", "due now"; nothing past a day.
export function until(ms, nowMs = Date.now()) {
  const m = Math.ceil((ms - nowMs) / 60000);
  if (m <= 0) return 'due now';
  if (m < 60) return `in ${m} min`;
  if (m >= 1440) return '';
  return `in ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

// The full time, shown on hover: "Tuesday 20 October 2026, 18:05:12 BST".
export function fullStamp(ms) {
  if (!ms) return '';
  const d = at(ms);
  return `${fm().weekday.format(d)} ${fm().longDate.format(d)}, ${fm().fullTime.format(d)}`;
}

// A <time> element: short text, full time on hover, machine time in datetime.
// short: 'clock' = time only (inside a block that already shows the day), default = date and time.
export function timeTag(ms, { cls = 't', short = false, nowMs = Date.now() } = {}) {
  if (!ms) return '';
  const text = short ? hm(ms) : stamp(ms, { time: true, nowMs });
  return `<time class="${cls}" datetime="${new Date(ms).toISOString()}" title="${fullStamp(ms)}">${text}</time>`;
}
