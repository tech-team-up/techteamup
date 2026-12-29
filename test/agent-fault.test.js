import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed, getTask } from '../src/db.js';
import { createErrorLog } from '../src/errors.js';
import { createApp } from '../src/server.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createTaskService, FAULT_WAITS_MS } from '../src/tasks.js';
import { appNudge } from '../src/timeline.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// The agent answers, but its own software is broken (e.g. an update swapped its files under it), so every
// turn fails within seconds until it restarts. The app used up its one carry-on in those seconds and
// stopped the task on a "run failed" card nobody could decide anything on.
const FAULT = "⚠️ Something went wrong and I couldn't finish this reply. Use /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`).\n\nThis turn did not complete. Some actions may already have run; verify their effects before resending.";
const BROKEN = { status: 'failed', error: FAULT, agentFault: true };
const RESTARTED = { status: 'interrupted', error: 'Gateway shutdown interrupted the run.' };

function service(t, { waits = [60, 90, 120], db = openDb(':memory:'), adapter = fakeAgent(), poll = 10 } = {}) {
  if (!db.prepare('SELECT 1 FROM brands').get()) importSeed(db, seed);
  const sent = [];
  const errors = createErrorLog({ db, build: 'b1', isOlderBuild: () => false });
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (m) => sent.push(m) }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, errors, faultWaits: waits, faultPollMs: poll }));
  t.after(() => tasks.stop());
  return { db, adapter, tasks, sent, errors };
}
const runs = (db, ref) => db.prepare('SELECT kind, status, input, created_at, ended_at FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(getTask(db, ref).id);
const pending = (db, ref) => JSON.parse(getTask(db, ref).turn_pending || 'null');
const file = (tasks) => tasks.create({ brand: 'SC', title: 'T', brief: 'Do the thing' });

test('a turn cut by a restart, then a carry-on that hits a broken agent: waited out and tried again, never a card', async (t) => {
  const { db, adapter, tasks, sent, errors } = service(t);
  await file(tasks);
  const steps = [];
  tasks.hub.on('any', () => steps.push(tasks.currentStep(getTask(db, 'SC-1').id)));
  adapter.status.run_1 = RESTARTED;
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = BROKEN;
  await until(() => adapter.runs.length === 3);
  adapter.status.run_3 = BROKEN;
  await until(() => adapter.runs.length === 4);
  const all = runs(db, 'SC-1');
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.ok(all[2].created_at - all[1].ended_at >= 60, 'the first wait');
  assert.ok(all[3].created_at - all[2].ended_at >= 90, 'the next one is longer');
  assert.ok(steps.some((s) => /has a fault in its own software\. Trying again at \d\d:\d\d/.test(s || '')), JSON.stringify(steps));
  // The session is told to look at what already ran before it does anything.
  assert.match(adapter.runs[3].input, /may already have run/);
  assert.match(adapter.runs[3].input, /check what was done/i);
  assert.doesNotMatch(adapter.runs[3].input, /\/retry/);
  assert.match(appNudge(adapter.runs[3].input), /fault in its own software/);
  // Waited out, so nobody is alerted and it is not logged as an error to fix.
  assert.deepEqual(sent, []);
  assert.equal(errors.groups().filter((g) => /Something went wrong/.test(g.message)).length, 0);
});

test('an agent still broken after every wait reaches the owner, in words that say what to do', async (t) => {
  const { db, adapter, tasks, sent, errors } = service(t, { waits: [20, 30] });
  await file(tasks);
  for (const n of [1, 2, 3]) {
    await until(() => adapter.runs.length === n);
    adapter.status[`run_${n}`] = BROKEN;
  }
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  const task = getTask(db, 'SC-1');
  assert.match(task.needs, /^Assistant kept breaking for .+, so this has stopped\. Try again now, or close it\?$/);
  assert.deepEqual(JSON.parse(task.options), ['Try again now', 'Close it']);
  assert.match(task.context, /fault is in Assistant's own software/);
  assert.match(task.context, /tried 3 times/);
  assert.doesNotMatch(task.context, /\/retry/);
  assert.equal(sent.length, 1);
  assert.equal(errors.groups().filter((g) => /Something went wrong/.test(g.message)).length, 1);
  // Try again now is the owner's word: it goes at once, and a still broken agent gets the whole wait again.
  await tasks.message('SC-1', 'Try again now');
  await until(() => adapter.runs.length === 4);
  adapter.status.run_4 = BROKEN;
  await until(() => adapter.runs.length === 5);
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test('Close it on that card closes the task at once, without asking the broken agent', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [10] });
  await file(tasks);
  adapter.status.run_1 = BROKEN;
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = BROKEN;
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.equal(tasks.startsWork('SC-1', 'Close it'), null);
  await tasks.message('SC-1', 'Close it');
  assert.equal(getTask(db, 'SC-1').status, 'done');
  assert.equal(adapter.runs.length, 2);
});

test('a new agent process ends the wait early', async (t) => {
  const adapter = fakeAgent();
  let pid = 100;
  adapter.instanceId = async () => pid;
  const { db, tasks } = service(t, { waits: [60_000], adapter });
  await file(tasks);
  await until(() => db.prepare('SELECT gateway_pid p FROM task_runs').get()?.p === 100);
  adapter.status.run_1 = BROKEN;
  await until(() => pending(db, 'SC-1')?.hold);
  await tick(80);
  assert.equal(adapter.runs.length, 1, 'the same process: still waiting');
  adapter.instanceId = async () => { throw new Error('Hermes GET /health/detailed -> 502'); };
  await tick(50);
  assert.equal(adapter.runs.length, 1, 'no answer is not a new process');
  pid = 200;
  adapter.instanceId = async () => pid;
  await until(() => adapter.runs.length === 2);
});

test('the task page says when it tries again, where the broken turn ended, and stops saying so', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [60_000] });
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', version: 'test1', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const page = async () => (await fetch(`http://127.0.0.1:${server.address().port}/t/SC-1`)).text();
  const line = /Assistant has a fault in its own software\. Trying again at \d\d:\d\d/;
  await file(tasks);
  adapter.status.run_1 = BROKEN;
  await until(() => pending(db, 'SC-1')?.hold);
  const thread = (await page()).split('data-part="thread"')[1].split('data-part="live"')[0];
  assert.match(thread, line);
  await tasks.message('SC-1', 'go on');
  await until(() => adapter.runs.length === 2);
  assert.doesNotMatch(await page(), line);
});

