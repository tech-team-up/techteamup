// A business is called by many names: its own, "&" or "and", its company name, its web address. Every
// tool that reads by one answers for the same business, so a list is never refused for a real name
// and never quietly cut down to one of the business's projects that happens to sound like it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { listTasks, tagSet } from '../src/db.js';
import { ensureProject } from '../src/projects.js';
import { withProjectScope } from '../src/projectscope.js';
import { taskListArgs } from '../src/mcp.js';
import { quiet, setup } from './helpers.js';

const idOf = (db, key) => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;

async function serve(t) {
  const ctx = setup();
  const { db, tasks } = ctx;
  const app = createApp({ db, tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const add = (brand, project, title) => tasks.create({ brand, project, title, brief: 'b', start: false });
  tagSet(db, { name: 'Fern Oak', kind: 'brand' });
  tagSet(db, { name: 'Fern Oak', aliases: ['F&O Trading', 'Woodland Goods'] });
  // A site project named like the business: the loose match that hid the rest of its work.
  ensureProject(db, 'Website', idOf(db, 'HC'));
  const site = ensureProject(db, 'Website', idOf(db, 'FO'));
  db.prepare('UPDATE projects SET aliases = ? WHERE id = ?').run(JSON.stringify(['Fern Oak shop', 'fernoak.com']), site.id);
  await add('Fern Oak', 'Website', 'Home page');
  await add('Fern Oak', 'Catalogue', 'Price list');
  await add('Fern Oak', '', 'One-off for Fern');
  await add('HC', '', 'One-off for Harbour');
  await add('LL', 'Brass Lamps', 'Lamp range');
  const call = async (name, args) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const r = (await res.json()).result;
    return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
  };
  return { ...ctx, call, base: `http://127.0.0.1:${server.address().port}` };
}

// Every name the business goes by. A tool that reads by brand joins READERS; both are checked in full.
const NAMES = ['Fern Oak', 'fern oak', 'fern-oak', 'FO', 'Fern & Oak', 'Fern and Oak', 'F&O Trading', 'F and O Trading', 'f-and-o-trading', 'Woodland Goods', 'fernoak.com', 'fernoak.co.uk', 'Fern Oak Ltd', 'Fern & Oak Limited', 'F&O Trading Ltd'];
const titles = (r) => r.data.map((x) => x.title).sort();
const READERS = {
  'task_list brand': async (c, s) => titles(await c.call('task_list', { brand: s })),
  'task_list tags': async (c, s) => titles(await c.call('task_list', { tags: [s] })),
  'projects_list brand': async (c, s) => (await c.call('projects_list', { brand: s })).data.map((p) => `${p.brand}: ${p.name}`),
  'strategy_get brand': async (c, s) => (await c.call('strategy_get', { brand: s })).data.brand,
  'processes_list brand': async (c, s) => (await c.call('processes_list', { brand: s, project: 'Website' })).data.project,
  'the Tasks page filter': async (c, s) => {
    const html = await (await fetch(`${c.base}/?tab=working&tags=${encodeURIComponent(s)}`)).text();
    return ['Home page', 'Price list', 'One-off for Fern', 'One-off for Harbour', 'Lamp range'].filter((x) => html.includes(x));
  },
};

test('every tool that reads by a brand gives the same answer for each of its names', async (t) => {
  const c = await serve(t);
  assert.deepEqual(await READERS['task_list brand'](c, 'Fern Oak'), ['Home page', 'One-off for Fern', 'Price list']);
  assert.deepEqual(await READERS['the Tasks page filter'](c, 'Fern Oak'), ['Home page', 'Price list', 'One-off for Fern']);
  const wrong = [];
  for (const [tool, read] of Object.entries(READERS)) {
    const own = await read(c, 'Fern Oak');
    for (const s of NAMES) {
      const got = await read(c, s).catch(() => 'refused');
      if (JSON.stringify(got) !== JSON.stringify(own)) wrong.push(`${tool} "${s}": ${JSON.stringify(got)}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(c.db.prepare('SELECT COUNT(*) AS n FROM error_groups').get().n, 0);
});

test('a project named where a brand or tag goes still lists that project, and work tags still filter', async (t) => {
  const c = await serve(t);
  for (const args of [{ brand: 'Brass Lamps' }, { tags: ['Brass Lamps'] }, { tags: ['brass-lamps'] }, { project: 'Brass Lamps' }]) assert.deepEqual(titles(await c.call('task_list', args)), ['Lamp range'], JSON.stringify(args));
  const a = await c.tasks.create({ brand: 'LL', tags: ['SEO'], title: 'Search work', brief: 'b', start: false });
  for (const args of [{ tags: ['SEO'] }, { brand: 'SEO' }, { brand: 'LL', tags: 'SEO' }]) assert.deepEqual((await c.call('task_list', args)).data.map((x) => x.ref), [a.ref], JSON.stringify(args));
  assert.equal((await c.call('task_list', { brand: 'group' })).data.length, listTasks(c.db, {}).length);
  // A project whose own name is also a brand's other name is still that project in tags.
  ensureProject(c.db, 'Woodland Goods', idOf(c.db, 'LL'));
  assert.equal(taskListArgs(c.db, { tags: ['Woodland Goods'] }).project, 'Woodland Goods');
});

test("a project every brand has is read in the brand named with it, and refused when nothing says which", async (t) => {
  const c = await serve(t);
  assert.deepEqual(titles(await c.call('task_list', { brand: 'HC', project: 'Other' })), ['One-off for Harbour']);
  assert.deepEqual(titles(await c.call('task_list', { brand: 'Fern & Oak', project: 'Other' })), ['One-off for Fern']);
  assert.deepEqual(titles(await c.call('task_list', { brand: 'Fern Oak', tags: ['Other'] })), ['One-off for Fern']);
  for (const args of [{ project: 'Other' }, { tags: ['Other'] }, { brand: 'Other' }]) {
    const r = await c.call('task_list', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.data, /"Other" could be any of: .*Other \(Harbour Coffee\).*Other \(Fern Oak\).*Nothing was listed/);
  }
});

test('names that mean nothing are refused with the closest names, and extra words never widen a tag to a whole brand', async (t) => {
  const c = await serve(t);
  for (const args of [{ brand: 'Fren Oak' }, { tags: ['Fren Oak'] }]) assert.match((await c.call('task_list', args)).data, /No tag or project called "Fren Oak".*Nothing was listed.*Closest names: .*Fern Oak/);
  assert.match((await c.call('task_list', { brand: 'Quarterly Zebra' })).data, /No tag or project called "Quarterly Zebra"/);
  // "Fern Oak spring leaflet" is no project: not read as everything Fern Oak has.
  assert.match((await c.call('task_list', { tags: ['Fern Oak spring leaflet'] })).data, /No tag or project called/);
});

test('a brand named where only a project goes is refused by name, not answered with one of its projects', async (t) => {
  const c = await serve(t);
  for (const s of ['Fern Oak', 'Fern Oak Ltd', 'F&O Trading']) {
    assert.match((await c.call('task_list', { project: s })).data, /is the brand Fern Oak, not a project.*brand "Fern Oak"/, s);
    assert.match((await c.call('processes_list', { project: s })).data, /is the brand Fern Oak, not a project.*Its projects: .*Website/, s);
  }
  // By the site's own address it is the site's project that is asked for.
  assert.equal((await c.call('processes_list', { project: 'fernoak.com' })).data.project, 'Website');
});

test('filing work by any recorded name of a brand uses the brand and never makes a project of that name', async (t) => {
  const c = await serve(t);
  const projects = () => c.db.prepare('SELECT name FROM projects ORDER BY id').all().map((p) => p.name);
  const before = projects();
  for (const s of ['Fern & Oak', 'F&O Trading', 'Woodland Goods']) {
    const made = await c.call('task_create', { brand: 'HC', tags: [s, 'SEO'], title: `Shared with ${s}`, brief: 'b', start: false });
    assert.equal(made.isError, false, made.data);
    assert.ok(made.data.tags.includes('Fern Oak'), `${s}: ${made.data.tags}`);
    assert.equal(made.data.project, 'Other');
    assert.match((await c.call('task_create', { brand: s, project: s, title: 'Filed by name', brief: 'b', start: false })).data.ref, /^FO-/);
  }
  const { data } = await c.call('task_create', { brand: 'HC', title: 'Later shared', brief: 'b', start: false });
  assert.ok((await c.call('task_update', { ref: data.ref, add_tags: ['F&O Trading'] })).data.tags.includes('Fern Oak'));
  assert.ok(!(await c.call('task_update', { ref: data.ref, remove_tags: ['F&O Trading'] })).data.tags.includes('Fern Oak'));
  // A looser name of the brand is not recorded, so it is refused before anything is saved.
  for (const s of ['Fern Oak Ltd', 'fernoak.com']) {
    assert.match((await c.call('task_create', { brand: 'HC', tags: [s], title: 'x', brief: 'b', start: false })).data, /means the brand Fern Oak.*Nothing was saved/, s);
    assert.match((await c.call('task_update', { ref: data.ref, summary: 'changed', add_tags: [s] })).data, /means the brand Fern Oak/, s);
  }
  assert.notEqual((await c.call('task_get', { ref: data.ref })).data.summary, 'changed');
  assert.deepEqual(projects(), before);
  // The home brand is protected by its other names too.
  const own = (await c.call('task_create', { brand: 'FO', title: 'Own', brief: 'b', start: false })).data.ref;
  assert.match((await c.call('task_update', { ref: own, remove_tags: ['F&O Trading'] })).data, /Fern Oak is this task's home brand/);
  // Another name can't become a second brand, and a date never lands in some other brand's project.
  assert.match((await c.call('tag_set', { name: 'F&O Trading', kind: 'brand' })).data, /another name of Fern Oak/);
  assert.match((await c.call('project_date', { project: 'Website', brand: 'No Such', date: '2030-01-02', label: 'x' })).data, /Unknown brand "No Such"/);
});

test('a brand outside what a call may see is not named or listed by any of its names', async (t) => {
  const c = await serve(t);
  const hidden = idOf(c.db, 'FO');
  const seen = new Set(c.db.prepare('SELECT id FROM brands WHERE id != ?').all(hidden).map((b) => b.id));
  const refused = (s) => {
    for (const args of [{ brand: s }, { tags: [s] }, { project: s }]) {
      assert.throws(() => taskListArgs(c.db, args), (e) => /^No (tag or project|project) called/.test(e.message) && !/is the brand|could be any|Website|Catalogue/.test(e.message), JSON.stringify(args));
    }
  };
  // A limited agent's call: the workspace has no name at all. A member's: only the names tags_list
  // already gives everyone are known, never its company name, other names or address.
  withProjectScope(seen, () => NAMES.forEach(refused), { brands: true });
  withProjectScope(seen, () => NAMES.filter((s) => !['fern oak', 'fern-oak', 'fo'].includes(s.toLowerCase())).forEach(refused));
});
