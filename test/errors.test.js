import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { captureConsole, createErrorLog, fingerprint, normaliseMessage, topFrame } from '../src/errors.js';
import { createTaskService } from '../src/tasks.js';
import { quiet, setup, until, settling } from './helpers.js';

test('repeated errors with different ids, refs and numbers are one group with a count', () => {
  const { db, tasks } = setup();
  tasks.stop();
  let t = Date.parse('2026-10-21T14:00:00Z');
  const errors = createErrorLog({ db, build: 'abc1234', now: () => t });
  const a = errors.record({ source: 'server', kind: 'hermes', message: 'Hermes GET /api/sessions/api_17/messages -> 502: bad gateway', where: 'task view', ref: 'SYS-7' });
  t += 60_000;
  const b = errors.record({ source: 'server', kind: 'hermes', message: 'Hermes GET /api/sessions/api_93/messages -> 502: bad gateway', where: 'task view', ref: 'SYS-8' });
  assert.equal(a, b);
  const other = errors.record({ source: 'browser', kind: 'js', message: 'x is not defined', stack: 'ReferenceError: x is not defined\n    at refresh (https://h/static/app.js?v=1:10:5)' });
  assert.notEqual(other, a);
  const g = errors.group(a);
  assert.equal(g.count, 2);
  assert.equal(g.first_seen, Date.parse('2026-10-21T14:00:00Z'));
  assert.equal(g.last_seen, Date.parse('2026-10-21T14:01:00Z'));
  const [listed] = errors.list({ status: 'new' }).filter((x) => x.id === a);
  assert.equal(listed.first_seen, '21/10/2026 15:00:00 UK'); // UK time (BST)
  assert.deepEqual(listed.recent.map((e) => e.ref), ['SYS-8', 'SYS-7']);
  assert.equal(listed.recent[0].build, 'abc1234');
});

test('fingerprints ignore line numbers and query strings; messages lose their ids', () => {
  assert.equal(normaliseMessage('Run failed for SYS-70 after 3 tries (run_ab12cd)'), 'Run failed for # after # tries (#)');
  assert.equal(topFrame('Error: x\n    at Object.boom (/home/u/app/src/tasks.js:120:9)'), 'Object.boom src/tasks.js');
  assert.equal(topFrame('boom@https://h/static/task.js?v=9:12:3'), 'boom public/task.js');
  const one = fingerprint({ source: 'server', kind: 'log', message: 'oops 1', stack: 'Error\n    at f (/a/src/x.js:1:1)' });
  const two = fingerprint({ source: 'server', kind: 'log', message: 'oops 2', stack: 'Error\n    at f (/a/src/x.js:99:7)' });
  assert.equal(one, two);
});

test('a fixed error that comes back in a later build is new again; ignored stays ignored', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const e1 = createErrorLog({ db, build: 'b1' });
  const id = e1.record({ source: 'server', kind: 'log', message: 'boom' });
  const quietId = e1.record({ source: 'browser', kind: 'fetch', message: 'GET /live-list failed: Load failed' });
  e1.mark([id], { status: 'fixed', note: 'guarded', task_ref: 'SYS-71' });
  e1.mark([quietId], { status: 'ignored' });
  e1.record({ source: 'server', kind: 'log', message: 'boom' }); // same build as the fix: still fixed
  assert.equal(e1.group(id).status, 'fixed');
  const e2 = createErrorLog({ db, build: 'b2' });
  e2.record({ source: 'server', kind: 'log', message: 'boom' });
  e2.record({ source: 'browser', kind: 'fetch', message: 'GET /live-list failed: Load failed' });
  assert.equal(e2.group(id).status, 'new');
  assert.equal(e2.group(id).task_ref, 'SYS-71');
  assert.equal(e2.group(quietId).status, 'ignored');
  assert.equal(e2.group(quietId).count, 2);
  assert.throws(() => e2.mark([id], { status: 'nope' }), /status must be/);
});

// A check of ours hits a rule on purpose and marks that entry ignored. The next hit is somebody's real work.
test('an ignored refusal opens again on its next hit, whoever marked it and with whatever task', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const errors = createErrorLog({ db, build: 'b1' });
  const short = (q) => errors.record({ source: 'server', kind: 'mcp', message: 'task_list: That search text is too short to look up.', where: 'mcp task_list', detail: { tool: 'task_list', args: JSON.stringify({ query: q }) } });
  const id = short('a'); // the check's own
  errors.mark([id], { status: 'ignored', note: 'Deliberate probe after the release.', task_ref: 'SYS-1' });
  assert.equal(errors.group(id).status, 'ignored');
  assert.equal(errors.list({ status: 'new' }).length, 0);
  assert.equal(short('b'), id); // an agent at work
  const [g] = errors.list({ status: 'new' });
  assert.equal(g.id, id);
  assert.equal(g.count, 2);
  assert.match(g.note, /Deliberate probe/); // what the last verdict was stays readable
});

