import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../src/server.js';
import { createAuth, setOwner, addPerson } from '../src/auth.js';
import { createNotifier } from '../src/notify.js';
import { appVersionOf, createRelay, relayUrlOf, DEFAULT_PUSH_RELAY, APP_ID } from '../src/nativeapp.js';
import { saveQuiet, isQuiet, readQuiet } from '../src/quiet.js';
import { readPrefs, savePrefs } from '../src/prefs.js';
import { accountOwnerId } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// The phone apps (src/nativeapp.js, public/app-native.js): pages for the app carry the shared bridge and
// the app glue, a browser's never do; the app hands over its device token; every alert a person's
// browser gets also goes to their phone app through the push relay, under the same rules.

const PW = 'correct horse battery staple';
const APP_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36 AppShell/techteamup/1.0.0';
const WEB_UA = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36';
const TOKEN = 'fcm-token-for-tests_0123456789abcdef:APA91b';

// A stand-in for the push relay (the contract in docs: register -> pushKey, send -> 202 | 410 | 429).
function relayDouble() {
  const calls = [];
  let sendStatus = 202;
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const path = new URL(url).pathname;
    calls.push({ path, body });
    if (path === '/v1/register') return { status: 200, json: async () => ({ pushKey: `key-${body.platform}-${body.token.slice(0, 6)}` }) };
    if (path === '/v1/send') return { status: sendStatus, json: async () => (sendStatus === 202 ? { ok: true } : { error: 'gone' }) };
    return { status: 200, json: async () => ({}) };
  };
  const relay = createRelay({ url: 'https://relay.example.test', fetchImpl, log: quiet });
  return { relay, calls, sends: () => calls.filter((c) => c.path === '/v1/send'), setSend: (s) => (sendStatus = s) };
}

async function app(t, { relay = null } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-test', urgentToken: 'u', log: quiet, relay });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = async (email = 'owner@example.test', password = PW, ua = APP_UA) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'User-Agent': ua }, body: new URLSearchParams({ email, password, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  return { ...ctx, auth, base, signIn };
}

test('the app is told apart by its user agent mark; the relay address is the project one, your own, or off', () => {
  assert.equal(appVersionOf(APP_UA), '1.0.0');
  assert.equal(appVersionOf(WEB_UA), null);
  assert.equal(appVersionOf('AppShell/anotherapp/1.0.0'), null, "another app's shell is not this app");
  assert.equal(relayUrlOf(undefined), DEFAULT_PUSH_RELAY);
  assert.equal(relayUrlOf(''), DEFAULT_PUSH_RELAY);
  assert.equal(relayUrlOf('off'), null);
  assert.equal(relayUrlOf('OFF'), null);
  assert.equal(relayUrlOf('https://push.example.org/'), 'https://push.example.org');
  assert.equal(relayUrlOf('http://push.example.org'), null, 'never over plain http to another machine');
  assert.equal(createRelay({ url: 'off' }).on, false);
});

