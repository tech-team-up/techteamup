// The TechTeamUp push relay: lets any TechTeamUp install (self-hosted or managed) send a phone
// notification to the TechTeamUp store apps. Firebase Cloud Messaging and Apple Push Notification
// service only take messages signed with the app publisher's own keys, so the relay holds those keys
// and forwards. Runs as a Cloudflare Pages function (relay/push/README.md).
//
//   POST /v1/register   {app, platform: android|ios, token} -> 200 {pushKey}
//   POST /v1/send       {pushKey, title, body, url, tag, kind?, badge?, data?, actions? + action_token?} -> 202 {ok} | 410 {error: gone, reason}
//                       (forget the device) | 429 | 400 | 502/503 (try again later)
//   POST /v1/unregister {pushKey} -> 200 {ok}
//   POST /v1/bind       {app, platform, token, claim, srv, label?, several?} -> 200 {pushKey}   (the app itself, never a server)
//   POST /v1/settle     {pushKey, claim} -> 200 {ok}   (the app: a server has its new key, so keys made from the phone's token end)
//   POST /v1/revoke     {pushKey} -> 200 {ok}   (the app: a server was removed, or has a newer key)
//   GET  /healthz       -> 200 {ok, fcm, apns}
//
// An app that can hold several servers binds each one itself, and gives the server the sealed key (v2) where an older app
// gave it the phone's token. The key names the server, so the relay says which server an alert is from and a server can't say
// it is another one, and a server never holds the token. /v1/register answers a v2 key with itself, so servers need no change.
//
// No message, token or name is stored. A pushKey is the device token sealed with AES-GCM under a key only the relay
// holds, so only the relay can open it, nobody can make one for a token that did not register through
// the relay, and the token itself is never handed back. The state is a set of hourly counters
// for the rate limits, and in Workers KV (binding KEYS) which phones bind their own servers and which v2 keys are
// switched off, all under keyed hashes (never the token or the message).
//
// Secrets (Pages > Settings > Variables, encrypted): RELAY_SECRET (any long random string),
// FCM_SERVICE_ACCOUNT (service account JSON allowed to send FCM), APNS_KEY (the .p8 key), APNS_KEY_ID,
// APNS_TEAM_ID. Plain: APPS (comma-separated app ids, default com.techteamup.app).

export const LIMITS = { perKeyHour: 120, perIpHour: 3000 };
export const ANDROID = { channel: 'alerts', icon: 'ic_stat_notify', color: '#07b2d0' };
const DEFAULT_APPS = 'com.techteamup.app';
const MAX_BODY_BYTES = 8192;
const TTL_SECONDS = 86400;

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64url = (bytes) => {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64url = (str) => {
  const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
};

const json = (status, obj, extra = {}) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra },
});

