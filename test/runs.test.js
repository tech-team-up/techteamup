import { setAccountAliases } from '../src/runs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { accountName, createRunSync, outcomesByJob, jobKey, liveRuns, resolveOwners, resolveOwnersSoon, routineUsage, runTree, taskUsage, ukDay, usageByAccount, usageByOwner, setupRuns } from '../src/runs.js';
import { createCronSync } from '../src/cronsync.js';
import { getTask, openDb } from '../src/db.js';
import { money, tokens } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// This install's host recorded its Claude accounts under older labels first (meta account_aliases).
setAccountAliases({ claude_code: 'alex@example.com', 'claude-backup': 'backup1@example.com', 'claude-backup-1': 'backup1@example.com', 'claude-backup-2': 'backup2@example.com', 'ops@example': 'ops@example.com' });

// Every run on every agent shows in the app, tied to its task or routine, with what it used.
// The host's runs bridge (bridges/ttu_runs_serve.py) is faked here with what it
// prints: sessions with their parent, root, job and usage per provider/account.

const NOW = Date.now() / 1000;
// Ten minutes ago, or now just after midnight, when ten minutes ago is yesterday and not in 'today'.
const STARTED = ukDay(NOW - 600) === ukDay(NOW) ? NOW - 600 : NOW;
const u = (provider, account, inTok, cost, extra = {}) => ({ provider, model: provider === 'codex' ? 'gpt-6-astra' : 'claude-opus-5-5', account, aux: '', in: inTok, out: 0, cr: 0, cw: 0, cost, ...extra });
const sess = (id, o = {}) => ({ id, agent: 'main', source: 'cron', title: id, parent: null, root: id, job: null, started: STARTED, ended: null, active: NOW - 30, msgs: 4, usage: [], ...o });

function fakeHost(state) {
  return async (cmd) => {
    if (cmd === 'jobs') return { now: NOW, agents: state.agentJobs || {} };
    return { now: state.now || NOW, agents: { main: { ok: true }, ash: { ok: true }, cole: { ok: true }, finn: { ok: true } }, sessions: state.sessions };
  };
}

