/* global document, window, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { openUrgent } from '../src/urgent.js';
import { quiet, setup, until } from './helpers.js';

// An urgent request on the real page. It sits above the inbox tabs, counts down every
// second, takes a typed code with Enter and leaves at once; on a phone task page it floats over the
// page; nothing on the card overlaps or runs out of it at phone widths.
const CHROME = '/usr/bin/google-chrome';

async function serve(t) {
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
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}
const raise = (base, body) => fetch(`${base}/api/urgent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' }, body: JSON.stringify({ wait_s: 0, ...body }) }).then((r) => r.json());

test('urgent request: above the tabs, counting down, answered by typing the code, gone at once', { timeout: 120000 }, async (t) => {
  const { base, db, tasks } = await serve(t);
  const task = await tasks.create({ brand: 'SC', title: 'Download the Wise statements for the accountants', brief: 'b', start: false });
  const code = await raise(base, { ref: task.ref, kind: 'code', question: 'Wise sign-in code sent to your phone', expires_in_minutes: 3, from: 'Max' });
  await raise(base, { kind: 'confirm', question: 'Approve the Google sign-in prompt on your phone', options: ['Approved', "Can't now"], from: 'Ash' });
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 412, height: 900 } });
  await page.goto(`${base}/?u=${code.id}`);
  const order = await page.evaluate(() => {
    const u = document.querySelector('.col-list section.urgent');
    const tabs = document.querySelector('.col-list [role="tablist"]');
    return { above: !!u && !!tabs && !!(u.compareDocumentPosition(tabs) & 4), cards: u?.querySelectorAll('.ucard').length, focused: document.activeElement?.id };
  });
  assert.deepEqual(order, { above: true, cards: 2, focused: `u-in-${code.id}` }, 'above the tabs, both shown, the code box ready to type');
  const first = await page.textContent(`#u-${code.id} .u-left time`);
  await page.waitForTimeout(2100);
  const second = await page.textContent(`#u-${code.id} .u-left time`);
  assert.match(first, /^[23]:\d\d$/);
  assert.notEqual(first, second, 'the countdown moves every second');

  // Phone widths: nothing overlaps or runs out of a card.
  const faults = [];
  for (let w = 320; w <= 440; w += 20) {
    await page.setViewportSize({ width: w, height: 900 });
    faults.push(...(await page.evaluate((w) => {
      const r = (el) => el.getBoundingClientRect();
      const hit = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
      const out = [];
      for (const card of document.querySelectorAll('.col-list .ucard')) {
        const box = r(card);
        const parts = [...card.querySelectorAll('.u-kind, .u-left, .u-q, .u-meta, input, button')];
        for (const p of parts) if (r(p).right > box.right + 0.5 || r(p).left < box.left - 0.5) out.push(`${w}px: ${p.className || p.tagName} runs out of the card`);
        for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) if (!parts[i].contains(parts[j]) && hit(r(parts[i]), r(parts[j]))) out.push(`${w}px: ${parts[i].className || parts[i].tagName} overlaps ${parts[j].className || parts[j].tagName}`);
        for (const b of card.querySelectorAll('button, input')) if (r(b).height < 43.5) out.push(`${w}px: ${b.textContent || 'box'} is under 44px tall`);
      }
      return out;
    }, w)));
  }
  assert.deepEqual(faults, []);

  await page.fill(`#u-in-${code.id}`, '481 552');
  await page.press(`#u-in-${code.id}`, 'Enter');
  await page.waitForSelector(`#u-${code.id}`, { state: 'detached', timeout: 3000 });
  await until(() => !openUrgent(db).some((u) => u.id === code.id), 2000);
  const row = db.prepare('SELECT status, answer FROM urgent_asks WHERE id = ?').get(code.id);
  assert.deepEqual(row, { status: 'answered', answer: '481 552' });

  // A task page on a phone (the inbox column hidden): the other request floats over the page.
  await page.goto(`${base}/t/${task.ref}`);
  const dock = await page.evaluate(() => {
    const d = document.querySelector('[data-urgent-dock]');
    const c = d?.querySelector('.ucard');
    const box = c?.getBoundingClientRect();
    return { shown: !!c && getComputedStyle(d).display !== 'none', top: box?.top, inView: !!box && box.bottom <= window.innerHeight };
  });
  assert.equal(dock.shown, true);
  assert.ok(dock.top >= 0 && dock.top < 40 && dock.inView, `dock at the top of the screen (${JSON.stringify(dock)})`);
  await page.click('[data-urgent-dock] button[value="Approved"]');
  await page.waitForSelector('[data-urgent-dock] .ucard', { state: 'detached', timeout: 3000 });
  assert.equal(openUrgent(db).length, 0);
});
