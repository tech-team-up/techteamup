/* global document, innerHeight, getComputedStyle */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup } from './helpers.js';

// A task fills the pane it is given (the pane's own edges are dragged to the width wanted): nothing in it
// is held to a narrow centre column. A pane wide enough for two puts an open card, note or question set
// beside the conversation, each at full height; a narrower one stacks them. Real app and stylesheet in Chrome.

const CHROME = '/usr/bin/google-chrome';
const LONG = `${'The price covers everything on the list, and the delivery date is the one they asked for. '.repeat(14)}\n\n\`\`\`The email\nHi Sam,\n\n${'It is ready when you are, and nothing else is needed from you before then. '.repeat(30)}\n\nLAST LINE\n\`\`\``;
const SCREENS = [
  { w: 3072, h: 1594, split: true },
  { w: 3072, h: 700, split: true },
  { w: 3072, h: 1594, list: 1700, split: false }, // the list dragged wide: the pane is what counts, not the screen
  { w: 1440, h: 900, split: false },
];

test('a task fills its pane, and a wide pane shows the card beside the conversation', { timeout: 180000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const { tasks, db, adapter, ...rest } = setup();
  t.after(() => tasks.stop());
  const app = createApp({ ...rest, db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const make = async (title, update) => {
    const tk = await tasks.create({ brand: 'SC', title, brief: 'b', request: 'Please sort this out and show me before it goes.', start: false });
    tasks.update(tk.ref, update);
    return tk.ref;
  };
  const pages = {
    approval: await make('Reply to Sam', { status: 'needs_you', summary: 'Drafted.', needs: 'Approve the reply to Sam', context: LONG, action: 'Send the email' }),
    questions: await make('Two choices', { status: 'needs_you', needs: '2 choices', questions: [{ question: 'Which size?', context: 'Both fit.', options: ['Small', 'Large'] }, { question: 'Which colour?', options: ['Red', 'Blue'] }] }),
    note: await make('A note', { summary: 'Going well.', context: LONG }),
    plain: await make('Nothing to answer', { summary: 'Going well.' }),
  };
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(() => browser.close());
  const faults = [];
  for (const s of SCREENS) {
    const c = await browser.newContext({ viewport: { width: s.w, height: s.h }, serviceWorkers: 'block' });
    const page = await c.newPage();
    for (const [what, ref] of Object.entries(pages)) {
      await page.goto(`${base}/t/${ref}`, { waitUntil: 'load' });
      await pageReady(page);
      if (s.list) await page.evaluate((w) => document.documentElement.style.setProperty('--list-w', `${w}px`), s.list);
      await page.waitForTimeout(400);
      const at = `${s.w}x${s.h}${s.list ? ' wide list' : ''} ${what}`;
      if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/${at.replace(/ /g, '-')}.png` });
      const m = await page.evaluate(() => {
        const box = (q) => { const e = document.querySelector(q); const b = e?.getBoundingClientRect(); return b && b.width ? { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height } : null; };
        const btn = [...document.querySelectorAll('.task-top .answer .btn')].map((e) => e.getBoundingClientRect());
        const top = document.querySelector('.task-top');
        top.scrollTop = top.scrollHeight;
        const cut = [...document.querySelectorAll('.task-top .ctx-body, .task-top .copy-text')].some((e) => e.scrollHeight > e.clientHeight + 2);
        return {
          pane: box('.col-main'), top: box('.task-top'), chat: box('.task-scroll'), thread: box('.task-flow [data-part="thread"]'), write: box('.task .composer'), card: box('.task-top > :is(.decide-box, .note-card)'),
          answers: btn.length > 0 && btn.every((b) => b.top >= 0 && b.bottom <= innerHeight + 1), cut, dim: getComputedStyle(document.querySelector('.task-scroll')).opacity !== '1',
          sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        };
      });
      const beside = s.split && what !== 'plain';
      const room = beside ? m.pane.w / 2 : m.pane.w;
      if (m.top.w < room - 2) faults.push(`${at}: the header is ${Math.round(m.top.w)}px of ${Math.round(room)}px`);
      if (m.thread.w < room - 90) faults.push(`${at}: the conversation is ${Math.round(m.thread.w)}px of ${Math.round(room)}px`);
      if (m.card && m.card.w < room - 90) faults.push(`${at}: the card is ${Math.round(m.card.w)}px of ${Math.round(room)}px`);
      if (m.sideways) faults.push(`${at}: the page slides sideways`);
      if (beside) {
        if (m.chat.l < m.top.r - 1 || m.chat.t > 1) faults.push(`${at}: the conversation is not beside the card`);
        if (m.chat.b < m.pane.b - 130) faults.push(`${at}: the conversation stops short of the foot`);
        if (m.cut) faults.push(`${at}: the card's text is cut or scrolls inside itself`);
        if (m.dim) faults.push(`${at}: the conversation beside the card is dimmed`);
        if (what !== 'questions' && (!m.write || m.write.l < m.top.r - 1 || m.write.b > s.h + 1)) faults.push(`${at}: the message box is not under the conversation`);
      } else if (what !== 'questions' && m.chat.t < m.top.b - 1) faults.push(`${at}: the conversation is not under the header`);
      if (what === 'approval' && !m.answers) faults.push(`${at}: the answers are not in view`);
    }
    await c.close();
  }
  assert.deepEqual(faults, []);
});
