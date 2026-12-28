import { test } from 'node:test';
import assert from 'node:assert/strict';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { createAuth } from '../src/auth.js';
import {
  createSlots,
  writeLimit,
  writeRoutineLimit,
  readHelperLimit,
  readHelpersPerTask,
  writeHelperLimit,
  writeHelpersPerTask,
  DEFAULT_HELPERS_PER_TASK,
  HELPER_GRANT_MS,
  HELPER_LEASE_MS,
  HELPER_UNSEEN_MS,
} from '../src/slots.js';
import { runsHtml, savingVerdict, suggestedLimits } from '../src/views.js';
import { fakeAgent, quiet, seed, settling, tick } from './helpers.js';

// Helper agents' places and the owner's helper limits.

function line({ limit = 4, helpers = null, perTask = null, held = [] } = {}) {
  const db = openDb(':memory:');
  writeLimit(db, limit);
  writeRoutineLimit(db, 1);
  if (helpers != null) writeHelperLimit(db, helpers);
  if (perTask != null) writeHelpersPerTask(db, perTask);
  const holding = new Set(held);
  let clock = 1_000_000;
  const slots = createSlots({ db, holders: () => [...holding], log: quiet, now: () => clock });
  return { db, slots, holding, advance: (ms) => (clock += ms) };
}
const task = (id) => ({ id, ref: `T-${id}`, priority: 'normal' });

test('the helper limit defaults to the run limit and never goes above it; per task defaults to 3 and never above the helper limit', () => {
  const { db } = line({ limit: 8 });
  assert.equal(readHelperLimit(db), 8);
  assert.equal(readHelpersPerTask(db), DEFAULT_HELPERS_PER_TASK);
  writeHelperLimit(db, 12);
  assert.equal(readHelperLimit(db), 8, 'capped at the run limit');
  writeHelperLimit(db, 2);
  assert.equal(readHelpersPerTask(db), 2, 'capped at the helper limit');
  assert.throws(() => writeHelperLimit(db, 0), /whole number/);
  assert.throws(() => writeHelpersPerTask(db, 11), /from 1 to 10/);
});

test('helper places: all or nothing, within the total and within each task', () => {
  const { slots } = line({ limit: 10, helpers: 5, perTask: 3 });
  const a = slots.helperAsk({ parent: 'sA', taskId: 1, n: 3 });
  assert.equal(a.granted, true);
  const more = slots.helperAsk({ parent: 'sA', taskId: 1, n: 1 });
  assert.equal(more.granted, false);
  assert.match(more.why, /^1 helper asked for with this task already running 3 of its 3$/);
  const b = slots.helperAsk({ parent: 'sB', taskId: 2, n: 3 });
  assert.equal(b.granted, false, 'three more would make 6 of 5');
  assert.match(b.why, /^3 helpers asked for with 3 of 5 already running$/);
  assert.equal(slots.helperAsk({ parent: 'sB', taskId: 2, n: 2 }).granted, true);
  assert.equal(slots.helperAsk({ parent: 'chat', taskId: null, n: 1 }).granted, false, 'a chat helper counts in the total');
  assert.equal(slots.helpersHeld(), 5);
  assert.equal(slots.status().helpersTopTask, 3, 'the busiest task has 3');
});

