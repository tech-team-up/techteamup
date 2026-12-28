import { setAccountAliases } from '../src/runs.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createAuth } from '../src/auth.js';
import { attributeSession, createTokenUse, ingestCalls, ingestHistory, load, tokenReport, ukDay } from '../src/tokens.js';
import { agentName } from '../src/runs.js';
import { accountLabel, fmtTok, modelLabel, tokenUsagePage } from '../src/tokenviews.js';
import { quiet, setup } from './helpers.js';

// This install's host recorded its Claude accounts under older labels first (meta account_aliases).
setAccountAliases({ claude_code: 'alex@example.com', 'claude-backup': 'backup1@example.com', 'claude-backup-1': 'backup1@example.com', 'claude-backup-2': 'backup2@example.com', 'ops@example': 'ops@example.com' });

// Times on 28 Oct 2026 (UK = GMT after the clocks went back on 25 Oct).
const T = Date.parse('2026-10-28T10:00:00Z') / 1000;
const NOW = (T + 3600) * 1000;
let nextId = 1;
const call = (o) => ({
  id: nextId++, ts: T, duration: 3, session_id: 's', platform: 'api_server', task_id: '', turn_id: 't1', call_n: 1, kind: 'main', aux_task: null, tag: '',
  model: 'claude-opus-5-5', provider: 'anthropic', account: 'claude-backup', input: 2, output: 100, cache_read: 100_000, cache_write: 1_000, reasoning: 0,
  message_count: 10, context_length: 1_000_000, finish_reason: 'tool_calls', tool_calls: 1, tool_names: 'terminal', tool_sig: '', ...o,
});

async function world() {
  const ctx = setup();
  const { db, tasks } = ctx;
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Fix the banner', brief: 'b', start: false });
  await tasks.create({ brand: 'SYS', project: 'Ops', title: 'Usage page', brief: 'b', start: false });
  // The other agents on the host already have their slots (one each, kept for good).
  db.prepare("INSERT INTO meta (key, value) VALUES ('token_agent_slots', ?)").run(JSON.stringify({ ash: 1, cole: 2, finn: 3 }));
  const sc = getTask(db, 'SC-1');
  const sys = getTask(db, 'SYS-1');
  // API list prices, USD per million (the runs sync fills these from Hermes' price table).
  const price = db.prepare('INSERT INTO model_prices (model, input, output, cache_read, cache_write, updated_at) VALUES (?, ?, ?, ?, ?, 0)');
  price.run('claude-opus-5-5', 4, 20, 0.2, 5);
  price.run('claude-sonnet-5-5', 2, 10, 0.1, 2.5);
  db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('ttu-task-sc', sc.id);
  db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run('ttu-task-sys', sys.id);
  db.prepare("INSERT INTO task_runs (run_id, task_id, kind, status, created_at, ended_at) VALUES ('run_a', ?, 'review', 'done', ?, ?)").run(sc.id, (T - 60) * 1000, (T + 600) * 1000);
  const tt = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled) VALUES ('Inbox sweep', 'abc123def456', 1)").run().lastInsertRowid;
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at, final_text) VALUES ('cron_abc123def456_20261028_100000', 'abc123def456', ?, '[SILENT]')").run(T);
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at, run_session) VALUES (?, 1, 'process', '4242', 'w', 'running', ?, ?, 'local-worker1')").run(sys.id, Date.now(), Date.now());
  db.prepare("INSERT INTO asks (id, text, started, status, session_id, filed_ref) VALUES ('a1', 'q', ?, 'done', 'ttu-ask-a1', 'SYS-1')").run(Date.now());
  const sessions = {
    'ttu-task-sc': { source: 'api_server', title: 'SC-1 Fix the banner', started_at: T - 100 },
    'cont-sc': { source: 'api_server', parent_session_id: 'ttu-task-sc', title: 'SC-1 Fix the banner (2)', started_at: T - 50 },
    'helper-1': { source: 'subagent', parent_session_id: 'cont-sc', title: 'Subagent: audit', started_at: T - 40 },
    'cron_abc123def456_20261028_100000': { source: 'cron', title: 'Inbox sweep', started_at: T - 30 },
    'local-worker1': { source: 'oneshot', title: 'Build it', started_at: T - 20 },
    'local-labels': { source: 'oneshot', title: 'label', started_at: T - 20 },
    'local-named': { source: 'oneshot', title: 'Execute SYS-1 lane b', started_at: T - 20 },
    'ttu-ask-a1': { source: 'api_server', title: 'Ask', started_at: T - 10 },
    'tg-1': { source: 'telegram', title: 'Chat', started_at: T - 10 },
    'local-cronhash': { source: 'cron', title: 'Inbox sweep', started_at: T - 5, cron_job_id: 'abc123def456' },
  };
  return { ...ctx, sc, sys, tt, sessions };
}

