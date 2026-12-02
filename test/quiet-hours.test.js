import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, SUMMARY_TAG } from '../src/notify.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { isQuiet, saveQuiet, readQuiet, ukNow, isPhone, heldRefs, DEFAULT_QUIET } from '../src/quiet.js';
import { setup, quiet, fakeAgent, settling, until } from './helpers.js';

const HOURS = { on: true, days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00', summary: true };

test('quiet hours follow UK time, clocks changing included', () => {
  // Wed 1 Jul 2026 07:30 UTC = 08:30 BST: working. Wed 2 Dec 2026 07:30 UTC = 07:30 GMT: quiet.
  assert.deepEqual(ukNow(Date.parse('2026-07-01T07:30:00Z')), { day: 3, time: '08:30' });
  assert.equal(isQuiet(HOURS, Date.parse('2026-07-01T07:30:00Z')), false);
  assert.equal(isQuiet(HOURS, Date.parse('2026-12-02T07:30:00Z')), true);
  assert.equal(isQuiet(HOURS, Date.parse('2026-12-02T08:00:00Z')), false); // 08:00 starts work
  assert.equal(isQuiet(HOURS, Date.parse('2026-12-02T18:00:00Z')), true); // 18:00 is quiet
  assert.equal(isQuiet(HOURS, Date.parse('2026-12-02T17:59:00Z')), false);
  assert.equal(isQuiet(HOURS, Date.parse('2026-11-28T12:00:00Z')), true); // Saturday
  assert.equal(isQuiet({ ...HOURS, on: false }, Date.parse('2026-11-28T03:00:00Z')), false);
  // Last Sunday of March: 01:00 UTC becomes 02:00 BST.
  assert.deepEqual(ukNow(Date.parse('2027-03-28T01:30:00Z')), { day: 7, time: '02:30' });
  assert.equal(isPhone('Android Chrome'), true);
  assert.equal(isPhone('iOS Safari'), true);
  assert.equal(isPhone('Mac Chrome'), false);
  assert.equal(isPhone(null), false);
});

test('the setting is checked and kept; off until the owner turns it on', () => {
  const { db } = setup();
  assert.deepEqual(readQuiet(db), DEFAULT_QUIET);
  assert.equal(readQuiet(db).on, false);
  assert.throws(() => saveQuiet(db, { ...HOURS, end: '07:00' }), /end after they start/);
  assert.throws(() => saveQuiet(db, { ...HOURS, start: '8am' }), /start and end time/);
  assert.throws(() => saveQuiet(db, { ...HOURS, days: [] }), /at least one working day/);
  saveQuiet(db, { ...HOURS, days: ['5', '1', '1', '9'] });
  assert.deepEqual(readQuiet(db), { ...HOURS, days: [1, 5] });
});

// A phone and a computer, the task service wired to the notifier, and a clock the test sets.
function devices() {
  const { db } = setup();
  const pushes = [];
  const tg = [];
  let at = Date.parse('2026-12-02T22:00:00Z'); // Wed 22:00 UK: quiet
  const sender = { setVapidDetails() {}, async sendNotification(sub, body) {
    pushes.push({ to: sub.endpoint.split('/').pop(), body: JSON.parse(body) });
  } };
  const telegram = { send: async (t) => (tg.push(t), true) };
  const notifier = createNotifier({ db, telegram, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet, sweepDelayMs: 5, quietEveryMs: 0, now: () => at });
  const tasks = createTaskService({ db, adapter: fakeAgent(), telegram, notifier, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks);
  notifier.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', keys: { p256dh: 'a', auth: 'b' } }, 'Mozilla/5.0 (Linux; Android 15; K) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36');
  notifier.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/laptop', keys: { p256dh: 'a', auth: 'b' } }, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36');
  db.prepare('UPDATE push_subs SET last_ok_at = ?').run(Date.now());
  saveQuiet(db, HOURS);
  const alerts = (to) => pushes.filter((p) => p.to === to && p.body.type !== 'clear').map((p) => p.body.tag);
  return { db, notifier, tasks, pushes, tg, alerts, setTime: (iso) => (at = Date.parse(iso)) };
}

test('out of hours the phone is not buzzed, the computer is, nothing goes to Telegram, and nothing is lost', async (t) => {
  const { db, notifier, tasks, tg, alerts } = devices();
  t.after(() => tasks.stop());
  const a = await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  assert.equal(await notifier.alert({ ...a, status: 'needs_you', needs: 'Blue?' }), 'held');
  assert.deepEqual(alerts('phone'), []);
  assert.deepEqual(alerts('laptop'), [a.ref]);
  assert.equal(tg.length, 0);
  assert.deepEqual(heldRefs(db), [a.ref]);
  // Urgent requests still come through on every device.
  await notifier.urgent({ id: 7, kind: 'code', question: 'Code from your phone?', ref: a.ref, expires_at: Date.now() + 600_000 });
  assert.deepEqual(alerts('phone'), ['urgent-7']);
});

test('when working hours start: one task is told as itself, several as one summary, handled ones not at all', async (t) => {
  const { db, notifier, tasks, alerts, setTime, pushes } = devices();
  t.after(() => tasks.stop());
  for (const title of ['Pick a colour', 'Approve the email', 'Already handled']) await tasks.create({ brand: 'SC', title, brief: 'Ask' });
  for (const ref of ['SC-1', 'SC-2', 'SC-3']) tasks.update(ref, { status: 'needs_you', needs: 'Yes?' });
  await until(() => heldRefs(db).length === 3);
  tasks.update('SC-3', { status: 'working', summary: 'Sorted' });
  assert.deepEqual(alerts('phone'), []);

  assert.equal(await notifier.quietTick(), null); // still quiet: nothing
  setTime('2026-12-03T08:00:30Z'); // Thu 08:00 UK
  assert.equal(await notifier.quietTick(), SUMMARY_TAG);
  const sum = pushes.find((p) => p.body.tag === SUMMARY_TAG);
  assert.equal(sum.to, 'phone');
  assert.equal(sum.body.title, '2 things need you');
  assert.equal(sum.body.body, 'Pick a colour · Approve the email');
  assert.equal(sum.body.url, '/');
  assert.ok(notifier.openTags().includes(SUMMARY_TAG)); // stays while either still needs the owner
  assert.equal(alerts('laptop').includes(SUMMARY_TAG), false); // the computer already had each one
  assert.deepEqual(heldRefs(db), []);
  assert.equal(await notifier.quietTick(), null); // told once only

  tasks.update('SC-1', { status: 'working', summary: 'On it' });
  tasks.update('SC-2', { status: 'working', summary: 'On it' });
  assert.equal(notifier.openTags().includes(SUMMARY_TAG), false);

  // A single held task is sent as itself, so a tap opens it.
  setTime('2026-12-03T19:00:00Z');
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue?' });
  await until(() => heldRefs(db).length === 1);
  setTime('2026-12-04T08:01:00Z');
  assert.equal(await notifier.quietTick(), 'SC-1');
  assert.deepEqual(alerts('phone'), [SUMMARY_TAG, 'SC-1']);
});

test('in working hours alerts go to every device; summary off just leaves held ones in the app', async (t) => {
  const { db, notifier, tasks, alerts, setTime } = devices();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  setTime('2026-12-02T10:00:00Z');
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue?' });
  await until(() => alerts('phone').length === 1);
  assert.deepEqual(alerts('laptop'), ['SC-1']);

  saveQuiet(db, { ...HOURS, summary: false });
  setTime('2026-12-05T10:00:00Z'); // Saturday
  tasks.update('SC-1', { status: 'needs_you', needs: 'Green?' });
  await until(() => heldRefs(db).length === 1);
  setTime('2026-12-07T08:00:00Z'); // Monday
  assert.equal(await notifier.quietTick(), null);
  assert.deepEqual(alerts('phone'), ['SC-1']);
  assert.deepEqual(heldRefs(db), []);
});

test('the Settings page shows the hours, saves changes and refuses ones it cannot use', async (t) => {
  const { db } = setup();
  const tasks = createTaskService({ db, adapter: fakeAgent(), telegram: { send: async () => true }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks);
  const app = createApp({ db, tasks, adapter: fakeAgent(), mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => (server.close(), tasks.stop()));
  const base = `http://127.0.0.1:${server.address().port}`;
  let html = await (await fetch(`${base}/settings`)).text();
  assert.match(html, /<h1 class="headline">My settings<\/h1>/);
  assert.match(html, /Keep my phone quiet outside my working hours/);
  assert.match(html, /name="start" value="08:00"/);

  const form = (pairs) => fetch(`${base}/settings`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(pairs).toString() });
  let res = await form([['on', '1'], ['days', '1'], ['days', '3'], ['start', '09:00'], ['end', '17:30'], ['summary', '1']]);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/settings?saved=1');
  assert.deepEqual(readQuiet(db), { on: true, days: [1, 3], start: '09:00', end: '17:30', summary: true });
  html = await (await fetch(`${base}/settings?saved=1`)).text();
  assert.match(html, /role="status">Saved</);
  assert.match(html, /value="3" checked/);
  assert.match(html, /Right now: (quiet|working hours)\./);

  res = await form([['on', '1'], ['days', '1'], ['start', '18:00'], ['end', '08:00']]);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Working hours must end after they start/);
  assert.equal(readQuiet(db).start, '09:00'); // unchanged
});
