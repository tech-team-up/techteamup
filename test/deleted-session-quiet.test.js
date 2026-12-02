import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createErrorLog } from '../src/errors.js';
import { createLabeller } from '../src/labeller.js';
import { openDb, getTask } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';

// A Hermes session that no longer exists (e.g. a routine run's fork session deleted) is
// a known, permanent state. The page already says "no longer in history"; it must not also record
// an app error on every view, and the step labeller must drop the session quietly and never try it
// again. Any other failure (a different 404, a 500) is still recorded.

const gone = (sid) => Object.assign(new Error(`Hermes GET /api/sessions/${sid}/messages -> 404: {"error": {"code": "session_not_found"}}`), { status: 404 });
const otherNotFound = (sid) => Object.assign(new Error(`Hermes GET /api/sessions/${sid}/messages -> 404: Not Found`), { status: 404 });
const broken = (sid) => Object.assign(new Error(`Hermes GET /api/sessions/${sid}/messages -> 500: internal error`), { status: 500 });

async function serve(t) {
  const ctx = setup();
  const errors = createErrorLog({ db: ctx.db, build: 'test1' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, errors, mcpToken: 'secret', version: 'test1', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, errors, base: `http://127.0.0.1:${server.address().port}` };
}

async function finished(tasks, db, ref, adapter) {
  const task = getTask(db, ref);
  const sid = `s-${ref}`;
  db.prepare('UPDATE tasks SET session_id = ?, session_pending = 0 WHERE id = ?').run(sid, task.id);
  adapter.messagesBySession[sid] = [
    { role: 'user', content: 'Please do the thing', timestamp: Date.now() / 1000 - 60 },
    { role: 'assistant', content: 'Done the thing.', timestamp: Date.now() / 1000 - 30 },
  ];
  await until(() => !tasks.activeRun(task.id));
  return getTask(db, ref);
}

const hermesGroups = (errors) => errors.list().filter((g) => g.kind === 'hermes');

test('a deleted session on the task and run pages says so without recording an app error', async (t) => {
  const { base, tasks, adapter, db, errors } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Gone one', brief: 'b', start: false });
  const task = await finished(tasks, db, 'HC-1', adapter);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, started_at, msgs) VALUES (?, 'main', 'api_server', 'A run', ?, 2)").run(task.session_id, Date.now() / 1000);
  adapter.messages = async (sid) => {
    throw gone(sid);
  };
  for (let i = 0; i < 3; i++) {
    db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 1000 * (i + 1), task.id);
    const p = await (await fetch(`${base}/t/HC-1/partial`)).json();
    assert.match(p.error, /no longer/);
    assert.equal(p.retry, false);
    const r = await (await fetch(`${base}/run/${encodeURIComponent(task.session_id)}/partial`)).json();
    assert.match(r.error, /no longer/);
    assert.equal(r.retry, false);
  }
  // Give any recording a moment to land, then: nothing.
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(hermesGroups(errors), []);
});

test('other failures reading steps are still recorded (a different 404, a 500)', async (t) => {
  const { base, tasks, adapter, db, errors } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Broken one', brief: 'b', start: false });
  const task = await finished(tasks, db, 'HC-1', adapter);
  adapter.messages = async (sid) => {
    throw otherNotFound(sid);
  };
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 1000, task.id);
  await fetch(`${base}/t/HC-1/partial`);
  adapter.messages = async (sid) => {
    throw broken(sid);
  };
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 2000, task.id);
  const p = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.equal(p.retry, true);
  await until(() => errors.list().filter((g) => g.kind === 'hermes').reduce((n, g) => n + g.count, 0) >= 2);
  const msgs = hermesGroups(errors).flatMap((g) => g.recent.map((o) => o.message || g.message));
  assert.ok(hermesGroups(errors).some((g) => /-> 500/.test(g.message)), JSON.stringify(msgs));
  assert.ok(hermesGroups(errors).some((g) => /-> 404: Not Found/.test(g.message)), JSON.stringify(msgs));
});

test('the labeller drops a deleted session quietly and never tries it again', async () => {
  const db = openDb(':memory:');
  const errs = [];
  let reads = 0;
  const adapter = {
    messages: async (sid) => {
      reads++;
      throw gone(sid);
    },
    complete: async () => {
      throw new Error('should not be asked');
    },
  };
  const labeller = createLabeller({ db, adapter, retryMs: 0, log: { log() {}, error: (m) => errs.push(m) } });
  assert.equal(labeller.request('ttu-task-gone', 'ctx'), true);
  await until(() => !labeller.isQueued('ttu-task-gone'));
  assert.deepEqual(errs, []);
  assert.equal(reads, 1);
  // Even with no wait between retries, a deleted session is not queued again.
  assert.equal(labeller.request('ttu-task-gone', 'ctx'), false);
  assert.equal(labeller.isQueued('ttu-task-gone'), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(reads, 1);
});

test('the labeller still logs other failures', async () => {
  const db = openDb(':memory:');
  const errs = [];
  const adapter = {
    messages: async (sid) => {
      throw broken(sid);
    },
    complete: async () => '',
  };
  const labeller = createLabeller({ db, adapter, log: { log() {}, error: (m) => errs.push(m) } });
  labeller.request('s-broken', 'ctx');
  await until(() => errs.length > 0);
  assert.match(errs[0], /labelling s-broken failed: .*-> 500/);
});
