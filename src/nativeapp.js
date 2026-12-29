// The TechTeamUp phone apps (Android and iPhone): a thin native shell that opens this server's own
// pages, whichever server the person chose in the app. This module is the server's side of it:
//
// - Telling the app from a browser: the shell adds `AppShell/techteamup/<version>` to its user agent.
//   Pages answering the app get the shared native bridge and the app glue (public/native-bridge.js,
//   public/app-native.js) and `data-app` on <html>; a browser gets exactly what it got before.
// - Native notifications: the app hands this server its device token (POST /api/native/push-token,
//   the bridge's own convention). The server registers it with a push relay, which gives back an
//   opaque push key, and sends each alert to the relay with that key. The relay speaks to Firebase
//   (Android) and Apple (iPhone), so a self-hosted install needs no account with either. It keeps no
//   message content. PUSH_RELAY_URL picks the relay (default https://push.techteamup.com); 'off'
//   means no native notifications. docs: https://techteamup.com/docs/mobile-app/
import { AsyncLocalStorage } from 'node:async_hooks';
import { cookieName, secureAttr } from './cookies.js';

export const APP_ID = 'com.techteamup.app';
export const DEFAULT_PUSH_RELAY = 'https://push.techteamup.com';
// The shell's user agent mark: AppShell/techteamup/1.0.3 (a short version, nothing else).
const APP_UA = /\bAppShell\/techteamup\/([0-9A-Za-z][0-9A-Za-z.+-]{0,31})/;
export const appVersionOf = (ua) => APP_UA.exec(String(ua || ''))?.[1] || null;

// Requests the app's service worker makes for it don't always carry the app's user agent (Android's web
// view gives service workers its own), so the first page the app gets also sets a cookie that marks
// the app; the app's cookie jar is its own, so a browser never has it.
export const APP_COOKIE = 'ttu_app';
const fromCookie = (header) => new RegExp(`(?:^|;\\s*)${cookieName(APP_COOKIE)}=([0-9A-Za-z][0-9A-Za-z.+-]{0,31})(?:;|$)`).exec(String(header || ''))?.[1] || null;
export const appOf = (req) => appVersionOf(req.headers['user-agent']) || fromCookie(req.headers.cookie);

const store = new AsyncLocalStorage();
// Is the page being made for the phone app? (false outside a request)
export const inApp = () => !!store.getStore()?.app;

// Every HTML page the app is sent carries the bridge and the glue, loaded after the page has been
// read (defer, in order) from the app's own versioned static path, so the page's CSP still holds.
// One place for every page shell (signed-in pages, sign-in, setup, errors), so none is missed.
export function appPages({ asset }) {
  const tags = () => `<script defer src="${asset('native-bridge.js')}"></script><script defer src="${asset('app-native.js')}"></script>`;
  return (req, res, next) => {
    const byAgent = appVersionOf(req.headers['user-agent']);
    const app = byAgent || fromCookie(req.headers.cookie);
    // No Vary: User-Agent: the pages are never shared-cached (they are per person), and the service
    // worker's offline copies are matched by address alone.
    if (!app) return store.run({ app: null }, next);
    if (byAgent && byAgent !== fromCookie(req.headers.cookie)) res.append('Set-Cookie', `${cookieName(APP_COOKIE)}=${byAgent}; Path=/; HttpOnly;${secureAttr()} SameSite=Lax; Max-Age=31536000`);
    const send = res.send.bind(res);
    res.send = (body) => {
      if (typeof body === 'string' && /^\s*<!doctype html/i.test(body) && body.includes('</head>')) {
        body = body.replace(/<html\b/i, '<html data-app="techteamup"').replace('</head>', `${tags()}</head>`);
      }
      return send(body);
    };
    store.run({ app }, next);
  };
}

// --- Devices ----------------------------------------------------------------------------------------
// One row per phone that turned notifications on. user_id: whose phone (the person signed in when it
// registered; signing in as someone else moves it). push_key: what the relay gave for its token
// (NULL until the relay has answered; registered again when a send needs it). session_hash: the
// sign-in it registered under, so signing out on the phone stops its notifications.
export const NATIVE_SCHEMA = `
CREATE TABLE IF NOT EXISTS native_devices (
  id INTEGER PRIMARY KEY,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'ios')),
  token TEXT NOT NULL,
  push_key TEXT,
  user_id INTEGER,
  session_hash TEXT,
  app_version TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_error TEXT,
  UNIQUE (platform, token)
);
CREATE INDEX IF NOT EXISTS native_devices_user ON native_devices(user_id);
`;

export const PLATFORMS = ['android', 'ios'];
export const deviceLabel = (platform) => (platform === 'ios' ? 'iOS app' : 'Android app');
const TOKEN_RE = /^[A-Za-z0-9_:\-.]{16,4096}$/;

