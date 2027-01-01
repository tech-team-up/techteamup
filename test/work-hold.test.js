import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getTask, openDb, listTasks, statusCounts } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createTaskService, runInstructions } from '../src/tasks.js';
import { routineKey } from '../src/slots.js';
import { holdUntil, nextReset, workHold, saveHold } from '../src/workhold.js';
import { holdDialog, holdSwitch, taskRow, pauseForm } from '../src/views.js';
import { createAuth, setOwner } from '../src/auth.js';
import { cronJobState } from '../src/workers.js';
import { fakeAgent, quiet, seed, settling, tick, until } from './helpers.js';
import { importSeed } from '../src/db.js';

// Hold all work: the owner's one switch for everything the assistant does.

function service(db = null) {
  const d = db || openDb(':memory:');
  if (!db) importSeed(d, seed);
  const adapter = fakeAgent();
  adapter.stops = [];
  adapter.jobCalls = [];
  adapter.stopRun = async (id) => {
    adapter.stops.push(id);
    adapter.status[id] = { status: 'cancelled' };
    return { run_id: id, status: 'stopping' };
  };
  adapter.pauseJob = async (id) => adapter.jobCalls.push(['pause', id]);
  adapter.resumeJob = async (id) => adapter.jobCalls.push(['resume', id]);
  const raw = createTaskService({ db: d, adapter, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true });
  // Filed while on hold: its first run waits, so don't wait for it to settle.
  const fileHeld = raw.create;
  const tasks = settling(raw);
  tasks.fileHeld = fileHeld;
  // Held starts wait on the app's own (unref'd) timers; keep the test process alive meanwhile.
  const alive = setInterval(() => {}, 1000);
  const stop = tasks.stop;
  tasks.stop = () => {
    clearInterval(alive);
    return stop();
  };
  return { db: d, adapter, tasks };
}
const runsFor = (h, db, ref) => h.runs.filter((r) => r.sessionId === getTask(db, ref).session_id);
const end = (h, id, status = 'completed') => (h.status[id] = { status });

test('turning it on stops running work, holds every automatic start and leaves the owner\'s own pauses alone', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running now', brief: 'Do it' });
  await tasks.create({ brand: 'SC', title: 'Idle, waiting for Alex', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Paused by the owner', brief: 'b', start: false });
  tasks.pause('SC-3', { note: 'my own pause', via: 'owner' });
  const sc1 = getTask(db, 'SC-1');
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, 1, 'hermes_subagent', 'child_1', 'Research', '', 'running', ?, ?)").run(sc1.id, Date.now(), Date.now());
  assert.equal(adapter.runs.length, 1);
  const r = await tasks.holdOn({ note: 'test' });
  assert.equal(r.on, true);
  assert.deepEqual(r.stopped, ['SC-1']);
  // The running task is paused by the hold: its turn is cut and a stop-only turn stops its helper.
  await until(() => adapter.stops.includes('run_1'), 2000);
  await until(() => adapter.runs.length === 2, 3000);
  assert.match(adapter.runs[1].input, /STOP ALL WORK/);
  end(adapter, 'run_2');
  const note = JSON.parse(getTask(db, 'SC-1').paused_note);
  assert.equal(note.via, 'hold');
  assert.equal(note.hold, workHold(db).since);
  assert.equal(getTask(db, 'SC-1').hold_check_at, null, 'no week-on hold check card for the switch');
  // The owner's own pause keeps its own note.
  assert.equal(JSON.parse(getTask(db, 'SC-3').paused_note).via, 'owner');
  // A new task filed while it is on waits in the line, held; so does a routine note's turn.
  await tasks.fileHeld({ brand: 'SC', title: 'Filed by a chat', brief: 'Do this later' });
  await tick(80);
  assert.equal(runsFor(adapter, db, 'SC-4').length, 0);
  const place = tasks.slots.placeOf(getTask(db, 'SC-4').id);
  assert.equal(place.allHeld, true);
  assert.equal(tasks.publicTask(getTask(db, 'SC-4')).waiting_for_slot.on_hold, true);
  await tasks.note('SC-2', 'A routine found this', { source: 'Monitor routine' });
  await tick(80);
  assert.equal(runsFor(adapter, db, 'SC-2').length, 0);
  // Reviews and other background starts are refused at once.
  await assert.rejects(tasks.slots.acquire(getTask(db, 'SC-2'), { background: true }), /all work is on hold/);
  assert.equal(tasks.onHold(), true);
  const st = tasks.holdState();
  assert.equal(st.held_tasks, 3, 'includes idle and queued Working tasks covered by the global hold');
  assert.ok(st.waiting >= 2);
});