test("the owner's own message goes at once, ahead of the wait", async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [60_000] });
  await file(tasks);
  adapter.status.run_1 = BROKEN;
  await until(() => pending(db, 'SC-1')?.hold);
  await tasks.message('SC-1', 'please hurry');
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'please hurry');
  assert.equal(pending(db, 'SC-1'), null);
});

test('a pause ends the wait: nothing starts while it is paused', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [150] });
  await file(tasks);
  adapter.status.run_1 = BROKEN;
  await until(() => pending(db, 'SC-1')?.hold);
  tasks.pause('SC-1', { note: 'hold it' });
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /STOP ALL WORK/);
  adapter.status.run_2 = { status: 'completed' };
  await tick(300);
  assert.equal(adapter.runs.length, 2);
  assert.equal(getTask(db, 'SC-1').status, 'working');
});

test('an app restart keeps the wait and how long is left of it', async (t) => {
  const one = service(t, { waits: [400] });
  await file(one.tasks);
  one.adapter.status.run_1 = BROKEN;
  await until(() => pending(one.db, 'SC-1')?.hold);
  const { hold } = pending(one.db, 'SC-1');
  one.tasks.stop();
  await tick(30);
  assert.equal(pending(one.db, 'SC-1').hold.until, hold.until);
  const two = service(t, { waits: [400], db: one.db, adapter: one.adapter });
  two.tasks.resume();
  await until(() => one.adapter.runs.length === 2);
  assert.ok(runs(one.db, 'SC-1')[1].created_at >= hold.until);
  assert.match(one.adapter.runs[1].input, /fault in/);
});

