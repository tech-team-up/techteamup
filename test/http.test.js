import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { quiet, setup, WAIT } from './helpers.js';
import { routineHref } from '../src/links.js';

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

async function mcp(base, method, params, token = 'secret') {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

const callTool = async (base, name, args) => {
  const r = await mcp(base, 'tools/call', { name, arguments: args });
  const res = r.body.result;
  return { isError: !!res.isError, data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text) };
};

test('MCP rejects a wrong token and lists the tools', async (t) => {
  const { base } = await serve(t);
  assert.equal((await mcp(base, 'tools/list', {}, 'nope')).status, 401);
  const r = await mcp(base, 'tools/list', {});
  assert.deepEqual(r.body.result.tools.map((x) => x.name).sort(), ['action_request', 'estimates_report', 'feedback_list', 'feedback_mark_reviewed', 'goal_set', 'key_request', 'process_area_set', 'process_link', 'process_run', 'process_set', 'processes_list', 'project_date', 'project_set', 'projects_list', 'rule_set', 'scorecard_set', 'strategy_get', 'strategy_set', 'tag_set', 'tags_list', 'task_create', 'task_get', 'task_list', 'task_message', 'task_note', 'task_pause', 'task_resume', 'task_review_open', 'task_type_set', 'task_update', 'urgent_ask', 'urgent_cancel', 'urgent_wait', 'work_hold']);
  const create = r.body.result.tools.find((x) => x.name === 'task_create');
  assert.match(create.description, /1-2 types of work/);
  assert.deepEqual(create.inputSchema.required.sort(), ['brand', 'brief', 'title']);
});

test('MCP tools work end to end and pages show the task', async (t) => {
  const { base, adapter } = await serve(t);
  const tl = await callTool(base, 'tags_list', {});
  assert.equal(tl.data.brands.length, 5);
  assert.deepEqual(tl.data.routines_to_tag, []); // the seeded routines have a type of work
  assert.deepEqual(tl.data.brands[0], { name: 'Sample Co', key: 'SC', tasks: 0, routines: 1 });
  const c = await callTool(base, 'task_create', { brand: 'SC', tags: ['Content', 'Acme Ltd'], title: 'TEST post', brief: 'Write it' });
  assert.equal(c.data.ref, 'SC-1');
  // A client name among the tags is the project now (clients, events and sites were tags once).
  assert.deepEqual(c.data.tags, ['Sample Co', 'Content']);
  assert.equal(c.data.project, 'Acme Ltd');
  assert.equal(c.data.new_tags, undefined);
  const old = await callTool(base, 'task_create', { brand: 'HC', project: 'Shop', title: 'Old style', brief: 'b', start: false });
  assert.deepEqual(old.data.tags, ['Harbour Coffee']);
  assert.equal(old.data.project, 'Shop');
  assert.equal(adapter.runs.length, 1);
  const u = await callTool(base, 'task_update', { ref: 'SC-1', status: 'needs_you', needs: 'Pick a headline', summary: 'Two headlines ready' });
  assert.equal(u.data.status, 'needs_you');
  const bad = await callTool(base, 'task_update', { ref: 'SC-99', summary: 'x' });
  assert.equal(bad.isError, true);
  const m = await callTool(base, 'task_message', { ref: 'SC-1', text: 'Use the first' });
  assert.equal(m.data.queued, true);
  const l = await callTool(base, 'task_list', { status: 'working' });
  assert.deepEqual(l.data.map((x) => x.ref).sort(), ['HC-1', 'SC-1']);
  const g = await callTool(base, 'task_get', { ref: 'sc-1' });
  assert.equal(g.data.brief, 'Write it');
  const fb = await callTool(base, 'feedback_list', { unreviewed_only: true });
  assert.deepEqual(fb.data.map((x) => [x.task.ref, x.question.needs, x.outcome, x.reply]), [['SC-1', 'Pick a headline', 'answered', 'Use the first']]);
  const mr = await callTool(base, 'feedback_mark_reviewed', { ids: [fb.data[0].id], note: 'fine' });
  assert.deepEqual(mr.data, { reviewed: 1 });
  assert.deepEqual((await callTool(base, 'feedback_list', { unreviewed_only: true })).data, []);
  const tt = await callTool(base, 'task_type_set', { cron_job_id: '000000000002', brand: 'SC', project: 'Press', name: 'Journo requests' });
  assert.deepEqual(tt.data.tags, ['Sample Co', 'Content']); // it keeps its type of work
  assert.equal(tt.data.project, 'Press');
  const tt0 = await callTool(base, 'task_type_set', { cron_job_id: '000000000002', tags: [] });
  assert.deepEqual(tt0.data.tags, ['Sample Co']);
  const untagged = (await callTool(base, 'tags_list', {})).data.routines_to_tag;
  assert.deepEqual(untagged, [{ cron_job_id: '000000000002', name: 'Journo requests', tags: ['Sample Co'] }]);
  const tt2 = await callTool(base, 'task_type_set', { cron_job_id: '000000000002', tags: ['Content'] });
  assert.deepEqual(tt2.data, { cron_job_id: '000000000002', name: 'Journo requests', tags: ['Sample Co', 'Content'], project: 'Press', priority: 'normal' }); // it keeps its project
  const tt3 = await callTool(base, 'task_type_set', { cron_job_id: '000000000002', priority: 'high' });
  assert.equal(tt3.data.priority, 'high'); // a routine's place in the run-slot line
  assert.deepEqual(tt3.data.tags, ['Sample Co', 'Content']);
  const ts = await callTool(base, 'project_set', { name: 'Acme Ltd', rename_to: 'Acme' });
  assert.equal(ts.data.name, 'Acme');
  assert.match((await callTool(base, 'tag_set', { name: 'Acme', kind: 'ref' })).data, /projects now/);
  const tags = await callTool(base, 'task_update', { ref: 'SC-1', add_tags: ['SEO'], remove_tags: 'Acme' });
  assert.deepEqual(tags.data.tags, ['Sample Co', 'Content', 'SEO']);
  const home = await callTool(base, 'task_update', { ref: 'SC-1', remove_tags: ['SC'] });
  assert.match(home.data, /home brand/);
  const f = await callTool(base, 'task_list', { tags: ['Sample Co', 'seo'] });
  assert.deepEqual(f.data.map((x) => x.ref), ['SC-1']);
  // Sessions started before tags still call the old names; they get answers from the new tools.
  const bp = await callTool(base, 'brands_projects', {});
  assert.equal(bp.data.brands.length, 5);
  const pc = await callTool(base, 'project_create', { brand: 'SC', name: 'New client' });
  assert.deepEqual([pc.data.name, pc.data.brand, pc.data.created], ['New client', 'Sample Co', true]);

  adapter.messagesBySession[adapter.runs[0].sessionId] = [
    { role: 'user', content: 'Write it' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'write_file', arguments: '{"path":"/tmp/post.md"}' } }] },
    { role: 'tool', tool_call_id: 'a', content: '{"output":"ok","exit_code":0}' },
  ];
  const inboxPage = await (await fetch(`${base}/`)).text();
  assert.match(inboxPage, /SC-1/);
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /TEST post/);
  assert.match(page, /write_file/);
  assert.match(page, /Use the first/);
  assert.equal((await fetch(`${base}/t/sc-1`, { redirect: 'manual' })).headers.get('location'), '/t/SC-1');
  assert.equal((await fetch(`${base}/search?q=SC-1`, { redirect: 'manual' })).headers.get('location'), '/t/SC-1');
  assert.equal((await fetch(`${base}/t/XX-1`)).status, 404);
});

