// The same assistant refusal on different tasks is one error group (quoted titles and
// names are detail, not the fault); strategy tools list the live brands and treat products as
// projects inside a workspace; the Waiting refusal for a running worker names the exact next call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createErrorLog, ERRORS_SCHEMA, fingerprint, normaliseMessage, regroup } from '../src/errors.js';
import { setStrategy, strategyScope } from '../src/strategy.js';
import { runInstructions } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { quiet, setup } from './helpers.js';

const WAIT_REFUSAL = (ref, n, title) =>
  `task_update: Can't set ${ref} to Waiting: its worker ${ref}/${n} ("${title}") is still running, so the task is Working. Waiting is only for a named outside person.`;
const BRAND_REFUSAL = (b) => `strategy_get: No brand called "${b}". Use one of: Sample Co, Systems; or "group" for every workspace.`;
const mcpErr = (message) => ({ source: 'server', kind: 'mcp', message, stack: `Error: ${message}\n    at waitingFields (file:///app/src/tasks.js:1495:17)`, where: 'mcp task_update' });

test('the same refusal with different quoted worker titles or brand names is one group', () => {
  assert.equal(normaliseMessage(WAIT_REFUSAL('HC-199', 13, 'Sample Co free link prospects research round (20 Nov)')), normaliseMessage(WAIT_REFUSAL('HC-168', 1, 'Watch for the supplier invoice email to reach Acme Supplies')));
  assert.equal(normaliseMessage(WAIT_REFUSAL('HC-199', 6, "Remove the unsupported 'Acme-accredited'…")), normaliseMessage(WAIT_REFUSAL('SYS-63', 4, "Wait for 1.0.8 on Alex's phone, then offer the test call")));
  assert.equal(normaliseMessage(BRAND_REFUSAL('Harbour Coffee')), normaliseMessage(BRAND_REFUSAL('Harbour & Coffee')));
  assert.equal(fingerprint(mcpErr(WAIT_REFUSAL('HC-199', 13, 'A'))), fingerprint(mcpErr(WAIT_REFUSAL('SYS-38', 14, 'Something else entirely'))));
});

test('genuinely different messages stay apart, and logged JSON keeps its words', () => {
  assert.notEqual(normaliseMessage(WAIT_REFUSAL('HC-1', 1, 'x')), normaliseMessage(BRAND_REFUSAL('x')));
  assert.notEqual(normaliseMessage('No task "SC-1".'), normaliseMessage('No brand called "SC".'));
  assert.notEqual(normaliseMessage('Hermes said {"error":"rate_limited"}'), normaliseMessage('Hermes said {"error":"bad_request"}'));
  assert.notEqual(normaliseMessage('Bad body {"a": "rate_limited"}'), normaliseMessage('Bad body {"a": "bad_request"}'));
  assert.notEqual(normaliseMessage('values ["a", "rate_limited"]'), normaliseMessage('values ["a", "bad_request"]'));
});

