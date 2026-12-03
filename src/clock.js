// The install's clock and language (Admin settings > General): the time zone every time on screen,
// in alerts and in the agent's rules is read in, the short name that time goes by ("UK", "New York"),
// and the language the agent replies in. One set for the whole install, kept in meta 'clock'.
import { setZone } from '../public/when.js';

export const appClock = { zone: 'UTC', label: 'UTC', language: 'English' };
export const LABEL_MAX = 30;
export const LANGUAGE_MAX = 40;

const validZone = (z) => {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: z });
    return true;
  } catch {
    return false;
  }
};
// "America/New_York" -> "New York": the short name a zone gets until someone names it.
export const cityOf = (zone) => String(zone || '').split('/').pop().replace(/_/g, ' ');
export const zoneList = () => (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [appClock.zone]);
// The host's own zone, for a new install.
export const hostZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function setClock({ zone, label, language } = {}) {
  if (zone && validZone(zone)) appClock.zone = zone;
  appClock.label = String(label || '').trim().slice(0, LABEL_MAX) || cityOf(appClock.zone);
  if (language) appClock.language = String(language).trim().slice(0, LANGUAGE_MAX);
  setZone(appClock.zone);
  formats.clear();
}

// A formatter on the install's clock, made once per zone and options (they are costly to build).
const formats = new Map();
export function zoned(opts, lang = 'en-GB') {
  const get = () => {
    const k = `${appClock.zone}|${lang}|${JSON.stringify(opts)}`;
    let f = formats.get(k);
    if (!f) formats.set(k, (f = new Intl.DateTimeFormat(lang, { ...opts, timeZone: appClock.zone })));
    return f;
  };
  return { format: (d) => get().format(d), formatToParts: (d) => get().formatToParts(d) };
}

const bad = (m) => Object.assign(new Error(m), { status: 400 });

// What Admin settings > General sent; throws a plain message when something can't be used.
export function saveClock(db, input = {}) {
  const zone = String(input.zone || '').trim();
  if (!validZone(zone)) throw bad('Pick a time zone from the list.');
  const language = String(input.language || '').replace(/\s+/g, ' ').trim();
  if (!language) throw bad('Say which language replies are in, e.g. English.');
  if (language.length > LANGUAGE_MAX) throw bad(`The language is ${LANGUAGE_MAX} characters at most.`);
  const label = String(input.label || '').replace(/\s+/g, ' ').trim();
  if (label.length > LABEL_MAX) throw bad(`The short name is ${LABEL_MAX} characters at most.`);
  const value = { zone, label: label || cityOf(zone), language };
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('clock', JSON.stringify(value));
  setClock(value);
  return { ...appClock };
}

// The saved clock, at start-up. An install made before the clock could be set always showed UK time
// in UK English, so one with work in it and no clock saved keeps exactly that; a new one starts on
// its host's zone.
export function loadClock(db) {
  let saved;
  try {
    saved = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'clock'").get()?.value || 'null');
  } catch {
    saved = null;
  }
  if (!saved) {
    const older = db.prepare('SELECT 1 FROM tasks LIMIT 1').get();
    saved = older ? { zone: 'Europe/London', label: 'UK', language: 'UK English' } : { zone: hostZone(), label: '', language: 'English' };
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING').run('clock', JSON.stringify({ ...saved, label: saved.label || cityOf(saved.zone) }));
  }
  setClock(saved);
  return { ...appClock };
}

// Formatters made once and kept (SYS-1363). Building an Intl.DateTimeFormat or NumberFormat, which
// every toLocale*String call with options does, costs far more than using one: the process map built
// thousands per page (ukOffset alone was two thirds of /processes and /overview, 0.5-0.9 s of the
// app's only thread each). Everything in src/ formats dates and numbers through these
// (test/cpu-freezes.test.js fails on a new one made per call).
const made = new Map();
const keyOf = (kind, lang, opts) => `${kind}|${lang}|${JSON.stringify(opts || {})}`;
// The same Intl.DateTimeFormat as new Intl.DateTimeFormat(lang, opts), made once per lang and options.
export function formatter(lang = 'en-GB', opts = {}) {
  const k = keyOf('d', lang, opts);
  let f = made.get(k);
  if (!f) made.set(k, (f = new Intl.DateTimeFormat(lang, opts)));
  return f;
}
export function numberFormatter(lang = 'en-GB', opts = {}) {
  const k = keyOf('n', lang, opts);
  let f = made.get(k);
  if (!f) made.set(k, (f = new Intl.NumberFormat(lang, opts)));
  return f;
}
// What Date's toLocaleDateString / toLocaleTimeString / toLocaleString add when no date or time part
// is asked for (ECMA-402 ToDateTimeOptions), so these give exactly the same text as those calls.
const DATE_PARTS = ['weekday', 'year', 'month', 'day'];
const TIME_PARTS = ['dayPeriod', 'hour', 'minute', 'second', 'fractionalSecondDigits'];
function withDefaults(opts = {}, required, defaults) {
  let need = true;
  if ((required === 'date' || required === 'any') && DATE_PARTS.some((p) => opts[p] !== undefined)) need = false;
  if ((required === 'time' || required === 'any') && TIME_PARTS.some((p) => opts[p] !== undefined)) need = false;
  if (opts.dateStyle !== undefined || opts.timeStyle !== undefined) need = false;
  if (!need) return opts;
  const o = { ...opts };
  if (defaults === 'date' || defaults === 'all') Object.assign(o, { year: 'numeric', month: 'numeric', day: 'numeric' });
  if (defaults === 'time' || defaults === 'all') Object.assign(o, { hour: 'numeric', minute: 'numeric', second: 'numeric' });
  return o;
}
const asDate = (d) => (d instanceof Date ? d : new Date(d));
// localeDate(d, lang, opts) === new Date(d).toLocaleDateString(lang, opts), and so on.
export const localeDate = (d, lang = 'en-GB', opts = {}) => formatter(lang, withDefaults(opts, 'date', 'date')).format(asDate(d));
export const localeTime = (d, lang = 'en-GB', opts = {}) => formatter(lang, withDefaults(opts, 'time', 'time')).format(asDate(d));
export const localeString = (d, lang = 'en-GB', opts = {}) => formatter(lang, withDefaults(opts, 'any', 'all')).format(asDate(d));
export const localeNumber = (n, lang = 'en-GB', opts = {}) => numberFormatter(lang, opts).format(n);
