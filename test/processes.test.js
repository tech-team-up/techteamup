// Processes: defined once, filed under the install's own areas and run only on the projects put
// on them; each step's state on a project is read live from the routines and tasks linked to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { getProcess, processLink, processOnProject, processRun, processMap, processSet, scheduleWords, setupProcesses, ukOffset } from '../src/processes.js';
import { projectSet } from '../src/projects.js';
import { runInstructions } from '../src/tasks.js';
import { strategiesFor } from '../src/strategy.js';
import { setupSearch } from '../src/search.js';
import { quiet, setup } from './helpers.js';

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

const future = (days = 1) => new Date(Date.now() + days * 86400_000).toISOString();

// The seed's two routines, given live schedules, plus a third in no process.
function routines(db) {
  db.prepare("UPDATE task_types SET schedule = '12 7 * * 1-5', enabled = 1, last_status = 'ok', next_run_at = ? WHERE cron_job_id = '000000000002'").run(future());
  db.prepare("UPDATE task_types SET schedule = '3 2 * * *', enabled = 1, last_status = 'ok', next_run_at = ? WHERE cron_job_id = '000000000001'").run(future());
  db.prepare("INSERT INTO task_types (name, cron_job_id, schedule, enabled, last_status) VALUES ('Weekly backlink measure', 'abcabcabc003', '4 8 * * 1', 1, 'ok')").run();
  db.prepare("INSERT INTO task_types (name, cron_job_id, schedule, enabled, last_status) VALUES ('One-off follow-up check', 'abcabcabc004', 'once at 2099-01-04 09:00', 1, NULL)").run();
}

test('schedules read as plain UK words, in the clock of the day they run', () => {
  const winter = '2026-12-01T09:00:00Z';
  const summer = '2027-07-01T09:00:00Z';
  const now = Date.parse('2026-11-30T09:00:00Z');
  assert.equal(ukOffset(Date.parse(winter)), 0);
  assert.equal(ukOffset(Date.parse(summer)), 60);
  assert.equal(scheduleWords('12 7 * * 1-5', winter, now), 'Weekdays 07:12');
  assert.equal(scheduleWords('12 7 * * 1-5', summer, now), 'Weekdays 08:12');
  assert.equal(scheduleWords('3 2 * * *', winter, now), 'Daily 02:03');
  assert.equal(scheduleWords('17 9,15 * * *', winter, now), 'Daily 09:17 and 15:17');
  assert.equal(scheduleWords('4 9 * * 1,4', winter, now), 'Mon and Thu 09:04');
  assert.equal(scheduleWords('30 9 * * 2', winter, now), 'Tuesdays 09:30');
  assert.equal(scheduleWords('16 9 1 * *', winter, now), 'Monthly on the 1st 09:16');
  assert.equal(scheduleWords('27 9 5 1,4,7,10 *', winter, now), 'On the 5th of Jan, Apr, Jul and Oct 09:27');
  assert.equal(scheduleWords('0 9 4 1 *', winter, now), 'Yearly on 4 Jan 09:00');
  assert.equal(scheduleWords('every 30m', null, now), 'Every 30 min');
  assert.equal(scheduleWords('every 120m', null, now), 'Every 2 hours');
  assert.equal(scheduleWords('*/15 7-22 * * *', winter, now), 'Every 15 min, 07:00 to 22:59');
  assert.equal(scheduleWords('5,20,35,50 * * * *', winter, now), 'Every 15 min');
  assert.equal(scheduleWords('0 8-20/2 * * *', winter, now), 'Every 2 hours, 08:00 to 20:00');
  assert.equal(scheduleWords('once at 2027-01-04 09:00', null, now), 'Once, 4 Jan 2027 09:00');
  // A job on the UK clock (its own timezone) keeps its time all year; one on the host's clock moves.
  assert.equal(scheduleWords('0 8 * * 1', '2027-07-05T07:00:00Z', now), 'Mondays 08:00');
  assert.equal(scheduleWords('0 8 * * 1', '2027-07-05T08:00:00Z', now), 'Mondays 09:00');
  assert.equal(scheduleWords('*/30 6-22 * * *', '2027-07-05T05:00:00Z', now), 'Every 30 min, 06:00 to 22:59');
  assert.equal(scheduleWords('*/30 6-22 * * *', '2027-07-05T06:00:00Z', now), 'Every 30 min, 07:00 to 23:59');
  // A known timezone wins: the UK clock keeps its time, the host's (UTC) moves in summer.
  assert.equal(scheduleWords('0 8 * * 1', '2027-07-05T07:00:00Z', now, 'Europe/London'), 'Mondays 08:00');
  assert.equal(scheduleWords('0 8 * * 1', '2027-07-05T08:00:00Z', now, 'UTC'), 'Mondays 09:00');
  assert.equal(scheduleWords('0 8 * * 1', '2027-07-05T08:00:00Z', now, 'America/Edmonton'), '0 8 * * 1');
  // A paused job's stale next run (last summer) doesn't move the clock: it reads as now.
  assert.equal(scheduleWords('12 7 * * 1-5', '2026-07-01T06:12:00Z', now), 'Weekdays 07:12');
  // A seconds field on the end (croniter's sixth field) changes nothing in words.
  assert.equal(scheduleWords('15 7 3 * * *', winter, now), 'Monthly on the 3rd 07:15');
  // Something it can't put in words is shown as written.
  assert.equal(scheduleWords('15 7 L * *', winter, now), '15 7 L * *');
});

