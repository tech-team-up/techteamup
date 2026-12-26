import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createAsk } from '../src/ask.js';
import { createSlots, writeLimit } from '../src/slots.js';
import { isRateLimited } from '../src/ratelimit.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';

// Claude's own rate limit (HTTP 429 from Anthropic while the usage reading still shows an
// account free) used to turn a task's turn into a false "run failed" Needs you card after burning
// its one retry, skipped a pause's stop-only turn, and failed the owner's Ask outright.
const LIMITED = "HTTP 429: This request would exceed your account's rate limit. Please try again later.";
const FREE = { accounts: [{ claude: true, state: null, next: true, session: { remaining: 80 }, week: { remaining: 80 } }] };
const BACKOFF = [150, 300];

function service(t, { slotsOn = true } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 6);
  const adapter = fakeAgent();
  const sent = [];
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (m) => sent.push(m) }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn, usage: () => FREE, claudeBackoff: BACKOFF }));
  t.after(() => tasks.stop());
  return { db, adapter, tasks, sent };
}
const runs = (db, ref) => db.prepare('SELECT kind, status, input FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(getTask(db, ref).id);
// What the task showed while its turn was held, recorded the moment the app changes it (its own
// events), and how long it held the turn, from its own run records. Looked at later from the test, as
// before, the 150 ms hold was often over on a busy host and the turn had already gone again.
function watch(tasks, db, ref) {
  const seen = [];
  tasks.hub.on('any', () => {
    const tk = getTask(db, ref);
    if (tk) seen.push({ step: tasks.currentStep(tk.id), status: tk.status });
  });
  return seen;
}
const heldFor = (db, ref, i) => {
  const r = db.prepare('SELECT created_at, ended_at FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(getTask(db, ref).id);
  return r[i + 1].created_at - r[i].ended_at;
};
const HELD = (seen) => seen.some((s) => s.step === 'Waiting for a free Claude account' && s.status === 'working');

test('rate-limit errors are told apart from other failures', () => {
  assert.equal(isRateLimited(LIMITED), true);
  assert.equal(isRateLimited('Error code: 429 - {"type":"error","error":{"type":"rate_limit_error"}}'), true);
  assert.equal(isRateLimited('Anthropic credentials are rate-limited for claude-opus-5-5'), true);
  assert.equal(isRateLimited('boom'), false);
  assert.equal(isRateLimited('Gateway shutdown interrupted the run.'), false);
  assert.equal(isRateLimited(null), false);
});

test('a turn that fails on a Claude rate limit is never a Needs you card: it waits for Claude and the same turn goes again', async (t) => {
  const { db, adapter, tasks, sent } = service(t);
  await tasks.create({ brand: 'SC', title: 'Limited', brief: 'Do the thing' });
  const ref = 'SC-1';
  const seen = watch(tasks, db, ref);
  adapter.status.run_1 = { status: 'failed', error: LIMITED };
  await until(() => adapter.runs.length === 2);
  // Held, not failed: Working, saying why, and nothing started until the back-off was over.
  assert.ok(HELD(seen), JSON.stringify(seen));
  assert.ok(seen.every((s) => s.status !== 'needs_you'), JSON.stringify(seen));
  assert.ok(heldFor(db, ref, 0) >= BACKOFF[0] - 15, `held ${heldFor(db, ref, 0)} ms`);
  // After the back-off the SAME turn goes again (not a carry-on that would use up the retry).
  assert.equal(adapter.runs[1].input, 'Do the thing');
  assert.equal(runs(db, ref)[1].kind, 'start');
  // Limited again: again held and retried, still no card, and nobody is alerted.
  adapter.status.run_2 = { status: 'failed', error: LIMITED };
  await until(() => adapter.runs.length === 3, 3000);
  assert.equal(adapter.runs[2].input, 'Do the thing');
  assert.equal(getTask(db, ref).status, 'working');
  assert.deepEqual(sent, []);
  // A real failure afterwards still gets its one carry-on: the retry was never used up.
  adapter.status.run_3 = { status: 'failed', error: 'boom' };
  await until(() => adapter.runs.length === 4);
  assert.equal(adapter.runs[3].input, '[TechTeamUp] The previous run ended with boom; continue the task.');
});

test("an app turn (worker results) hit by a rate limit is kept written down while it waits, and goes again", async (t) => {
  const { db, adapter, tasks } = service(t);
  await tasks.create({ brand: 'SC', title: 'Results', brief: 'b' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => runs(db, 'SC-1')[0].status === 'completed');
  await until(() => adapter.runs.length === 2); // the nudge after a Working turn
  adapter.status.run_2 = { status: 'completed' };
  await until(() => runs(db, 'SC-1')[1].status === 'completed');
  await tasks.serial(getTask(db, 'SC-1').id, () => tasks.startRun(getTask(db, 'SC-1'), 'results', '[TechTeamUp] Results: helper finished.'));
  const id = adapter.runs.at(-1).id;
  const n = adapter.runs.length;
  adapter.status[id] = { status: 'failed', error: LIMITED };
  await until(() => getTask(db, 'SC-1').turn_pending);
  assert.equal(JSON.parse(getTask(db, 'SC-1').turn_pending).kind, 'results');
  assert.equal(getTask(db, 'SC-1').status, 'working');
  await until(() => adapter.runs.length === n + 1, 2000);
  assert.equal(adapter.runs.at(-1).input, '[TechTeamUp] Results: helper finished.');
  assert.equal(runs(db, 'SC-1').at(-1).kind, 'results');
  assert.equal(getTask(db, 'SC-1').turn_pending, null);
});

test("the owner's message hit by a rate limit is never lost: it goes again by itself", async (t) => {
  const { db, adapter, tasks } = service(t);
  await tasks.create({ brand: 'SC', title: 'Msg', brief: 'b' });
  adapter.status.run_1 = { status: 'completed' };
  await until(() => adapter.runs.length === 2);
  adapter.status.run_2 = { status: 'completed' };
  await until(() => runs(db, 'SC-1')[1].status === 'completed');
  await tasks.message('SC-1', 'please also check the prices');
  await until(() => adapter.runs.length === 3);
  adapter.status.run_3 = { status: 'failed', error: LIMITED };
  await until(() => runs(db, 'SC-1')[2].status === 'failed');
  await tick(20);
  assert.notEqual(getTask(db, 'SC-1').status, 'needs_you');
  await until(() => adapter.runs.length === 4, 2000);
  assert.equal(adapter.runs[3].input, 'please also check the prices');
  assert.equal(runs(db, 'SC-1')[3].kind, 'message');
});

test("a pause's stop-only turn hit by a rate limit goes again, so the pause still stops helpers", async (t) => {
  const { db, adapter, tasks } = service(t);
  adapter.stopRun = async (id) => ((adapter.status[id] = { status: 'cancelled' }), { run_id: id, status: 'stopping' });
  adapter.lastMessage = async () => ({ role: 'assistant', content: 'Your request was not processed. Send it again if you still want me to carry it out.' });
  await tasks.create({ brand: 'SC', title: 'Pause me', brief: 'Do it' });
  tasks.pause('SC-1', { note: 'hold it' });
  await until(() => adapter.runs.length === 2, 3000);
  const stopInput = adapter.runs[1].input;
  assert.match(stopInput, /STOP ALL WORK/);
  adapter.status.run_2 = { status: 'failed', error: LIMITED };
  await until(() => adapter.runs.length === 3, 3000);
  assert.equal(adapter.runs[2].input, stopInput);
  assert.equal(runs(db, 'SC-1').at(-1).kind, 'pause');
  // Hermes' "not processed" reply to the limited turn is not the note of what was in progress.
  assert.doesNotMatch(getTask(db, 'SC-1').paused_note || '', /not processed/);
  adapter.status.run_3 = { status: 'completed' };
  await until(() => runs(db, 'SC-1').at(-1).status === 'completed');
  await tick(50);
  assert.equal(adapter.runs.length, 3, 'nothing else runs while it is paused');
});

test('a waiting stop-only turn gives way when the owner resumes before Claude is free', async (t) => {
  const { db, adapter, tasks } = service(t);
  adapter.stopRun = async (id) => ((adapter.status[id] = { status: 'cancelled' }), { run_id: id, status: 'stopping' });
  await tasks.create({ brand: 'SC', title: 'Pause me', brief: 'Do it' });
  tasks.pause('SC-1', { note: 'hold it' });
  await until(() => adapter.runs.length === 2, 3000);
  adapter.status.run_2 = { status: 'failed', error: LIMITED };
  await until(() => runs(db, 'SC-1').at(-1).status === 'failed');
  await tasks.resumeTask('SC-1');
  await until(() => adapter.runs.length === 3, 3000);
  await tick(BACKOFF[0] + 100);
  assert.equal(runs(db, 'SC-1').filter((r) => r.kind === 'pause').length, 1, 'no stop-only turn after the resume');
  assert.equal(runs(db, 'SC-1').at(-1).kind, 'resume');
});

test('the rate-limit back-off holds every task start, and a completed run ends it', async () => {
  const db = openDb(':memory:');
  writeLimit(db, 6);
  let cooling = true;
  const slots = createSlots({ db, holders: () => [], usage: () => FREE, cooling: () => cooling, log: quiet });
  let went = false;
  const p = slots.acquire({ id: 1, ref: 'SC-1', priority: 'high' }, { owner: true, force: true }).then((r) => ((went = true), r));
  await tick(10);
  assert.equal(went, false);
  assert.equal(slots.queue()[0].claudeOut, true);
  await assert.rejects(slots.acquire({ id: 2, ref: 'SC-2' }, { background: true }), /Claude rate-limit back-off/);
  cooling = false;
  slots.pump();
  (await p)();
  assert.equal(went, true);
});

test('an Ask that hits a Claude rate limit waits and asks again, saying so, instead of failing', async (t) => {
  const { db, adapter, tasks } = service(t);
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 5, retryMs: 5 });
  t.after(() => ask.stop());
  const id = ask.start('Usage has disappeared in the app');
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', error: LIMITED };
  await until(() => ask.get(id).note === 'Waiting for a free Claude account');
  assert.equal(ask.get(id).status, 'running');
  await until(() => adapter.runs.length === 2, 2000);
  assert.equal(adapter.runs[1].input, 'Usage has disappeared in the app');
  assert.equal(adapter.runs[1].sessionId, adapter.runs[0].sessionId);
  await until(() => !ask.get(id).note);
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id).status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
  // Any other failure is not waited out: the words become a task straight away (nothing typed is lost).
  const bad = ask.start('again');
  await until(() => adapter.runs.length === 3);
  adapter.status[adapter.runs[2].id] = { status: 'failed', error: 'boom' };
  await until(() => ask.get(bad).status === 'done');
  assert.equal(getTask(db, ask.get(bad).ref).request, 'again');
});