test('load weighs token types by price', () => {
  assert.equal(load({ input: 10, cache_write: 100, cache_read: 1000, output: 2 }), 10 + 125 + 100 + 10);
  assert.equal(ukDay(Date.parse('2026-10-27T23:30:00Z') / 1000), '2026-10-27'); // GMT
  assert.equal(ukDay(Date.parse('2026-10-24T23:30:00Z') / 1000), '2026-10-25'); // BST
  assert.equal(fmtTok(2_459_000_000), '2.46B');
  assert.equal(fmtTok(157_200_000), '157M');
  assert.equal(modelLabel('claude-opus-5-5|anthropic'), 'Opus 5.5 · anthropic');
  assert.equal(accountLabel('anthropic|claude_code'), 'Claude - alex@example.com');
  assert.equal(accountLabel('anthropic|main:claude-backup'), 'Claude - backup1@example.com'); // a team agent on the main agent's pool
  assert.equal(accountLabel('anthropic|claude-backup'), 'Claude - backup1@example.com');
  assert.equal(accountLabel('anthropic|claude-backup-2'), 'Claude - backup2@example.com');
  assert.equal(accountLabel('anthropic|main:backup2@example.com'), 'Claude - backup2@example.com');
  assert.equal(accountLabel('anthropic|alex@example.com'), 'Claude - alex@example.com');
  assert.equal(accountLabel('openai-codex|'), 'OpenAI Codex (not recorded)'); // calls with no account, like Claude's
});

test('every call is attributed to the work it was for, through parent chains', async () => {
  const w = await world();
  const { db } = w;
  ingestCalls(db, {
    sessions: w.sessions,
    calls: [
      call({ session_id: 'ttu-task-sc' }),
      call({ session_id: 'cont-sc' }),
      call({ session_id: 'helper-1', platform: 'subagent' }),
      call({ session_id: 'cron_abc123def456_20261028_100000', platform: 'cron' }),
      call({ session_id: 'local-worker1', platform: 'oneshot' }),
      call({ session_id: 'local-labels', platform: 'oneshot', tag: 'ttu-step-labels', model: 'claude-sonnet-5-5' }),
      call({ session_id: 'local-named', platform: 'oneshot' }),
      call({ session_id: 'ttu-ask-a1' }),
      call({ session_id: 'tg-1', platform: 'telegram' }),
      call({ session_id: 'local-cronhash', platform: 'cron' }),
      call({ session_id: 'ttu-task-sc', kind: 'background_review' }),
      call({ session_id: 'ttu-task-sc', kind: 'aux', aux_task: 'compression', account: '' }),
    ],
  }, NOW);
  const s = (id) => db.prepare('SELECT * FROM token_sessions WHERE id = ?').get(id);
  assert.equal(s('cont-sc').category, 'task');
  assert.equal(s('cont-sc').task_id, w.sc.id); // a compression continuation stays with its task
  assert.equal(s('helper-1').category, 'helper');
  assert.equal(s('helper-1').task_id, w.sc.id); // a helper counts towards the task it worked for
  assert.equal(s('cron_abc123def456_20261028_100000').category, 'routine');
  assert.equal(s('cron_abc123def456_20261028_100000').type_id, w.tt);
  assert.equal(s('local-worker1').category, 'worker');
  assert.equal(s('local-worker1').task_id, w.sys.id);
  assert.equal(s('local-named').category, 'worker'); // names its task in its title
  assert.equal(s('ttu-ask-a1').category, 'ask');
  assert.equal(s('ttu-ask-a1').task_id, w.sys.id);
  assert.equal(s('tg-1').category, 'telegram');
  assert.equal(s('local-cronhash').category, 'routine'); // cron runs named local-<hash>: job from the host
  assert.equal(s('local-cronhash').type_id, w.tt);
  assert.equal(s('ttu-task-sc').brand_id, w.sc.brand_id);
  // The task run a call belonged to.
  assert.equal(db.prepare("SELECT run_kind FROM token_calls WHERE session_id = 'ttu-task-sc' AND kind = 'main'").get().run_kind, 'review');

  const r = tokenReport(db, { days: 1, nowMs: NOW });
  const cats = Object.fromEntries(r.byCategory.map((x) => [x.k, x.calls]));
  assert.deepEqual(cats, { task: 2, helper: 1, routine: 2, worker: 2, labels: 1, ask: 1, telegram: 1, learning: 1, aux: 1 });
  assert.equal(r.total.calls, 12);
  assert.equal(r.byTask.find((x) => x.k === 'SC-1').calls, 5); // chat, continuation, helper, learning, compression
  assert.ok(r.byTask.find((x) => x.k === 'SC-1').helper_cost > 0);
  assert.equal(r.byRoutine[0].name, 'Inbox sweep');
  assert.ok(r.byAccount.some((x) => x.k === 'anthropic|backup1@example.com')); // recorded as claude-backup
  assert.equal(r.byAux[0].k, 'compression');
  // Filters.
  assert.equal(tokenReport(db, { days: 1, nowMs: NOW, brandKey: 'SC' }).total.calls, 5);
  assert.equal(tokenReport(db, { days: 1, nowMs: NOW, cat: 'helper' }).total.calls, 1);
  // A call is counted once however often it is read.
  ingestCalls(db, { sessions: {}, calls: [{ ...call({ session_id: 'tg-1' }), id: 9 }] }, NOW);
  assert.equal(tokenReport(db, { days: 1, nowMs: NOW }).total.calls, 12);
});