test('pages for the app carry the bridge, the glue and Change server; a browser gets none of it', async (t) => {
  const { base, signIn } = await app(t);
  const get = (path, ua, cookie) => fetch(`${base}${path}`, { headers: { 'User-Agent': ua, ...(cookie ? { Cookie: cookie } : {}) } });

  const appLogin = await get('/login', APP_UA);
  const html = await appLogin.text();
  assert.match(html, /<html data-app="techteamup"/);
  assert.match(html, /<script defer src="\/static\/v\/[^"]+\/native-bridge\.js"><\/script><script defer src="\/static\/v\/[^"]+\/app-native\.js"><\/script><\/head>/);
  assert.match(html, /class="login-at" data-change-server hidden><span data-server-host><\/span><button type="button" class="link-btn" aria-label="Change server">Change<\/button>/);
  assert.ok(html.indexOf('data-server-host') < html.indexOf('action="/login"'), 'the server is named above the sign-in form');

  const webLogin = await (await get('/login', WEB_UA)).text();
  assert.doesNotMatch(webLogin, /native-bridge|app-native|data-app|Change server|data-server-host/);
  // The app's first page marks the app with a cookie, for the requests its service worker makes with
  // another user agent; a browser is never given it.
  const mark = (appLogin.headers.get('set-cookie') || '').match(/ttu_app[^=]*=[^;]+/)?.[0];
  assert.ok(mark, 'the app is given its cookie');
  assert.equal((await get('/login', WEB_UA)).headers.get('set-cookie'), null);
  const viaWorker = await (await fetch(`${base}/login`, { headers: { 'User-Agent': WEB_UA, Cookie: `theme=dark; ${mark}` } })).text();
  assert.match(viaWorker, /app-native\.js/);

  const cookie = await signIn();
  const home = await (await get('/', APP_UA, cookie)).text();
  assert.match(home, /app-native\.js/);
  assert.match(home, /<button type="button" class="menu-link" data-change-server hidden>Change server<\/button>/);
  const webHome = await (await get('/', WEB_UA, cookie)).text();
  assert.doesNotMatch(webHome, /native-bridge|app-native|data-change-server/);

  // The bridge is served as it is vendored, to anyone (the sign-in page needs it).
  const bridge = await fetch(`${base}/static/native-bridge.js`);
  assert.equal(bridge.status, 200);
  assert.equal(await bridge.text(), fs.readFileSync(new URL('../public/native-bridge.js', import.meta.url), 'utf8'));
  const glue = await fetch(`${base}/static/app-native.js`);
  assert.equal(glue.status, 200);
});

test('the vendored bridge has the hooks the glue uses: Change server is offered only where the app can change server', async () => {
  const vm = await import('node:vm');
  const src = fs.readFileSync(new URL('../public/native-bridge.js', import.meta.url), 'utf8');
  const load = (plugins) => {
    const listeners = {};
    const win = { addEventListener: (k, f) => { (listeners[k] ||= []).push(f); }, removeEventListener() {}, location: { href: 'https://ttu.example.com/', origin: 'https://ttu.example.com', pathname: '/' }, history: { state: null, replaceState() {}, pushState() {} }, setTimeout, clearTimeout, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
    const doc = { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], documentElement: { classList: { add() {}, remove() {} }, setAttribute() {} }, activeElement: null, readyState: 'complete', visibilityState: 'visible' };
    win.document = doc; win.window = win;
    win.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: plugins };
    vm.runInNewContext(src, { window: win, document: doc, navigator: { userAgent: APP_UA }, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, URL, location: win.location, history: win.history });
    return win.NativeBridge;
  };
  let changed = 0;
  const withServer = load({ ShellServer: { change: async () => { changed += 1; } }, App: { addListener: async () => ({ remove() {} }) } });
  assert.equal(typeof withServer.changeServer, 'function');
  assert.equal(withServer.serverChoice(), true);
  assert.equal(await withServer.changeServer(), 'changed');
  assert.equal(changed, 1);
  const fixed = load({ App: { addListener: async () => ({ remove() {} }) } });
  assert.equal(fixed.serverChoice(), false);
  assert.equal(await fixed.changeServer(), 'unsupported');
});

