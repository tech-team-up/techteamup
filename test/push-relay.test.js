// The push relay (relay/push): pushKeys, what each phone platform receives, upstream signing, rate
// limits and the 410 that tells a server to forget a dead device. Runs the relay's own code in Node
// (WebCrypto, fetch, Request and Response are globals) with Firebase and Apple faked.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { IPHONE_WORDS,
  handle, makePushKey, openPushKey, fcmMessage, apnsRequest, signJwt, readMessage, resetCaches, LIMITS, ANDROID, unb64url,
} from '../relay/push/lib/relay.js';

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const APP = 'com.techteamup.app';
const FCM_TOKEN = `cXyZ_${'a1B2-c3D4:'.repeat(15)}end`;
const APNS_TOKEN = 'ab'.repeat(32);
const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ENV = {
  RELAY_SECRET: 'test-secret-'.padEnd(48, 'x'),
  FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'demo-project', client_email: 'relay@demo-project.iam.gserviceaccount.com', private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
  APNS_KEY: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  APNS_KEY_ID: 'KEYID12345',
  APNS_TEAM_ID: 'TEAM123456',
};

function memoryCache() {
  const m = new Map();
  return { match: async (r) => (m.has(r.url) ? new Response(m.get(r.url)) : undefined), put: async (r, res) => { m.set(r.url, await res.text()); } };
}

const host = (url) => new URL(url).host;
const APPLE = ['api.push.apple.com', 'api.sandbox.push.apple.com'];
const isFcm = (url) => host(url) === 'fcm.googleapis.com';
const isApple = (url) => APPLE.includes(host(url));
const isGoogleSignIn = (url) => host(url) === 'oauth2.googleapis.com';

// A fake Firebase and Apple: records each call; `answer(url, init)` may override the reply.
function upstream(answer = () => null) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const custom = answer(url, init);
    if (custom) return custom;
    if (url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fake-access', expires_in: 3600 });
    if (host(url) === 'fcm.googleapis.com') return Response.json({ name: 'projects/demo-project/messages/1' });
    if (APPLE.includes(host(url))) return new Response(null, { status: 200 });
    return new Response('?', { status: 500 });
  };
  return { fetch, calls };
}