test('the owner can still deal with any one task: Resume, a message, Run now or an Ask; nothing else moves', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running', brief: 'Do it' });
  await tasks.create({ brand: 'SC', title: 'Running too', brief: 'Do it' });
  await tasks.holdOn({});
  await until(() => adapter.runs.length === 4, 3000); // two stop-only turns
  end(adapter, 'run_3');
  end(adapter, 'run_4');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id) && !tasks.activeRun(getTask(db, 'SC-2').id), 2000);
  // Resume one: it carries on now, told it was let through by hand; the other stays held.
  await tasks.resumeTask('SC-1', { via: 'owner' });
  await until(() => runsFor(adapter, db, 'SC-1').length === 3, 2000);
  const resumed = runsFor(adapter, db, 'SC-1')[2];
  assert.match(resumed.input, /let THIS task through by hand/);
  assert.match(resumed.input, /If your usual model is out, your fallback carries the turn/);
  assert.match(resumed.input, /All other work is still on hold/);
  assert.ok(getTask(db, 'SC-2').paused_at);
  // A message on an idle task lets it through too.
  await tasks.create({ brand: 'SC', title: 'Write to me', brief: 'b', start: false });
  await tasks.message('SC-3', 'Please do this now');
  await until(() => runsFor(adapter, db, 'SC-3').length === 1, 2000);
  // Run now on a task waiting in line.
  await tasks.fileHeld({ brand: 'SC', title: 'Queued', brief: 'Do it' });
  await tick(50);
  assert.equal(runsFor(adapter, db, 'SC-4').length, 0);
  tasks.runNow('SC-4');
  await until(() => runsFor(adapter, db, 'SC-4').length === 1, 2000);
  // A task filed from the owner's Ask box starts.
  db.prepare("INSERT INTO asks (id, text, started, status) VALUES ('ask1', 'do x', ?, 'running')").run(Date.now());
  await tasks.create({ brand: 'SC', title: 'From the Ask box', brief: 'Do x', ask: 'ask1' });
  await until(() => runsFor(adapter, db, 'SC-5').length === 1, 2000);
  // A Send later message arriving by itself does not let its task through.
  await tasks.create({ brand: 'SC', title: 'Later', brief: 'b', start: false });
  await tasks.message('SC-6', 'scheduled words', { byHand: false });
  await tick(80);
  assert.equal(runsFor(adapter, db, 'SC-6').length, 0);
  assert.deepEqual(tasks.holdState().let_through.sort(), ['SC-1', 'SC-3', 'SC-4', 'SC-5']);
});