test('a helper attached after its calls arrived is picked up on a later sync', async () => {
  const w = await world();
  const { db } = w;
  ingestCalls(db, { sessions: { 'loose-helper': { source: 'subagent', title: 'Subagent: x', started_at: T } }, calls: [call({ session_id: 'loose-helper', platform: 'subagent' })] }, NOW);
  assert.equal(attributeSession(db, 'loose-helper').task_id, null);
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, 2, 'hermes_subagent', 'loose-helper', 'h', 'running', ?, ?)").run(w.sys.id, Date.now(), Date.now());
  ingestCalls(db, { sessions: {}, calls: [] }, NOW + 200_000);
  assert.equal(db.prepare("SELECT task_id FROM token_sessions WHERE id = 'loose-helper'").get().task_id, w.sys.id);
});

test('waste: expired-cache rewrites, repeated steps, overlapping runs, silent routines, marathon helpers', async () => {
  const w = await world();
  const { db } = w;
  const calls = [
    call({ session_id: 'ttu-task-sc', cache_write: 120_000, ts: T }), // first call of the session: not a rewrite
    call({ session_id: 'ttu-task-sc', cache_write: 300_000, cache_read: 50_000, ts: T + 900 }), // after a 15-minute pause: rewrite
    call({ session_id: 'ttu-task-sc', turn_id: 't1', ts: T + 901 }),
    call({ session_id: 'ttu-task-sc', turn_id: 't2', ts: T + 1200 }), // second turn while t1 runs
    call({ session_id: 'ttu-task-sc', turn_id: 't2', ts: T + 1230 }),
    call({ session_id: 'ttu-task-sc', turn_id: 't1', ts: T + 1500 }),
    call({ session_id: 'ttu-task-sc', turn_id: 't3', ts: T + 1600 }), // after t1 ended: not an overlap
    call({ session_id: 'ttu-task-sc', turn_id: 't3', ts: T + 1610 }),
    call({ session_id: 'cron_abc123def456_20261028_100000', platform: 'cron' }),
    call({ session_id: 'cont-sc', cache_read: 450_000, ts: T + 950 }), // heavy context
    ...Array.from({ length: 5 }, (_, i) => call({ session_id: 'cont-sc', tool_sig: 'samewait', tool_names: 'process', ts: T + 960 + i })),
    ...Array.from({ length: 200 }, (_, i) => call({ session_id: 'helper-1', platform: 'subagent', ts: T + 1000 + i })),
  ];
  ingestCalls(db, { sessions: w.sessions, calls }, NOW);
  const r = tokenReport(db, { days: 1, nowMs: NOW });
  const item = (k) => r.waste.items.find((x) => x.key === k);
  assert.equal(item('rewrite').count, 1);
  // The extra over a cache hit: what was rewritten at the write price less the read price.
  assert.equal(item('rewrite').cost.toFixed(4), ((300_000 * (5 - 0.2)) / 1e6).toFixed(4));
  assert.equal(item('loops').count, 1);
  assert.match(item('loops').top[0].detail, /process x5/);
  assert.equal(item('overlap').count, 1);
  assert.equal(item('silent').count, 1);
  assert.equal(item('silent').top[0].label, 'Inbox sweep');
  assert.equal(item('marathon').count, 1);
  assert.equal(item('heavy').count, 1);
  assert.ok(r.waste.items.every((x) => x.share >= 0 && x.share <= 1));
});