test('a helper start takes its call\'s place; an unused place and a helper the agent stops reporting free themselves', () => {
  const { slots, advance } = line({ limit: 10, helpers: 2, perTask: 2 });
  assert.equal(slots.helperAsk({ parent: 'sA', taskId: 1, n: 2 }).granted, true);
  slots.helperStart({ parent: 'sA', child: 'c1' });
  assert.equal(slots.helpersHeld(), 2, 'one started, one still on its way');
  assert.equal(slots.helperList()[0].taskId, 1, 'the helper belongs to the task that asked');
  advance(HELPER_GRANT_MS + 1);
  slots.expireHelpers();
  assert.equal(slots.helpersHeld(), 1, 'the place never used goes back');
  slots.helperBeat({ live: ['c1'] });
  slots.helperBeat({ live: [] });
  assert.equal(slots.helpersHeld(), 0, 'reported running, then no longer: it ended');
  slots.helperStart({ parent: 'sA', child: 'c2' });
  slots.helperBeat({ live: [] });
  assert.equal(slots.helpersHeld(), 1, 'not reported yet (still queued): its place is kept');
  advance(HELPER_UNSEEN_MS + 1);
  slots.helperBeat({ live: [] });
  assert.equal(slots.helpersHeld(), 0, 'never reported for 15 minutes: its place goes');
  slots.helperStart({ parent: 'sA', child: 'c3' });
  advance(HELPER_LEASE_MS + 1);
  slots.expireHelpers();
  assert.equal(slots.helpersHeld(), 0, 'no beat at all (the agent stopped): its helpers have ended');
});

test('each agent beats for its own helpers only', () => {
  const { slots } = line({ limit: 10 });
  slots.helperStart({ parent: 'p', child: 'j1', source: 'main' });
  slots.helperStart({ parent: 'q', child: 'a1', source: 'agent:2' });
  slots.helperBeat({ source: 'main', live: ['j1'] });
  slots.helperBeat({ source: 'main', live: [] });
  assert.deepEqual(slots.helperList().map((h) => h.sessionId), ['a1']);
});

test('running helpers fill run slots for tasks still to start, and a helper ending lets the next task through', async () => {
  const { slots, holding } = line({ limit: 3, helpers: 3, held: [1] });
  assert.equal(slots.helperAsk({ parent: 's1', taskId: 1, n: 2 }).granted, true);
  slots.helperStart({ parent: 's1', child: 'h1' });
  slots.helperStart({ parent: 's1', child: 'h2' });
  assert.equal(slots.status().used, 3, 'the task and its two helpers');
  let went = false;
  const p = slots.acquire(task(2)).then((rel) => ((went = true), rel));
  await tick(5);
  assert.equal(went, false);
  slots.helperEnd({ child: 'h1' });
  (await p)();
  assert.equal(went, true);
  holding.clear();
});

test('a helper never waits on the task line: with every run slot held by tasks it still gets a place under the helper limit', () => {
  const { slots } = line({ limit: 2, helpers: 2, held: [1, 2] });
  assert.equal(slots.helperAsk({ parent: 's1', taskId: 1, n: 1 }).granted, true);
});

