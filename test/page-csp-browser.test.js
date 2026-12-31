/* global window, document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { quiet, setup } from './helpers.js';

// The app pages' script policy (src/csp.js) breaks nothing: every main page loads with no policy
// violation in the console, and the inline theme script (the one inline script, by nonce) still runs.

const PW = 'correct horse battery staple';

async function serve(t, { owner = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-csp-'));
  if (owner) await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-key', log: quiet, setup: { dataDir: dir, addressFixed: false } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, dir, base: `http://127.0.0.1:${server.address().port}` };
}

async function browse(t) {
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to (execute|load|apply|run)/i.test(m.text())) problems.push(`${page.url()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`${page.url()}: ${e.message}`));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__csp = (window.__csp || []).concat(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
    });
  });
  const visit = async (url) => {
    const r = await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(300);
    const seen = await page.evaluate(() => window.__csp || []);
    for (const v of seen) problems.push(`${url}: ${v}`);
    return r;
  };
  return { page, visit, problems };
}

test('main pages load with no script policy violations; the theme boot still runs', { timeout: 120000 }, async (t) => {
  const s = await serve(t);
  const task = await s.tasks.create({ brand: 'SC', title: 'Policy check', brief: 'x', start: false });
  const b = await browse(t);
  // Signed out: the login page.
  const login = await b.visit(`${s.base}/login`);
  assert.match(login.headers()['content-security-policy'], /script-src 'self' 'nonce-/);
  await b.page.fill('input[name=email]', 'owner@example.test');
  await b.page.fill('input[name=password]', PW);
  await Promise.all([b.page.waitForURL(`${s.base}/`), b.page.click('form.login-form button')]);
  // The saved theme is applied before first paint by the inline script.
  await b.page.evaluate(() => localStorage.setItem('theme', 'light'));
  for (const p of ['/', `/t/${task.ref}`, '/admin/people', '/admin/agents', '/admin/general', '/admin/connections', '/settings', '/setup']) {
    const r = await b.visit(s.base + p);
    assert.ok(r.status() < 400, `${p} answered ${r.status()}`);
    assert.equal(await b.page.evaluate(() => document.documentElement.dataset.theme), 'light', `${p}: the theme boot ran`);
  }
  assert.deepEqual(b.problems, []);
  // The policy is in force (and this check would see a violation): an inline script without the
  // nonce does not run.
  await b.page.addScriptTag({ content: 'window.__ran = 1' }).catch(() => {});
  await b.page.waitForTimeout(200);
  assert.equal(await b.page.evaluate(() => window.__ran), undefined);
  assert.ok((await b.page.evaluate(() => window.__csp || [])).length, 'the violation is seen');
});

test('a new install\'s setup pages load with no script policy violations', { timeout: 120000 }, async (t) => {
  const s = await serve(t, { owner: false });
  const b = await browse(t);
  await b.visit(`${s.base}/setup`);
  const code = fs.readFileSync(path.join(s.dir, 'setup-code'), 'utf8').trim();
  await b.visit(`${s.base}/setup?code=${code}`);
  assert.equal(b.page.url(), `${s.base}/setup`, 'the code is gone from the address');
  assert.ok(await b.page.$('form.login-form input[name=email]'), 'straight onto the owner form');
  // The setup script fills the address from the browser.
  assert.match(await b.page.inputValue('input[name=address]'), /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(b.problems, []);
});