test('regroup merges history recorded before the fix into the group seen last, keeping counts and occurrences', () => {
  const db = new Database(':memory:');
  db.exec(ERRORS_SCHEMA);
  const add = db.prepare('INSERT INTO error_groups (fingerprint, source, kind, message, stack, where_at, count, first_seen, last_seen, first_build, last_build, status, task_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const ev = db.prepare('INSERT INTO error_events (group_id, at, message) VALUES (?, ?, ?)');
  const rows = [
    ['old1', WAIT_REFUSAL('HC-199', 6, 'A'), 1, 100, 100, 'reviewed', null],
    ['old2', WAIT_REFUSAL('SYS-63', 4, 'B'), 1, 300, 300, 'reviewed', null],
    ['old3', WAIT_REFUSAL('HC-199', 13, 'C'), 2, 500, 600, 'new', 'SYS-26'],
    ['other', BRAND_REFUSAL('Harbour Coffee'), 1, 200, 200, 'new', null],
  ];
  for (const [fp, m, n, first, last, status, ref] of rows) {
    const id = add.run(fp, 'server', 'mcp', m, mcpErr(m).stack, 'mcp task_update', n, first, last, `b${first}`, `b${last}`, status, ref).lastInsertRowid;
    for (let i = 0; i < n; i++) ev.run(id, last - i, m);
  }
  const moved = regroup(db);
  assert.equal(moved.length, 1);
  const groups = db.prepare('SELECT * FROM error_groups ORDER BY id').all();
  assert.equal(groups.length, 2);
  const merged = groups.find((g) => g.id === 3);
  assert.deepEqual([merged.count, merged.first_seen, merged.last_seen, merged.first_build, merged.status, merged.task_ref], [4, 100, 600, 'b100', 'new', 'SYS-26']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM error_events WHERE group_id = 3').get().n, 4);
  assert.deepEqual(regroup(db), [], 'running it again changes nothing');
  // A new occurrence after the regroup lands in the merged group.
  const log = createErrorLog({ db, build: 'b700', now: () => 700, isOlderBuild: () => false });
  log.record(mcpErr(WAIT_REFUSAL('LL-9', 2, 'Yet another title')));
  assert.equal(db.prepare('SELECT count FROM error_groups WHERE id = 3').get().count, 5);
});

test('the Waiting refusal for a running worker says nothing was applied and names the exact next call', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Gravity Forms patch', brief: 'Patch the estate', start: false });
  createWorkers({ db, adapter: {}, log: quiet }).attach('SC-1', { kind: 'process', id: '4242', title: 'Watch for the reply' });
  db.prepare("UPDATE workers SET status = 'running'").run();
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  assert.throws(
    () => tasks.update('SC-1', { status: 'waiting', summary: 's', waiting_on: 'Jordan at Acme Supplies', check_at: at(1), give_up_at: at(48), owner_action: 'nothing', our_action: 'nothing' }),
    /worker SC-1\/1 \("Watch for the reply"\) is still running, so the task is Working\. Nothing in this update was applied\..*Next: send this update again without status "waiting"; or, only if that worker's job is really over, worker_update\(ref="SC-1", n=1, status="finished"\) and then this update again\./,
  );
  assert.equal(getTask(db, 'SC-1').status, 'working');
  assert.match(runInstructions(getTask(db, 'SC-1'), 'https://x'), /While a worker on the task is still running .* never Waiting: leave the status as it is .* worker_update\(status "finished"\), then set Waiting\./);
});

test('strategy brands: aliases and project names find the brand, writing by a project is refused, unknown names list the live brands', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const brand = db.prepare('SELECT * FROM brands ORDER BY sort, id LIMIT 1').get();
  // The same name with "&" or punctuation differences is the brand.
  const loose = brand.name.replace(' ', ' & ');
  assert.equal(strategyScope(db, loose).name, brand.name);
  assert.equal(strategyScope(db, brand.name.toUpperCase().replace(/ /g, '-')).name, brand.name);
  // A product is a project in a brand: reading by it reads the brand's strategy, writing is refused.
  const t0 = Date.now();
  db.prepare('INSERT INTO projects (brand_id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(brand.id, 'Waiverly', 'waiverly', t0, t0);
  assert.deepEqual(strategyScope(db, 'waiverly'), { brand_id: brand.id, name: brand.name, project: 'Waiverly' });
  assert.throws(() => setStrategy(db, { brand: 'Waiverly', text: 'x' }), new RegExp(`"Waiverly" is a project in ${brand.name}, not a brand.*Nothing was saved.*strategy_get\\(brand="${brand.name}"\\)`));
  // A brand added later is listed in the refusal without any code change.
  db.prepare('INSERT INTO brands (key, name, sort) VALUES (?, ?, ?)').run('ZZQ', 'Zebra Quarters', 99);
  assert.throws(() => strategyScope(db, 'Nope'), /No brand called "Nope"\. Use one of: .*Zebra Quarters; or "group".*project inside a workspace, not a brand/);
});

test('strategy_get and strategy_set descriptions list the brands from the live tag list', async (t) => {
  const ctx = setup();
  ctx.db.prepare('INSERT INTO brands (key, name, sort) VALUES (?, ?, ?)').run('ZZQ', 'Zebra Quarters', 99);
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  const tools = (await res.json()).result.tools;
  const names = ctx.db.prepare('SELECT name FROM brands ORDER BY sort, id').all().map((r) => r.name);
  for (const tool of ['strategy_get', 'strategy_set']) {
    const d = tools.find((x) => x.name === tool).inputSchema.properties.brand.description;
    assert.ok(d.includes(names.join(', ')), `${tool} lists ${names.join(', ')}: ${d}`);
    assert.match(d, /project inside a workspace, not a brand/);
  }
  assert.ok(tools.find((x) => x.name === 'task_create').inputSchema.properties.brand.description.includes(names.join(', ')));
  await assert.rejects(ctx.tasks.create({ brand: 'Waiverly', title: 'x', brief: 'x', start: false }), /Unknown brand "Waiverly"\. Use one of: .*Zebra Quarters\. .*project inside a workspace/);
  const sys = ctx.db.prepare('SELECT * FROM brands ORDER BY sort, id LIMIT 1').get();
  ctx.db.prepare('INSERT INTO projects (brand_id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(sys.id, 'Waiverly', 'waiverly', 1, 1);
  await assert.rejects(ctx.tasks.create({ brand: 'Waiverly', title: 'x', brief: 'x', start: false }), new RegExp(`Unknown brand "Waiverly": it is a project in ${sys.name}, not a brand\\..*Next: brand "${sys.name}", project "Waiverly"\\.`));
  for (const tool of ['projects_list', 'project_set']) {
    const d = tools.find((x) => x.name === tool).inputSchema.properties.brand.description;
    assert.ok(d.includes(names.join(', ')), `${tool}: ${d}`);
  }
  const status = tools.find((x) => x.name === 'task_update').inputSchema.properties.status.description;
  assert.match(status, /While a worker on the task is still running/);
});