// ---- pushKeys ----------------------------------------------------------------------------------
// Two keys derived from RELAY_SECRET: one seals (AES-GCM), one names a device (HMAC). The seal's IV is
// the start of the device's HMAC, so the same token always gives the same pushKey (register is
// idempotent) and an opened pushKey is checked against it as well as the GCM tag.
const keyCache = new Map();
async function keys(secret) {
  if (!secret || String(secret).length < 32) throw new Error('RELAY_SECRET missing or shorter than 32 characters');
  if (keyCache.has(secret)) return keyCache.get(secret);
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  const derive = (info, alg, usages) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('ttu-push-relay'), info: enc.encode(info) }, base, alg, false, usages);
  const k = {
    seal: await derive('seal v1', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    mac: await derive('mac v1', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
  keyCache.set(secret, k);
  return k;
}

// ---- v2 keys: one server on one phone ------------------------------------------------------------
const OFF_SECONDS = 400 * 86400;
// A key ends before the record that switched it off does, so a server that was removed never gets it back. The app makes
// each one afresh every 30 days it is used.
const KEY_DAYS = 390;
const DAY = 86400_000;
const SRV_RE = /^[a-f0-9]{16}$/;
/** Seals {platform, app, token, srv, label, several} with the day. Never the same key twice: one that was switched off can't come back. */
export async function makeBoundKey(secret, b, now = Date.now()) {
  const k = await keys(secret);
  const plain = enc.encode(JSON.stringify([b.platform, b.app, b.token, b.srv, b.label || '', b.several ? 1 : 0, Math.floor(now / DAY), b64url(crypto.getRandomValues(new Uint8Array(9)))]));
  const iv = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, concat(enc.encode('v2\n'), plain))).slice(0, 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('ttu-push v2') }, k.seal, plain));
  return `v2.${b64url(concat(iv, sealed))}`;
}
async function openBoundKey(secret, pushKey) {
  const k = await keys(secret);
  let raw;
  let plain;
  try {
    raw = unb64url(pushKey.slice(3));
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: enc.encode('ttu-push v2') }, k.seal, raw.slice(12)));
  } catch { return null; }
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, concat(enc.encode('v2\n'), plain)));
  if (b64url(mac.slice(0, 12)) !== b64url(raw.slice(0, 12))) return null;
  const [platform, app, token, srv, label, several, day] = JSON.parse(dec.decode(plain));
  // device: this server on this phone, so one server's alerts can't use up another's hourly limit
  return { app, platform, token, srv, label, several: !!several, day, device: b64url(mac.slice(12, 28)) };
}
const concat = (a, b) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

const PLATFORMS = { android: 'a', ios: 'i' };
const PLATFORM_OF = { a: 'android', i: 'ios' };

/** A device's name for rate limits and the pushKey's IV: HMAC(app, platform, token). */
async function deviceMac(k, app, platform, token) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, enc.encode(`v1\n${app}\n${platform}\n${token}`)));
}

export async function makePushKey(secret, app, platform, token) {
  const k = await keys(secret);
  const iv = (await deviceMac(k, app, platform, token)).slice(0, 12);
  const plain = enc.encode(`${PLATFORMS[platform]}\n${app}\n${token}`);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('ttu-push v1') }, k.seal, plain));
  const out = new Uint8Array(12 + sealed.length);
  out.set(iv); out.set(sealed, 12);
  return `v1.${b64url(out)}`;
}

/** Opens a pushKey: {app, platform, token, device} (v2 also srv, label, several) or null when it was not made by this relay. */
export async function openPushKey(secret, pushKey) {
  if (typeof pushKey !== 'string' || pushKey.length > 6000) return null;
  if (pushKey.startsWith('v2.')) return openBoundKey(secret, pushKey);
  if (!pushKey.startsWith('v1.')) return null;
  const k = await keys(secret);
  let raw;
  try { raw = unb64url(pushKey.slice(3)); } catch { return null; }
  if (raw.length < 12 + 16 + 4) return null;
  const iv = raw.slice(0, 12);
  let plain;
  try {
    plain = dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('ttu-push v1') }, k.seal, raw.slice(12)));
  } catch { return null; }
  const [p, app, token] = plain.split('\n');
  const platform = PLATFORM_OF[p];
  if (!platform || !app || !token) return null;
  const mac = await deviceMac(k, app, platform, token);
  if (b64url(mac.slice(0, 12)) !== b64url(iv)) return null;
  return { app, platform, token, device: b64url(mac.slice(12, 28)) };
}

// ---- input checks ------------------------------------------------------------------------------
export function validToken(platform, token) {
  if (typeof token !== 'string') return false;
  if (platform === 'android') return /^[A-Za-z0-9_:-]{100,4096}$/.test(token);
  if (platform === 'ios') return /^[0-9a-fA-F]{64,200}$/.test(token);
  return false;
}

const apps = (env) => String(env.APPS || DEFAULT_APPS).split(',').map((s) => s.trim()).filter(Boolean);