test('turning it off carries on what it stopped, lets the line go, and never lifts the owner\'s pauses or delays', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running', brief: 'Do it' });
  await tasks.create({ brand: 'SC', title: 'Owner paused', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Owner delayed', brief: 'b', start: false });
  tasks.pause('SC-2', { via: 'owner', note: 'mine' });
  tasks.pause('SC-3', { via: 'owner', until: new Date(Date.now() + 86400_000).toISOString() });
  await tasks.holdOn({});
  await until(() => adapter.runs.length === 2, 3000);
  end(adapter, 'run_2');
  await until(() => !tasks.activeRun(getTask(db, 'SC-1').id), 2000);
  await tasks.fileHeld({ brand: 'SC', title: 'Waits in line', brief: 'Do it' });
  await tick(50);
  assert.equal(runsFor(adapter, db, 'SC-4').length, 0);
  const r = await tasks.holdOff({ via: 'owner' });
  assert.deepEqual(r.resumed, ['SC-1']);
  assert.equal(workHold(db), null);
  await until(() => runsFor(adapter, db, 'SC-1').length === 3, 2000);
  assert.match(runsFor(adapter, db, 'SC-1')[2].input, /Hold all work has ended \(switched off\)/);
  await until(() => runsFor(adapter, db, 'SC-4').length === 1, 2000);
  assert.equal(JSON.parse(getTask(db, 'SC-2').paused_note).via, 'owner');
  assert.ok(getTask(db, 'SC-3').paused_until);
  assert.equal(runsFor(adapter, db, 'SC-2').length + runsFor(adapter, db, 'SC-3').length, 0);
  assert.equal(JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'work_hold_last'").get().value).ended_by, 'owner');
});

test('an owner pause on a task the hold stopped makes it his: turning the hold off leaves it paused', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Running', brief: 'Do it' });
  await tasks.holdOn({});
  await until(() => adapter.runs.length === 2, 3000);
  end(adapter, 'run_2');
  tasks.pause('SC-1', { via: 'owner', note: 'actually keep this one held' });
  const r = await tasks.holdOff({});
  assert.deepEqual(r.resumed, []);
  assert.ok(getTask(db, 'SC-1').paused_at);
});

test('an end time releases it by itself, and the hold and its end time survive a restart', async (t) => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.work-hold-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ttu.db');
  const db0 = openDb(file);
  importSeed(db0, seed);
  let s = service(db0);
  await s.tasks.create({ brand: 'SC', title: 'Running', brief: 'Do it' });
  const at = Date.now();
  const until0 = new Date(at + 2 * 3600_000).toISOString();
  const r = await s.tasks.holdOn({ until: until0 });
  assert.equal(r.until, until0);
  await until(() => s.adapter.runs.length === 2, 3000);
  end(s.adapter, 'run_2');
  await tick(50);
  s.tasks.stop();
  db0.close();
  // The app restarts: the hold is still on, with its end time, and still holds new work.
  const db1 = openDb(file);
  t.after(() => db1.close());
  s = service(db1);
  t.after(() => s.tasks.stop());
  assert.equal(new Date(workHold(db1).until).toISOString(), until0);
  assert.equal(s.tasks.holding(getTask(db1, 'SC-1').id), true);
  assert.equal(await s.tasks.wakeHold(at + 3600_000), null, 'not before its time');
  const off = await s.tasks.wakeHold(at + 2 * 3600_000 + 1000);
  assert.equal(off.ended_by, 'timer');
  assert.deepEqual(off.resumed, ['SC-1']);
  await until(() => s.adapter.runs.some((x) => /its end time/.test(x.input)), 2000);
});

test('routine runs: held in the line, a running one is told to stop at its beat unless the owner let it through', async (t) => {
  const { tasks } = service();
  t.after(() => tasks.stop());
  const meta = (n) => ({ sessionId: `cron_job${n}_20261120_1500`, jobId: `job${n}`, typeId: null, title: `Routine ${n}`, href: '/routines', priority: 'normal' });
  const running = tasks.slots.routineAsk(meta(1));
  assert.equal(await running.wait, true);
  assert.deepEqual(tasks.slots.routineBeat(meta(1)), { admitted: true });
  await tasks.holdOn({});
  assert.deepEqual(tasks.slots.routineBeat(meta(1)), { admitted: true, stop: true });
  // A new routine run waits, held.
  const waiting = tasks.slots.routineAsk(meta(2));
  assert.equal(waiting.admitted, false);
  await tick(30);
  assert.equal(tasks.slots.placeOf(routineKey(meta(2).sessionId)).allHeld, true);
  // Run now lets that one through for good.
  tasks.letRoutineThrough(meta(2).sessionId);
  tasks.slots.runNow(routineKey(meta(2).sessionId));
  assert.equal(await waiting.wait, true);
  assert.deepEqual(tasks.slots.routineBeat(meta(2)), { admitted: true });
  // A third waits until the hold is off.
  tasks.slots.routineEnd(meta(1).sessionId);
  const third = tasks.slots.routineAsk(meta(3));
  await tick(30);
  assert.equal(tasks.slots.routineHeld(third.key), false);
  await tasks.holdOff({});
  assert.equal(await third.wait, true);
  assert.deepEqual(tasks.slots.routineBeat(meta(3)), { admitted: true });
});