async function fixture(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Build the thing', brief: 'b', start: false });
  const task = getTask(ctx.db, 'SYS-1');
  ctx.db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('ttu-task-1', task.id);
  ctx.db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES (?, ?, 1, ?)').run('Daily check', 'abc123def456', '0 9 * * *');
  return { ...ctx, task: getTask(ctx.db, 'SYS-1'), routineId: ctx.db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'abc123def456'").get().id };
}

test('account names match the nav usage badge', () => {
  assert.equal(accountName('anthropic', 'claude_code'), 'Claude - alex@example.com');
  assert.equal(accountName('anthropic', 'claude-backup'), 'Claude - backup1@example.com');
  assert.equal(accountName('anthropic', 'claude-backup-2'), 'Claude - backup2@example.com');
  // Newer labels are the account email, on the main agent and on team agents.
  assert.equal(accountName('anthropic', 'alex@example.com'), 'Claude - alex@example.com');
  assert.equal(accountName('anthropic', 'main:alex@example.com'), 'Claude - alex@example.com');
  assert.equal(accountName('anthropic', 'ops@example'), 'Claude - ops@example.com');
  assert.equal(accountName('anthropic', ''), 'Claude (account not recorded)');
  assert.equal(accountName('codex', ''), 'Codex');
  assert.equal(accountName('openai-codex', 'x'), 'Codex');
  assert.equal(jobKey('main', 'abc'), 'abc');
  assert.equal(jobKey('ash', 'abc'), 'ash:abc');
  assert.equal(money(0.004), '$0');
  assert.equal(money(3.456), '$3.46');
  assert.equal(money(48.4), '$48');
  assert.equal(money(1234), '$1.2k');
  assert.equal(tokens(2_500_000), '2.5M tokens');
});

test('each run is tied to its task (incl. helpers and continuations), routine (new local- ids too), Ask, or where it came from', async (t) => {
  const { db, task, routineId } = await fixture(t);
  db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?)').run(task.id, 'process', '4242', 'Builder', 'running', Date.now(), Date.now());
  db.prepare('UPDATE workers SET run_session = ? WHERE task_id = ?').run('20261028_oneshot_x', task.id);
  db.prepare("INSERT INTO asks (id, text, started, status, session_id, filed_ref) VALUES ('a1', 'q', 1, 'filed', 'ttu-ask-1', 'SYS-1')").run();
  const state = {
    sessions: [
      sess('ttu-task-1', { source: 'api_server', usage: [u('anthropic', 'claude_code', 1000, 2)] }),
      sess('helper-1', { source: 'subagent', parent: 'ttu-task-1', root: 'ttu-task-1', usage: [u('anthropic', 'claude-backup', 500, 1)] }),
      sess('20261028_oneshot_x', { source: 'oneshot', usage: [u('codex', '', 2000, 0.5)] }),
      sess('ttu-ask-1', { source: 'api_server', usage: [u('anthropic', 'claude_code', 100, 0.1)] }),
      // Hermes' newer cron run ids carry no job: the bridge reads it from the run's admission.
      sess('local-9c47aa', { job: 'abc123def456', ended: NOW - 100, usage: [u('anthropic', 'claude_code', 300, 0.3)] }),
      sess('cron_abc123def456_20261028_090000', { job: 'abc123def456', ended: NOW - 50, usage: [u('anthropic', 'claude_code', 300, 0.3)] }),
      sess('20261028_tg', { source: 'telegram', usage: [u('codex', '', 900, 0.9)] }),
      sess('local-ash1', { agent: 'ash', source: 'cron', job: 'f00d', usage: [u('anthropic', '', 50, 0.05)] }),
    ],
  };
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await sync.syncAll();
  const owner = (sid) => db.prepare('SELECT owner_kind, owner_id, owner_key FROM runs WHERE session_id = ?').get(sid);
  assert.deepEqual(owner('ttu-task-1'), { owner_kind: 'task', owner_id: task.id, owner_key: `task:${task.id}` });
  assert.equal(owner('helper-1').owner_id, task.id);
  assert.equal(owner('20261028_oneshot_x').owner_id, task.id, 'a hermes -z worker belongs to its task');
  assert.equal(owner('ttu-ask-1').owner_id, task.id, 'an Ask that filed a task counts to that task');
  assert.deepEqual(owner('local-9c47aa'), { owner_kind: 'routine', owner_id: routineId, owner_key: `routine:${routineId}` });
  assert.equal(owner('cron_abc123def456_20261028_090000').owner_id, routineId);
  assert.equal(owner('20261028_tg').owner_key, 'none:main:telegram');
  assert.equal(owner('local-ash1').owner_key, 'none:ash:cron', "another agent's run of a job the app doesn't know yet still shows");
  // The local- run reached the routine's run list (the old cron sync only knew cron_<job>_ ids).
  assert.ok(db.prepare("SELECT 1 FROM cron_runs WHERE session_id = 'local-9c47aa' AND cron_job_id = 'abc123def456'").get());
  const tu = taskUsage(db, task.id);
  assert.equal(Number(tu.cost.toFixed(2)), 3.6);
  assert.deepEqual(tu.accounts.map((a) => a.name), ['Claude - alex@example.com', 'Claude - backup1@example.com', 'Codex']);
  assert.equal(Number(routineUsage(db, routineId, 'today').cost.toFixed(2)), 0.6);
  const total = usageByAccount(db, 'today').reduce((s, a) => s + a.cost, 0);
  assert.equal(Number(total.toFixed(2)), 5.15, 'today counts everything that started today');
});

