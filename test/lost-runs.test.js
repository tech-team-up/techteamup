import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, importSeed } from '../src/db.js';
import { createTaskService, LOST_REASON, RESTART_CARRY_MAX } from '../src/tasks.js';
import { createAsk, CUT_MAX } from '../src/ask.js';
import { fakeAgent, seed, quiet, until, tick, settling } from './helpers.js';

// When Hermes restarts during a task's first turn, its run can read 'unknown' for ever: not an
// ending, and it holds the session's later turns. The app would then show the task as going
// ("the assistant is on it") for hours with the owner's "Is this stuck?" queued behind it.

function setupWith(opts = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  adapter.resolved = [];
  adapter.stopped = [];
  adapter.resolveUnknownRun = async (id, adm, gen) => {
    adapter.resolved.push({ id, adm, gen });
    adapter.status[id] = { status: 'cancelled' };
    return { status: 'terminal' };
  };
  adapter.stopRun = async (id) => {
    adapter.stopped.push(id);
    return { status: 'stopping' };
  };
  adapter.recentMessages = async (sid) => (adapter.messagesBySession[sid] || []).slice().reverse();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, ...opts });
  settling(tasks);
  return { db, adapter, tasks };
}

const lose = (adapter, id) => {
  adapter.status[id] = { status: 'unknown', admission_id: `adm-${id}`, execution_generation: 1 };
};

test('a first turn Hermes lost in a restart is resolved and started again with the brief', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Fix the dropdown arrow', brief: 'The arrow repeats in every dropdown.', start: true });
  await until(() => adapter.runs.length === 1);
  lose(adapter, adapter.runs[0].id);
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(adapter.resolved, [{ id: 'run_1', adm: 'adm-run_1', gen: 1 }], 'the lost run is resolved so the session is free');
  assert.equal(adapter.runs[1].input, 'The arrow repeats in every dropdown.', 'the lost work is given again, not a contentless carry on');
  assert.equal(adapter.runs[1].sessionId, adapter.runs[0].sessionId);
  const ended = db.prepare("SELECT status, error FROM task_runs WHERE run_id = 'run_1'").get();
  assert.deepEqual(ended, { status: 'interrupted', error: LOST_REASON });
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'start');
});

test('the owner message queued behind a lost turn is delivered after the replayed turn', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Dropdown', brief: 'Brief text', start: true });
  await until(() => adapter.runs.length === 1);
  await tasks.message(task.ref, 'Is this stuck?');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 1, 'queued while the run looks live');
  lose(adapter, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.equal(adapter.runs[1].input, 'Brief text');
  adapter.status.run_2 = { status: 'completed' };
  await until(() => adapter.runs.length === 3);
  assert.match(String(adapter.runs[2].input), /Is this stuck\?/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queued').get().n, 0);
});

test('a lost turn whose input did reach the session carries on instead of repeating it', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do the thing carefully', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.messagesBySession[adapter.runs[0].sessionId] = [{ role: 'user', content: 'Do the thing carefully' }, { role: 'assistant', content: 'On it' }];
  lose(adapter, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.match(String(adapter.runs[1].input), /^\[TechTeamUp\] The previous run ended with the turn was lost when the agent restarted/);
});

test('a lost owner message is sent again', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'b', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length >= 2); // nudge
  adapter.status[adapter.runs.at(-1).id] = { status: 'completed' };
  await tick(60);
  const before = adapter.runs.length;
  await tasks.message(task.ref, 'Please also check mobile');
  await until(() => adapter.runs.length === before + 1);
  lose(adapter, adapter.runs.at(-1).id);
  await until(() => adapter.runs.length === before + 2);
  assert.equal(adapter.runs.at(-1).input, 'Please also check mobile');
});

