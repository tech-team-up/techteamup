import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getMeta, getTask, listTasks } from '../src/db.js';
import { isDatedSchedule, overview, projectDate, projectSet, setupProjects, ukMs } from '../src/projects.js';
import { quiet, setup, until } from './helpers.js';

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

const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

const html = async (base, path) => {
  const r = await fetch(`${base}${path}`);
  return { status: r.status, text: await r.text() };
};

test('reference tags on an existing database become projects once; the tags go, every task and routine is filed', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'a', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'b', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', title: 'c', brief: 'b', start: false });
  // How a database looked before projects: clients and events as reference tags.
  const ref = (name) => db.prepare("INSERT INTO tags (name, slug, kind, created_at) VALUES (?, ?, 'ref', 1) RETURNING id").get(name, name.toLowerCase().replace(/\W+/g, '-')).id;
  const acme = ref('Acme');
  const show = ref('Big Show 2026');
  const link = (task, tag) => db.prepare('INSERT INTO task_tags (task_id, tag_id, pos) VALUES (?, ?, 9)').run(getTask(db, task).id, tag);
  link('SC-1', acme);
  link('SC-2', acme);
  link('SC-2', show); // two references: the most used one wins
  link('HC-1', show);
  db.prepare('DELETE FROM task_projects').run();
  db.prepare('DELETE FROM type_projects').run();
  db.prepare('DELETE FROM projects').run();
  db.prepare("DELETE FROM meta WHERE key = 'refs_to_projects'").run();
  setupProjects(db);
  assert.ok(getMeta(db, 'refs_to_projects'));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tags WHERE kind = 'ref'").get().n, 0);
  assert.equal(getTask(db, 'SC-1').project.name, 'Acme');
  assert.equal(getTask(db, 'SC-2').project.name, 'Acme');
  assert.equal(getTask(db, 'HC-1').project.name, 'Big Show 2026');
  // Big Show's brand: the brand most of its tasks have (a tie goes to the first found).
  assert.ok(['Sample Co', 'Harbour Coffee'].includes(db.prepare("SELECT b.name FROM projects p JOIN brands b ON b.id = p.brand_id WHERE p.name = 'Big Show 2026'").get().name));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_types WHERE id NOT IN (SELECT type_id FROM type_projects)').get().n, 0); // every routine filed
  assert.deepEqual(getTask(db, 'SC-1').tags.map((x) => x.name), ['Sample Co', 'SEO']);
  // Running it again changes nothing.
  const before = db.prepare('SELECT COUNT(*) n FROM projects').get().n;
  setupProjects(db);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM projects').get().n, before);
});

test('project_set makes, describes, renames and merges projects; only the owner finishes one', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  assert.throws(() => projectSet(db, { name: 'Expo 2026' }), /brand is needed/);
  const p = projectSet(db, { name: 'Expo 2026', brand: 'HC', ends_on: '2026-11-05', purpose: 'Food safety review of Expo exhibitors.', state: 'Waiting on Jordan' });
  assert.deepEqual([p.created, p.kind, p.ends_on, p.state], [true, 'time-bound', '2026-11-05', 'Waiting on Jordan']);
  assert.throws(() => projectSet(db, { name: 'Expo 2026', ends_on: '5 Nov' }), /YYYY-MM-DD/);
  assert.throws(() => projectSet(db, { name: 'Expo 2026', status: 'finished' }), /Only the owner/);
  assert.throws(() => projectSet(db, { name: 'Expo 2026', status: 'review' }), /needs result/);
  await tasks.create({ brand: 'HC', project: 'Expo', title: 'Sheet', brief: 'b', start: false });
  projectDate(db, { project: 'Expo', date: '2030-01-01', label: 'Something' });
  const m = projectSet(db, { name: 'Expo', merge_into: 'Expo 2026' });
  assert.equal(m.merged, 'Expo');
  assert.equal(getTask(db, 'HC-1').project.name, 'Expo 2026');
  assert.deepEqual(m.dates.map((d) => d.label), ['Something']); // its dates moved too
  projectSet(db, { name: 'Shop', brand: 'HC' });
  assert.throws(() => projectSet(db, { name: 'Expo 2026', rename_to: 'Shop' }), /already a project/);
  assert.equal(projectSet(db, { name: 'Expo 2026', rename_to: 'Expo London 2026' }).slug, 'expo-london-2026');
  // Naming another brand moves it (no duplicate); Other stays per brand.
  const moved = projectSet(db, { name: 'Shop', brand: 'SC' });
  assert.deepEqual([moved.brand, moved.created], ['Sample Co', undefined]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM projects WHERE name = 'Shop'").get().n, 1);
  await tasks.create({ brand: 'SC', title: 'x', brief: 'b', start: false });
  assert.equal(projectSet(db, { name: 'Other', brand: 'HC' }).brand, 'Harbour Coffee');
  assert.deepEqual(db.prepare("SELECT brand_id, COUNT(*) n FROM projects WHERE name = 'Other' GROUP BY brand_id HAVING n > 1").all(), []); // one Other per brand
});

