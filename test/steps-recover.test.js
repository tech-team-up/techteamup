import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';

// Steps that cannot be read from Hermes (restart, deleted session) never leave the owner
// stuck on "Reload to try again": a restart is retried by the open page on its own, and a routine
// run whose fork session was deleted falls back to the run's own steps.

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

const down = (sid) => Object.assign(new Error(`Hermes GET /api/sessions/${sid}/messages -> 502: `), { status: 502, unreachable: true });
const gone = (sid) => Object.assign(new Error(`Hermes GET /api/sessions/${sid}/messages -> 404: {"error": {"code": "session_not_found"}}`), { status: 404 });

async function finished(base, tasks, db, ref, adapter) {
  const task = getTask(db, ref);
  const sid = `s-${ref}`;
  db.prepare('UPDATE tasks SET session_id = ?, session_pending = 0 WHERE id = ?').run(sid, task.id);
  adapter.messagesBySession[sid] = [
    { role: 'user', content: 'Please do the thing', timestamp: Date.now() / 1000 - 60 },
    { role: 'assistant', content: 'Done the thing and checked it.', timestamp: Date.now() / 1000 - 30 },
  ];
  await until(() => !tasks.activeRun(task.id));
  return getTask(db, ref);
}

test('steps unreadable while the assistant restarts: the page is told to retry, and they load once it is back', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Restart one', brief: 'b', start: false });
  const task = await finished(base, tasks, db, 'HC-1', adapter);
  const real = adapter.messages;
  adapter.messages = async (sid) => {
    throw down(sid);
  };
  // Not a cached copy: the task changed since, so the history is read again.
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 1000, task.id);
  const p1 = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.match(p1.error, /restarting/);
  assert.doesNotMatch(p1.error, /Reload/);
  assert.equal(p1.retry, true);
  const page = await (await fetch(`${base}/t/HC-1`)).text();
  assert.match(page, /data-part="err" data-retry/);
  adapter.messages = real;
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 2000, task.id);
  const p2 = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.equal(p2.error, null);
  assert.match(p2.thread, /Done the thing/);
});

test('a deleted session says so and is not retried; a routine run task whose fork is gone shows the run\'s own steps', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Gone one', brief: 'b', start: false });
  const task = await finished(base, tasks, db, 'HC-1', adapter);
  const realSid = task.session_id;
  const real = adapter.messages;
  adapter.messages = async (sid) => {
    if (sid === realSid) throw gone(sid);
    return real(sid === 'run-own-session' ? realSid : sid);
  };
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 1000, task.id);
  const p1 = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.match(p1.error, /no longer/);
  assert.equal(p1.retry, false);
  // Make it a routine run's task that carried on in a fork (realSid) of the run's session.
  db.prepare("UPDATE tasks SET run_key = 'cron:x:1', run_session = 'run-own-session', run_agent = 'main', updated_at = ? WHERE id = ?").run(Date.now() + 2000, task.id);
  const p2 = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.equal(p2.error, null);
  assert.match(p2.thread, /Done the thing/);
});

test('a run page whose steps are unreadable for a moment carries retry, and loads once the assistant is back', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Run one', brief: 'b', start: false });
  const task = await finished(base, tasks, db, 'HC-1', adapter);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, started_at, msgs) VALUES (?, 'main', 'api_server', 'A run', ?, 2)").run(task.session_id, Date.now() / 1000);
  const real = adapter.messages;
  adapter.messages = async (sid) => {
    throw down(sid);
  };
  const html = await (await fetch(`${base}/run/${encodeURIComponent(task.session_id)}`)).text();
  assert.match(html, /data-run-err data-retry/);
  const p1 = await (await fetch(`${base}/run/${encodeURIComponent(task.session_id)}/partial`)).json();
  assert.equal(p1.retry, true);
  adapter.messages = real;
  const p2 = await (await fetch(`${base}/run/${encodeURIComponent(task.session_id)}/partial`)).json();
  assert.equal(p2.error, null);
  assert.match(p2.thread, /Done the thing/);
});
