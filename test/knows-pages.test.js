import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';

// The pages and buttons of Who gets what, as somebody who isn't an admin: a route left off the list of what members may
// reach answers 403 whatever the code behind it does.
test('staff can press everything their own page and notices offer', async (t) => {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const removed = [];
  let on = true;
  const knows = { on: () => on, removeFile: async (x) => { removed.push(x.id); }, removeSaid: async () => ({ done: true }), sorts: { healthOn: () => false } };
  const server = createApp({ db, tasks, adapter, knows, auth: createAuth({ db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0);
  t.after(() => { tasks.stop(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email: 'kate@example.test', password: PW }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const post = (path) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { cookie, origin: base, 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
  assert.equal((await post('/knows/file/abc-1/remove')).status, 303);
  assert.deepEqual(removed, ['abc-1']);
  // Every form and call in what staff are shown gets past the list (what each then answers is its own test).
  const shown = fs.readFileSync(new URL('../src/knowsviews.js', import.meta.url), 'utf8') + fs.readFileSync(new URL('../public/knows.js', import.meta.url), 'utf8');
  const paths = [...new Set([...shown.matchAll(/["'`](\/knows[^"'`\s?#]*)/g)].map((m) => m[1].replace(/\$\{[^}]*\}/g, '7')))].filter((x) => /remove|told\//.test(x));
  assert.ok(paths.length >= 2, paths.join(' '));
  for (const x of paths) assert.notEqual((await post(x)).status, 403, x);
  on = false;
  for (const x of ['/knows/file/abc-2/remove', '/knows/3/remove', '/knows/said/WORK-1/remove']) assert.equal((await post(x)).status, 404, x);
  assert.deepEqual(removed.filter((x) => x === 'abc-2'), [], 'off: nothing is removed');
});

test('the Account menu leads to what the company knows, only while it is on', async (t) => {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  let on = true;
  const knows = { on: () => on, sorts: { healthOn: () => false }, mayFile: () => true, sickFile: () => false, readersOfTask: () => [] };
  const server = createApp({ db, tasks, adapter, knows, auth: createAuth({ db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0);
  t.after(() => { tasks.stop(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email: 'kate@example.test', password: PW }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const get = async (path) => { const r = await fetch(base + path, { headers: { cookie, accept: 'text/html' } }); return { status: r.status, html: await r.text() }; };
  assert.match((await get('/settings')).html, /href="\/knows" class="menu-link">What the company knows/);
  assert.equal((await get('/knows')).status, 200);
  on = false;
  assert.doesNotMatch((await get('/settings')).html, /href="\/knows"/);
});
