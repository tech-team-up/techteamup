/* global document, getComputedStyle, scrollY */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { copyBox, plainText, richText, taskTop, themeBoot } from '../src/views.js';
import { clickToggles } from '../public/context.js';

// Anything the owner may copy and paste (a WhatsApp message, an email body, a code)
// is fenced by ``` lines and shows in its own box with a Copy button, exactly as written.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, 'public/app.css'), 'utf8');

const MORGAN = "Hi Morgan, Riley is covering the audit tomorrow. Please could you let me know\n1. What time he should arrive and finish\n2. Who he should ask for, with their mobile <07700 900000>\n3. Whether he needs a pass & his name on a list\nThanks!";
const CONTEXT = `WHAT THE JOB IS\n- Morgan asked Kate on 10 Nov for an audit.\n\n\`\`\`WhatsApp to Morgan\n${MORGAN}\n\`\`\`\n\nDRAFT EMAIL TO RILEY\nFrom: Alex <alex@example.com>`;

test('a fenced block becomes a copy box holding the text exactly as written, escaped', () => {
  const html = richText(CONTEXT);
  assert.equal((html.match(/class="copybox"/g) || []).length, 1);
  assert.match(html, /<span class="copy-name">WhatsApp to Morgan<\/span>/);
  assert.match(html, /<button type="button" class="copy-btn" data-copy aria-label="Copy WhatsApp to Morgan">/);
  const pre = html.match(/<pre class="copy-text">([\s\S]*?)<\/pre>/)[1];
  const unesc = pre.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  assert.equal(unesc, MORGAN);
  assert.ok(!html.includes('```'), 'no fence marks are left on screen');
  // The text around the box stays rich text, with no blank line left either side of the box.
  assert.match(html, /- Morgan asked Kate on 10 Nov for an audit\.<div class="copybox">/);
  assert.match(html, /<\/div>DRAFT EMAIL TO RILEY/);
});

test('a box with no name, several boxes, and text without fences', () => {
  const two = richText('Code:\n```\n482 913\n```\nAddress:\n```Venue\nTown Hall, LS1 1UR\n```');
  assert.equal((two.match(/class="copybox"/g) || []).length, 2);
  assert.match(two, /<div class="copy-head"><button/, 'an unnamed box has just the button');
  assert.match(two, /<pre class="copy-text">482 913<\/pre>/);
  assert.match(two, /<pre class="copy-text">Town Hall, LS1 1UR<\/pre>/);
  // Unchanged: inline `code`, **bold** and links; an unclosed fence stays as the words.
  assert.equal(richText('Run `npm test` **now**'), 'Run <code>npm test</code> <strong>now</strong>');
  assert.ok(!richText('```\nnever closed').includes('copybox'));
  // Markup inside a box is shown as text, never run.
  assert.match(copyBox('<script>alert(1)</script>', '<b>x</b>'), /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!copyBox('x', '<b>x</b>').includes('<b>'));
  // One-line previews drop the fence marks.
  assert.ok(!plainText(CONTEXT).includes('```'));
});

test('a click in the copy box (selecting its text, or the button) never opens or shuts the context', () => {
  const long = { classList: { contains: (c) => c === 'long' } };
  const inBox = { closest: (sel) => (sel.split(', ').includes('.copybox') ? {} : null) };
  assert.equal(clickToggles(inBox, long, { isCollapsed: true, toString: () => '' }), false);
});

test('the agent is told how to mark text to copy (run instructions and task_update)', () => {
  const tasks = fs.readFileSync(path.join(root, 'src/tasks.js'), 'utf8');
  const mcp = fs.readFileSync(path.join(root, 'src/mcp.js'), 'utf8');
  assert.ok(tasks.includes('goes in its own block between two \\`\\`\\` lines'));
  assert.ok(mcp.includes('goes between two \\`\\`\\` lines'));
});

const CHROME = '/usr/bin/google-chrome';

