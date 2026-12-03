// SYS-1346: a task list render (every open page's GET /live-list) took ~275 ms of the app's only
// thread on the live data, half of it the Runs tab: what used what today named each owner with a
// full task read (tags, counts, cost, questions, standing approvals), one per owner. Owners are now
// named from one small read for all of them, so a render's cost doesn't grow with how many tasks
// ran today.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { setupRuns, periodStart } from '../src/runs.js';
import { quiet, setup } from './helpers.js';

test("the Runs tab names today's owners without a full task read for each", async (t) => {
  const { db, tasks } = setup();
  setupRuns(db);
  const owners = 60;
  for (let i = 0; i < owners; i++) await tasks.create({ brand: 'HC', project: 'Shop', title: `Owner task ${i}`, brief: 'b', start: false });
  const ids = db.prepare("SELECT id FROM tasks WHERE title LIKE 'Owner task %'").all().map((r) => r.id);
  assert.equal(ids.length, owners);
  const day = periodStart('today');
  const now = Date.now() / 1000;
  const run = db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, last_active, owner_kind, owner_id, owner_key, tokens, cost) VALUES (?, 'main', 'api', '', ?, ?, ?, 'task', ?, ?, 10, 0.5)");
  const use = db.prepare("INSERT INTO usage_days (day, session_id, provider, account, tokens, cost) VALUES (?, ?, 'anthropic', 'a', 10, 0.5)");
  for (const id of ids) {
    run.run(`sys1346-${id}`, `sys1346-${id}`, now - 3600, now - 3500, id, `task:${id}`);
    use.run(day, `sys1346-${id}`);
  }
  const app = createApp({ db, tasks, adapter: null, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // Count full task reads (the task select with its counts and held state) during one render.
  let full = 0;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!/global_held_since/.test(sql) || !/WHERE t\.id = \?\s*$/.test(sql)) return st;
    return new Proxy(st, { get: (o, k) => (k === 'get' ? (...a) => (full++, o.get(...a)) : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  };
  const r = await fetch(`${base}/live-list?path=%2F&tab=runs`);
  db.prepare = prepare;
  assert.equal(r.status, 200);
  const { list } = await r.json();
  // Every owner is still named and linked.
  for (const id of ids) {
    const ref = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(id).ref;
    assert.ok(list.includes(`href="/t/${ref}"`), `owner ${ref} linked`);
  }
  assert.ok(list.includes('Owner task 59'));
  assert.ok(full < 5, `${full} full task reads for ${owners} owners in one render`);
});