test('usage grows into the day it was spent; older sessions are a baseline, not today', async (t) => {
  const { db } = await fixture(t);
  const state = {
    sessions: [
      sess('ttu-task-1', { started: NOW - 30 * 86400, usage: [u('anthropic', 'claude_code', 1_000_000, 100)] }),
      // Started at the fake host's "now", so it is today's whatever the clock says (NOW - 120 was
      // yesterday's for the first two minutes after UK midnight, and the test failed then).
      sess('fresh', { source: 'oneshot', started: NOW, usage: [u('anthropic', 'claude_code', 1000, 1)] }),
    ],
  };
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await sync.syncAll();
  // A month-old chat's lifetime is not "today".
  assert.equal(Number(usageByAccount(db, 'today', NOW).reduce((s, a) => s + a.cost, 0).toFixed(2)), 1);
  // It spends 5 more: that lands today.
  state.sessions[0].usage = [u('anthropic', 'claude_code', 1_050_000, 105)];
  await sync.syncAll();
  const byOwner = usageByOwner(db, 'today', NOW);
  const task = byOwner.find((o) => o.owner_kind === 'task');
  assert.equal(Number(task.cost.toFixed(2)), 5);
  assert.equal(task.tokens, 50_000);
  // Nothing new: nothing added.
  await sync.syncAll();
  assert.equal(Number(usageByOwner(db, 'today', NOW).find((o) => o.owner_kind === 'task').cost.toFixed(2)), 5);
  assert.equal(db.prepare("SELECT COUNT(DISTINCT day) n FROM usage_days").get().n, 1);
  assert.equal(ukDay(Date.parse('2026-06-30T23:30:00Z') / 1000), '2026-07-01', 'UK days (BST)');
});

test("other agents' scheduled jobs become routines, kept current, and are not removed by the main agent's own job sync", async (t) => {
  const { db, adapter } = await fixture(t);
  const state = {
    sessions: [sess('local-a1', { agent: 'ash', job: '69ef7f4797c9', ended: NOW - 10, usage: [u('anthropic', 'claude-backup', 10, 0.2)] })],
    agentJobs: { ash: { ok: true, jobs: [{ id: '69ef7f4797c9', name: 'SEO mailbox daily review', enabled: true, schedule: '0 1 * * 1-5', next_run_at: '2026-10-29T01:00:00+00:00', last_status: 'ok' }] }, cole: { ok: false, jobs: [] } },
  };
  let at = Date.now();
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet, now: () => at });
  await sync.syncAll();
  const tt = db.prepare("SELECT * FROM task_types WHERE cron_job_id = 'ash:69ef7f4797c9'").get();
  assert.equal(tt.agent, 'ash');
  assert.equal(tt.enabled, 1);
  assert.equal(tt.schedule, '0 1 * * 1-5');
  assert.equal(db.prepare("SELECT owner_kind FROM runs WHERE session_id = 'local-a1'").get().owner_kind, 'routine');
  assert.ok(db.prepare("SELECT 1 FROM cron_runs WHERE session_id = 'local-a1' AND cron_job_id = 'ash:69ef7f4797c9'").get());
  // The main agent's own job list doesn't have it: it must stay.
  adapter.jobs = async () => [];
  adapter.jobRuns = async () => ({ data: [], has_more: false });
  await createCronSync({ db, adapter, log: quiet }).syncJobs();
  assert.equal(db.prepare("SELECT last_status FROM task_types WHERE cron_job_id = 'ash:69ef7f4797c9'").get().last_status, 'ok');
  // The team agent stops listing it: removed. A store that could not be read changes nothing.
  state.agentJobs.ash.jobs = [];
  for (let i = 0; i < 4; i++) { at += 60_000; await sync.syncAll(); }
  assert.equal(db.prepare("SELECT last_status FROM task_types WHERE cron_job_id = 'ash:69ef7f4797c9'").get().last_status, 'removed');
});