test('the owner can message a task from the page', async (t) => {
  const { base, adapter, tasks } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'T', brief: 'b', start: false });
  const r = await fetch(`${base}/t/HC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'hello' }) });
  assert.equal(r.status, 200);
  assert.equal(adapter.runs[0].input, 'hello');
  const p = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.equal(p.running, true);
});

test('a message sent while the assistant works comes back with the whole queue, oldest first, shown above unsent ones', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'T', brief: 'b' });
  const post = (text) => fetch(`${base}/t/HC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text }) }).then((r) => r.json());
  const a = await post('first extra');
  const b = await post('second extra');
  assert.equal(a.queued, true);
  assert.equal(b.queued, true);
  assert.ok(b.queue.indexOf('first extra') >= 0 && b.queue.indexOf('first extra') < b.queue.indexOf('second extra'));
  assert.match(b.queue, />Queued</);
  const p = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.equal(p.queue, b.queue);
  // Messages still sending sit below the queued ones, so the thread reads in the order sent.
  const html = await (await fetch(`${base}/t/HC-1`)).text();
  assert.ok(html.indexOf('data-part="live"') < html.indexOf('data-part="queue"') && html.indexOf('data-part="queue"') < html.indexOf('data-part="outbox"'));
});

test('opening a task again between runs reuses its history; after a run it is read afresh', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'T', brief: 'b', start: false });
  let reads = 0;
  const read = adapter.messages;
  adapter.messages = async (sid) => (reads++, read(sid));
  await fetch(`${base}/t/HC-1/pane`);
  await fetch(`${base}/t/HC-1/pane?peek=1`);
  await fetch(`${base}/t/HC-1/partial`);
  assert.equal(reads, 1);
  // A run starts and ends (each marks the task updated): the next open reads the history again.
  db.prepare('UPDATE tasks SET updated_at = ? WHERE ref = ?').run(Date.now() + 5, 'HC-1');
  await new Promise((r) => setTimeout(r, 10));
  await fetch(`${base}/t/HC-1/pane`);
  assert.equal(reads, 2);
});

test('a task fetched ahead (pointer resting on its row) is not marked seen until it is opened', async (t) => {
  const { base, tasks, db } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'T', brief: 'b', start: false });
  const seen = () => db.prepare("SELECT seen_at FROM tasks WHERE ref = 'HC-1'").get().seen_at || 0;
  const before = seen();
  const peek = await (await fetch(`${base}/t/HC-1/pane?peek=1`)).json();
  assert.match(peek.html, /data-task-root/);
  assert.equal(seen(), before);
  await fetch(`${base}/t/HC-1/partial`);
  assert.ok(seen() > before);
});

test('Inbox has one tab per status with counts; only the chosen tab shows, and the choice is remembered', async (t) => {
  const { base, tasks, db } = await serve(t);
  for (const title of ['Open one', 'Busy one', 'Busy two', 'Parked one', 'Done this week', 'Done last month']) await tasks.create({ brand: 'SC', project: 'Content', title, brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Other brand done', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one' });
  tasks.update('SC-2', { status: 'working', summary: 'x' });
  tasks.update('SC-3', { status: 'working', summary: 'x' });
  tasks.update('SC-4', { status: 'waiting', ...WAIT(), summary: 'x' });
  tasks.update('SC-5', { status: 'done', result: 'ok' });
  tasks.update('SC-6', { status: 'done', result: 'ok' });
  tasks.update('HC-1', { status: 'done', result: 'ok' });
  db.prepare("UPDATE tasks SET done_at = ? WHERE ref = 'SC-5'").run(Date.now() - 3 * 86400000);
  db.prepare("UPDATE tasks SET done_at = ? WHERE ref = 'SC-6'").run(Date.now() - 30 * 86400000);
  const panel = (html, s) => html.match(new RegExp(`<section class="tabpanel"[^>]*data-panel="${s}"[^>]*>([\\s\\S]*?)</section>`));
  const tabOf = (html, s) => html.match(new RegExp(`<a class="tab tab-${s}[^"]*"[^>]*aria-selected="(true|false)"[^>]*>.*?<span class="tab-n">(\\d+)</span>`));

  // Default: Needs you is the open tab; every tab carries its count.
  const html = await (await fetch(`${base}/`)).text();
  assert.deepEqual(['needs_you', 'working', 'waiting', 'done'].map((s) => tabOf(html, s).slice(1)), [['true', '1'], ['false', '2'], ['false', '1'], ['false', '3']]);
  assert.doesNotMatch(panel(html, 'needs_you')[0], /^<section[^>]* hidden>/);
  for (const s of ['working', 'waiting', 'done']) assert.match(panel(html, s)[0], /^<section[^>]* hidden>/);
  assert.match(panel(html, 'needs_you')[1], /Open one/);
  assert.match(panel(html, 'waiting')[1], /Parked one/);
  // Done lists every done task, newest first (not only the last week).
  const done = panel(html, 'done')[1];
  assert.ok(done.indexOf('Other brand done') < done.indexOf('Done this week') && done.indexOf('Done this week') < done.indexOf('Done last month'));

  // Choosing a tab by link sets the cookie; with the cookie, that tab opens next time and in live refreshes.
  const r = await fetch(`${base}/?tab=done`);
  assert.match(r.headers.get('set-cookie'), /inbox_tab=done/);
  const cookie = { Cookie: 'inbox_tab=working' };
  assert.equal(tabOf(await (await fetch(`${base}/`, { headers: cookie })).text(), 'working')[1], 'true');
  const live = await (await fetch(`${base}/live-list?path=%2F`, { headers: cookie })).json();
  assert.equal(tabOf(live.list, 'working')[1], 'true');
  assert.match(panel(live.list, 'needs_you')[0], /^<section[^>]* hidden>/);
  assert.equal(tabOf(await (await fetch(`${base}/inbox`, { headers: cookie })).text(), 'working')[1], 'true');
  // A bad value falls back to Needs you.
  assert.equal(tabOf(await (await fetch(`${base}/`, { headers: { Cookie: 'inbox_tab=nope' } })).text(), 'needs_you')[1], 'true');

  // Counts follow the tag filter, and tab links keep it.
  const filtered = await (await fetch(`${base}/?tags=sample-co`)).text();
  assert.equal(tabOf(filtered, 'done')[2], '2');
  assert.match(filtered, /href="\/\?tags=sample-co&amp;tab=done"|href="\/\?tags=sample-co&tab=done"/);

  // Empty tab says so plainly.
  tasks.update('SC-1', { status: 'working', summary: 'x' });
  assert.match(panel(await (await fetch(`${base}/`)).text(), 'needs_you')[1], /Nothing needs you/);

  await tasks.message('SC-5', 'One more change please');
  const live2 = await (await fetch(`${base}/inbox`)).text();
  assert.match(live2, /class="row is-live[^"]*" href="\/t\/SC-5"/);
});

