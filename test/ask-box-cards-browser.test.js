/* global document, getComputedStyle */
// Something asked in the Ask box while a task's questions are open is answered in its conversation, so
// the page shows that conversation beside the questions (a computer) or with the card folded to its
// bar (a phone) instead of dimming or covering it. The question is still there to answer, and once it
// is, the panel is as it always was. SHOTS_DIR=... keeps screenshots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { pageSettled, quiet, setup, until } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';
const REPLY = 'He is set up and all 45 checks passed this morning.';

test('the reply to an Ask box question can be read while the questions stay open', { timeout: 120000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  t.after(async () => {
    await browser.close();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const [name, viewport] of [['computer', { width: 1366, height: 768 }], ['phone', { width: 412, height: 915 }]]) {
    const { ref } = await ctx.tasks.create({ brand: 'SC', title: `Agreement on a ${name}`, brief: 'b', start: false });
    await ctx.tasks.settled(ref);
    ctx.tasks.update(ref, { status: 'needs_you', needs: '2 decisions', questions: [
      { question: 'How long do unused hours last?', context: 'The figures to compare. '.repeat(60), options: ['12 months', '6 months'] },
      { question: 'Send the agreement?', options: ['Send it', 'Change it'] },
    ] });
    const n = ctx.adapter.runs.length;
    await ctx.tasks.message(ref, 'How is the client getting on?', { via: 'Ask box', aside: true });
    await until(() => ctx.adapter.runs.length === n + 1);
    const run = ctx.adapter.runs[n];
    const at = Date.now() / 1000;
    ctx.adapter.messagesBySession[run.sessionId] = [
      { id: 1, role: 'user', content: 'b', timestamp: at - 60 },
      { id: 2, role: 'user', content: run.input, timestamp: at },
      { id: 3, role: 'assistant', content: REPLY, timestamp: at + 1 },
    ];
    ctx.adapter.status[run.id] = { status: 'completed', output: REPLY };
    await until(() => ctx.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(run.id).status === 'completed');
    const c = await browser.newContext({ viewport, isMobile: name === 'phone', hasTouch: name === 'phone' });
    const page = await c.newPage();
    await page.goto(`${base}/t/${ref}`);
    await pageSettled(page);
    const reply = page.locator('.task-scroll', { hasText: REPLY });
    await reply.waitFor();
    if (process.env.SHOTS_DIR) await page.screenshot({ path: path.join(process.env.SHOTS_DIR, `aside-${name}.png`) });
    // The reply is on screen, undimmed, and nothing lies over it.
    const seen = await page.evaluate((words) => {
      const el = [...document.querySelectorAll('.task-scroll *')].filter((e) => e.textContent.includes(words)).at(-1);
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + 8, r.top + r.height / 2);
      return { opacity: getComputedStyle(document.querySelector('.task-scroll')).opacity, onTop: !!top && (el === top || el.contains(top) || top.contains(el)) && !!top.closest('.task-scroll') };
    }, REPLY);
    assert.deepEqual(seen, { opacity: '1', onTop: true }, name);
    // The question is still there to answer.
    if (name === 'phone') await page.locator('.drawer-bar').click();
    const option = page.locator('.task-top').getByRole('button', { name: '12 months' });
    if (name === 'computer') {
      const inView = await page.evaluate(() => {
        const top = document.querySelector('.task-top').getBoundingClientRect();
        return [...document.querySelectorAll('.task-top .answer.q .btn')].every((b) => b.getBoundingClientRect().bottom <= top.bottom);
      });
      assert.ok(inView, 'every answer button is in view');
    }
    // The app ignores a tap on a card that has just appeared or moved (a busy host draws late), so a
    // person taps again. Only this question has a "12 months" button, so a repeat can answer nothing else.
    await until(async () => {
      if (getTask(ctx.db, ref).needs === 'Send the agreement?') return true;
      await option.click({ timeout: 1000 }).catch(() => {});
      await page.waitForTimeout(400);
      return getTask(ctx.db, ref).needs === 'Send the agreement?';
    }, 30_000);
    assert.equal(ctx.db.prepare('SELECT answer FROM questions q JOIN question_sets s ON s.id = q.set_id JOIN tasks t ON t.id = s.task_id WHERE t.ref = ? AND q.n = 1').get(ref).answer, '12 months');
    // The next question came up after those words: its panel is as always.
    await page.locator('.decide-box:not([data-aside])', { hasText: 'Send the agreement?' }).waitFor();
    await c.close();
  }
});
