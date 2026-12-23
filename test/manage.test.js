import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag, getTask, listTasks, needsCounts, tagList } from '../src/db.js';
import { projectOf, projectSet } from '../src/projects.js';
import { createManage, putAway, sideProjects } from '../src/manage.js';
import * as T from '../src/teams.js';
import { quiet, setup, until } from './helpers.js';

// Managing things where they are seen (src/manage.js): each change, its Undo, who may make it, and that
// the assistant never changes back what a person set.
const PW = 'correct horse battery staple';
async function start(t) {
  const ctx = setup();
  const { db, tasks } = ctx;
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  const shop = ensureTag(db, 'Shop', 'brand').brand_id;
  const yard = ensureTag(db, 'Yard', 'brand').brand_id;
  projectSet(db, { name: 'Bikes', brand: 'Shop' });
  projectSet(db, { name: 'Repairs', brand: 'Yard' });
  const pid = (name) => db.prepare('SELECT id FROM projects WHERE name = ?').get(name)?.id;
  const manage = createManage({ db, tasks });
  const me = { id: 1, role: 'admin' };
  const add = async (over = {}) => (await tasks.create({ brand: 'Shop', project: 'Bikes', title: 'Order saddles', brief: 'b', start: false, ...over })).ref;
  return { ...ctx, manage, me, shop, yard, pid, add };
}

test('a workspace: added, renamed, given a look, ordered, each with Undo', async (t) => {
  const { db, manage, me, shop } = await start(t);
  const names = () => tagList(db).filter((x) => x.kind === 'brand' && !x.archived_at).map((x) => x.name);
  const a = await manage.act(me, { m: 'workspace:', do: 'add', value: ' Cafe ' });
  assert.equal(a.go, '/w/cafe');
  assert.ok(names().includes('Cafe'));
  await assert.rejects(manage.act(me, { m: 'workspace:', do: 'add', value: 'cafe' }), /already something called Cafe/);
  await manage.undo(me, a.undo);
  assert.ok(!names().includes('Cafe'));
  await assert.rejects(manage.undo(me, a.undo), /no longer be undone/);

  const r = await manage.act(me, { m: `workspace:${shop}`, do: 'rename', value: 'Bike shop' });
  assert.deepEqual([r.from, r.go], ['/w/shop', '/w/bike-shop']);
  assert.ok(names().includes('Bike shop'));
  await manage.undo(me, r.undo);
  assert.ok(names().includes('Shop'));

  const l = await manage.act(me, { m: `workspace:${shop}`, do: 'look', icon: 'bag', colour: 'teal' });
  assert.equal(db.prepare('SELECT icon FROM brands WHERE id = ?').get(shop).icon, 'bag');
  await assert.rejects(manage.act(me, { m: `workspace:${shop}`, do: 'look', icon: 'nope' }), /Unknown icon/);
  await manage.undo(me, l.undo);
  assert.equal(db.prepare('SELECT icon FROM brands WHERE id = ?').get(shop).icon || '', '');

  const before = names();
  const o = await manage.act(me, { m: 'workspace:', do: 'order', ids: [shop] });
  assert.equal(names()[0], 'Shop');
  await manage.undo(me, o.undo);
  assert.deepEqual(names(), before);
});

test('archiving refuses while work is open, and puts away what is finished', async (t) => {
  const { db, tasks, manage, me, shop, pid, add } = await start(t);
  const ref = await add();
  await assert.rejects(manage.act(me, { m: `project:${pid('Bikes')}`, do: 'archive' }), /Bikes still has 1 open task\. Finish or move it first/);
  await assert.rejects(manage.act(me, { m: `workspace:${shop}`, do: 'archive' }), /still has 1 open task/);
  await manage.act(me, { m: `task:${ref}`, do: 'done' });
  await manage.act(me, { m: `project:${pid('Bikes')}`, do: 'archive' });
  assert.equal(sideProjects(db).get(shop), undefined);
  assert.deepEqual(putAway(db, me).projects.map((p) => p.name), ['Bikes']);
  await manage.act(me, { m: `workspace:${shop}`, do: 'archive' });
  await assert.rejects(tasks.create({ brand: 'Shop', title: 'x', brief: 'b', start: false }), /archived/);
  // Putting the project back brings its workspace back with it.
  await manage.act(me, { m: `project:${pid('Bikes')}`, do: 'restore' });
  assert.deepEqual(putAway(db, me), { workspaces: [], projects: [], tasks: [] });
});