test('a turn Hermes says is running but with no progress at all is stopped and the task carries on', async (t) => {
  const { db, adapter, tasks } = setupWith({ hungMs: 80, hungQueuedMs: 40 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'b', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.lastMessage = async () => ({ role: 'assistant', timestamp: (Date.now() - 3_600_000) / 1000 });
  await until(() => adapter.runs.length === 2, 2000);
  assert.deepEqual(adapter.stopped, ['run_1']);
  assert.match(db.prepare("SELECT error FROM task_runs WHERE run_id = 'run_1'").get().error, /no progress for \d+ minutes/);
  assert.match(String(adapter.runs[1].input), /continue the task/);
});

test('a running turn whose session keeps moving is never taken as hung', async (t) => {
  const { adapter, tasks } = setupWith({ hungMs: 60, hungQueuedMs: 60 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'b', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.lastMessage = async () => ({ role: 'tool', timestamp: Date.now() / 1000 });
  await tick(400);
  assert.deepEqual(adapter.stopped, []);
  assert.equal(adapter.runs.length, 1);
});

test('a session that cannot be read gives no hung verdict', async (t) => {
  const { adapter, tasks } = setupWith({ hungMs: 40, hungQueuedMs: 40 });
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'b', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.lastMessage = async () => {
    throw Object.assign(new Error('down'), { unreachable: true });
  };
  await tick(300);
  assert.deepEqual(adapter.stopped, []);
});

test('an ask whose intake run Hermes lost is asked again in the same session, never dropped', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('What day is it?');
  await until(() => adapter.runs.length === 1);
  lose(adapter, 'run_1');
  await until(() => adapter.runs.length === 2);
  assert.deepEqual(adapter.resolved.map((r) => r.id), ['run_1']);
  assert.equal(adapter.runs[1].sessionId, adapter.runs[0].sessionId);
  assert.equal(ask.get(id).status, 'running');
  adapter.status.run_2 = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id)?.status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
});

// When Hermes restarts while an Ask is being answered, it ends the going turn as 'cancelled' (no
// error) and writes its restart notice into the session, so the ask would fail with "the assistant
// could not take this just now." and the owner would have to send it again. Nobody
// cancelled it: it goes again like a lost one, and only the owner's cancel ends an ask.
const restartCut = (adapter, sid, id) => {
  (adapter.messagesBySession[sid] ||= []).push({ role: 'assistant', content: 'Gateway restarting: this turn was interrupted and will not be run again.', timestamp: Date.now() / 1000 });
  adapter.status[id] = { status: 'cancelled' };
};

test('an ask whose run a Hermes restart cancelled is asked again, never failed', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('Make it any business that collects waivers');
  await until(() => adapter.runs.length === 1);
  restartCut(adapter, adapter.runs[0].sessionId, 'run_1');
  await until(() => adapter.runs.length === 2 || ask.get(id)?.status !== 'running');
  assert.equal(ask.get(id).status, 'running', 'the restart does not fail the ask');
  assert.equal(adapter.runs[1].sessionId, adapter.runs[0].sessionId, 'asked again in the same conversation');
  assert.equal(adapter.runs[1].input, adapter.runs[0].input, 'the owner\'s own words go again');
  adapter.status.run_2 = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id)?.status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
});

test('an ask whose run a clean shutdown marked interrupted is asked again', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('Keep it general');
  await until(() => adapter.runs.length === 1);
  adapter.status.run_1 = { status: 'interrupted', error: 'Gateway shutdown interrupted the run.' };
  await until(() => adapter.runs.length === 2 || ask.get(id)?.status !== 'running');
  assert.equal(ask.get(id).status, 'running');
  adapter.status.run_2 = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id)?.status === 'done');
});

test('an ask cut again and again stops after CUT_MAX and says it could not be taken', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('Loop');
  for (let n = 1; n <= CUT_MAX + 1; n++) {
    await until(() => adapter.runs.length === n);
    adapter.status[`run_${n}`] = { status: 'cancelled' };
  }
  await until(() => ask.get(id)?.status !== 'running');
  assert.equal(ask.get(id).status, 'failed');
  assert.equal(adapter.runs.length, CUT_MAX + 1);
});

test('a restart-cancelled ask that had already filed its task keeps it and files nothing twice', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => ask.stop?.());
  const id = ask.start('Fix the feedback trial page');
  await until(() => adapter.runs.length === 1);
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'Feedback trial page', brief: 'b', ask: id });
  assert.equal(db.prepare('SELECT filed_ref FROM asks WHERE id = ?').get(id).filed_ref, task.ref);
  restartCut(adapter, adapter.runs[0].sessionId, 'run_1');
  const stored = () => db.prepare('SELECT status, ref FROM asks WHERE id = ?').get(id);
  await until(() => stored().status !== 'running');
  assert.deepEqual(stored(), { status: 'done', ref: task.ref });
  assert.equal(adapter.runs.filter((r) => r.sessionId === adapter.runs[0].sessionId).length, 1, 'the intake is not asked again');
});