test('the back-off: shared by turns already going, doubles after a hold ends, ends on a completed turn, survives a restart', async () => {
  const { createClaudeCool, CLAUDE_BACKOFF_MS } = await import('../src/ratelimit.js');
  assert.deepEqual(CLAUDE_BACKOFF_MS, [300_000, 600_000, 1_200_000, 1_800_000]);
  const db = openDb(':memory:');
  let t0 = 1_000_000;
  const cool = createClaudeCool({ db, steps: [100, 200, 400], now: () => t0 });
  assert.equal(cool.cooling(), false);
  assert.equal(cool.hit(), t0 + 100);
  assert.equal(cool.hit(), t0 + 100, 'a second limited turn during the hold shares it');
  t0 += 150;
  assert.equal(cool.cooling(), false);
  assert.equal(cool.hit(), t0 + 200, 'limited again after the hold: twice as long');
  // The app restarting keeps the hold.
  const again = createClaudeCool({ db, steps: [100, 200, 400], now: () => t0 });
  assert.equal(again.cooling(), true);
  assert.equal(again.until(), t0 + 200);
  again.clear();
  assert.equal(again.cooling(), false);
  assert.equal(again.hit(), t0 + 100, 'after a completed turn it starts from the shortest again');
});

test('the task page, the line badge and Runs and limits name the Claude rate-limit wait', async (t) => {
  const { lineText, taskTop } = await import('../src/views.js');
  const place = { position: 1, held: true, claudeOut: true, since: Date.now() };
  assert.equal(lineText(place), 'Waiting for a free Claude account');
  assert.equal(lineText({ position: 2, held: false }), '2nd in line');
  const { db, tasks } = service(t);
  await tasks.create({ brand: 'SC', title: 'Head', brief: 'b' });
  const html = taskTop(getTask(db, 'SC-1'), { running: false, options: [], slot: place });
  assert.match(html, /Waiting for a free Claude account/);
  assert.doesNotMatch(html, /low priority holds/);
});