const post = (path, body, ip = '203.0.113.5') => new Request(`https://push.example${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const call = async (path, body, deps = {}, ip) => {
  const res = await handle(post(path, body, ip), deps.env || ENV, { now: NOW, cache: memoryCache(), ...deps });
  return { status: res.status, body: await res.json() };
};
const register = async (platform = 'android', token = platform === 'ios' ? APNS_TOKEN : FCM_TOKEN) => (await call('/v1/register', { app: APP, platform, token })).body.pushKey;

beforeEach(() => resetCaches());

test('healthz answers 200 and says which platforms are set up', async () => {
  const res = await handle(new Request('https://push.example/healthz'), ENV, { now: NOW });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, fcm: true, apns: true, apps: [APP] });
  const bare = await handle(new Request('https://push.example/healthz'), { RELAY_SECRET: ENV.RELAY_SECRET }, { now: NOW });
  assert.deepEqual(await bare.json(), { ok: true, fcm: false, apns: false, apps: [APP] });
});

test('register gives an opaque pushKey that never shows the token, the same one each time', async () => {
  const r1 = await call('/v1/register', { app: APP, platform: 'android', token: FCM_TOKEN });
  const r2 = await call('/v1/register', { app: APP, platform: 'android', token: FCM_TOKEN });
  assert.equal(r1.status, 200);
  assert.match(r1.body.pushKey, /^v1\.[\w-]+$/);
  assert.equal(r1.body.pushKey, r2.body.pushKey, 'idempotent');
  assert.ok(!r1.body.pushKey.includes(FCM_TOKEN.slice(0, 20)));
  assert.ok(!JSON.stringify(r1.body).includes(FCM_TOKEN));
  const ios = await register('ios');
  assert.notEqual(ios, r1.body.pushKey);
  assert.deepEqual({ ...(await openPushKey(ENV.RELAY_SECRET, ios)), device: 'x' }, { app: APP, platform: 'ios', token: APNS_TOKEN, device: 'x' });
});

test('register refuses other apps, unknown platforms and malformed tokens', async () => {
  assert.equal((await call('/v1/register', { app: 'com.other.app', platform: 'android', token: FCM_TOKEN })).status, 400);
  assert.equal((await call('/v1/register', { app: APP, platform: 'web', token: FCM_TOKEN })).status, 400);
  assert.equal((await call('/v1/register', { app: APP, platform: 'android', token: 'short' })).status, 400);
  assert.equal((await call('/v1/register', { app: APP, platform: 'ios', token: FCM_TOKEN })).status, 400);
  assert.equal((await call('/v1/register', 'not json')).status, 400);
  const fork = await call('/v1/register', { app: 'org.fork.app', platform: 'android', token: FCM_TOKEN }, { env: { ...ENV, APPS: 'org.fork.app' } });
  assert.equal(fork.status, 200);
});

test('a forged, altered or foreign pushKey is refused and nothing is sent', async () => {
  const up = upstream();
  const real = await register();
  const raw = unb64url(real.slice(3));
  raw[raw.length - 1] ^= 1;
  const altered = `v1.${Buffer.from(raw).toString('base64url')}`;
  const otherRelay = await makePushKey('another-relay-secret'.padEnd(40, 'y'), APP, 'android', FCM_TOKEN);
  for (const pushKey of [altered, otherRelay, 'v1.AAAA', 'nonsense', '', null, 42]) {
    const r = await call('/v1/send', { pushKey, title: 'Hi', url: '/t/X-1' }, { fetch: up.fetch });
    assert.equal(r.status, 400, String(pushKey));
    assert.match(r.body.error, /not issued by this relay/);
  }
  assert.equal(up.calls.length, 0);
  assert.equal((await call('/v1/unregister', { pushKey: altered })).status, 400);
  assert.deepEqual(await call('/v1/unregister', { pushKey: real }), { status: 200, body: { ok: true } });
});

test('Android: FCM HTTP v1 with a service-account RS256 sign-in, house notification shape', async () => {
  const up = upstream();
  const pushKey = await register();
  const r = await call('/v1/send', { pushKey, title: 'SYS-12 needs you', body: 'Approve the draft', url: '/t/SYS-12', tag: 'n-SYS-12', badge: 3, data: { kind: 'ask' } }, { fetch: up.fetch });
  assert.deepEqual(r, { status: 202, body: { ok: true } });
  const [tok, send] = up.calls;
  assert.equal(tok.url, 'https://oauth2.googleapis.com/token');
  const assertion = new URLSearchParams(tok.init.body).get('assertion');
  const [h, c, s] = assertion.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.equal(claims.iss, 'relay@demo-project.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), rsa.publicKey, Buffer.from(s, 'base64url')), 'RS256 signature verifies');
  assert.equal(send.url, 'https://fcm.googleapis.com/v1/projects/demo-project/messages:send');
  assert.equal(send.init.headers.authorization, 'Bearer fake-access');
  assert.deepEqual(JSON.parse(send.init.body), {
    message: {
      token: FCM_TOKEN,
      notification: { title: 'SYS-12 needs you', body: 'Approve the draft' },
      data: { kind: 'ask', url: '/t/SYS-12', tag: 'n-SYS-12' },
      android: {
        priority: 'HIGH', ttl: '86400s', collapse_key: 'n-SYS-12',
        notification: { channel_id: ANDROID.channel, icon: 'ic_stat_notify', color: ANDROID.color, default_sound: true, tag: 'n-SYS-12', notification_count: 3 },
      },
    },
  });
  // the Google access token is reused for the next send
  await call('/v1/send', { pushKey, title: 'Again' }, { fetch: up.fetch });
  assert.equal(up.calls.filter((x) => isGoogleSignIn(x.url)).length, 1);
});

test('iPhone: APNs with an ES256 provider token, topic = the app id, collapse id = tag', async () => {
  const up = upstream();
  const pushKey = await register('ios');
  const r = await call('/v1/send', { pushKey, title: 'x', kind: 'needs_you', url: '/t/SYS-12', tag: 'SYS-12', badge: 2, data: { who: 'Jane Patel' } }, { fetch: up.fetch });
  assert.equal(r.status, 202);
  const [send] = up.calls;
  assert.equal(send.url, `https://api.push.apple.com/3/device/${APNS_TOKEN}`);
  const hd = send.init.headers;
  assert.equal(hd['apns-topic'], APP);
  assert.equal(hd['apns-push-type'], 'alert');
  assert.equal(hd['apns-priority'], '10');
  assert.equal(hd['apns-collapse-id'], 'SYS-12');
  assert.equal(Number(hd['apns-expiration']), NOW / 1000 + 86400);
  const [h, c, s] = hd.authorization.replace(/^bearer /, '').split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEYID12345' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iss: 'TEAM123456', iat: NOW / 1000 });
  assert.equal(Buffer.from(s, 'base64url').length, 64, 'r||s, not DER');
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: ec.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), 'ES256 signature verifies');
  assert.deepEqual(JSON.parse(send.init.body), {
    aps: { alert: { title: 'A task needs you', body: 'Open TechTeamUp to see it' }, sound: 'default', 'thread-id': 'SYS-12', badge: 2 },
    url: '/t/SYS-12', tag: 'SYS-12',
  });
});