// A small group: two sites that run SEO (with two sub-processes) and a stream of work that runs nothing.
function group(db) {
  routines(db);
  projectSet(db, { name: 'Shop site', brand: 'SC' });
  projectSet(db, { name: 'Food site', brand: 'HC' });
  projectSet(db, { name: 'Press', brand: 'SC' }); // not put on any process, so it runs none
  processSet(db, { name: 'Link building', function: 'marketing', steps: [{ title: 'Send free link asks' }, { title: 'Rank paid options', requirement: 'decision', question: 'Paid links allowed?' }, { title: 'Owner approves each paid deal', who: 'tom' }] });
  processSet(db, { name: 'Content publishing', function: 'marketing', steps: [{ title: 'Plan topics' }, { title: 'Publish' }, { title: 'Check indexing', requirement: 'optional' }] });
  processSet(db, { name: 'SEO', function: 'marketing', purpose: 'Win search traffic', steps: [{ sub_process: 'Content publishing' }, { sub_process: 'Link building' }, { title: 'Weekly report', cadence: 'Weekly' }] });
  processRun(db, { process: 'SEO', project: 'Shop site', state: 'on' });
  processRun(db, { process: 'SEO', project: 'Food site', state: 'on' });
}

test('a process runs only on the projects put on it, and each step reads live from what does it', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  group(db);
  processLink(db, { process: 'Link building', step: 'send-free-link-asks', project: 'Shop site', routine: '000000000002' });
  processLink(db, { process: 'Content publishing', step: 'publish', project: 'Shop site', routine: '000000000001' });
  processLink(db, { process: 'Content publishing', step: 'plan-topics', all_projects: true, routine: 'abcabcabc003' });
  processLink(db, { process: 'SEO', step: 'weekly-report', project: 'Food site', routine: '000000000001' });
  const p = getProcess(db, 'seo');
  assert.deepEqual([p.area.key, p.area.name, p.area.group_name], ['marketing', 'Marketing', '']);
  assert.deepEqual(p.projects.map((x) => x.name).sort(), ['Food site', 'Shop site']);
  const shop = p.projects.find((x) => x.name === 'Shop site');
  const food = p.projects.find((x) => x.name === 'Food site');
  // Content: planned (for every site) and published on the shop; the optional check isn't counted.
  assert.equal(shop.cells[0].state, 'live');
  assert.equal(shop.cells[0].good, 2);
  assert.equal(shop.cells[0].of, 2);
  // Links: asks sent on the shop; paid links a decision not taken; the owner's step done as it comes up.
  assert.equal(shop.cells[1].state, 'live');
  assert.deepEqual(shop.cells[1].cells.map((c) => c.state), ['live', 'optional', 'person']);
  // No report on the shop: a gap; the food site has nothing publishing: its content is a gap.
  assert.equal(shop.cells[2].state, 'gap');
  assert.equal(food.cells[0].state, 'gap');
  assert.equal(food.cells[0].good, 1);
  assert.equal(food.cells[1].state, 'gap');
  assert.equal(food.cells[2].state, 'live');
  assert.equal(shop.good, 2);
  assert.equal(shop.of, 3);
  // A project not put on the process runs none of it, sub-processes included.
  assert.ok(!p.projects.some((x) => x.name === 'Press'));
  assert.ok(!getProcess(db, 'link-building').projects.some((x) => x.name === 'Press'));
  // A routine switched off turns its step Off; failing turns it Failing; a needs-you run turns it Needs you.
  db.prepare("UPDATE task_types SET enabled = 0 WHERE cron_job_id = '000000000002'").run();
  assert.equal(getProcess(db, 'seo').projects.find((x) => x.name === 'Shop site').cells[1].cells[0].state, 'paused');
  db.prepare("UPDATE task_types SET enabled = 1, last_status = 'error', last_run_at = ? WHERE cron_job_id = '000000000002'").run(new Date().toISOString());
  assert.equal(getProcess(db, 'seo').projects.find((x) => x.name === 'Shop site').cells[1].state, 'failing');
  // Taken off: it leaves the grid and its links there go; work can't be linked for it again until it is put back on.
  processRun(db, { process: 'SEO', project: 'Food site', state: 'off' });
  assert.ok(!getProcess(db, 'seo').projects.some((x) => x.name === 'Food site'));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM step_links sl JOIN projects pj ON pj.id = sl.project_id WHERE pj.name = 'Food site'").get().n, 0);
  assert.throws(() => processLink(db, { process: 'Link building', step: 'send-free-link-asks', project: 'Food site', routine: '000000000002' }), /Food site doesn't run SEO/);
  // One project on the process, step by step with its sub-steps opened out.
  const one = processOnProject(db, 'seo', 'shop-site');
  assert.equal(one.steps[1].sub_steps.length, 3);
  assert.equal(one.steps[1].sub_steps[0].cell.links[0].name, 'Journalist requests');
});