test('an ignored entry seen only in our checks opens again when a person or a real task hits it', async () => {
  const { db, tasks } = setup();
  const errors = createErrorLog({ db, build: 'b1' });
  const blur = (detail) => errors.record({ source: 'browser', kind: 'keyboard', message: 'Text box lost focus', where: '/t/:ref', detail });
  const id = blur({ automated: true });
  const person = blur({ automated: true });
  assert.equal(person, id);
  errors.mark([id], { status: 'ignored', note: 'our scripted blur()' });
  blur({ automated: true }); // the check again
  blur({ ua: 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/145.0.0.0 Safari/537.36' }); // and one that doesn't say so
  assert.equal(errors.group(id).status, 'ignored');
  blur({ ua: 'Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile Safari/537.36' }); // a phone
  assert.equal(errors.group(id).status, 'new');
  // Ignored with a person's hits already looked at: expected noise, it stays so.
  errors.mark([id], { status: 'ignored', note: 'the phone losing signal' });
  blur({ ua: 'Mozilla/5.0 (Linux; Android 10; K) Chrome/159.0.0.0 Mobile Safari/537.36' });
  assert.equal(errors.group(id).status, 'ignored');

  // The same for a failed run on a check's own test task, then on a real one.
  const probe = await tasks.create({ brand: 'SC', title: 'Test: failing run', brief: 'b', start: false, test: true });
  const real = await tasks.create({ brand: 'SC', title: 'Banner order', brief: 'b', start: false });
  tasks.stop();
  const fail = (ref) => errors.record({ source: 'server', kind: 'run', message: 'Run failed: no answer from the model', where: 'run start', ref });
  const run = fail(probe.ref);
  errors.mark([run], { status: 'ignored', note: 'test' });
  fail(probe.ref);
  assert.equal(errors.group(run).status, 'ignored');
  fail(real.ref);
  assert.equal(errors.group(run).status, 'new');
});

test('an empty task_ref takes the task off an entry, so its repeats show again', async () => {
  const { db, tasks } = setup();
  const t = await tasks.create({ brand: 'SC', title: 'A check', brief: 'b', start: false });
  tasks.stop();
  const errors = createErrorLog({ db, build: 'b1' });
  const hit = () => errors.record({ source: 'server', kind: 'mcp', message: 'task_list: too short', where: 'mcp task_list' });
  const id = hit();
  errors.mark([id], { status: 'reviewed', task_ref: t.ref });
  hit();
  assert.equal(errors.group(id).status, 'reviewed'); // its fix task is still on it
  errors.mark([id], { status: 'reviewed', note: 'our own probe' });
  assert.equal(errors.group(id).task_ref, t.ref); // left out: kept
  errors.mark([id], { status: 'reviewed', task_ref: '' });
  assert.equal(errors.group(id).task_ref, null);
  hit();
  assert.equal(errors.group(id).status, 'new');
});

test('only the newest 20 occurrences of a group are kept, the count keeps going', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const errors = createErrorLog({ db });
  let id;
  for (let i = 0; i < 30; i++) id = errors.record({ source: 'server', kind: 'log', message: `tick ${i}` });
  assert.equal(errors.group(id).count, 30);
  assert.equal(errors.events(id, 100).length, 20);
});

test('console.error anywhere in the server is recorded with where it was called from', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const errors = createErrorLog({ db });
  const con = { error() {} };
  const restore = captureConsole(errors, con);
  (function cronSyncFails() {
    con.error('cron sync failed: Hermes GET /api/jobs -> 500: x');
  })();
  con.error(new Error('SqliteError: database is locked'));
  restore();
  const [one, two] = errors.groups().sort((x, y) => x.id - y.id);
  assert.equal(one.kind, 'hermes'); // a Hermes API failure, whoever logged it
  assert.match(one.stack, /cronSyncFails/);
  assert.equal(two.kind, 'db');
});

test('a failed run is recorded against its task', async () => {
  const ctx = setup();
  ctx.tasks.stop();
  const errors = createErrorLog({ db: ctx.db });
  const tasks = createTaskService({ db: ctx.db, adapter: ctx.adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, errors });
  settling(tasks);
  const t = await tasks.create({ brand: 'SC', title: 'TEST run', brief: 'b' });
  ctx.adapter.status.run_1 = { status: 'failed', error: 'model provider failed after retries' };
  await until(() => errors.groups().length > 0);
  const [g] = errors.list();
  assert.equal(g.kind, 'run');
  assert.match(g.message, /Run failed: model provider failed/);
  assert.equal(g.recent[0].ref, t.ref);
  tasks.stop();
});

