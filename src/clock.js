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