test('the old Claude usage hold marker becomes this hold, open-ended, so nothing it held is let go', async () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const since = Date.now() - 3600_000;
  db.prepare("INSERT INTO meta (key, value) VALUES ('claude_usage_hold', ?)").run(JSON.stringify({ since }));
  const tasks = createTaskService({ db, adapter: fakeAgent(), baseUrl: 'https://app.test', log: quiet, slotsOn: true });
  try {
    assert.equal(workHold(db).since, since);
    assert.equal(workHold(db).until, null);
    assert.equal(db.prepare("SELECT 1 FROM meta WHERE key = 'claude_usage_hold'").get(), undefined);
  } finally {
    tasks.stop();
  }
});

test('end times: picker values read as UK time, past or far-off ones refused; the suggestion is the next Claude reset', () => {
  const now = Date.parse('2026-11-20T14:00:00Z');
  assert.equal(holdUntil('', now), null);
  assert.equal(holdUntil('2026-11-20T17:00', now), Date.parse('2026-11-20T17:00:00Z'));
  assert.throws(() => holdUntil('2026-11-20T13:00', now), /has passed/);
  assert.throws(() => holdUntil('2027-02-01T09:00', now), /more than a month/);
  const u = { accounts: [
    { account: 'a', claude: true, state: 'limit reached', until: '2026-11-21T04:59:59Z' },
    { account: 'b', claude: true, state: 'limit reached', until: '2026-11-20T16:59:59Z' },
    { account: 'c', claude: true, state: null, until: null },
    { account: 'Codex', claude: false, state: 'limit reached', until: '2026-11-20T15:00:00Z' },
  ] };
  assert.equal(nextReset(u, now), Date.parse('2026-11-20T16:59:59Z'));
  assert.equal(nextReset({ accounts: [{ claude: true, state: null }] }, now), null);
  assert.equal(nextReset(null, now), null);
});

test('the sidebar switch and its dialog say what will happen, offer the reset, and show the hold while on', () => {
  const now = Date.parse('2026-11-20T14:00:00Z');
  const off = holdSwitch({ on: false }, now);
  assert.match(off, /data-hold-open/);
  assert.match(off, />Hold all work</);
  const dlg = holdDialog({ on: false, suggest: Date.parse('2026-11-20T17:00:00Z') }, now);
  assert.match(dlg, /Everything running stops now, and nothing starts by itself until you turn this off\. You can still resume any held task yourself\./);
  assert.match(dlg, /type="datetime-local" name="until"/);
  assert.match(dlg, /data-hold-suggest="2026-11-20T17:00">Next Claude reset, today 17:00</);
  assert.doesNotMatch(holdDialog({ on: false, suggest: null }, now), /data-hold-suggest/);
  const on = holdSwitch({ on: true, until: '2026-11-20T17:00:00Z' }, now);
  assert.match(on, /is-on/);
  assert.match(on, /All work on hold.*until today 17:00/);
  assert.doesNotMatch(holdSwitch({ on: true, until: null }, now), /hold-u/);
  assert.match(holdDialog({ on: true }, now), /Turn off the hold\?.*name="hold" value="off"/);
});

test('the run instructions of a let-through task follow the routing strategy; others say nothing', () => {
  const hold = { since: 1000, until: null, note: '', by: 'owner', routines: [] };
  const task = { ref: 'SC-1', title: 'x', tags: [], owner_resumed_at: 2000, status: 'working' };
  assert.match(runInstructions(task, 'https://app.test', { hold }), /do not pause it, wait for the hold to end, wait for a particular model/);
  assert.doesNotMatch(runInstructions({ ...task, owner_resumed_at: 500 }, 'https://app.test', { hold }), /let THIS task through/);
  assert.doesNotMatch(runInstructions(task, 'https://app.test', { hold: null }), /let THIS task through/);
});