test('live usage and limits on Runs and limits: what each limit is, its suggestion and why, and saving health', () => {
  const host = {
    readAt: Date.now() - 30_000, cores: 8, load5: 4.2, mem_avail_gb: 22.6, mem_total_gb: 31.3, browsers: 3, browsers_max: 5,
    mutex10: 9, refused10: 0, slowhold10: 0, loop_stall10: 0,
    capacity: { window_days: 3, agents_clean_max: 16, helpers_clean_max: 7, routines_clean_max: null, agents_trouble_min: 18 },
  };
  const slots = { limit: 16, used: 12, tasksUsed: 7, helpers: 4, helperLimit: 8, helpersPerTask: 3, routineLimit: 3, routinesUsed: 1, waiting: [], allowance: null };
  const html = runsHtml({ period: 'today', slots, host, live: [], used: [], accounts: [], total: { cost: 0, tokens: 0 } });
  assert.match(html, /Agents running<\/span><span class="hu-v"><b>12<\/b> · <span class="m-seg"><span>7 tasks<\/span><\/span><span class="m-seg"><span class="m-dot"> · <\/span><span>4 helpers<\/span><\/span><span class="m-seg"><span class="m-dot"> · <\/span><span>1 scheduled job<\/span>/);
  assert.match(html, /load 4\.2 on 8 cores · 22\.6 of 31\.3 GB memory free/);
  assert.match(html, /3 open</);
  assert.match(html, /Saving progress<\/span><span class="hu-v">keeping up \(9 short waits in the last 10 minutes\)/);
  assert.match(html, /<b>12 of 16<\/b> run slots in use/, 'the read-back text of the run limit is unchanged');
  assert.match(html, /Suggested up to 16: the most that have run at once in the last 3 days without the host struggling; it struggled at 18\./);
  assert.match(html, /<b>4 of 8<\/b> helpers running/);
  assert.match(html, /action="\/runs\/helper-limit"/);
  assert.match(html, /Suggested up to 7: the most helpers/);
  assert.match(html, /<p class="lim-sug over">Suggested up to 7[^<]*It is set to 8 now, above that\./, 'a limit set above its suggestion says so');
  assert.match(html, /aria-label="helpers per task">3</);
  assert.match(html, /<b>0 of 3<\/b> in the busiest task/);
  assert.doesNotMatch(html, /over this limit/, 'within every limit: no over-limit line');
  const over = runsHtml({ period: 'today', slots: { ...slots, used: 19, helpers: 10 }, host, live: [], used: [], accounts: [], total: { cost: 0, tokens: 0 } });
  assert.match(over, /<div class="lim over">.*?3 agents over this limit right now\. New tasks wait until it drops back; your own messages still go at once\./s);
  assert.match(over, /2 helpers over this limit right now\. New helpers wait until it drops back\./);
  assert.match(html, /aria-label="One more helpers per task">/, 'a + that can still go up has no reason on it');
  assert.match(html, /Suggested up to 3: half the helpers at once/);
  assert.match(html, /<b>1 of 3<\/b> used by routines/);
  assert.match(html, /No suggestion yet: not enough readings of scheduled jobs/);
  assert.equal(savingVerdict({ refused10: 2 }).bad, true);
  assert.match(savingVerdict({ slowhold10: 3 }).text, /^slow: 3 saves held/);
  assert.deepEqual(suggestedLimits(slots, null), {});
});