test('Upcoming tab lists scheduled routines at their next run, soonest first, the next one marked', async (t) => {
  // Midday: a next run past midnight is headed 'Tomorrow, in 30 min', so near midnight the heading reads differently.
  t.mock.timers.enable({ apis: ['Date'], now: new Date().setUTCHours(12, 0, 0, 0) });
  const { base, db } = await serve(t);
  const types = db.prepare('SELECT id, name FROM task_types ORDER BY id').all();
  assert.ok(types.length >= 2);
  const href = (id) => routineHref(db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?').get(id));
  const at = (min) => new Date(Date.now() + min * 60_000).toISOString();
  const set = db.prepare('UPDATE task_types SET enabled = ?, next_run_at = ?, last_status = ? WHERE id = ?');
  // A later one, a sooner one, and a paused one (left out even though it has a time).
  set.run(1, at(185), 'ok', types[0].id);
  set.run(1, at(30), 'ok', types[1].id);
  const paused = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at) VALUES ('Paused thing', 'pausedjob01', 0, ?)").run(at(10)).lastInsertRowid;
  const removed = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, next_run_at, last_status) VALUES ('Removed thing', 'removedjob1', 1, ?, 'removed')").run(at(5)).lastInsertRowid;
  const tab = (html) => html.match(/<a class="tab tab-upcoming[^"]*"[^>]*aria-selected="(true|false)"[^>]*>.*?<span class="tab-n">(\d+)<\/span>/);
  const panel = (html) => html.match(/<section class="tabpanel"[^>]*data-panel="upcoming"[^>]*>([\s\S]*?)<\/section>/);

  // Not the default tab, but present with its count.
  const home = await (await fetch(`${base}/`)).text();
  assert.deepEqual(tab(home).slice(1), ['false', '2']);
  assert.match(panel(home)[0], /^<section[^>]* hidden>/);

  const r = await fetch(`${base}/?tab=upcoming`);
  assert.match(r.headers.get('set-cookie'), /inbox_tab=upcoming/);
  const html = await r.text();
  assert.equal(tab(html)[1], 'true');
  const body = panel(html)[1];
  assert.doesNotMatch(body, /Paused thing|Removed thing/);
  assert.doesNotMatch(body, new RegExp(`(${href(paused)}|${href(removed)})"`));
  // Soonest first; only the soonest is Next, with how long until it runs; each row opens its routine.
  const soon = body.indexOf(`${href(types[1].id)}"`);
  const later = body.indexOf(`${href(types[0].id)}"`);
  assert.ok(soon > -1 && later > soon);
  // The next run gets its own highlighted group, headed with how long until it runs; the rest follow by day.
  assert.match(body, new RegExp(`^<h3 class="up-day up-next-h">Next · in (29|30) min</h3><div class="rows up-next"><a class="row up-row" href="${href(types[1].id)}">`));
  assert.equal((body.match(/class="rows up-next"/g) || []).length, 1);
  assert.doesNotMatch(body.slice(body.indexOf('up-next">'), body.indexOf('</div>')), new RegExp(`${href(types[0].id)}"`));
  // UK time, with the full time on hover, under a UK day heading.
  const uk = new Date(Date.now() + 30 * 60_000).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  assert.match(body, new RegExp(`<time class="up-t"[^>]*title="[^"]*(BST|GMT)"[^>]*>${uk}</time>`));
  assert.match(body, /<h3 class="up-day">(Later today|Tomorrow)<\/h3>/);
  // The workspace shows on the row as its tile.
  assert.match(body.slice(soon, later), /class="ws-marks" title="Sample Co"/); // the workspace tile, not text tags
  assert.doesNotMatch(body.slice(soon, later), /class="tags"/);

  // The live refresh keeps the tab (cookie) and shows the same list.
  const live = await (await fetch(`${base}/live-list?path=%2F`, { headers: { Cookie: 'inbox_tab=upcoming' } })).json();
  assert.equal(tab(live.list)[1], 'true');

  // A tag filter narrows it like every other tab.
  const tag = db.prepare("SELECT t.slug FROM tags t JOIN type_tags x ON x.tag_id = t.id WHERE x.type_id = ? AND t.kind = 'brand'").get(types[1].id);
  assert.ok(tag);
  const f = panel(await (await fetch(`${base}/?tags=${tag.slug}&tab=upcoming`)).text())[1];
  assert.match(f, new RegExp(`${href(types[1].id)}"`));
  assert.doesNotMatch(f, new RegExp(`${href(types[0].id)}"`));

  // Nothing scheduled: says so plainly.
  db.prepare('UPDATE task_types SET enabled = 0').run();
  const none = await (await fetch(`${base}/?tab=upcoming`)).text();
  assert.equal(tab(none)[2], '0');
  assert.match(panel(none)[1], /Nothing is scheduled/);
});

