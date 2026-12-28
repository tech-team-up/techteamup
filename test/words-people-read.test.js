import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth, addPerson, setOwner } from '../src/auth.js';
import { createAsk } from '../src/ask.js';
import { getTask } from '../src/db.js';
import { buildTimeline } from '../src/timeline.js';
import { answeredWords, createUrgent } from '../src/urgent.js';
import { ownerBody, plainText } from '../src/views.js';
import { wholeYear } from '../public/years.js';
import { quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
const JSONH = { 'Content-Type': 'application/json', Accept: 'application/json' };

async function serve(t, more = {}) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet, ...more });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, app, base: `http://127.0.0.1:${server.address().port}` };
}

test('an urgent answer handed to the task reads as an answer, never as orders to the assistant', async () => {
  const told = [];
  const { db, tasks } = setup();
  const { ref } = await tasks.create({ brand: 'SC', title: 'Lamps', brief: 'b', start: false });
  const urgent = createUrgent({ db, log: quiet, changed: () => {}, deliver: (_t, text) => told.push(text) });
  for (const [ask, answer] of [[{ question: 'Bank code "from the text"' }, '123456'], [{ question: 'Which slot?', options: ['Morning', 'Evening'] }, 'Morning']]) {
    const { id } = urgent.raise({ ref, ...ask });
    urgent.answer(id, answer);
    await urgent.handOver?.(id);
  }
  await until(() => told.length === 2);
  assert.ok(told.every((x) => /urgent_wait/.test(x)), 'the assistant still gets its instructions');
  assert.deepEqual(told.map(answeredWords), ['Answered “Bank code "from the text"”. The code isn’t kept here.', 'Answer to “Which slot?”: Morning']);
  for (const text of told) {
    const said = JSON.stringify(buildTimeline([{ role: 'user', content: 'b', timestamp: 1 }, { role: 'user', content: `[Relayed from Urgent request] ${text}`, timestamp: 2 }]));
    assert.match(said, /Answer/);
    for (const html of [said, ownerBody(text)]) assert.doesNotMatch(html, /urgent_wait|act on it now/);
  }
  assert.equal(answeredWords('Answer to your urgent request: soon'), 'Answer to your urgent request: soon');
});

test('a table in a result reads as words in a one-line preview', () => {
  assert.equal(plainText('Northline is cheapest.\n\n| Courier | 5 kg |\n|---|:--:|\n| Northline | £4.10 |\n| Swiftpost | £4.85 |'), 'Northline is cheapest. Courier, 5 kg. Northline, £4.10. Swiftpost, £4.85.');
  assert.equal(plainText('a | b --- c'), 'a | b --- c');
});

test('Approve can be undone, and not once the task has moved on', async (t) => {
  const x = await serve(t);
  const post = async (p, body) => {
    const r = await fetch(x.base + p, { method: 'POST', headers: JSONH, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Couriers', brief: 'b', start: false });
  x.tasks.update(ref, { status: 'review', summary: 's', result: 'Northline', purpose: 'p', next_step: 'nothing' });
  const before = getTask(x.db, ref);
  const a = await post(`/t/${ref}/approve`, {});
  assert.equal(a.said.text, 'Approved');
  assert.equal(getTask(x.db, ref).status, 'done');
  assert.equal((await post('/manage/undo', { id: a.said.undo })).text, 'Undone');
  const now = getTask(x.db, ref);
  assert.deepEqual([now.status, now.result, now.done_at], [before.status, before.result, before.done_at]);
  const b = await post(`/t/${ref}/approve`, {});
  await x.tasks.message(ref, 'One more thing');
  const late = await post('/manage/undo', { id: b.said.undo });
  assert.equal(late.status, 409);
  assert.notEqual(getTask(x.db, ref).status, 'review');
});

test('a new ask says it is waiting while the assistant cannot be reached, and stops saying so', async () => {
  const { db, tasks, adapter } = setup();
  const make = adapter.createSession;
  adapter.createSession = async () => {
    throw Object.assign(new Error('fetch failed'), { unreachable: true });
  };
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, retryMs: 10, pollMs: 10, outMs: 60 });
  ask.start('Order more tape');
  const id = await (async () => {
    await until(() => db.prepare('SELECT id FROM tasks WHERE sorting IS NOT NULL').get());
    return db.prepare('SELECT id FROM tasks WHERE sorting IS NOT NULL').pluck().get();
  })();
  await until(() => /^Waiting to reach .+, then it starts by itself$/.test(tasks.currentStep(id)));
  adapter.createSession = make;
  await until(() => tasks.currentStep(id) === 'Finding where this belongs');
  ask.stop();
  tasks.stop();
});

test('a time that has passed says so in plain words, a year typed as 26 included', async (t) => {
  const x = await serve(t);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Lamps', brief: 'b', start: false });
  const say = async (p, body) => (await (await fetch(x.base + p, { method: 'POST', headers: JSONH, body: JSON.stringify(body) })).json()).error;
  assert.equal(await say(`/t/${ref}/pause`, { pause: 'on', until: 'at', at: '0027-01-05T09:00' }), 'That time has passed. Pick a later one.');
  assert.throws(() => x.tasks.pause(ref, { until: '2020-01-05T09:00' }), /until is in the past/);
  assert.deepEqual(['0026-12-30', '0027-01-05T09:00', '2026-12-30', '0202-01-01', '0002-01-01', ''].map(wholeYear), ['2026-12-30', '2027-01-05T09:00', '2026-12-30', '0202-01-01', '0002-01-01', '']);
});

test('a link to a task that is gone and to one in another workspace read the same; a failed page has a way on', async (t) => {
  const ctx = setup();
  await setOwner(ctx.db, 'owner@example.test', PW);
  await addPerson(ctx.db, { email: 'noor@example.test', name: 'Noor', role: 'member', password: PW });
  ctx.tasks.stop();
  const x = await serve(t, { db: ctx.db, tasks: ctx.tasks, auth: createAuth({ db: ctx.db, log: quiet, delayMs: 1 }) });
  const { ref } = await ctx.tasks.create({ brand: 'SC', title: 'Pay review', brief: 'b', start: false });
  const r = await fetch(`${x.base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: x.base }, body: new URLSearchParams({ email: 'noor@example.test', password: PW, next: '/' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const get = async (p) => {
    const g = await fetch(x.base + p, { headers: { cookie, Accept: 'text/html' } });
    return { status: g.status, html: await g.text() };
  };
  const words = [];
  for (const p of [`/t/${ref}`, '/t/SC-999']) {
    const g = await get(p);
    assert.equal(g.status, 404);
    words.push(/<p class="empty">([^<]+)/.exec(g.html)[1]);
    assert.doesNotMatch(g.html, /Pay review/);
  }
  assert.equal(words[0], words[1]);
  assert.match(words[0], /gone, or it.+s in a workspace you.+re not in/);

  const y = await serve(t);
  y.db.prepare = () => {
    throw new Error('disk');
  };
  const failed = await fetch(`${y.base}/overview`, { headers: { Accept: 'text/html' } });
  assert.equal(failed.status, 500);
  assert.match(await failed.text(), /<a class="btn primary" href="">Try again<\/a>/);
});