test('HTTP and MCP: the page switch and the work_hold tool drive the same hold', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.com', 'a-long-test-password');
  const app = createApp({ db, adapter, tasks, auth: createAuth({ db, log: quiet, bearer: 'secret' }), mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: 'email=owner%40example.com&password=a-long-test-password' });
  const A = { Origin: base, Cookie: login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
  const page = await (await fetch(`${base}/`, { headers: A })).text();
  assert.match(page, /class="nav-item hold-btn"/);
  assert.match(page, /<dialog class="hold-dlg"/);
  const post = (body) => fetch(`${base}/hold`, { method: 'POST', headers: { ...A, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  const bad = await post({ hold: 'on', until: '2020-01-01T09:00' });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /has passed/);
  assert.equal(workHold(db), null, 'a refused end time turns nothing on');
  const on = await (await post({ hold: 'on' })).json();
  assert.equal(on.on, true);
  assert.match(on.parts.side, /is-on/);
  assert.match((await (await fetch(`${base}/api/hold`, { headers: A })).json()).parts.dlg, /Turn off the hold/);
  assert.equal((await fetch(`${base}/api/hold`)).status === 200 && (await fetch(`${base}/hold`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{"hold":"off"}' })).status === 200, false, 'not without signing in');
  assert.equal(workHold(db) != null, true);
  const mcp = async (name, args) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const text = await r.text();
    const body = text.startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').find((l) => l.startsWith('data:')).slice(5));
    return JSON.parse(body.result.content[0].text);
  };
  assert.equal((await mcp('work_hold', {})).on, true);
  const off = await mcp('work_hold', { hold: false });
  assert.equal(off.on, false);
  assert.equal(workHold(db), null);
  const again = await mcp('work_hold', { hold: true, until: new Date(Date.now() + 3600_000).toISOString(), note: 'until Claude is back' });
  assert.equal(again.on, true);
  assert.equal(again.note, 'until Claude is back');
  assert.equal((await (await post({ hold: 'off' })).json()).on, false);
});


test('global hold reconciles idle and queued Working rows without changing workflow or pending work', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Idle working', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Review ready', brief: 'b', start: false });
  db.prepare("UPDATE tasks SET status='review' WHERE ref='SC-2'").run();
  await tasks.holdOn({});
  await tasks.fileHeld({ brand: 'SC', title: 'Queued working', brief: 'b' });
  await tick(50);
  assert.equal(statusCounts(db).working, 0);
  assert.equal(statusCounts(db).held, 2);
  assert.equal(statusCounts(db).review, 1, 'owner decisions stay visible');
  assert.equal(listTasks(db, { status: 'working', snoozed: false }).length, 0);
  assert.deepEqual(listTasks(db, { snoozed: true }).map(x => x.ref).sort(), ['SC-1','SC-3']);
  const idle = getTask(db, 'SC-1');
  assert.equal(idle.status, 'working');
  assert.equal(idle.paused_at, null, 'overlay is not a new task pause');
  assert.ok(idle.global_held_since);
  const pub = tasks.publicTask(idle);
  assert.equal(pub.status_label, 'On hold');
  assert.equal(pub.on_hold, true);
  assert.match(taskRow(idle, {now: 'old step'}), /On hold/);
  assert.doesNotMatch(taskRow(idle, {now: 'old step'}), /Now: old step|Working now/);
  assert.match(pauseForm(idle), /On hold/);
  assert.match(pauseForm(idle), /Resume this task/);
  tasks.runNow('SC-3');
  await until(() => runsFor(adapter, db, 'SC-3').length === 1, 2000);
  assert.equal(statusCounts(db).working, 1);
  assert.equal(getTask(db, 'SC-3').global_held_since, null);
  assert.equal(tasks.publicTask(getTask(db, 'SC-3')).on_hold, false);
  assert.ok(workHold(db));
  assert.equal(runsFor(adapter, db, 'SC-1').length, 0);
  await tasks.holdOff({});
  assert.equal(getTask(db, 'SC-1').global_held_since, null);
  assert.equal(runsFor(adapter, db, 'SC-1').length, 0, 'releasing overlay never starts idle tasks');
});

test('hold stops a live turn even when its task is Done, without reopening or resuming it', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Done but turn still alive', brief: 'b' });
  db.prepare("UPDATE tasks SET status='done' WHERE ref='SC-1'").run();
  await tasks.holdOn({});
  await until(() => adapter.stops.includes('run_1'), 2000);
  await until(() => !tasks.activeRun(getTask(db,'SC-1').id), 2000);
  assert.equal(getTask(db,'SC-1').status, 'done');
  assert.equal(getTask(db,'SC-1').paused_at, null);
  await tasks.holdOff({});
  assert.equal(runsFor(adapter,db,'SC-1').length, 1);
});

