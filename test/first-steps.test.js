import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { firstSteps, KNOWS_IT } from '../src/firststeps.js';
import { createSecretBox } from '../src/secretbox.js';
import { firstStepsCard } from '../src/views.js';
import { quiet, setup } from './helpers.js';

const PW = ['correct', 'horse', 'battery', 'staple'].join(' ');
async function start(t) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  const app = createApp({ db, tasks, adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), gateBox: createSecretBox(Buffer.alloc(32, 3)), log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return { get: async (p) => (await fetch(base + p, { headers: { cookie } })).text(), post: (p, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin } }) };
  };
  return { db, tasks, kate, login };
}
const done = (steps) => steps.filter((s) => s.done).map((s) => s.key);

test('a new person sees what to do next, ticked off only by doing it', async (t) => {
  const { db, tasks, kate, login } = await start(t);
  const me = await login('kate@example.test');
  const page = await me.get('/');
  assert.match(page, /Getting started/);
  assert.match(page, /data-ask-fill="Draft a friendly reply/);
  assert.doesNotMatch(page, /phone code|every week/, 'only what this person can do here');
  assert.deepEqual(done(firstSteps(db, kate)), []);
  db.prepare("INSERT INTO asks (id, text, user_id, started, status) VALUES ('a', 'hello', ?, 1, 'done')").run(kate);
  assert.deepEqual(done(firstSteps(db, kate)), ['ask']);
  assert.match(await me.get('/'), /is-next"[^]*?Open the task when it says/, 'the next one opens');
  const { ref } = await tasks.create({ brand: 'SC', title: 'Work', brief: 'b', start: false, owner: String(kate) });
  const id = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id;
  db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
  assert.equal(firstSteps(db, kate), null, 'gone when all are done');
  assert.doesNotMatch(await me.get('/'), /Getting started/);
  assert.deepEqual(done(firstSteps(db, kate, { repeatsOn: true, needsCode: true })), ['ask', 'approve']);
});

test('optional things are never a step and nothing counts what is left', async (t) => {
  const { db, kate, login } = await start(t);
  const page = await (await login('kate@example.test')).get('/');
  assert.match(page, /first-steps/);
  assert.doesNotMatch(page, /to go<|Send a file with it|Have it done every week/);
  assert.match(page, /add it with the paperclip/, 'said inside the step');
  const steps = firstSteps(db, kate, { repeatsOn: true, needsCode: true });
  assert.deepEqual(steps.map((s) => s.key), ['ask', 'approve', 'code']);
  db.prepare("INSERT INTO asks (id, text, user_id, started, status) VALUES ('a', 'hello', ?, 1, 'done')").run(kate);
  const card = (repeatsOn) => firstStepsCard(firstSteps(db, kate, { repeatsOn }));
  assert.match(card(true), /every Monday at 9/);
  assert.doesNotMatch(card(false), /every Monday/, 'only where repeating jobs are on');
});

test('hidden is for good and for that person only; someone who knows the app never sees it', async (t) => {
  const { db, login } = await start(t);
  const [kate, owner] = [await login('kate@example.test'), await login('owner@example.test')];
  assert.equal((await kate.post('/first-steps/hide', 'https://evil.example')).status, 403);
  assert.match(await kate.get('/'), /Getting started/);
  assert.equal((await kate.post('/first-steps/hide')).status, 303);
  assert.doesNotMatch(await kate.get('/'), /Getting started/);
  assert.match(await owner.get('/'), /Getting started/);
  const brand = db.prepare('SELECT id FROM brands LIMIT 1').get().id;
  const add = db.prepare("INSERT INTO tasks (ref, title, brand_id, status, created_at, updated_at) VALUES (?, 'x', ?, 'done', 1, 1)");
  for (let i = 0; i < KNOWS_IT; i++) add.run(`ZZ-${i}`, brand);
  assert.doesNotMatch(await owner.get('/'), /Getting started/);
});