/** The notification from a send request, or a string saying what is wrong with it. */
export function readMessage(b) {
  const str = (v, max, name, { required = false } = {}) => {
    if (v == null || v === '') { if (required) throw new Error(`${name} is required`); return ''; }
    if (typeof v !== 'string') throw new Error(`${name} must be text`);
    return v.length > max ? `${v.slice(0, max - 1)}…` : v;
  };
  try {
    const m = {
      title: str(b.title, 200, 'title', { required: true }),
      body: str(b.body, 1000, 'body'),
      url: str(b.url, 1000, 'url'),
      tag: [...str(b.tag, 1000, 'tag')].filter((c) => c >= ' ' && c !== '\u007f').join(''),
    };
    // APNs takes a collapse id of up to 64 bytes: shorten a longer tag (no ellipsis, so tags still match)
    while (enc.encode(m.tag).length > 64) m.tag = m.tag.slice(0, -1);
    if (m.url && (!m.url.startsWith('/') || m.url.startsWith('//') || /[\s\\]/.test(m.url))) throw new Error('url must be a path on your server, like /t/ABC-12');
    if (b.badge != null) {
      if (!Number.isInteger(b.badge) || b.badge < 0 || b.badge > 99999) throw new Error('badge must be a whole number from 0 to 99999');
      m.badge = b.badge;
    }
    m.data = {};
    if (b.data != null) {
      if (typeof b.data !== 'object' || Array.isArray(b.data)) throw new Error('data must be an object of text values');
      const entries = Object.entries(b.data);
      if (entries.length > 10) throw new Error('data may hold at most 10 keys');
      for (const [key, val] of entries) {
        if (!/^[a-z][a-z0-9_]{0,39}$/i.test(key) || RESERVED.has(key.toLowerCase()) || key.toLowerCase().startsWith('google') || key.toLowerCase().startsWith('gcm')) throw new Error(`data key "${key}" is not allowed`);
        if (typeof val !== 'string' || val.length > 500) throw new Error(`data.${key} must be text of up to 500 characters`);
        m.data[key] = val;
      }
    }
    m.kind = str(b.kind, 40, 'kind');
    if (b.actions != null || b.action_token != null) Object.assign(m, readActions(b));
    return m;
  } catch (e) {
    return e.message;
  }
}

/** The buttons for an alert, and the token the app hands back to its own server when one is pressed. */
function readActions(b) {
  if (!Array.isArray(b.actions) || b.actions.length < 1 || b.actions.length > 3) throw new Error('actions must be a list of 1 to 3 buttons');
  if (typeof b.action_token !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(b.action_token)) throw new Error('action_token must be 32 to 64 letters, digits, - or _');
  const actions = b.actions.map((a) => {
    if (!a || typeof a !== 'object' || Object.keys(a).sort().join() !== 'id,title') throw new Error('each action is {id, title} and nothing else');
    if (typeof a.id !== 'string' || !/^[a-z][a-z0-9_]{0,19}$/.test(a.id)) throw new Error('an action id is up to 20 small letters, digits or _');
    if (typeof a.title !== 'string' || !a.title.trim() || a.title.length > 40 || [...a.title].some((c) => c < ' ' || c === '\u007f')) throw new Error('an action title is 1 to 40 characters on one line');
    return { id: a.id, title: a.title };
  });
  if (new Set(actions.map((a) => a.id)).size !== actions.length) throw new Error('action ids must differ');
  return { actions, action_token: b.action_token };
}
const RESERVED = new Set(['url', 'title', 'body', 'tag', 'badge', 'aps', 'from', 'message_type', 'collapse_key', 'notification', 'shell', 'srv', 'shell_server', 'actions', 'action_url', 'action_token']);

