/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createKeyAsks } from '../src/keyasks.js';
import { quiet, setup } from './helpers.js';

// The secure key page in a real browser: the form posts from the page itself and the key arrives.
// A unit test sets its own Origin header; Chrome decides it from the page's referrer policy (a
// 'no-referrer' page sends Origin: null on a form post, which the same-site check rightly refuses).
const CHROME = '/usr/bin/google-chrome';
const PW = 'correct horse battery staple';

test('a key typed on the secure page in a browser reaches the delivery command, and the task row fits a phone', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-keys-browser-'));
  const out = path.join(dir, 'got.txt');
  const script = path.join(dir, 'deliver.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; let v = ''; process.stdin.on('data', (d) => (v += d)); process.stdin.on('end', () => { fs.appendFileSync(${JSON.stringify(out)}, process.argv[2] + ' ' + process.argv[3] + ' ' + v); });`);
  const keyAsks = createKeyAsks({ db: ctx.db, deliver: [process.execPath, script], log: quiet });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: 'mcp' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp', keyAsks, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const task = await ctx.tasks.create({ brand: 'SC', title: 'Sync stock levels from the warehouse system', brief: 'b', start: false });
  const ask = keyAsks.ask({ taskId: ctx.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(task.ref).id, name: 'WAREHOUSE_TOKEN', label: 'Your warehouse system application token (Settings > Apps > Tokens)' });
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.goto(`${base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[name=password]', PW);
  await Promise.all([page.waitForNavigation(), page.click('form button')]);
  await page.goto(`${base}/t/${task.ref}`);
  const btn = page.locator('.key-ask a.btn').first();
  await btn.waitFor();
  const lines = await btn.evaluate((b) => { const c = getComputedStyle(b); const inner = b.getBoundingClientRect().height - parseFloat(c.paddingTop) - parseFloat(c.paddingBottom) - parseFloat(c.borderTopWidth) - parseFloat(c.borderBottomWidth); return Math.round(inner / (parseFloat(c.lineHeight) || parseFloat(c.fontSize) * 1.2)); });
  assert.ok(lines <= 1, `the button label stays on one line on a phone (${lines} lines)`);
  const row = await page.locator('.key-ask').first().evaluate((r) => ({ right: r.getBoundingClientRect().right, width: document.documentElement.clientWidth }));
  assert.ok(row.right <= row.width, `the row fits the screen (${JSON.stringify(row)})`);
  await Promise.all([page.waitForNavigation(), btn.click()]);
  assert.equal(new URL(page.url()).pathname, `/keys/${ask.id}`);
  await page.fill('input[name=value]', 'wh-secret-123456');
  const [res] = await Promise.all([page.waitForNavigation(), page.click('form[action^="/keys/"] button')]);
  assert.equal(res.status(), 200, 'the browser\'s own form post is accepted');
  assert.match(await page.textContent('body'), /has it/);
  assert.equal(fs.readFileSync(out, 'utf8'), 'set WAREHOUSE_TOKEN wh-secret-123456\n');
  assert.ok(!(await page.content()).includes('wh-secret-123456'));
});
