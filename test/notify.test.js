import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, deviceName, actionsFor } from '../src/notify.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { setup, quiet, fakeAgent, until, settling } from './helpers.js';

test('alerts go to Telegram until push has worked, then push only; expired subscriptions are dropped', async () => {
  const { db } = setup();
  const sentTg = [];
  const pushed = [];
  let fail = null;
  const sender = { setVapidDetails() {}, async sendNotification(sub, body) {
    if (fail) throw Object.assign(new Error('gone'), { statusCode: fail });
    pushed.push(JSON.parse(body));
  } };
  const n = createNotifier({ db, telegram: { send: async (t) => (sentTg.push(t), true) }, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet });
  const task = { ref: 'SC-1', title: 'Pick a colour', status: 'needs_you', needs: '**Blue** or green?' };

  assert.equal(await n.alert(task), 'telegram');
  assert.equal(sentTg.length, 1);

  n.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: 'a', auth: 'b' } });
  assert.equal(await n.alert(task), 'telegram'); // not yet proven: Telegram as well, push tried
  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0], { title: 'Pick a colour', body: 'Blue or green?', url: '/t/SC-1', tag: 'SC-1', actions: [{ action: 'snooze', title: 'Snooze until tomorrow' }], open: [] });

  assert.equal(await n.alert(task), 'push'); // push worked last time: push only
  assert.equal(sentTg.length, 2);
  assert.equal(pushed.length, 2);

  fail = 410;
  await n.alert(task);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_subs').get().n, 0);
  assert.throws(() => n.subscribe({ endpoint: 'x' }), /Not a push subscription/);
});

// Two devices (a phone and a computer) and the task service wired to the notifier, as in the app.
function twoDevices() {
  const { db } = setup();
  const pushes = [];
  let fail = null;
  const sender = { setVapidDetails() {}, async sendNotification(sub, body, opts) {
    if (fail) throw Object.assign(new Error('gone'), { statusCode: fail });
    pushes.push({ to: sub.endpoint, body: JSON.parse(body), topic: opts?.topic });
  } };
  const notifier = createNotifier({ db, telegram: { send: async () => true }, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet, sweepDelayMs: 5 });
  const tasks = createTaskService({ db, adapter: fakeAgent(), telegram: { send: async () => true }, notifier, baseUrl: 'https://app.test', log: quiet, pollMs: 10 });
  settling(tasks);
  for (const e of ['https://fcm.googleapis.com/fcm/send/phone', 'https://fcm.googleapis.com/fcm/send/laptop']) notifier.subscribe({ endpoint: e, keys: { p256dh: 'a', auth: 'b' } });
  const clears = () => pushes.filter((p) => p.body.type === 'clear');
  const shown = (e) => db.prepare('SELECT tag FROM push_shown WHERE endpoint = ? ORDER BY tag').all(e).map((r) => r.tag);
  return { db, notifier, tasks, pushes, clears, shown, setFail: (c) => (fail = c) };
}

test('a handled task has its notification closed on every device still showing it, and only there', async (t) => {
  const { notifier, tasks, pushes, clears, shown } = twoDevices();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  await tasks.create({ brand: 'SC', title: 'Check the page', brief: 'Build' });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue or green?', options: ['Blue', 'Green'] });
  tasks.update('SC-2', { status: 'review', result: 'Built', purpose: 'For testing' });
  await until(() => pushes.length === 4);
  // Each alert is tagged and sent with its own Topic, and remembered per device.
  assert.deepEqual(pushes.map((p) => [p.body.tag, p.topic]).sort(), [['SC-1', 'SC-1'], ['SC-1', 'SC-1'], ['SC-2', 'SC-2'], ['SC-2', 'SC-2']]);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), ['SC-1', 'SC-2']);

  // Both service workers report their trays (so they understand clear-ups); the laptop's was
  // swiped away already.
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', ['SC-1', 'SC-2']);
  notifier.report('https://fcm.googleapis.com/fcm/send/laptop', ['SC-2', 'user_visible_auto_notification']);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/laptop'), ['SC-2']);

  // Answered (in the app, from another device, anywhere): back to work.
  tasks.update('SC-1', { status: 'working', summary: 'On it' });
  await until(() => clears().length === 1);
  assert.deepEqual(clears()[0], { to: 'https://fcm.googleapis.com/fcm/send/phone', body: { type: 'clear', tags: ['SC-1'] }, topic: 'SC-1' });
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), ['SC-2']);

  // Approved from review: it is the last notification on both devices. Clearing it would leave
  // them showing nothing, which Chrome counts as a silent push and answers with its own "updated in
  // the background" notice, so no clear-up is sent: it closes when the app is opened.
  tasks.approve('SC-2');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(clears().length, 1);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), ['SC-2']);
  assert.deepEqual(notifier.openTags(), []);

  // The next real alert carries the tags still wanted, so the device closes the stale one as it shows it.
  await tasks.create({ brand: 'SC', title: 'Another', brief: 'Ask' });
  tasks.update('SC-3', { status: 'needs_you', needs: 'Yes?', options: ['Yes', 'No'] });
  await until(() => pushes.filter((p) => p.body.tag === 'SC-3').length === 2);
  assert.deepEqual(pushes.find((p) => p.body.tag === 'SC-3').body.open, ['SC-3']);
});