test('a re-split between accounts or duplicate rows never counts usage twice', async (t) => {
  const { db } = await fixture(t);
  const old = NOW - 40 * 86400;
  const state = {
    sessions: [
      // An old session (baseline) with two rows that name the same thing.
      sess('old-1', { source: 'telegram', started: old, usage: [u('codex', '', 1000, 1), u('codex', '', 500, 0.5)] }),
      sess('ttu-task-1', { source: 'api_server', started: old, usage: [u('anthropic', '', 10_000, 10)] }),
    ],
  };
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await sync.syncAll();
  await sync.syncAll();
  assert.equal(usageByOwner(db, 'today').length, 0, 'nothing spent since the baseline');
  // The ledger names the account of most of what was already there, and 1,000 more tokens come in.
  state.sessions[1].usage = [u('anthropic', 'claude_code', 9_000, 9), u('anthropic', '', 2_000, 2)];
  await sync.syncAll();
  const today = usageByOwner(db, 'today');
  assert.equal(today.length, 1);
  assert.equal(today[0].tokens, 1000);
  assert.equal(Number(today[0].cost.toFixed(2)), 1);
  await sync.syncAll();
  assert.equal(usageByOwner(db, 'today')[0].tokens, 1000);
});

test('running means running: the scheduler state for routine runs, recent activity otherwise; step labels and task-named folders are named right', async (t) => {
  const { db, task, routineId } = await fixture(t);
  const state = {
    sessions: [
      sess('local-done', { job: 'abc123def456', state: 'completed', active: NOW - 20, usage: [u('anthropic', 'claude_code', 10, 0.1)] }),
      sess('local-going', { job: 'abc123def456', state: 'running', active: NOW - 1200, usage: [u('anthropic', 'claude_code', 10, 0.1)] }),
      sess('label-1', { source: 'step_labels', active: NOW - 10, usage: [u('anthropic', 'claude_code', 10, 0.01)] }),
      sess('oneshot-quiet', { source: 'oneshot', active: NOW - 600, usage: [u('anthropic', 'claude_code', 10, 0.01)] }),
      sess('oneshot-task', { source: 'oneshot', ref: task.ref, usage: [u('anthropic', 'claude_code', 10, 0.2)] }),
      sess('oneshot-task-child', { source: 'subagent', parent: 'oneshot-task', root: 'oneshot-task', usage: [u('anthropic', 'claude_code', 10, 0.2)] }),
      sess('oneshot-nosuch', { source: 'oneshot', ref: 'ZZZ-999', usage: [] }),
    ],
  };
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await sync.syncAll();
  const live = new Set(liveRuns(db).map((r) => r.session_id));
  assert.ok(live.has('local-going'), 'the scheduler says it is running, however quiet');
  assert.ok(!live.has('local-done'), 'finished by the scheduler, however recent');
  assert.ok(!live.has('oneshot-quiet'), 'quiet for 10 minutes with no end is not running');
  assert.ok(live.has('label-1'));
  // The routine page sees the finished run as ended (Hermes left it open).
  assert.ok(db.prepare("SELECT ended_at FROM cron_runs WHERE session_id = 'local-done'").get().ended_at);
  assert.equal(db.prepare("SELECT ended_at FROM cron_runs WHERE session_id = 'local-going'").get().ended_at, null);
  assert.equal(db.prepare("SELECT owner_key FROM runs WHERE session_id = 'label-1'").get().owner_key, 'none:main:step_labels');
  assert.equal(db.prepare("SELECT owner_id FROM runs WHERE session_id = 'oneshot-task'").get().owner_id, task.id, 'a run in ~/.hermes/tmp/<REF>/ belongs to that task');
  assert.equal(db.prepare("SELECT owner_id FROM runs WHERE session_id = 'oneshot-task-child'").get().owner_id, task.id);
  assert.equal(db.prepare("SELECT owner_key FROM runs WHERE session_id = 'oneshot-nosuch'").get().owner_key, 'none:main:oneshot');
  assert.equal(routineUsage(db, routineId, 'today').runs, 2);
});

