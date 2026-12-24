import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { setupCode } from '../src/firstrun.js';
import { createFiles, localFetcher } from '../src/files.js';
import { createVoice } from '../src/voice.js';
import { createNotifier, pushEndpointOk } from '../src/notify.js';
import net from 'node:net';
import { getTask } from '../src/db.js';
import { accountOwnerId, mainAgent, savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// The pre-release security review: what a member, a signed-out caller or a stranger
// on the network must not be able to do. An admin's app is unchanged by every fix here.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

// The account: its owner (an admin), Priya (a member who sees the SC workspace) and Kate (a member
// who sees only LL). Both may use the main agent.
async function account(t, extra = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(ctx.db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const brand = (k) => String(ctx.db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id);
  savePerson(ctx.db, priya, { access: { workspace: [brand('SC')] }, agents: [mainAgent(ctx.db).id] });
  savePerson(ctx.db, kate, { access: { workspace: [brand('LL')] }, agents: [mainAgent(ctx.db).id] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec-root-'));
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec-')), fetcher: localFetcher({ roots: [root] }), log: quiet });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP, ...(extra.auth || {}) });
  // Voice calls, when the test gives the voice service's settings (settings() is read at each use,
  // as the app's Voice calls connection is).
  const voice = extra.voice ? createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, settings: extra.voice, log: quiet }) : null;
  const app = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, files, mcpToken: MCP, urgentToken: 'u', log: quiet, ...(typeof extra.app === 'function' ? extra.app(ctx) : extra.app || {}) });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  voice?.attach(server);
  t.after(() => {
    voice?.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const as = (cookie) => ({
    get: (p, headers = {}) => fetch(base + p, { redirect: 'manual', headers: { cookie, ...headers } }),
    send: (method, p, body, headers = {}) => fetch(base + p, { method, redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: body == null ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }),
  });
  return { ...ctx, files, root, server, voice, auth, base, login, as, priya, kate, owner: accountOwnerId(ctx.db) };
}

const png = () => sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer();

// --- 1. Files follow the tasks they belong to ---------------------------------------------------

test('files: a member opens only files on tasks they can see; admins and the agent key open all', async (t) => {
  const a = await account(t);
  const seen = await a.tasks.create({ brand: 'SC', title: 'Priya can see this', brief: 'x', start: false });
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Nobody but admins', brief: 'x', start: false });
  const img = await png();
  const onSeen = await a.files.saveUpload({ name: 'seen.png', mime: 'image/png', stream: Readable.from([img]), taskId: getTask(a.db, seen.ref).id });
  const onHidden = await a.files.saveUpload({ name: 'hidden.png', mime: 'image/png', stream: Readable.from([img]), taskId: getTask(a.db, hidden.ref).id });
  const priya = a.as(await a.login('priya@example.test'));
  const admin = a.as(await a.login('owner@example.test'));

  for (const p of ['', '/thumb', '/pages', '/page/1']) {
    const r = await priya.get(`/files/${onHidden.id}${p}`);
    assert.equal(r.status, 404, `member opened a hidden task's file at /files/:id${p}`);
  }
  const meta = await (await priya.get(`/files/meta?ids=${onHidden.id},${onSeen.id}`)).json();
  assert.deepEqual(meta[onHidden.id], { ok: false }, 'meta tells a member nothing about a hidden task\'s file');
  assert.equal(meta[onSeen.id].ok, true);
  assert.equal((await priya.get(`/files/${onSeen.id}`)).status, 200);
  assert.equal((await priya.get(`/files/${onSeen.id}/thumb`)).status, 200);

  // An admin, and the agent with the account's MCP key, open every file as before.
  assert.equal((await admin.get(`/files/${onHidden.id}`)).status, 200);
  assert.equal((await admin.get(`/files/${onHidden.id}/thumb`)).status, 200);
  assert.equal((await (await admin.get(`/files/meta?ids=${onHidden.id}`)).json())[onHidden.id].ok, true);
  assert.equal((await fetch(`${a.base}/files/${onHidden.id}`, { headers: { Authorization: `Bearer ${MCP}` } })).status, 200);
});

test('uploads: recorded with who uploaded them; only they (or an admin) open, attach or discard one not yet sent', async (t) => {
  const a = await account(t);
  const priyaTask = await a.tasks.create({ brand: 'SC', title: 'Priya task', brief: 'x', start: false });
  const kateTask = await a.tasks.create({ brand: 'LL', title: 'Kate task', brief: 'x', start: false });
  const priya = a.as(await a.login('priya@example.test'));
  const kate = a.as(await a.login('kate@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  const up = async (who, ref, name) => (await who.send('PUT', `/t/${ref}/upload?name=${name}`, await png(), { 'Content-Type': 'image/png' })).json();

  const draft = await up(priya, priyaTask.ref, 'draft.png');
  assert.equal(a.db.prepare('SELECT uploaded_by FROM files WHERE id = ?').get(draft.id).uploaded_by, a.priya, 'the uploader is recorded');
  // Priya previews her own upload before sending it; Kate can't.
  assert.equal((await priya.get(`/files/${draft.id}`)).status, 200);
  assert.equal((await kate.get(`/files/${draft.id}`)).status, 404);
  // Kate can't discard it.
  assert.deepEqual(await (await kate.send('DELETE', `/uploads/${draft.id}`)).json(), { ok: false });
  assert.ok(a.files.row(draft.id), 'still there');
  // Nor attach it to her own task's message: it stays Priya's, unsent.
  assert.equal((await kate.send('POST', `/t/${kateTask.ref}/message`, { text: 'look at this', files: [draft.id] })).status, 200);
  assert.equal(a.files.row(draft.id).task_id, null, 'not claimed by Kate\'s message');
  assert.ok(!JSON.stringify(a.adapter.runs.map((r) => r.input)).includes(draft.id), 'the agent was not handed Priya\'s file');
  // Nor send it with an Ask.
  const askId = (await (await kate.send('POST', '/ask', { text: 'what is this', files: [draft.id] })).json()).id;
  if (askId) assert.deepEqual(JSON.parse(a.db.prepare('SELECT files FROM asks WHERE id = ?').get(askId).files), []);
  // Priya sends it with her message: it joins her task.
  assert.equal((await priya.send('POST', `/t/${priyaTask.ref}/message`, { text: 'here', files: [draft.id] })).status, 200);
  assert.equal(a.files.row(draft.id).task_id, getTask(a.db, priyaTask.ref).id);

  // Priya discards her own; an admin may discard anyone's.
  const mine = await up(priya, priyaTask.ref, 'gone.png');
  assert.deepEqual(await (await priya.send('DELETE', `/uploads/${mine.id}`)).json(), { ok: true });
  const hers = await up(kate, kateTask.ref, 'kate.png');
  assert.deepEqual(await (await admin.send('DELETE', `/uploads/${hers.id}`)).json(), { ok: true });
});

// --- 2. /live-list draws only the views the person may open as a page ------------------------------

test('live-list: a member gets only the lists their pages show; an admin gets every view as before', async (t) => {
  const a = await account(t);
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Admin only work', brief: 'x', start: false });
  const seen = await a.tasks.create({ brand: 'SC', title: 'Priya work', brief: 'x', start: false });
  const routine = a.db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('Nightly secret routine', 'main:abc', 1)").run().lastInsertRowid;
  const priya = a.as(await a.login('priya@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  const list = (who, p) => who.get(`/live-list?path=${encodeURIComponent(p)}`, { Accept: 'application/json' });
  for (const p of ['/w/sc', '/w/sc/chat', '/projects/content', `/type/${routine}`, `/routines/${routine}`, `/routines/${routine}/chat`]) {
    const r = await list(priya, p);
    assert.equal(r.status, 403, `member drew ${p}`);
  }
  // The Overview she gets is her own (staffoverview.js).
  const mine = await list(priya, '/overview');
  assert.equal(mine.status, 200);
  assert.doesNotMatch(await mine.text(), /Admin only work|Nightly secret routine/);
  // A task she can't see is not drawn as the selected one either.
  assert.equal((await list(priya, `/t/${hidden.ref}`)).status, 404);
  // Her own lists work.
  const home = await (await list(priya, '/')).json();
  assert.match(home.list, /Priya work/);
  assert.doesNotMatch(home.list, /Admin only work/);
  assert.equal((await list(priya, `/t/${seen.ref}`)).status, 200);
  // A path that is not a path is refused, not a crash.
  assert.equal((await list(priya, 'http://[')).status, 400);
  // The admin's views are unchanged.
  const over = await list(admin, '/overview');
  assert.equal(over.status, 200);
  assert.ok((await over.json()).list);
  assert.match((await (await list(admin, `/routines/${routine}`)).json()).list || '', /Nightly secret routine/);
});

// --- 3 and 4. Voice calls: admins only for now, and a bad handshake never takes the app down -------

// A stand-in voice service: accepts any call it is handed and remembers the request.
async function voiceService(t) {
  const got = [];
  const svc = net.createServer((sock) => {
    sock.once('data', (d) => {
      got.push(d.toString());
      sock.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => svc.close());
  return { got, url: `http://127.0.0.1:${svc.address().port}` };
}

// A raw WebSocket handshake to the app; answers the status line (or 'closed' when the app hung up).
const handshake = (port, { path: p = '/', cookie = '', origin = `http://127.0.0.1:${port}`, raw = null } = {}) =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(raw ?? `GET ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${origin}\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(v);
    };
    s.once('data', (d) => finish(d.toString().split('\r\n')[0]));
    s.on('close', () => finish('closed'));
    s.on('error', () => finish('closed'));
    setTimeout(() => finish('timeout'), 3000);
  });

test('voice calls are an admin\'s: a member is refused a call and a resume, even on a task they can see', async (t) => {
  const svc = await voiceService(t);
  const a = await account(t, { voice: () => ({ url: svc.url, token: 'vtok' }) });
  const seen = await a.tasks.create({ brand: 'SC', title: 'Priya can see this', brief: 'x', start: false });
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Admins only', brief: 'x', start: false });
  const port = a.server.address().port;
  const priya = await a.login('priya@example.test');
  const admin = await a.login('owner@example.test');
  assert.match(await handshake(port, { path: `/t/${hidden.ref}/call`, cookie: priya }), / 403 /);
  assert.match(await handshake(port, { path: `/t/${seen.ref}/call`, cookie: priya }), / 403 /);
  // The admin's call goes through, as before.
  assert.match(await handshake(port, { path: `/t/${hidden.ref}/call`, cookie: admin }), / 101 /);
  const call = a.db.prepare('SELECT id FROM calls ORDER BY id DESC').get().id;
  // A member can't pick the admin's call up again either.
  assert.match(await handshake(port, { path: `/t/${hidden.ref}/call?resume=${call}`, cookie: priya }), / 403 /);
  assert.equal(svc.got.length, 1, 'only the admin\'s call reached the voice service');
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM calls').get().n, 1, 'no call was started for a member');
});

test('a malformed handshake or cookie is refused; the app stays up and keeps serving', async (t) => {
  const svc = await voiceService(t);
  const a = await account(t, { voice: () => ({ url: svc.url, token: 'vtok' }) });
  const port = a.server.address().port;
  const admin = await a.login('owner@example.test');
  const name = admin.split('=')[0];
  // A request target new URL() can't read, and a session cookie decodeURIComponent can't.
  assert.match(await handshake(port, { path: '//' }), / 400 |closed/);
  assert.match(await handshake(port, { path: '/t/SC-1/call', cookie: `${name}=%E0%A4%A` }), / 401 |closed/);
  assert.match(await handshake(port, { raw: 'GET http://[ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n' }), / 400 |closed/);
  // Still up.
  assert.equal((await fetch(`${a.base}/healthz`)).status, 200);
  // A page asked with a broken cookie beside the good one still opens (that cookie is skipped).
  const page = await fetch(`${a.base}/settings`, { redirect: 'manual', headers: { cookie: `junk=%E0%A4%A; ${admin}` } });
  assert.equal(page.status, 200);
  const out = await fetch(`${a.base}/settings`, { redirect: 'manual', headers: { cookie: `${name}=%E0%A4%A` } });
  assert.equal(out.status, 303, 'a broken session cookie is no session, not a server error');
});

test('the call socket is listened for only while voice calls are set up', async (t) => {
  let on = false;
  const svc = await voiceService(t);
  const a = await account(t, { voice: () => (on ? { url: svc.url, token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90' } : null) });
  assert.equal(a.server.listenerCount('upgrade'), 0, 'no upgrade handler with voice off');
  on = true;
  a.voice.refresh();
  assert.equal(a.server.listenerCount('upgrade'), 1);
  a.voice.refresh();
  assert.equal(a.server.listenerCount('upgrade'), 1, 'never added twice');
  on = false;
  a.voice.refresh();
  assert.equal(a.server.listenerCount('upgrade'), 0);
});

// --- 5. Web Push goes only to the browsers' own push services, for the person signed in -------------

const FCM = 'https://fcm.googleapis.com/fcm/send/dev-';
const keys = (k = 'a') => ({ p256dh: `p256-${k}`, auth: `auth-${k}` });

test('push: only the browsers\' real push services are taken as an endpoint', () => {
  for (const e of [`${FCM}1`, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/QOx', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.equal(pushEndpointOk(e), true, e);
  for (const e of ['https://169.254.169.254/latest/meta-data', 'http://fcm.googleapis.com/fcm/send/1', 'https://fcm.googleapis.com.evil.test/x', 'https://evil.test/web.push.apple.com', 'https://user:pw@fcm.googleapis.com/fcm/send/1', 'https://fcm.googleapis.com:8443/fcm/send/1', 'https://push.apple.com.evil.test/x', 'https://localhost/x', 'https://10.0.0.5/x', 'not a url', '', null]) assert.equal(pushEndpointOk(e), false, String(e));
});

test('push: a subscription to anywhere else is refused, and a stored one is never sent to', async (t) => {
  const sent = [];
  const sender = { setVapidDetails() {}, sendNotification: async (sub) => sent.push(sub.endpoint) };
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const n = createNotifier({ db: ctx.db, telegram: { send: async () => true }, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet });
  assert.throws(() => n.subscribe({ endpoint: 'https://169.254.169.254/latest', keys: keys() }), /push service/);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM push_subs').get().n, 0);
  n.subscribe({ endpoint: `${FCM}ok`, keys: keys() });
  // One saved before the check existed (or written by hand) is skipped at delivery and dropped.
  ctx.db.prepare('INSERT INTO push_subs (endpoint, sub, created_at) VALUES (?, ?, ?)').run('https://10.0.0.5/inside', JSON.stringify({ endpoint: 'https://10.0.0.5/inside', keys: keys() }), Date.now());
  // My settings' test alert (any signed-in person can send one to their own devices).
  assert.equal((await n.testAlert(null)).push, 1);
  assert.deepEqual(sent, [`${FCM}ok`]);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM push_subs WHERE endpoint = ?').get('https://10.0.0.5/inside').n, 0);
});

test('push: a device\'s subscription, tray reports and unsubscribe are its own person\'s', async (t) => {
  const sender = { setVapidDetails() {}, sendNotification: async () => {} };
  const a = await account(t, { app: (ctx) => ({ notifier: createNotifier({ db: ctx.db, telegram: { send: async () => true }, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet }) }) });
  const priya = a.as(await a.login('priya@example.test'));
  const kate = a.as(await a.login('kate@example.test'));
  const kates = `${FCM}kate`;
  const row = () => a.db.prepare('SELECT user_id, sub FROM push_subs WHERE endpoint = ?').get(kates);
  assert.equal((await kate.send('POST', '/push/subscribe', { endpoint: kates, keys: keys('k') })).status, 200);
  assert.equal(row().user_id, a.kate);
  // Somewhere that is not a push service: refused over the web too.
  assert.equal((await priya.send('POST', '/push/subscribe', { endpoint: 'https://127.0.0.1:1/x', keys: keys() })).status, 400);
  // Priya knows Kate's endpoint: she can't take it over, turn it off, or rewrite its tray.
  assert.equal((await priya.send('POST', '/push/subscribe', { endpoint: kates, keys: keys('p') })).status, 400);
  assert.equal(row().user_id, a.kate);
  assert.deepEqual(JSON.parse(row().sub).keys, keys('k'));
  await priya.send('POST', '/push/unsubscribe', { endpoint: kates });
  assert.ok(row(), 'still subscribed');
  assert.deepEqual(await (await priya.send('POST', '/push/shown', { endpoint: kates, tags: ['SC-1'] })).json(), { ok: false });
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM push_shown').get().n, 0);
  // Kate's own device: her reports count and she turns it off.
  assert.deepEqual(await (await kate.send('POST', '/push/shown', { endpoint: kates, tags: [] })).json(), { ok: true });
  // The same browser signed in as someone else (a shared device) moves to them: it holds the keys.
  assert.equal((await priya.send('POST', '/push/subscribe', { endpoint: kates, keys: keys('k') })).status, 200);
  assert.equal(row().user_id, a.priya);
  await priya.send('POST', '/push/unsubscribe', { endpoint: kates });
  assert.equal(row(), undefined);
});

// --- 6. Which proxy is trusted for the visitor's address ---------------------------------------------

const badLogin = (a, ip) => fetch(`${a.base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: a.base, 'X-Forwarded-For': ip }, body: new URLSearchParams({ email: 'owner@example.test', password: 'wrong password!!', next: '/' }) });

test('trust proxy: loopback by default; TRUST_PROXY names the proxy that sets the visitor\'s address', async (t) => {
  // Default: a proxy on this machine (loopback) says who the visitor is, so one visitor's failed
  // logins lock only them.
  const a = await account(t);
  for (let i = 0; i < 5; i++) await badLogin(a, '203.0.113.7');
  assert.equal((await badLogin(a, '203.0.113.7')).status, 429);
  assert.equal((await badLogin(a, '198.51.100.9')).status, 401, 'another visitor is not locked out');
  // A proxy elsewhere (another container): only it is trusted, so the header from anything else
  // (here a caller on loopback) is ignored and the caller's own address counts.
  const b = await account(t, { app: { trustProxy: '10.0.0.2' } });
  for (let i = 0; i < 5; i++) await badLogin(b, `203.0.113.${i + 1}`);
  assert.equal((await badLogin(b, '198.51.100.9')).status, 429, 'a forged X-Forwarded-For from an untrusted hop does not dodge the lock');
});

test('trust proxy: the setting is read from the environment as Express takes it', async () => {
  const { trustProxyOf } = await import('../src/server.js');
  assert.equal(trustProxyOf(undefined), 'loopback');
  assert.equal(trustProxyOf(''), 'loopback');
  assert.equal(trustProxyOf('  '), 'loopback');
  assert.equal(trustProxyOf('loopback, 172.18.0.0/16'), 'loopback, 172.18.0.0/16');
  assert.equal(trustProxyOf('1'), 1);
  assert.equal(trustProxyOf('false'), false);
});

// --- 7. The login lock: before any password work, per visitor and per account, and kept small ------

const loginFrom = (a, ip, email, password) => fetch(`${a.base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: a.base, 'X-Forwarded-For': ip }, body: new URLSearchParams({ email, password, next: '/' }) });

test('login lock: tries sent all at once can\'t each get a password check before the lock', async (t) => {
  const a = await account(t);
  const all = await Promise.all(Array.from({ length: 20 }, () => loginFrom(a, '203.0.113.50', 'owner@example.test', 'not the password!')));
  const codes = all.map((r) => r.status);
  assert.ok(codes.filter((c) => c === 401).length <= 5, `only the first five are checked, got ${codes.join(',')}`);
  assert.ok(codes.filter((c) => c === 429).length >= 15);
});

test('login lock: an account is locked after repeated failures from many addresses', async (t) => {
  const a = await account(t);
  for (let i = 0; i < 10; i++) assert.equal((await loginFrom(a, `203.0.113.${100 + i}`, 'owner@example.test', 'not the password!')).status, 401);
  const r = await loginFrom(a, '198.51.100.20', 'owner@example.test', PW);
  assert.equal(r.status, 429, 'the right password is not tried while the account is locked');
  // Another account is not affected.
  assert.equal((await loginFrom(a, '198.51.100.21', 'priya@example.test', PW)).status, 303);
});

test('login lock: an unknown email costs the same password check as a known one; old entries are let go', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const checked = [];
  const verify = async (hash, pw) => {
    checked.push(hash);
    return pw === PW && hash !== 'x';
  };
  let clock = Date.now();
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0, now: () => clock, verify });
  const res = { setHeader() {} };
  const req = (ip) => ({ ip, headers: {} });
  await auth.login(req('192.0.2.1'), res, 'nobody@example.test', 'whatever password');
  assert.equal(checked.length, 1, 'a password check ran for an email with no login');
  assert.match(checked[0], /^\$argon2id\$/, 'against a real argon2id hash');
  for (let i = 0; i < 50; i++) await auth.login(req(`192.0.2.${i + 2}`), res, `x${i}@example.test`, 'wrong');
  assert.ok(auth.tracked() > 0);
  clock += 60 * 60_000;
  await auth.login(req('192.0.2.200'), res, 'owner@example.test', PW);
  assert.equal(auth.tracked(), 0, 'failures past their window and expired locks are forgotten');
});

test('setup code: wrong codes count toward the same lock as wrong passwords, for the page and the form', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec-setup-'));
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, log: quiet, setup: { dataDir: dir } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const code = setupCode(ctx.db, { dir });
  const page = (c, ip) => fetch(`${base}/setup?code=${c}`, { redirect: 'manual', headers: { 'X-Forwarded-For': ip } });
  const form = (c, ip) => fetch(`${base}/setup`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, 'X-Forwarded-For': ip }, body: new URLSearchParams({ code: c, name: 'Owner', email: 'owner@example.test', password: PW }) });
  for (let i = 0; i < 3; i++) assert.equal((await page('WRONGWRONG22', '203.0.113.9')).status, 403);
  for (let i = 0; i < 2; i++) assert.equal((await form('WRONGWRONG22', '203.0.113.9')).status, 403);
  assert.equal((await page(code, '203.0.113.9')).status, 429, 'locked, even with the right code');
  assert.equal((await form(code, '203.0.113.9')).status, 429);
  assert.equal(auth.hasOwner(), false);
  // Someone else (the real owner, from their own address) still gets in.
  assert.equal((await page(code, '198.51.100.1')).status, 303, 'the right code: on to the form');
});

// --- 8. A password reset while a login is being checked wins ------------------------------------------

test('login: a password changed while the old one was being checked gives no session', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  // The reset lands between reading the hash and making the session (the check takes a while).
  const verify = async () => {
    ctx.db.prepare('UPDATE users SET pass_hash = ? WHERE email = ?').run('$argon2id$v=19$m=65536,t=3,p=4$bmV3$bmV3', 'owner@example.test');
    ctx.db.prepare('DELETE FROM sessions').run();
    return true;
  };
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0, verify });
  const headers = [];
  const r = await auth.login({ ip: '192.0.2.9', headers: {} }, { setHeader: (k, v) => headers.push([k, v]) }, 'owner@example.test', PW);
  assert.equal(r.ok, false);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM sessions').get().n, 0, 'no session made with the old password');
  assert.deepEqual(headers, [], 'no cookie sent');
  // Unchanged, a login still works.
  const ok = await createAuth({ db: ctx.db, log: quiet, delayMs: 0, verify: async () => true }).login({ ip: '192.0.2.10', headers: {} }, { setHeader() {} }, 'owner@example.test', 'anything');
  assert.equal(ok.ok, true);
});

// --- 9. The local file reader stays inside its roots ----------------------------------------------------

test('local files: a link inside a root to a file outside it is refused, for the check and the copy', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec-roots-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec-outside-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(outside, 'secret.png'), 'not for the app');
  fs.writeFileSync(path.join(root, 'real.png'), 'fine');
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'leak.png'));
  fs.symlinkSync(outside, path.join(root, 'dir'));
  fs.symlinkSync(path.join(root, 'real.png'), path.join(root, 'alias.png'));
  const f = localFetcher({ roots: [root] });
  const dest = (n) => path.join(outside, `copy-${n}.png`);
  for (const p of [path.join(root, 'leak.png'), path.join(root, 'dir', 'secret.png')]) {
    assert.equal((await f.stat(p)).error, 'denied', p);
    assert.equal(await f.get(p, dest('x')), false, p);
    assert.equal(fs.existsSync(dest('x')), false);
  }
  // Inside the roots, links and all, files still come through.
  assert.equal((await f.stat(path.join(root, 'alias.png'))).size, 4);
  assert.equal(await f.get(path.join(root, 'alias.png'), dest('a')), true);
  assert.equal(fs.readFileSync(dest('a'), 'utf8'), 'fine');
  assert.equal(await f.get(path.join(root, 'real.png'), dest('b')), true);
  assert.equal((await f.stat(path.join(root, 'gone.png'))).error, 'missing');
});
