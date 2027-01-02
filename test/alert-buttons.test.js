// Buttons on the phone app's alerts (src/alertactions.js): which phones get them, and what a press may do. The alert
// passes through the relay and Google, so its token must be worthless without the phone's own sign-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createApp } from '../src/server.js';
import { createAuth, setOwner, addPerson } from '../src/auth.js';
import { createNotifier } from '../src/notify.js';
import { createRelay } from '../src/nativeapp.js';
import { createUrgent } from '../src/urgent.js';
import { sealOf } from '../src/alertactions.js';
import { getTask } from '../src/db.js';
import { handle, resetCaches } from '../relay/push/lib/relay.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const UA = (v, push) => `Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 AppShell/techteamup/${v} AppShellPush/${push}`;
const NEW = UA('1.0.3', 3);
const TOKEN = (n) => `device${n}:APA91b${'x'.repeat(120)}`;

async function rig(t) {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  const sends = [];
  const relay = createRelay({
    url: 'https://relay.example.test',
    log: quiet,
    fetchImpl: async (url, o) => {
      const body = JSON.parse(o.body);
      if (url.endsWith('/v1/send')) sends.push(body);
      return { status: url.endsWith('/v1/send') ? 202 : 200, json: async () => ({ pushKey: `key-${body.token}` }) };
    },
  });
  const urgent = createUrgent({ db: ctx.db, log: quiet, changed: () => {}, deliver: () => {} });
  const notifier = createNotifier({ db: ctx.db, telegram: null, baseUrl: 'https://app.test', vapid: {}, log: quiet, relay, quietEveryMs: 0 });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, notifier, urgent, relay, mcpToken: 'm', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    urgent.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, cookie, headers = {}) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base, 'User-Agent': NEW, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body) });
  const signIn = async (email = 'owner@example.test') => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'User-Agent': NEW }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('ttu_session'));
  };
  const phone = async (cookie, n = 1, ua = NEW, platform = 'android') => assert.equal((await post('/api/native/push-token', { platform, token: TOKEN(n) }, cookie, { 'User-Agent': ua })).status, 200);
  const make = async (up) => {
    const { ref } = await ctx.tasks.create({ brand: 'SC', title: 'Pick a van', brief: 'b', start: false, notify: false });
    ctx.tasks.update(ref, up);
    return ref;
  };
  const alert = async (ref) => {
    sends.length = 0;
    await notifier.alert(getTask(ctx.db, ref));
    return sends.at(-1);
  };
  let presses = 0;
  // What the app posts for a button on an alert it showed.
  const pressOf = (s, action, over = {}) => ({ token: s.action_token, action, id: `press-${++presses}`, seal: sealOf(s.title, s.body, s.actions.find((a) => a.id === action)?.title), ...over });
  const press = async (body, cookie, headers) => {
    const r = await post('/api/native/action', body, cookie, headers);
    return { ...(await r.json()), status: r.status };
  };
  return { ...ctx, sends, notifier, urgent, base, post, signIn, phone, make, alert, pressOf, press };
}
const REVIEW = { status: 'review', summary: 's', result: 'The blue van', purpose: 'p', next_step: 'nothing' };
const NEEDS = { status: 'needs_you', summary: 's', needs: 'Which day suits?', context: 'Two are free.', options: ['Monday', 'Tuesday'] };

test('only an Android app that says it can gets buttons, the same ones as the browser; every other phone gets the plain alert', async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  const review = await x.make(REVIEW);
  await x.phone(cookie, 1, UA('1.0.2', 2));
  let s = await x.alert(review);
  assert.deepEqual(Object.keys(s).sort(), ['badge', 'body', 'pushKey', 'tag', 'title', 'url'], 'the installed 1.0.2: as before');
  await x.phone(cookie, 2, NEW, 'ios');
  await x.phone(cookie, 1); // the same phone after the update
  await x.alert(review);
  assert.equal(x.sends.length, 2);
  assert.equal(x.sends.filter((m) => m.actions).length, 1, 'the iPhone has no buttons');
  s = x.sends.find((m) => m.actions);
  assert.deepEqual(s.actions, [{ id: 'approve', title: 'Approve' }, { id: 'snooze', title: 'Snooze until tomorrow' }]);
  assert.match(s.action_token, /^[\w-]{32}$/);
  assert.ok(!JSON.stringify(x.db.prepare('SELECT * FROM alert_actions').all()).includes(s.action_token), 'kept only as a hash');
  await x.alert(await x.make(NEEDS));
  assert.deepEqual(x.sends.find((m) => m.actions).actions, [{ id: 'snooze', title: 'Snooze until tomorrow' }], 'a decision is never answered from the alert');
  x.sends.length = 0;
  await x.notifier.testAlert(null);
  assert.ok(x.sends.length === 2 && x.sends.every((m) => !m.actions && !m.action_token), 'an alert with nothing to press has no buttons');
});