test('the owner cancelling an ask still ends it, without asking again', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  adapter.stopRun = async (rid) => {
    adapter.status[rid] = { status: 'cancelled' };
    return { status: 'stopping' };
  };
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 5, cancelWaitMs: 200 });
  t.after(() => ask.stop?.());
  const id = ask.start('Never mind this one');
  await until(() => adapter.runs.length === 1);
  await ask.cancel(id);
  await tick(100);
  assert.equal(ask.get(id).status, 'cancelled');
  assert.equal(adapter.runs.filter((r) => r.sessionId === adapter.runs[0].sessionId).length, 1);
});

// A restart can lose a turn, and then the carry-on that follows can itself be lost in a later
// restart. The app must not turn that into "the assistant's run failed: the turn was lost when
// Hermes restarted" on Needs you, with nothing running on the task. A restart is not the turn
// failing again, so a lost carry-on goes again like a cut-off one does.
const startedFailing = async (db, adapter, tasks) => {
  const task = await tasks.create({ brand: 'SC', project: 'Content', title: 'X', brief: 'Do X', start: true });
  await until(() => adapter.runs.length === 1);
  adapter.status.run_1 = { status: 'failed', error: 'boom' };
  await until(() => adapter.runs.length === 2);
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_2'").get().kind, 'continue');
  return task;
};

test('a carry-on turn Hermes lost in a restart carries on again instead of asking the owner', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await startedFailing(db, adapter, tasks);
  lose(adapter, 'run_2');
  await until(() => adapter.runs.length === 3);
  assert.deepEqual(db.prepare("SELECT kind, status, error FROM task_runs WHERE run_id = 'run_2'").get(), { kind: 'continue', status: 'interrupted', error: LOST_REASON });
  assert.equal(db.prepare("SELECT kind FROM task_runs WHERE run_id = 'run_3'").get().kind, 'continue');
  assert.match(String(adapter.runs[2].input), /^\[TechTeamUp\] The previous run ended with the turn was lost when the agent restarted before it finished; continue the task\.$/);
  const row = db.prepare('SELECT status, needs FROM tasks WHERE ref = ?').get(task.ref);
  assert.deepEqual(row, { status: 'working', needs: '' });
});

test('a carry-on that keeps getting lost in restarts stops after a run of them and asks the owner', async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await startedFailing(db, adapter, tasks);
  for (let i = 0; i < RESTART_CARRY_MAX; i++) {
    const n = adapter.runs.length;
    lose(adapter, adapter.runs.at(-1).id);
    await until(() => adapter.runs.length === n + 1);
  }
  lose(adapter, adapter.runs.at(-1).id);
  await until(() => db.prepare('SELECT status FROM tasks WHERE ref = ?').get(task.ref).status === 'needs_you');
  await tick(60);
  assert.equal(adapter.runs.length, RESTART_CARRY_MAX + 2, 'no further carry-on once the cap is reached');
  assert.match(db.prepare('SELECT needs FROM tasks WHERE ref = ?').get(task.ref).needs, /restart/i);
});

