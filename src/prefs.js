// My settings: what each person decides for themselves.
//   name           users.name (people.js)
//   quiet hours    quiet.js (their phone stays quiet outside their working hours)
//   alerts         which reach them: something needs them, work ready for their review, messages and
//                  tasks handed to them. Urgent requests (a code or a confirm-now) always do.
//   telegram       how: app notifications on every device they turned them on, and Telegram as well
//                  ('always'), only when app notifications have not reached them lately ('backup'),
//                  or never ('off'); with their own chat ID. Needs the Telegram connection.
//   email          the same choice for email (backup by default), to their own sign-in address.
//                  Needs the Email connection.
//   undo           a tapped yes waits a few seconds, with Undo, before it starts anything (heldyes.js).
//   follow         how closely they follow tasks they watch: every update, status changes, or only
//                  when one is finished.
// Stored in user_prefs (quiet.js has the table and the account owner's row 0). Missing values read as
// the defaults, which are what a single-owner install always did.
import { readPrefsRaw, writePrefsRaw, checkQuiet, readQuiet, DEFAULT_QUIET } from './quiet.js';

export const ALERT_KINDS = Object.freeze({
  needs: 'Something needs me (a question or an approval)',
  review: 'Work is ready for my review',
  messages: 'Someone writes to me on a task, or hands one to me',
});
export const TELEGRAM_WHEN = Object.freeze({
  backup: 'Only when app notifications have not reached me lately',
  always: 'Always, as well as app notifications',
  off: 'Never',
});
export const EMAIL_WHEN = TELEGRAM_WHEN;
export const FOLLOW = Object.freeze({
  all: 'Every update',
  status: 'When its status changes',
  done: 'Only when it is finished',
});
export const DEFAULT_PREFS = Object.freeze({
  alerts: Object.freeze({ needs: true, review: true, messages: true }),
  telegram: Object.freeze({ chat: '', when: 'backup' }),
  email: Object.freeze({ when: 'backup' }),
  follow: 'status',
  undo: true,
});

export function readPrefs(db, userId = null) {
  const p = readPrefsRaw(db, userId);
  const alerts = { ...DEFAULT_PREFS.alerts };
  for (const k of Object.keys(ALERT_KINDS)) if (typeof p.alerts?.[k] === 'boolean') alerts[k] = p.alerts[k];
  return {
    quiet: readQuiet(db, userId),
    alerts,
    telegram: { chat: String(p.telegram?.chat || ''), when: TELEGRAM_WHEN[p.telegram?.when] ? p.telegram.when : DEFAULT_PREFS.telegram.when },
    email: { when: EMAIL_WHEN[p.email?.when] ? p.email.when : DEFAULT_PREFS.email.when },
    follow: FOLLOW[p.follow] ? p.follow : DEFAULT_PREFS.follow,
    undo: typeof p.undo === 'boolean' ? p.undo : DEFAULT_PREFS.undo,
  };
}

const bad = (m) => Object.assign(new Error(m), { status: 400 });
// A Telegram chat ID: a number (groups are negative), or a public channel's @name.
export const validChat = (s) => /^-?\d{3,20}$/.test(s) || /^@[A-Za-z0-9_]{5,32}$/.test(s);

// Checks and saves what My settings sent; throws a plain message when something can't be used.
export function savePrefs(db, userId, input = {}) {
  const quiet = input.quiet ? checkQuiet(input.quiet) : readQuiet(db, userId);
  const alerts = {};
  for (const k of Object.keys(ALERT_KINDS)) alerts[k] = !!input.alerts?.[k];
  const chat = String(input.telegram?.chat ?? '').trim();
  if (chat && !validChat(chat)) throw bad('A Telegram chat ID is a number, like 123456789.');
  const when = String(input.telegram?.when || DEFAULT_PREFS.telegram.when);
  if (!TELEGRAM_WHEN[when]) throw bad('Pick when Telegram is used.');
  const emailWhen = String(input.email?.when || readPrefs(db, userId).email.when);
  if (!EMAIL_WHEN[emailWhen]) throw bad('Pick when email is used.');
  const follow = String(input.follow || DEFAULT_PREFS.follow);
  if (!FOLLOW[follow]) throw bad('Pick how closely to follow tasks you watch.');
  const p = { ...readPrefsRaw(db, userId), quiet, alerts, telegram: { chat, when }, email: { when: emailWhen }, follow, undo: typeof input.undo === 'boolean' ? input.undo : readPrefs(db, userId).undo };
  writePrefsRaw(db, userId, p);
  return readPrefs(db, userId);
}

// An older install's Telegram chat (TELEGRAM_ALERT_CHAT_ID) was the account owner's: moved into their
// settings once, when they have none yet.
export function migrateTelegramChat(db, env = process.env) {
  const chat = String(env.TELEGRAM_ALERT_CHAT_ID || '').trim();
  if (!chat) return false;
  const p = readPrefsRaw(db, null);
  if (p.telegram?.chat) return false;
  writePrefsRaw(db, null, { ...p, telegram: { chat, when: p.telegram?.when || DEFAULT_PREFS.telegram.when } });
  return true;
}

export { DEFAULT_QUIET };