test('an iPhone is told that something happened, never a title, a question or a message; Android keeps them', async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  await x.phone(cookie, 1);
  await x.phone(cookie, 2, NEW, 'ios');
  const iphone = (n = 2) => {
    assert.equal(x.sends.length, n);
    const s = x.sends.find((m) => m.pushKey === `key-${TOKEN(2)}`);
    assert.doesNotMatch(JSON.stringify(s), /van|day suits|Patel|Alpha|alpha|Code for/);
    return s;
  };
  const a = await x.make(NEEDS);
  await x.alert(a);
  let s = iphone();
  assert.deepEqual([s.kind, s.url, s.tag], ['needs_you', `/t/${a}`, a]);
  assert.ok(x.sends.some((m) => m.title === 'Pick a van'));
  await x.alert(await x.make(REVIEW));
  assert.equal(iphone().kind, 'review');
  x.sends.length = 0;
  await x.notifier.tell(getTask(x.db, a), 'Mrs Patel asked for a refund', [null]);
  assert.equal(iphone().kind, 'task');
  x.sends.length = 0;
  await x.notifier.projectAlert({ name: 'Alpha Foods', slug: 'alpha-foods', result: 'Mrs Patel agreed' });
  s = iphone();
  assert.deepEqual([s.kind, s.url, s.tag], ['project', '/projects', '']);
  x.sends.length = 0;
  await x.notifier.urgent({ id: 7, kind: 'code', question: 'Code for Mrs Patel', options: '[]', expires_at: Date.now() + 600_000 });
  assert.equal(iphone().kind, 'code');
});

test('Approve and Snooze do what the page does, once; the same press again is answered ok', async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  await x.phone(cookie);
  const a = await x.make(REVIEW);
  const s = await x.alert(a);
  const p = x.pressOf(s, 'approve');
  assert.deepEqual((({ status, error }) => ({ status, error }))(await x.press(p, cookie)), { status: 200, error: undefined });
  assert.equal(getTask(x.db, a).status, 'done');
  assert.equal((await x.press(p, cookie)).status, 200, 'the phone asking again after a lost answer');
  const again = await x.press(x.pressOf(s, 'approve'), cookie);
  assert.deepEqual([again.status, again.error], [409, "You've already answered this alert."]);
  const b = await x.make(NEEDS);
  assert.equal((await x.press(x.pressOf(await x.alert(b), 'snooze'), cookie)).status, 200);
  assert.ok(getTask(x.db, b).snoozed_until > Date.now());
});

test('the token alone does nothing: signed out, another person, another sign-in, another site', async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  await x.phone(cookie);
  await addPerson(x.db, { email: 'sam@example.test', name: 'Sam', role: 'admin', password: PW });
  const ref = await x.make(REVIEW);
  const s = await x.alert(ref);
  const none = await x.press(x.pressOf(s, 'approve'));
  assert.deepEqual([none.status, none.error], [401, 'Sign in first.']);
  assert.equal((await x.press(x.pressOf(s, 'approve'), await x.signIn('sam@example.test'))).status, 409, 'an admin, but not the person alerted');
  assert.equal((await x.press(x.pressOf(s, 'approve'), await x.signIn())).status, 409, 'the same person signed in somewhere else');
  assert.equal((await x.press(x.pressOf(s, 'approve'), cookie, { Origin: 'https://evil.example' })).status, 403);
  await x.post('/logout', {}, cookie);
  assert.equal((await x.press(x.pressOf(s, 'approve'), cookie)).status, 401, 'after signing out');
  assert.equal(getTask(x.db, ref).status, 'review');
});

test('an alert changed on the way, made up, out of date or about a task that has moved on does nothing and says so', async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  await x.phone(cookie);
  const ref = await x.make(REVIEW);
  let s = await x.alert(ref);
  // The relay or Google showing other words, or 'Snooze' on the button that approves.
  for (const over of [{ seal: sealOf('Another task', s.body, 'Approve') }, { seal: sealOf(s.title, s.body, 'Snooze until tomorrow') }, { seal: undefined }, { token: 'x'.repeat(32) }, { token: 5 }, { action: 'delete' }, { id: '' }]) {
    const r = await x.press(x.pressOf(s, 'approve', over), cookie);
    assert.ok(r.status === 409 || r.status === 400, JSON.stringify(over));
    assert.equal(r.error, 'This alert is out of date.');
  }
  x.db.prepare('UPDATE alert_actions SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await x.press(x.pressOf(s, 'approve'), cookie)).error, 'This alert is out of date.');
  s = await x.alert(ref);
  x.db.prepare("UPDATE tasks SET result = 'The red van' WHERE ref = ?").run(ref);
  const moved = await x.press(x.pressOf(s, 'approve'), cookie);
  assert.deepEqual([moved.status, moved.error], [409, 'This task has moved on since the alert, so nothing was done.']);
  assert.equal(getTask(x.db, ref).status, 'review', 'the second result was never seen, so it is not approved');
  const first = await x.alert(ref);
  const second = await x.alert(ref);
  assert.equal((await x.press(x.pressOf(first, 'approve'), cookie)).status, 409, 'a newer alert replaces the older one');
  assert.equal((await x.press(x.pressOf(second, 'approve'), cookie)).status, 200);
});