test('iPhone: nothing a server writes reaches Apple, whatever it sends', async () => {
  const pushKey = await register('ios');
  const name = 'jane-patel-osteopathy-clinic-and-wellness-in-chelmsford';
  for (const kind of [undefined, 'needs_you', 'Jane Patel', 'constructor']) {
    for (const [url, tag] of [['/t/SYS-12', 'SYS-12'], [`/projects/${name}`, `msg-project-${name}-mjx1`], [`/w/${name}`, `msg-${name}`], ['/t/SYS-12/jane-patel', 'jane-patel-12'], ['/t/jane-1', 'msg-test-janepatel'], ['/projects/123', 'msg-project-123-mjx1patel']]) {
      const up = upstream();
      const r = await call('/v1/send', { pushKey, title: 'Invoice for Jane Patel', body: 'She owes 400', url, tag, kind, plain: true, data: { who: 'Jane Patel' } }, { fetch: up.fetch });
      assert.equal(r.status, 202);
      const headers = { ...up.calls[0].init.headers, authorization: '' };
      assert.doesNotMatch(JSON.stringify(headers) + up.calls[0].init.body, /jane|patel|400|invoice/i);
      const b = JSON.parse(up.calls[0].init.body);
      assert.equal(b.aps.alert.title, kind === 'needs_you' ? 'A task needs you' : 'Something new for you');
      assert.equal(b.url, url === '/t/SYS-12' ? url : '/');
    }
  }
});