test('a project: added, renamed with its old name kept, ordered, and moved with its tasks', async (t) => {
  const { db, manage, me, shop, yard, pid, add } = await start(t);
  const ref = await add();
  await manage.act(me, { m: 'project:', do: 'add', value: 'Helmets', workspace: shop });
  assert.deepEqual(sideProjects(db).get(shop).map((p) => p.name), ['Bikes', 'Helmets']);
  await manage.act(me, { m: 'project:', do: 'order', ids: [pid('Helmets'), pid('Bikes')] });
  assert.deepEqual(sideProjects(db).get(shop).map((p) => p.name), ['Helmets', 'Bikes']);
  const id = pid('Bikes');
  await manage.act(me, { m: `project:${id}`, do: 'rename', value: 'Bike range' });
  assert.match(db.prepare('SELECT aliases FROM projects WHERE id = ?').get(id).aliases, /Bikes/);
  await assert.rejects(manage.act(me, { m: `project:${id}`, do: 'rename', value: 'helmets' }), /already a project called Helmets/);
  const mv = await manage.act(me, { m: `project:${id}`, do: 'move', value: yard });
  const brandsOf = () => getTask(db, ref).tags.filter((x) => x.kind === 'brand').map((x) => x.name);
  assert.equal(getTask(db, ref).brand_id, yard);
  assert.deepEqual(brandsOf(), ['Yard']);
  await manage.undo(me, mv.undo);
  assert.equal(getTask(db, ref).brand_id, shop);
  assert.deepEqual(brandsOf(), ['Shop']);
});

test('a task: added, renamed, moved, tagged and undone', async (t) => {
  const { db, manage, me, yard, pid } = await start(t);
  const a = await manage.act(me, { m: 'task:', do: 'add', project: pid('Bikes'), value: 'Ask about stock' });
  const where = () => projectOf(db, 'task', getTask(db, a.ref).id).name;
  assert.equal(where(), 'Bikes');
  const m = `task:${a.ref}`;
  const r = await manage.act(me, { m, do: 'rename', value: 'Ask about helmet stock' });
  assert.equal(getTask(db, a.ref).title, 'Ask about helmet stock');
  await manage.undo(me, r.undo);
  assert.equal(getTask(db, a.ref).title, 'Ask about stock');
  // Into a project of another workspace: it goes there whole, and keeps its link.
  const mv = await manage.act(me, { m, do: 'move', value: pid('Repairs') });
  assert.equal(getTask(db, a.ref).brand_id, yard);
  await manage.undo(me, mv.undo);
  assert.equal(where(), 'Bikes');
  const made = await manage.act(me, { m, do: 'move', create: 'Locks' });
  assert.equal(where(), 'Locks');
  await manage.undo(me, made.undo);
  assert.equal(pid('Locks'), undefined);
  const g = await manage.act(me, { m, do: 'tag', create: 'Deliveries' });
  assert.ok(getTask(db, a.ref).tags.some((x) => x.name === 'Deliveries' && x.kind === 'work'));
  await manage.undo(me, g.undo);
  assert.ok(!tagList(db).some((x) => x.name === 'Deliveries'));
});

test('a task still being filed from the Ask box waits until it is', async (t) => {
  const { db, manage, me, add } = await start(t);
  const ref = await add();
  db.prepare("UPDATE tasks SET sorting = 'ask-1' WHERE ref = ?").run(ref);
  await assert.rejects(manage.act(me, { m: `task:${ref}`, do: 'rename', value: 'x' }), /still being filed/);
  db.prepare('UPDATE tasks SET sorting = NULL WHERE ref = ?').run(ref);
  await manage.act(me, { m: `task:${ref}`, do: 'rename', value: 'Saddles' });
  assert.equal(getTask(db, ref).title, 'Saddles');
});