// ---- what each platform receives -----------------------------------------------------------------
/** What replaces what on the phone: two servers' alerts with the same tag are two alerts. */
const collapse = (tag, from) => {
  let t = tag && from ? `${from.srv}:${tag}` : tag;
  while (t && enc.encode(t).length > 64) t = t.slice(0, -1);
  return t;
};
/** FCM HTTP v1 message for an Android device (a notification the system draws; tap opens data.url). */
export function fcmMessage(token, m, from = null) {
  const data = { ...m.data };
  if (m.url) data.url = m.url;
  if (m.tag) data.tag = m.tag;
  // With buttons, the app draws the notification itself: data only (a server asks for this only from an app that says it can).
  // An app that holds several servers draws every one: it puts its own name for the server on it, and drops one from a
  // server it no longer has.
  if (m.actions || from) {
    Object.assign(data, { shell: '1', title: m.title, body: m.body });
    if (m.actions) Object.assign(data, { actions: JSON.stringify(m.actions), action_token: m.action_token });
    if (from) data.srv = from.srv;
    if (m.badge != null) data.badge = String(m.badge);
    // Firebase keeps only four collapse keys for a phone that is off, so one server's alerts would push out another's. The
    // app replaces an older alert of the same task itself.
    return { message: { token, data, android: { priority: 'HIGH', ttl: `${TTL_SECONDS}s`, ...(m.tag && !from ? { collapse_key: m.tag } : {}) } } };
  }
  return {
    message: {
      token,
      notification: { title: m.title, ...(m.body ? { body: m.body } : {}) },
      data,
      android: {
        priority: 'HIGH',
        ttl: `${TTL_SECONDS}s`,
        ...(m.tag ? { collapse_key: m.tag } : {}),
        notification: {
          channel_id: ANDROID.channel,
          icon: ANDROID.icon,
          color: ANDROID.color,
          default_sound: true,
          ...(m.tag ? { tag: m.tag } : {}),
          ...(m.badge != null ? { notification_count: m.badge } : {}),
        },
      },
    },
  };
}

// Apple's terms for its push service have no data agreement and forbid confidential details about a person in a
// notification. So the words on an iPhone are always these, never a server's: a server only says which (`kind`), and
// one that says nothing, or has not been updated, gets `news`.
export const IPHONE_WORDS = {
  news: 'Something new for you',
  needs_you: 'A task needs you',
  review: 'A task is ready for your review',
  done: 'A task is done',
  task: 'News on a task',
  several: 'Some tasks need you',
  project: 'A project is ready for your review',
  code: 'A code is needed now',
  confirm: 'Something to confirm now',
  test: 'Test alert',
};
// The address and the tag go to Apple as well, so only these shapes do: anything else can hold a name (a project's do).
const TASK = '(?:[A-Z0-9]{1,4}|[A-Z0-9]{1,3}\\d{1,3})-\\d{1,9}'; // capitals, so "project-123" is not one
const PAGE = new RegExp(`^/(t/${TASK}|projects|settings|\\?u=\\d{1,12})?$`);
const TAG = new RegExp(`^(${TASK}|msg-${TASK}-[a-z0-9]{1,24}|urgent-\\d{1,12}|quiet-summary(-\\d{1,12})?)$`);
const forIphone = (m) => ({
  title: IPHONE_WORDS[Object.hasOwn(IPHONE_WORDS, m.kind) ? m.kind : 'news'],
  body: m.kind === 'test' ? 'Your alerts from TechTeamUp reach this device.' : 'Open TechTeamUp to see it',
  url: PAGE.test(m.url || '') ? m.url : '/',
  tag: TAG.test(m.tag || '') ? m.tag : '',
  badge: m.badge,
});