test('old brand and project links open the same work as a tag filter; routine pages render', async (t) => {
  const { base, db } = await serve(t);
  const loc = async (p) => (await fetch(`${base}${p}`, { redirect: 'manual' })).headers.get('location');
  assert.equal(await loc('/b/SC'), '/w/sample-co'); // a workspace opens its own page
  assert.equal(await loc('/b/nope'), '/overview');
  db.prepare("INSERT INTO project_link_tags (project_id, tag_id) SELECT 7, id FROM tags WHERE name IN ('Content', 'Sample Co')").run();
  assert.equal(await loc('/p/7'), '/?tags=sample-co,content');
  db.prepare("DELETE FROM tags WHERE name = 'Content'").run(); // a tag that is gone leaves the brand
  assert.equal(await loc('/p/7'), '/?tags=sample-co');
  assert.equal(await loc('/p/999'), '/');
  const tt = db.prepare('SELECT id FROM task_types LIMIT 1').get();
  assert.equal((await fetch(`${base}/type/${tt.id}`)).status, 200);
});

test("steps without wording get the assistant's labels, then show them on the page", async (t) => {
  const ctx = setup();
  const { createLabeller } = await import('../src/labeller.js');
  ctx.adapter.complete = async () => '{"steps":[{"from":0,"to":1,"label":"Logged into the WordPress site"}]}';
  const labeller = createLabeller({ db: ctx.db, adapter: ctx.adapter, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, labeller, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'T', brief: 'b', start: false });
  const sid = getTask(ctx.db, 'SYS-1').session_id;
  ctx.adapter.messagesBySession[sid] = [
    { role: 'user', content: 'b' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', function: { name: 'browser_navigate', arguments: '{"url":"https://wp.test/wp-admin"}' } }] },
    { role: 'tool', tool_call_id: 'a', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'b', function: { name: 'terminal', arguments: '{"command":"date"}' } }] },
    { role: 'tool', tool_call_id: 'b', content: 'Tue' },
  ];
  const first = await (await fetch(`${base}/t/SYS-1/partial`)).json();
  assert.equal(first.labelling, true);
  assert.match(first.thread, /Opened wp.test in the browser/);
  for (let i = 0; i < 50 && labeller.isQueued(sid); i++) await new Promise((r) => setTimeout(r, 10));
  const second = await (await fetch(`${base}/t/SYS-1/partial`)).json();
  assert.equal(second.labelling, false);
  assert.match(second.thread, /Logged into the WordPress site/);
  assert.doesNotMatch(second.thread, /Opened wp.test/);
});

test("routines page shows the job's own last run, not the newest transcript", async (t) => {
  const { base, db } = await serve(t);
  const tt = db.prepare("SELECT * FROM task_types WHERE cron_job_id IS NOT NULL LIMIT 1").get();
  db.prepare('UPDATE task_types SET last_run_at = ? WHERE id = ?').run(new Date(Date.now() - 5 * 60_000).toISOString(), tt.id);
  db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at) VALUES (?, ?, ?)').run(`cron_${tt.cron_job_id}_20261019_193100`, tt.cron_job_id, Date.now() / 1000 - 15 * 3600);
  const html = await (await fetch(`${base}/routines`)).text();
  assert.match(html, />ran 5m ago</);
  assert.doesNotMatch(html, /15h ago/);
});

test('a task the owner has not opened since the assistant changed it is marked new until opened', async (t) => {
  const { base, tasks, db } = await serve(t);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Fresh', brief: 'b', start: false });
  assert.match(await (await fetch(`${base}/inbox`)).text(), /row-title"><i class="new-dot"/);
  await fetch(`${base}/t/SC-1`);
  assert.doesNotMatch(await (await fetch(`${base}/inbox`)).text(), /new-dot/);
  tasks.update('SC-1', { summary: 'The assistant moved it on' });
  assert.match(await (await fetch(`${base}/inbox`)).text(), /new-dot/);
  const live = await (await fetch(`${base}/live-list?path=/`)).json();
  assert.match(live.list, /Fresh/);
  assert.equal(live.counts.total, 0);
  const m = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.equal(m.display, 'standalone');
  assert.equal(db.prepare("SELECT seen_at > 0 AS s FROM tasks WHERE ref = 'SC-1'").get().s, 1);
});

test('a decision shows its full context next to the action on the task page; the inbox card keeps the buttons but not the context', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Email', brief: 'b', start: false });
  const body = 'Line one of the email.\nLine two with **bold**.';
  tasks.update('SC-1', { status: 'needs_you', needs: 'Send this draft?', context: `Subject: Hi\n\n${body}`, action: 'Send the email' });
  assert.match(await (await fetch(`${base}/t/SC-1`)).text(), /<div class="context"><div class="ctx-body">Subject: Hi\n\nLine one of the email.\nLine two with <strong>bold<\/strong>.<\/div>/);
  // The inbox card: no scrolling context box (it made the list long, with a second scroll bar).
  assert.doesNotMatch(await (await fetch(`${base}/inbox`)).text(), /class="context"/);
  for (const html of [await (await fetch(`${base}/t/SC-1`)).text(), await (await fetch(`${base}/inbox`)).text()]) {
    assert.match(html, /<button class="btn primary" name="text" value="Go ahead: Send the email">Send the email<\/button>/);
    assert.match(html, /value="I&#39;ll do it myself: Send the email">I&#39;ll do it<\/button>/);
    assert.match(html, /data-reply>Reply<\/a>/);
    assert.doesNotMatch(html, /<details class="know/);
  }
  // The task page offers Show all under the context; the inbox card doesn't need it.
  assert.match(await (await fetch(`${base}/t/SC-1`)).text(), /<\/div><\/div><button type="button" class="ctx-toggle" data-ctx-toggle><span class="ctx-more">Show all<\/span><span class="ctx-less">Show less<\/span><\/button>/);
  assert.doesNotMatch(await (await fetch(`${base}/inbox`)).text(), /data-ctx-toggle/);
  const r = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: "I'll do it myself: Send the email" }) });
  assert.equal(r.status, 200);
  assert.doesNotMatch(await (await fetch(`${base}/t/SC-1`)).text(), /class="context"/);
});