test('history before the ledger fills the trend and the Telegram-era baseline', async () => {
  const w = await world();
  const { db } = w;
  ingestHistory(db, {
    sessions: { 'tg-old': { source: 'telegram', title: 'Old chat', started_at: T - 30 * 86400 } },
    rows: [
      { day: '2026-10-01', session_id: 'tg-old', model: 'claude-opus-5-5', provider: 'anthropic', billing_mode: '', aux_task: '', calls: 100, input: 0, output: 1000, cache_read: 1_000_000, cache_write: 10_000, reasoning: 0 },
      { day: '2026-10-01', session_id: 'tg-old', model: 'claude-opus-5-5', provider: 'anthropic', billing_mode: '', aux_task: 'background_review', calls: 10, input: 0, output: 100, cache_read: 100_000, cache_write: 0, reasoning: 0 },
    ],
  }, NOW);
  ingestCalls(db, { sessions: w.sessions, calls: [call({ session_id: 'ttu-task-sc' })] }, NOW);
  const r = tokenReport(db, { days: 90, nowMs: NOW });
  assert.equal(r.weekly, true);
  assert.ok(r.trend.length >= 2);
  assert.equal(r.byCategory.find((x) => x.k === 'learning').calls, 10);
  assert.equal(r.baseline.before.days, 1);
  assert.equal(r.baseline.after.days, 1);
  // Re-importing history replaces it instead of doubling it.
  ingestHistory(db, { sessions: {}, rows: [] }, NOW);
  assert.equal(tokenReport(db, { days: 90, nowMs: NOW }).total.calls, 1);
});

test('the sync reads in pages, imports history once and survives a host fault', async () => {
  const w = await world();
  const { db } = w;
  const asked = [];
  let fail = false;
  const read = async (req) => {
    asked.push(req);
    if (fail) throw new Error('ledger host answered exit 255 without JSON');
    const [cmd, after, , agent] = req.split(' ');
    if (cmd === 'calls' && agent) return { calls: [], sessions: {}, max_id: 0 };
    if (cmd === 'calls') {
      const all = [call({ id: 1, session_id: 'ttu-task-sc' }), call({ id: 2, session_id: 'tg-1' })];
      return { calls: all.filter((c) => c.id > Number(after)).slice(0, 1), sessions: w.sessions, max_id: 2, ledger_start: T };
    }
    if (cmd === 'history') return { rows: [], sessions: {} };
    return { sessions: {} };
  };
  const errors = [];
  const t = createTokenUse({ db, read, log: { error: (m) => errors.push(m), log() {} }, now: () => NOW });
  await t.syncOnce();
  assert.deepEqual(asked.filter((a) => a.startsWith('calls') && a.split(' ').length === 3), ['calls 0 20000', 'calls 1 20000']);
  assert.ok(asked.includes('calls 0 20000 ash'));
  assert.equal(asked.filter((a) => a.startsWith('history')).length, 1);
  assert.equal(t.report({ days: 1 }).total.calls, 2);
  await t.syncOnce();
  assert.equal(asked.filter((a) => a.startsWith('history')).length, 1); // once only
  fail = true;
  assert.equal(await t.syncOnce(), 0);
  assert.equal(errors.length, 1);
  assert.equal(t.report({ days: 1 }).total.calls, 2); // what was read stays
});