/** APNs request (headers + JSON body) for an iPhone. */
export function apnsRequest(topic, msg, now = Date.now(), from = null) {
  const m = forIphone(msg);
  const key = collapse(m.tag, from);
  const headers = {
    'apns-topic': topic,
    'apns-push-type': 'alert',
    'apns-priority': '10',
    'apns-expiration': String(Math.floor(now / 1000) + TTL_SECONDS),
    ...(key ? { 'apns-collapse-id': key } : {}),
  };
  const body = {
    aps: {
      // the phone's owner's own name for that server, from the app, so two servers' alerts can be told apart
      alert: { title: m.title, ...(from?.label ? { subtitle: from.label } : {}), body: m.body },
      sound: 'default',
      ...(key ? { 'thread-id': key } : {}),
      // The icon has one number. With several servers each alert would set it to its own server's count, so it is left alone.
      ...(m.badge != null && !from?.several ? { badge: m.badge } : {}),
    },
    ...(m.url ? { url: m.url } : {}),
    ...(m.tag ? { tag: m.tag } : {}),
    ...(from ? { srv: from.srv } : {}),
  };
  return { headers, body };
}

// ---- signing ------------------------------------------------------------------------------------
const pemBytes = (pem) => unb64url(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
const decodeMaybeBase64 = (v) => {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9+/=\s]+$/.test(s) && !s.includes('{') ? dec.decode(Uint8Array.from(atob(s.replace(/\s+/g, '')), (c) => c.charCodeAt(0))) : s;
};

export async function signJwt(alg, header, claims, pem) {
  const head = b64url(enc.encode(JSON.stringify({ alg, ...header })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const input = enc.encode(`${head}.${body}`);
  let sig;
  if (alg === 'RS256') {
    const key = await crypto.subtle.importKey('pkcs8', pemBytes(pem), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, input);
  } else if (alg === 'ES256') {
    // WebCrypto's ECDSA signature is already r||s (IEEE P1363), which is what a JWT wants.
    const key = await crypto.subtle.importKey('pkcs8', pemBytes(pem), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, input);
  } else throw new Error(`unsupported alg ${alg}`);
  return `${head}.${body}.${b64url(sig)}`;
}

function fcmAccount(env) {
  if (!env.FCM_SERVICE_ACCOUNT) return null;
  try {
    const a = JSON.parse(decodeMaybeBase64(env.FCM_SERVICE_ACCOUNT));
    return a.project_id && a.client_email && a.private_key ? a : null;
  } catch { return null; }
}
const apnsReady = (env) => !!(env.APNS_KEY && env.APNS_KEY_ID && env.APNS_TEAM_ID);

let fcmToken = null; // { value, until, email } kept in this isolate's memory only
async function fcmAccessToken(acc, doFetch, now) {
  if (fcmToken && fcmToken.email === acc.client_email && fcmToken.until > now + 60_000) return fcmToken.value;
  const iat = Math.floor(now / 1000);
  const assertion = await signJwt('RS256', { typ: 'JWT' }, {
    iss: acc.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600,
  }, acc.private_key);
  const r = await doFetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.access_token) throw new Error(`FCM sign-in refused (${r.status} ${j.error || ''})`.trim());
  fcmToken = { value: j.access_token, until: now + (j.expires_in || 3600) * 1000, email: acc.client_email };
  return fcmToken.value;
}

let apnsJwt = null; // { value, at, kid }
async function apnsBearer(env, now) {
  if (apnsJwt && apnsJwt.kid === env.APNS_KEY_ID && now - apnsJwt.at < 50 * 60_000) return apnsJwt.value;
  const value = await signJwt('ES256', { kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: Math.floor(now / 1000) }, decodeMaybeBase64(env.APNS_KEY));
  apnsJwt = { value, at: now, kid: env.APNS_KEY_ID };
  return value;
}

/** Test hook: forget cached upstream credentials. */
export function resetCaches() { fcmToken = null; apnsJwt = null; memCounters.clear(); keyCache.clear(); }

// ---- sending ------------------------------------------------------------------------------------
// Each returns {status, gone, reason}: status is the upstream HTTP status (0 = no answer).
export async function sendFcm(env, token, m, { fetch: doFetch, now }, from = null) {
  const acc = fcmAccount(env);
  if (!acc) return { status: 0, gone: false, reason: 'Android sending is not set up on this relay' };
  const r = await doFetch(`https://fcm.googleapis.com/v1/projects/${acc.project_id}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await fcmAccessToken(acc, doFetch, now)}`, 'content-type': 'application/json' },
    body: JSON.stringify(fcmMessage(token, m, from)),
  });
  if (r.ok) return { status: r.status, gone: false };
  const err = await r.json().catch(() => ({}));
  const code = err.error?.details?.find((d) => d.errorCode)?.errorCode || err.error?.status || '';
  if (r.status === 401) fcmToken = null;
  return { status: r.status, gone: r.status === 404 || code === 'UNREGISTERED', reason: code || `FCM ${r.status}` };
}