test('a clear-up is never sent when it would leave a device showing nothing', async (t) => {
  const { notifier, tasks, pushes, clears, shown } = twoDevices();
  t.after(() => tasks.stop());
  for (const title of ['A', 'B', 'C']) await tasks.create({ brand: 'SC', title, brief: 'Ask' });
  for (const ref of ['SC-1', 'SC-2', 'SC-3']) tasks.update(ref, { status: 'needs_you', needs: 'Yes?', options: ['Yes', 'No'] });
  await until(() => pushes.length === 6);
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', ['SC-1', 'SC-2', 'SC-3']);
  notifier.report('https://fcm.googleapis.com/fcm/send/laptop', ['SC-3']);
  // Two handled at once on the phone, one still showing: one clear-up for both. The laptop never showed them.
  tasks.update('SC-1', { status: 'working', summary: 'On it' });
  tasks.update('SC-2', { status: 'working', summary: 'On it' });
  await until(() => clears().length === 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(clears().map((p) => [p.to, p.body.tags.sort()]), [['https://fcm.googleapis.com/fcm/send/phone', ['SC-1', 'SC-2']]]);
  // The last one handled: nothing is sent to either device, however often it is swept.
  tasks.update('SC-3', { status: 'working', summary: 'On it' });
  await new Promise((r) => setTimeout(r, 40));
  await notifier.sweep();
  await notifier.sweep();
  assert.equal(clears().length, 1);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), ['SC-3']);
  // Opening the app tidies it; the device's report then shows nothing and nothing more is sent.
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', []);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(clears().length, 1);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), []);
});

test('no clear-up for a task still needing the owner, nor to a device whose worker predates clear-ups', async (t) => {
  const { notifier, tasks, pushes, clears, shown } = twoDevices();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue or green?', options: ['Blue', 'Green'] });
  await until(() => pushes.length === 2);
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', ['SC-1']); // the laptop never reports: an older worker
  // A new question on the same task, and progress notes, keep it showing.
  tasks.update('SC-1', { status: 'needs_you', needs: 'Red or green?', options: ['Red', 'Green'] });
  tasks.update('SC-1', { summary: 'Still asking' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(clears().length, 0);
  const before = pushes.length;
  // Answered while another is still showing on the phone: only the phone gets a clear-up; the
  // laptop's row stays for its page to tidy.
  await tasks.create({ brand: 'SC', title: 'Other', brief: 'Ask' });
  tasks.update('SC-2', { status: 'review', result: 'Built', purpose: 'For testing' });
  await until(() => pushes.length === before + 2);
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', ['SC-1', 'SC-2']);
  tasks.update('SC-1', { status: 'working', summary: 'On it' });
  await until(() => clears().length === 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(clears().map((p) => p.to), ['https://fcm.googleapis.com/fcm/send/phone']);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/laptop'), ['SC-1', 'SC-2']);
  // A report from a device the app doesn't know is ignored.
  assert.equal(notifier.report('https://fcm.googleapis.com/fcm/send/unknown', ['SC-1']), false);
});

test('snoozing or pausing a task clears its notification; expired devices are dropped on a clear-up', async (t) => {
  const { db, notifier, tasks, pushes, clears, shown, setFail } = twoDevices();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  await tasks.create({ brand: 'SC', title: 'Check the page', brief: 'Build' });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue or green?', options: ['Blue', 'Green'] });
  tasks.update('SC-2', { status: 'review', result: 'Built', purpose: 'For testing' });
  await until(() => pushes.length === 4);
  notifier.report('https://fcm.googleapis.com/fcm/send/phone', ['SC-1', 'SC-2']);
  notifier.report('https://fcm.googleapis.com/fcm/send/laptop', ['SC-1', 'SC-2']);
  assert.deepEqual(notifier.openTags().sort(), ['SC-1', 'SC-2']);
  tasks.snooze('SC-1');
  await until(() => clears().length === 2);
  assert.deepEqual(notifier.openTags(), ['SC-2']);
  // Paused (held): no longer waiting on the owner, but it is the last one showing, so it waits
  // for the app to be opened rather than leave the tray empty.
  db.prepare('UPDATE tasks SET paused_at = ? WHERE ref = ?').run(Date.now(), 'SC-2');
  await notifier.sweep();
  assert.deepEqual(notifier.openTags(), []);
  assert.equal(clears().length, 2);
  assert.deepEqual(shown('https://fcm.googleapis.com/fcm/send/phone'), ['SC-2']);
  // A subscription that has expired is dropped when a clear-up to it is refused.
  await tasks.create({ brand: 'SC', title: 'Third', brief: 'Ask' });
  tasks.update('SC-3', { status: 'needs_you', needs: 'Yes?', options: ['Yes', 'No'] });
  await until(() => pushes.filter((p) => p.body.tag === 'SC-3').length === 2);
  notifier.report('https://fcm.googleapis.com/fcm/send/laptop', ['SC-2', 'SC-3']);
  setFail(410);
  await notifier.sweep();
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_subs WHERE endpoint = ?').get('https://fcm.googleapis.com/fcm/send/laptop').n, 0);
});

test('the app answers which notifications should still show and takes a device tray report', async (t) => {
  const { db, notifier, tasks, pushes } = twoDevices();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pick a colour', brief: 'Ask' });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Blue or green?', options: ['Blue', 'Green'] });
  await until(() => pushes.length === 2);
  const app = createApp({ db, tasks, adapter: fakeAgent(), notifier, mcpToken: 'tok', log: quiet });
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await fetch(`${base}/push/open`).then((r) => r.json()), { tags: ['SC-1'] });
  const r = await fetch(`${base}/push/shown`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', tags: [] }) }).then((x) => x.json());
  assert.deepEqual(r, { ok: true });
  const row = db.prepare('SELECT clears, device FROM push_subs WHERE endpoint = ?').get('https://fcm.googleapis.com/fcm/send/phone');
  assert.equal(row.clears, 1);
  assert.equal(row.device, 'Other browser'); // Node's fetch; a phone reports e.g. Android Chrome
  assert.equal(deviceName('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36'), 'Android Chrome');
  assert.equal(deviceName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0'), 'Windows Edge');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_shown WHERE endpoint = ?').get('https://fcm.googleapis.com/fcm/send/phone').n, 0);
});