test('a type of work: renamed, and deleted with its tasks tagged again on Undo', async (t) => {
  const { db, manage, me, add } = await start(t);
  const ref = await add();
  await manage.act(me, { m: `task:${ref}`, do: 'tag', create: 'Deliveries' });
  const id = tagList(db).find((x) => x.name === 'Deliveries').id;
  await manage.act(me, { m: `tag:${id}`, do: 'rename', value: 'Delivery' });
  const d = await manage.act(me, { m: `tag:${id}`, do: 'delete' });
  assert.ok(!getTask(db, ref).tags.some((x) => x.name === 'Delivery'));
  await manage.undo(me, d.undo);
  assert.ok(getTask(db, ref).tags.some((x) => x.name === 'Delivery'));
});

const TWO = [{ question: 'Black or brown?', options: ['Black', 'Brown'] }, { question: 'How many?', options: ['Ten', 'Twenty'] }];

test('Mark as done closes a question, and Undo asks it again as it was', async (t) => {
  const { db, tasks, manage, me, add } = await start(t);
  const ref = await add();
  await tasks.update(ref, { status: 'needs_you', needs: 'Which?', questions: TWO });
  const before = getTask(db, ref);
  const sets = () => db.prepare('SELECT * FROM question_sets').all();
  const setsBefore = sets();
  const d = await manage.act(me, { m: `task:${ref}`, do: 'done' });
  assert.equal(getTask(db, ref).status, 'done');
  assert.notDeepEqual(sets(), setsBefore);
  await manage.undo(me, d.undo);
  const after = getTask(db, ref);
  assert.deepEqual([after.status, after.needs, after.options, after.done_at], [before.status, before.needs, before.options, before.done_at]);
  assert.deepEqual(sets(), setsBefore);
});

test('work going on a task stops when it is marked done', async (t) => {
  const { db, tasks, manage, me, adapter } = await start(t);
  const { ref } = await tasks.create({ brand: 'Shop', title: 'Long job', brief: 'go' });
  await until(() => tasks.activeRun(getTask(db, ref).id));
  const stopped = [];
  const was = adapter.stopRun;
  adapter.stopRun = async (id) => {
    stopped.push(id);
    return was?.call(adapter, id);
  };
  await manage.act(me, { m: `task:${ref}`, do: 'done' });
  await until(() => stopped.length > 0);
  await until(() => getTask(db, ref).paused_at == null, 60_000);
  assert.equal(getTask(db, ref).status, 'done');
});

test('a deleted task is out of every list and nothing reaches it, and it comes back as it was', async (t) => {
  const { db, tasks, manage, me, add } = await start(t);
  const ref = await add();
  await tasks.update(ref, { status: 'needs_you', needs: 'Black or brown?', options: ['Black', 'Brown'] });
  assert.equal(needsCounts(db).total, 1);
  const d = await manage.act(me, { m: `task:${ref}`, do: 'delete' });
  assert.equal(needsCounts(db).total, 0);
  assert.equal(listTasks(db, {}).length, 0);
  assert.throws(() => tasks.update(ref, { summary: 'still here' }), /deleted by a person/);
  await assert.rejects(tasks.resumeTask(ref), /deleted by a person/);
  await assert.rejects(manage.act(me, { m: `task:${ref}`, do: 'rename', value: 'x' }), /deleted/);
  assert.deepEqual(putAway(db, me).tasks.map((x) => x.ref), [ref]);
  await manage.undo(me, d.undo);
  await until(() => getTask(db, ref).paused_at == null);
  const back = getTask(db, ref);
  assert.deepEqual([back.status, back.needs, back.paused_at, back.deleted_at], ['needs_you', 'Black or brown?', null, null]);
});

