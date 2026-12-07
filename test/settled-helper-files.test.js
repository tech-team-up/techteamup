// A task's card strip looks at every helper the task ever had. A finished helper's transcript never
// changes, yet each pass asked Hermes for every one of them again: on a task with 141 helpers that
// was 141 history reads (and 141 session reads) per pass, whole transcripts again whenever the
// held copies had been pushed out, and every pass again for helpers whose sessions Hermes had since
// pruned (404, never remembered). Hermes builds each answer on its own thread, so the flood slowed
// every other caller: page opens, the Ask box, routine starts.
// A settled helper's files are worked out once and kept on its row; a pruned one is kept as empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskFiles } from '../src/server.js';
import { setup } from './helpers.js';

const transcript = (tag) => [
  { id: 1, role: 'user', content: `Helper ${tag}: make the chart`, timestamp: 1_790_000_000 },
  { id: 2, role: 'assistant', content: 'Making it', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: JSON.stringify({ command: `python3 plot.py > /home/alex/.hermes/tmp/SYS-1/chart-${tag}.png` }) } }], timestamp: 1_790_000_001 },
  { id: 3, role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ output: `saved /home/alex/.hermes/tmp/SYS-1/chart-${tag}.png`, exit_code: 0 }), timestamp: 1_790_000_002 },
];

async function fixture() {
  const { db, tasks } = setup();
  const { ref } = await tasks.create({ brand: 'HC', project: 'Shop', title: 'Settled helpers', brief: 'b', start: false });
  tasks.stop();
  const task = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
  const add = db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, settled_at, created_at, started_at) VALUES (?, ?, 'hermes_subagent', ?, 'h', ?, ?, ?, 1790000000000)");
  add.run(task.id, 1, 'done-1', 'finished', 1_790_000_100_000, 1_790_000_000_000);
  add.run(task.id, 2, 'pruned-2', 'finished', 1_790_000_100_000, 1_790_000_000_000);
  add.run(task.id, 3, 'live-3', 'running', null, 1_790_000_000_000);
  const reads = {};
  const workers = {
    list: (id) => db.prepare('SELECT * FROM workers WHERE task_id = ? ORDER BY n').all(id),
    source: async (w) => {
      reads[w.source_id] = (reads[w.source_id] || 0) + 1;
      if (w.source_id.startsWith('pruned')) throw Object.assign(new Error(`Hermes GET /api/sessions/${w.source_id}/messages -> 404: session_not_found`), { status: 404, gone: true });
      return { msgs: transcript(w.source_id), meta: {} };
    },
  };
  return { db, task, workers, reads, adapter: { messages: async () => [] } };
}

const paths = (list) => list.filter((f) => f.type === 'path').map((f) => f.path).sort();

test("a finished helper's files are read from Hermes once, then kept", async () => {
  const { db, task, workers, reads, adapter } = await fixture();
  const first = await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  for (let i = 0; i < 4; i++) await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  const last = await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  assert.equal(reads['done-1'], 1, 'the finished helper was read once');
  assert.equal(reads['pruned-2'], 1, 'a helper Hermes no longer has is asked about once');
  assert.equal(reads['live-3'], 6, 'a running helper is read on every pass');
  assert.deepEqual(paths(last), paths(first), 'the kept files are the ones first read');
  assert.ok(paths(last).some((p) => p.endsWith('chart-done-1.png')), "the finished helper's chart is still in the list");
});

test('a kept result is read again when the helper settles again or the parser changes', async () => {
  const { db, task, workers, reads, adapter } = await fixture();
  await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  // Brought back to life and settled again later (a resumed helper): its transcript may have grown.
  db.prepare("UPDATE workers SET settled_at = settled_at + 5000 WHERE source_id = 'done-1'").run();
  await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  assert.equal(reads['done-1'], 2);
  // A kept result from another build's transcript parser is not trusted.
  db.prepare("UPDATE workers SET strip_work = json_set(strip_work, '$.k', 'old-parser:1') WHERE source_id = 'done-1'").run();
  await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  assert.equal(reads['done-1'], 3);
});

test('a finished helper that cannot be read for another reason is tried again next time', async () => {
  const { db, task, workers, reads, adapter } = await fixture();
  const real = workers.source;
  workers.source = async (w) => {
    if (w.source_id === 'done-1') {
      reads[w.source_id] = (reads[w.source_id] || 0) + 1;
      throw Object.assign(new Error('Hermes GET failed: fetch failed (ECONNREFUSED)'), { unreachable: true });
    }
    return real(w);
  };
  await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  workers.source = real;
  const list = await taskFiles({ db, adapter, workers }, { ...task, session_id: null });
  assert.equal(reads['done-1'], 2, 'an outage is not kept as an empty helper');
  assert.ok(paths(list).some((p) => p.endsWith('chart-done-1.png')));
});
