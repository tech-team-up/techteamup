/* global document, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { copyBox, plainText, richText, taskTop } from '../src/views.js';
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
  await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body class="p-task"><main class="task"><div class="task-top">${taskTop(task, { running: false, options: [] })}</div></main></body></html>`);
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