test('a project name can be reused per brand; tasks move between projects and back to Other', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'one-off', brief: 'b', start: false });
  assert.equal(getTask(db, 'SC-1').project.name, 'Other');
  tasks.update('SC-1', { project: 'Acme' });
  assert.equal(getTask(db, 'SC-1').project.name, 'Acme');
  assert.deepEqual(listTasks(db, { project: 'acme' }).map((x) => x.ref), ['SC-1']);
  await tasks.create({ brand: 'HC', title: 'x', brief: 'b', start: false });
  // Each brand has its own Other.
  assert.notEqual(getTask(db, 'HC-1').project.slug, db.prepare("SELECT slug FROM projects WHERE name = 'Other' AND brand_id = (SELECT id FROM brands WHERE key = 'SC')").get()?.slug);
  tasks.update('SC-1', { remove_tags: ['Acme'] });
  assert.equal(getTask(db, 'SC-1').project.name, 'Other');
});

test('dates: UK time, dated routines count, repeating ones do not, past dates drop off', () => {
  // 1 Jul is BST (UTC+1), 1 Dec is GMT.
  assert.equal(new Date(ukMs('2026-07-01', '09:00')).toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(new Date(ukMs('2026-12-01', '09:00')).toISOString(), '2026-12-01T09:00:00.000Z');
  assert.equal(isDatedSchedule('once at 2026-10-28 09:00'), true);
  assert.equal(isDatedSchedule('0 10,12 24 10 *'), true);
  assert.equal(isDatedSchedule('0 9 18 11 *'), true);
  assert.equal(isDatedSchedule('0 8 * * 1'), false);
  assert.equal(isDatedSchedule('every 15m'), false);
  assert.equal(isDatedSchedule('15 7 3 * *'), false); // monthly: repeats
  const { db, tasks } = setup();
  tasks.stop();
  projectSet(db, { name: 'Chris', brand: 'LL', state: 'Rankings update due' });
  assert.throws(() => projectDate(db, { project: 'Chris', date: '28/10/2026', label: 'x' }), /YYYY-MM-DD/);
  assert.throws(() => projectDate(db, { project: 'Chris', date: '2026-10-28', time: '9am', label: 'x' }), /HH:MM/);
  assert.throws(() => projectDate(db, { project: 'Chris', date: '2026-10-28' }), /label is required/);
  assert.throws(() => projectDate(db, { project: 'Nobody', date: '2026-10-28', label: 'x' }), /No project/);
  projectDate(db, { project: 'Chris', date: '2026-10-28', time: '09:00', label: 'Rankings update' });
  projectDate(db, { project: 'Chris', date: '2026-10-20', label: 'Old thing' });
  projectDate(db, { project: 'Chris', date: '2026-10-28', time: '10:00', label: 'Rankings update' }); // same label: time updated
  const tt = (name, schedule, next) => {
    const id = db.prepare('INSERT INTO task_types (name, cron_job_id, schedule, enabled, next_run_at) VALUES (?, ?, ?, 1, ?)').run(name, name, schedule, next).lastInsertRowid;
    db.prepare("INSERT INTO type_projects (type_id, project_id) VALUES (?, (SELECT id FROM projects WHERE name = 'Chris'))").run(id);
  };
  tt('One check', 'once at 2026-10-27 10:00', '2026-10-27T09:00:00Z');
  tt('Every 15', 'every 15m', '2026-10-24T14:15:00Z');
  const ov = overview(db, { nowMs: Date.parse('2026-10-24T13:00:00Z') });
  assert.deepEqual(ov.coming.map((c) => [c.label, c.kind]), [['One check', 'routine'], ['Rankings update', 'date']]);
  const sam = ov.brands.flatMap((g) => g.projects).find((p) => p.name === 'Chris');
  assert.equal(sam.routines, 2);
  assert.equal(sam.coming[1].time, '10:00');
  projectDate(db, { project: 'Chris', date: '2026-10-28', label: 'Rankings update', remove: true });
  assert.deepEqual(overview(db, { nowMs: Date.parse('2026-10-24T13:00:00Z') }).coming.map((c) => c.label), ['One check']);
});

test('the Overview is a dashboard; each workspace page lists its projects with state, needs you and the next date', async (t) => {
  const { base, db, tasks } = await serve(t);
  projectSet(db, { name: 'Spring Show 2026', brand: 'HC', ends_on: '2099-11-05', state: 'Waiting on Morgan and Kate' });
  projectDate(db, { project: 'Spring Show 2026', date: '2099-11-03', label: 'Show opens' });
  projectSet(db, { name: 'Shop', brand: 'HC', ongoing: true });
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Order', brief: 'b', start: false });
  tasks.update('HC-1', { status: 'needs_you', needs: 'Approve the price' });
  await tasks.create({ brand: 'SC', title: 'one-off', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'review', result: 'Done it', purpose: 'p' });
  tasks.approve('SC-1');
  await tasks.create({ brand: 'SC', project: 'Listings', title: 'to approve', brief: 'b', start: false });
  tasks.update('SC-2', { status: 'review', result: 'Built it', purpose: 'p' });
  const sc0 = db.prepare("SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'SC'").get().slug;
  const efs = db.prepare("SELECT tg.slug, b.id FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'HC'").get();
  // The dashboard: figures that open their lists, a card per workspace (the Group first), no chat.
  const { status, text } = await html(base, '/overview');
  assert.equal(status, 200);
  assert.match(text, /<h1 class="headline">Overview<\/h1>/);
  assert.match(text, /class="nav-item on"[^>]*>.*Overview/s);
  assert.match(text, /<a class="dash-tile t-amber" href="\/\?tab=needs_you"><span class="dash-n">2<\/span><span class="dash-l">Needs you<\/span><span class="dash-sub">1 ready for review/);
  assert.match(text, /href="\/\?tab=working"/);
  assert.match(text, /href="\/\?tab=waiting"/);
  assert.match(text, /Failed runs today/);
  assert.doesNotMatch(text, /Claude left this week/);
  assert.ok(text.indexOf('data-ws="group"') < text.indexOf(`data-ws="${efs.slug}"`), 'the Group card comes first');
  assert.match(text, new RegExp(`class="ws-card[^"]*" href="/w/${efs.slug}" data-ws="${efs.slug}">.*?1 needs you`, 's'));
  // A card's pills match the tiles: questions are 'needs you', work to approve is 'to review'.
  assert.match(text, new RegExp(`data-ws="${sc0}">(?:(?!ws-card-line).)*?<span class="ov-review-n">1 to review</span>`, 's'));
  assert.match(text, /Coming up <span class="sec-n">next 48 hours<\/span>/);
  assert.doesNotMatch(text.slice(text.indexOf('Coming up <span'), text.indexOf('Process gaps')), /Show opens/); // 2099 is not in the next two days
  assert.match(text, /<b>Tue 3 Nov 2099<\/b> Show opens/); // but it is the HC card's next date
  assert.match(text, /Process gaps/);
  assert.doesNotMatch(text, /data-task-root/); // no chat on the dashboard
  assert.match(text, /data-live-list/); // it refreshes itself
  const live = await (await fetch(`${base}/live-list?path=${encodeURIComponent('/overview')}`)).json();
  assert.match(live.list, /class="dash"/);
  // The sidebar's workspaces open their pages, the Group first.
  assert.match(text, /<a href="\/w\/group" class="nav-item tag-item ws-item">/);
  assert.match(text, new RegExp(`<a href="/w/${efs.slug}" class="nav-item tag-item ws-item">`));
  // A workspace's page: its projects, coming up and its chat beside them.
  const ws = (await html(base, `/w/${efs.slug}`)).text;
  assert.match(ws, new RegExp(`<a href="/w/${efs.slug}" class="nav-item tag-item ws-item on">`));
  assert.match(ws, /Show opens/);
  assert.match(ws, /href="\/projects\/spring-show-2026"/);
  assert.match(ws, /Waiting on Morgan and Kate/);
  assert.match(ws, /Ends 5 Nov 2099/);
  assert.match(ws, /<span class="ov-needs">.*1 needs you/s);
  assert.doesNotMatch(ws, /Ongoing/); // what every ordinary project is isn't said on each row
  assert.match(ws, new RegExp(`<a class="tab place-tab" href="/\\?tags=${efs.slug}">Tasks`)); // its tasks are the filtered list
  // Shop (needs you) comes before Spring Show 2026.
  assert.ok(ws.indexOf('/projects/shop') < ws.lastIndexOf('/projects/spring-show-2026'));
  assert.match(ws, new RegExp(`class="tab place-tab tab-chat" href="/w/${efs.slug}/chat"`)); // a tab on a phone
  // Its Tasks, Processes and Routines keep its name and tabs, and the sidebar still shows it as where you are.
  for (const [on, url] of [['Tasks', `/?tags=${efs.slug}`], ['Processes', `/processes?tags=${efs.slug}`], ['Routines', `/routines?tags=${efs.slug}`]]) {
    const view = (await html(base, url)).text;
    assert.match(view, new RegExp(`<header class="place-head">[\\s\\S]*?aria-current="page">${on}`), url);
    assert.match(view, new RegExp(`<a href="/w/${efs.slug}" class="nav-item tag-item ws-item on">`), url);
    assert.match(view, /<a href="\/(\?tab=needs_you)?" class="nav-item">/, 'the main areas open whole, not filtered');
    assert.doesNotMatch(view, /class="filters"/, url);
  }
  assert.match(ws, new RegExp(`class="task chatview" data-task-root data-ref="WCHAT-${efs.id}"`));
  // The Sample Co workspace's Other holds only a done task: not shown.
  const sc = db.prepare("SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'SC'").get().slug;
  assert.doesNotMatch((await html(base, `/w/${sc}`)).text, /sample-co-other/);
  assert.equal((await html(base, '/w/nope')).status, 404);
  // Tasks still opens first; the Overview sits above it in the navigation.
  const inbox = await html(base, '/');
  assert.match(inbox.text, /href="\/overview" class="nav-item"/);
  assert.match(inbox.text, /data-inbox/);
  // A task's own pills show its project (not Other).
  assert.match((await html(base, '/t/HC-1')).text, /<a class="tag k-ref" href="\/projects\/shop">Shop<\/a>/);
  assert.doesNotMatch((await html(base, '/t/SC-1')).text, /class="tag k-ref"[^>]*>Other</);
});

test('a project page shows what it is for, what needs the owner, open tasks and routines; review is approved by the owner', async (t) => {
  const { base, db, tasks, sent } = await serve(t);
  projectSet(db, { name: 'Spring Show 2026', brand: 'HC', ends_on: '2099-11-05', purpose: 'Food safety review of Spring Show exhibitors.', state: 'Waiting on Morgan' });
  await tasks.create({ brand: 'HC', project: 'Spring Show 2026', title: 'Reply to Morgan', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Spring Show 2026', title: 'Billing tab', brief: 'b', start: false });
  tasks.update('HC-2', { status: 'needs_you', needs: 'Approve the email' });
  let page = (await html(base, '/projects/spring-show-2026')).text;
  assert.match(page, /<h1 class="headline ws-head" data-title="project:\d+"><span class="mi-name">Spring Show 2026<\/span><\/h1>/);
  assert.match(page, /Food safety review of Spring Show exhibitors\./);
  assert.match(page, /<div class="proj-state">Waiting on Morgan <span class="sec-n">Updated [^<]+<\/span><\/div>/);
  assert.match(page, /Needs you <span class="sec-n">1<\/span><\/h2>.*Billing tab.*Open tasks <span class="sec-n">1<\/span><\/h2>.*Reply to Morgan/s);
  // The page is the project's own, from its name down; its chat only says whose it is.
  const own = page.slice(page.indexOf('data-live-list'), page.indexOf('data-task-root'));
  assert.ok(own.indexOf('Spring Show 2026</span></h1>') < own.indexOf('Waiting on Morgan'));
  assert.match(own, /data-task="HC-1"/); // a row opens its task beside the page
  assert.doesNotMatch(own, /class="row ov-p/); // never its workspace's list of projects
  const head = page.slice(page.indexOf('data-task-root'), page.indexOf('class="task-scroll"'));
  assert.match(head, /<h1>Spring Show 2026 chat<\/h1>/);
  assert.match(head, /2 open tasks · <b class="g-needs">1 needs you<\/b>/);
  assert.match(page, /Nothing said here yet\. Ask about this project, or give it work to do\./);
  // On a phone its chat is a page of its own, from the Chat tab.
  assert.match(page, /<body class="p-overview p-own">/);
  assert.match(page, /class="tab place-tab tab-chat" href="\/projects\/spring-show-2026\/chat"/);
  assert.match((await html(base, '/projects/spring-show-2026/chat')).text, /<body class="p-task p-own">/);
  assert.equal((await html(base, '/projects/nope')).status, 404);
  assert.doesNotMatch(page, /<form class="ask"/); // the Overview list has no Ask box
  // Sent for review: one alert, a review section on the Overview, Approve / Not finished on the page.
  const r = await callTool(base, 'project_set', { name: 'Spring Show 2026', status: 'review', result: 'Show done, every exhibitor reviewed.' });
  assert.equal(r.data.sent_for_review, true);
  assert.equal(sent.filter((s) => /Project ready for your review: Spring Show 2026/.test(s)).length, 1);
  await callTool(base, 'project_set', { name: 'Spring Show 2026', status: 'review', result: 'Again' }); // already in review: no second alert
  assert.equal(sent.filter((s) => /Project ready for your review/.test(s)).length, 1);
  assert.match((await html(base, '/overview')).text, /Projects ready for your review<\/h2>/);
  const efsSlug = db.prepare("SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'HC'").get().slug;
  assert.match((await html(base, `/w/${efsSlug}`)).text, /Ready for your review<\/h2>/);
  assert.match((await html(base, '/')).text, /<span class="count c-review">1<\/span>/);
  page = (await html(base, '/projects/spring-show-2026')).text;
  assert.match(page, /action="\/projects\/spring-show-2026\/approve"/);
  const ap = await fetch(`${base}/projects/spring-show-2026/approve`, { method: 'POST', redirect: 'manual' });
  assert.equal(ap.status, 303);
  assert.equal(db.prepare("SELECT status FROM projects WHERE slug = 'spring-show-2026'").get().status, 'finished');
  const ov = (await html(base, `/w/${efsSlug}`)).text;
  assert.match(ov, /Finished \(1\)/);
  assert.match((await html(base, '/projects/spring-show-2026')).text, /Reopen/);
  await fetch(`${base}/projects/spring-show-2026/reopen`, { method: 'POST', redirect: 'manual' });
  assert.equal(db.prepare("SELECT status FROM projects WHERE slug = 'spring-show-2026'").get().status, 'open');
});

test('agents see projects in tags_list, projects_list and on every task', async (t) => {
  const { base } = await serve(t);
  await callTool(base, 'project_set', { name: 'Chris (Leeds)', brand: 'LL', ongoing: true, state: 'Rankings update due' });
  const d = await callTool(base, 'project_date', { project: 'Chris (Leeds)', date: '2099-10-28', label: 'Rankings update' });
  assert.deepEqual(d.data, { project: 'Chris (Leeds)', date: '2099-10-28', label: 'Rankings update' });
  const list = await callTool(base, 'projects_list', { brand: 'LL' });
  const sam = list.data.find((p) => p.name === 'Chris (Leeds)');
  assert.deepEqual([sam.kind, sam.state, sam.dates.length], ['ongoing', 'Rankings update due', 1]);
  const tl = await callTool(base, 'tags_list', {});
  assert.equal(tl.data.references, undefined);
  assert.ok(tl.data.projects.some((p) => p.name === 'Chris (Leeds)'));
  const c = await callTool(base, 'task_create', { brand: 'LL', project: 'Chris (Leeds)', title: 'Report', brief: 'b', start: false });
  assert.equal(c.data.project, 'Chris (Leeds)');
  const g = await callTool(base, 'task_get', { ref: c.data.ref });
  assert.equal(g.data.project, 'Chris (Leeds)');
  const moved = await callTool(base, 'task_update', { ref: c.data.ref, project: 'Other' });
  assert.equal(moved.data.project, 'Other');
});

test('each project and each workspace has its own chat, and the Group has one; they are not tasks', async (t) => {
  const { base, db, tasks, adapter } = await serve(t);
  projectSet(db, { name: 'Spring Show 2026', brand: 'HC', ends_on: '2099-11-05', state: 'Waiting on Morgan' });
  await tasks.create({ brand: 'HC', project: 'Spring Show 2026', title: 'Reply to Morgan', brief: 'b', start: false });
  const page = (await html(base, '/projects/spring-show-2026')).text;
  const ref = page.match(/data-task-root data-ref="(CHAT-\d+)"/)[1];
  assert.match(page, /class="task chatview"/);
  assert.match(page, /placeholder="Talk about this project"/);
  assert.equal(adapter.sessions.length, 2); // the task's session and the chat's
  // Opening it again reuses the same chat.
  await html(base, '/projects/spring-show-2026');
  assert.equal(adapter.sessions.length, 2);
  // A message goes to the chat's own session with the chat's instructions, and its status stays put.
  const r = await fetch(`${base}/t/${ref}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Get the advisors briefed for Spring Show' }) });
  assert.equal(r.status, 200);
  const run = adapter.runs.at(-1);
  assert.equal(run.input, 'Get the advisors briefed for Spring Show');
  assert.match(run.instructions, /the chat for the project "Spring Show 2026"/);
  assert.match(run.instructions, /task_create\(brand, project="Spring Show 2026"/);
  assert.match(run.instructions, /task_message\(ref, text, via="Spring Show 2026 chat"\)/);
  assert.equal(getTask(db, ref).status, 'chat');
  // The first message shows as the owner's own words, not folded away as a brief.
  adapter.messagesBySession[getTask(db, ref).session_id] = [{ role: 'user', content: 'Get the advisors briefed for Spring Show', timestamp: 1 }, { role: 'assistant', content: 'On it.', timestamp: 2 }];
  const shown = (await html(base, '/projects/spring-show-2026')).text;
  assert.match(shown, /<li class="t-owner"><div class="bubble">Get the advisors briefed for Spring Show/);
  assert.doesNotMatch(shown, /Task brief|Brief it was given/);
  // Its header stays the project header on a live refresh.
  const part = await (await fetch(`${base}/t/${ref}/partial`)).json();
  assert.match(part.top, /<h1>Spring Show 2026 chat<\/h1>/);
  // Not a task: no list, count, search or project count shows it; it has no status to set.
  assert.deepEqual(listTasks(db, {}).map((x) => x.ref), ['HC-1']);
  assert.equal(overview(db).brands.flatMap((g) => g.projects).find((x) => x.name === 'Spring Show 2026').open, 1);
  assert.doesNotMatch((await html(base, '/?tab=working')).text, /project chat/);
  // While it runs it does show under Runs (it spends like anything else), as its project.
  if (tasks.activeRun(getTask(db, ref).id)) assert.match((await html(base, '/?tab=runs')).text, /<span class="row-title">Spring Show 2026<\/span><span class="row-meta"><span class="meta-t"><span class="m-seg"><span>Project chat/);
  assert.throws(() => tasks.update(ref, { status: 'review', result: 'x', purpose: 'y' }), /not a task/);
  assert.equal((await fetch(`${base}/t/${ref}`, { redirect: 'manual' })).headers.get('location'), '/projects/spring-show-2026/chat');
  // The Group's chat (the old big picture chat, CHAT-0): across every workspace.
  assert.equal((await fetch(`${base}/overview/chat`, { redirect: 'manual' })).headers.get('location'), '/w/group/chat');
  const big = (await html(base, '/w/group/chat')).text;
  assert.match(big, /<h1>Group chat<\/h1>/);
  assert.match(big, /data-ref="CHAT-0"/);
  assert.match(big, /placeholder="Talk about the whole group"/);
  await fetch(`${base}/t/CHAT-0/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'What is coming up?' }) });
  await until(() => adapter.runs.at(-1).input === 'What is coming up?');
  assert.match(adapter.runs.at(-1).instructions, /You are in the Group chat/);
  assert.equal((await fetch(`${base}/t/CHAT-0`, { redirect: 'manual' })).headers.get('location'), '/w/group/chat');
  // Each workspace has its own chat, made on first use, given that workspace's strategy.
  const efs = db.prepare("SELECT tg.slug, b.id, b.name FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = 'HC'").get();
  const wpage = (await html(base, `/w/${efs.slug}/chat`)).text;
  assert.match(wpage, new RegExp(`data-ref="WCHAT-${efs.id}"`));
  assert.match(wpage, /placeholder="Talk about this workspace"/);
  assert.match(wpage, new RegExp(`<h1>${efs.name} chat</h1>`));
  await fetch(`${base}/t/WCHAT-${efs.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Where are we heading?' }) });
  await until(() => adapter.runs.at(-1).input === 'Where are we heading?');
  assert.match(adapter.runs.at(-1).instructions, new RegExp(`chat for the workspace "${efs.name}"`));
  assert.match(adapter.runs.at(-1).instructions, new RegExp(`task_create\\(brand="${efs.name}"`));
  assert.equal(getTask(db, `WCHAT-${efs.id}`).status, 'chat');
  assert.equal((await fetch(`${base}/t/WCHAT-${efs.id}`, { redirect: 'manual' })).headers.get('location'), `/w/${efs.slug}/chat`);
  assert.deepEqual(listTasks(db, {}).map((x) => x.ref), ['HC-1']); // still not a task
  // The live list refresh covers the Overview pages.
  const live = await (await fetch(`${base}/live-list?path=${encodeURIComponent('/projects/spring-show-2026')}`)).json();
  assert.match(live.list, /<span class="mi-name">Spring Show 2026<\/span>/);
});
