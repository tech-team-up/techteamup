// A pause tells the agent to stop what it started with one stop-only turn. When that turn fails, the stop has
// reached nobody: it goes again until it lands, and nothing is called stopped before it has.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, getTaskById } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createTaskService, STOP_WAITS_MS } from '../src/tasks.js';
import { appNudge } from '../src/timeline.js';
import { pauseForm } from '../src/views.js';
import { createWorkers } from '../src/workers.js';
import { HOLD_VIA } from '../src/workhold.js';
import { quiet, setup, settling, tick, until, WAIT } from './helpers.js';

const LOCK = 'Timed out waiting for auth store lock (/home/agent/auth.lock); another process (pid 213842) probably still holds it';
const STOP = /STOP ALL WORK ON THIS TASK NOW/;
const stops = (x) => x.adapter.runs.filter((r) => STOP.test(String(r.input)));
const runIdOf = (x, r) => x.adapter.runs.find((y) => y === r).id;
const end = (x, r, status, error) => (x.adapter.status[runIdOf(x, r)] = { status, ...(error ? { error } : {}) });
const workers = (x, id) => x.db.prepare('SELECT * FROM workers WHERE task_id = ? ORDER BY n').all(id);

function withStops(x) {
  x.adapter.stopRun = async (id) => (x.adapter.status[id] = { status: 'cancelled' });
  x.adapter.pauseJob = async () => {};
  x.adapter.resumeJob = async () => {};
  x.adapter.lastMessage = async () => ({ role: 'assistant', content: x.says || '' });
  return x;
}
// A task with its first turn going and a release running beside it.
async function going(t, opts = {}) {
  const x = withStops(setup({ stopWaits: [60, 120], ...opts }));
  t.after(() => x.tasks.stop());
  await x.tasks.create({ brand: 'SC', title: 'Ship the site', brief: 'Ship it' });
  x.id = getTask(x.db, 'SC-1').id;
  x.db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'process', '4242', 'Release of the site', '', 'running', ?, ?)").run(x.id, Date.now(), Date.now());
  return x;
}
const workerEnds = (x) => x.db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ?").run(Date.now(), x.id);
const page = (x) => pauseForm(getTask(x.db, 'SC-1'), Date.now(), { workers: workers(x, x.id) });

for (const [how, press] of [
  ['Pause', (x) => x.tasks.pause('SC-1', {})],
  ['Delay', (x) => x.tasks.pause('SC-1', { until: new Date(Date.now() + 3600_000).toISOString() })],
  ['Hold all work', (x) => x.tasks.holdOn({})],
  ['Mark as done', (x) => x.tasks.finish('SC-1')],
  ['Delete', (x) => x.tasks.remove('SC-1')],
]) {
  test(`${how}: a stop-only turn that failed goes again until it lands`, async (t) => {
    const x = await going(t);
    press(x);
    await until(() => stops(x).length === 1);
    assert.match(stops(x)[0].input, /SC-1\/1 "Release of the site" \(background process, PID 4242/);
    end(x, stops(x)[0], 'failed', LOCK);
    await until(() => stops(x).length === 2);
    end(x, stops(x)[1], 'interrupted', 'Gateway shutdown interrupted the run.');
    await until(() => stops(x).length === 3);
    workerEnds(x);
    end(x, stops(x)[2], 'completed');
    await until(() => !x.tasks.activeRun(x.id));
    await tick(300);
    assert.equal(stops(x).length, 3, 'and not once more after it landed');
    assert.equal(x.adapter.runs.length, 4, 'nothing else ran');
    assert.equal(getTaskById(x.db, x.id).stopping, null);
  });
}

test('the page says it is still running until it has ended, whatever became of the turn', async (t) => {
  const x = await going(t, { stopWaits: [60_000] });
  x.says = LOCK;
  x.tasks.pause('SC-1', {});
  assert.match(page(x), /Stopping what was running…/);
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => !x.tasks.activeRun(x.id));
  await tick(60);
  assert.match(page(x), /hasn’t reached Assistant yet\. Still running: “Release of the site”\. Trying again at \d\d:\d\d\./);
  assert.doesNotMatch(page(x), /auth store lock/, "the agent's own error is not shown as its note");
  assert.match(x.tasks.publicTask(getTask(x.db, 'SC-1')).paused.stopping, /not stopped yet: the stop didn't get through \(Timed out/);
  // Its time comes: the minute sweep sends it even if its own timer was lost.
  x.db.prepare("UPDATE tasks SET stopping = json_set(stopping, '$.next_at', 1) WHERE id = ?").run(x.id);
  await x.tasks.sweepStops();
  await until(() => stops(x).length === 2);
  // The agent took it, but the release is still going: nobody says it stopped.
  x.says = 'Was releasing. I could not stop the release.';
  end(x, stops(x)[1], 'completed');
  await until(() => /Was releasing/.test(page(x)));
  assert.match(page(x), /Still running: “Release of the site”\./);
  workerEnds(x);
  assert.doesNotMatch(page(x), /Still running|Stopping|message to stop/);
});

test('carrying on tells the agent which workers ended and which never stopped', async (t) => {
  const x = await going(t, { stopWaits: [60_000] });
  x.db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 2, 'process', '4343', 'Price check', '', 'running', ?, ?)").run(x.id, Date.now(), Date.now());
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => !x.tasks.activeRun(x.id));
  x.db.prepare("UPDATE workers SET status = 'finished', ended_at = ? WHERE task_id = ? AND n = 2").run(Date.now(), x.id);
  await x.tasks.resumeTask('SC-1');
  await until(() => x.adapter.runs.length === 3);
  const said = x.adapter.runs[2].input;
  assert.match(said, /The message to stop never got through to you/);
  assert.match(said, /have ended: "Price check" at today \d\d:\d\d\./);
  assert.match(said, /STILL RUNNING, the pause did not stop it: "Release of the site" \(SC-1\/1\)/);
  assert.doesNotMatch(said, /were stopped/);
  await tick(150);
  assert.equal(stops(x).length, 1, 'no stop is sent to a task that carries on');
});

