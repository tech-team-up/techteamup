// The buttons on the phone app's alerts (Android app 1.0.3 and later): the same ones a browser's notification has
// (notify.js actionsFor and urgentPayload), pressed without opening the app.
//
// An alert passes through the push relay and Google, so nothing in it can answer anything by itself. It carries a
// random token that names a row here; the app posts the token to POST /api/native/action on the server it is signed in
// to, with its own session. The row says who the alert was for, the sign-in it went to, and exactly which card it
// showed, so a token is useless to anyone else, works once, and stops working when the task moves on, the person signs
// out or a day has passed. The app also sends back a hash of the words it showed and the button pressed (seal), so an
// alert whose words were changed on the way is refused.
//
// A press that passes becomes the request the button on the page makes (server.js), so every rule there applies.
import crypto from 'node:crypto';
import { cardKey } from './cards.js';

export const ALERT_ACTIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS alert_actions (
  token_hash TEXT PRIMARY KEY,
  device_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  session_hash TEXT NOT NULL,
  tag TEXT NOT NULL,
  urgent_id INTEGER,
  card TEXT NOT NULL DEFAULT '',
  buttons TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  press TEXT
);
CREATE INDEX IF NOT EXISTS alert_actions_device ON alert_actions(device_id, tag);
`;

const KEEP_MS = 86400_000;
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('base64url');
// What the person was shown when they pressed: the alert's title and words, and the button's own.
export const sealOf = (title, body, button) => sha(`${title}\n${body}\n${button}`);
// Cut in the middle of an emoji, half of it is left, which can't be sent as text.
const whole = (s) => String(s || '').replace(/[\ud800-\udbff]$/, '');

// The Android app draws these alerts itself from version 3 of its notification code (its user agent says so).
export const drawsButtons = (ua) => Number(/\bAppShellPush\/(\d{1,3})\b/.exec(String(ua || ''))?.[1] || 0) >= 3;

// msg: what is about to go to the device; alert: the same JSON a browser gets. Answers the message with its buttons, or
// as it was (an app that can't show them, an alert with none).
export function withButtons(db, d, msg, alert, at = Date.now()) {
  if (d.platform !== 'android' || !d.buttons || !d.session_hash || d.user_id == null) return msg;
  const actions = (Array.isArray(alert.actions) ? alert.actions : []).slice(0, 2).map((a) => ({ id: a.action, title: whole(a.title) }));
  if (!actions.length) return msg;
  const urgent = alert.urgent ? db.prepare('SELECT id, expires_at FROM urgent_asks WHERE id = ?').get(alert.urgent.id) : null;
  if (alert.urgent && !urgent) return msg;
  const card = urgent ? '' : cardKey(db.prepare('SELECT * FROM tasks WHERE ref = ?').get(msg.tag));
  if (!urgent && !card) return msg;
  const out = { ...msg, title: whole(msg.title), body: whole(msg.body) };
  const buttons = actions.map((a, i) => ({ id: a.id, seal: sealOf(out.title, out.body, a.title), ...(urgent ? { answer: alert.urgent.options[i] } : {}) }));
  const token = crypto.randomBytes(24).toString('base64url');
  // A newer alert for the same thing takes the older one's place on the phone, and its token.
  db.prepare('DELETE FROM alert_actions WHERE expires_at <= ? OR (device_id = ? AND tag = ?)').run(at, d.id, msg.tag);
  db.prepare('INSERT INTO alert_actions (token_hash, device_id, user_id, session_hash, tag, urgent_id, card, buttons, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(sha(token), d.id, d.user_id, d.session_hash, msg.tag, urgent?.id ?? null, card, JSON.stringify(buttons), Math.min(at + KEEP_MS, urgent?.expires_at ?? Infinity));
  return { ...out, actions, action_token: token };
}

const refuse = (status, message) => Object.assign(new Error(message), { status });

// A press, from the person signed in. Answers { done: true } (this same press has already been carried out: the phone
// asked again because the answer got lost) or the page's own request to make: { url, body, finish(ok) }.
export function press(db, b, { userId, sessionHash, at = Date.now() }) {
  const old = 'This alert is out of date.';
  const id = typeof b?.id === 'string' ? b.id.slice(0, 80) : '';
  if (typeof b?.token !== 'string' || !id) throw refuse(400, old);
  const r = db.prepare('SELECT * FROM alert_actions WHERE token_hash = ?').get(sha(b.token));
  if (!r || userId == null || r.user_id !== userId || !sessionHash || r.session_hash !== sessionHash || r.expires_at <= at) throw refuse(409, old);
  const button = JSON.parse(r.buttons).find((x) => x.id === b.action);
  if (!button || button.seal !== b.seal) throw refuse(409, old);
  if (r.press) {
    if (r.press === `${id} ${button.id}`) return { done: true };
    throw refuse(409, "You've already answered this alert.");
  }
  if (r.urgent_id == null && cardKey(db.prepare('SELECT * FROM tasks WHERE ref = ? AND deleted_at IS NULL').get(r.tag)) !== r.card) throw refuse(409, 'This task has moved on since the alert, so nothing was done.');
  db.prepare('UPDATE alert_actions SET press = ? WHERE token_hash = ?').run(`${id} ${button.id}`, r.token_hash);
  const finish = (ok) => ok || db.prepare('UPDATE alert_actions SET press = NULL WHERE token_hash = ?').run(r.token_hash);
  if (r.urgent_id != null) return { url: `/u/${r.urgent_id}/answer`, body: { answer: button.answer, via: 'notification' }, finish };
  const task = `/t/${encodeURIComponent(r.tag)}`;
  if (button.id === 'approve') return { url: `${task}/approve`, body: { card: r.card }, finish };
  return { url: `${task}/snooze`, body: { snooze: 'on' }, finish };
}
