// The areas processes are filed under are the install's own, and a workspace's processes are the
// ones its projects run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson } from '../src/auth.js';
import { canSee, listPeople, savePerson } from '../src/people.js';
import { listProcesses, processAreaSet, processAreas, processLink, processMap, processRun, processSet, setupProcesses } from '../src/processes.js';
import { ensureProject, projectSet } from '../src/projects.js';
import { peoplePage } from '../src/views.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';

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
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...ctx, base, page: async (path) => (await fetch(base + path)).text() };
}

const mcp = async (base, method, params) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json()).result;
};
const callTool = async (base, name, args) => {
  const r = await mcp(base, 'tools/call', { name, arguments: args });
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

const step = (title) => [{ title }];
const paths = (db) => processAreas(db).map((a) => (a.group_name ? `${a.group_name} > ${a.name}` : a.name));
const tabOpen = (html) => html.match(/id="ptab-([a-z]+)"[^>]*aria-selected="true"/)?.[1];
const tabCount = (html, tab) => Number(html.match(new RegExp(`id="ptab-${tab}"[\\s\\S]*?<span class="tab-n">(\\d+)</span>`))[1]);
const slugOf = (db, key) => db.prepare("SELECT t.slug FROM tags t JOIN brands b ON b.id = t.brand_id WHERE t.kind = 'brand' AND b.key = ?").pluck().get(key);

// A database as an install keeps it with no areas of its own yet: each process filed under a key,
// access given by key, and no table of areas.
async function keyedInstall(db) {
  projectSet(db, { name: 'Shop site', brand: 'SC' });
  processSet(db, { name: 'Board pack', function: 'strategy', steps: step('Write it') });
  processSet(db, { name: 'SEO', function: 'marketing', pos: 2, steps: step('Publish') });
  processSet(db, { name: 'Paid ads', function: 'marketing', pos: 1, steps: step('Check spend') });
  processSet(db, { name: 'Roadmap', function: 'rd', steps: step('Review') });
  processSet(db, { name: 'Bookkeeping', function: 'finance', steps: step('Reconcile') });
  processSet(db, { name: 'Site checks', function: 'finance', steps: step('Walk round') });
  processSet(db, { name: 'Filing', function: 'finance', steps: step('File') });
  db.prepare("UPDATE processes SET function = 'Site <b>visits</b>' WHERE name = 'Site checks'").run();
  db.prepare("UPDATE processes SET function = '' WHERE name = 'Filing'").run();
  processRun(db, { process: 'SEO', project: 'Shop site', state: 'on' });
  const staff = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  savePerson(db, staff, { access: { workspace: [], function: ['marketing', 'legal'] } });
  db.prepare("INSERT INTO access (user_id, kind, value) VALUES (?, 'function', 'long-gone')").run(staff);
  db.exec('DROP TABLE process_areas');
  return staff;
}

test('an install that filed its processes under the stock areas keeps its map and its access by area', async (t) => {
  const { db, tasks, page } = await serve(t);
  const staff = await keyedInstall(db);
  const task = db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand: 'HC', title: 'Write the article', brief: 'b', start: false })).ref);
  processLink(db, { process: 'SEO', step: 'Publish', task: task.ref, all_projects: true });
  const rows = () => ({ processes: db.prepare('SELECT id, slug, name, function, parent_id, pos FROM processes ORDER BY id').all(), access: db.prepare('SELECT user_id, kind, value FROM access ORDER BY user_id, kind, value').all() });
  const was = rows();
  setupProcesses(db);
  const once = db.prepare('SELECT * FROM process_areas ORDER BY id').all();
  setupProcesses(db);
  assert.deepEqual(db.prepare('SELECT * FROM process_areas ORDER BY id').all(), once, 'a second start adds nothing');
  assert.deepEqual(rows(), was, 'no process moved and no access changed');
  // The areas in use, and the ones access names, in the order and under the groups they had.
  assert.deepEqual(paths(db), ['CEO', 'CEO > Strategy and planning', 'Customer', 'Customer > Marketing', 'Product', 'Product > Product development', 'Business', 'Business > Finance', 'Business > Legal', 'Site <b>visits</b>']);
  assert.equal(processAreas(db).find((a) => a.key === 'customer').about, 'Win, sell to and look after customers');
  const m = processMap(db);
  assert.deepEqual(m.areas.map((a) => [a.name, a.areas.map((x) => [x.name, x.processes.map((p) => p.name)])]), [
    ['CEO', [['Strategy and planning', ['Board pack']]]],
    ['Customer', [['Marketing', ['Paid ads', 'SEO']]]],
    ['Product', [['Product development', ['Roadmap']]]],
    ['Business', [['Finance', ['Bookkeeping']]]],
    ['Site <b>visits</b>', []],
  ]);
  assert.deepEqual(m.loose.map((p) => p.name), ['Filing']);
  const html = await page('/processes');
  assert.match(html, /<section class="sgroup" id="area-customer"><header class="sg-h"><h2>Customer<\/h2><p>Win, sell to and look after customers<\/p><\/header><div class="sareas"><div class="sarea" id="area-marketing"><h3 class="sarea-h">Marketing<\/h3>/);
  assert.match(html, /<h2 class="sarea-h">Site &lt;b&gt;visits&lt;\/b&gt;<\/h2>/);
  assert.ok(!html.includes('Legal') && !html.includes('No process yet'), 'an area holding no process is not drawn');
  // Access by area still opens the work of its processes, and reads by the area's name.
  assert.equal(canSee(db, { id: staff, role: 'member' }, task), true);
  const people = peoplePage({ people: listPeople(db), agents: [], brands: [], processes: db.prepare('SELECT id, name, function FROM processes WHERE parent_id IS NULL ORDER BY function, pos, name').all(), areas: processAreas(db), me: { id: 1 } });
  assert.match(people, /name="function" value="marketing" checked><span>All of Marketing<\/span>/);
  assert.match(people, /name="function" value="legal" checked><span>All of Legal<\/span>/);
  assert.ok(!/departments/i.test(people));
});