test('a run tree adds up its helpers; owners re-resolve when a task picks up a session later', async (t) => {
  const { db, task } = await fixture(t);
  const state = {
    sessions: [
      sess('root-x', { source: 'oneshot', usage: [u('anthropic', 'claude_code', 100, 1)] }),
      sess('child-x', { source: 'subagent', parent: 'root-x', root: 'root-x', usage: [u('codex', '', 100, 2)] }),
    ],
  };
  const sync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await sync.syncAll();
  const tree = runTree(db, 'root-x');
  assert.equal(tree.cost, 3);
  assert.equal(tree.sessions, 2);
  assert.equal(db.prepare("SELECT owner_key FROM runs WHERE session_id = 'child-x'").get().owner_key, 'none:main:oneshot');
  // Attached later as the task's worker: the run and its helper move to the task.
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 1, 'hermes_session', 'root-x', 'w', 'running', ?, ?)").run(task.id, Date.now(), Date.now());
  resolveOwners(db);
  assert.equal(db.prepare("SELECT owner_id FROM runs WHERE session_id = 'child-x'").get().owner_id, task.id);
});

test("what's running has a page: running now, used today by task/routine/group with the account split; task header shows its usage", async (t) => {
  const ctx = await fixture(t);
  const { db, task, routineId } = ctx;
  const state = {
    sessions: [
      sess('ttu-task-1', { source: 'api_server', usage: [u('anthropic', 'claude_code', 1000, 2)] }),
      sess('local-r1', { job: 'abc123def456', usage: [u('codex', '', 5000, 7.5)] }),
      sess('20261028_tg', { source: 'telegram', active: NOW - 3600, usage: [u('anthropic', 'claude-backup-2', 900, 0.9)] }),
    ],
  };
  const runSync = createRunSync({ db, read: fakeHost(state), log: quiet });
  await runSync.syncAll();
  ctx.adapter.messagesBySession['local-r1'] = [];
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, runSync, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const html = await (await fetch(`${base}/runs`)).text();
  const panel = html.slice(html.indexOf('data-runs>'));
  // It was a tab on Tasks: its old address opens the page, with the period asked for.
  const old = await fetch(`${base}/?tab=runs&period=7d`, { redirect: 'manual' });
  assert.deepEqual([old.status, old.headers.get('location')], [302, '/runs?period=7d']);
  // Running now: the routine's run (no end, active a moment ago); the Telegram chat went quiet an hour ago.
  const running = panel.slice(panel.indexOf('Running now'), panel.indexOf('class="u-period"'));
  assert.match(running, /Daily check/);
  assert.doesNotMatch(running, /Telegram/);
  // Used today, biggest first, with the split by account.
  const used = panel.slice(panel.indexOf('class="u-period"'));
  assert.ok(used.indexOf('Daily check') < used.indexOf('Build the thing'));
  assert.ok(used.indexOf('Build the thing') < used.indexOf('Telegram chats'));
  assert.match(used, /\$10/);
  assert.match(used, /Codex \$7\.50 · Claude - alex@example\.com \$2\.00 · Claude - backup2@example\.com \$0\.90/);
  assert.match(used, /href="\/routines\/[2-9a-hjkmnp-tv-z]{6}\/[a-z0-9-]+"/);
  assert.match(used, /href="\/runs\/main-telegram"/);
  // The group page lists its runs with what each used.
  const group = await (await fetch(`${base}/runs/none%3Amain%3Atelegram`)).text();
  assert.match(group, /Telegram chats/);
  assert.match(group, /\$0\.90/);
  // 7 days is remembered for the live refresh.
  const seven = await fetch(`${base}/runs?period=7d`);
  assert.match(seven.headers.get('set-cookie') || '', /runs_period=7d/);
  const live = await (await fetch(`${base}/live-list?path=%2Fruns`, { headers: { cookie: 'inbox_tab=runs; runs_period=7d' } })).json();
  assert.match(live.list, /class="seg on"[^>]*data-period="7d"/);
  // A task row and its page show what it used.
  const inbox = await (await fetch(`${base}/?tab=working`)).text();
  assert.match(inbox, /class="used"[^>]*>\$2\.00/);
  assert.match(inbox.replace(/<[^>]+>/g, ''), /just now · \$2\.00/);
  const page = await (await fetch(`${base}/t/${task.ref}`)).text();
  assert.match(page, /data-usage-pop/);
  assert.match(page, /<b>\$2\.00<\/b> used so far/);
  // The routine page and its run show their usage too.
  const routine = await (await fetch(`${base}/type/${routineId}`)).text();
  assert.match(routine, /<b>\$7\.50<\/b> in the last 7 days/);
  assert.match(routine, /class="used"[^>]*> · \$7\.50/);
  const run = await (await fetch(`${base}/run/local-r1`)).text();
  assert.match(run, /\$7\.50 · 5k tokens \(Codex \$7\.50\)/);
});