test('MCP: the assistant cannot set Done; finished work goes to Ready for review with result and purpose', async (t) => {
  const { base } = await serve(t);
  const tools = (await mcp(base, 'tools/list', {})).body.result.tools;
  const enumOf = (name) => tools.find((x) => x.name === name).inputSchema.properties.status.enum;
  assert.deepEqual(enumOf('task_update'), ['needs_you', 'review', 'working', 'waiting']);
  assert.deepEqual(enumOf('task_list'), ['needs_you', 'review', 'working', 'waiting', 'done']);
  assert.match(tools.find((x) => x.name === 'task_update').description, /PURPOSE of the request/);
  // needs states its limit in the schema so an assistant can get it right first time.
  assert.match(tools.find((x) => x.name === 'task_update').inputSchema.properties.needs.description, /one line of 300 characters at most/);
  const c = await callTool(base, 'task_create', { brand: 'SC', tags: ['Content'], title: 'TEST spec', brief: 'Write the spec', start: false });
  const ref = c.data.ref;
  // review needs what was delivered and what it was for.
  assert.match((await callTool(base, 'task_update', { ref, status: 'review', purpose: 'x', next_step: 'nothing' })).data, /result is missing/);
  assert.match((await callTool(base, 'task_update', { ref, status: 'review', result: 'Spec written', next_step: 'nothing' })).data, /purpose is missing/);
  // Something still left for the owner is Needs you, not review.
  const left = await callTool(base, 'task_update', { ref, status: 'done', result: 'Spec written', left_for_owner: 'Check the spec and send it to Jordan' });
  assert.equal(left.isError, true);
  assert.match(left.data, /Not ready for review.*needs_you/);
  assert.equal((await callTool(base, 'task_get', { ref })).data.status, 'working');
  // A finished step with more to come is a step confirmation, never the review card.
  const step = await callTool(base, 'task_update', { ref, status: 'review', result: 'Audit done', purpose: 'p', next_step: 'Rebuild the site on WordPress (own task)' });
  assert.equal(step.isError, true);
  assert.match(step.data, /Not ready for review: the request goes on \("Rebuild the site on WordPress \(own task\)"\).*needs_you.*action = the next step/);
  // Saying nothing about what comes next is refused too, with how to say it.
  const silent = await callTool(base, 'task_update', { ref, status: 'review', result: 'Doc link', purpose: 'p' });
  assert.equal(silent.isError, true);
  assert.match(silent.data, /next_step is missing.*next_step: "nothing".*step confirmation/);
  assert.equal((await callTool(base, 'task_get', { ref })).data.status, 'working');
  assert.match(tools.find((x) => x.name === 'task_update').description, /STEP is not a finished task/);
  const sent = await callTool(base, 'task_update', { ref, status: 'review', summary: 'Spec sent', result: 'Doc link', purpose: 'Wanted: the developer building it. Now: he has the spec and started.', next_step: 'nothing' });
  assert.equal(sent.data.status, 'review');
  assert.equal(sent.data.status_label, 'Ready for review');
  assert.equal(sent.data.purpose, 'Wanted: the developer building it. Now: he has the spec and started.');
  // Approved by the owner: a later done/review call edits the result but doesn't undo the approval.
  await fetch(`${base}/t/${ref}/approve`, { method: 'POST', headers: { Accept: 'application/json' } });
  const edit = await callTool(base, 'task_update', { ref, status: 'done', result: 'Doc link (v2)' });
  assert.equal(edit.isError, false);
  assert.equal(edit.data.status, 'done');
  assert.equal(edit.data.result, 'Doc link (v2)');
});

test('agents started before the review step: their done is taken as Ready for review, alerted once', async (t) => {
  const { base, sent } = await serve(t);
  for (const status of ['done', 'Done', 'completed']) {
    const ref = (await callTool(base, 'task_create', { brand: 'SC', title: `TEST old agent ${status}`, brief: 'b', start: false })).data.ref;
    sent.length = 0;
    // An old agent's call: done with left_for_owner, no purpose (its tool list has none).
    const r = await callTool(base, 'task_update', { ref, status, summary: 'Sheet built', result: 'https://x.test/sheet', left_for_owner: 'nothing' });
    assert.equal(r.isError, false, r.data);
    assert.equal(r.data.status, 'review');
    assert.equal(sent.length, 1);
    assert.match(sent[0], new RegExp(`^TEST old agent ${status} is ready for your review: Sheet built\n`));
    // Saying it again doesn't alert twice.
    await callTool(base, 'task_update', { ref, status: 'done', summary: 'Sheet built, checked', result: 'https://x.test/sheet', left_for_owner: 'nothing' });
    assert.equal(sent.length, 1);
  }
  // Other spellings of the new status are understood too.
  const ref = (await callTool(base, 'task_create', { brand: 'SC', title: 'TEST spelling', brief: 'b', start: false })).data.ref;
  assert.equal((await callTool(base, 'task_update', { ref, status: 'Ready for review', result: 'r', purpose: 'p', next_step: 'nothing' })).data.status, 'review');
  assert.equal((await callTool(base, 'task_list', { status: 'Ready for review' })).data.length, 4);
});