test('410 gone when FCM says UNREGISTERED or APNs says Unregistered / BadDeviceToken (after the sandbox)', async () => {
  const fcmGone = upstream((url) => (isFcm(url) ? Response.json({ error: { code: 404, status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, { status: 404 }) : null));
  assert.deepEqual(await call('/v1/send', { pushKey: await register(), title: 'x' }, { fetch: fcmGone.fetch }), { status: 410, body: { error: 'gone', reason: 'UNREGISTERED' } });

  const unreg = upstream((url) => (isApple(url) ? Response.json({ reason: 'Unregistered' }, { status: 410 }) : null));
  assert.equal((await call('/v1/send', { pushKey: await register('ios'), title: 'x' }, { fetch: unreg.fetch })).status, 410);

  const bad = upstream((url) => (isApple(url) ? Response.json({ reason: 'BadDeviceToken' }, { status: 400 }) : null));
  assert.deepEqual(await call('/v1/send', { pushKey: await register('ios'), title: 'x' }, { fetch: bad.fetch }), { status: 410, body: { error: 'gone', reason: 'BadDeviceToken' } });
  assert.deepEqual(bad.calls.map((x) => new URL(x.url).host), ['api.push.apple.com', 'api.sandbox.push.apple.com']);

  const sandboxOk = upstream((url) => (host(url) === 'api.push.apple.com' ? Response.json({ reason: 'BadDeviceToken' }, { status: 400 }) : null));
  assert.equal((await call('/v1/send', { pushKey: await register('ios'), title: 'x' }, { fetch: sandboxOk.fetch })).status, 202, 'a development build token works through the sandbox');
});

test('other upstream refusals are 502, never 410, so a server keeps the device', async () => {
  const invalid = upstream((url) => (isFcm(url) ? Response.json({ error: { status: 'INVALID_ARGUMENT', details: [{ errorCode: 'INVALID_ARGUMENT' }] } }, { status: 400 }) : null));
  const r = await call('/v1/send', { pushKey: await register(), title: 'x' }, { fetch: invalid.fetch });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /INVALID_ARGUMENT/);
  resetCaches(); // forget the Google access token so the sign-in runs again
  const signin = upstream((url) => (isGoogleSignIn(url) ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : null));
  assert.equal((await call('/v1/send', { pushKey: await register(), title: 'x' }, { fetch: signin.fetch })).status, 502);
  const unset = await call('/v1/send', { pushKey: await register('ios'), title: 'x' }, { env: { RELAY_SECRET: ENV.RELAY_SECRET } });
  assert.equal(unset.status, 503);
});

test('send checks the message: title required, url is a path, tag and data are tidy', async () => {
  const pushKey = await register();
  const up = upstream();
  for (const bad of [{}, { title: 5 }, { title: 'x', url: 'https://evil.example/' }, { title: 'x', url: '//evil.example' }, { title: 'x', tag: 7 },
    { title: 'x', badge: -1 }, { title: 'x', badge: 1.5 }, { title: 'x', data: { url: '/other' } }, { title: 'x', data: { 'google.x': 'y' } }, { title: 'x', data: { n: 1 } }, { title: 'x', data: [] }]) {
    assert.equal((await call('/v1/send', { pushKey, ...bad }, { fetch: up.fetch })).status, 400, JSON.stringify(bad));
  }
  assert.equal(up.calls.length, 0);
  assert.equal(readMessage({ title: 't'.repeat(500) }).title.length, 200, 'long titles are cut, not refused');
  const long = `msg-project-${'a-long-project-name'.repeat(5)}-mjx1`;
  assert.equal(readMessage({ title: 'x', tag: long }).tag, long.slice(0, 64), 'long tags are cut to 64 bytes without an ellipsis');
  assert.equal(readMessage({ title: 'x', tag: 'a\nb\u0000c' }).tag, 'abc', 'no control characters');
  assert.equal(readMessage({ title: 'x', tag: 'é'.repeat(40) }).tag, 'é'.repeat(32), '64 bytes, not 64 characters');
  assert.equal((await call('/v1/send', { pushKey, title: 'x', tag: long }, { fetch: up.fetch })).status, 202);
  assert.equal((await call('/v1/send', { pushKey, title: 'x', body: 'y'.repeat(9000) })).status, 413);
});

test(`rate limits: ${LIMITS.perKeyHour} sends an hour per device, then 429; a new hour starts afresh`, async () => {
  const up = upstream();
  const cache = memoryCache();
  const pushKey = await register();
  const other = await register('android', `${FCM_TOKEN}2`);
  for (let i = 0; i < LIMITS.perKeyHour; i++) assert.equal((await call('/v1/send', { pushKey, title: `n${i}` }, { fetch: up.fetch, cache })).status, 202);
  const over = await call('/v1/send', { pushKey, title: 'one more' }, { fetch: up.fetch, cache });
  assert.equal(over.status, 429);
  assert.equal((await call('/v1/send', { pushKey: other, title: 'x' }, { fetch: up.fetch, cache })).status, 202, 'other devices are unaffected');
  resetCaches();
  assert.equal((await call('/v1/send', { pushKey, title: 'from the cache' }, { fetch: up.fetch, cache })).status, 429, 'the count survives a new isolate through the cache');
  assert.equal((await call('/v1/send', { pushKey, title: 'next hour' }, { fetch: up.fetch, cache, now: NOW + 3_600_000 })).status, 202);
});

test(`rate limits: ${LIMITS.perIpHour} requests an hour per address`, async () => {
  const cache = memoryCache();
  const body = { app: APP, platform: 'android', token: FCM_TOKEN };
  for (let i = 0; i < LIMITS.perIpHour; i++) assert.equal((await call('/v1/register', body, { cache }, '198.51.100.7')).status, 200);
  assert.equal((await call('/v1/register', body, { cache }, '198.51.100.7')).status, 429);
  assert.equal((await call('/v1/register', body, { cache }, '198.51.100.8')).status, 200);
});

test('no message content or token is written to the log or the cache', async () => {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.join(' '));
  const stored = [];
  const cache = { match: async () => undefined, put: async (r, res) => { stored.push(r.url, await res.text()); } };
  try {
    const up = upstream((url) => (isFcm(url) ? Response.json({ error: { status: 'INTERNAL' } }, { status: 500 }) : null));
    await call('/v1/send', { pushKey: await register(), title: 'SECRET TITLE', body: 'SECRET BODY', url: '/t/SECRET-1' }, { fetch: up.fetch, cache });
  } finally { Object.assign(console, orig); }
  const all = [...lines, ...stored].join('\n');
  for (const s of ['SECRET', FCM_TOKEN.slice(0, 30), '203.0.113.5']) assert.ok(!all.includes(s), `${s} leaked`);
});

