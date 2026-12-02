import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers } from '../src/workers.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createCronSync } from '../src/cronsync.js';
import { getTask } from '../src/db.js';
import { setup, quiet } from './helpers.js';

const settle = () => new Promise((r) => setTimeout(r, 20));
const collect = () => {
  const errors = [];
  const logs = [];
  return { errors, logs, log: { log: (m) => logs.push(m), error: (m) => errors.push(m) } };
};
const ago = (ms) => (Date.now() - ms) / 1000;

// Finished helpers used to be re-read from Hermes on every pass for ever (their Now line is
// always empty, and an empty Now line meant "not read yet"). A finished helper is read until its
// end is recorded, then never again; a running one is still read every pass.
test('a finished helper is read from Hermes until its end is recorded, then not again', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const reads = {};
  const done = '20261022_010000_aaaaaa';
  const busy = '20261022_010000_bbbbbb';
  adapter.messagesBySession[done] = [{ role: 'assistant', content: 'All done.', timestamp: ago(3600_000) }];
  adapter.messagesBySession[busy] = [{ role: 'assistant', content: 'Reading the price list', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{}' } }], timestamp: ago(1000) }];
  const messages = adapter.messages.bind(adapter);
  adapter.messages = async (sid) => {
    reads[sid] = (reads[sid] || 0) + 1;
    return messages(sid);
  };
  adapter.session = async (sid) => (sid === done ? { id: sid, started_at: ago(4000_000), ended_at: ago(3600_000), end_reason: 'completed' } : { id: sid, started_at: ago(60_000) });
  adapter.children = async () => [];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: done, title: 'Finished helper' });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: busy, title: 'Running helper' });
  await settle();
  await workers.tick();
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
  const before = { ...reads };
  for (let i = 0; i < 3; i++) await workers.tick();
  assert.equal(reads[done], before[done], 'the finished helper is not read again');
  assert.equal(reads[busy], before[busy] + 3, 'the running helper is read every pass');
  assert.ok(workers.get('SYS-1', 1).settled_at, 'its end is recorded');
  // Ended by hand: read once more for its times, then left alone.
  workers.update('SYS-1', 2, { status: 'finished' });
  await settle();
  const after = reads[busy];
  for (let i = 0; i < 3; i++) await workers.tick();
  assert.equal(reads[busy], after);
  assert.equal(workers.get('SYS-1', 2).status, 'finished');
});

// A fetch that can't reach Hermes, as undici reports it ("fetch failed" with the reason in cause).
const refused = () => {
  const cause = Object.assign(new Error('connect ECONNREFUSED 100.64.0.1:8642'), { code: 'ECONNREFUSED' });
  return new TypeError('fetch failed', { cause });
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function realHermes({ graceMs }) {
  const state = { up: false, calls: 0, mode: 'refused' };
  const sink = collect();
  const fetchImpl = async (url) => {
    state.calls++;
    if (!state.up) {
      if (state.mode === '502') return new Response('Bad Gateway', { status: 502 });
      throw refused();
    }
    const u = new URL(url);
    if (u.pathname === '/api/jobs') return json({ jobs: [] });
    if (u.pathname === '/api/sessions' && u.searchParams.get('source') === 'cron') return json({ data: [] });
    if (u.pathname === '/api/sessions') return json({ data: [] });
    if (u.pathname.endsWith('/messages')) return json({ data: [] });
    return json({ session: { id: 'x', started_at: ago(60_000) } });
  };
  const adapter = createHermes({ url: 'https://hermes.test', key: 'k', fetchImpl, log: sink.log, outageGraceMs: graceMs });
  return { adapter, state, sink };
}

test('Hermes unreachable: the pass stops and the outage is one error with the real reason, however many helpers run', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const { adapter, state, sink } = realHermes({ graceMs: 0 });
  const workers = createWorkers({ db, adapter, log: sink.log, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  const task = getTask(db, 'SYS-1');
  for (let n = 1; n <= 6; n++) {
    db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, ?, 'hermes_subagent', ?, 'h', 'running', ?, ?)").run(task.id, n, `20261022_0400_${n}`, Date.now(), Date.now());
  }
  for (let i = 0; i < 4; i++) await workers.tick();
  assert.equal(sink.errors.length, 1, `one entry for the outage, got: ${sink.errors.join(' | ')}`);
  assert.match(sink.errors[0], /^Hermes unreachable for \d+s/);
  assert.match(sink.errors[0], /ECONNREFUSED/, 'the reason under "fetch failed" is in the message');
  assert.ok(state.calls <= 4 * 2, `each pass stops at the first failure (${state.calls} calls)`);
  // Bad gateway (Hermes restarting behind its proxy) counts as the same outage.
  state.mode = '502';
  await workers.tick();
  assert.equal(sink.errors.length, 1);
  // Back: one plain log line, the helpers are read again, and a later outage is a new entry.
  state.up = true;
  await workers.tick();
  assert.ok(sink.logs.some((m) => /^Hermes reachable again after \d+s/.test(m)));
  assert.equal(sink.errors.length, 1);
  state.up = false;
  state.mode = 'refused';
  await workers.tick();
  assert.equal(sink.errors.length, 2);
});

test('a restart of a few seconds is no error at all, for the poller, discovery or the cron check', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const { adapter, state, sink } = realHermes({ graceMs: 60_000 });
  const workers = createWorkers({ db, adapter, log: sink.log, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  const cron = createCronSync({ db, adapter, log: sink.log });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  // A task with a session updated just now, so discovery asks Hermes for its helpers.
  db.prepare("UPDATE tasks SET session_id = 'api_9', updated_at = ? WHERE ref = 'SYS-1'").run(Date.now());
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', '20261022_0345_1', 'h', 'running', ?, ?)").run(getTask(db, 'SYS-1').id, Date.now(), Date.now());
  for (let i = 0; i < 3; i++) {
    await workers.tick();
    await cron.quickCheck();
    await cron.syncAll();
  }
  state.mode = '502';
  await workers.tick();
  await cron.quickCheck();
  assert.deepEqual(sink.errors, []);
  state.up = true;
  await workers.tick();
  await cron.quickCheck();
  assert.deepEqual(sink.errors, []);
});

test('the cron quick check during an outage: one entry, not one per check', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const { adapter, sink } = realHermes({ graceMs: 0 });
  const cron = createCronSync({ db, adapter, log: sink.log });
  for (let i = 0; i < 6; i++) await cron.quickCheck();
  assert.equal(sink.errors.length, 1, sink.errors.join(' | '));
  assert.match(sink.errors[0], /^Hermes unreachable/);
});
