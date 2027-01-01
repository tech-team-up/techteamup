/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { chatsList } from '../src/chatcards.js';
import { ensureTag } from '../src/db.js';
import { person } from '../src/people.js';
import { createApp } from '../src/server.js';
import * as T from '../src/teams.js';
import { withViewer } from '../src/viewer.js';
import { pageReady, quiet, setup } from './helpers.js';

// Two company owners: a card for one is on the other's Waiting tab. Everywhere it shows there, it says who it waits for,
// and never that it needs the person looking.
const PW = 'correct horse battery staple';
async function rig(t) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'priya@example.test', PW);
  db.prepare("UPDATE users SET name = 'Priya Shah' WHERE id = 1").run();
  const alex = Number(await addPerson(db, { email: 'alex@example.test', name: 'Alex Reed', role: 'admin', password: PW }));
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  for (const x of T.allTeams(db)) T.saveTeam(db, x.brand_id, { entry: 'open' }, 1);
  await addPerson(db, { email: 'sam@example.test', name: 'Sam Lee', role: 'member', password: PW });
  const app = createApp({ db, tasks, adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = async (who) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const as = async (who) => {
    const c = await cookie(who);
    return async (url) => (await fetch(base + url, { headers: { cookie: c, accept: 'text/html' } })).text();
  };
  const make = async (title, up) => {
    const { ref } = await tasks.create({ brand: 'Operations', title, brief: 'b', start: false });
    tasks.update(ref, up);
    return ref;
  };
  const ask = await make('Count the cups', { status: 'needs_you', summary: 'Counted in November.', needs: 'Attach the stock export', options: ['Attached', 'Not today'], context: 'Press Export.' });
  const plain = await make('Say when', { status: 'needs_you', summary: 'No date yet.', needs: 'Say which day suits' });
  const done = await make('Write the rota', { status: 'review', summary: 'The rota is ready.', next_step: 'nothing', result: 'Written.', purpose: 'A rota.' });
  return { db, tasks, alex, base, cookie, as, ask, plain, done };
}
const row = (html, ref) => new RegExp(`<a class="row[^>]*data-task="${ref}"[\\s\\S]*?</a>`).exec(html)?.[0] || '';

test("another owner's card says who it waits for, on the list, the task, the project, search and the share page", async (t) => {
  const { db, as, ask, plain, done } = await rig(t);
  const alex = await as('alex');
  const priya = await as('priya');
  const list = await alex('/?tab=waiting');
  assert.match(row(list, ask), /<b>Waiting for Priya Shah<\/b>: Attach the stock export/);
  assert.match(row(list, done), /<b>Waiting for Priya Shah to review<\/b>: The rota is ready/);
  for (const ref of [ask, plain, done]) {
    const page = await alex(`/t/${ref}`);
    const top = page.slice(page.indexOf('<div class="title-row">'));
    assert.match(top, /^<div class="title-row"><h1[\s\S]*?<\/h1><span class="pill s-waiting"><i><\/i>Waiting for Priya Shah<\/span>/);
    assert.ok(!top.includes('pill s-needs_you') && !top.includes('Ready for your review'), ref);
    assert.match(top, /This is waiting for Priya Shah/);
    const own = await priya(`/t/${ref}`);
    assert.ok(!own.includes('Waiting for Priya Shah') && !own.includes('This is waiting for'), 'his own card reads as before');
  }
  assert.match(await priya(`/t/${ask}`), /pill s-needs_you/);
  assert.match(await priya(`/t/${done}`), /Ready for your review/);
  assert.match(await alex(`/t/${ask}`), /value="Attached"/, 'an owner can still answer it');
  const project = db.prepare('SELECT p.slug FROM projects p JOIN task_projects x ON x.project_id = p.id JOIN tasks t ON t.id = x.task_id WHERE t.ref = ?').pluck().get(ask);
  const his = await alex(`/projects/${project}`);
  assert.ok(!his.includes('proj-needs'));
  assert.match(row(his, ask), /pill s-waiting"><i><\/i>Waiting for Priya Shah/);
  assert.ok((await priya(`/projects/${project}`)).includes('proj-needs'));
  assert.match(await alex('/share/tasks?q=cups'), /"label":"Waiting for Priya Shah"/);
});

test('the Chats list counts only what waits on the person looking', async (t) => {
  const { db, alex } = await rig(t);
  const total = (id) => withViewer(person(db, id), () => chatsList(db));
  assert.equal(total(1)[0].needs, 3);
  assert.ok(total(1).some((r) => r.name === 'Operations' && r.needs === 3));
  assert.ok(total(alex).every((r) => !r.needs && (r.projects || []).every((p) => !p.needs)));
});

test('the workspace picker curves with the Ask box, at every size, light and dark', { timeout: 90_000 }, async (t) => {
  const { base, cookie } = await rig(t);
  const [name, value] = (await cookie('alex')).split('=');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  for (const width of [1438, 820, 360]) for (const theme of ['light', 'dark']) {
    const cx = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 900 } });
    await cx.addCookies([{ name, value, url: base }]);
    const page = await cx.newPage();
    await page.addInitScript((x) => localStorage.setItem('theme', x), theme);
    await page.goto(`${base}/`);
    await pageReady(page);
    const off = await page.evaluate(() => {
      const box = document.querySelector('form.ask');
      const b = box.getBoundingClientRect();
      const r = (e, k) => parseFloat(getComputedStyle(e)[k]);
      const pick = box.querySelector('.tm-tob');
      const only = box.querySelector('.tm-only');
      return [r(box, 'borderTopLeftRadius') - (pick.getBoundingClientRect().left - b.left) - r(pick, 'borderTopLeftRadius'), r(box, 'borderTopRightRadius') - (b.right - only.getBoundingClientRect().right) - r(only, 'borderTopRightRadius')];
    });
    for (const d of off) assert.ok(Math.abs(d) <= 1, `${width} ${theme}: ${off}`);
    await cx.close();
  }
});
