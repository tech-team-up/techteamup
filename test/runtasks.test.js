// Routine runs as tasks, routine chats, and a task's routine on its row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, quiet, until } from './helpers.js';
import { routineHref } from '../src/links.js';
import { createApp } from '../src/server.js';
import { getTask, listTasks } from '../src/db.js';
import { syncRunTasks, routineRunTasks, runWhen } from '../src/runtasks.js';
import { dueReason } from '../src/stale.js';
import { createRunSync } from '../src/runs.js';

const NOW = Date.now() / 1000;

async function fixture(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES ('Inbox sweep', 'aaa111bbb222', 1, 'every 15m')").run();
  const routineId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'aaa111bbb222'").get().id;
  // The routine is tagged Systems + a type of work, in a project: its runs carry the same.
  const sys = db.prepare("SELECT t.id, t.brand_id FROM tags t WHERE t.kind = 'brand' ORDER BY t.id LIMIT 1").get();
  db.prepare('INSERT INTO type_tags (type_id, tag_id, pos) VALUES (?, ?, 0)').run(routineId, sys.id);
  const work = db.prepare("SELECT id FROM tags WHERE kind = 'work' ORDER BY id LIMIT 1").get();
  if (work) db.prepare('INSERT INTO type_tags (type_id, tag_id, pos) VALUES (?, ?, 1)').run(routineId, work.id);
  const run = (sid, o = {}) => db.prepare(`INSERT INTO runs (session_id, agent, source, title, root_id, job_id, started_at, ended_at, last_active, msgs, state, cost, tokens)
    VALUES (?, ?, 'cron', '', ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(sid, o.agent || 'main', sid, o.job || 'aaa111bbb222', o.started ?? NOW - 600, o.ended ?? null, o.active ?? NOW - 30, o.msgs ?? 6, o.state ?? 'completed', o.cost ?? 0.5);
  const outcome = (o) => db.prepare('INSERT INTO routine_outcomes (job_key, agent, at, kind, status, response, trigger, error, prompt_chars, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)')
    .run(o.job || 'aaa111bbb222', o.agent || 'main', o.at, o.kind, o.status || '', o.response || '', o.trigger || '', o.error || '', o.session || null);
  return { ...ctx, routineId, brandId: sys.brand_id, run, outcome };
}

async function serve(t, ctx) {
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'x', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('every routine run that woke the agent becomes a task; quick checks that found nothing do not', async (t) => {
  const { db, routineId, brandId, run, outcome } = await fixture(t);
  run('local-a', { started: NOW - 900, ended: NOW - 850 });
  outcome({ at: NOW - 850, kind: 'reported', response: 'Two new enquiries answered.\nMore detail.', trigger: '2 new emails', session: 'local-a' });
  run('local-b', { started: NOW - 600, ended: NOW - 590, msgs: 0 });
  outcome({ at: NOW - 590, kind: 'skipped', status: 'no_change', session: 'local-b' });
  run('local-c', { started: NOW - 300, ended: NOW - 280 });
  outcome({ at: NOW - 280, kind: 'quiet', response: '[SILENT]', session: 'local-c' });
  outcome({ at: NOW - 200, kind: 'failed', error: 'exit 1: token expired\ntrace' });
  assert.equal(syncRunTasks(db, { nowSec: NOW }), 3);
  assert.equal(syncRunTasks(db, { nowSec: NOW }), 0, 'a second sync changes nothing');
  const runs = routineRunTasks(db, routineId);
  assert.deepEqual(runs.map((r) => r.run_kind), ['failed', 'quiet', 'reported']);
  assert.ok(runs.every((r) => /^RUN-\d+$/.test(r.ref)), 'runs have their own refs, not a brand\'s task numbers');
  const reported = getTask(db, runs[2].ref);
  assert.equal(reported.status, 'done');
  assert.equal(reported.summary, 'Two new enquiries answered.');
  assert.match(reported.result, /More detail/);
  assert.equal(reported.task_type_id, routineId);
  assert.equal(reported.brand_id, brandId);
  assert.ok(reported.project, 'filed in a project');
  assert.match(reported.title, /^Inbox sweep · /);
  assert.equal(runs[2].run_trigger, '2 new emails');
  assert.equal(runs[2].run_cost, 0.5, 'what the run used');
  assert.ok(reported.updated_at > (reported.seen_at || 0), 'a fresh report arrives unread');
  const quietTask = getTask(db, runs[1].ref);
  assert.equal(quietTask.summary, 'Nothing to report');
  assert.ok(quietTask.seen_at >= quietTask.updated_at, 'nothing to report arrives read');
  assert.equal(getTask(db, runs[0].ref).summary, 'Failed: exit 1: token expired');
  // They are tasks: in the Inbox's Done list, but left out of the assistant's task_list unless asked.
  assert.equal(listTasks(db, { status: 'done' }).length, 3);
  assert.equal(listTasks(db, { runs: false }).length, 0);
  assert.equal(listTasks(db, { runs: true }).length, 3);
});

test('a run going now is a Working task until its outcome arrives, then Done; no review touches it', async (t) => {
  const { db, routineId, run, outcome } = await fixture(t);
  run('local-live', { started: NOW - 200, state: 'running', msgs: 3 });
  run('local-check', { started: NOW - 20, state: 'running', msgs: 0 });
  syncRunTasks(db, { nowSec: NOW });
  let runs = routineRunTasks(db, routineId);
  assert.equal(runs.length, 1, 'a quick check still deciding is not a task yet');
  const live = getTask(db, runs[0].ref);
  assert.equal(live.status, 'working');
  assert.match(live.summary, /^Running since \d\d:\d\d$/);
  assert.equal(dueReason(db, live, { now: Date.now() + 10 * 3600_000 }), null, 'the app keeps it current; reviews leave it alone');
  db.prepare("UPDATE runs SET state = 'completed', ended_at = ? WHERE session_id = 'local-live'").run(NOW - 10);
  outcome({ at: NOW - 10, kind: 'reported', response: 'Filed 3 receipts.', session: 'local-live' });
  syncRunTasks(db, { nowSec: NOW });
  runs = routineRunTasks(db, routineId);
  assert.equal(runs.length, 1, 'the same task, finished');
  const done = getTask(db, runs[0].ref);
  assert.equal(done.status, 'done');
  assert.equal(done.summary, 'Filed 3 receipts.');
});

// With every slot taken a due run waits in line, for hours on a busy day: no message, no activity. It
// was made a Working task after 90 seconds and closed as finished a minute later, so it read Done all
// the while it waited and worked.
test('a run waiting in line for a slot is no task until its work begins, then Working until it ends', async (t) => {
  const { db, routineId, run, outcome } = await fixture(t);
  run('local-line', { started: NOW - 4 * 3600, state: 'running', msgs: 0 });
  db.prepare("UPDATE runs SET last_active = NULL WHERE session_id = 'local-line'").run();
  syncRunTasks(db, { nowSec: NOW });
  syncRunTasks(db, { nowSec: NOW + 60 });
  assert.equal(routineRunTasks(db, routineId).length, 0, 'still in line: not a task, and never Done');
  db.prepare("UPDATE runs SET msgs = 1, began_at = ? WHERE session_id = 'local-line'").run(NOW + 100);
  syncRunTasks(db, { nowSec: NOW + 120 });
  syncRunTasks(db, { nowSec: NOW + 180 });
  const task = getTask(db, routineRunTasks(db, routineId)[0].ref);
  assert.equal(task.status, 'working', 'at work, with no activity time on record yet');
  assert.equal(task.summary, `Running since ${runWhen(NOW + 100).slice(-5)}`, 'from when its work began');
  outcome({ at: NOW + 600, kind: 'quiet', response: '[SILENT]', session: 'local-line' });
  syncRunTasks(db, { nowSec: NOW + 660 });
  assert.equal(getTask(db, task.ref).status, 'done');
});

test('a run closed as finished too soon is Working again while the scheduler has it running and it is active', async (t) => {
  const { db, routineId, run } = await fixture(t);
  run('local-back', { started: NOW - 7200, active: NOW - 30, state: 'running', msgs: 9 });
  syncRunTasks(db, { nowSec: NOW });
  const { ref } = routineRunTasks(db, routineId)[0];
  const id = getTask(db, ref).id;
  db.prepare("UPDATE tasks SET status = 'done', run_kind = 'done', summary = 'Finished' WHERE id = ?").run(id);
  syncRunTasks(db, { nowSec: NOW + 60 });
  assert.equal(getTask(db, ref).status, 'working');
  assert.match(getTask(db, ref).summary, /^Running since/);
  assert.equal(db.prepare('SELECT kind FROM spells WHERE task_id = ? AND ended_at IS NULL').get(id).kind, 'routine', 'timed as a routine run');
  // Quiet for hours: closed, and it stays closed.
  syncRunTasks(db, { nowSec: NOW + 4 * 3600 });
  assert.equal(getTask(db, ref).status, 'done');
  syncRunTasks(db, { nowSec: NOW + 4 * 3600 + 60 });
  assert.equal(getTask(db, ref).status, 'done');
});

test('a run that woke the agent but has no outcome on record still becomes a task once it has ended', async (t) => {
  const { db, routineId, run } = await fixture(t);
  run('local-old', { started: NOW - 3600, ended: NOW - 3500, msgs: 8 });
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, final_text, checked) VALUES ('local-old', 'aaa111bbb222', ?, ?, 'Sent 2 replies.', 1)").run(NOW - 3600, NOW - 3500);
  syncRunTasks(db, { nowSec: NOW });
  const [r] = routineRunTasks(db, routineId);
  assert.equal(r.run_kind, 'reported');
  assert.equal(r.summary, 'Sent 2 replies.');
});

test("an outcome that names no session is matched to its run: one task per run, with the run's steps", async (t) => {
  const { db, routineId, run, outcome } = await fixture(t);
  run('local-n', { started: NOW - 2400, ended: NOW - 1900, msgs: 9 });
  outcome({ at: NOW - 1860, kind: 'reported', response: 'Reviewed 2 drafts.' });
  syncRunTasks(db, { nowSec: NOW });
  syncRunTasks(db, { nowSec: NOW });
  const runs = routineRunTasks(db, routineId);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].run_session, 'local-n');
  assert.equal(runs[0].summary, 'Reviewed 2 drafts.');
});

test('the run sync makes the run tasks as it reads', async (t) => {
  const { db, routineId } = await fixture(t);
  const read = async (cmd) => {
    if (cmd === 'outcomes') return { outcomes: [{ agent: 'main', job: 'aaa111bbb222', at: NOW - 100, mode: 'agent', response: 'Done the thing.', session: 'local-x', exec_status: 'completed' }] };
    if (cmd === 'prices') return { prices: {} };
    if (cmd === 'jobs') return { now: NOW, agents: {} };
    return { now: NOW, agents: { main: { ok: true } }, sessions: [{ id: 'local-x', agent: 'main', source: 'cron', title: '', root: 'local-x', job: 'aaa111bbb222', started: NOW - 160, began: NOW - 130, ended: NOW - 100, active: NOW - 100, msgs: 5, state: 'completed', usage: [] }] };
  };
  let seen = null;
  const sync = createRunSync({ db, read, log: quiet, onChange: (jobs, r) => (seen = r) });
  await sync.syncAll();
  assert.equal(seen.runTasks, 1);
  assert.equal(db.prepare("SELECT began_at FROM cron_runs WHERE session_id = 'local-x'").get().began_at, NOW - 130, 'when its work began is kept');
  assert.equal(routineRunTasks(db, routineId)[0].summary, 'Done the thing.');
});

test('the first time runs come with when they began, the last week is read once more', async (t) => {
  const { db } = await fixture(t);
  const asked = [];
  const read = async (cmd, since) => {
    if (cmd !== 'runs') return cmd === 'outcomes' ? { outcomes: [] } : cmd === 'prices' ? { prices: {} } : { now: NOW, agents: {} };
    asked.push(since);
    return { now: NOW, agents: { main: { ok: true } }, sessions: [{ id: 'local-x', agent: 'main', source: 'cron', title: '', root: 'local-x', job: 'aaa111bbb222', started: NOW - 160, began: NOW - 130, active: NOW - 100, msgs: 5, state: 'completed', usage: [] }] };
  };
  const sync = createRunSync({ db, read, log: quiet });
  for (let i = 0; i < 3; i++) await sync.syncRuns();
  assert.ok(Math.abs(NOW - asked[1] - 7 * 86400) < 600, 'then from a week back');
  assert.ok(NOW - asked[2] < 600, 'and from then on only what is new');
});

test('inbox rows show the routine a task belongs to, and the mark opens the routine', async (t) => {
  const ctx = await fixture(t);
  const rh = routineHref(ctx.db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?').get(ctx.routineId));
  ctx.run('local-a', { started: NOW - 900, ended: NOW - 850 });
  ctx.outcome({ at: NOW - 850, kind: 'reported', response: 'Two new enquiries answered.', session: 'local-a' });
  syncRunTasks(ctx.db, { nowSec: NOW });
  const base = await serve(t, ctx);
  const html = await (await fetch(`${base}/?tab=done`)).text();
  const row = html.slice(html.indexOf('id="panel-done"'));
  assert.match(row, new RegExp(`<span class="row-routine" data-href="${rh}" role="link" tabindex="0" title="Part of the routine Inbox sweep: open it">.*?<span>Routine run</span></span>`));
  // A task filed under a routine (not one of its runs) names the routine.
  await ctx.tasks.create({ brand: 'SYS', title: 'Fix the sweep script', brief: 'b', task_type: 'Inbox sweep', start: false });
  const working = await (await fetch(`${base}/?tab=working`)).text();
  assert.match(working, new RegExp(`data-href="${rh}"[^>]*>.*?<span>Inbox sweep</span></span>`));
  assert.doesNotMatch(row.slice(0, row.indexOf('</section>')), /<a [^>]*class="row-routine/, 'no link inside a link');
});

test('the routine page lists its runs as tasks, counts quick checks, and holds the routine chat', async (t) => {
  const ctx = await fixture(t);
  const { db, routineId, run, outcome } = ctx;
  const rh = routineHref(db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?').get(routineId));
  run('local-a', { started: NOW - 900, ended: NOW - 850 });
  outcome({ at: NOW - 850, kind: 'reported', response: 'Two new enquiries answered.', trigger: '2 new emails', session: 'local-a' });
  outcome({ at: NOW - 590, kind: 'skipped', status: 'no_change' });
  outcome({ at: NOW - 290, kind: 'skipped', status: 'no_change' });
  syncRunTasks(db, { nowSec: NOW });
  const ref = routineRunTasks(db, routineId)[0].ref;
  const base = await serve(t, ctx);
  const page = await (await fetch(`${base}${rh}`)).text();
  assert.match(page, /<body class="p-overview p-own">/, 'a list column with the chat beside it');
  assert.match(page, new RegExp(`<a class="row run-reported[^"]*" href="/t/${ref}" data-task="${ref}">`), 'each run opens as its task');
  assert.match(page, /Two new enquiries answered\./);
  assert.match(page, /Woke for: 2 new emails/);
  assert.match(page, /2 quick checks found nothing new \(no model use\)/);
  assert.match(page, new RegExp(`href="${rh}/chat"`));
  const chat = getTask(db, `RCHAT-${routineId}`);
  assert.equal(chat.status, 'chat');
  assert.equal(chat.task_type_id, routineId);
  assert.match(page, /data-task-root/, 'its chat is open beside the column');
  assert.equal(listTasks(db, {}).some((x) => x.ref === chat.ref), false, 'a chat is not a task');
  // The phone opens the chat on its own page; the live refresh renders the column.
  const chatPage = await (await fetch(`${base}${rh}/chat`)).text();
  assert.match(chatPage, /<body class="p-task p-own">/);
  assert.match(chatPage, /Chat: Inbox sweep/);
  const live = await (await fetch(`${base}/live-list?path=${encodeURIComponent(rh)}`)).json();
  assert.match(live.list, /Two new enquiries answered\./);
  // /t/RCHAT-n goes to the routine's chat.
  const r = await fetch(`${base}/t/${chat.ref}`, { redirect: 'manual' });
  assert.equal(r.headers.get('location'), `${rh}/chat`);
  // A message in it runs with the routine chat's instructions.
  await ctx.tasks.message(chat.ref, 'Is this worth what it costs?', { via: 'app' });
  await new Promise((res) => setTimeout(res, 50));
  const sent = ctx.adapter.runs.at(-1);
  assert.equal(sent.sessionId, chat.session_id);
  assert.match(sent.instructions, /You are in the chat for the routine "Inbox sweep"/);
  assert.match(sent.instructions, /your scheduled job aaa111bbb222/);
  assert.throws(() => ctx.tasks.update(chat.ref, { status: 'review', summary: 'x' }), /the chat for the routine "Inbox sweep"/);
});