export class NativeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- The push relay -----------------------------------------------------------------------------------
// url: PUSH_RELAY_URL as set ('' or unset = the project's relay, 'off' = none).
export function relayUrlOf(raw) {
  const v = raw == null ? '' : String(raw).trim();
  if (/^off$/i.test(v)) return null;
  if (!v) return DEFAULT_PUSH_RELAY;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) return null;
    return u.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function createRelay({ url, fetchImpl = (...a) => fetch(...a), timeoutMs = 8000, log = console } = {}) {
  const base = relayUrlOf(url);
  async function post(path, body) {
    const r = await fetchImpl(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'TechTeamUp' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    let json = null;
    try {
      json = await r.json();
    } catch {
      /* no body */
    }
    return { status: r.status, json };
  }
  return {
    on: !!base,
    url: base,
    // A device token for a push key. Throws when the relay refuses or can't be reached.
    async register(platform, token) {
      if (!base) throw new Error('native push is off');
      const { status, json } = await post('/v1/register', { app: APP_ID, platform, token });
      if (status !== 200 || typeof json?.pushKey !== 'string' || !json.pushKey) throw new Error(`relay register answered ${status}`);
      return json.pushKey;
    },
    // 'sent' | 'gone' (the phone's token is dead: forget the device) | 'limited' | 'failed'
    async send(pushKey, msg) {
      if (!base) return 'failed';
      try {
        const { status } = await post('/v1/send', { pushKey, ...msg });
        if (status === 202 || status === 200) return 'sent';
        if (status === 410) return 'gone';
        if (status === 429) return 'limited';
        return `failed (${status})`;
      } catch (e) {
        return `failed (${e.name === 'TimeoutError' ? 'timed out' : e.message})`;
      }
    },
    async unregister(pushKey) {
      if (!base || !pushKey) return;
      await post('/v1/unregister', { pushKey }).catch((e) => log.error(`push relay unregister: ${e.message}`));
    },
  };
}

// The app handed over its device token (the bridge posts {platform, token, kind, app}).
export async function registerDevice(db, relay, { platform, token, userId, sessionHash = null, appVersion = null, buttons = false, log = console, at = Date.now() }) {
  if (!PLATFORMS.includes(platform)) throw new NativeError(400, 'platform must be android or ios.');
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new NativeError(400, 'Not a device token.');
  if (userId == null) throw new NativeError(401, 'Sign in first.');
  const had = db.prepare('SELECT * FROM native_devices WHERE platform = ? AND token = ?').get(platform, token);
  if (had) {
    db.prepare('UPDATE native_devices SET user_id = ?, session_hash = ?, app_version = COALESCE(?, app_version), buttons = ?, last_seen_at = ? WHERE id = ?').run(userId, sessionHash, appVersion, buttons ? 1 : 0, at, had.id);
  } else {
    db.prepare('INSERT INTO native_devices (platform, token, user_id, session_hash, app_version, buttons, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(platform, token, userId, sessionHash, appVersion, buttons ? 1 : 0, at, at);
  }
  const row = db.prepare('SELECT * FROM native_devices WHERE platform = ? AND token = ?').get(platform, token);
  // reason: why its alerts can't be sent yet, for the app to say (app-native.js).
  if (!relay?.on) return { ok: true, push: false, reason: 'off' };
  if (!row.push_key) await keyFor(db, relay, row, log);
  const push = !!db.prepare('SELECT push_key FROM native_devices WHERE id = ?').get(row.id)?.push_key;
  return push ? { ok: true, push } : { ok: true, push, reason: 'relay' };
}

// The relay's key for a device, registering it now if it has none yet.
async function keyFor(db, relay, row, log = console) {
  if (row.push_key) return row.push_key;
  try {
    const key = await relay.register(row.platform, row.token);
    db.prepare('UPDATE native_devices SET push_key = ?, last_error = NULL WHERE id = ?').run(key, row.id);
    return key;
  } catch (e) {
    db.prepare('UPDATE native_devices SET last_error = ? WHERE id = ?').run(String(e.message).slice(0, 200), row.id);
    log.error(`push relay: could not register a ${deviceLabel(row.platform)}: ${e.message}`);
    return null;
  }
}

// Devices as the notifier's filters see a browser subscription: whose (user_id) and what kind of
// device (an app counts as a phone for quiet hours).
export const nativeDevices = (db) => db.prepare('SELECT * FROM native_devices').all().map((r) => ({ ...r, device: deviceLabel(r.platform), native: true }));

// One alert to one phone through the relay. body: the same JSON a browser gets.
export async function sendToDevice(db, relay, d, msg, log = console) {
  const key = await keyFor(db, relay, d, log);
  if (!key) return false;
  const r = await relay.send(key, msg);
  if (r === 'sent') {
    db.prepare('UPDATE native_devices SET last_ok_at = ?, last_error = NULL WHERE id = ?').run(Date.now(), d.id);
    return true;
  }
  if (r === 'gone') {
    db.prepare('DELETE FROM native_devices WHERE id = ?').run(d.id);
    log.log(`push: ${d.device || deviceLabel(d.platform)} no longer takes notifications (relay said gone), removed`);
    return false;
  }
  db.prepare('UPDATE native_devices SET last_error = ? WHERE id = ?').run(r.slice(0, 200), d.id);
  log.error(`push not sent: ${msg.tag} -> ${d.device || deviceLabel(d.platform)} (${r})`);
  return false;
}

// Signing out on a phone stops that phone's notifications.
export function forgetSession(db, relay, sessionHash) {
  if (!sessionHash) return 0;
  const rows = db.prepare('SELECT * FROM native_devices WHERE session_hash = ?').all(sessionHash);
  for (const r of rows) relay?.unregister(r.push_key);
  return db.prepare('DELETE FROM native_devices WHERE session_hash = ?').run(sessionHash).changes;
}

// A person's devices, all gone (their account was deleted).
export function forgetPerson(db, relay, userId) {
  const rows = db.prepare('SELECT * FROM native_devices WHERE user_id = ?').all(userId);
  for (const r of rows) relay?.unregister(r.push_key);
  return db.prepare('DELETE FROM native_devices WHERE user_id = ?').run(userId).changes;
}
