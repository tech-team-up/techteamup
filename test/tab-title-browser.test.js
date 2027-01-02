/* global window, document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createUsage, sanitise } from '../src/usage.js';
import { createAuth, setOwner } from '../src/auth.js';
import { tabPrefix, usageLeft } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// The browser tab title opens with the number of tasks needing the owner and the usage
// left, "(2) 38% · Task title · TechTeamUp", and keeps up while the tab is in the background.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const HOST = {
  ok: true,
  active: { name: 'Claude - alex@example.com', provider: 'openai-codex', model: 'gpt-6-astra', route: 'primary' },
  windows: [{ label: 'Weekly', remaining: 38.4, resets_at: '2026-11-20T10:00:00Z', scope: 'account', applies: true }],
};

test('usageLeft is the sidebar figure; tabPrefix leaves out what is zero or unknown', () => {
  assert.equal(usageLeft(sanitise(HOST)), 38);
  assert.equal(usageLeft(null), null);
  assert.equal(usageLeft(sanitise({ ...HOST, windows: [] })), null);
  assert.equal(tabPrefix(2, 38), '(2) 38% · ');
  assert.equal(tabPrefix(0, 38), '38% · ');
  assert.equal(tabPrefix(3, null), '(3) ');
  assert.equal(tabPrefix(0, null), '');
  assert.equal(tabPrefix(0, 0), '0% · ');
});

async function serve(t, usage) {
  const ctx = setup();
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet, usage, auth });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await setOwner(ctx.db, 'owner@example.test', 'correct horse battery');
  const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'owner@example.test', password: 'correct horse battery', next: '/' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { ctx, base, get: (u) => fetch(`${base}${u}`, { headers: { cookie } }) };
}

test('pages render the prefix into the title and /api/tab answers the same figures', async (t) => {
  const usage = createUsage({ read: async () => HOST, log: quiet });
  await usage.get();
  const { ctx, base, get } = await serve(t, usage);
  const needs = ctx.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status IN ('needs_you','review')").get().n;
  const html = await (await get('/')).text();
  const title = html.match(/<title>([^<]*)<\/title>/)[1];
  assert.equal(title, `${tabPrefix(needs, 38)}Tasks · TechTeamUp`);
  assert.match(html, new RegExp(`data-tab-needs="${needs}" data-tab-left="38"`));
  const j = await (await get('/api/tab')).json();
  assert.deepEqual(j, { me: ctx.db.prepare('SELECT id FROM users').get().id, needs, left: 38 });
  const u = await (await get('/api/usage')).json();
  assert.equal(u.left, 38);
  // Signed out: the sign-in page carries no figures, and the figures need a session.
  assert.doesNotMatch(await (await fetch(`${base}/login`)).text(), /data-tab-needs/);
  assert.equal((await fetch(`${base}/api/tab`, { headers: { Accept: 'application/json' } })).status, 401);
});

test('tab title: the count and usage change while the tab is hidden, and the prefix goes at zero', { timeout: 60000 }, async (t) => {
  let figures = { needs: 2, left: 38 };
  let paneTitle = 'Second task · TechTeamUp';
  const page = `<!doctype html><html data-tab-needs="2" data-tab-left="38"><head><meta charset="utf-8"><title>(2) 38% · Upgrade One Drive · TechTeamUp</title></head><body>
<script type="module">import { initTabTitle, refreshTabTitle, setPageTitle } from '/static/tabtitle.js'; window.refreshTabTitle = refreshTabTitle; window.setPageTitle = setPageTitle; initTabTitle();</script></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url.startsWith('/api/tab')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(figures)); }
    const m = req.url.match(/^\/static\/([\w.-]+\.js)/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const tab = await ctx.newPage();
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  await tab.clock.install();
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForFunction(() => typeof window.refreshTabTitle === 'function');
  assert.equal(await tab.title(), '(2) 38% · Upgrade One Drive · TechTeamUp');

  // Another tab comes to the front: this one is hidden.
  const other = await ctx.newPage();
  await other.goto('about:blank');
  await other.bringToFront();
  await tab.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  });

  // A task comes into Needs you and usage drops: the next tick shows it without a reload.
  figures = { needs: 3, left: 37 };
  await tab.clock.runFor(31_000);
  await tab.waitForFunction(() => document.title.startsWith('(3) '));
  assert.equal(await tab.title(), '(3) 37% · Upgrade One Drive · TechTeamUp');

  // Everything answered: the count goes, the usage stays.
  figures = { needs: 0, left: 37 };
  await tab.clock.runFor(31_000);
  await tab.waitForFunction(() => !document.title.startsWith('('));
  assert.equal(await tab.title(), '37% · Upgrade One Drive · TechTeamUp');

  // No usage reading: no figure, never a stale one.
  figures = { needs: 1, left: null };
  await tab.clock.runFor(31_000);
  await tab.waitForFunction(() => document.title.startsWith('(1) Upgrade'));

  // A task opened in the pane keeps the prefix in front of its own title.
  await tab.evaluate((t) => window.setPageTitle(t), paneTitle);
  assert.equal(await tab.title(), '(1) Second task · TechTeamUp');
  assert.deepEqual(errors, []);
});
