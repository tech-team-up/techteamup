// Runs and limits (/runs): a settings page of its own, opened by the cog on Tasks.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/server.js';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { layout, runsHtml } from '../src/views.js';
import { fakeAgent, quiet, seed } from './helpers.js';

const between = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b, s.indexOf(a)));

test('the cog on Tasks opens Runs and limits, which leads with the limits and links back to Tasks', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, slotsOn: true });
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.slots?.stop();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => (await fetch(base + p)).text();
  const home = await get('/');
  // Beside Filter on a computer, at the end of the filter row on a phone.
  assert.match(between(home, 'class="find-row"', '</div>'), /<a class="runs-cog" href="\/runs" aria-label="Runs and limits"/);
  assert.match(between(home, '<nav class="chips"', '</nav>'), /class="runs-cog"/);
  assert.doesNotMatch(home, /data-tab="runs"/);
  // The Routines filter row has none: the cog belongs to Tasks.
  assert.doesNotMatch(await get('/routines'), /class="runs-cog"/);
  const page = await get('/runs');
  assert.match(page, /<div class="crumb"><a href="\/">Tasks<\/a><\/div><h1 class="headline">Runs and limits<\/h1>/);
  const at = ['>Limits</h2>', '>Live usage</h2>', '>Running now</h2>', '>Used</h2>'].map((x) => page.indexOf(x));
  assert.ok(at.every((x) => x > 0), String(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});

test('a member is shown no cog: the page is for admins', () => {
  const nav = (role) => ({ role, signedIn: false, counts: { total: 0, byTag: {} }, tags: [{ id: 1, slug: 'sample', name: 'Sample', kind: 'brand', brand_key: 'SC', n: 1 }, { id: 2, slug: 'seo', name: 'SEO', kind: 'work', n: 1 }] });
  const html = (role) => layout({ title: 'Tasks', page: 'home', active: 'inbox', chips: true, nav: nav(role) });
  assert.match(html('admin'), /class="runs-cog"/);
  assert.match(html('member'), /class="chips"/);
  assert.doesNotMatch(html('member'), /class="runs-cog"/);
});

test('with no tags to pick, a phone still has a way to the page, and a member no empty row', () => {
  const html = (role) => layout({ title: 'Tasks', page: 'home', active: 'inbox', chips: true, nav: { role, signedIn: false, counts: { total: 0, byTag: {} }, tags: [] } });
  assert.match(html('admin'), /<div class="chips"><div class="chips-in"><a href="\/runs" class="chip more"><svg.*?<\/svg>Runs and limits<\/a>/);
  assert.doesNotMatch(html('member'), /class="chips"/);
});

test('each limit reads as a setting: its name, its number, what it does, how much is in use', () => {
  const html = runsHtml({ period: 'today', live: [], used: [], accounts: [], total: { cost: 0, tokens: 0 }, slots: { limit: 8, used: 5, helpers: 2, helperLimit: 4, helpersPerTask: 3, routineLimit: 2, routinesUsed: 1, waiting: [], allowance: null } });
  for (const [name, n, now] of [['Agents at once', 8, '5 of 8'], ['Helpers at once', 4, '2 of 4'], ['Helpers per task', 3, '0 of 3'], ['Scheduled jobs at once', 2, '1 of 2']]) {
    const lim = between(html, `<h3 class="lim-name">${name}</h3>`, '</div>');
    assert.match(lim, new RegExp(`aria-label="${name.toLowerCase()}">${n}</span>.*<p class="lim-why">[^<]+</p><p class="lim-now"><span class="slots-l"><b>${now}</b>`), name);
  }
});