test('model prices for the Usage page come from the host, hourly or at once for a new model, and a bad answer changes nothing', async (t) => {
  const { db } = await fixture(t);
  const asked = [];
  let answer = { prices: { 'claude-opus-5-5': [4, 20, 0.2, 5], 'gpt-6-astra': [10, 50, 1, 12.5], 'bad-row': [1, 'x'] } };
  const base = fakeHost({ sessions: [sess('s1', { usage: [u('anthropic', 'claude_code', 10, 0.1)] }), sess('s2', { usage: [{ ...u('codex', '', 10, 0.1), model: 'gpt-6-astra' }] })] });
  const read = async (cmd, ...args) => {
    if (cmd !== 'prices') return base(cmd, ...args);
    asked.push(args);
    return answer;
  };
  const sync = createRunSync({ db, read, log: quiet });
  await sync.syncAll();
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes('gpt-6-astra'));
  const row = (m) => db.prepare('SELECT input, output, cache_read, cache_write FROM model_prices WHERE model = ?').get(m);
  assert.deepEqual({ ...row('gpt-6-astra') }, { input: 10, output: 50, cache_read: 1, cache_write: 12.5 });
  assert.equal(row('bad-row'), undefined, 'a malformed price is skipped');
  await sync.syncAll();
  assert.equal(asked.length, 1, 'not asked again within the hour when every model has a price');
  answer = { error: 'boom' };
  db.prepare("DELETE FROM meta WHERE key = 'prices_at'").run();
  await sync.syncAll();
  assert.deepEqual({ ...row('gpt-6-astra') }, { input: 10, output: 50, cache_read: 1, cache_write: 12.5 }, 'a failed read keeps the last prices');
});

test('team agents name the main agent\'s pool accounts with a prefix: the same names as its own', () => {
  assert.equal(accountName('anthropic', 'main:claude-backup'), 'Claude - backup1@example.com');
  assert.equal(accountName('anthropic', 'main:claude_code'), 'Claude - alex@example.com');
});