test('the Usage page renders every section, also empty, and needs a login', async (t) => {
  const w = await world();
  ingestCalls(w.db, { sessions: w.sessions, calls: [call({ session_id: 'ttu-task-sc' }), call({ session_id: 'helper-1', platform: 'subagent' })] }, NOW);
  const html = tokenUsagePage(tokenReport(w.db, { days: 1, nowMs: NOW }), { syncedAt: NOW, ledgerStart: T });
  for (const s of ['Where it went', 'Token types', 'Where it may be wasted', 'Tasks', 'By account', 'How to read this', 'SC-1 Fix the banner', 'Claude - backup1@example.com']) assert.ok(html.includes(s), s);
  assert.doesNotMatch(html, /undefined|NaN|—|1 steps|1 rewrites|1 compressions/);
  // In dollars at API list prices: one call = 2 in, 100 out, 100k cache read, 1k cache write on Opus 5.5.
  const one = (2 * 4 + 100 * 20 + 100_000 * 0.2 + 1_000 * 5) / 1e6;
  assert.ok(html.includes(`<span class="tu-tv">$${(2 * one).toFixed(2)}</span>`), 'the Cost tile is the two calls priced');
  assert.match(html, /title="At API list prices">Cost</);
  assert.doesNotMatch(html, />Load</);
  const empty = tokenUsagePage(tokenReport(setup().db, { days: 7, nowMs: NOW }), { enabled: false });
  assert.match(empty, /usage add-on is on\. It is off on this install/);

  const tokens = createTokenUse({ db: w.db });
  const app = createApp({ db: w.db, tasks: w.tasks, adapter: w.adapter, mcpToken: 'secret', log: quiet, tokens });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    w.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const qs of ['', '?days=1', '?days=30&brand=SC', '?cat=helper', '?days=999']) {
    const r = await fetch(`${base}/usage${qs}`);
    assert.equal(r.status, 200, qs);
    const body = await r.text();
    assert.match(body, /<h1 class="headline">Usage<\/h1>/);
    assert.match(body, /class="nav-item on"[^>]*>.*Usage/);
  }
  const locked = createApp({ db: w.db, tasks: w.tasks, adapter: w.adapter, mcpToken: 'secret', log: quiet, tokens, auth: createAuth({ db: w.db, log: quiet }) });
  const s2 = await new Promise((r) => {
    const s = locked.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    s2.closeAllConnections();
    s2.close();
  });
  const r2 = await fetch(`http://127.0.0.1:${s2.address().port}/usage`, { redirect: 'manual' });
  assert.notEqual(r2.status, 200);
});

test('the Usage page is in dollars, names models with no list price, and shows every agent', async () => {
  const w = await world();
  ingestCalls(w.db, { sessions: w.sessions, calls: [call({ session_id: 'ttu-task-sc' }), call({ session_id: 'ttu-task-sys', model: 'mystery-model-9' })] }, NOW);
  const day = ukDay(NOW / 1000);
  w.db.prepare("INSERT INTO runs (session_id, agent, source, started_at, tokens, cost) VALUES ('a1', 'ash', 'cron', ?, 10, 1.5), ('j1', 'main', 'api_server', ?, 10, 4)").run(T, T);
  w.db.prepare("INSERT INTO usage_days (day, session_id, provider, account, tokens, cost) VALUES (?, 'a1', 'anthropic', '', 1000, 1.5), (?, 'j1', 'anthropic', '', 4000, 4)").run(day, day);
  const r = tokenReport(w.db, { days: 1, nowMs: NOW });
  assert.deepEqual(r.byAgent.map((x) => [x.k, x.cost]), [['main', 4], ['ash', 1.5]]);
  assert.deepEqual(r.unpriced.map((x) => x.k), ['mystery-model-9']);
  const html = tokenUsagePage(r, { syncedAt: NOW, ledgerStart: T });
  assert.match(html, /By agent/);
  assert.match(html, /Ash<small>1 session<\/small>/);
  assert.match(html, /\$5\.50 in this period/);
  assert.match(html, /Not counted \(no list price\): mystery-model-9/);
});