test('the device token: signed out 401; signed in it is kept for that person and registered with the relay', async (t) => {
  const d = relayDouble();
  const { db, base, signIn } = await app(t, { relay: d.relay });
  const post = (body, headers = {}) => fetch(`${base}/api/native/push-token`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': APP_UA, ...headers }, body: JSON.stringify(body) });

  assert.equal((await post({ platform: 'android', token: TOKEN, kind: 'alert', app: 'techteamup' })).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_devices').get().n, 0);

  const cookie = await signIn();
  assert.equal((await post({ platform: 'android', token: TOKEN }, { Cookie: cookie })).status, 403, 'no Origin: refused like every other change');
  assert.equal((await post({ platform: 'windows', token: TOKEN }, { Cookie: cookie, Origin: base })).status, 400);
  assert.equal((await post({ platform: 'android', token: 'short' }, { Cookie: cookie, Origin: base })).status, 400);

  const ok = await post({ platform: 'android', token: TOKEN, kind: 'alert', app: 'techteamup' }, { Cookie: cookie, Origin: base });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, push: true });
  const row = db.prepare('SELECT * FROM native_devices').get();
  assert.equal(row.user_id, accountOwnerId(db));
  assert.equal(row.app_version, '1.0.0');
  assert.match(row.push_key, /^key-android-/);
  assert.deepEqual(d.calls[0], { path: '/v1/register', body: { app: APP_ID, platform: 'android', token: TOKEN } });

  // Again (every app start): the same row, no second device.
  await post({ platform: 'android', token: TOKEN }, { Cookie: cookie, Origin: base });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_devices').get().n, 1);

  // Signing out on the phone stops its notifications.
  await fetch(`${base}/logout`, { method: 'POST', redirect: 'manual', headers: { Cookie: cookie, Origin: base, 'User-Agent': APP_UA } });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_devices').get().n, 0);
  assert.ok(d.calls.some((c) => c.path === '/v1/unregister'));
});