test('words the broken agent never wrote down go with the carry-on; words it did are not sent twice', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [30, 30] });
  await file(tasks);
  adapter.status.run_1 = BROKEN;
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /Do the thing/);
  adapter.messagesBySession[getTask(db, 'SC-1').session_id] = [{ role: 'user', content: 'Do the thing' }];
  adapter.status.run_2 = BROKEN;
  await until(() => adapter.runs.length === 3);
  assert.doesNotMatch(adapter.runs[2].input, /Do the thing/);
});

test('a failure of the task itself still gets one carry-on at once, then the card', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [60_000] });
  await file(tasks);
  adapter.status.run_1 = { status: 'failed', error: 'HTTP 400: {"detail":"Bad Request"}' };
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, '[TechTeamUp] The previous run ended with HTTP 400: {"detail":"Bad Request"}; continue the task.');
  adapter.status.run_2 = { status: 'failed', error: 'HTTP 400: {"detail":"Bad Request"}' };
  await until(() => getTask(db, 'SC-1').status === 'needs_you');
  assert.match(getTask(db, 'SC-1').needs, /^Assistant's run failed: HTTP 400/);
});

test('a chat waits out a broken agent too, and then stays quiet', async (t) => {
  const { db, adapter, tasks } = service(t, { waits: [40, 40] });
  const chat = await tasks.ensureChat(null);
  await tasks.message(chat.ref, 'hello');
  for (const n of [1, 2, 3]) {
    await until(() => adapter.runs.length === n);
    adapter.status[`run_${n}`] = BROKEN;
  }
  await tick(150);
  assert.equal(adapter.runs.length, 3);
  assert.equal(getTask(db, chat.ref).status, 'chat');
});

test('the waits cover the longest routine stop there has been', () => {
  const total = FAULT_WAITS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 15 * 60_000 && total <= 20 * 60_000, `${total}`);
  assert.ok(FAULT_WAITS_MS.every((w, i, a) => !i || w > a[i - 1]), 'each longer than the last');
});

test("the Hermes adapter tells its own breakdown from a turn that can't be done", async () => {
  const answers = {};
  const events = {};
  const hermes = createHermes({
    url: 'http://h.test', key: 'k', log: quiet,
    fetchImpl: async (url) => {
      const id = /runs\/([^/?]+)/.exec(url)[1];
      if (url.endsWith('/events')) return new Response(`data: ${JSON.stringify(events[id])}\n\n`, { status: 200 });
      return new Response(JSON.stringify(answers[id]), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const fault = async (r) => {
    answers.a = { run_id: 'a', ...r };
    events.a = { event: `run.${r.status}`, run_id: 'a', ...r };
    const seen = [];
    await hermes.streamRun('a', (ev) => seen.push(ev));
    const polled = !!(await hermes.getRun('a')).agentFault;
    assert.equal(!!seen[0].agentFault, polled, 'the stream and the poll agree');
    return polled;
  };
  const say = 'Use /retry to try again, or /new to start a fresh conversation. Technical details are in the gateway log (`hermes logs`).';
  assert.equal(await fault({ status: 'failed', error: FAULT }), true);
  assert.equal(await fault({ status: 'failed', output: `⚠️ Something went wrong and I couldn't finish this reply.\n${say}` }), true);
  assert.equal(await fault({ status: 'failed', error: '⚠️ No reply: the turn was stopped because session storage was busy (another Hermes process was writing to the state database). Your message should already be saved — please send it again in a moment.' }), true);
  assert.equal(await fault({ status: 'failed', error: '⚠️ Session storage was temporarily unavailable, so this turn was stopped to protect your conversation history. Your message should already be saved — please send it again in a moment.' }), true);
  // About the request, the account or the disk: waiting won't put it right.
  assert.equal(await fault({ status: 'failed', error: `⚠️ Something went wrong and I couldn't finish this reply. The AI model service rejected the request.\n${say}` }), false);
  assert.equal(await fault({ status: 'failed', error: 'HTTP 400: {"detail":"Bad Request"}' }), false);
  assert.equal(await fault({ status: 'failed', error: "⚠️ No reply: Hermes couldn't save this conversation to disk, so it stopped rather than lose your messages. The disk is probably full: free some space, then send your message again." }), false);
  // A finished turn that quotes the words is not one.
  assert.equal(await fault({ status: 'completed', output: FAULT }), false);
});