test('process_set keeps a step\'s links while its key stays, and refuses what it cannot resolve', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  group(db);
  processLink(db, { process: 'Content publishing', step: 'publish', project: 'Shop site', routine: '000000000001' });
  processSet(db, { name: 'Content publishing', steps: [{ key: 'plan-topics', title: 'Find questions from search data' }, { key: 'publish', title: 'Write and publish one article' }] });
  const p = getProcess(db, 'content-publishing');
  assert.deepEqual(p.steps.map((s) => s.title), ['Find questions from search data', 'Write and publish one article']);
  assert.equal(p.projects.find((x) => x.name === 'Shop site').cells[1].state, 'live');
  // A sub-process runs where its parent runs and shows where it sits.
  assert.equal(p.parent.name, 'SEO');
  assert.deepEqual(p.projects.map((x) => x.name).sort(), ['Food site', 'Shop site']);
  assert.throws(() => processSet(db, { name: 'New thing', area: 'Nope', steps: [{ title: 'A', who: 'Alex!' }, { title: 'B', requirement: 'decision' }] }), /Nothing was saved: step 1: who "Alex!" is not a first name; step 2: a decision step needs its question/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM processes WHERE name = 'New thing'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM process_areas WHERE name = 'Nope'").get().n, 0);
  assert.throws(() => processLink(db, { process: 'SEO', step: 'content-publishing', project: 'Shop site', routine: '000000000001' }), /is a sub-process: link to one of its own steps/);
});

test('process_link finds a sub-process step given under its parent, and a refusal names the steps by title', () => {
  const { db, tasks } = setup();
  tasks.stop();
  group(db);
  // A step of the Link building sub-process, given by its title under SEO, links to that step.
  const r = processLink(db, { process: 'SEO', step: 'Send free link asks', project: 'Shop site', routine: '000000000002' });
  assert.equal(r.linked, true);
  assert.equal(r.process, 'Link building');
  assert.equal(r.step, 'Send free link asks');
  const n = db.prepare("SELECT COUNT(*) AS n FROM step_links l JOIN process_steps s ON s.id = l.step_id JOIN processes p ON p.id = s.process_id WHERE p.name = 'Link building' AND s.key = 'send-free-link-asks'").get().n;
  assert.equal(n, 1);
  // ...and by its key, and removing it the same way undoes exactly that link.
  assert.equal(processLink(db, { process: 'SEO', step: 'send-free-link-asks', project: 'Shop site', routine: '000000000002', remove: true }).removed, true);
  // A title two sub-processes share is refused, naming each.
  processSet(db, { name: 'Link building', steps: [{ title: 'Send free link asks' }, { title: 'Rank paid options', requirement: 'decision', question: 'Paid links allowed?' }, { title: 'Owner approves each paid deal', who: 'tom' }, { title: 'Check indexing' }] });
  assert.throws(() => processLink(db, { process: 'SEO', step: 'Check indexing', project: 'Shop site', routine: '000000000001' }),
    /"Check indexing" is a step of more than one sub-process of SEO: Content publishing > Check indexing, Link building > Check indexing\. Nothing was linked: send it again with the sub-process as process\./);
  // An unknown step lists each step with its title, and the sub-processes' own steps under their names.
  assert.throws(() => processLink(db, { process: 'SEO', step: 'Handle replies', project: 'Shop site', routine: '000000000001' }), (e) => {
    assert.match(e.message, /^No step "Handle replies" in SEO\. Its steps are /);
    assert.match(e.message, /weekly-report \("Weekly report"\)/);
    assert.match(e.message, /Link building: send-free-link-asks \("Send free link asks"\)/);
    assert.match(e.message, /Nothing was linked: send it again with one of these steps\.$/);
    return true;
  });
  // A sub-process given as the step names its own steps.
  assert.throws(() => processLink(db, { process: 'SEO', step: 'Content publishing', project: 'Shop site', routine: '000000000001' }),
    /"Content publishing" is a sub-process: link to one of its own steps instead \(plan-topics \("Plan topics"\); publish \("Publish"\); check-indexing \("Check indexing"\)\)\. Nothing was linked/);
});