test('a start-up on areas it cannot read leaves the processes as they are, and the map still draws', async (t) => {
  const { db, page } = await serve(t);
  processSet(db, { name: 'SEO', function: 'marketing', steps: step('Publish') });
  db.exec('DROP TABLE process_areas; CREATE TABLE process_areas (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, about TEXT NOT NULL DEFAULT \'\', parent_id INTEGER, pos INTEGER NOT NULL DEFAULT 0, extra TEXT NOT NULL)');
  assert.doesNotThrow(() => setupProcesses(db));
  assert.equal(db.prepare('SELECT function FROM processes').pluck().get(), 'marketing');
  assert.match(await page('/processes'), /<h2 class="sarea-h">marketing<\/h2><div class="pc"><a class="pc-main" href="\/processes\/seo">/);
});

test('a new install has no areas, and makes its own as its processes are filed', async (t) => {
  const { db, page } = await serve(t);
  const empty = await page('/processes');
  assert.match(empty, /<p class="empty tab-empty">No processes yet\. Ask [^<]+ to write one down, and it shows here\.<\/p>/);
  for (const word of ['CEO', 'what we sell', 'No process yet', 'class="sarea"', 'every required step']) assert.ok(!empty.includes(word), word);
  assert.match(await page('/overview'), /Process gaps<\/h2><p class="empty">No processes yet\.<\/p>/);
  assert.deepEqual(processAreas(db), []);
  // A process needs no area.
  processSet(db, { name: 'Morning checks', steps: step('Look') });
  assert.equal(listProcesses(db, { name: 'Morning checks' }).area, undefined);
  // A new name makes the area; the same name in any case, or its path, is that area again.
  const made = processSet(db, { name: 'Winter appeal', area: 'Fundraising', steps: step('Write the appeal') });
  assert.equal(made.area, 'Fundraising');
  assert.match(made.note, /Fundraising is a new area/);
  assert.equal(processSet(db, { name: 'Gift Aid claim', area: 'fundraising', steps: step('Submit') }).note, undefined);
  processSet(db, { name: 'Rota', area: 'Volunteers', steps: step('Fill next week') });
  processSet(db, { name: 'Trustee meeting', area: 'Governance', steps: step('Agenda') });
  assert.deepEqual(paths(db), ['Fundraising', 'Volunteers', 'Governance']);
  // A sub-process sits in its parent's area unless it is given its own.
  processSet(db, { name: 'Thank donors', part_of: 'Winter appeal', steps: step('Write') });
  assert.equal(listProcesses(db, { name: 'Thank donors' }).area, 'Fundraising');
  // Order, a group, a new name.
  processAreaSet(db, { name: 'Governance', pos: -1 });
  assert.deepEqual(paths(db), ['Governance', 'Fundraising', 'Volunteers']);
  processAreaSet(db, { name: 'People and money', about: 'What keeps us going' });
  processAreaSet(db, { name: 'Fundraising', part_of: 'People and money' });
  const moved = processAreaSet(db, { name: 'Volunteers', part_of: 'People and money', rename_to: 'Volunteering' });
  assert.deepEqual(moved.areas, ['Governance', 'People and money', 'People and money > Fundraising', 'People and money > Volunteering']);
  assert.equal(listProcesses(db, { name: 'Rota' }).area, 'People and money > Volunteering');
  assert.equal(processSet(db, { name: 'Rota', area: 'People and money > Volunteering' }).area, 'People and money > Volunteering');
  // One level deep, and nothing is removed while something sits in it.
  assert.throws(() => processAreaSet(db, { name: 'Governance', part_of: 'Fundraising' }), /Nothing was saved: Fundraising already sits under another area/);
  assert.throws(() => processAreaSet(db, { name: 'People and money', part_of: 'Governance' }), /has areas under it/);
  assert.throws(() => processAreaSet(db, { name: 'Volunteering', remove: true }), /Nothing was removed: Volunteering holds Rota/);
  assert.throws(() => processAreaSet(db, { name: 'People and money', remove: true }), /Fundraising, Volunteering sit under People and money/);
  // Out of any area with "", and an area nothing sits in can go, with the access that named it.
  processSet(db, { name: 'Rota', area: '' });
  assert.equal(listProcesses(db, { name: 'Rota' }).area, undefined);
  const staff = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  savePerson(db, staff, { access: { workspace: [], function: ['volunteers'] } });
  assert.deepEqual(processAreaSet(db, { name: 'Volunteering', remove: true }).areas, ['Governance', 'People and money', 'People and money > Fundraising']);
  assert.equal(db.prepare("SELECT COUNT(*) FROM access WHERE kind = 'function'").pluck().get(), 0);
  // The map: the processes in no area, then the areas in their order, under their own names.
  const m = processMap(db);
  assert.deepEqual(m.loose.map((p) => p.name), ['Morning checks', 'Rota']);
  assert.deepEqual(m.areas.map((a) => [a.name, a.processes.map((p) => p.name), a.areas.map((x) => x.name)]), [['Governance', ['Trustee meeting'], []], ['People and money', [], ['Fundraising']]]);
  const html = await page('/processes');
  assert.match(html, /<div class="sareas"><div class="pc"><a class="pc-main" href="\/processes\/morning-checks">/);
  assert.match(html, /<div class="sarea" id="area-governance"><h2 class="sarea-h">Governance<\/h2>/);
  assert.match(html, /<section class="sgroup" id="area-people-and-money"><header class="sg-h"><h2>People and money<\/h2><p>What keeps us going<\/p>/);
  assert.match(await page('/processes/thank-donors'), /<a href="\/processes#area-people-and-money">People and money<\/a><span>\/<\/span><a href="\/processes#area-fundraising">Fundraising<\/a><span>\/<\/span><a href="\/processes\/winter-appeal">Winter appeal<\/a>/);
  // The tool's list names every area, so the agent files the next process under one of them.
  const list = listProcesses(db);
  assert.deepEqual(list.areas.map((a) => [a.area, a.processes.map((p) => p.name)]), [['Governance', ['Trustee meeting']], ['People and money', []], ['People and money > Fundraising', ['Gift Aid claim', 'Winter appeal']]]);
  assert.deepEqual(list.processes_in_no_area.map((p) => p.name), ['Morning checks', 'Rota']);
});

