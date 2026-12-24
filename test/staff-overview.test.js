import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag, getTask } from '../src/db.js';
import { ensureProject, projectDate } from '../src/projects.js';
import { goalSet } from '../src/goals.js';
import { processLink, processRun, processSet } from '../src/processes.js';
import { savePerson } from '../src/people.js';
import { setStrategy } from '../src/strategy.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();

// Two workspaces. Ana is in Shop, Bo is in Shop too and keeps one task private; Office is the owner's.
// Everything Ana must not learn has the word Zebra in it.
async function start(t, { teams = true } = {}) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const ana = Number(await addPerson(db, { email: 'ana@example.test', name: 'Ana', role: 'member', password: PW }));
  const bo = Number(await addPerson(db, { email: 'bo@example.test', name: 'Bo', role: 'member', password: PW }));
  const shop = ensureTag(db, 'Shop', 'brand').brand_id;
  const office = ensureTag(db, 'Zebra office', 'brand').brand_id;
  if (teams) {
    T.switchOn(db);
    for (const x of T.allTeams(db)) {
      T.setPeople(db, x.brand_id, x.brand_id === shop ? [ana, bo] : [], 1);
      T.saveTeam(db, x.brand_id, { entry: 'hidden' }, 1);
    }
  } else for (const u of [ana, bo]) savePerson(db, u, { access: { workspace: [String(shop)] } });
  const site = ensureProject(db, 'Website', shop);
  const secret = ensureProject(db, 'Zebra redundancies', shop);
  const pay = ensureProject(db, 'Zebra pay', office);
  const make = async (o) => getTask(db, (await tasks.create({ brief: 'b', start: false, ...o })).ref);
  const mine = await make({ brand: 'Shop', project: 'Website', title: 'Fix the menu', owner: String(ana) });
  await make({ brand: 'Shop', project: 'Website', title: 'Write the banner', owner: String(bo) });
  const hush = await make({ brand: 'Shop', project: 'Zebra redundancies', title: 'Zebra letter', owner: String(bo) });
  if (teams) T.setPrivate(db, hush.id, true, bo);
  const away = await make({ brand: 'Zebra office', project: 'Zebra pay', title: 'Zebra pay rise' });
  db.prepare("UPDATE tasks SET status = 'needs_you', needs = 'Pick one' WHERE id = ?").run(mine.id);
  const routine = (name, project, schedule, next) => {
    const id = db.prepare("INSERT INTO task_types (name, cron_job_id, job_name, schedule, enabled, next_run_at, last_error, last_status) VALUES (?, ?, ?, ?, 1, ?, 'Zebra error text', 'error')").run(name, `job-${name}`, name, schedule, next).lastInsertRowid;
    db.prepare('INSERT INTO type_projects (type_id, project_id) VALUES (?, ?)').run(id, project.id);
    return Number(id);
  };
  routine('Morning stock check', site, '0 8 * * *', inDays(1));
  routine('Zebra payroll', pay, '0 9 * * *', inDays(1));
  if (teams) routine('Zebra redundancy check', secret, '0 9 * * *', inDays(1));
  const repeat = (task, what) => db.prepare("INSERT INTO repeats (task_id, user_id, what, rule, status, next_at, created_at) VALUES (?, 1, ?, ?, 'on', ?, 1)").run(task.id, what, JSON.stringify({ every: 'day', time: '08:00' }), Date.now() + 3600000);
  repeat(mine, 'Zebra: what it does each time');
  repeat(away, 'x');
  if (teams) repeat(hush, 'x');
  const day = inDays(5).slice(0, 10);
  projectDate(db, { project: 'Website', brand: 'Shop', date: day, label: 'New menu goes live' });
  projectDate(db, { project: 'Zebra pay', brand: 'Zebra office', date: day, label: 'Zebra pay day' });
  if (teams) projectDate(db, { project: 'Zebra redundancies', brand: 'Shop', date: day, label: 'Zebra meeting' });
  processSet(db, { name: 'Publishing', function: 'marketing', purpose: 'Zebra purpose', steps: [{ key: 'write', title: 'Write the page', role: 'agent', sop: 'Zebra how-to' }, { key: 'check', title: 'Check the page', role: 'agent' }] });
  for (const p of ['Website', 'Zebra pay']) processRun(db, { process: 'Publishing', project: p, state: 'on' });
  processLink(db, { process: 'Publishing', step: 'write', project: 'Website', task: mine.ref });
  processLink(db, { process: 'Publishing', step: 'check', project: 'Website', task: hush.ref });
  setStrategy(db, { brand: 'Shop', vision: 'Zebra vision', strategy: 'Zebra choice', via: 'test' });
  goalSet(db, shop, { horizon: '1y', title: 'Zebra goal', target: 10 });
  const app = createApp({ db, tasks, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { tasks.stop(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (who) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (path) => { const x = await fetch(base + path, { redirect: 'manual', headers: { cookie, Accept: 'text/html' } }); return { status: x.status, text: await x.text() }; };
  };
  return { ...ctx, ana, bo, shop, office, mine, hush, as };
}
const wide = (html) => html.slice(html.indexOf('<div class="dash'), html.indexOf('</main>') > 0 ? html.indexOf('</main>') : undefined);

for (const teams of [true, false]) test(`staff read an Overview of their own workspaces, and nothing else (workspace access ${teams ? 'on' : 'off'})`, async (t) => {
  const c = await start(t, { teams });
  const go = await c.as('ana');
  const r = await go('/overview');
  assert.equal(r.status, 200);
  const page = wide(r.text);
  for (const word of ['Website', 'Morning stock check', 'Fix the menu', 'Every day at 08:00', 'New menu goes live', 'Publishing', 'Write the page']) assert.ok(page.includes(word), word);
  assert.match(page, /dash-n">1<\/span><span class="dash-l">Needs you/);
  if (teams) assert.doesNotMatch(r.text, /zebra/i);
  else for (const w of ['Zebra vision', 'Zebra choice', 'Zebra goal', 'Zebra purpose', 'Zebra how-to', 'Zebra error', 'Zebra pay', 'Zebra office', 'what it does each time']) assert.ok(!r.text.includes(w), w);
  // It refreshes by the same rule, and the pages behind the owners' Overview stay shut.
  const live = await go('/live-list?path=/overview');
  assert.equal(live.status, 200);
  if (teams) assert.doesNotMatch(live.text, /zebra/i);
  for (const p of ['/routines', '/processes', '/usage', '/chats', '/w/shop', '/w/group', '/projects/website', '/overview/chat']) assert.equal((await go(p)).status, 403, p);
  // Nothing on it leads to a page they would be refused.
  for (const [, href] of page.matchAll(/href="([^"]+)"/g)) assert.equal((await go(href.replace(/&amp;/g, '&'))).status, 200, href);
  assert.match(r.text, /href="\/overview"/);
});

test('a step that rests on work someone kept private is not called a gap', async (t) => {
  const c = await start(t);
  const page = wide((await (await c.as('ana'))('/overview')).text);
  assert.match(page, /Check the page<\/span><small>As it comes up/);
  assert.match(wide((await (await c.as('bo'))('/overview')).text), /Check the page<\/span><small>In progress/);
});

test('someone from outside the company keeps to their tasks', async (t) => {
  const c = await start(t);
  T.setStanding(c.db, c.ana, 'outside', 1);
  const go = await c.as('ana');
  assert.equal((await go('/overview')).status, 403);
  assert.equal((await go('/live-list?path=/overview')).status, 403);
  assert.doesNotMatch((await go('/')).text, /href="\/overview"/);
});

test('leaving a workspace takes its work off the page at once, and the owner still has the whole company', async (t) => {
  const c = await start(t);
  const go = await c.as('ana');
  T.setPeople(c.db, c.shop, [c.bo], 1);
  const page = wide((await go('/overview')).text);
  for (const w of ['Shop', 'Morning stock check', 'New menu goes live', 'Publishing']) assert.ok(!page.includes(w), w);
  const owner = wide((await (await c.as('owner'))('/overview')).text);
  for (const w of ['Zebra office', 'Zebra vision', 'Zebra pay day', 'Process gaps']) assert.ok(owner.includes(w), w);
});

test('a workspace open to the company that they are not in stays off their Overview', async (t) => {
  const c = await start(t);
  T.saveTeam(c.db, c.office, { entry: 'open' }, 1);
  const page = wide((await (await c.as('ana'))('/overview')).text);
  for (const w of ['Zebra office', 'Zebra payroll', 'Zebra pay day', 'Zebra pay rise']) assert.ok(!page.includes(w), w);
  assert.ok(page.includes('Morning stock check'));
});
