import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createNotifier } from '../src/notify.js';
import { createTaskService } from '../src/tasks.js';
import { createTelegram } from '../src/telegram.js';
import { createTranscriber } from '../src/transcribe.js';
import { createConnections, agentKey, SERVICES, silentWav } from '../src/connections.js';
import { createSecretBox, loadMasterKey } from '../src/secretbox.js';
import { readPrefs, savePrefs, migrateTelegramChat, DEFAULT_PREFS } from '../src/prefs.js';
import { heldRefs, migrateQuiet, readQuiet, saveQuiet } from '../src/quiet.js';
import { accountOwnerId, listAgents, removePerson } from '../src/people.js';
import { getTask } from '../src/db.js';
import { fakeAgent, quiet, settling, setup, until } from './helpers.js';

// Two-level settings and the Connections page.

const PW = 'correct horse battery staple';
const box = () => createSecretBox(crypto.randomBytes(32));

async function people(ctx = setup()) {
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(ctx.db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  return { ...ctx, priya, kate, owner: accountOwnerId(ctx.db) };
}

// A service whose live test passes when the key is "good".
const FAKE = {
  key: 'fake',
  name: 'Fake service',
  gives: 'Something useful.',
  needs: 'a key',
  fields: [{ name: 'url', label: 'Fake address', required: true }, { name: 'key', label: 'Fake key', secret: true, required: true }],
  env: { url: ['FAKE_URL'], key: ['FAKE_KEY'] },
  async test(cfg) {
    return cfg.key === 'good-key-1234' || cfg.key === 'good-key-5678' ? { ok: true, message: 'Fake answered.' } : { ok: false, message: 'Fake did not accept that key.' };
  },
};

test('secret box: sealed values open only with the same key; the master key is made once and kept private', () => {
  const k = crypto.randomBytes(32);
  const a = createSecretBox(k);
  const sealed = a.seal({ token: 'abc123' });
  assert.doesNotMatch(sealed, /abc123/);
  assert.notEqual(a.seal({ token: 'abc123' }), sealed, 'a fresh nonce each time');
  assert.deepEqual(a.open(sealed), { token: 'abc123' });
  assert.throws(() => createSecretBox(crypto.randomBytes(32)).open(sealed));
  assert.throws(() => a.open(sealed.slice(0, -4) + 'AAAA'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-key-'));
  const first = loadMasterKey({ env: {}, dir, log: quiet });
  assert.equal(first.from, path.join(dir, 'encryption.key'));
  assert.equal(fs.statSync(first.from).mode & 0o777, 0o600);
  assert.ok(first.key.equals(loadMasterKey({ env: {}, dir, log: quiet }).key), 'kept, not remade');
  assert.equal(loadMasterKey({ env: { ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64url') }, dir, log: quiet }).from, 'ENCRYPTION_KEY');
  fs.rmSync(dir, { recursive: true });
});

test('connections: moved from env once, sealed in the database, never shown; connect is tested live first', async () => {
  const { db } = setup();
  const k = box();
  const changes = [];
  const c = createConnections({ db, box: k, services: [FAKE], log: quiet });
  c.onChange((key, cfg) => changes.push([key, cfg?.key || null]));
  assert.equal(c.on('fake'), false);
  assert.match(c.view('fake').needs, /a key/);
  assert.deepEqual(c.importEnv({ FAKE_URL: 'http://fake.test/', FAKE_KEY: 'good-key-1234' }), ['fake']);
  assert.deepEqual(c.importEnv({ FAKE_URL: 'http://other.test', FAKE_KEY: 'other' }), [], 'only once: the database counts after that');
  assert.deepEqual(c.config('fake'), { url: 'http://fake.test', key: 'good-key-1234' });
  const raw = db.prepare('SELECT * FROM connections WHERE key = ?').get('fake');
  assert.doesNotMatch(JSON.stringify(raw), /good-key-1234/, 'the key is sealed at rest');
  assert.equal(raw.how, 'env');
  const view = c.view('fake');
  assert.doesNotMatch(JSON.stringify(view), /good-key-1234/, 'the page never gets the key');
  assert.equal(view.fields.find((f) => f.name === 'key').saved, true);
  // A failing test keeps nothing; a blank key keeps the saved one.
  await assert.rejects(c.connect('fake', { url: 'http://fake.test', key: 'wrong' }), /did not accept/);
  assert.equal(c.config('fake').key, 'good-key-1234');
  // ...but only at the same address: a new address needs the key again, so it is never sent there.
  await assert.rejects(c.connect('fake', { url: 'http://new.test', key: '' }, { by: 7 }), /address changed/);
  await c.connect('fake', { url: 'http://fake.test', key: '' }, { by: 7 });
  assert.deepEqual(c.config('fake'), { url: 'http://fake.test', key: 'good-key-1234' });
  await assert.rejects(c.connect('fake', { url: 'ftp://x', key: 'good-key-1234' }), /web address/);
  await c.connect('fake', { url: 'http://new.test', key: 'good-key-5678' });
  assert.equal((await c.test('fake')).ok, true);
  assert.equal(c.view('fake').test_ok, true);
  // Another master key can't read it: the page says connect again, the feature is off.
  const other = createConnections({ db, box: box(), services: [FAKE], log: quiet });
  assert.equal(other.config('fake'), null);
  assert.equal(other.view('fake').unreadable, true);
  assert.equal(c.disconnect('fake'), true);
  assert.deepEqual(c.importEnv({ FAKE_URL: 'http://fake.test/', FAKE_KEY: 'good-key-1234' }), [], 'disconnected stays off at the next start');
  assert.equal(c.on('fake'), false);
  assert.deepEqual(changes.map((x) => x[1]), ['good-key-1234', 'good-key-1234', 'good-key-5678', null]);
});

test('the built-in connections: each has fields, env names and a live test that says why it failed', async () => {
  assert.deepEqual(SERVICES.map((s) => s.key), ['telegram', 'email', 'files', 'voice', 'transcribe']);
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/getMe')) return new Response(JSON.stringify(u.includes('botgood') ? { ok: true, result: { username: 'ttu_bot' } } : { ok: false }), { status: u.includes('botgood') ? 200 : 401 });
    if (u.includes('/sendMessage')) return new Response('{"ok":true}', { status: 200 });
    if (u.endsWith('/health')) return new Response('{"ok":true,"voice":"v","model":"m"}', { status: 200 });
    if (u.endsWith('/call')) return new Response('', { status: opts.headers?.['X-Voice-Token'] === 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90' ? 426 : 401 });
    if (u.includes('/transcribe')) return new Response('{"text":""}', { status: opts.headers?.authorization === 'Bearer tt' ? 200 : 401 });
    return new Response('', { status: 404 });
  };
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet, fetchImpl });
  assert.match((await c.connect('telegram', { bot_token: 'botgood' }, { ctx: { chat: '' } })).message, /@ttu_bot.*Add your Telegram chat ID/);
  assert.equal((await c.test('telegram')).message, 'Connected to @ttu_bot.', 'the app\'s own test messages nobody');
  assert.match((await c.test('telegram', { chat: '123456' })).message, /test message went/);
  await assert.rejects(c.connect('telegram', { bot_token: 'botbad' }), /did not accept that bot token/);
  await c.connect('voice', { url: 'http://127.0.0.1:3142', token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90' });
  await assert.rejects(c.connect('voice', { url: 'http://127.0.0.1:3142', token: '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0' }), /did not accept that token/);
  await c.connect('transcribe', { url: 'http://127.0.0.1:3143', token: 'tt', language: '', words: 'Max, Bricks' });
  assert.equal(c.config('transcribe').language, 'en', 'blank language keeps the old default');
  assert.equal(silentWav().subarray(0, 4).toString(), 'RIFF');
});

test('My settings: defaults are what one owner always had; saves check their input; old settings move across', async () => {
  const { db, priya } = await people();
  assert.deepEqual(readPrefs(db, priya).alerts, DEFAULT_PREFS.alerts);
  assert.equal(readPrefs(db, priya).telegram.when, 'backup');
  assert.equal(readPrefs(db, priya).follow, 'status');
  assert.throws(() => savePrefs(db, priya, { telegram: { chat: 'not a chat' } }), /chat ID is a number/);
  assert.throws(() => savePrefs(db, priya, { follow: 'sometimes' }), /how closely/);
  savePrefs(db, priya, { alerts: { needs: true, review: false, messages: true }, telegram: { chat: '987654', when: 'always' }, follow: 'all', quiet: { on: true, days: [1], start: '09:00', end: '17:00', summary: true } });
  assert.equal(readPrefs(db, priya).alerts.review, false);
  assert.equal(readQuiet(db, priya).start, '09:00');
  assert.equal(readQuiet(db).on, false, "the account owner's own hours are untouched");
  // The account owner's quiet hours from before (meta.quiet_hours) and Telegram chat from the env.
  db.prepare("INSERT INTO meta (key, value) VALUES ('quiet_hours', ?)").run(JSON.stringify({ on: true, days: [1, 2], start: '07:00', end: '19:00', summary: false }));
  assert.equal(migrateQuiet(db), true);
  assert.deepEqual(readQuiet(db), { on: true, days: [1, 2], start: '07:00', end: '19:00', summary: false });
  assert.equal(db.prepare("SELECT 1 FROM meta WHERE key = 'quiet_hours'").get(), undefined);
  assert.equal(migrateTelegramChat(db, { TELEGRAM_ALERT_CHAT_ID: '555111' }), true);
  assert.equal(readPrefs(db, null).telegram.chat, '555111');
  assert.equal(migrateTelegramChat(db, { TELEGRAM_ALERT_CHAT_ID: '999' }), false, 'never over what they set');
  removePerson(db, priya);
  assert.equal(db.prepare('SELECT 1 FROM user_prefs WHERE user_id = ?').get(priya), undefined);
});

// The app wired as in main(): the notifier, the task service, a Telegram that records each send.
async function wired() {
  const ctx = await people();
  const pushes = [];
  const sent = [];
  const sender = { setVapidDetails() {}, async sendNotification(sub, body) {
    pushes.push({ to: sub.endpoint.split('/').pop(), body: JSON.parse(body) });
  } };
  let token = 'bot-token';
  const telegram = createTelegram({ token: () => token, chatId: () => readPrefs(ctx.db, null).telegram.chat, fetchImpl: async (url, o) => (sent.push({ chat: JSON.parse(o.body).chat_id, text: JSON.parse(o.body).text }), new Response('{}', { status: 200 })), log: quiet });
  const notifier = createNotifier({ db: ctx.db, telegram, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet, sweepDelayMs: 5, quietEveryMs: 0 });
  const tasks = settling(createTaskService({ db: ctx.db, adapter: fakeAgent(), telegram, notifier, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  const sub = (name, user, ua = 'Mozilla/5.0 (Macintosh) Chrome/131.0') => notifier.subscribe({ endpoint: `https://fcm.googleapis.com/fcm/send/${name}`, keys: { p256dh: 'a', auth: 'b' } }, ua, user);
  sub('owner', ctx.owner);
  sub('priya', ctx.priya);
  sub('kate-phone', ctx.kate, 'Mozilla/5.0 (Linux; Android 15; K) Chrome/131.0');
  sub('kate-mac', ctx.kate);
  ctx.db.prepare('UPDATE push_subs SET last_ok_at = ?').run(Date.now());
  return { ...ctx, pushes, sent, notifier, tasks, setToken: (t) => (token = t) };
}

test('alerts follow each owner\'s own choices: which, Telegram, quiet hours', async (tc) => {
  // Midday: her working hours below are the first minute of the day, so the test failed when run in it.
  tc.mock.timers.enable({ apis: ['Date'], now: new Date().setUTCHours(12, 0, 0, 0) });
  const w = await wired();
  const { db, kate, tasks, notifier, pushes, sent } = w;
  // Kate owns a task, turned review alerts off, uses Telegram always, and is in her quiet hours.
  const t = await tasks.create({ brand: 'SC', title: 'Kate\'s', brief: 'x', start: false, owner: 'Kate' });
  savePrefs(db, kate, { alerts: { needs: true, review: false, messages: true }, telegram: { chat: '42424242', when: 'always' }, follow: 'status' });
  assert.equal(await notifier.alert({ ...getTask(db, t.ref), status: 'review' }), 'off');
  assert.equal(await notifier.alert({ ...getTask(db, t.ref), status: 'needs_you', needs: 'Pick' }), 'telegram');
  assert.deepEqual(sent.map((s) => s.chat), ['42424242'], 'to her own chat');
  assert.deepEqual(pushes.filter((p) => p.body.tag === t.ref).map((p) => p.to).sort(), ['kate-mac', 'kate-phone']);
  // Her quiet hours hold her phone only (and Telegram), not the owner's.
  saveQuiet(db, { on: true, days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '00:01', summary: true }, kate);
  pushes.length = 0;
  sent.length = 0;
  assert.equal(await notifier.alert({ ...getTask(db, t.ref), status: 'needs_you', needs: 'Pick again' }), 'held');
  assert.deepEqual(pushes.map((p) => p.to), ['kate-mac']);
  assert.equal(sent.length, 0);
  assert.deepEqual(heldRefs(db, kate), [t.ref]);
  assert.deepEqual(heldRefs(db), [], "nothing held for the account owner");
  // The owner's own alert is unaffected, and by default goes by push only while push works.
  const mine = await tasks.create({ brand: 'SC', title: 'Mine', brief: 'x', start: false });
  assert.equal(await notifier.alert({ ...getTask(db, mine.ref), status: 'needs_you', needs: 'Yes?' }), 'push');
  // A disconnected Telegram is simply not used.
  w.setToken('');
  saveQuiet(db, { on: false, days: [1], start: '08:00', end: '18:00', summary: true }, kate);
  sent.length = 0;
  assert.equal(await notifier.alert({ ...getTask(db, t.ref), status: 'needs_you', needs: 'Third' }), 'push');
  assert.equal(sent.length, 0);
  tasks.stop();
});

test('watchers follow a task as closely as they chose; nobody hears of their own change', async () => {
  const w = await wired();
  const { db, priya, kate, tasks, pushes } = w;
  savePrefs(db, priya, { alerts: DEFAULT_PREFS.alerts, follow: 'all', telegram: { chat: '', when: 'backup' } });
  savePrefs(db, kate, { alerts: DEFAULT_PREFS.alerts, follow: 'done', telegram: { chat: '', when: 'backup' } });
  const { ref } = await tasks.create({ brand: 'SC', title: 'Followed', brief: 'x', start: false, watchers: ['Priya', 'Kate'] });
  const notes = (to) => pushes.filter((p) => p.to === to && p.body.url === `/t/${ref}` && /^msg-/.test(p.body.tag)).map((p) => p.body.body);
  tasks.update(ref, { summary: 'Halfway there' });
  await until(() => notes('priya').length === 1);
  assert.deepEqual(notes('priya'), ['Halfway there']);
  tasks.update(ref, { status: 'review', summary: 'All done', result: 'r', purpose: 'p', next_step: 'nothing' });
  await until(() => notes('priya').length === 2);
  assert.match(notes('priya')[1], /^Ready for review: All done/);
  assert.deepEqual(notes('kate-mac'), [], 'finished only: nothing yet');
  tasks.approve(ref);
  await until(() => notes('kate-mac').length === 1 && notes('priya').length === 3);
  assert.match(notes('kate-mac')[0], /^Done/);
  // Someone's own change never comes back to them.
  const before = notes('priya').length;
  await w.notifier.follow(getTask(db, ref), 'done', { by: priya });
  assert.equal(notes('priya').length, before);
  tasks.stop();
});

test('a member\'s My settings and an admin\'s Admin settings over the web; keys never reach the page', async (t) => {
  const ctx = await people();
  const { db, priya } = ctx;
  t.after(() => ctx.tasks.stop());
  const connections = createConnections({ db, box: box(), services: [FAKE], log: quiet });
  const configured = [];
  connections.define({ key: agentKey('main'), name: 'Agent', gives: '', fields: FAKE.fields, test: FAKE.test });
  connections.onChange((key, cfg) => key === agentKey('main') && configured.push(cfg.key));
  const auth = createAuth({ db, log: quiet, delayMs: 1 });
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'm', urgentToken: 'u', log: quiet, connections });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const form = (cookie, p, pairs) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(pairs).toString() });
  const page = async (cookie, p) => (await fetch(base + p, { headers: { cookie } })).text();

  // Priya (a member) changes her own settings only.
  const rc = await login('priya@example.test');
  let html = await page(rc, '/settings');
  assert.match(html, /<h1 class="headline">My settings<\/h1>/);
  assert.match(html, /Telegram alerts are off for everyone: an admin connects Telegram/);
  assert.doesNotMatch(html, /href="\/admin"/, 'no Admin settings in a member\'s menu');
  let res = await form(rc, '/settings', [['my', '1'], ['name', 'Priya R'], ['alert_needs', '1'], ['alert_messages', '1'], ['follow', 'done'], ['tg_when', 'off'], ['tg_chat', ''], ['start', '08:00'], ['end', '18:00'], ['days', '1'], ['summary', '1']]);
  assert.equal(res.status, 303);
  assert.equal(readPrefs(db, priya).alerts.review, false);
  assert.equal(readPrefs(db, priya).follow, 'done');
  assert.equal(db.prepare('SELECT name FROM users WHERE id = ?').get(priya).name, 'Priya R');
  assert.equal(readPrefs(db, null).follow, 'status', "the owner's settings are untouched");
  res = await form(rc, '/settings', [['my', '1'], ['tg_chat', 'abc'], ['tg_when', 'always'], ['follow', 'all'], ['start', '08:00'], ['end', '18:00']]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /chat ID is a number/);
  res = await form(rc, '/settings/test-alert', [['my', '1'], ['alert_needs', '1'], ['follow', 'all'], ['tg_when', 'off'], ['start', '08:00'], ['end', '18:00']]);
  assert.equal(res.status, 303);
  assert.match(decodeURIComponent(res.headers.get('location')), /Test alert no device has app notifications on/);
  for (const p of ['/admin/connections', '/admin/agents', '/admin/new-tasks']) assert.equal((await fetch(base + p, { redirect: 'manual', headers: { cookie: rc } })).status, 403, p);
  assert.equal((await form(rc, '/admin/connections/fake', [['url', 'http://x.test'], ['key', 'good-key-1234']])).status, 403);
  assert.equal(connections.on('fake'), false);

  // The owner connects the service: a failing key keeps nothing; a good one is kept and never shown.
  const oc = await login('owner@example.test');
  html = await page(oc, '/admin/connections');
  assert.match(html, /<h1 class="headline">Admin settings<\/h1>/);
  assert.match(html, /aria-current="page"><span class="tab-l" data-l="Connections">/);
  assert.match(html, /Off until it is connected. It needs a key/);
  res = await form(oc, '/admin/connections/fake', [['url', 'http://x.test'], ['key', 'bad']]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Fake did not accept that key/);
  assert.equal(connections.on('fake'), false);
  res = await form(oc, '/admin/connections/fake', [['url', 'http://x.test'], ['key', 'good-key-1234']]);
  assert.equal(res.status, 303);
  html = await page(oc, '/admin/connections');
  assert.doesNotMatch(html, /good-key-1234/);
  assert.match(html, /Saved \(hidden\)/);
  assert.match(html, /Connected<\/span>/);
  res = await form(oc, '/admin/connections/fake/test', []);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Last test .*Fake answered/);
  assert.equal((await form(oc, '/admin/connections/nothing', [])).status, 404);
  res = await form(oc, '/admin/connections/fake/disconnect', []);
  assert.equal(res.status, 303);
  assert.equal(connections.on('fake'), false);

  // Agents: connected with a live test; a new key reaches the running adapter; who may use it.
  const agent = listAgents(db)[0];
  res = await form(oc, `/admin/agents/${agent.id}/connection`, [['url', 'http://agent.test'], ['key', 'good-key-5678']]);
  assert.equal(res.status, 303);
  assert.deepEqual(configured, ['good-key-5678']);
  html = await page(oc, '/admin/agents');
  assert.doesNotMatch(html, /good-key-5678/);
  assert.match(html, /Who may use/);
  res = await form(oc, `/admin/agents/${agent.id}/people`, [['person', String(priya)]]);
  assert.equal(res.status, 303);
  assert.ok(db.prepare('SELECT 1 FROM user_agents WHERE user_id = ? AND agent_id = ?').get(priya, agent.id));
  assert.equal((await form(oc, `/admin/agents/${agent.id}/people`, [])).status, 303);
  assert.equal(db.prepare('SELECT 1 FROM user_agents WHERE user_id = ? AND agent_id = ?').get(priya, agent.id), undefined);
  // People keeps its old address; Account menu has both levels.
  assert.equal((await fetch(`${base}/people`, { redirect: 'manual', headers: { cookie: oc } })).headers.get('location'), '/admin/people');
  html = await page(oc, '/');
  assert.match(html, /href="\/settings" class="menu-link">My settings/);
  assert.match(html, /href="\/admin" class="menu-link">Admin settings/);
});

test('features read their connection live: voice notes and calls turn on and off without a restart', () => {
  const { db } = setup();
  let cfg = null;
  const tr = createTranscriber({ db, settings: () => cfg, log: quiet });
  assert.equal(tr.enabled, false);
  cfg = { url: 'http://127.0.0.1:1', token: 't', language: '', words: '' };
  assert.equal(tr.enabled, true);
  cfg = null;
  assert.equal(tr.enabled, false);
  tr.stop();
});