async function serve(t, { failSeen = false } = {}) {
  const ctx = setup();
  const errors = createErrorLog({ db: ctx.db, build: 'test1' });
  if (failSeen) ctx.tasks.markSeen = () => {
    throw new Error('no such column: seen_at');
  };
  ctx.adapter.messages = async () => {
    throw new Error('Hermes GET /api/sessions/api_1/messages -> 502: bad gateway');
  };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, errors, mcpToken: 'secret', version: 'test1', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, errors, base: `http://127.0.0.1:${server.address().port}` };
}

const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

test('browser reports, route errors, Hermes failures and refused MCP calls are recorded and shown', async (t) => {
  const { base, errors, tasks } = await serve(t, { failSeen: true });
  const task = await tasks.create({ brand: 'SC', title: 'TEST page', brief: 'b', start: false });
  // A browser error, as public/errors.js sends it.
  const r = await fetch(`${base}/api/errors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'js', message: 'Cannot read properties of null (reading \'open\')', stack: 'TypeError: x\n    at refreshLive (https://h/static/app.js?v=1:120:9)', route: `/t/${task.ref}`, action: 'clicked button "Send" (2s before)', build: 'test1', detail: { screen: '390x844' } }),
  });
  assert.equal(r.status, 204);
  // A route that throws: the 500 is recorded once, with the route and the task.
  const page = await fetch(`${base}/t/${task.ref}`);
  assert.equal(page.status, 500);
  // A refused MCP call.
  const bad = await callTool(base, 'task_update', { ref: 'SC-99', summary: 'x' });
  assert.equal(bad.isError, true);
  await until(() => errors.groups().length >= 3);
  const all = errors.list({ status: 'all', events: 20 });
  const browser = all.find((g) => g.source === 'browser');
  assert.equal(browser.where, '/t/:ref');
  assert.equal(browser.recent[0].ref, task.ref);
  assert.equal(browser.recent[0].action, 'clicked button "Send" (2s before)');
  assert.equal(browser.recent[0].detail.screen, '390x844');
  const route = all.filter((g) => g.kind === 'route');
  assert.equal(route.length, 1);
  assert.equal(route[0].where, 'GET /t/:ref');
  assert.equal(route[0].recent[0].ref, task.ref);
  assert.equal(all.filter((g) => g.kind === 'http').length, 0); // not counted twice
  const mcp = all.find((g) => g.kind === 'mcp');
  assert.match(mcp.message, /^task_update: /);
  // The reviewer's tools.
  const listed = await callTool(base, 'errors_list', {});
  assert.equal(listed.data.length, 3);
  // The assistant ignores a refusal its own check caused; the next one to hit it shows as new.
  assert.equal((await callTool(base, 'errors_mark', { ids: [mcp.id], status: 'ignored', note: 'own probe' })).data.marked, 1);
  assert.equal((await callTool(base, 'errors_list', {})).data.some((g) => g.id === mcp.id), false);
  await callTool(base, 'task_update', { ref: 'SC-99', summary: 'y' });
  assert.equal((await callTool(base, 'errors_list', {})).data.some((g) => g.id === mcp.id), true);
  const marked = await callTool(base, 'errors_mark', { ids: [browser.id], status: 'reviewed', task_ref: task.ref, note: 'null check' });
  assert.equal(marked.data.marked, 1);
  // The pages.
  const list = await (await fetch(`${base}/errors`)).text();
  assert.match(list, /Cannot read properties of null/);
  assert.match(list, /Reviewed, fixed or ignored \(1\)/);
  const one = await (await fetch(`${base}/errors/${browser.id}`)).text();
  assert.match(one, /refreshLive/);
  assert.match(one, /TEST page/); // the fix task and the occurrence's task by title
  assert.match(one, /After: clicked button &quot;Send&quot;/);
  assert.match(list, /<script src="\/static\/v\/test1\/errors\.js"><\/script>/);
  assert.match(list, /data-build="test1"/);
});

test('a task page whose steps cannot be loaded records the Hermes failure', async (t) => {
  const { base, errors, tasks } = await serve(t);
  const task = await tasks.create({ brand: 'SC', title: 'TEST steps', brief: 'b' });
  const res = await fetch(`${base}/t/${task.ref}`);
  assert.equal(res.status, 200);
  await until(() => errors.groups().some((g) => g.kind === 'hermes'));
  const g = errors.list().find((x) => x.kind === 'hermes');
  assert.match(g.message, /Task steps not loaded: Hermes GET/);
  assert.equal(g.recent[0].ref, task.ref);
});
