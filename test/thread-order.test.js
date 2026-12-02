import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp, beforeRun } from '../src/server.js';
import { fullHistory } from '../src/agents/hermes/client.js';
import { fakeAgent, seed, quiet, until, settling } from './helpers.js';

// A long build can outlast an app restart. If Hermes has swept the run's unread event stream by
// then, the page shows only "the assistant is on it". When the owner pushes "Is the build
// happening?" into the run (Send now), the page must not put all the work so far above the
// message that started it, and that message again below it. Separately, a Hermes restart must
// not give tasks their owner's message (or whole brief) a second time.

const MARK = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]';
const steer = (text, ts) => ({ role: 'user', content: `${MARK}\n${text}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: ts });
const S = 1793193000;

// A run's turn: its input, then many steps (each an assistant line + tool call + result).
function turn(input, start, steps, { from = 0 } = {}) {
  const rows = [{ role: 'user', content: input, timestamp: start }];
  for (let i = 0; i < steps; i++) {
    const t = start + 1 + i * 3;
    const id = `call_${from + i}`;
    rows.push({ role: 'assistant', content: `Step ${from + i}`, tool_calls: [{ id, function: { name: 'terminal', arguments: JSON.stringify({ command: `echo ${from + i}` }) } }], timestamp: t });
    rows.push({ role: 'tool', tool_call_id: id, tool_name: 'terminal', content: '{"output": "ok", "exit_code": 0}', timestamp: t + 1 });
  }
  return rows;
}

test('history before a run: words pushed into it (Send now) are not where it began', () => {
  const earlier = [
    { role: 'user', content: 'Question 3 of 3: Answer: webhooks', timestamp: S - 200 },
    { role: 'assistant', content: 'Tap "Start the build" when you are ready.', timestamp: S - 180 },
  ];
  const run = turn('Go ahead: Start the build', S + 92.9, 40);
  const msgs = [...earlier, ...run, steer('Is the build happening?', S + 6000), { role: 'assistant', content: 'Checking that a second setup run changes nothing.', timestamp: S + 6007 }];
  const out = beforeRun(msgs, (S + 92.857) * 1000);
  assert.equal(out.length, 2, 'the history ends with the previous reply; the run (and the steer inside it) is left to the live view');
  assert.equal(out.at(-1).content, 'Tap "Start the build" when you are ready.');
});

test('history before a run: a compaction copy of the opening message, stored late with its old time, does not stop the search', () => {
  const brief = { role: 'user', content: 'The brief', timestamp: S - 9000 };
  const msgs = [brief, { role: 'assistant', content: 'Done the first part.', timestamp: S - 8000 }, ...turn('Next part please', S + 10, 5), { ...brief }];
  const out = beforeRun(msgs, (S + 9.9) * 1000);
  assert.equal(out.length, 2);
});

test('a transcript holds each message once: Hermes compaction stores the opening ones again with their old times', () => {
  const msgs = [
    { role: 'user', content: 'The brief', timestamp: S },
    { role: 'assistant', content: 'On it.', timestamp: S + 5 },
    { role: 'user', content: '[TechTeamUp] Reviewing this task', timestamp: S + 900 },
    { role: 'user', content: 'The brief', timestamp: S },
    { role: 'user', content: 'The brief', timestamp: S + 2000 },
  ];
  const out = fullHistory(msgs);
  assert.deepEqual(out.map((m) => m.timestamp), [S, S + 5, S + 900, S + 2000], 'the stored copy goes; the same words sent again later stay');
});

function service(opts = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  adapter.resolveUnknownRun = async (id) => {
    adapter.status[id] = { status: 'cancelled' };
    return { status: 'terminal' };
  };
  adapter.stopRun = async () => ({ status: 'stopping' });
  adapter.recentMessages = async (sid, n = 20) => (adapter.messagesBySession[sid] || []).slice().reverse().slice(0, n);
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, progressMs: 0, ...opts }));
  return { db, adapter, tasks };
}

test('a message Hermes took, then lost in a restart well into its run, is not sent again', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Lead', brief: 'Reply to the lead', start: false });
  const sid = getTask(db, task.ref).session_id;
  await tasks.message(task.ref, 'Go ahead: Send the email');
  await until(() => adapter.runs.length === 1);
  const started = db.prepare("SELECT created_at FROM task_runs WHERE run_id = 'run_1'").get().created_at / 1000;
  // It arrived, and the run did 120 steps (240+ rows) before Hermes restarted.
  adapter.messagesBySession[sid] = turn('Go ahead: Send the email', started + 0.1, 120);
  adapter.status.run_1 = { status: 'unknown', admission_id: 'adm', execution_generation: 1 };
  await until(() => adapter.runs.length === 2);
  assert.notEqual(adapter.runs[1].input, 'Go ahead: Send the email', 'the owner message is not given a second time');
  assert.match(adapter.runs[1].input, /carry on|continue/i);
});

test('a run whose live events Hermes swept shows from its transcript, in order, once, and its Send now words leave the queue', async (t) => {
  const { db, adapter, tasks } = service();
  let sweep = false;
  adapter.streamRun = (id, onEvent, signal) => {
    if (sweep) return Promise.reject(Object.assign(new Error('Hermes events -> 404'), { status: 404 }));
    return new Promise((resolve) => signal.addEventListener('abort', resolve));
  };
  adapter.steerRun = async () => ({ status: 'queued' });
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Build it', brief: 'The brief', start: false });
  const sid = getTask(db, task.ref).session_id;
  adapter.messagesBySession[sid] = [
    { role: 'user', content: 'The brief', timestamp: S },
    { role: 'assistant', content: 'Tap "Start the build" when you are ready.', timestamp: S + 50 },
  ];
  await tasks.message(task.ref, 'Go ahead: Start the build');
  await until(() => adapter.runs.length === 1);
  const started = db.prepare("SELECT created_at FROM task_runs WHERE run_id = 'run_1'").get().created_at / 1000;
  adapter.messagesBySession[sid].push(...turn('Go ahead: Start the build', started + 0.1, 12));

  // The owner pushes words into the going run; Hermes hands them over mid-turn.
  await tasks.message(task.ref, 'Is the build happening?');
  const q = db.prepare('SELECT id FROM queued').get();
  await tasks.sendQueuedNow(task.ref, q.id);
  assert.ok(db.prepare('SELECT steered_run FROM queued').get().steered_run, 'shown as sent into the run');
  adapter.messagesBySession[sid].push(steer('Is the build happening?', started + 60), ...turn('x', started + 61, 3, { from: 100 }).slice(1));

  // The app restarts (here: the stream is dropped) and Hermes no longer holds the events.
  sweep = true;
  tasks.stop();
  const again = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, progressMs: 0 }));
  t.after(() => again.stop());
  again.resume();
  await until(() => again.liveEvents(getTask(db, task.ref).id)?.partial);
  adapter.lastMessage = async () => adapter.messagesBySession[sid].at(-1);
  await until(() => !db.prepare('SELECT 1 FROM queued').get(), 2000);

  const app2 = createApp({ db, tasks: again, adapter, mcpToken: 'secret', log: quiet });
  const server2 = await new Promise((r) => {
    const s = app2.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server2.closeAllConnections();
    server2.close();
  });
  void base;
  const d = await (await fetch(`http://127.0.0.1:${server2.address().port}/t/${task.ref}/partial`, { headers: { Accept: 'application/json' } })).json();
  assert.equal(d.running, true);
  const thread = d.thread;
  const at = (s) => thread.indexOf(s);
  assert.equal(thread.split('Go ahead: Start the build').length - 1, 1, 'the message that started the run shows once');
  assert.equal(thread.split('Is the build happening?').length - 1, 1, 'the words pushed in show once');
  assert.ok(at('Tap &quot;Start the build&quot;') < at('Go ahead: Start the build'), 'the previous reply comes first');
  assert.ok(at('Go ahead: Start the build') < at('Step 0'), 'then the message that started the run, then its work');
  assert.ok(at('Step 11') < at('Is the build happening?') && at('Is the build happening?') < at('Step 100'), 'the pushed words sit where the run took them');
  assert.match(thread, /is working<\/b>/, 'the run still going reads as going');
  assert.equal(d.queue, '', 'nothing left in the queue: the words are in the thread now');

  // The live stream says the run goes, and nothing more, so the page shows nothing twice.
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${server2.address().port}/t/${task.ref}/live`, { signal: ac.signal });
  const reader = res.body.getReader();
  const { value } = await reader.read();
  ac.abort();
  const first = JSON.parse(new TextDecoder().decode(value).replace(/^data: /, '').trim());
  assert.equal(first.type, 'replay');
  assert.equal(first.partial, true);
  assert.equal(first.input, undefined);
  assert.deepEqual(first.events, []);
});

test('a dropped live stream is opened again from the last event had, and no event shows twice', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  const opened = [];
  adapter.streamRun = async (id, onEvent, signal, after) => {
    opened.push(after);
    if (opened.length === 1) {
      onEvent({ event: 'message.delta', delta: 'Hello', seq: 0 });
      onEvent({ event: 'tool.started', tool: 'terminal', preview: 'ls', seq: 1 });
      return; // dropped
    }
    // Hermes replays from after the seq it was given, but a proxy may resend one.
    onEvent({ event: 'tool.started', tool: 'terminal', preview: 'ls', seq: 1 });
    onEvent({ event: 'tool.completed', tool: 'terminal', preview: 'ok', seq: 2 });
    return new Promise((resolve) => signal.addEventListener('abort', resolve));
  };
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'B', start: false });
  await tasks.message(task.ref, 'Go');
  await until(() => opened.length === 2, 3000);
  const live = tasks.liveEvents(getTask(db, task.ref).id);
  assert.deepEqual(opened, [-1, 1], 'reopened from the last event had');
  assert.deepEqual(live.events.map((e) => e.seq), [0, 1, 2]);
  assert.equal(live.partial, false);
});

// Send now must visibly do something. Otherwise the message just sits as "Sent now" until the run
// ends (hours), the assistant's next words become a step label, and there is no visible answer.
test('Send now: once the run reads it, the message leaves the queue and shows in the live conversation at that point', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  adapter.steerRun = async () => ({ accepted: true });
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Build', brief: 'B', start: false });
  const sid = getTask(db, task.ref).session_id;
  await tasks.message(task.ref, 'Go ahead: Start the build');
  await until(() => adapter.runs.length === 1);
  const started = db.prepare("SELECT created_at FROM task_runs WHERE run_id = 'run_1'").get().created_at / 1000;
  adapter.messagesBySession[sid] = turn('Go ahead: Start the build', started + 0.1, 3);
  await tasks.message(task.ref, 'Is the build happening?');
  await tasks.sendQueuedNow(task.ref, db.prepare('SELECT id FROM queued').get().id);
  // Not read yet (the run is mid tool step): it stays, shown as sent.
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(db.prepare('SELECT 1 FROM queued').get());
  // The run reads it after its step.
  adapter.messagesBySession[sid].push(steer('Is the build happening?', started + 20));
  await until(() => !db.prepare('SELECT 1 FROM queued').get());
  const ev = tasks.liveEvents(getTask(db, task.ref).id).events.find((e) => e.event === 'owner.steer');
  assert.equal(ev.text, 'Is the build happening?');
  assert.equal(ev.at, Math.round((started + 20) * 1000));
});

test('Send now: what the assistant says next is shown as its reply, not as a step label', async () => {
  const { parseTranscript, groupSteps } = await import('../src/timeline.js');
  const msgs = [
    ...turn('Go ahead: Start the build', S, 2),
    steer('Is the build happening?', S + 20),
    { role: 'assistant', content: 'Yes, still building: tests are running, about 20 minutes left.', tool_calls: [{ id: 'c9', function: { name: 'terminal', arguments: '{"command":"npm test"}' } }], timestamp: S + 25 },
    { role: 'tool', tool_call_id: 'c9', tool_name: 'terminal', content: '{"output":"ok","exit_code":0}', timestamp: S + 30 },
  ];
  const { items } = groupSteps(parseTranscript(msgs));
  const i = items.findIndex((x) => x.kind === 'owner' && x.text === 'Is the build happening?');
  assert.equal(items[i + 1].kind, 'assistant');
  assert.match(items[i + 1].text, /^Yes, still building/);
  assert.equal(items[i + 2].kind, 'step');
  assert.doesNotMatch(items[i + 2].label, /still building/);
});

test('the assistant is told to answer a message sent mid-turn first, in words', async () => {
  const { runInstructions } = await import('../src/tasks.js');
  const db = openDb(':memory:');
  importSeed(db, seed);
  const text = runInstructions({ ref: 'SC-1', title: 'T', status: 'working', tags: [] }, 'https://app.test');
  assert.match(text, /OUT-OF-BAND USER MESSAGE\. Answer it first/);
});

// Hermes writes words sent into a run (Send now) to the session only once its next reply
// has come back, so the reply's words used to reach open pages first and become a step label above
// the owner's message. After a step ends with words waiting, the reply is held until the session
// shows them read: pages get the message first, then the answer.
async function sendNowLive(opts) {
  const { db, adapter, tasks } = service({ pollMs: 600_000, steerCheckMs: 20, ...opts });
  let push;
  adapter.streamRun = (id, onEvent, signal) => {
    push = onEvent;
    return new Promise((resolve) => signal.addEventListener('abort', resolve));
  };
  adapter.steerRun = async () => ({ accepted: true });
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Build', brief: 'B', start: false });
  const t = getTask(db, task.ref);
  await tasks.message(task.ref, 'Go ahead: Start the build');
  await until(() => adapter.runs.length === 1 && push);
  adapter.messagesBySession[t.session_id] = turn('Go ahead: Start the build', Date.now() / 1000, 1);
  const seen = [];
  tasks.hub.on(`task:${t.id}`, (m) => m.type === 'event' && seen.push(m.ev.event));
  await tasks.message(task.ref, 'That is intentional, they were archived.');
  await tasks.sendQueuedNow(task.ref, db.prepare('SELECT id FROM queued').get().id);
  push({ event: 'tool.started', tool: 'terminal', preview: 'curl -s https://x.test', seq: 1, timestamp: Date.now() / 1000 });
  push({ event: 'tool.completed', tool: 'terminal', preview: '{"output":"404","exit_code":0}', seq: 2, timestamp: Date.now() / 1000 });
  push({ event: 'message.delta', delta: "Understood - I'll stop.", seq: 3, timestamp: Date.now() / 1000 + 1 });
  return { db, adapter, tasks, t, seen };
}

test('Send now: the answer reaches open pages after the message it answers, not before', async (t) => {
  const s = await sendNowLive();
  t.after(() => s.tasks.stop());
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(s.seen, ['tool.started', 'tool.completed'], 'the answer waits while the session has not shown the message');
  s.adapter.messagesBySession[s.t.session_id].push(steer('That is intentional, they were archived.', Date.now() / 1000));
  await until(() => s.seen.length === 4);
  assert.deepEqual(s.seen, ['tool.started', 'tool.completed', 'owner.steer', 'message.delta']);
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('Send now: the answer is held only briefly when the session never shows the message', async (t) => {
  const s = await sendNowLive({ steerHoldMs: 150 });
  t.after(() => s.tasks.stop());
  await until(() => s.seen.length === 3, 2000);
  assert.deepEqual(s.seen, ['tool.started', 'tool.completed', 'message.delta']);
});