test('fcmMessage and apnsRequest leave out what was not given', () => {
  assert.deepEqual(fcmMessage('T', { title: 'a', body: '', url: '', tag: '', data: {} }).message, {
    token: 'T', notification: { title: 'a' }, data: {},
    android: { priority: 'HIGH', ttl: '86400s', notification: { channel_id: ANDROID.channel, icon: 'ic_stat_notify', color: ANDROID.color, default_sound: true } },
  });
  const a = apnsRequest(APP, { title: 'a', body: '', url: '', tag: '', data: {} }, NOW);
  assert.deepEqual(a.body, { aps: { alert: { title: IPHONE_WORDS.news, body: 'Open TechTeamUp to see it' }, sound: 'default' }, url: '/' });
  assert.equal(a.headers['apns-collapse-id'], undefined);
});

test('signJwt refuses algorithms it does not do', async () => {
  await assert.rejects(signJwt('HS256', {}, {}, ''), /unsupported/);
});

test('unknown paths are 404 and wrong methods 405', async () => {
  assert.equal((await handle(new Request('https://push.example/v2/send', { method: 'POST' }), ENV, { now: NOW })).status, 404);
  assert.equal((await handle(new Request('https://push.example/v1/send'), ENV, { now: NOW })).status, 405);
  assert.equal((await handle(post('/v1/send', {}), {}, { now: NOW })).status, 503, 'no RELAY_SECRET');
});

// ---- apps that hold several servers: the app binds each server itself (v2 keys) -------------------------------------
const kv = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };
const CLAIM = 'c'.repeat(43);
const SRV = { mine: '0123456789abcdef', nick: 'fedcba9876543210' };
const bindBody = (o = {}) => ({ app: APP, platform: 'android', token: FCM_TOKEN, claim: CLAIM, srv: SRV.mine, label: '', several: false, ...o });
const sent = (up) => JSON.parse(up.calls.filter((c) => isFcm(c.url) || isApple(c.url)).at(-1).init.body);

test('a bound key works as the token an older server registers, and never shows the token, name or server', async () => {
  const env = { ...ENV, KEYS: kv() };
  const key = (await call('/v1/bind', bindBody({ label: 'Nick\'s', srv: SRV.nick }), { env })).body.pushKey;
  assert.match(key, /^v2\./);
  assert.match(key, /^[A-Za-z0-9_:\-.]{16,4096}$/); // what nativeapp.js takes as a device token
  const open = Buffer.from(key.slice(3), 'base64url').toString('latin1');
  for (const secret of [FCM_TOKEN.slice(0, 20), 'Nick', SRV.nick]) assert.ok(!open.includes(secret));
  assert.deepEqual(await call('/v1/register', { app: APP, platform: 'android', token: key }, { env }), { status: 200, body: { pushKey: key } });
  assert.equal((await call('/v1/register', { app: APP, platform: 'ios', token: key }, { env })).status, 400);
  assert.equal((await call('/v1/register', { app: APP, platform: 'android', token: `${key.slice(0, -2)}AA` }, { env })).status, 400);
  assert.ok(![...env.KEYS.m].flat().join().includes(FCM_TOKEN.slice(0, 20)));
});