test('the older words still work: function for area, its keys, and the business tab', async (t) => {
  const { db, base, page } = await serve(t);
  projectSet(db, { name: 'Shop site', brand: 'SC' });
  const made = await callTool(base, 'process_set', { name: 'SEO', function: 'marketing', steps: step('Publish') });
  assert.equal(made.data.area, 'Marketing');
  assert.equal(db.prepare('SELECT function FROM processes').pluck().get(), 'marketing');
  assert.equal((await callTool(base, 'process_set', { name: 'Roadmap', function: 'Product development', steps: step('Review') })).data.area, 'Product development');
  assert.equal(db.prepare("SELECT key FROM process_areas WHERE name = 'Product development'").pluck().get(), 'rd');
  // On an install that holds the group, an area asked for by a stock key sits under it, in its place.
  processAreaSet(db, { name: 'Customer' });
  processAreaSet(db, { name: 'Marketing', part_of: 'Customer' });
  processSet(db, { name: 'Quotes', function: 'sales', steps: step('Send') });
  assert.deepEqual(paths(db), ['Product development', 'Customer', 'Customer > Marketing', 'Customer > Sales']);
  // The four tools an agent already holds, and the one for areas.
  const tools = (await mcp(base, 'tools/list', {})).tools;
  for (const name of ['processes_list', 'process_set', 'process_link', 'process_run', 'process_area_set']) assert.ok(tools.some((x) => x.name === name), name);
  const set = tools.find((x) => x.name === 'process_set');
  assert.ok(set.inputSchema.properties.function && set.inputSchema.properties.area);
  assert.deepEqual(set.inputSchema.required, ['name']);
  for (const x of tools.filter((y) => y.name.startsWith('process'))) assert.doesNotMatch(JSON.stringify(x), /Tamer|pillar|businesses|a business/i, x.name);
  const area = await callTool(base, 'process_area_set', { name: 'Sales', rename_to: 'Selling' });
  assert.deepEqual([area.data.area, area.data.key, area.data.part_of], ['Selling', 'sales', 'Customer']);
  // An old link to the tab by workspace opens it.
  processRun(db, { process: 'SEO', project: 'Shop site', state: 'on' });
  const by = await page('/processes?tab=business');
  assert.equal(tabOpen(by), 'workspace');
  assert.match(by, /data-l="By workspace"/);
  assert.match(by, /<section class="tabpanel" role="tabpanel" id="ppanel-workspace" data-rpanel="workspace" aria-labelledby="ptab-workspace"><p class="pkey/);
  assert.ok(!/By business/.test(by));
  assert.equal(tabOpen(await page('/processes?tab=workspace')), 'workspace');
});

test("a workspace's processes are the ones its projects run", async (t) => {
  const { db, page } = await serve(t);
  projectSet(db, { name: 'Shop site', brand: 'SC' });
  projectSet(db, { name: 'Food site', brand: 'HC' });
  processSet(db, { name: 'Invoicing', area: 'Money', steps: step('Send the invoice') });
  processSet(db, { name: 'Menu changes', area: 'Kitchen', steps: step('Print') });
  processSet(db, { name: 'Stock take', area: 'Money', steps: step('Count') });
  processRun(db, { process: 'Invoicing', project: 'Shop site', state: 'on' });
  processRun(db, { process: 'Invoicing', project: 'Food site', state: 'on' });
  processRun(db, { process: 'Menu changes', project: 'Food site', state: 'on' });
  const sc = db.prepare("SELECT id FROM brands WHERE key = 'SC'").pluck().get();
  const m = processMap(db, { brandIds: [sc] });
  assert.deepEqual(m.top.map((p) => p.name), ['Invoicing']);
  assert.deepEqual(m.areas.map((a) => a.name), ['Money']);
  const ws = await page(`/processes?tags=${slugOf(db, 'SC')}`);
  assert.equal(tabCount(ws, 'map'), 1);
  assert.match(ws, /href="\/processes\/invoicing\?tags=/);
  for (const word of ['Menu changes', 'Stock take', 'Kitchen', 'No project runs it']) assert.ok(!ws.includes(word), word);
  // Every workspace together: all three, the one no project runs among them.
  const all = await page('/processes');
  assert.equal(tabCount(all, 'map'), 3);
  for (const word of ['Invoicing', 'Menu changes', 'Stock take', 'No project runs it']) assert.ok(all.includes(word), word);
  // A workspace whose projects run none says so in a line.
  assert.match(await page(`/processes?tags=${slugOf(db, 'SYS')}`), /<p class="empty tab-empty">No project here runs a process yet\.<\/p>/);
});

test('a routine in no process is listed under its workspace, its project\'s workspace, or none', async (t) => {
  const { db, page } = await serve(t);
  db.prepare('DELETE FROM task_types').run();
  const shop = projectSet(db, { name: 'Shop site', brand: 'SC' });
  const add = (name, job) => Number(db.prepare("INSERT INTO task_types (name, cron_job_id, schedule, enabled, last_status) VALUES (?, ?, '4 8 * * 1', 1, 'ok')").run(name, job).lastInsertRowid);
  add('Backup check', 'aaaaaaaaa001');
  db.prepare('INSERT INTO type_projects (type_id, project_id) VALUES (?, (SELECT id FROM projects WHERE slug = ?))').run(add('Stock report', 'aaaaaaaaa002'), shop.slug || 'shop-site');
  const groups = processMap(db).looseGroups.map((g) => [g.brand.name, g.orphans.map((o) => o.name)]);
  assert.deepEqual(groups, [['Sample Co', ['Stock report']], ['No workspace', ['Backup check']]]);
  const html = await page('/processes?tab=loose');
  assert.equal(tabCount(html, 'loose'), 2);
  assert.match(html, /<h2 class="sec-h">No workspace<\/h2>/);
  assert.ok(!html.includes('Every repeating routine does a step of a process.'));
  assert.deepEqual(listProcesses(db).routines_in_no_process, [{ name: 'Stock report', cron_job_id: 'aaaaaaaaa002', brand: 'Sample Co' }, { name: 'Backup check', cron_job_id: 'aaaaaaaaa001' }]);
  // Its own workspace's tab counts it; another's does not.
  assert.equal(tabCount(await page(`/processes?tags=${slugOf(db, 'SC')}`), 'loose'), 1);
  assert.equal(tabCount(await page(`/processes?tags=${slugOf(db, 'HC')}`), 'loose'), 0);
});

test('a project name two workspaces share is never guessed: the tools ask which workspace', async (t) => {
  const { db, base } = await serve(t);
  const brandId = (key) => db.prepare('SELECT id FROM brands WHERE key = ?').pluck().get(key);
  for (const key of ['SC', 'HC']) ensureProject(db, 'Website', brandId(key));
  projectSet(db, { name: 'Press', brand: 'SC' });
  processSet(db, { name: 'Publishing', steps: step('Write the page') });
  const vague = await callTool(base, 'process_run', { process: 'Publishing', project: 'Website', state: 'on' });
  assert.equal(vague.isError, true);
  assert.match(vague.data, /Sample Co and Harbour Coffee each have a project called "Website"\. Nothing was changed: send it again with brand, the workspace you mean\./);
  assert.equal(db.prepare('SELECT COUNT(*) FROM process_runs').pluck().get(), 0);
  assert.equal((await callTool(base, 'process_run', { process: 'Publishing', project: 'Website', brand: 'Harbour Coffee', state: 'on' })).data.runs_it, true);
  const runs = () => db.prepare('SELECT b.key FROM process_runs r JOIN projects p ON p.id = r.project_id JOIN brands b ON b.id = p.brand_id ORDER BY b.key').pluck().all();
  assert.deepEqual(runs(), ['HC']);
  assert.equal((await callTool(base, 'process_link', { process: 'Publishing', step: '1', project: 'Website', system: 'Site builder' })).isError, true);
  assert.equal((await callTool(base, 'process_link', { process: 'Publishing', step: '1', project: 'Website', brand: 'HC', system: 'Site builder' })).data.linked, true);
  assert.equal((await callTool(base, 'processes_list', { project: 'Website' })).isError, true);
  assert.deepEqual((await callTool(base, 'processes_list', { project: 'Website', brand: 'SC' })).data.runs, []);
  assert.equal((await callTool(base, 'processes_list', { project: 'Website', brand: 'HC' })).data.runs.length, 1);
  assert.match((await callTool(base, 'process_run', { process: 'Publishing', project: 'Website', brand: 'Nowhere', state: 'on' })).data, /No workspace called "Nowhere"/);
  // A name only one workspace uses needs no workspace, and a slug of its own is one project.
  assert.equal((await callTool(base, 'process_run', { process: 'Publishing', project: 'Press', state: 'on' })).data.runs_it, true);
  assert.deepEqual(runs(), ['HC', 'SC']);
  const slug = db.prepare("SELECT slug FROM projects WHERE name = 'Website' AND brand_id = ?").pluck().get(brandId('HC'));
  assert.equal(slug, 'website-2');
  assert.equal((await callTool(base, 'process_run', { process: 'Publishing', project: slug, state: 'off' })).isError, false);
  assert.deepEqual(runs(), ['SC']);
});