test("the page's own rules still decide: a member who no longer leads the task can't approve it from an alert", async (t) => {
  const x = await rig(t);
  const id = await addPerson(x.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const ref = await x.make(REVIEW);
  const lead = (who) => x.db.prepare('UPDATE tasks SET owner_id = ? WHERE ref = ?').run(who, ref);
  lead(id);
  const cookie = await x.signIn('sam@example.test');
  await x.phone(cookie);
  const s = await x.alert(ref);
  lead(null);
  const r = await x.press(x.pressOf(s, 'approve'), cookie);
  assert.ok(r.status === 403 || r.status === 404, `answered ${r.status}`);
  assert.equal(getTask(x.db, ref).status, 'review');
  lead(id);
  assert.equal((await x.press(x.pressOf(s, 'approve'), cookie)).status, 200, 'a refused press leaves nothing half done');
});

test("an urgent request's answers are its buttons, until it is answered or out of time", async (t) => {
  const x = await rig(t);
  const cookie = await x.signIn();
  await x.phone(cookie);
  const raise = async () => {
    const { id } = x.urgent.raise({ question: 'Ring you now?', kind: 'confirm', options: ['Yes, ring', 'Not now', 'Later'] });
    x.sends.length = 0;
    await x.notifier.urgent(x.db.prepare('SELECT * FROM urgent_asks WHERE id = ?').get(id));
    return { id, s: x.sends.at(-1) };
  };
  const one = await raise();
  assert.deepEqual(one.s.actions, [{ id: 'u0', title: 'Yes, ring' }, { id: 'u1', title: 'Not now' }]);
  assert.equal((await x.press(x.pressOf(one.s, 'u1'), cookie)).status, 200);
  assert.equal(x.db.prepare('SELECT answer FROM urgent_asks WHERE id = ?').get(one.id).answer, 'Not now');
  const two = await raise();
  x.urgent.answer(two.id, 'Later');
  const r = await x.press(x.pressOf(two.s, 'u0'), cookie);
  assert.deepEqual([r.status, r.error], [409, 'Already answered.']);
});

test('the relay passes buttons on as a message the app draws, checks them strictly and sends iPhones the plain alert', async () => {
  resetCaches();
  const pem = (type, o) => generateKeyPairSync(type, o).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const env = { RELAY_SECRET: 'x'.repeat(40), FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'p', client_email: 'a@b', private_key: pem('rsa', { modulusLength: 2048 }) }), APNS_KEY: pem('ec', { namedCurve: 'P-256' }), APNS_KEY_ID: 'K', APNS_TEAM_ID: 'T' };
  const out = [];
  const doFetch = async (url, o) => {
    if (new URL(url).host === 'oauth2.googleapis.com') return Response.json({ access_token: 'a' });
    out.push(JSON.parse(o.body));
    return new Response('{}', { status: 200 });
  };
  const call = async (path, body) => {
    const r = await handle(new Request(`https://r.example${path}`, { method: 'POST', body: JSON.stringify(body) }), env, { fetch: doFetch });
    return { ...(await r.json()), status: r.status };
  };
  const key = async (platform, token) => (await call('/v1/register', { app: 'com.techteamup.app', platform, token })).pushKey;
  const android = await key('android', TOKEN(1));
  const good = { title: 'Pick a van', body: 'Ready', url: '/t/SC-1', tag: 'SC-1', badge: 2, actions: [{ id: 'approve', title: 'Approve' }], action_token: 'a'.repeat(32) };
  assert.equal((await call('/v1/send', { pushKey: android, ...good })).status, 202);
  const m = out[0].message;
  assert.equal(m.notification, undefined);
  assert.equal(m.android.notification, undefined);
  assert.deepEqual(m.data, { shell: '1', title: 'Pick a van', body: 'Ready', url: '/t/SC-1', tag: 'SC-1', badge: '2', actions: '[{"id":"approve","title":"Approve"}]', action_token: 'a'.repeat(32) });
  assert.equal((await call('/v1/send', { pushKey: await key('ios', 'ab'.repeat(32)), ...good })).status, 202);
  assert.ok(!JSON.stringify(out[1]).includes('action'), 'nothing of the buttons goes to Apple');
  out.length = 0;
  const b = { id: 'a', title: 'A' };
  const lists = [undefined, [], [b, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }, { id: 'd', title: 'D' }], 'approve', [b, b], [{ ...b, url: '/x' }], [{ id: 'A b', title: 'A' }], [{ id: 'a', title: ' ' }], [{ id: 'a', title: 'x'.repeat(41) }], [{ id: 'a', title: 'a\nb' }], [null]];
  const tokens = [undefined, 'short', `${'a'.repeat(32)}/`, 'a'.repeat(65), 7];
  const bads = [...lists.map((actions) => ({ actions })), ...tokens.map((action_token) => ({ action_token })), { data: { action_url: '/x' } }, { data: { action_token: 'x' } }];
  for (const bad of bads) assert.equal((await call('/v1/send', { pushKey: android, ...good, ...bad })).status, 400, JSON.stringify(bad));
  assert.equal(out.length, 0);
});