async function serve(t, { limit = 6 } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  writeLimit(db, limit);
  const adapter = fakeAgent();
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true }));
  const auth = createAuth({ db, log: quiet, delayMs: 5 });
  const app = createApp({ db, tasks, adapter, auth, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.slots?.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body, token = 'secret') =>
    fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const get = (path, token = 'secret') => fetch(`${base}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { db, tasks, post, get };
}

test('POST /api/slots/helpers: bearer only; places by task, from the task\'s session; start, beat and release; the status read', async (t) => {
  const { db, tasks, post, get } = await serve(t, { limit: 6 });
  const add = (ref, sid) => db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, created_at, updated_at) VALUES (?, (SELECT id FROM brands ORDER BY sort LIMIT 1), ?, '', 'working', ?, ?, ?)").run(ref, `Task ${ref}`, sid, Date.now(), Date.now());
  add('T-901', 'api_task_a_0001');
  add('T-902', 'api_task_b_0002');
  writeHelperLimit(db, 4);
  writeHelpersPerTask(db, 2);
  assert.equal((await post('/api/slots/helpers', { session_id: 'api_task_a_0001' }, null)).status, 401);
  assert.equal((await post('/api/slots/helpers', { session_id: 'a b' })).status, 400);

  const one = await (await post('/api/slots/helpers', { session_id: 'api_task_a_0001', n: 2 })).json();
  assert.equal(one.granted, true);
  assert.deepEqual([one.used, one.limit, one.per_task, one.task_used], [2, 4, 2, 2]);
  const t0 = Date.now();
  const over = await (await post('/api/slots/helpers', { session_id: 'api_task_a_0001', n: 1, wait_s: 0.3 })).json();
  assert.ok(Date.now() - t0 >= 250, 'it waits up to wait_s for a place');
  assert.equal(over.granted, false);
  assert.match(over.why, /this task already running 2 of its 2/);
  assert.equal((await (await post('/api/slots/helpers', { session_id: 'api_task_b_0002', n: 2 })).json()).granted, true, 'another task has its own share');

  // A later session of task b's conversation (Hermes compressed it), tied to the task by the runs sync.
  db.prepare("INSERT INTO runs (session_id, agent, source, owner_kind, owner_id) VALUES ('api_task_b_0002_cont', 'main', 'api_server', 'task', ?)").run(db.prepare("SELECT id FROM tasks WHERE ref = 'T-902'").get().id);
  const cont = await (await post('/api/slots/helpers', { session_id: 'api_task_b_0002_cont', n: 1 })).json();
  assert.deepEqual([cont.granted, cont.task_used], [false, 2], "the compressed session's call counts in task b's share");

  await post('/api/slots/helpers/start', { parent_session_id: 'api_task_a_0001', child_session_id: 'sub_a_child_1' });
  // A helper of the helper belongs to the same task.
  const nested = await (await post('/api/slots/helpers', { session_id: 'sub_a_child_1', n: 1 })).json();
  assert.equal(nested.task_used, 2, "counted in its task's share");
  assert.equal(nested.granted, false);

  // The agent's beat lists the helpers it has running; one it listed and no longer lists has ended.
  await post('/api/slots/helpers/beat', { live: ['sub_a_child_1'] });
  const beat = await (await post('/api/slots/helpers/beat', { live: [] })).json();
  assert.deepEqual([beat.helper_limit, beat.per_task], [4, 2]);
  assert.equal(tasks.slots.helperList().length, 0);
  const st = await (await get('/api/slots/status')).json();
  assert.deepEqual([st.helper_limit, st.helpers_per_task, st.limit], [4, 2, 6]);
  assert.equal((await get('/api/slots/status', null)).status, 401);
  // Which scheduled jobs are high priority, read as they stand now.
  assert.deepEqual(st.high_routines, []);
  const addType = db.prepare('INSERT INTO task_types (name, cron_job_id, priority) VALUES (?, ?, ?)');
  addType.run('Inbox', 'job-inbox', 'high');
  addType.run('Tidy', 'job-tidy', 'normal');
  addType.run('No job', null, 'high');
  assert.deepEqual((await (await get('/api/slots/status')).json()).high_routines, ['job-inbox']);
  db.prepare("UPDATE task_types SET priority = 'normal' WHERE cron_job_id = 'job-inbox'").run();
  assert.deepEqual((await (await get('/api/slots/status')).json()).high_routines, []);
  assert.deepEqual(await (await post('/api/slots/helpers/release', { grant: one.grant })).json(), { released: true });
});

test('the busiest task counts helpers attached to it as workers too, so the per-task line is right before the agent reports any', () => {
  const db = openDb(':memory:');
  writeLimit(db, 10);
  const slots = createSlots({ db, holders: () => [], helpers: () => 4, helperTasks: () => [{ taskId: 7, n: 3 }, { taskId: 8, n: 1 }], log: quiet });
  assert.equal(slots.status().helpersTopTask, 3);
  slots.helperAsk({ parent: 's', taskId: 8, n: 2 });
  slots.helperStart({ parent: 's', child: 'c1' });
  slots.helperStart({ parent: 's', child: 'c2' });
  slots.helperStart({ parent: 'other', child: 'c3', taskId: 8 });
  slots.helperStart({ parent: 'other', child: 'c4', taskId: 8 });
  assert.equal(slots.status().helpersTopTask, 4, 'task 8 has four reported by the agent');
});

test('after an app restart a helper the agent still lists takes its place back, under its parent\'s task', () => {
  const { slots } = line({ limit: 10, helpers: 5, perTask: 2 });
  slots.helperBeat({ live: ['c1', 'c2'], parents: { c1: 'task-session', c2: 'chat-session' }, taskOf: (p) => (p === 'task-session' ? 7 : null) });
  assert.equal(slots.helpersHeld(), 2);
  assert.deepEqual(slots.helperList().map((x) => [x.sessionId, x.taskId]), [['c1', 7], ['c2', null]]);
  assert.match(slots.helperAsk({ parent: 'task-session', taskId: 7, n: 2 }).why, /already running 1 of its 2/);
  slots.helperBeat({ live: ['c2'] });
  assert.equal(slots.helpersHeld(), 1, 'listed before and gone now: ended');
});