test('the process map lays processes under their areas, with the work in no process', async (t) => {
  const { db, base } = await serve(t);
  group(db);
  processLink(db, { process: 'Link building', step: 'send-free-link-asks', project: 'Shop site', routine: '000000000002' });
  const m = processMap(db);
  assert.deepEqual(m.areas.map((a) => a.name), ['Marketing']);
  const marketing = m.areas.find((a) => a.key === 'marketing');
  assert.deepEqual(marketing.processes.map((p) => p.name), ['SEO']); // sub-processes sit under their parent
  assert.deepEqual(marketing.processes[0].sub_views.map((s) => s.name), ['Content publishing', 'Link building']);
  // The routines doing no step are listed; one-off checks apart.
  const loose = m.looseGroups.flatMap((g) => g.orphans);
  assert.ok(loose.some((o) => o.name === 'Nightly health check' && o.kind === 'recurring'));
  assert.ok(!loose.some((o) => o.name === 'Journalist requests'));
  assert.ok(loose.some((o) => o.name === 'One-off follow-up check' && o.kind === 'once'));
  const page = await (await fetch(`${base}/processes`)).text();
  assert.match(page, /<div class="sarea" id="area-marketing"><h2 class="sarea-h">Marketing<\/h2><div class="pc"><a class="pc-main" href="\/processes\/seo"><b class="pc-name">SEO<\/b>/);
  assert.match(page, /<a class="pc-sub" href="\/processes\/link-building">/);
  assert.ok(!page.includes('No process yet') && !page.includes('Legal'), 'only the areas that hold a process');
  assert.match(page, /\d+ gaps on 2 of 2 projects/);
  // By workspace: each project with the processes it runs and how far along; a project on none is listed as such.
  const biz = await (await fetch(`${base}/processes?tab=workspace`)).text();
  assert.match(biz, /<a class="pc-main" href="\/projects\/shop-site"><b class="pc-name">Shop site<\/b><span class="pc-line"><span class="pc-meta">1 process<\/span>/);
  assert.match(biz, /<a class="pc-sub pp-proc" href="\/processes\/seo\/on\/shop-site"[^>]*><span class="pc-sub-n">SEO<\/span>/);
  assert.match(biz, /Runs no process \(1\)[\s\S]*?<a href="\/projects\/press">Press<\/a>/);
  assert.equal(m.byProject.flatMap((b) => b.projects.map((x) => x.name)).sort().join(), 'Food site,Shop site');
  // Its tool answer.
  const list = await callTool(base, 'processes_list', {});
  assert.deepEqual(list.data.areas.map((a) => a.area), ['Marketing']);
  assert.equal(list.data.areas[0].processes[0].name, 'SEO');
  assert.ok(list.data.routines_in_no_process.some((r) => r.name === 'Nightly health check'));
  assert.deepEqual(list.data.areas[0].processes[0].runs_on.sort(), ['Food site (Harbour Coffee)', 'Shop site (Sample Co)'].sort());
  assert.ok(list.data.projects_on_no_process.some((x) => x.startsWith('Press')));
});

test('every part of a process breadcrumb opens something, and the map has each place it points at', async (t) => {
  const { db, base } = await serve(t);
  group(db);
  const map = await (await fetch(`${base}/processes`)).text();
  for (const path of ['/processes/seo', '/processes/link-building', '/processes/link-building/on/shop-site', '/processes/seo/chat']) {
    const html = await (await fetch(`${base}${path}`)).text();
    const navs = html.match(/<nav class="crumb"[^>]*>[\s\S]*?<\/nav>/g) || [];
    const crumb = navs.find((n) => n.includes('href="/processes"'));
    assert.ok(crumb, `${path}: a Processes breadcrumb`);
    // Strip the links and the separators: nothing should be left as plain text.
    const parts = crumb.replace(/^<nav[^>]*>|<\/nav>$/g, '').split('<span>/</span>');
    assert.ok(parts.length >= 2, `${path}: its area in the trail`);
    for (const part of parts) assert.match(part, /^<a href="[^"]+">[^<]+<\/a>$/, `${path}: "${part}" is a link`);
    for (const [, id] of crumb.matchAll(/href="\/processes#([^"]+)"/g)) assert.match(map, new RegExp(`id="${id}"`), `${path}: map has #${id}`);
  }
  // The area's crumb lands on the column that lists the process.
  const seo = await (await fetch(`${base}/processes/seo`)).text();
  const area = seo.match(/href="\/processes#(area-[^"]+)"/)[1];
  const col = map.slice(map.indexOf(`id="${area}"`), map.indexOf('</div></div>', map.indexOf(`id="${area}"`)) + 12);
  assert.match(col, /href="\/processes\/seo"/);
});

