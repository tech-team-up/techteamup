/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createErrorLog } from '../src/errors.js';
import { quiet, setup } from './helpers.js';

// Readable links in a real browser. Old addresses (sent in a message, a bookmark, a
// stored link) open the same page and the address bar shows the readable one; the code is read
// in any case, stale words are corrected, signing in brings you straight back, and a code that
// names nothing gets the in-layout Not found. SHOTS_DIR=<dir> saves a screenshot of each page.
const NOW = Date.now() / 1000;
const SHOTS = process.env.SHOTS_DIR || '';

test('old and readable links open routines, runs, groups of runs and errors; the address shows the readable form', { timeout: 180000 }, async (t) => {
  const ctx = setup();
  const { db } = ctx;
  const errors = createErrorLog({ db, build: 'test' });
  const auth = createAuth({ db, log: quiet, delayMs: 0 });
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, errors, mcpToken: 'secret', log: quiet, auth });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await setOwner(db, 'owner@example.test', 'correct horse battery');

  // A routine with a run, a group of runs tied to no task, and an error.
  const id = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES ('Inbox action and tidy (SYS-68)', 'c0ffee12ab34', 1, 'every 1h')").run().lastInsertRowid;
  const code = db.prepare('SELECT link_code FROM task_types WHERE id = ?').get(id).link_code;
  const routine = `/routines/${code}/inbox-action-and-tidy`;
  const sid = 'local-' + 'c'.repeat(64);
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, title) VALUES (?, 'c0ffee12ab34', ?, ?, '')").run(sid, NOW - 600, NOW - 540);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, ended_at, owner_kind, owner_id, owner_key) VALUES (?, 'main', 'cron', '', ?, ?, ?, 'routine', ?, ?)").run(sid, sid, NOW - 600, NOW - 540, id, `routine:${id}`);
  ctx.adapter.messagesBySession[sid] = [{ role: 'user', content: 'Check the inbox.', timestamp: new Date((NOW - 600) * 1000).toISOString() }, { role: 'assistant', content: 'Two new enquiries answered.', timestamp: new Date((NOW - 560) * 1000).toISOString() }];
  const runCode = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?').get(sid).link_code;
  const g = 'local-' + 'd'.repeat(64);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, owner_kind, owner_key) VALUES (?, 'main', 'api_server', 'Step wording', ?, ?, 'none', 'none:main:step_labels')").run(g, g, NOW - 300);
  errors.record({ source: 'server', kind: 'route', message: 'task_update: No task ZHT-2.' });
  const err = db.prepare('SELECT id, link_code FROM error_groups').get();

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const desk = await browser.newContext({ viewport: { width: 1366, height: 800 } });
  const tab = await desk.newPage();
  const pageErrors = [];
  tab.on('pageerror', (e) => pageErrors.push(e.message));
  const shot = async (name) => SHOTS && tab.screenshot({ path: `${SHOTS}/${name}.png` });
  const path = () => new URL(tab.url()).pathname + new URL(tab.url()).search;
  const heading = () => tab.evaluate(() => document.querySelector('main, body').innerText);

  // Signed out on a readable link: sign in, then straight back to it.
  await tab.goto(`${base}${routine}`);
  assert.equal(path(), `/login?next=${encodeURIComponent(routine)}`);
  assert.equal(await tab.inputValue('input[name="next"]'), routine, 'the sign-in form carries the readable address');
  // The session cookie is Secure (https only), so sign in by request and give the browser the cookie.
  const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'owner@example.test', password: 'correct horse battery', next: routine }) });
  assert.equal(r.headers.get('location'), routine, 'signing in goes straight back');
  const [name, value] = r.headers.get('set-cookie').split(';')[0].split('=');
  await desk.addCookies([{ name, value, url: base }]);
  await tab.goto(`${base}${routine}`);
  assert.equal(path(), routine);
  assert.match(await heading(), /Inbox action and tidy/);
  assert.equal(await tab.evaluate(() => document.querySelector('.nav-item.on')?.innerText.trim()), 'Routines', 'Routines stays the menu item on');
  await shot('routine-desktop');

  // The old address from a message or bookmark, with a filter: same page, readable address, filter kept.
  await tab.goto(`${base}/type/${id}?tags=sample-co`);
  assert.equal(path(), `${routine}?tags=sample-co`);
  assert.match(await heading(), /Inbox action and tidy/);
  // Capitals and stale words.
  await tab.goto(`${base}/routines/${code.toUpperCase()}/some-old-name`);
  assert.equal(path(), routine);
  // From the list: the row opens the readable address.
  await tab.goto(`${base}/routines`);
  await Promise.all([tab.waitForURL((u) => u.pathname === routine), tab.click(`a[href="${routine}"]`)]);
  await tab.goto(`${base}/type/${id}/chat`);
  assert.equal(path(), `${routine}/chat`);

  // A run: the old session-id link opens the readable one, with its steps; back goes to the routine.
  await tab.goto(`${base}/run/${sid}`);
  assert.match(path(), new RegExp(`^/runs/${runCode}/inbox-action-and-tidy-\\d{1,2}-[a-z]{3}$`));
  const runText = await heading();
  assert.match(runText, /Inbox action and tidy/);
  assert.match(runText, /Two new enquiries answered|Check the inbox/);
  assert.ok(await tab.locator(`a[href="${routine}"]`).count(), 'the run page links back to its routine');
  await shot('run-desktop');

  // A group of runs tied to no task, from its old encoded address.
  await tab.goto(`${base}/runs/none%3Amain%3Astep_labels`);
  assert.equal(path(), '/runs/main-step-labels');
  const groupRun = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?').get(g).link_code;
  assert.ok(await tab.locator(`a[href^="/runs/${groupRun}/step-wording-"]`).count(), 'its runs link readable addresses');
  await shot('group-desktop');

  // An error, from its old number.
  await tab.goto(`${base}/errors/${err.id}`);
  assert.equal(path(), `/errors/${err.link_code}/task-update-no-task`);
  assert.match(await heading(), /No task ZHT-2/);
  await shot('error-desktop');

  // A code that names nothing: the in-layout Not found, under the menu.
  const nf = await tab.goto(`${base}/routines/zzzzzz/nothing`);
  assert.equal(nf.status(), 404);
  assert.match(await heading(), /No such routine/);
  assert.ok(await tab.locator('.nav-item').count(), 'shown inside the app layout');
  await shot('notfound-desktop');

  // On a phone the readable routine page opens and fits.
  const phone = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });
  await phone.addCookies((await desk.cookies()).map((c) => ({ ...c })));
  const ptab = await phone.newPage();
  await ptab.goto(`${base}/type/${id}`);
  assert.equal(new URL(ptab.url()).pathname, routine);
  assert.match(await ptab.evaluate(() => document.body.innerText), /Inbox action and tidy/);
  assert.ok(await ptab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
  if (SHOTS) await ptab.screenshot({ path: `${SHOTS}/routine-phone.png` });
  // On a phone the routine's chat opens from its row, at its readable address.
  await Promise.all([ptab.waitForURL((u) => u.pathname === `${routine}/chat`), ptab.tap(`a[href="${routine}/chat"]`)]);
  assert.match(await ptab.evaluate(() => document.body.innerText), /Inbox action and tidy/);

  assert.deepEqual(pageErrors, []);
  if (SHOTS) assert.ok(fs.existsSync(`${SHOTS}/routine-desktop.png`));
});