test('an existing hold reconciles leaked Done turns on its safety pass, but never cuts manual exceptions', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Leak after hold', brief: 'b' });
  await tasks.create({ brand: 'SC', title: 'Manual exception', brief: 'b' });
  db.prepare("UPDATE tasks SET status='done' WHERE ref='SC-1'").run();
  saveHold(db, { since: Date.now(), until: null, routines: [] });
  db.prepare("UPDATE tasks SET owner_resumed_at=? WHERE ref='SC-2'").run(workHold(db).since);
  await tasks.wakeHold();
  assert.ok(adapter.stops.includes('run_1'));
  assert.ok(!adapter.stops.includes('run_2'));
  assert.ok(workHold(db));
});


test('Resume on the global overlay starts just that idle task and keeps all other work held', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Resume me', brief: 'Do this exact work', start: false });
  await tasks.create({ brand: 'SC', title: 'Leave held', brief: 'b', start: false });
  await tasks.holdOn({});
  await tasks.resumeTask('SC-1', {via:'owner'});
  await until(() => runsFor(adapter, db, 'SC-1').length === 1, 2000);
  assert.equal(runsFor(adapter, db, 'SC-1')[0].input, 'Do this exact work');
  assert.equal(runsFor(adapter, db, 'SC-2').length, 0);
  assert.ok(getTask(db,'SC-2').global_held_since);
  assert.deepEqual(tasks.holdState().let_through, ['SC-1']);
  assert.ok(workHold(db));
});

test('Done with an attached process gets stop-only cleanup and never restarts on hold release', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.create({ brand:'SC', title:'Done with detached work', brief:'b', start:false });
  const x = getTask(db,'SC-1');
  db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(x.id);
  db.prepare("INSERT INTO workers (task_id,n,kind,source_id,title,brief,status,started_at,created_at) VALUES (?,1,'process','12345','Detached child','','running',?,?)").run(x.id,Date.now(),Date.now());
  await tasks.holdOn({});
  await until(() => adapter.runs.length === 1, 2000);
  assert.match(adapter.runs[0].input,/STOP ALL WORK/);
  assert.match(adapter.runs[0].input,/PID 12345/);
  db.prepare("UPDATE workers SET status='cancelled' WHERE task_id=?").run(x.id);
  end(adapter, 'run_1');
  await until(() => !tasks.activeRun(x.id), 2000);
  await tasks.holdOff({});
  assert.equal(getTask(db,'SC-1').status,'done');
  assert.equal(getTask(db,'SC-1').paused_at,null);
  assert.equal(adapter.runs.length,1);
});


test('the real Runs and limits page counts admitted work, not a held scheduler process waiting for its slot', async (t) => {
  const { db, adapter, tasks } = service();
  t.after(() => tasks.stop());
  await tasks.holdOn({});
  db.prepare("INSERT INTO task_types (id,name,cron_job_id,agent) VALUES (42,'Held routine','job-held','main')").run();
  const req = tasks.slots.routineAsk({sessionId:'cron_job-held_20261120_1600', jobId:'job-held', typeId:42, title:'Held routine', href:'/type/42', priority:'normal'});
  assert.equal(req.admitted,false);
  db.prepare("INSERT INTO runs (session_id,agent,source,job_id,started_at,owner_kind,owner_id,owner_key,state) VALUES ('local-waiting','main','cron','job-held',?,'routine',42,'routine:42','running')").run(Date.now()/1000);
  const app = createApp({ db,adapter,tasks,log:quiet });
  const server = await new Promise(r => {const x=app.listen(0,'127.0.0.1',()=>r(x));});
  t.after(() => {server.closeAllConnections();server.close();});
  const html = await (await fetch(`http://127.0.0.1:${server.address().port}/runs`)).text();
  assert.match(html, /Held routine/);
  assert.match(html, /held: all work is on hold/);
  assert.match(html, /Nothing is running right now/);
  assert.doesNotMatch(html, /class="row run-live"/);
});


test('attached routine workers waiting at admission are scheduled, not Running', (t) => {
  const { db, tasks } = service();
  t.after(() => tasks.stop());
  db.prepare("INSERT INTO task_types (id,name,cron_job_id,enabled) VALUES (42,'Held routine','held-job',1)").run();
  assert.equal(cronJobState(db,'held-job',Date.now(),true).state,'scheduled');
});