// Buttons on the phone notification do what the task page's buttons do; a decision always opens the task.
test('notification buttons: review can be approved or snoozed, a question only snoozed, nothing else', () => {
  assert.deepEqual(actionsFor({ status: 'review' }).map((a) => a.action), ['approve', 'snooze']);
  assert.deepEqual(actionsFor({ status: 'needs_you', options: '["Yes","No"]' }).map((a) => a.action), ['snooze']);
  assert.deepEqual(actionsFor({ status: 'done' }), []);
  assert.deepEqual(actionsFor({ status: 'working' }), []);
});

// A phone could miss an alert because one network blip (an error with an empty message, as
// Node's connection racing gives) was logged as '()' and never tried again.
test('a network blip is retried and a failure keeps its real reason; a refusal is not retried', async () => {
  const { db } = setup();
  const lines = [];
  const log = { log: (m) => lines.push(m), error: (m) => lines.push(m) };
  let plan = [];
  let calls = 0;
  const sender = { setVapidDetails() {}, async sendNotification() {
    calls++;
    const next = plan.shift();
    if (next) throw next;
  } };
  const n = createNotifier({ db, telegram: { send: async () => true }, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log, retryDelaysMs: [1, 1] });
  n.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/phone', keys: { p256dh: 'a', auth: 'b' } });
  const task = { ref: 'SC-51', title: 'Check the page', status: 'needs_you', needs: 'Look at it' };
  const blip = () => Object.assign(new AggregateError([Object.assign(new Error('connect ETIMEDOUT 142.250.1.95:443'), { code: 'ETIMEDOUT' })], ''), { code: 'ETIMEDOUT' });

  plan = [blip()];
  await n.alert(task);
  assert.equal(calls, 2, 'retried once after the blip');
  assert.ok(lines.some((l) => /push delivered: SC-51/.test(l)));
  assert.ok(!lines.some((l) => /\(\)/.test(l)), 'never an empty reason');
  assert.equal(db.prepare('SELECT last_error FROM push_subs').get().last_error, null);

  calls = 0;
  lines.length = 0;
  plan = [blip(), blip(), blip()];
  await n.alert(task);
  assert.equal(calls, 3, 'two retries, then it gives up');
  const stored = db.prepare('SELECT last_error FROM push_subs').get().last_error;
  assert.match(stored, /ETIMEDOUT/);
  assert.match(stored, /142\.250\.1\.95/);
  assert.ok(lines.some((l) => /push failed: SC-51 -> fcm.googleapis.com \(.*ETIMEDOUT.*after 3 tries\)/.test(l)));

  calls = 0;
  lines.length = 0;
  plan = [Object.assign(new Error('Received unexpected response code'), { statusCode: 400, body: 'bad payload' })];
  await n.alert(task);
  assert.equal(calls, 1, 'a 4xx refusal is not retried');
  assert.match(db.prepare('SELECT last_error FROM push_subs').get().last_error, /^400.*bad payload/);

  calls = 0;
  plan = [Object.assign(new Error('x'), { statusCode: 503, body: '' })];
  await n.alert(task);
  assert.equal(calls, 2, 'a 5xx is retried');
});