test('the copy box sits inside the decision card, its button in view, at every width', { timeout: 120000 }, async (t) => {
  const task = { ref: 'HC-1', title: 'Briefing for Riley', status: 'needs_you', needs: 'Ask Morgan the points below and reply with her answers', summary: 'Briefing drafted.', context: CONTEXT, tags: [], priority: 'normal', updated_at: Date.now() };
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body class="p-task"><main class="task drawer-open"><div class="task-top">${taskTop(task, { running: false, options: [] })}</div></main></body></html>`);
  await page.evaluate(() => document.querySelectorAll('.context').forEach((c) => c.classList.add('all')));
  const faults = [];
  for (const w of [320, 360, 390, 412, 768, 1024, 1440, 2048]) {
    await page.setViewportSize({ width: w, height: 1000 });
    const found = await page.evaluate(() => {
      const out = [];
      const r = (el) => el.getBoundingClientRect();
      const box = document.querySelector('.copybox');
      const ctx = document.querySelector('.context');
      const btn = box?.querySelector('.copy-btn');
      if (!box || !btn) return ['no copy box'];
      if (r(box).left < r(ctx).left - 0.5 || r(box).right > r(ctx).right + 0.5) out.push('box runs outside the context');
      if (r(btn).right > r(box).right + 0.5 || r(btn).left < r(box).left) out.push('button runs outside the box');
      if (r(btn).height < 28) out.push('button too small to tap');
      const pre = box.querySelector('.copy-text');
      if (pre.scrollWidth > pre.clientWidth + 1) out.push('text scrolls sideways');
      if (getComputedStyle(pre).whiteSpace !== 'pre-wrap') out.push('line breaks not kept');
      const name = box.querySelector('.copy-name');
      if (name && r(name).right > r(btn).left + 0.5) out.push('name runs into the button');
      return out;
    });
    for (const f of found) faults.push(`${w}px: ${f}`);
  }
  assert.deepEqual(faults, []);
});

// The email box on a card can be dragged taller or shorter (mouse or finger), and opens at the
// height last chosen. Short texts (a code, an address) have no handle.
const EMAIL = ['Hi Sam,', '', 'Thanks. Your new wording for point 4 is in the report and the old photo is out. The last edit had lost the line about the delivery window, so I have put that back and tidied the formatting to match the rest of the report.', '', 'Here is the link:', 'https://example.com/report/42', '', 'Have a look and tell me if anything else wants changing.', '', 'Alex'].join('\n');
const LONG = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of a long email body that goes on.`).join('\n');

test('a box of a few lines has a drag handle; a code or an address has none', () => {
  assert.match(copyBox(EMAIL, 'Email to Sam'), /<\/pre><div class="copy-grip" role="separator"[^>]*tabindex="0"><\/div><\/div>$/);
  assert.ok(!copyBox('482 913').includes('copy-grip'));
  assert.ok(!copyBox('Town Hall\nLeeds\nLS1 1UR').includes('copy-grip'));
  assert.ok(copyBox('x'.repeat(400)).includes('copy-grip'), 'one long paragraph gets one too');
});

test('drag the handle to resize the email box, on a desktop and with a finger on a phone', { timeout: 120000 }, async (t) => {
  const grip = fs.readFileSync(path.join(root, 'public/copygrip.js'), 'utf8');
  const ctx = `Email ready.\n\n\`\`\`Long one\n${LONG}\n\`\`\`\n\nThen:\n\n\`\`\`Email to Sam\n${EMAIL}\n\`\`\``;
  const task = { ref: 'HC-2', title: 'Send Sam the link', status: 'needs_you', needs: 'Send Sam the link?', summary: 'Report amended.', context: ctx, tags: [], priority: 'normal', updated_at: Date.now() };
  const html = `<!doctype html><html><head><meta charset="utf-8">${themeBoot().replace(/ nonce="[^"]*"/, '')}<style>${css}</style></head><body class="p-task"><main class="task drawer-open"><div class="task-top">${taskTop(task, { running: false, options: [] })}</div></main><script type="module">${grip}\ninitCopyGrip();</script></body></html>`;
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const open = async (opts) => {
    const context = await browser.newContext(opts);
    await context.route('http://ttu.test/**', (r) => r.fulfill({ contentType: 'text/html', body: html }));
    const page = await context.newPage();
    await page.goto('http://ttu.test/t/HC-2');
    return page;
  };
  const sizes = (page) => page.evaluate(() => [...document.querySelectorAll('.copy-text')].map((p) => ({ h: p.getBoundingClientRect().height, full: p.scrollHeight <= p.clientHeight + 1 })));

  // Desktop: the email shows in full at the standard height; the long one scrolls.
  const page = await open({ viewport: { width: 1440, height: 900 } });
  let [long, email] = await sizes(page);
  assert.ok(email.full, 'a short email shows in full without scrolling');
  assert.ok(!long.full && long.h > 300, `the long one opens about 16 lines tall (${long.h})`);
  // Drag the long one's handle down 200px with the mouse.
  const handle = page.locator('.copybox').nth(0).locator('.copy-grip');
  let b = await handle.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 100, { steps: 5 });
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 200, { steps: 5 });
  await page.mouse.up();
  const after = (await sizes(page))[0].h;
  assert.ok(Math.abs(after - (long.h + 200)) < 4, `dragged 200px taller (${long.h} -> ${after})`);
  const saved = await page.evaluate(() => localStorage.getItem('copyH'));
  assert.equal(Number(saved), Math.round(after));
  // Up again, shorter than it started.
  b = await handle.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - 400, { steps: 8 });
  await page.mouse.up();
  assert.ok((await sizes(page))[0].h < long.h - 100, 'dragged shorter');
  // Double-click shows it all; again goes back to standard.
  await handle.dblclick();
  assert.ok((await sizes(page))[0].full, 'double-click shows the whole text');
  await handle.dblclick();
  assert.ok(Math.abs((await sizes(page))[0].h - long.h) < 2, 'double-click again: standard height');
  // The height chosen is kept for the next page (themeBoot, before first paint).
  b = await handle.boundingBox();
  await page.mouse.move(b.x + 5, b.y + 5);
  await page.mouse.down();
  await page.mouse.move(b.x + 5, b.y + 155, { steps: 5 });
  await page.mouse.up();
  const chosen = (await sizes(page))[0].h;
  await page.reload();
  assert.ok(Math.abs((await sizes(page))[0].h - chosen) < 2, 'the next page opens at the chosen height');
  // A click on the handle never opens or shuts the card's context.
  const was = await page.evaluate(() => document.querySelector('.context').className);
  await handle.click();
  assert.equal(await page.evaluate(() => document.querySelector('.context').className), was);

  // Phone (Pixel 9 Pro XL size, touch): a finger drag on the handle resizes, the page doesn't scroll.
  const phone = await open({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  [long] = await sizes(phone);
  assert.ok(long.h > 200 && long.h < 460, `phone opens about 12 lines (${long.h})`);
  const ph = phone.locator('.copybox').nth(0).locator('.copy-grip');
  await ph.scrollIntoViewIfNeeded();
  b = await ph.boundingBox();
  assert.ok(b.height >= 31, `handle is big enough for a finger (${b.height})`);
  const cdp = await phone.context().newCDPSession(phone);
  const x = b.x + b.width / 2;
  const y0 = b.y + b.height / 2;
  const scroll0 = await phone.evaluate(() => scrollY);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: y0 }] });
  for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y0 + i * 15 }] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const ph2 = (await sizes(phone))[0].h;
  assert.ok(Math.abs(ph2 - (long.h + 150)) < 6, `finger dragged it 150px taller (${long.h} -> ${ph2})`);
  assert.equal(await phone.evaluate(() => scrollY), scroll0, 'the page did not scroll under the finger');
});