test('Ready for review: its own tab and cards; Approve makes it Done quietly; Not done sends the words back to Working', async (t) => {
  const { base, tasks, db, adapter, sent } = await serve(t);
  await tasks.create({ brand: 'SC', title: 'Shortlist for hiring', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Page rewrite', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'review', summary: 'Sheet built and sent', result: 'Sheet: https://x.test/s', purpose: 'Wanted: advisors hired. Now: shortlist called, two picked.' });
  tasks.update('SC-2', { status: 'review', summary: 'Page live', result: 'https://x.test/p', purpose: 'Wanted: the page ranking. Now: live and indexed.' });
  assert.equal(sent.length, 2);
  await tasks.create({ brand: 'SC', title: 'A question', brief: 'b', start: false });
  tasks.update('SC-3', { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'], notify: false });
  const html = await (await fetch(`${base}/`)).text();
  // Review is part of Needs you: no tab of its own, counted in, questions first then reviews.
  assert.doesNotMatch(html, /tab-review/);
  assert.match(html, /<a class="tab tab-needs_you[^"]*"[^>]*aria-selected="true"[^>]*><span class="tab-l" data-l="Needs you">Needs you<\/span><span class="tab-n">3<\/span>/);
  const panel = html.match(/data-panel="needs_you"[^>]*>([\s\S]*?)<\/section>/)[1];
  assert.ok(panel.indexOf('A question') < panel.indexOf('<h3 class="needs-sub">Ready for your review</h3>'));
  assert.ok(panel.indexOf('Ready for your review</h3>') < panel.indexOf('Shortlist for hiring'));
  // The run through them: questions, then reviews, and where a task now stands.
  const q = await (await fetch(`${base}/queue?cur=SC-1`)).json();
  const { card, ...rest } = q;
  assert.deepEqual(rest, { refs: ['SC-3', 'SC-2', 'SC-1'], status: 'review', snoozed: false });
  assert.match(card, /^[\w-]{16}$/, 'which card it is');
  assert.match(await (await fetch(`${base}/t/SC-1`)).text(), /<div class="qrun" data-qrun hidden>[\s\S]*?data-skip>Skip for now/);
  tasks.update('SC-3', { status: 'working', summary: 'x' });
  assert.match(panel, /<article class="card decision review[^"]*"/);
  assert.match(panel, /<form class="answer approve" method="post" action="\/t\/SC-1\/approve"/);
  assert.match(panel, /href="\/t\/SC-1#notdone" data-task="SC-1" data-reply data-notdone>Not done<\/a>/);
  assert.doesNotMatch(panel, /class="context"/);
  assert.match(await (await fetch(`${base}/t/SC-1`)).text(), /<strong>What it was for<\/strong>\nWanted: advisors hired/);
  // The inbox count counts work waiting for the owner's review.
  assert.equal((await (await fetch(`${base}/live-list?path=%2F`)).json()).counts.total, 2);
  // Task page: the review card with the same two answers.
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /class="task has-decision[ "]/);
  assert.match(page, /<section class="know k-review decide-card review-card"><p class="call">[\s\S]*?Ready for your review/);
  // The card says it, so no status pill squeezes the title.
  assert.doesNotMatch(page.match(/<div class="title-row">[\s\S]*?<\/div>/)[0], /class="pill/);

  // Approve: Done, no alert, read, no run.
  const runs = adapter.runs.length;
  const r = await fetch(`${base}/t/SC-1/approve`, { method: 'POST', headers: { Accept: 'application/json' } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).status, 'done');
  const done = getTaskRow(db, 'SC-1');
  assert.equal(done.status, 'done');
  assert.ok(done.seen_at > done.updated_at);
  assert.equal(sent.length, 2);
  assert.equal(adapter.runs.length, runs);
  // Only work in review can be approved.
  assert.equal((await fetch(`${base}/t/SC-1/approve`, { method: 'POST', headers: { Accept: 'application/json' } })).status, 200);
  tasks.update('SC-2', { status: 'working', summary: 'x' });
  assert.equal((await fetch(`${base}/t/SC-2/approve`, { method: 'POST', headers: { Accept: 'application/json' } })).status, 409);
  tasks.update('SC-2', { status: 'review', result: 'https://x.test/p' });

  // Not done: the owner's words go to the task's own session and it is Working again.
  const m = await fetch(`${base}/t/SC-2/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Not done: the meta description is still the old one' }) });
  assert.equal(m.status, 200);
  assert.equal(getTaskRow(db, 'SC-2').status, 'working');
  const last = adapter.runs.at(-1);
  assert.equal(last.sessionId, getTaskRow(db, 'SC-2').session_id);
  assert.equal(last.input, 'Not done: the meta description is still the old one');
});

const getTaskRow = (db, ref) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);

test('quick answers sit in one tinted box with their buttons; the sidebar can fold away and the inbox column grows', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'SC', title: 'Decide', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Pick', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Check', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Send it?', context: 'Body', action: 'Send the email' });
  tasks.update('SC-2', { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
  tasks.update('SC-3', { status: 'review', result: 'r', purpose: 'p' });
  for (const [ref, kind] of [['SC-1', 'k-needs_you'], ['SC-2', 'k-needs_you'], ['SC-3', 'k-review']]) {
    const top = (await (await fetch(`${base}/t/${ref}`)).text()).match(/<header class="task-top"[\s\S]*?<\/header>/)[0];
    const box = top.match(new RegExp(`<div class="decide-box ${kind}"[^>]*>([\\s\\S]*)</div>`));
    assert.ok(box, `${ref} has its tinted box`);
    assert.match(box[1], /<form class="answer/, `${ref}'s buttons are inside the box`);
  }
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /<button type="button" class="side-toggle" data-side-toggle aria-label="Hide the sidebar"/);
  assert.match(html, /<nav class="side-nav main-nav">/);
  assert.match(html, /localStorage\.getItem\('side'\)==='hidden'\)document\.documentElement\.dataset\.side='hidden'/);
  const css = await (await fetch(`${base}/static/app.css`)).text();
  assert.match(css, /grid-template-columns: var\(--side-w, 248px\) var\(--list-w, minmax\(360px, 3fr\)\) minmax\(0, 4fr\)/);
  assert.match(css, /:root\[data-side='hidden'\] \.app \{ grid-template-columns: 64px var\(--list-w/);
  // Drag handles on both column edges (only the sidebar one on wide pages), saved widths applied before paint.
  assert.match(html, /<div class="col-resize" data-resize="side" role="separator"/);
  assert.match(html, /<div class="col-resize" data-resize="list" role="separator"/);
  assert.match(html, /localStorage\.getItem\('listW'\)/);
  const wideHtml = await (await fetch(`${base}/routines`)).text();
  assert.match(wideHtml, /data-resize="side"/);
  assert.doesNotMatch(wideHtml, /data-resize="list"/);
  assert.match(css, /\.card-act \{[^}]*background: var\(--act-amber\)/);
  assert.match(css, /\.card\.review \.card-act \{[^}]*background: var\(--act-cyan\)/);
});

test('phone layout: the task page is pinned to the screen edges and the keyboard resizes the page', async (t) => {
  const { base } = await serve(t);
  const html = await (await fetch(`${base}/login`)).text();
  assert.match(html, /<meta name="viewport" content="[^"]*interactive-widget=resizes-content/);
  const css = await (await fetch(`${base}/static/app.css`)).text();
  const phone = css.slice(css.indexOf('@media (max-width: 1099px)'));
  assert.match(phone, /\.task \{ position: fixed; inset: 0; height: auto; \}/);
  // The header gives way (scrolls) for every task, decisions included, so the conversation and message box always fit.
  assert.match(phone, /\.task \.task-top \{ flex: 0 1 auto; min-height: 0; overflow-y: auto;/);
  assert.doesNotMatch(phone.slice(0, phone.indexOf('}\n}')), /\.task\.has-decision/);
  // A decision's context on the task page stays compact (first lines, then Show all).
  assert.match(css, /\.task-top \.decide-card \.context:not\(\.all\) \.ctx-body \{ display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 6;/);
  assert.match(phone, /\.task-top \.decide-card \.context:not\(\.all\) \.ctx-body \{ -webkit-line-clamp: 5;/);
});

test('question mode end to end: task_update with questions over MCP, the page, answers, back, skip and task_get', async (t) => {
  const { base, adapter } = await serve(t);
  await callTool(base, 'task_create', { brand: 'SC', tags: ['SEO'], title: 'TEST decisions', brief: 'b', start: false });
  const u = await callTool(base, 'task_update', {
    ref: 'SC-1', status: 'needs_you', needs: 'Two decisions', summary: 's',
    questions: [{ question: 'Colour?', context: 'Blue sells 2x red.', options: ['Blue', 'Red'], recommended: 'Blue' }, { question: 'Size?', options: ['S', 'L'] }],
  });
  assert.equal(u.isError, false, u.data);
  assert.equal(u.data.questions.total, 2);
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /Question 1 of 2/);
  assert.match(page, /Blue sells 2x red\./);
  assert.match(page, /Blue<span class="rec">Recommended<\/span>/);
  const post = (path, body) => fetch(`${base}/t/SC-1/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await (await post('message', { text: 'Red' })).json(), { ref: 'SC-1', queued: false, answered: true });
  assert.match(await (await fetch(`${base}/t/SC-1`)).text(), /Question 2 of 2/);
  assert.deepEqual(await (await post('question', { move: 'back' })).json(), { ref: 'SC-1', position: 1 });
  assert.equal((await post('question', { move: 'sideways' })).status, 400);
  // A plain form post (no JS) goes back to the task page.
  const form = await fetch(`${base}/t/SC-1/question`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'move=skip', redirect: 'manual' });
  assert.equal(form.status, 303);
  const g = await callTool(base, 'task_get', { ref: 'SC-1' });
  assert.equal(g.data.questions.position, 2);
  assert.equal(g.data.questions.items[0].answer, 'Red');
  const fin = await post('question', { move: 'skip' });
  assert.equal((await fin.json()).finished, true);
  assert.equal(adapter.runs.length, 1);
  assert.match(adapter.runs[0].input, /1\. Colour\?\nAnswer: Red\n\n2\. Size\?\nAnswer: Skipped/);
  const g2 = await callTool(base, 'task_get', { ref: 'SC-1' });
  assert.equal(g2.data.status, 'working');
  assert.equal(g2.data.questions.status, 'finished');
  adapter.runs.forEach((r) => (adapter.status[r.id] = { status: 'completed' }));
});


test('MCP open review request preserves statuses; check_at validates and reads back through task_get', async (t) => {
  const { base, adapter } = await serve(t);
  await callTool(base, 'task_create', { brand: 'SC', title: 'Awaiting vendor', brief: 'b', start: false });
  const at = '2026-10-22T10:30:00+01:00';
  const u = await callTool(base, 'task_update', { ref: 'SC-1', status: 'waiting', ...WAIT(), summary: 'Vendor reply; check at 10:30 UK', check_at: at });
  assert.equal(u.isError, false);
  assert.equal((await callTool(base, 'task_get', { ref: 'SC-1' })).data.check_at, '2026-10-22T09:30:00.000Z');
  const request = await callTool(base, 'task_review_open', {});
  assert.equal(request.isError, false);
  assert.deepEqual(request.data.tasks.map((x) => x.ref), ['SC-1']);
  assert.equal((await callTool(base, 'task_get', { ref: 'SC-1' })).data.status, 'waiting');
  assert.equal(adapter.runs.length, 0); // the app's existing reviewer drains the queue, not an unbounded API loop
  // A Waiting task always has its next check: clearing it is refused and nothing changes.
  const cleared = await callTool(base, 'task_update', { ref: 'SC-1', check_at: null });
  assert.equal(cleared.isError, true);
  assert.equal((await callTool(base, 'task_get', { ref: 'SC-1' })).data.check_at, '2026-10-22T09:30:00.000Z');
});

test('Done shows unread tasks with a count; opening one reads it and Mark all as read clears them (within the tag filter)', async (t) => {
  const { base, tasks, db } = await serve(t);
  for (const title of ['Done A', 'Done B', 'Done C']) await tasks.create({ brand: 'SC', project: 'Content', title, brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Done other', brief: 'b', start: false });
  for (const ref of ['SC-1', 'SC-2', 'SC-3', 'HC-1']) tasks.update(ref, { status: 'done', result: 'ok' });
  const done = async (q = '') => {
    const html = await (await fetch(`${base}/${q ? `${q}&` : '?'}tab=done`)).text();
    return html.slice(html.indexOf('id="panel-done"'), html.indexOf('id="panel-upcoming"'));
  };
  let p = await done();
  assert.match(p, /4 unread/);
  assert.match(p, /Mark all as read/);
  assert.match(await (await fetch(`${base}/?tab=done`)).text(), /class="tab tab-done has-unread"/);
  assert.equal((p.match(/class="row[^"]*unseen/g) || []).length, 4);

  // Opening a task reads it.
  await fetch(`${base}/t/SC-1`);
  p = await done();
  assert.match(p, /3 unread/);
  assert.doesNotMatch(p.slice(p.indexOf('data-task="SC-1"') - 80, p.indexOf('data-task="SC-1"')), /unseen/);

  // A later update to a read Done task makes it unread again.
  await new Promise((r) => setTimeout(r, 5));
  tasks.update('SC-1', { summary: 'One more thing' });
  assert.match(await done(), /4 unread/);

  // Mark all as read inside a filter only touches that filter's tasks.
  const tag = db.prepare("SELECT slug FROM tags WHERE name = 'Sample Co'").get().slug;
  const r = await fetch(`${base}/done/read`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ tags: tag }) });
  assert.deepEqual(await r.json(), { ok: true, marked: 3 });
  p = await done();
  assert.match(p, /1 unread/);

  // Without JS the form posts and comes back to the Done tab; nothing unread hides the button.
  const form = await fetch(`${base}/done/read`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'tags=' });
  assert.equal(form.status, 303);
  assert.equal(form.headers.get('location'), '/?tab=done');
  p = await done();
  assert.doesNotMatch(p, /unread|Mark all as read/);
  assert.equal((p.match(/class="row[^"]*unseen/g) || []).length, 0);
  assert.doesNotMatch(await (await fetch(`${base}/?tab=done`)).text(), /tab-done[^"]*has-unread/);
});

test('routines page tabs: Active (switched on, expected to trigger) by default, Not active, All', async (t) => {
  const { base, db } = await serve(t);
  const ins = db.prepare('INSERT INTO task_types (name, cron_job_id, enabled, last_status, next_run_at) VALUES (?, ?, ?, ?, ?)');
  const soon = new Date(Date.now() + 3 * 3600_000).toISOString();
  ins.run('Zeta ran fine', 'j257a', 1, 'ok', soon);
  ins.run('Zeta broke', 'j257b', 1, 'error', soon);
  ins.run('Zeta brand new', 'j257e', 1, null, soon);
  ins.run('Zeta on hold', 'j257c', 0, 'ok', null);
  ins.run('Zeta gone', 'j257d', 0, 'removed', null);
  const total = db.prepare('SELECT COUNT(*) n FROM task_types').get().n;
  const html = await (await fetch(`${base}/routines`)).text();
  const tabs = [...html.matchAll(/data-rtab="(\w+)"[^>]*aria-selected="(true|false)"[^>]*>.*?<span class="tab-n">(\d+)<\/span>/g)].map((m) => [m[1], m[2], Number(m[3])]);
  assert.deepEqual(tabs.map((x) => x[0]), ['active', 'off', 'all']);
  assert.equal(tabs.find((x) => x[1] === 'true')[0], 'active'); // Active by default
  const n = Object.fromEntries(tabs.map((x) => [x[0], x[2]]));
  assert.equal(n.all, total);
  assert.equal(n.active + n.off, total); // every routine is one or the other
  const panel = (h, k) => h.split(`data-rpanel="${k}"`)[1].split('data-rpanel=')[0];
  const hidden = (h, k) => new RegExp(`data-rpanel="${k}" aria-labelledby="rtab-${k}" hidden`).test(h);
  assert.equal(hidden(html, 'active'), false);
  assert.equal(hidden(html, 'all'), true);
  const act = panel(html, 'active');
  const off = panel(html, 'off');
  for (const name of ['Zeta ran fine', 'Zeta broke', 'Zeta brand new']) (assert.match(act, new RegExp(name)), assert.doesNotMatch(off, new RegExp(name)));
  for (const name of ['Zeta on hold', 'Zeta gone']) (assert.match(off, new RegExp(name)), assert.doesNotMatch(act, new RegExp(name)));
  for (const [k, p] of [['active', act], ['off', off], ['all', panel(html, 'all')]]) assert.equal((p.match(/class="row"/g) || []).length, n[k], `${k} count`);
  // an active row says when it is next due, and flags a failed last run; not-active rows say why
  const row = (p, name) => p.split(name)[1].split('</a>')[0];
  assert.match(row(act, 'Zeta ran fine'), /r-next[^>]*>Next /);
  assert.match(row(act, 'Zeta broke'), /Last run failed/);
  assert.doesNotMatch(row(act, 'Zeta ran fine'), /Last run failed/);
  assert.match(row(off, 'Zeta on hold'), />Paused</);
  assert.match(row(off, 'Zeta gone'), />Removed</);
  assert.doesNotMatch(off, /r-next/);
  // ?status= opens that tab; an unknown or retired one falls back to Active
  const all = await (await fetch(`${base}/routines?status=all`)).text();
  assert.match(all, /data-rtab="all"[^>]*aria-selected="true"/);
  assert.equal(hidden(all, 'all'), false);
  const old = await (await fetch(`${base}/routines?status=failed`)).text();
  assert.match(old, /data-rtab="active"[^>]*aria-selected="true"/);
});

test('routines tabs keep the tag filter and count only tagged routines', async (t) => {
  const { base } = await serve(t);
  const html = await (await fetch(`${base}/routines?tags=content&status=off`)).text();
  assert.match(html, /href="\/routines\?tags=content&status=all"/);
  assert.match(html, /href="\/routines\?tags=content" data-rtab="active"/);
  const all = Number(html.match(/data-rtab="all"[^>]*>.*?<span class="tab-n">(\d+)/)[1]);
  assert.equal(all, (html.split('data-rpanel="all"')[1].match(/class="row"/g) || []).length);
});

test('MCP: a review refusal says nothing was applied, names the missing field and asks for a changed call', async (t) => {
  const { base } = await serve(t);
  const tools = (await mcp(base, 'tools/list', {})).body.result.tools;
  const upd = tools.find((x) => x.name === 'task_update').inputSchema.properties;
  // The status field itself lists next_step with review, so it is sent first time.
  assert.match(upd.status.description, /review = .*next_step "nothing", result and purpose/);
  assert.match(upd.next_step.description, /^Required with status review/);
  const c = await callTool(base, 'task_create', { brand: 'SC', tags: ['Content'], title: 'TEST review refusal', brief: 'Write the spec', start: false });
  const ref = c.data.ref;
  const before = (await callTool(base, 'task_get', { ref })).data;
  // The call the assistants kept resending: review + summary + result + purpose, no next_step.
  const silent = await callTool(base, 'task_update', { ref, status: 'review', summary: 'Spec done', result: 'Doc link', purpose: 'p' });
  assert.equal(silent.isError, true);
  assert.match(silent.data, /^Nothing in this update was applied: next_step is missing\. Add next_step: "nothing"/);
  assert.match(silent.data, /Send it again changed, not the same text\.$/);
  const after = (await callTool(base, 'task_get', { ref })).data;
  assert.equal(after.status, before.status);
  assert.equal(after.summary, before.summary);
  // The same shape for the other missing fields.
  const noResult = await callTool(base, 'task_update', { ref, status: 'review', purpose: 'p', next_step: 'nothing' });
  assert.match(noResult.data, /^Nothing in this update was applied: result is missing\. Add result: .*Send it again changed, not the same text\.$/);
  const noPurpose = await callTool(base, 'task_update', { ref, status: 'review', result: 'Doc link', next_step: 'nothing' });
  assert.match(noPurpose.data, /^Nothing in this update was applied: purpose is missing\. Add purpose: .*Send it again changed, not the same text\.$/);
  // With next_step "nothing" the same call goes through.
  const sent = await callTool(base, 'task_update', { ref, status: 'review', summary: 'Spec done', result: 'Doc link', purpose: 'p', next_step: 'nothing' });
  assert.equal(sent.data.status, 'review');
});