export async function sendApns(env, topic, token, m, { fetch: doFetch, now }, from = null) {
  if (!apnsReady(env)) return { status: 0, gone: false, reason: 'iPhone sending is not set up on this relay' };
  const { headers, body } = apnsRequest(topic, m, now, from);
  const post = async (host) => {
    const r = await doFetch(`https://${host}/3/device/${token}`, {
      method: 'POST',
      headers: { ...headers, authorization: `bearer ${await apnsBearer(env, now)}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const reason = r.status === 200 ? '' : ((await r.json().catch(() => ({}))).reason || `APNs ${r.status}`);
    if (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken') apnsJwt = null;
    return { status: r.status, gone: r.status === 410 || reason === 'Unregistered' || reason === 'BadDeviceToken', reason };
  };
  const prod = await post('api.push.apple.com');
  // Development (Xcode) builds register sandbox tokens: try the sandbox before calling one dead.
  if (prod.reason === 'BadDeviceToken') return post('api.sandbox.push.apple.com');
  return prod;
}

// ---- rate limits --------------------------------------------------------------------------------
// Hourly counters in this isolate's memory and in this data centre's cache (Cache API). A server
// always reaches the same nearby data centre, so its counts hold; Cloudflare's own rate limiting
// rule on the zone backs this up across data centres.
const memCounters = new Map();
export async function count(cache, name, limit, now) {
  const hour = Math.floor(now / 3_600_000);
  const id = `${name}:${hour}`;
  const req = new Request(`https://push-relay.invalid/rl/${encodeURIComponent(id)}`);
  let n = memCounters.get(id) || 0;
  if (cache) {
    const hit = await cache.match(req);
    if (hit) n = Math.max(n, Number(await hit.text()) || 0);
  }
  if (n >= limit) return false;
  n += 1;
  memCounters.set(id, n);
  if (memCounters.size > 5000) for (const key of memCounters.keys()) { if (!key.endsWith(`:${hour}`)) memCounters.delete(key); }
  if (cache) await cache.put(req, new Response(String(n), { headers: { 'cache-control': `max-age=${3600 - Math.floor((now % 3_600_000) / 1000) + 60}` } }));
  return true;
}

async function ipName(env, ip) {
  const k = await keys(env.RELAY_SECRET);
  return `ip:${b64url((await crypto.subtle.sign('HMAC', k.mac, enc.encode(`ip\n${ip}`))).slice(0, 16))}`;
}

const tooMany = (what) => json(429, { error: `Too many ${what} in the last hour. Try again later.` }, { 'retry-after': '600' });

// ---- which copy of the app a phone belongs to ----------------------------------------------------
async function ownerOf(env, { app, platform, token }, secret) {
  const k = await keys(env.RELAY_SECRET);
  const phone = b64url((await deviceMac(k, app, platform, token)).slice(12, 28));
  const claim = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', k.mac, enc.encode(`claim\n${secret}`))).slice(0, 16));
  const [was, day] = String(await env.KEYS.get(`own:${phone}`) || '').split('.');
  return { phone, claim, owner: was ? { claim: was, day: Number(day) || 0 } : null };
}
const keep = async (env, name, value) => {
  try { await env.KEYS.put(name, value, { expirationTtl: OFF_SECONDS }); return true; } catch (e) { console.error(`[push-relay] store: ${e.message}`); return false; }
};

// ---- the handler --------------------------------------------------------------------------------
/** deps: {fetch, cache (Cache API or null), now (ms)}. */
export async function handle(request, env, deps = {}) {
  const d = { fetch: deps.fetch || globalThis.fetch.bind(globalThis), cache: deps.cache === undefined ? null : deps.cache, now: deps.now ?? Date.now() };
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (path === '/healthz') {
    if (request.method !== 'GET' && request.method !== 'HEAD') return json(405, { error: 'Use GET.' });
    return json(200, { ok: true, fcm: !!fcmAccount(env), apns: apnsReady(env), apps: apps(env) });
  }
  const route = { '/v1/register': 'register', '/v1/send': 'send', '/v1/unregister': 'unregister', '/v1/bind': 'bind', '/v1/revoke': 'revoke', '/v1/settle': 'settle' }[path];
  if (!route) return json(404, { error: 'Not found. See https://github.com/tech-team-up/techteamup/tree/main/relay/push' });
  if (request.method !== 'POST') return json(405, { error: 'Use POST.' });
  if (!env.RELAY_SECRET) return json(503, { error: 'This relay is not set up yet.' });

  const len = Number(request.headers.get('content-length') || 0);
  if (len > MAX_BODY_BYTES) return json(413, { error: 'Request too large.' });
  const text = await request.text();
  if (enc.encode(text).length > MAX_BODY_BYTES) return json(413, { error: 'Request too large.' });
  let b;
  try { b = JSON.parse(text); } catch { return json(400, { error: 'Send JSON.' }); }
  if (!b || typeof b !== 'object' || Array.isArray(b)) return json(400, { error: 'Send a JSON object.' });

  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  if (!(await count(d.cache, await ipName(env, ip), LIMITS.perIpHour, d.now))) return tooMany('requests from your address');

  if (route === 'register') {
    if (!apps(env).includes(b.app)) return json(400, { error: `app must be one of: ${apps(env).join(', ')}` });
    if (!(b.platform in PLATFORMS)) return json(400, { error: 'platform must be android or ios' });
    // An app that binds its own servers handed over the finished key instead of its token.
    if (typeof b.token === 'string' && b.token.startsWith('v2.')) {
      const made = await openPushKey(env.RELAY_SECRET, b.token);
      if (!made || made.app !== b.app || made.platform !== b.platform) return json(400, { error: 'token was not issued by this relay.' });
      return json(200, { pushKey: b.token });
    }
    if (!validToken(b.platform, b.token)) return json(400, { error: `token is not a valid ${b.platform === 'ios' ? 'APNs' : 'FCM'} device token` });
    return json(200, { pushKey: await makePushKey(env.RELAY_SECRET, b.app, b.platform, b.token) });
  }

  if (route === 'bind') {
    if (!env.KEYS) return json(503, { error: 'This relay has no store for bound keys yet (README, KEYS).' });
    if (!apps(env).includes(b.app)) return json(400, { error: `app must be one of: ${apps(env).join(', ')}` });
    if (!(b.platform in PLATFORMS) || !validToken(b.platform, b.token)) return json(400, { error: 'not a valid device token' });
    if (typeof b.claim !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(b.claim)) return json(400, { error: 'claim must be 43 characters of A-Z a-z 0-9 - _' });
    if (typeof b.srv !== 'string' || !SRV_RE.test(b.srv)) return json(400, { error: 'srv must be 16 hex characters' });
    if (b.label != null && (typeof b.label !== 'string' || b.label.length > 60)) return json(400, { error: 'label is up to 60 characters' });
    // The first app to bind this phone keeps it: servers of older apps were given the token, and must not bind with it.
    const { phone, claim, owner } = await ownerOf(env, b, b.claim);
    if (owner && owner.claim !== claim) return json(403, { error: 'This phone is bound by another copy of the app.' });
    // Written once a month at most: the store takes one write a second for a name, and a phone binds all its servers at once.
    const day = Math.floor(d.now / DAY);
    if ((!owner || day - owner.day >= 30) && !(await keep(env, `own:${phone}`, `${claim}.${day}`))) return json(503, { error: 'Try again in a moment.' });
    const label = [...(b.label || '')].filter((c) => c >= ' ' && c !== '\u007f').join('').trim();
    return json(200, { pushKey: await makeBoundKey(env.RELAY_SECRET, { platform: b.platform, app: b.app, token: b.token, srv: b.srv, label, several: b.several === true }, d.now) });
  }

  const dev = await openPushKey(env.RELAY_SECRET, b.pushKey);
  if (!dev || !apps(env).includes(dev.app)) return json(400, { error: 'pushKey was not issued by this relay.' });
  if (route === 'unregister') return json(200, { ok: true });
  if (route === 'revoke') {
    if (!dev.srv) return json(400, { error: 'Only a v2 pushKey can be switched off.' });
    if (!env.KEYS) return json(503, { error: 'This relay has no store for bound keys yet (README, KEYS).' });
    return await keep(env, `off:${dev.device}`, '1') ? json(200, { ok: true }) : json(503, { error: 'Try again in a moment.' });
  }
  if (route === 'settle') {
    if (!dev.srv || typeof b.claim !== 'string') return json(400, { error: 'settle needs a v2 pushKey and the claim it was made with.' });
    if (!env.KEYS) return json(503, { error: 'This relay has no store for bound keys yet (README, KEYS).' });
    const { phone, claim, owner } = await ownerOf(env, dev, b.claim);
    if (owner?.claim !== claim) return json(403, { error: 'This phone is bound by another copy of the app.' });
    return await keep(env, `old:${phone}`, '1') ? json(200, { ok: true }) : json(503, { error: 'Try again in a moment.' });
  }

  const m = readMessage(b);
  if (typeof m === 'string') return json(400, { error: m });
  if (!(await count(d.cache, `key:${dev.device}`, LIMITS.perKeyHour, d.now))) return tooMany('notifications for this device');

  // Switched off: this server was removed from the phone or has a newer key, or (v1) the phone makes its own keys and a
  // server has one, so a key made from its token would bring every alert twice.
  if (dev.srv && d.now / DAY - dev.day > KEY_DAYS) return json(410, { error: 'gone', reason: 'expired' });
  // A store that can't be read, asked three times, never holds an alert back: that would stop every phone's alerts. What is
  // let through is a removed server's, and only if that server was also out of reach when the phone signed out of it.
  let off = null;
  for (let n = 0; env.KEYS && n < 3; n++) {
    try { off = await env.KEYS.get(dev.srv ? `off:${dev.device}` : `old:${dev.device}`); break; } catch (e) { console.error(`[push-relay] store: ${e.message}`); }
  }
  if (off) return json(410, { error: 'gone', reason: 'switched off' });

  const from = dev.srv ? dev : null;
  let res;
  try {
    res = dev.platform === 'android' ? await sendFcm(env, dev.token, m, d, from) : await sendApns(env, dev.app, dev.token, m, d, from);
  } catch (e) {
    // the error names the step that failed (sign-in, network), never the device or the message
    console.error(`[push-relay] ${dev.platform} send failed: ${e.message}`);
    return json(502, { error: `Could not reach ${dev.platform === 'ios' ? 'Apple' : 'Firebase'}. Try again later.` });
  }
  if (res.status >= 200 && res.status < 300) return json(202, { ok: true });
  if (res.gone) return json(410, { error: 'gone', reason: res.reason });
  if (res.status === 0) return json(503, { error: res.reason });
  if (res.status === 429) return json(429, { error: 'The push service is limiting this device. Try again later.' }, { 'retry-after': '600' });
  console.error(`[push-relay] ${dev.platform} refused: ${res.status} ${res.reason}`);
  return json(502, { error: `${dev.platform === 'ios' ? 'Apple' : 'Firebase'} refused the notification (${res.reason}).` });
}