test('a member may hand over their token; it is theirs, not the owner\'s', async (t) => {
  const d = relayDouble();
  const { db, base, signIn } = await app(t, { relay: d.relay });
  const id = await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const cookie = await signIn('sam@example.test');
  const r = await fetch(`${base}/api/native/push-token`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': APP_UA, Cookie: cookie, Origin: base }, body: JSON.stringify({ platform: 'ios', token: TOKEN }) });
  assert.equal(r.status, 200);
  assert.equal(db.prepare('SELECT user_id FROM native_devices').get().user_id, id);
});

// The notifier with one phone app registered for the account owner.
async function phone({ sendStatus = 202 } = {}) {
  const { db } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const owner = accountOwnerId(db);
  const d = relayDouble();
  d.setSend(sendStatus);
  db.prepare("INSERT INTO native_devices (platform, token, push_key, user_id, created_at, last_seen_at) VALUES ('android', ?, 'key-1', ?, 1, 1)").run(TOKEN, owner);
  const n = createNotifier({ db, telegram: null, baseUrl: 'https://app.test', vapid: {}, log: quiet, relay: d.relay, quietEveryMs: 0 });
  return { db, owner, n, d };
}
const TASK = { ref: 'SC-1', title: 'Pick a colour', status: 'needs_you', needs: '**Blue** or green?' };

test('an alert goes to the phone app through the relay: same title, words, page and tag as the browser gets', async () => {
  const { n, d, db } = await phone();
  assert.equal(await n.alert(TASK), 'push');
  const s = d.sends();
  assert.equal(s.length, 1);
  assert.deepEqual(s[0].body, { pushKey: 'key-1', title: 'Pick a colour', body: 'Blue or green?', url: '/t/SC-1', tag: 'SC-1', badge: 0 });
  assert.ok(db.prepare('SELECT last_ok_at FROM native_devices').get().last_ok_at, 'delivery recorded');
  // A note on a task (messages) and a test alert from My settings go the same way.
  await n.testAlert(null);
  assert.equal(d.sends().length, 2);
  assert.equal(d.sends()[1].body.title, 'Test alert');
});

test('a phone the relay says is gone (410) is forgotten', async () => {
  const { n, db } = await phone({ sendStatus: 410 });
  await n.alert(TASK);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM native_devices').get().n, 0);
});

test('the phone app keeps the same rules as the browser: alerts turned off, quiet hours', async () => {
  {
    const { n, d, db, owner } = await phone();
    const prefs = readPrefs(db, owner);
    savePrefs(db, owner, { ...prefs, alerts: { ...prefs.alerts, needs: false } });
    assert.equal(await n.alert(TASK), 'off');
    assert.equal(d.sends().length, 0, 'Needs you alerts turned off: the phone app is not told either');
  }
  {
    const { n, d, db, owner } = await phone();
    // Working hours: one minute, twelve hours from now, so it is quiet whenever the test runs.
    const hh = String((new Date().getUTCHours() + 12) % 24).padStart(2, '0');
    saveQuiet(db, { on: true, days: [1, 2, 3, 4, 5, 6, 7], start: `${hh}:00`, end: `${hh}:01`, summary: false }, owner);
    assert.ok(isQuiet(readQuiet(db, owner)));
    assert.equal(await n.alert(TASK), 'held');
    assert.equal(d.sends().length, 0, 'quiet hours: a phone app is a phone, so it stays quiet');
  }
});

test('PUSH_RELAY_URL=off: nothing goes to any relay', async () => {
  const { db } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const calls = [];
  const relay = createRelay({ url: 'off', fetchImpl: async (...a) => (calls.push(a), { status: 202, json: async () => ({}) }) });
  db.prepare("INSERT INTO native_devices (platform, token, push_key, user_id, created_at, last_seen_at) VALUES ('android', ?, 'key-1', ?, 1, 1)").run(TOKEN, accountOwnerId(db));
  const n = createNotifier({ db, telegram: null, baseUrl: 'https://app.test', vapid: {}, log: quiet, relay, quietEveryMs: 0 });
  await n.alert(TASK);
  assert.equal(calls.length, 0);
});

test('a phone the relay has not taken is never shown as on, and the test alert says it was missed', async (t) => {
  let up = false;
  const fetchImpl = async (url) => {
    if (!up) throw new Error('relay down');
    return new URL(url).pathname === '/v1/register' ? { status: 200, json: async () => ({ pushKey: 'k1' }) } : { status: 202, json: async () => ({ ok: true }) };
  };
  const relay = createRelay({ url: 'https://relay.example.test', fetchImpl, log: quiet });
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const notifier = createNotifier({ db: ctx.db, tasks: ctx.tasks, log: quiet, relay });
  const server = await new Promise((r) => { const s = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, notifier, mcpToken: 'mcp-test', urgentToken: 'u', log: quiet, relay }).listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const form = (path, body, cookie) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'User-Agent': APP_UA, ...(cookie ? { Cookie: cookie } : {}) }, body: new URLSearchParams(body) });
  const cookie = (await form('/login', { email: 'owner@example.test', password: PW, next: '/' })).headers.get('set-cookie').split(';')[0];
  const hand = async () => (await fetch(`${base}/api/native/push-token`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'User-Agent': APP_UA, Cookie: cookie }, body: JSON.stringify({ platform: 'ios', token: 'b'.repeat(64), kind: 'alert', app: 'techteamup' }) })).json();
  const settings = async () => (await fetch(`${base}/settings`, { headers: { 'User-Agent': APP_UA, Cookie: cookie } })).text();
  const testAlert = async () => decodeURIComponent((await form('/settings/test-alert', { start: '08:00', end: '18:00', days: '1' }, cookie)).headers.get('location'));

  assert.match(await testAlert(), /no device has app notifications on/);
  assert.deepEqual(await hand(), { ok: true, push: false, reason: 'relay' });
  let page = await settings();
  assert.match(page, /App notifications are not on for any of your devices yet\. They are not working yet for <b>iOS app<\/b>/);
  assert.match(await testAlert(), /Test alert did not reach 1 device \(the server's log says why\)/);

  up = true;
  assert.deepEqual(await hand(), { ok: true, push: true });
  page = await settings();
  assert.match(page, /App notifications are on for <b>iOS app<\/b>\./);
  assert.doesNotMatch(page, /not working yet/);
  assert.match(await testAlert(), /Test alert sent to 1 device/);
});