// --- Round 2: Hermes can end these turns failed with NO error field;
// the provider's 429 is then only in the run's output, and the session closes with Hermes' failed-turn
// notice: "not processed" when nothing ran, "did not complete" when some steps had already run.
const OUTPUT_429 = "Anthropic rate-limited every one of 3 attempts — its usage limit resets in ~75h. Send /retry after that, or switch models with /model.\n\nProvider said: HTTP 429: This request would exceed your account's rate limit. Please try again later.";
const NOT_PROCESSED = 'Your request was not processed. Send it again if you still want me to carry it out.';
const PARTIAL = 'This turn did not complete. Some actions may already have run; verify their effects before resending.';
const withTail = (adapter) => {
  adapter.tail = {};
  adapter.recentMessages = async (sid) => (adapter.tail[sid] ? [{ role: 'assistant', content: adapter.tail[sid], display_kind: 'failed_turn' }] : []);
  return adapter;
};

test('a turn that failed with no error but the 429 in its output is held and goes again, never a Needs you card or an app error', async (t) => {
  const recorded = [];
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 6);
  const adapter = withTail(fakeAgent());
  const sent = [];
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async (m) => sent.push(m) }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true, usage: () => FREE, claudeBackoff: BACKOFF, errors: { record: (e) => recorded.push(e) } }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Outage', brief: 'Do the thing' });
  adapter.tail[adapter.runs[0].sessionId] = NOT_PROCESSED;
  const seen = watch(tasks, db, 'SC-1');
  adapter.status.run_1 = { status: 'failed', output: OUTPUT_429 };
  await until(() => runs(db, 'SC-1')[0].status === 'failed');
  await until(() => HELD(seen));
  assert.ok(seen.every((s) => s.status !== 'needs_you'), JSON.stringify(seen));
  assert.match(db.prepare('SELECT error FROM task_runs WHERE run_id = ?').get('run_1').error, /HTTP 429/, 'the reason Hermes gave is kept, not "no reason given"');
  assert.deepEqual(recorded, [], 'a Claude limit is not an app error');
  await until(() => adapter.runs.length === 2);
  assert.ok(heldFor(db, 'SC-1', 0) >= BACKOFF[0] - 15, `held ${heldFor(db, 'SC-1', 0)} ms`);
  assert.equal(adapter.runs[1].input, 'Do the thing', 'nothing ran, so the same turn goes again');
  assert.deepEqual(sent, []);
});

