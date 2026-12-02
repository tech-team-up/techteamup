/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

// Live check: with the inbox already open, an urgent request that arrives must come into
// view, clear of the sticky header. The live refresh keeps the rows on screen where they were, so
// a card added above them used to land above the screen, half under the header.
const CHROME = '/usr/bin/google-chrome';

test('an urgent request arriving while the inbox is open comes into view below the header', { timeout: 120000 }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (let i = 0; i < 6; i++) {
    const tk = await ctx.tasks.create({ brand: 'SC', title: `Approve the supplier price list update ${i}`, brief: 'b', start: false });
    ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'Approve the new price list before it goes live', summary: 's', options: ['Approve', 'Hold'] });
  }
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  for (const vp of [{ width: 412, height: 915 }, { width: 1440, height: 900 }]) {
    const page = await browser.newPage({ viewport: vp });
    await page.goto(`${base}/`);
    await page.waitForTimeout(600);
    const r = await fetch(`${base}/api/urgent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' }, body: JSON.stringify({ kind: 'code', question: `Bank code ${vp.width}`, wait_s: 0 }) }).then((x) => x.json());
    const card = page.locator(`.ucard[data-urgent="${r.id}"]`).filter({ visible: true });
    await card.waitFor({ timeout: 8000 });
    await page.waitForTimeout(1600);
    const pos = await page.evaluate((id) => {
      const c = [...document.querySelectorAll(`.ucard[data-urgent="${id}"]`)].find((x) => x.offsetParent);
      const head = document.querySelector('.top');
      const hb = head && head.offsetParent ? head.getBoundingClientRect().bottom : 0;
      const b = c.getBoundingClientRect();
      return { top: b.top, bottom: b.bottom, header: hb, h: window.innerHeight };
    }, r.id);
    assert.ok(pos.top >= pos.header - 0.5 && pos.bottom <= pos.h, `${vp.width}px: card in view below the header (${JSON.stringify(pos)})`);
    await page.close();
    await fetch(`${base}/api/urgent/${r.id}/cancel`, { method: 'POST', headers: { Authorization: 'Bearer secret' } });
  }
});