test('resumed while the stop was still being taken, and then it failed: the carry-on turn knows', async (t) => {
  const x = await going(t);
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  await x.tasks.resumeTask('SC-1');
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => x.adapter.runs.length === 3);
  assert.match(x.adapter.runs[2].input, /^\[TechTeamUp\] Resumed:[\s\S]*The message to stop never got through/);
});

test('a stop that landed is not said to have been lost', async (t) => {
  const x = await going(t);
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  workerEnds(x);
  end(x, stops(x)[0], 'completed');
  await until(() => !x.tasks.activeRun(x.id));
  await x.tasks.resumeTask('SC-1');
  await until(() => x.adapter.runs.length === 3);
  assert.doesNotMatch(x.adapter.runs[2].input, /never got through|STILL RUNNING/);
  assert.match(x.adapter.runs[2].input, /have ended: "Release of the site"/);
});

test('an app restart between two tries keeps the stop', async (t) => {
  const x = await going(t, { stopWaits: [80] });
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => !x.tasks.activeRun(x.id));
  x.tasks.stop();
  await tick(200);
  assert.equal(stops(x).length, 1);
  const again = settling(createTaskService({ db: x.db, adapter: x.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(() => again.stop());
  again.resume();
  await again.sweepStops();
  await until(() => stops(x).length === 2);
});

test('a start the agent refuses is not the end of the stop either', async (t) => {
  const x = await going(t);
  const real = x.adapter.startRun;
  let refused = 0;
  x.adapter.startRun = async (a) => {
    if (STOP.test(a.input) && refused++ < 2) throw Object.assign(new Error('bad request'), { status: 400 });
    return real.call(x.adapter, a);
  };
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  assert.equal(refused, 2 + 1);
});

test("Mark as done is said in the stop, and the task isn't shown as new because its work stopped", async (t) => {
  const x = await going(t);
  x.tasks.finish('SC-1');
  await until(() => stops(x).length === 1);
  assert.match(stops(x)[0].input, /^\[TechTeamUp\] Marked as done by the owner\. STOP ALL WORK/);
  assert.doesNotMatch(stops(x)[0].input, /When it carries on/);
  assert.match(appNudge(stops(x)[0].input), /^Asked Assistant to stop everything going on for it$/);
  end(x, stops(x)[0], 'completed');
  await until(() => !x.tasks.activeRun(x.id));
  await tick(60);
  const task = getTask(x.db, 'SC-1');
  assert.equal(task.status, 'done');
  assert.ok(task.seen_at >= task.updated_at, 'not shown as new');
});

test('Mark as done with nothing going spends no turn; a message on a Done task ends the stop it was owed', async (t) => {
  const x = withStops(setup({ stopWaits: [60_000] }));
  t.after(() => x.tasks.stop());
  await x.tasks.create({ brand: 'SC', title: 'Quiet one', brief: 'Do it', start: false });
  x.tasks.update('SC-1', { status: 'working', summary: 'Half built' });
  x.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at, ended_at) VALUES ('old', ?, 'start', 'Do it', 'completed', 1, 2)").run(getTask(x.db, 'SC-1').id);
  x.tasks.finish('SC-1');
  await tick(450);
  assert.equal(x.adapter.runs.length, 0);

  const y = await going(t, { stopWaits: [60_000] });
  y.tasks.finish('SC-1');
  await until(() => stops(y).length === 1);
  end(y, stops(y)[0], 'failed', LOCK);
  await until(() => !y.tasks.activeRun(y.id));
  assert.match(page(y), /hasn’t reached Assistant yet/);
  await y.tasks.message('SC-1', 'One more change please');
  await until(() => y.adapter.runs.some((r) => /One more change/.test(String(r.input))));
  assert.equal(getTaskById(y.db, y.id).stopping, null);
});

test('a stop already waiting when the app is updated to keep them is still sent', async (t) => {
  const x = await going(t);
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'completed');
  await until(() => !x.tasks.activeRun(x.id));
  x.db.prepare("UPDATE tasks SET stopping = NULL, turn_pending = ? WHERE id = ?").run(JSON.stringify({ kind: 'pause', input: stops(x)[0].input, key: 'k1' }), x.id);
  x.tasks.resume();
  await until(() => stops(x).length === 2);
});