test('a project chat whose carry-on was lost in a restart answers again', async (t) => {
  const { adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const chat = await tasks.ensureChat(null);
  await tasks.message(chat.ref, 'What is coming up?');
  await until(() => adapter.runs.length === 1);
  adapter.status.run_1 = { status: 'failed', error: 'boom' };
  await until(() => adapter.runs.length === 2);
  assert.match(String(adapter.runs[1].input), /answer .*last message/);
  lose(adapter, 'run_2');
  await until(() => adapter.runs.length === 3);
  assert.match(String(adapter.runs[2].input), /lost when the agent restarted.*answer .*last message/);
});

test("a carry-on that genuinely fails still asks the owner, in a task and in a chat", async (t) => {
  const { db, adapter, tasks } = setupWith();
  t.after(() => tasks.stop());
  const task = await startedFailing(db, adapter, tasks);
  adapter.status.run_2 = { status: "failed", error: "boom again" };
  await until(() => db.prepare("SELECT status FROM tasks WHERE ref = ?").get(task.ref).status === "needs_you");
  assert.match(db.prepare("SELECT needs FROM tasks WHERE ref = ?").get(task.ref).needs, /run failed: boom again/);
  const chat = await tasks.ensureChat(null);
  await tasks.message(chat.ref, "Hello?");
  await until(() => adapter.runs.length === 3);
  adapter.status.run_3 = { status: "failed", error: "x" };
  await until(() => adapter.runs.length === 4);
  adapter.status.run_4 = { status: "failed", error: "y" };
  await tick(80);
  assert.equal(adapter.runs.length, 4, "a failed chat carry-on gets no third go");
});

// A turn that calls a helper and waits for it (a synchronous delegate_task) writes nothing to its
// own session until the helper returns, which can be hours. The helper working is the turn working:
// stopping it as hung threw away hours of a helper's work.
const OLD = () => ({ role: "assistant", timestamp: (Date.now() - 3_600_000) / 1000 });
const NOW = () => ({ role: "tool", timestamp: Date.now() / 1000 });
async function silentTurn(opts) {
  const s = setupWith({ hungMs: 80, hungQueuedMs: 40, ...opts });
  await s.tasks.create({ brand: "SC", project: "Content", title: "X", brief: "b", start: true });
  await until(() => s.adapter.runs.length === 1);
  return { ...s, sid: s.adapter.runs[0].sessionId };
}

test("a turn waiting on a helper that is still working is not taken as hung", async (t) => {
  const { adapter, tasks, sid } = await silentTurn();
  t.after(() => tasks.stop());
  adapter.children = async () => [{ id: "helper_1", parent_session_id: sid }, { id: "other_helper", parent_session_id: "api_elsewhere" }];
  adapter.lastMessage = async (id) => (id === "helper_1" ? NOW() : OLD());
  await tick(400);
  assert.deepEqual(adapter.stopped, [], "the helper is moving, so the turn is not hung");
  assert.equal(adapter.runs.length, 1);
});

test("a turn whose helper has gone silent too is stopped", async (t) => {
  const { db, adapter, tasks, sid } = await silentTurn();
  t.after(() => tasks.stop());
  adapter.children = async () => [{ id: "helper_1", parent_session_id: sid }, { id: "other_helper", parent_session_id: "api_elsewhere" }];
  adapter.lastMessage = async (id) => (id === "other_helper" ? NOW() : OLD());
  await until(() => adapter.runs.length === 2, 2000);
  assert.deepEqual(adapter.stopped, ["run_1"], "another task's busy helper does not keep this turn going");
  assert.match(db.prepare("SELECT error FROM task_runs WHERE run_id = 'run_1'").get().error, /no progress for \d+ minutes/);
});

test("a helper's own helper still working keeps the turn going", async (t) => {
  const { adapter, tasks, sid } = await silentTurn();
  t.after(() => tasks.stop());
  adapter.children = async () => [{ id: "helper_1", parent_session_id: sid }, { id: "helper_1a", parent_session_id: "helper_1" }];
  adapter.lastMessage = async (id) => (id === "helper_1a" ? NOW() : OLD());
  await tick(400);
  assert.deepEqual(adapter.stopped, []);
});

test("a running helper the task tracks counts even when the agent no longer lists it", async (t) => {
  const { db, adapter, tasks } = await silentTurn();
  t.after(() => tasks.stop());
  const taskId = db.prepare("SELECT id FROM tasks ORDER BY id DESC LIMIT 1").get().id;
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', 'helper_9', 'Capture', 'running', ?, ?)").run(taskId, Date.now(), Date.now());
  adapter.children = async () => [];
  adapter.lastMessage = async (id) => (id === "helper_9" ? NOW() : OLD());
  await tick(400);
  assert.deepEqual(adapter.stopped, []);
});

test("notes the run was handed do not shorten the hung limit; owner words it has not read yet do", async (t) => {
  const { db, adapter, tasks } = await silentTurn({ hungMs: 5_000, hungQueuedMs: 60 });
  t.after(() => tasks.stop());
  const taskId = db.prepare("SELECT id FROM tasks ORDER BY id DESC LIMIT 1").get().id;
  adapter.lastMessage = async () => OLD();
  db.prepare("INSERT INTO queued (task_id, text, created_at, note, steered_run) VALUES (?, ?, ?, 1, 'run_1')").run(taskId, "[Relayed from capture helper (a note, not the owner)] 33 of 96 done", Date.now());
  await tick(400);
  assert.deepEqual(adapter.stopped, [], "a routine's note is no one waiting for a reply");
  db.prepare("INSERT INTO queued (task_id, text, created_at, note, steered_run) VALUES (?, ?, ?, 0, 'run_1')").run(taskId, "Is this stuck?", Date.now());
  await until(() => adapter.stopped.length === 1, 2000);
  assert.deepEqual(adapter.stopped, ["run_1"], "the owner's Send now words not read yet: the shorter limit");
});
