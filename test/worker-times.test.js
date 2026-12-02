import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkers, runSpan } from '../src/workers.js';
import { workerCard, workerPage } from '../src/views.js';
import { getTask } from '../src/db.js';
import { setup, quiet } from './helpers.js';

const at = (iso) => Date.parse(iso);
const settle = () => new Promise((r) => setTimeout(r, 20));

// A helper filed after it had already ended (attach, then worker_update finished) reads
// its own session's start and end, never the time it was filed.
test('a Hermes helper attached after it ended shows the time its session really took', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  // A helper that ran 20 Oct 12:35:23 to 13:35:01 UTC; filed a day later.
  const sid = '20261020_123523_b5f377';
  adapter.session = async (id) => {
    if (id !== sid) throw Object.assign(new Error('nope'), { status: 404 });
    return { id, started_at: at('2026-10-20T12:35:23.991Z') / 1000, ended_at: at('2026-10-20T13:35:01.799Z') / 1000, end_reason: 'agent_close' };
  };
  adapter.messagesBySession[sid] = [
    { role: 'user', content: 'Execute the brief', timestamp: at('2026-10-20T12:35:24Z') / 1000 },
    { role: 'assistant', content: 'Done.', timestamp: at('2026-10-20T13:35:00.767Z') / 1000 },
  ];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: sid, title: 'Write the guides' });
  workers.update('SYS-1', 1, { status: 'finished' });
  await settle();
  await workers.refresh(getTask(db, 'SYS-1').id);
  const w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.equal(w.started_at, at('2026-10-20T12:35:23.991Z'));
  assert.equal(w.ended_at, at('2026-10-20T13:35:01.799Z'));
  assert.match(workerCard('SYS-1', w), /Took 1 h(<| ·)/);
  assert.doesNotMatch(workerCard('SYS-1', w), /Took \d+ h \d+ min/);
  // The helper's own page says the same.
  const page = workerPage({ task: getTask(db, 'SYS-1'), w, items: [] });
  assert.match(page, /took 1 h · started/);
});

test('worker_update corrects the times at once, without waiting for the next refresh', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const sid = '20261021_074251_91367a';
  adapter.session = async () => ({ id: sid, started_at: at('2026-10-21T07:42:53.444Z') / 1000, ended_at: at('2026-10-21T08:13:12.496Z') / 1000 });
  adapter.messagesBySession[sid] = [{ role: 'assistant', content: 'Re-planned.', timestamp: at('2026-10-21T08:13:11.774Z') / 1000 }];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: sid, title: 'Re-plan' });
  workers.update('SYS-1', 1, { status: 'finished' });
  await settle();
  const w = workers.get('SYS-1', 1);
  assert.equal(w.ended_at, at('2026-10-21T08:13:12.496Z'));
  assert.match(workerCard('SYS-1', w), /Took 30 min(<| ·)/);
});

test('a session closed long after its last message ends at its last message', () => {
  const span = runSpan('hermes_session', {
    msgs: [{ role: 'assistant', content: 'done', timestamp: at('2026-10-21T08:00:00Z') / 1000 }],
    meta: { started_at: at('2026-10-21T07:00:00Z') / 1000, ended_at: at('2026-10-21T15:00:00Z') / 1000 },
  });
  assert.equal(span.start, at('2026-10-21T07:00:00Z'));
  assert.equal(span.end, at('2026-10-21T08:02:00Z'));
  // Still open: the last message is the latest it is known to have worked.
  assert.equal(runSpan('hermes_subagent', { msgs: [{ role: 'user', content: 'x', timestamp: at('2026-10-21T09:00:00Z') / 1000 }], meta: {} }).end, at('2026-10-21T09:00:00Z'));
  assert.deepEqual(runSpan('cron_job', { msgs: [], meta: {} }), { start: null, end: null });
});