test('team agents: their calls are kept apart from the assistant and shown as Team agents', async () => {
  const w = await world();
  const { db } = w;
  ingestCalls(db, { sessions: w.sessions, calls: [call({ id: 1, session_id: 'ttu-task-sc' })] }, NOW);
  // A team agent's ledger has its own id 1 and its own session ids.
  ingestCalls(db, { agent: 'ash', sessions: { 'ttu-task-sc': { source: 'cron', title: 'Team agent job' } }, calls: [call({ id: 1, session_id: 'ttu-task-sc', platform: 'cron' })] }, NOW);
  const r = tokenReport(db, { days: 1, nowMs: NOW });
  assert.equal(r.total.calls, 2);
  assert.equal(r.byCategory.find((x) => x.k === 'team').calls, 1);
  assert.equal(r.byTask.find((x) => x.k === 'SC-1').calls, 1); // not counted towards the owner's task
  // A team agent's host fault never holds up the rest.
  const errors = [];
  const t = createTokenUse({ db, read: async (req) => { if (req.endsWith('cole')) throw new Error('sudo refused'); return { calls: [], sessions: {}, max_id: 0 }; }, log: { error: (m) => errors.push(m), log() {} }, now: () => NOW });
  await t.syncOnce();
  assert.match(errors.join(), /cole/);
});

// A team agent retired on the host must not be asked for again: otherwise the app goes on asking
// the ledger bridge for it every 2 minutes, logging 'unknown agent' each time.
const empty = { calls: [], sessions: {}, max_id: 0 };
function fakeLedger({ agents, fail = {} } = {}) {
  const asked = [];
  const read = async (req) => {
    asked.push(req);
    const agent = req.split(' ')[3];
    if (!agent) return agents ? { ...empty, agents } : { ...empty };
    if (fail[agent]) throw new Error(fail[agent]);
    return { ...empty, agent };
  };
  return { asked, read };
}
const askedFor = (asked, agent) => asked.filter((r) => r.split(' ')[3] === agent).length;

test('team agents: only the agents the ledger bridge lists are read; a retired one is never asked for', async () => {
  const w = await world();
  const errors = [];
  const f = fakeLedger({ agents: ['ash'], fail: { cole: 'ledger host: unknown agent', finn: 'ledger host: unknown agent' } });
  const t = createTokenUse({ db: w.db, read: f.read, log: { error: (m) => errors.push(m), log() {} }, now: () => NOW });
  await t.syncOnce();
  await t.syncOnce();
  assert.equal(askedFor(f.asked, 'ash'), 2);
  assert.equal(askedFor(f.asked, 'cole'), 0);
  assert.equal(askedFor(f.asked, 'finn'), 0);
  assert.deepEqual(errors, []);
});

test('team agents: an older bridge with no list - "unknown agent" is taken as retired, read no more, no error', async () => {
  const w = await world();
  const errors = [];
  const notes = [];
  const f = fakeLedger({ fail: { cole: 'ledger host: unknown agent', finn: 'ledger host: unknown agent' } });
  const t = createTokenUse({ db: w.db, read: f.read, log: { error: (m) => errors.push(m), log: (m) => notes.push(m) }, now: () => NOW });
  for (let i = 0; i < 3; i++) await t.syncOnce();
  assert.deepEqual(errors, []);
  assert.equal(askedFor(f.asked, 'cole'), 1, 'asked once, then no more');
  assert.equal(askedFor(f.asked, 'finn'), 1);
  assert.equal(askedFor(f.asked, 'ash'), 3);
  assert.equal(notes.filter((m) => /cole is no longer on the host/.test(m)).length, 1);
  // The app restarting does not bring them back.
  const t2 = createTokenUse({ db: w.db, read: f.read, log: { error: (m) => errors.push(m), log() {} }, now: () => NOW });
  await t2.syncOnce();
  assert.equal(askedFor(f.asked, 'cole'), 1);
});