test('part-way: a started task carries on, the owner\'s message is not sent twice', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, 6);
  const adapter = withTail(fakeAgent());
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true, usage: () => FREE, claudeBackoff: BACKOFF }));
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Long build', brief: 'Build the whole site' });
  const sid = adapter.runs[0].sessionId;
  adapter.tail[sid] = PARTIAL;
  adapter.status.run_1 = { status: 'failed', output: OUTPUT_429 };
  await until(() => adapter.runs.length === 2, 2000);
  assert.notEqual(adapter.runs[1].input, 'Build the whole site', 'the brief is not sent again after work had run');
  assert.match(adapter.runs[1].input, /rate-limited part-way/);
  assert.equal(getTask(db, 'SC-1').status, 'working');
  // The owner's message cut off part-way: carried on, not queued and sent a second time.
  adapter.tail[sid] = null;
  adapter.status.run_2 = { status: 'completed' };
  await until(() => runs(db, 'SC-1').length >= 3);
  adapter.status[adapter.runs.at(-1).id] = { status: 'completed' };
  await until(() => runs(db, 'SC-1').every((r) => r.status !== 'running'));
  await tasks.message('SC-1', 'also do the footer');
  await until(() => adapter.runs.at(-1).input === 'also do the footer');
  const n = adapter.runs.length;
  adapter.tail[sid] = PARTIAL;
  adapter.status[adapter.runs.at(-1).id] = { status: 'failed', output: OUTPUT_429 };
  await until(() => adapter.runs.length === n + 1, 2000);
  assert.match(adapter.runs.at(-1).input, /rate-limited part-way/);
  assert.equal(adapter.runs.filter((r) => r.input === 'also do the footer').length, 1);
});

test('a real failure with no error field still names what Hermes said, and still gets one carry-on', async (t) => {
  const { db, adapter, tasks } = service(t);
  await tasks.create({ brand: 'SC', title: 'Malformed', brief: 'b' });
  adapter.status.run_1 = { status: 'failed', output: 'ChatGPT or Codex Subscription rejected this request as malformed, so the model didn\'t answer.\n\nProvider said: HTTP 400: {"detail":"Bad Request"}' };
  await until(() => adapter.runs.length === 2);
  assert.match(adapter.runs[1].input, /^\[TechTeamUp\] The previous run ended with ChatGPT or Codex Subscription rejected this request as malformed/);
  assert.match(db.prepare('SELECT error FROM task_runs WHERE run_id = ?').get('run_1').error, /HTTP 400/);
});

test('an Ask that failed with no error but the 429 in its output waits and asks again', async (t) => {
  const { db, adapter, tasks } = service(t);
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 5, retryMs: 5 });
  t.after(() => ask.stop());
  const id = ask.start("You're not meant to be this blunt");
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', output: OUTPUT_429 };
  await until(() => ask.get(id).note === 'Waiting for a free Claude account');
  assert.equal(ask.get(id).status, 'running');
  await until(() => adapter.runs.length === 2, 2000);
  assert.equal(adapter.runs[1].input, "You're not meant to be this blunt");
  adapter.status[adapter.runs[1].id] = { status: 'completed', output: (await tasks.create({ brand: 'SC', title: 'Filed', brief: 'b', start: false, ask: id })).ref };
  await until(() => ask.get(id).status === 'done');
  assert.equal(ask.get(id).ref, 'SC-1');
});
// An Ask Hermes cancelled or interrupted by itself is covered by test/ask-restart-cancel.