test('a Done task opened again is not stopped by what its closing was owed', async (t) => {
  const x = await going(t, { stopWaits: [60] });
  x.tasks.finish('SC-1');
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => !x.tasks.activeRun(x.id));
  x.db.prepare("UPDATE tasks SET status = 'working' WHERE id = ?").run(x.id);
  await tick(250);
  assert.equal(stops(x).length, 1);
  assert.equal(getTaskById(x.db, x.id).stopping, null);
});

test('marked as done, opened again a moment later: it is not found paused, and Undo carries the work on', async (t) => {
  const x = await going(t);
  x.adapter.stopRun = async () => {}; // the turn takes its time to end
  const undo = x.tasks.finish('SC-1');
  assert.equal(getTaskById(x.db, x.id).paused_at, null);
  await tick(400);
  x.adapter.status.run_1 = { status: 'cancelled' };
  await undo();
  assert.equal(getTask(x.db, 'SC-1').status, 'working');
  await until(() => stops(x).length === 1 || x.adapter.runs.some((r) => /Resumed/.test(String(r.input))));
  if (stops(x).length) end(x, stops(x)[0], 'completed');
  await until(() => x.adapter.runs.some((r) => /Resumed/.test(String(r.input))));
  assert.equal(getTaskById(x.db, x.id).stopping, null);
});

for (const [when, wait] of [['at once', 0], ['as the stop goes out', 320]]) {
  for (const busy of [true, false]) {
    test(`a message ${when} after Mark as done, ${busy ? 'with' : 'without'} a turn going, reopens the task and reaches the agent`, async (t) => {
      const x = await going(t);
      if (!busy) {
        workerEnds(x);
        x.tasks.update('SC-1', { status: 'waiting', ...WAIT(), check_at: new Date(Date.now() + 3600_000).toISOString() });
        x.adapter.status.run_1 = { status: 'completed' };
        await until(() => !x.tasks.activeRun(x.id));
        x.tasks.update('SC-1', { status: 'working', summary: 'Half built' });
      }
      x.tasks.finish('SC-1');
      await tick(wait);
      await x.tasks.message('SC-1', 'One more change please');
      // A stop turn already with the agent ends first, here without getting through; the words go next.
      await until(() => {
        for (const r of stops(x)) end(x, r, 'failed', LOCK);
        return x.adapter.runs.some((r) => /One more change/.test(String(r.input)));
      });
      await tick(450);
      const task = getTaskById(x.db, x.id);
      assert.deepEqual([task.status, task.paused_at, task.stopping], ['working', null, null]);
      assert.equal(x.tasks.activeRun(x.id).kind, 'message', 'and nothing stops the turn it started');
    });
  }
}

test('the waits start short and end at a steady one', () => {
  assert.ok(STOP_WAITS_MS[0] <= 15_000);
  assert.deepEqual([...STOP_WAITS_MS].sort((a, b) => a - b), STOP_WAITS_MS);
  assert.equal(HOLD_VIA, 'hold');
});

test('the task page itself shows it', async (t) => {
  const x = await going(t, { stopWaits: [60_000] });
  const server = await new Promise((r) => {
    const s = createApp({ db: x.db, tasks: x.tasks, adapter: x.adapter, workers: createWorkers({ db: x.db, adapter: x.adapter, log: quiet }), mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  x.tasks.pause('SC-1', {});
  await until(() => stops(x).length === 1);
  end(x, stops(x)[0], 'failed', LOCK);
  await until(() => !x.tasks.activeRun(x.id));
  const html = await (await fetch(`http://127.0.0.1:${server.address().port}/t/SC-1`)).text();
  assert.match((html.match(/<form class="pause is-paused"[\s\S]*?<\/form>/) || ['no pause form'])[0], /hasn’t reached Assistant yet\. Still running: “Release of the site”/);
});