test('team agents: two agents failing log one line per distinct fault each, not one per sync', async () => {
  const w = await world();
  const errors = [];
  const fail = { cole: 'ledger host: sudo refused', finn: 'ledger host: timed out' };
  const f = fakeLedger({ agents: ['ash', 'cole', 'finn'], fail });
  const t = createTokenUse({ db: w.db, read: f.read, log: { error: (m) => errors.push(m), log() {} }, now: () => NOW });
  for (let i = 0; i < 4; i++) await t.syncOnce();
  assert.equal(errors.length, 2, errors.join('\n'));
  assert.match(errors[0], /token usage \(cole\): ledger host: sudo refused/);
  assert.match(errors[1], /token usage \(finn\): ledger host: timed out/);
  // A different fault is a new line; the same one after a clean read is a new line too.
  fail.cole = 'ledger host: no such file';
  await t.syncOnce();
  delete fail.finn;
  await t.syncOnce();
  fail.finn = 'ledger host: timed out';
  await t.syncOnce();
  assert.equal(errors.length, 4, errors.join('\n'));
});

test('team agents: a retired agent keeps its stored ids and name; a new agent gets its own slot', async () => {
  const w = await world();
  const { db } = w;
  ingestCalls(db, { agent: 'cole', sessions: { 'local-1': { source: 'cron', title: 'Old agent job' } }, calls: [call({ id: 7, session_id: 'local-1', platform: 'cron' })] }, NOW);
  ingestCalls(db, { agent: 'dora', sessions: { 'local-1': { source: 'cron', title: 'Dora job' } }, calls: [call({ id: 7, session_id: 'local-1', platform: 'cron' })] }, NOW);
  ingestCalls(db, { agent: 'dora', sessions: {}, calls: [call({ id: 8, session_id: 'local-1', platform: 'cron' })] }, NOW);
  const ids = db.prepare("SELECT id, session_id FROM token_calls WHERE session_id LIKE '%:local-1' ORDER BY id").all();
  assert.deepEqual(ids, [{ id: 2e12 + 7, session_id: 'cole:local-1' }, { id: 4e12 + 7, session_id: 'dora:local-1' }, { id: 4e12 + 8, session_id: 'dora:local-1' }]);
  assert.equal(attributeSession(db, 'dora:local-1').category, 'team');
  assert.equal(attributeSession(db, 'cole:local-1').category, 'team');
  assert.equal(agentName('cole'), 'Cole');
  assert.equal(agentName('dora'), 'Dora');
});

test('one account is one row under By account, whatever name each agent recorded it under', async () => {
  const w = await world();
  const { db } = w;
  // The same account as the old pool label, a team agent's 'main:' name and its email.
  ingestCalls(db, {
    sessions: w.sessions,
    calls: [
      call({ session_id: 'ttu-task-sc', account: 'claude-backup' }),
      call({ session_id: 'ttu-task-sc', account: 'main:claude-backup' }),
      call({ session_id: 'ttu-task-sc', account: 'backup1@example.com' }),
      call({ session_id: 'ttu-task-sys', account: 'claude-backup-2' }),
      call({ session_id: 'ttu-task-sys', account: 'backup2@example.com' }),
      call({ session_id: 'ttu-task-sys', account: 'ops@example' }),
      call({ session_id: 'ttu-task-sys', account: 'main:ops@example.com' }),
    ],
  }, NOW);
  const r = tokenReport(db, { days: 1, nowMs: NOW });
  const labels = r.byAccount.map((x) => accountLabel(x.k));
  assert.equal(new Set(labels).size, labels.length, `duplicate rows: ${labels.join(', ')}`);
  const row = (email) => r.byAccount.find((x) => accountLabel(x.k) === `Claude - ${email}`);
  assert.equal(row('backup1@example.com').calls, 3);
  assert.equal(row('backup2@example.com').calls, 2);
  assert.equal(row('ops@example.com').calls, 2);
  // The full figure: the merged rows add up to the whole period, cost included.
  const sum = (k) => r.byAccount.reduce((a, x) => a + (x[k] || 0), 0);
  assert.equal(sum('calls'), r.total.calls);
  assert.ok(Math.abs(sum('cost') - r.total.cost) < 1e-9);
  assert.deepEqual(r.byAccount.map((x) => x.cost), [...r.byAccount.map((x) => x.cost)].sort((a, b) => b - a));
  // The page shows each account once.
  const html = tokenUsagePage(r);
  assert.equal(html.split('Claude - backup1@example.com').length - 1, 1);
});
