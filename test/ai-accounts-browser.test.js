/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createAiAccounts } from '../src/aiaccounts.js';
import { quiet, setup } from './helpers.js';

// Admin settings > AI accounts in a real browser: the ChatGPT sign-in shows its code, and once the
// person has signed in on OpenAI's page this page carries on by itself to Connected (public/aiaccounts.js).
const CHROME = '/usr/bin/google-chrome';
const PW = 'correct horse battery staple';

test('the ChatGPT sign-in page carries on by itself to Connected once the sign-in finishes', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ai-browser-'));
  const done = path.join(dir, 'signed-in');
  const script = path.join(dir, 'ai.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [cmd, p] = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
const me = { id: 'cc22dd', label: 'team@example.test', kind: 'sign_in' };
if (cmd === 'status') say({ event: 'status', accounts: { anthropic: [], 'openai-codex': fs.existsSync(${JSON.stringify(done)}) ? [me] : [], 'openai-api': [] } });
else if (cmd === 'connect' && p === 'openai-codex') {
  say({ event: 'link', url: 'https://auth.openai.com/codex/device', code: 'K7QX-2RT9P', needs_code: false });
  setTimeout(() => { fs.writeFileSync(${JSON.stringify(done)}, '1'); say({ event: 'done', label: me.label }); }, 4000);
} else process.exit(2);
`);
  const aiAccounts = createAiAccounts({ command: [process.execPath, script], log: quiet });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: 'mcp' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp', aiAccounts, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  await page.goto(`${base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[name=password]', PW);
  await Promise.all([page.waitForNavigation(), page.click('form button')]);
  await page.goto(`${base}/admin/ai-accounts`);
  await Promise.all([page.waitForNavigation(), page.click('button:has-text("Sign in with ChatGPT")')]);
  assert.equal((await page.textContent('.ai-code .copy-text')).trim(), 'K7QX-2RT9P');
  assert.equal(await page.getAttribute('a:has-text("Open ChatGPT")', 'href'), 'https://auth.openai.com/codex/device');
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
  assert.ok(fits, 'nothing runs off a phone screen');
  await page.waitForSelector('text=ChatGPT is connected', { timeout: 20000 });
  assert.match(await page.textContent('body'), /team@example\.test/);
  assert.equal(await page.locator('[data-signin-poll]').count(), 0, 'the sign-in panel is gone');
});