test("a process's page: its steps with counts across projects, every project by step, and its chat", async (t) => {
  const { db, tasks, adapter, base } = await serve(t);
  group(db);
  const approvals = await tasks.create({ brand: 'SC', project: 'Shop site', title: 'Paid link approvals', brief: 'b', start: false });
  processLink(db, { process: 'Link building', step: 'send-free-link-asks', project: 'Shop site', routine: '000000000002' });
  processLink(db, { process: 'Link building', step: 'owner-approves-each-paid-deal', project: 'Shop site', task: approvals.ref });
  const page = await (await fetch(`${base}/processes/seo`)).text();
  assert.equal((page.match(/<li class="pf/g) || []).length, 3);
  assert.match(page, /<a class="pf-card" href="\/processes\/link-building">/);
  assert.match(page, /<table class="pmatrix">/);
  assert.match(page, /<a href="\/processes\/seo\/on\/shop-site">Shop site<\/a>/);
  assert.match(page, /<b>Goal<\/b> Win search traffic/);
  assert.match(page, /Chat about this process/);
  // One project on it: the task doing the owner's step, and its state.
  const on = await (await fetch(`${base}/processes/link-building/on/shop-site`)).text();
  assert.match(on, /<h1>Shop site<\/h1>/);
  assert.match(on, new RegExp(`href="/t/${approvals.ref}"`));
  assert.match(on, /Paid links allowed\?/);
  // The project's page shows where it is on each process.
  const proj = await (await fetch(`${base}/projects/shop-site`)).text();
  assert.match(proj, /<h2 class="sec-h">Processes<\/h2>/);
  assert.match(proj, /href="\/processes\/seo\/on\/shop-site"/);
  // The chat: Systems brand, opened from /t/<ref>, its runs know the standard process.
  const chatPage = await (await fetch(`${base}/processes/seo/chat`)).text();
  assert.match(chatPage, /Chat: SEO/);
  const p = getProcess(db, 'seo');
  const chat = getTask(db, `PCHAT-${p.id}`);
  assert.equal(chat.status, 'chat');
  assert.ok(p.id >= 1000, 'new process ids start at 1000, clear of the old process chats');
  assert.equal((await fetch(`${base}/t/PCHAT-${p.id}`, { redirect: 'manual' })).headers.get('location'), '/processes/seo/chat');
  const text = runInstructions(chat, 'https://x', { strategies: strategiesFor(db, chat), process: p });
  assert.match(text, /chat for the standard process "SEO"/);
  assert.match(text, /The process now \(Marketing; /);
  assert.match(text, /Shop site \d of \d/);
  await fetch(`${base}/t/PCHAT-${p.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ text: 'Where is the shop on SEO?' }) });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(adapter.runs.find((x) => x.sessionId === chat.session_id), 'the chat message started a run');
  assert.equal((await callTool(base, 'task_update', { ref: `PCHAT-${p.id}`, summary: 'x' })).isError, true);
  assert.equal((await fetch(`${base}/processes/nope`)).status, 404);
});

test('the tools: process_set, process_run, process_link and processes_list over MCP', async (t) => {
  const { db, base } = await serve(t);
  routines(db);
  await callTool(base, 'project_set', { name: 'Shop site', brand: 'SC' });
  await callTool(base, 'project_set', { name: 'Other shop', brand: 'SC' });
  const made = await callTool(base, 'process_set', { name: 'Order fulfilment', function: 'fulfilment', kind: 'per_item', steps: [{ title: 'Send the order to the supplier' }, { title: 'Pay the supplier', who: 'tom' }, { title: 'Complete the order', cadence: 'Each order' }] });
  assert.equal(made.data.area, 'Fulfilment');
  // Making a process puts no project on it, however many projects could use it.
  assert.deepEqual(made.data.projects, []);
  const early = await callTool(base, 'process_link', { process: 'Order fulfilment', step: '1', project: 'Shop site', routine: 'Journalist requests' });
  assert.equal(early.isError, true);
  assert.match(early.data, /Shop site doesn't run Order fulfilment/);
  const on = await callTool(base, 'process_run', { process: 'Order fulfilment', project: 'Shop site', state: 'on' });
  assert.equal(on.data.runs_it, true);
  const listed = await callTool(base, 'processes_list', { name: 'Order fulfilment' });
  assert.deepEqual(listed.data.projects.map((x) => x.project), ['Shop site']);
  assert.equal(listed.data.projects[0].steps['send-the-order-to-the-supplier'], 'Gap');
  assert.equal(listed.data.projects[0].steps['complete-the-order'], 'As it comes up');
  const link = await callTool(base, 'process_link', { process: 'Order fulfilment', step: '1', project: 'Shop site', routine: 'Journalist requests' });
  assert.equal(link.data.linked, true);
  const one = await callTool(base, 'processes_list', { name: 'Order fulfilment', project: 'Shop site' });
  assert.equal(one.data.progress, '1 of 1');
  assert.equal(one.data.steps[0].state, 'Running');
  // One project: the processes it runs; a project on none says so.
  const mine = await callTool(base, 'processes_list', { project: 'Shop site' });
  assert.deepEqual(mine.data.runs.map((r) => [r.process, r.progress]), [['Order fulfilment', '1 of 1']]);
  assert.deepEqual((await callTool(base, 'processes_list', { project: 'Other shop' })).data.runs, []);
  assert.equal((await callTool(base, 'process_run', { process: 'Order fulfilment', project: 'Shop site', state: 'auto' })).isError, true);
  const off = await callTool(base, 'process_run', { process: 'Order fulfilment', project: 'Shop site', state: 'off' });
  assert.equal(off.data.runs_it, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_links').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 0);
});

test('moving off project kinds keeps only the projects with work linked, and the owner\'s switch-offs', () => {
  const { db, tasks } = setup();
  tasks.stop();
  routines(db);
  for (const n of ['Shop site', 'Quiet site', 'Tracking only']) projectSet(db, { name: n, brand: 'SC' });
  processSet(db, { name: 'Social', function: 'marketing', steps: [{ title: 'Post' }] });
  processSet(db, { name: 'Words', function: 'marketing', steps: [{ title: 'Write' }] });
  processSet(db, { name: 'Content', function: 'marketing', steps: [{ sub_process: 'Words' }, { title: 'Report' }] });
  // The old shape: a kind on each process and project, a switch-off, and links.
  db.exec("ALTER TABLE processes ADD COLUMN applies_to TEXT NOT NULL DEFAULT ''; ALTER TABLE projects ADD COLUMN types TEXT NOT NULL DEFAULT ''");
  db.exec("UPDATE processes SET applies_to = 'business'; UPDATE projects SET types = 'business'");
  setupSearch(db); // as on the live data: search's triggers read the old column
  const id = (t, n) => db.prepare(`SELECT id FROM ${t} WHERE name = ?`).get(n).id;
  const step = (proc, key) => db.prepare('SELECT id FROM process_steps WHERE process_id = ? AND key = ?').get(id('processes', proc), key).id;
  const typeId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = '000000000002'").get().id;
  const link = (s, pj) => db.prepare('INSERT INTO step_links (step_id, project_id, type_id, created_at) VALUES (?, ?, ?, 1)').run(s, pj, typeId);
  link(step('Social', 'post'), id('projects', 'Shop site'));
  link(step('Words', 'write'), id('projects', 'Shop site')); // a sub-process's step: the top process runs there
  link(step('Social', 'post'), id('projects', 'Tracking only'));
  db.prepare("INSERT INTO process_runs (process_id, project_id, state, reason, updated_at) VALUES (?, ?, 'off', 'Tracking only', 1)").run(id('processes', 'Social'), id('projects', 'Tracking only'));
  setupProcesses(db);
  const runs = db.prepare('SELECT p.name AS process, pj.name AS project, r.state FROM process_runs r JOIN processes p ON p.id = r.process_id JOIN projects pj ON pj.id = r.project_id ORDER BY 1, 2').all();
  assert.deepEqual(runs, [
    { process: 'Content', project: 'Shop site', state: 'on' },
    { process: 'Social', project: 'Shop site', state: 'on' },
  ]);
  // The switched-off project's link went; kinds are gone from both tables.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_links').get().n, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('processes') WHERE name = 'applies_to'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('projects') WHERE name = 'types'").get().n, 0);
  assert.deepEqual(getProcess(db, 'social').projects.map((x) => x.name), ['Shop site']);
  // Search makes its triggers again without the old column, and a process change still reaches it.
  setupSearch(db);
  processSet(db, { name: 'Social', purpose: 'Be seen weekly' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM search_docs WHERE search_docs MATCH 'weekly'").get().n, 1);
  // Running it again changes nothing.
  setupProcesses(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM process_runs').get().n, 2);
});

test('a run cut by a restart is not failing, and a system that does a step by itself counts as doing it', async (t) => {
  const { db, base } = await serve(t);
  group(db);
  processLink(db, { process: 'Link building', step: 'send-free-link-asks', project: 'Shop site', routine: '000000000002' });
  db.prepare("UPDATE task_types SET last_status = 'error', last_error = 'interrupted', last_run_at = ? WHERE cron_job_id = '000000000002'").run(new Date().toISOString());
  let c = processOnProject(db, 'link-building', 'shop-site').steps[0].cell;
  assert.equal(c.state, 'live');
  assert.match(c.links[0].note, /cut short by a restart/);
  db.prepare("UPDATE task_types SET last_error = 'RuntimeError: Cron job x was cancelled while waiting for a run slot' WHERE cron_job_id = '000000000002'").run();
  assert.equal(processOnProject(db, 'link-building', 'shop-site').steps[0].cell.state, 'live');
  db.prepare("UPDATE task_types SET last_error = 'Hermes said 500' WHERE cron_job_id = '000000000002'").run();
  assert.equal(processOnProject(db, 'link-building', 'shop-site').steps[0].cell.state, 'failing');
  // A dashboard job that does a step for every site.
  const r = await callTool(base, 'process_link', { process: 'SEO', step: 'weekly-report', all_projects: true, system: 'Hub weekly report', system_url: 'https://hub.example.com/status' });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  const p = getProcess(db, 'seo');
  assert.ok(p.projects.every((x) => x.cells[2].state === 'live'));
  const one = await callTool(base, 'processes_list', { name: 'SEO', project: 'Food site' });
  assert.deepEqual(one.data.steps[2].done_by, ['system Hub weekly report (all projects)']);
  const page = await (await fetch(`${base}/processes/seo/on/food-site`)).text();
  assert.match(page, /href="https:\/\/hub.example.com\/status" target="_blank" rel="noopener">.*<span>Hub weekly report<\/span>/);
  // One of routine, task or system; a system link must be https.
  assert.equal((await callTool(base, 'process_link', { process: 'SEO', step: 'weekly-report', project: 'Food site', system: 'X', routine: '000000000001' })).isError, true);
  assert.equal((await callTool(base, 'process_link', { process: 'SEO', step: 'weekly-report', project: 'Food site', system: 'X', system_url: 'javascript:alert(1)' })).isError, true);
});

test("the cron sync keeps each job's state, run limit and clock", async () => {
  const { db, tasks } = setup();
  tasks.stop();
  const { createCronSync } = await import('../src/cronsync.js');
  const jobs = [
    { id: 'aaa111bbb222', name: 'Dated read', enabled: true, state: 'scheduled', repeat: { times: 1, completed: 0 }, timezone: 'Europe/London', schedule: { display: '30 9 11 1 *' }, next_run_at: '2027-01-11T09:30:00+00:00' },
    { id: 'ccc333ddd444', name: 'A week of runs', enabled: false, state: 'completed', repeat: { times: 7, completed: 7 }, schedule: { display: '30 8 * * *' } },
    { id: 'eee555fff666', name: 'Monthly close', enabled: false, state: 'paused', paused_reason: 'Starts after the notice ends on 5 Jan; the handover run resumes it', schedule: { display: '0 9 6 * *' } },
    { id: 'ggg777hhh888', name: 'Weekly pass', enabled: true, state: 'scheduled', last_status: 'error', last_run_at: new Date(Date.now() - 3600_000).toISOString(), schedule: { display: '44 5 * * 6' } },
  ];
  const sync = createCronSync({ db, adapter: { jobs: async () => jobs, jobRuns: async () => ({ data: [] }), jobOfSession: () => null }, log: quiet });
  await sync.syncJobs?.() ?? sync.sync?.();
  const rows = db.prepare("SELECT cron_job_id, job_state, job_repeat_times, job_timezone FROM task_types WHERE cron_job_id IN ('aaa111bbb222', 'ccc333ddd444') ORDER BY cron_job_id").all();
  assert.deepEqual(rows, [
    { cron_job_id: 'aaa111bbb222', job_state: 'scheduled', job_repeat_times: 1, job_timezone: 'Europe/London' },
    { cron_job_id: 'ccc333ddd444', job_state: 'completed', job_repeat_times: 7, job_timezone: null },
  ]);
  projectSet(db, { name: 'Group', brand: 'SC' });
  processSet(db, { name: 'Week', function: 'admin', steps: [{ title: 'Ran its week' }, { title: 'Read' }, { title: 'Close' }, { title: 'Pass' }] });
  processRun(db, { process: 'Week', project: 'Group', state: 'on' });
  for (const [step, job] of [['ran-its-week', 'ccc333ddd444'], ['read', 'aaa111bbb222'], ['close', 'eee555fff666'], ['pass', 'ggg777hhh888']]) processLink(db, { process: 'Week', step, project: 'Group', routine: job });
  const cellsNow = () => processOnProject(db, 'week', 'group').steps.map((s) => s.cell);
  let c = cellsNow();
  // A paused job says why, as written when it was paused (refs left out).
  assert.equal(c[2].state, 'paused');
  assert.equal(c[2].note, 'Starts after the notice ends on 5 Jan; the handover run resumes it');
  // A run whose cron turn errored shows as failing, until its run task shows the work went on.
  assert.equal(c[3].state, 'failing');
  const typeId = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'ggg777hhh888'").get().id;
  db.prepare("INSERT INTO tasks (ref, brand_id, task_type_id, title, brief, status, created_at, updated_at) VALUES ('SC-901', 1, ?, 'Weekly pass run', '', 'done', ?, ?)").run(typeId, Date.now() - 3500_000, Date.now());
  c = cellsNow();
  assert.equal(c[3].state, 'live');
  // A job that has run its course no longer does the step: a gap.
  assert.equal(c[0].state, 'gap');
  assert.equal(c[1].links[0].when, 'Once, 11 Jan 2027 09:30');
  // On the project's map a one-off shows its date once, with no 'next' repeating it.
  const { processOnProjectPage } = await import('../src/views.js');
  const html = processOnProjectPage(processOnProject(db, 'week', 'group'));
  assert.match(html, /Once, 11 Jan 2027 09:30<\/span>/);
  assert.doesNotMatch(html, /Once, 11 Jan 2027 09:30<span class="nw">/);
});

test('a step whose task waits on somebody outside reads Waiting, not In progress', async (t) => {
  const { db, base } = await serve(t);
  await callTool(base, 'project_set', { name: 'Shop site', brand: 'SC' });
  await callTool(base, 'process_set', { name: 'Supplier set-up', function: 'fulfilment', kind: 'per_item', steps: [{ title: 'Agree the terms' }, { title: 'Load the range' }] });
  await callTool(base, 'process_set', { name: 'New supplier', function: 'fulfilment', kind: 'per_item', steps: [{ title: 'Set them up', sub_process: 'Supplier set-up' }] });
  for (const process of ['Supplier set-up', 'New supplier']) await callTool(base, 'process_run', { process, project: 'Shop site', state: 'on' });
  const ref = {};
  for (const [step, status] of [['1', 'waiting'], ['2', 'working']]) {
    ref[step] = (await callTool(base, 'task_create', { title: `Step ${step}`, brand: 'SC', brief: 'x', start: false })).data.ref;
    db.prepare('UPDATE tasks SET status = ? WHERE ref = ?').run(status, ref[step]);
    assert.equal((await callTool(base, 'process_link', { process: 'Supplier set-up', step, project: 'Shop site', task: ref[step] })).data.linked, true);
  }
  const steps = async () => (await callTool(base, 'processes_list', { name: 'Supplier set-up', project: 'Shop site' })).data;
  const one = await steps();
  assert.deepEqual(one.steps.map((s) => s.state), ['Waiting', 'In progress']);
  assert.equal(one.progress, '2 of 2', 'a step that waits is still covered, not a gap');
  const page = async (p) => (await fetch(`${base}${p}`)).text();
  const on = await page('/processes/supplier-set-up/on/shop-site');
  assert.match(on, /ps-state st-waiting">Waiting</);
  assert.match(on, /ps-state st-progress">In progress</);
  assert.match(await page('/processes/supplier-set-up'), /kdot st-waiting"><\/i>Waiting on somebody outside/);
  assert.match(on, /2 of 2 steps covered/);
  // A process inside another reads Waiting only when nothing else in it is moving.
  const outer = async () => (await callTool(base, 'processes_list', { name: 'New supplier', project: 'Shop site' })).data.steps[0].state;
  assert.equal(await outer(), 'Running');
  db.prepare("UPDATE tasks SET status = 'waiting' WHERE ref = ?").run(ref['2']);
  assert.equal(await outer(), 'Waiting');
});