test('the relay says which server an Android alert is from, whatever the server sends, and the app always draws it', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const key = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  for (const data of [{ srv: SRV.nick }, { shell_server: 'https://other.example' }, { shell: '1' }]) assert.equal((await call('/v1/send', { pushKey: key, title: 'x', data }, { env, fetch: up.fetch })).status, 400);
  assert.equal((await call('/v1/send', { pushKey: key, title: 'Hello', body: 'There', url: '/t/A-1', tag: 'A-1', badge: 2 }, { env, fetch: up.fetch })).status, 202);
  const { message } = sent(up);
  assert.equal(message.notification, undefined);
  assert.equal(message.android.notification, undefined);
  assert.deepEqual(message.data, { url: '/t/A-1', tag: 'A-1', shell: '1', title: 'Hello', body: 'There', srv: SRV.mine, badge: '2' });
  assert.equal(message.android.collapse_key, undefined, 'four are all Firebase keeps for a phone that is off');
});

test('an iPhone alert carries the name the phone gave the server, apart from another server\'s alert for the same task', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const bind = async (o) => (await call('/v1/bind', bindBody({ platform: 'ios', token: APNS_TOKEN, ...o }), { env })).body.pushKey;
  const send = async (pushKey) => { assert.equal((await call('/v1/send', { pushKey, title: 'Hi', body: 'b', url: '/t/A-1', tag: 'A-1', badge: 3 }, { env, fetch: up.fetch })).status, 202); return { ...sent(up), id: up.calls.at(-1).init.headers['apns-collapse-id'] }; };
  const one = await send(await bind({}));
  assert.deepEqual(one.aps.alert, { title: IPHONE_WORDS.news, body: 'Open TechTeamUp to see it' });
  assert.equal(one.aps.badge, 3);
  const nick = await send(await bind({ srv: SRV.nick, label: 'Nick\'s', several: true }));
  assert.equal(nick.aps.alert.subtitle, 'Nick\'s');
  assert.equal(nick.aps.badge, undefined);
  assert.equal(nick.srv, SRV.nick);
  assert.equal(nick.tag, 'A-1');
  assert.notEqual(one.id, nick.id);
  const long = await bind({ srv: SRV.nick });
  await call('/v1/send', { pushKey: long, title: 'x', tag: 'é'.repeat(60) }, { env, fetch: up.fetch });
  assert.equal(up.calls.at(-1).init.headers['apns-collapse-id'], undefined, 'a tag that is not a task or one of ours is not passed on');
});

test('binding a phone ends alerts through its token, and only the same copy of the app can bind it again', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const old = await register();
  assert.equal((await call('/v1/send', { pushKey: old, title: 'x' }, { env, fetch: up.fetch })).status, 202);
  const key = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  assert.equal((await call('/v1/send', { pushKey: old, title: 'x' }, { env, fetch: up.fetch })).status, 202, 'alerts go on until a server has its new key');
  assert.equal((await call('/v1/settle', { pushKey: key, claim: 'd'.repeat(43) }, { env })).status, 403, 'a server holding the key can\'t end the others\'');
  assert.equal((await call('/v1/settle', { pushKey: old, claim: CLAIM }, { env })).status, 400);
  assert.equal((await call('/v1/settle', { pushKey: key, claim: CLAIM }, { env })).status, 200);
  assert.deepEqual(await call('/v1/send', { pushKey: old, title: 'x' }, { env, fetch: up.fetch }), { status: 410, body: { error: 'gone', reason: 'switched off' } });
  // a server an older app gave the token to can't bind with it
  assert.equal((await call('/v1/bind', bindBody({ claim: 'd'.repeat(43), label: 'Your bank' }), { env })).status, 403);
  assert.equal((await call('/v1/bind', bindBody({ srv: SRV.nick }), { env })).status, 200);
});

