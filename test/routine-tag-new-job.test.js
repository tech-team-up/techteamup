import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createCronSync } from '../src/cronsync.js';
import { quiet, setup } from './helpers.js';

// An agent creates a scheduled job and tags it straight away, as the
// skills say. The routine row only appeared at the next cron sync, so task_type_set with
// brand/tags and no name was refused and the tags were lost. It now reads the job from
// Hermes and makes the routine with the job's own name; only a job id Hermes does not
// list is refused, saying so.
async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

async function callTool(base, name, args) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
}

const fresh = { id: 'aaaa09090001', name: 'TEST free link outreach', schedule_display: '0 9 * * *', enabled: true, next_run_at: '2026-11-28T09:00:00+00:00' };

test("tagging a job created moments ago, before the cron sync has seen it, files it under the job's own name", async (t) => {
  const { base, db, adapter } = await serve(t);
  adapter.jobs = async () => [fresh];
  assert.equal(db.prepare('SELECT id FROM task_types WHERE cron_job_id = ?').get(fresh.id), undefined);
  const r = await callTool(base, 'task_type_set', { cron_job_id: fresh.id, brand: 'HC', tags: ['Content'], project: 'Shop' });
  assert.equal(r.isError, false, r.data);
  assert.equal(r.data.name, 'TEST free link outreach');
  assert.deepEqual(r.data.tags, ['Harbour Coffee', 'Content']);
  assert.equal(r.data.project, 'Shop');
  const row = db.prepare('SELECT name, job_name, schedule, enabled, next_run_at FROM task_types WHERE cron_job_id = ?').get(fresh.id);
  assert.deepEqual({ ...row }, { name: 'TEST free link outreach', job_name: 'TEST free link outreach', schedule: '0 9 * * *', enabled: 1, next_run_at: '2026-11-28T09:00:00+00:00' });
  // A name given with it still wins.
  const named = await callTool(base, 'task_type_set', { cron_job_id: fresh.id, name: 'Trackway outreach' });
  assert.equal(named.data.name, 'Trackway outreach');
  assert.deepEqual(named.data.tags, ['Harbour Coffee', 'Content']);
});

test('the cron sync after an early tag keeps the tags and adds no second routine', async (t) => {
  const { base, db, adapter } = await serve(t);
  adapter.jobs = async () => [fresh];
  await callTool(base, 'task_type_set', { cron_job_id: fresh.id, brand: 'HC', tags: ['Content'] });
  const r = await createCronSync({ db, adapter, log: quiet }).syncJobs();
  assert.equal(r.added, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_types WHERE cron_job_id = ?').get(fresh.id).n, 1);
  const again = await callTool(base, 'task_type_set', { cron_job_id: fresh.id });
  assert.deepEqual(again.data.tags, ['Harbour Coffee', 'Content']);
});

test('a job id Hermes does not list is refused, saying the job does not exist', async (t) => {
  const { base, db, adapter } = await serve(t);
  adapter.jobs = async () => [fresh];
  const r = await callTool(base, 'task_type_set', { cron_job_id: 'bbbb00000000', brand: 'HC' });
  assert.equal(r.isError, true);
  assert.match(r.data, /no scheduled job bbbb00000000/i);
  assert.equal(db.prepare('SELECT id FROM task_types WHERE cron_job_id = ?').get('bbbb00000000'), undefined);
});