test('a run opens as a task with its steps; replying carries the run on in a fork of its own session', async (t) => {
  const ctx = await fixture(t);
  const { db, routineId, run, outcome, adapter } = ctx;
  const rh = routineHref(db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?').get(routineId));
  run('local-a', { started: NOW - 900, ended: NOW - 850 });
  outcome({ at: NOW - 850, kind: 'reported', response: 'Two new enquiries answered.', session: 'local-a' });
  syncRunTasks(db, { nowSec: NOW });
  const ref = routineRunTasks(db, routineId)[0].ref;
  adapter.messagesBySession['local-a'] = [
    { role: 'user', content: 'Check the inbox and answer new enquiries.', timestamp: NOW - 900 },
    { role: 'assistant', content: 'Two new enquiries answered.', timestamp: NOW - 850 },
  ];
  const forks = [];
  adapter.forkSession = async (src, { id, title }) => {
    forks.push({ src, id, title });
    adapter.messagesBySession[id] = [...adapter.messagesBySession[src]];
    return id;
  };
  const base = await serve(t, ctx);
  const page = await (await fetch(`${base}/t/${ref}`)).text();
  assert.match(page, /Job instructions/, 'the job prompt is shown as its instructions, not as the owner');
  assert.match(page, /Two new enquiries answered\./);
  assert.match(page, new RegExp(`class="type-link" href="${rh}"`), 'the header goes to its routine');
  assert.match(page, /class="composer/, 'it can be discussed');
  await ctx.tasks.message(ref, 'Why did it answer the second one?', { via: 'app' });
  await new Promise((res) => setTimeout(res, 50));
  const task = getTask(db, ref);
  assert.equal(forks.length, 1);
  assert.equal(forks[0].src, 'local-a');
  assert.equal(forks[0].id, task.session_id);
  assert.equal(task.status, 'working');
  const sent = adapter.runs.at(-1);
  assert.equal(sent.sessionId, task.session_id);
  assert.match(sent.instructions, /This task is one run of the routine "Inbox sweep" \(your scheduled job aaa111bbb222\)/);
  // From now on it is the owner's task: the scheduler's record no longer changes it, and reviews apply.
  syncRunTasks(db, { nowSec: NOW });
  assert.equal(getTask(db, ref).status, 'working');
});

test("a routine's note that needs something done carries a finished run on in a copy of its own conversation", async (t) => {
  const ctx = await fixture(t);
  const { db, routineId, run, outcome, adapter } = ctx;
  run('local-b', { started: NOW - 900, ended: NOW - 850, state: 'failed' });
  outcome({ at: NOW - 850, kind: 'failed', error: 'RuntimeError: agent reported failure', session: 'local-b' });
  syncRunTasks(db, { nowSec: NOW });
  const ref = routineRunTasks(db, routineId)[0].ref;
  const forks = [];
  adapter.forkSession = async (src, { id }) => {
    forks.push([src, id]);
    return id;
  };
  const before = adapter.runs.length;
  await ctx.tasks.note(ref, 'It was cut off part-way: finish the rest.', { source: 'Error review', act: true });
  await until(() => adapter.runs.length > before);
  const { session_id: sid } = getTask(db, ref);
  assert.deepEqual(forks, [['local-b', sid]]);
  assert.equal(adapter.runs.at(-1).sessionId, sid);
  assert.match(adapter.runs.at(-1).input, /finish the rest/);
});

test("another agent's run opens as a task with what it reported; replying starts a fresh session", async (t) => {
  const ctx = await fixture(t);
  const { db, adapter } = ctx;
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule, agent) VALUES ('Cole check', 'cole:feed00000001', 1, 'every 15m', 'cole')").run();
  const codyId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'cole:feed00000001'").get().id;
  ctx.outcome({ job: 'cole:feed00000001', agent: 'cole', at: NOW - 100, kind: 'reported', response: 'Synced 4 logins.', session: 'local-cole' });
  syncRunTasks(db, { nowSec: NOW });
  const ref = routineRunTasks(db, codyId)[0].ref;
  adapter.forkSession = async () => assert.fail('another agent\'s run is not forked');
  const base = await serve(t, ctx);
  const page = await (await fetch(`${base}/t/${ref}`)).text();
  assert.match(page, /Cole keeps the steps of its own runs/);
  assert.match(page, /Synced 4 logins\./);
  await ctx.tasks.message(ref, 'Is this still needed?', { via: 'app' });
  await new Promise((res) => setTimeout(res, 50));
  const task = getTask(db, ref);
  assert.ok(adapter.sessions.some((s) => s.id === task.session_id), 'a fresh session');
  assert.match(adapter.runs.at(-1).instructions, /Cole's scheduled job feed00000001/);
});

// The run-task sync read every outcome since run tasks began (6,000 and growing) every
// minute, with a lookup or two for each, and held the server's only thread for up to 1.2 s.
// It reads only outcomes it has not turned into tasks yet; a rewritten outcome and a routine made
// later are still picked up, with the same tasks as before.
function countOutcomeReads(db) {
  const prep = db.prepare.bind(db);
  const seen = { rows: 0 };
  db.prepare = (sql) => {
    const st = prep(sql);
    if (!/FROM routine_outcomes\b.*ORDER BY at/s.test(sql) || st.__counted) return st;
    st.__counted = true;
    const all = st.all.bind(st);
    st.all = (...a) => {
      const r = all(...a);
      seen.rows += r.length;
      return r;
    };
    return st;
  };
  return seen;
}

test('the run-task sync reads only outcomes not yet turned into tasks; a rewritten one is read again', async (t) => {
  const { db, routineId, outcome } = await fixture(t);
  for (let i = 0; i < 30; i++) outcome({ at: NOW - 3000 + i * 60, kind: 'reported', response: `Run ${i} done.` });
  const reads = countOutcomeReads(db);
  assert.equal(syncRunTasks(db, { nowSec: NOW }), 30);
  assert.equal(reads.rows, 30);
  reads.rows = 0;
  assert.equal(syncRunTasks(db, { nowSec: NOW }), 0);
  assert.equal(reads.rows, 0, 'outcomes already turned into tasks are not read again');

  // The run sync rewrites the newest outcome (it re-reads the last minutes): read again, task updated.
  const read = async (cmd) => {
    if (cmd === 'outcomes') return { outcomes: [{ agent: 'main', job: 'aaa111bbb222', at: NOW - 3000 + 29 * 60, mode: 'agent', status: 'error: token expired', exec_status: 'failed' }] };
    if (cmd === 'prices') return { prices: {} };
    if (cmd === 'jobs') return { now: NOW, agents: {} };
    return { now: NOW, agents: { main: { ok: true } }, sessions: [] };
  };
  await createRunSync({ db, read, log: quiet }).syncAll();
  assert.equal(reads.rows, 1, 'only the rewritten outcome is read');
  const runs = routineRunTasks(db, routineId);
  assert.equal(runs.length, 30);
  assert.equal(runs[0].run_kind, 'failed', 'the rewritten outcome updated its task');
});

test("a routine made after its runs' outcomes arrived still gets a task for each of them", async (t) => {
  const { db, outcome } = await fixture(t);
  outcome({ job: 'ccc333ddd444', at: NOW - 900, kind: 'reported', response: 'Later routine run.' });
  syncRunTasks(db, { nowSec: NOW });
  syncRunTasks(db, { nowSec: NOW });
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES ('Later routine', 'ccc333ddd444', 1, 'every 1h')").run();
  const id = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'ccc333ddd444'").get().id;
  assert.equal(syncRunTasks(db, { nowSec: NOW }), 1);
  assert.equal(routineRunTasks(db, id)[0].summary, 'Later routine run.');
});