test('routine outcomes: skipped checks counted not listed, what each run reported or why it failed, every agent, and blank Hermes runs filled', async (t) => {
  const { db, routineId, tasks, adapter } = await fixture(t);
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, final_text, checked) VALUES ('local-woke', 'abc123def456', ?, ?, '', 1), ('local-skip', 'abc123def456', ?, ?, '', 1)").run(NOW - 900, NOW - 800, NOW - 600, NOW - 590);
  db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule, agent) VALUES ('Team agent check', 'cole:feed00000001', 1, 'every 15m', 'cole')").run();
  const outcomes = [
    { agent: 'main', job: 'abc123def456', at: NOW - 590, mode: 'check', status: 'no_change (agent run suppressed)', response: '', trigger: '', session: 'local-skip', exec_status: 'completed' },
    { agent: 'main', job: 'abc123def456', at: NOW - 800, mode: 'agent', status: '', response: 'Two new enquiries answered.', trigger: '1a18 new mail', session: 'local-woke', exec_status: 'completed', prompt_chars: 80000 },
    { agent: 'main', job: 'abc123def456', at: NOW - 300, mode: 'agent', status: '', response: '[SILENT]', trigger: '', session: null, exec_status: 'completed' },
    { agent: 'cole', job: 'feed00000001', at: NOW - 200, mode: 'script', status: 'script failed', response: '', error: 'exit 1: token expired', exec_status: 'failed' },
    { agent: 'cole', job: 'feed00000001', at: NOW - 100, mode: 'script', status: 'silent (empty output)', response: '' },
  ];
  const base = fakeHost({ sessions: [] });
  const asked = [];
  const read = async (cmd, ...args) => {
    if (cmd === 'outcomes') {
      asked.push(args[0]);
      return { outcomes };
    }
    if (cmd === 'prices') return { prices: {} };
    return base(cmd, ...args);
  };
  const sync = createRunSync({ db, read, log: quiet });
  await sync.syncAll();
  const kinds = Object.fromEntries(db.prepare('SELECT agent || at k, kind FROM routine_outcomes').all().map((r) => [r.k, r.kind]));
  assert.equal(kinds[`main${NOW - 590}`], 'skipped');
  assert.equal(kinds[`main${NOW - 800}`], 'reported');
  assert.equal(kinds[`main${NOW - 300}`], 'quiet');
  assert.equal(kinds[`cole${NOW - 200}`], 'failed');
  assert.equal(kinds[`cole${NOW - 100}`], 'skipped', 'a script with nothing to say is a skip');
  // Hermes kept no messages for these runs: their own reply now fills the routine page.
  assert.equal(db.prepare("SELECT final_text FROM cron_runs WHERE session_id = 'local-woke'").get().final_text, 'Two new enquiries answered.');
  assert.equal(db.prepare("SELECT final_text FROM cron_runs WHERE session_id = 'local-skip'").get().final_text, '[SILENT]');
  await sync.syncAll();
  assert.ok(asked[1] >= Math.floor(NOW - 100 - 300) && asked[1] > asked[0], 'the next read starts from the newest outcome seen');

  const app = createApp({ db, tasks, adapter, mcpToken: 'x', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base2 = `http://127.0.0.1:${server.address().port}`;
  const page = await (await fetch(`${base2}/type/${routineId}`)).text();
  assert.match(page, /Last 7 days: <b>3<\/b> runs: <b>1<\/b> skipped by its quick check \(no model use\), <b>1<\/b> woke with nothing to report, <b>1<\/b> reported something/);
  // Hermes keeps only a routine's latest outcome files: a record that starts later than a week ago says where it starts.
  db.prepare("DELETE FROM routine_outcomes WHERE job_key = 'abc123def456'").run();
  db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind) VALUES ('abc123def456', 'main', ?, 'quiet')").run(NOW - 3 * 86400);
  db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind) VALUES ('abc123def456', 'main', ?, 'skipped')").run(NOW - 60);
  const recent = await (await fetch(`${base2}/type/${routineId}`)).text();
  assert.match(recent, /Last 7 days: <b>2<\/b> runs/);
  assert.equal(outcomesByJob(db).get('abc123def456').partial, false, 'two runs is the whole record, not a cut-short one');
  const many = db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind) VALUES ('abc123def456', 'main', ?, 'skipped')");
  for (let i = 0; i < 50; i++) many.run(NOW - 3 * 86400 + 60 + i);
  assert.equal(outcomesByJob(db).get('abc123def456').partial, true, '50 runs starting days in: Hermes cut the record short');
  db.prepare("DELETE FROM routine_outcomes WHERE job_key = 'abc123def456' AND kind = 'skipped' AND at < ?").run(NOW - 3600);
  // put the full week back for the list checks below
  db.prepare("INSERT INTO routine_outcomes (job_key, agent, at, kind) VALUES ('abc123def456', 'main', ?, 'reported'), ('abc123def456', 'main', ?, 'skipped')").run(NOW - 800, NOW - 6.9 * 86400);
  assert.match(page, /Each run starts with 80k characters of instructions/);
  assert.match(page, /Two new enquiries answered\./);
  assert.match(page, /Woke for: 1a18 new mail/);
  assert.doesNotMatch(page, /no_change/, 'skipped checks are counted, not listed');
  const codyId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'cole:feed00000001'").get().id;
  const cole = await (await fetch(`${base2}/type/${codyId}`)).text();
  assert.match(cole, /<b class="warn-t">1<\/b> failed/);
  assert.match(cole, /Last failure (?:Yesterday )?\d\d:\d\d: exit 1: token expired/);
  assert.match(cole, /class="pill rs-failed"><i><\/i>Failed/);
  const list = await (await fetch(`${base2}/routines`)).text();
  assert.match(list, /2 runs this week · 1 reported/); // as first read (the list caches 30s)
  assert.match(list, /1 run this week · <span class="warn-t">1 failed<\/span>/);
});