test('Claude Code and Codex transcripts filed after the fact take their first and last entry times', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-wt-'));
  const claude = path.join(dir, 'proj', 'cc-1.jsonl');
  fs.mkdirSync(path.dirname(claude), { recursive: true });
  fs.writeFileSync(claude, [
    { type: 'user', timestamp: '2026-10-20T10:00:00Z', message: { role: 'user', content: 'Build it' } },
    { type: 'assistant', timestamp: '2026-10-20T10:40:00Z', message: { id: 'm1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Built.' }] } },
    { type: 'system', timestamp: '2026-10-20T10:45:00Z' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const codex = path.join(dir, 'rollout-2026-10-20-cx-9.jsonl');
  fs.writeFileSync(codex, [
    { timestamp: '2026-10-20T11:00:00Z', type: 'session_meta', payload: {} },
    { timestamp: '2026-10-20T11:01:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix' }] } },
    { timestamp: '2026-10-20T11:20:00Z', type: 'event_msg', payload: { type: 'task_complete' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  // The file is touched later than its last entry (as a copy or editor would): no effect on the times.
  const later = (Date.now() - 20 * 60_000) / 1000;
  fs.utimesSync(claude, later, later);
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: dir, codexDir: dir });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'claude_code', id: 'cc-1', title: 'Build' });
  workers.attach('SYS-1', { kind: 'codex', id: 'cx-9', title: 'Fix' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  let cc = workers.get('SYS-1', 1);
  const cx = workers.get('SYS-1', 2);
  assert.equal(cc.status, 'finished');
  assert.equal(cc.started_at, at('2026-10-20T10:00:00Z'));
  assert.equal(cc.ended_at, at('2026-10-20T10:45:00Z'));
  assert.equal(cx.status, 'finished');
  assert.equal(cx.started_at, at('2026-10-20T11:00:00Z'));
  assert.equal(cx.ended_at, at('2026-10-20T11:20:00Z'));

  // A file newer than its last entry is not a session picking up again.
  await workers.tick();
  cc = workers.get('SYS-1', 1);
  assert.equal(cc.status, 'finished');
  assert.equal(cc.ended_at, at('2026-10-20T10:45:00Z'));

  // New entries are: it goes back to running, timed from its first entry.
  fs.appendFileSync(claude, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'One more thing' } }) + '\n');
  await workers.tick();
  cc = workers.get('SYS-1', 1);
  assert.equal(cc.status, 'running');
  assert.equal(cc.started_at, at('2026-10-20T10:00:00Z'));

  // Marked finished by hand: still its own last entry, not the time of the call.
  workers.update('SYS-1', 1, { status: 'finished' });
  await settle();
  cc = workers.get('SYS-1', 1);
  assert.ok(Date.now() - cc.ended_at < 60_000);
  assert.ok(cc.ended_at <= Date.now());
});

test('at start-up, helpers stored with the old times (or finished by hand with a Now line) are re-read', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const sid = '20261021_131957_25736e';
  adapter.session = async () => ({ id: sid, started_at: at('2026-10-21T13:19:59.542Z') / 1000, ended_at: at('2026-10-21T14:09:44.321Z') / 1000 });
  adapter.messagesBySession[sid] = [{ role: 'assistant', content: 'Fixed.', timestamp: at('2026-10-21T14:09:43Z') / 1000 }];
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: sid, title: 'Fix' });
  await settle();
  // As an older build left it: finished by hand at filing time, Now line still set.
  db.prepare("UPDATE workers SET status = 'finished', manual = 1, now_line = 'Writing', started_at = ?, ended_at = ?, settled_at = NULL").run(at('2026-10-21T13:19:59Z'), at('2026-10-21T16:02:47Z'));
  assert.equal(await workers.retime(), 1);
  const w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.equal(w.started_at, at('2026-10-21T13:19:59.542Z'));
  assert.equal(w.ended_at, at('2026-10-21T14:09:44.321Z'));
  assert.equal(w.now_line, null);
  assert.ok(w.settled_at);
  // Settled: the next start-up doesn't read it again, unless the way times are read changes.
  let reads = 0;
  const messages = adapter.messages.bind(adapter);
  adapter.messages = async (id) => (reads++, messages(id));
  assert.equal(await workers.retime(), 0);
  assert.equal(reads, 0);
  db.prepare("UPDATE meta SET value = '0' WHERE key = 'worker_times_version'").run();
  await workers.retime();
  assert.equal(reads, 1);
});