test('switching off one server leaves the other, and each has its own hourly limit', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const cache = memoryCache();
  const mine = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  const nick = (await call('/v1/bind', bindBody({ srv: SRV.nick }), { env })).body.pushKey;
  const send = async (pushKey) => (await call('/v1/send', { pushKey, title: 'x' }, { env, cache, fetch: up.fetch })).status;
  for (let i = 0; i < LIMITS.perKeyHour; i++) await send(nick);
  assert.equal(await send(nick), 429);
  assert.equal(await send(mine), 202);
  resetCaches();
  const fresh = memoryCache();
  assert.equal((await call('/v1/revoke', { pushKey: nick }, { env })).status, 200);
  assert.equal((await call('/v1/send', { pushKey: nick, title: 'x' }, { env, cache: fresh, fetch: up.fetch })).status, 410);
  assert.equal((await call('/v1/send', { pushKey: mine, title: 'x' }, { env, cache: fresh, fetch: up.fetch })).status, 202);
  assert.equal((await call('/v1/revoke', { pushKey: await register() }, { env })).status, 400);
});

test('bind refuses anything out of shape, and says so when the relay has no store', async () => {
  const env = { ...ENV, KEYS: kv() };
  for (const o of [{ app: 'com.other' }, { platform: 'web' }, { token: 'short' }, { claim: 'x' }, { srv: 'ZZ' }, { srv: `${SRV.mine}0` }, { label: 'x'.repeat(61) }, { label: 7 }]) assert.equal((await call('/v1/bind', bindBody(o), { env })).status, 400, JSON.stringify(o));
  assert.equal((await call('/v1/bind', bindBody())).status, 503);
  assert.equal(env.KEYS.m.size, 0);
});

test('a key switched off stays off: the same facts make a new key, and none outlives the record that ended it', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const bind = async (now = NOW) => (await call('/v1/bind', bindBody(), { env, now })).body.pushKey;
  const send = async (pushKey, now = NOW) => (await call('/v1/send', { pushKey, title: 'x' }, { env, now, fetch: up.fetch })).status;
  const one = await bind();
  await call('/v1/revoke', { pushKey: one }, { env });
  const two = await bind();
  assert.notEqual(one, two);
  assert.equal(await send(one), 410);
  assert.equal(await send(two), 202);
  assert.equal(await send(two, NOW + 389 * 86400_000), 202);
  assert.equal(await send(one, NOW + 401 * 86400_000), 410);
  env.KEYS.m.clear();
  assert.equal(await send(one, NOW + 401 * 86400_000), 410, 'the record has gone by then, the key too');
});

test('binding several servers at once writes the phone down once, and a busy store says try again', async () => {
  const writes = [];
  const KEYS = kv();
  const put = KEYS.put;
  KEYS.put = async (k, v) => { if (writes.includes(k)) throw new Error('KV PUT failed: 429 Too Many Requests'); writes.push(k); return put(k, v); };
  const env = { ...ENV, KEYS };
  for (const srv of [SRV.mine, SRV.nick, 'aaaaaaaaaaaaaaaa']) assert.equal((await call('/v1/bind', bindBody({ srv }), { env })).status, 200);
  assert.equal(writes.length, 1);
  const key = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  assert.equal((await call('/v1/revoke', { pushKey: key }, { env })).status, 200);
  assert.equal((await call('/v1/revoke', { pushKey: key }, { env })).status, 503);
});

test('a store that cannot be read never holds an alert back', async () => {
  const env = { ...ENV, KEYS: kv() };
  const up = upstream();
  const key = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  env.KEYS.get = async () => { throw new Error('KV GET failed: 429'); };
  for (const pushKey of [key, await register()]) assert.equal((await call('/v1/send', { pushKey, title: 'x' }, { env, fetch: up.fetch })).status, 202);
});

test('a store that stumbles is asked again, so a removed server stays switched off', async () => {
  const env = { ...ENV, KEYS: kv() };
  const key = (await call('/v1/bind', bindBody(), { env })).body.pushKey;
  assert.equal((await call('/v1/revoke', { pushKey: key }, { env })).status, 200);
  const get = env.KEYS.get.bind(env.KEYS); let n = 0;
  env.KEYS.get = async (k) => { if (++n < 3) throw new Error('KV GET failed: 429'); return get(k); };
  assert.equal((await call('/v1/send', { pushKey: key, title: 'x' }, { env, fetch: upstream().fetch })).status, 410);
});