test('a delay set before a task was deleted never wakes it, and is there when it comes back', async (t) => {
  const { db, tasks, manage, me, add } = await start(t);
  const ref = await add();
  tasks.pause(ref, { until: new Date(Date.now() + 3600_000).toISOString() });
  const wakes = getTask(db, ref).paused_until;
  await manage.act(me, { m: `task:${ref}`, do: 'delete' });
  assert.equal(await tasks.wakePaused(Date.now() + 2 * 3600_000), 0);
  await manage.act(me, { m: `task:${ref}`, do: 'restore' });
  assert.equal(getTask(db, ref).paused_until, wakes);
});

test('thirty days on a deleted task goes for good, with all that hangs off it', async (t) => {
  const { db, tasks, manage, me, add } = await start(t);
  const [ref, other] = [await add(), await add({ title: 'Stays' })];
  await tasks.update(ref, { status: 'needs_you', needs: 'Which?', questions: TWO });
  const id = getTask(db, ref).id;
  await manage.act(me, { m: `task:${ref}`, do: 'delete' });
  assert.equal(tasks.purge(30), 0);
  assert.equal(tasks.purge(30, Date.now() + 31 * 86400_000), 1);
  assert.ok(!getTask(db, ref));
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map((x) => x.name);
  for (const name of tables) {
    if (!db.prepare(`PRAGMA table_info("${name}")`).all().some((c) => c.name === 'task_id')) continue;
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM "${name}" WHERE task_id = ?`).get(id).n, 0, name);
  }
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.ok(getTask(db, other));
});

// --- Through the app -------------------------------------------------------------------------------------
async function served(t, { teams = false } = {}) {
  const ctx = await start(t);
  const { db, tasks } = ctx;
  const id = {};
  for (const k of ['ann', 'bob']) id[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
  if (teams) {
    T.startTeams(db, 'keep', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    for (const x of T.allTeams(db)) T.setPeople(db, x.brand_id, x.name === 'Shop' ? [id.ann, id.bob] : [], 1);
  }
  const app = createApp({ db, tasks, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (who) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) });
    const Cookie = r.headers.get('set-cookie').split(';')[0];
    return async (path, body) => {
      const headers = { Origin: base, Cookie, Accept: body ? 'application/json' : 'text/html, application/json' };
      if (body) headers['Content-Type'] = 'application/json';
      const x = await fetch(base + path, { redirect: 'manual', method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await x.text();
      return { status: x.status, text, to: x.headers.get('location'), json: text.startsWith('{') ? JSON.parse(text) : null };
    };
  };
  const mcp = async (name, args) => {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer k' };
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const text = await r.text();
    const res = JSON.parse(text.startsWith('{') ? text : text.split('data: ')[1]).result;
    return { error: !!res.isError, text: res.content[0].text };
  };
  return { ...ctx, id, as, mcp };
}

for (const teams of [false, true]) {
  test(`a member changes only the tasks they lead${teams ? ', with teams on' : ''}`, async (t) => {
    const { db, id, shop, yard, pid, add, as } = await served(t, { teams });
    if (!teams) for (const k of ['ann', 'bob']) db.prepare("INSERT INTO access (user_id, kind, value) VALUES (?, 'workspace', ?)").run(id[k], String(shop));
    const ref = await add({ owner: String(id.ann) });
    const [ann, bob, owner] = [await as('ann'), await as('bob'), await as('owner')];
    assert.equal((await bob('/manage', { m: `task:${ref}`, do: 'rename', value: 'Mine now' })).status, 403);
    assert.equal((await ann('/manage', { m: `task:${ref}`, do: 'rename', value: 'Saddles' })).status, 200);
    const menu = (await ann(`/manage?m=task:${ref}`)).json;
    assert.deepEqual(menu.items.filter((i) => i !== '-').map((i) => i.do), ['rename', 'move', 'tags', 'done', 'delete']);
    assert.deepEqual(menu.workspaces.map((w) => w.name), ['Shop']);
    assert.equal((await ann('/manage', { m: `task:${ref}`, do: 'move', value: pid('Repairs') })).status, 403);
    const notTheirs = [{ m: `workspace:${yard}`, do: 'rename', value: 'x' }, { m: 'workspace:', do: 'add', value: 'x' }, { m: `project:${pid('Bikes')}`, do: 'archive' }, { m: `task:${ref}`, do: 'tag', create: 'x' }];
    for (const body of notTheirs) assert.equal((await ann('/manage', body)).status, 403, JSON.stringify(body));
    // Someone else's Undo is not theirs to use, and what they led is in their Archived and deleted alone.
    const d = (await ann('/manage', { m: `task:${ref}`, do: 'delete' })).json;
    assert.equal((await bob('/manage/undo', { id: d.undo })).status, 400);
    assert.ok(!(await bob('/archive')).text.includes('Saddles'));
    assert.ok((await ann('/archive')).text.includes('Saddles'));
    const page = await owner(`/t/${ref}`);
    assert.ok(page.text.includes('This task was deleted.') && page.text.includes(`data-restore="task:${ref}"`));
    assert.equal((await owner(`/t/${ref}/message`, { text: 'hello' })).status, 410);
    assert.equal((await ann('/manage/undo', { id: d.undo })).status, 200);
  });
}

test('a task someone may not see gives nothing away', async (t) => {
  const { add, as } = await served(t, { teams: true });
  const ref = await add({ brand: 'Yard', project: 'Repairs', title: 'Hidden thing' });
  const ann = await as('ann');
  const r = await ann(`/manage?m=task:${ref}`);
  assert.equal(r.status, 404);
  assert.ok(!r.text.includes('Hidden'));
  await (await as('owner'))('/manage', { m: `task:${ref}`, do: 'delete' });
  const gone = await ann(`/t/${ref}`);
  assert.ok(!gone.text.includes('Hidden'), 'a deleted task keeps its title from people who could not see it');
});

test('the assistant never changes back what a person set', async (t) => {
  const { db, manage, me, shop, pid, add, mcp } = await served(t);
  const ref = await add();
  await manage.act(me, { m: `task:${ref}`, do: 'tag', create: 'Deliveries' });
  await manage.act(me, { m: `task:${ref}`, do: 'move', value: pid('Repairs') });
  const u = await mcp('task_update', { ref, summary: 'Rang them.', project: 'Bikes', remove_tags: ['Deliveries'] });
  assert.ok(!u.error, u.text);
  assert.match(u.text, /kept_as_set/);
  const task = getTask(db, ref);
  assert.equal(task.summary, 'Rang them.');
  assert.equal(projectOf(db, 'task', task.id).name, 'Repairs');
  assert.ok(task.tags.some((x) => x.name === 'Deliveries'));
  await manage.act(me, { m: `project:${pid('Bikes')}`, do: 'rename', value: 'Bike range' });
  await manage.act(me, { m: `workspace:${shop}`, do: 'look', icon: 'bag' });
  const refused = [['project_set', { name: 'Bike range', rename_to: 'Bikes' }], ['project_set', { name: 'Bike range', merge_into: 'Repairs' }], ['tag_set', { name: 'Shop', icon: 'globe' }]];
  for (const [tool, args] of refused) {
    const r = await mcp(tool, args);
    assert.ok(r.error && /by hand/.test(r.text), `${tool} ${r.text}`);
  }
  // What a person hasn't set is still the assistant's to keep.
  assert.ok(!(await mcp('project_set', { name: 'Bike range', state: 'Quotes in' })).error);
  assert.ok(!(await mcp('tag_set', { name: 'Yard', icon: 'globe' })).error);
});

test('old links open after a rename, and a project page opens with no assistant to reach', async (t) => {
  const { manage, me, shop, pid, adapter, as } = await served(t);
  adapter.createSession = async () => {
    throw new Error('refused');
  };
  const owner = await as('owner');
  const page = await owner('/projects/bikes');
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('data-add-task=') && page.text.includes('out of reach'));
  await manage.act(me, { m: `project:${pid('Bikes')}`, do: 'rename', value: 'Bike range' });
  await manage.act(me, { m: `workspace:${shop}`, do: 'rename', value: 'Bike shop' });
  assert.equal((await owner('/projects/bikes')).to, '/projects/bike-range');
  assert.equal((await owner('/w/shop')).to, '/w/bike-shop');
});