// The owners pass covers every recent and unowned run (28,000 on the live app) and held the
// server's only thread for 0.8 s a minute. The runs sync goes through it in chunks and lets other
// requests in between, with the same owners as the one-go pass.
test('owners are worked out in chunks that let other requests in, with the same result', async () => {
  const mk = () => {
    const db = openDb(':memory:');
    setupRuns(db);
    const ins = db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, last_active, tokens, cost) VALUES (?, 'main', ?, '', ?, ?, ?, 0, 0)");
    db.transaction(() => {
      for (let i = 0; i < 2500; i++) ins.run(`s${i}`, i % 2 ? 'cron' : 'telegram', `s${i}`, 1000 + i, 1000 + i);
    })();
    return db;
  };
  const a = mk();
  const b = mk();
  let between = 0;
  const tick = () => setImmediate(() => {
    between++;
    if (between < 1000) tick();
  });
  tick();
  const changed = await resolveOwnersSoon(a);
  assert.ok(between >= 2, `other work ran between chunks (${between})`);
  assert.equal(changed, resolveOwners(b));
  const owners = (db) => db.prepare('SELECT session_id, owner_kind, owner_key FROM runs ORDER BY session_id').all();
  assert.deepEqual(owners(a), owners(b));
  assert.equal(changed, 2500);
});

test('the models in use are found through the model indexes, never by reading the usage tables', async () => {
  const db = openDb(':memory:');
  setupRuns(db);
  const { setupTokenUse } = await import('../src/tokens.js');
  setupTokenUse(db);
  const src = (await import('node:fs')).readFileSync(new URL('../src/runs.js', import.meta.url), 'utf8');
  const sql = src.match(/modelsSeen \?\?= db\.prepare\(`([^`]+)`\)/)?.[1];
  assert.ok(sql, 'the models statement is in runs.js');
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('\n');
  assert.doesNotMatch(plan, /SCAN (token_daily|run_usage)\b(?! USING COVERING INDEX)/, plan);
  assert.match(plan, /token_daily_model/);
  assert.match(plan, /run_usage_model/);
  db.prepare("INSERT INTO run_usage (session_id, provider, model, account, aux, inp, outp, cr, cw, cost) VALUES ('s', 'p', 'claude-opus-5-5', '', '', 1, 1, 0, 0, 0)").run();
  db.prepare("INSERT INTO token_daily (day, session_id, kind, aux_task, tag, model, provider, account, run_kind, src) VALUES ('2026-11-27', 's', 'main', '', '', 'gpt-6.1-sol', 'p', '', '', 'ledger')").run();
  db.prepare("INSERT INTO token_daily (day, session_id, kind, aux_task, tag, model, provider, account, run_kind, src) VALUES ('2026-11-27', 's2', 'main', '', '', '', 'p', '', '', 'ledger')").run();
  assert.deepEqual(db.prepare(sql).all().map((r) => r.model).sort(), ['claude-opus-5-5', 'gpt-6.1-sol']);
});
