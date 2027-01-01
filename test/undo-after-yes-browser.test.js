import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { answerSender, createHeldYes } from '../src/heldyes.js';
import { quiet, setup, tapSettled, tick, until } from './helpers.js';

// A yes in a real browser: its line names the task and has its own Undo, a second yes leaves the first one's
// where it is, and what goes doesn't depend on the page (src/heldyes.js).
const JOBS = [['Proof for Taylor', 'Email Taylor'], ['Quote for Morgan', 'Email Morgan']];

async function start(t, opts = {}) {
  const { db, tasks, adapter } = setup();
  const refs = [];
  for (const [title, action] of JOBS) {
    const { ref } = await tasks.create({ brand: 'Harbour Coffee', title, brief: 'b', start: false });
    tasks.update(ref, { status: 'needs_you', needs: 'OK this email?', summary: 's', action, context: 'c' });
    refs.push(ref);
  }
  // Long enough that a busy host can't run it out: each test says when the time is up.
  const held = createHeldYes({ db, waitMs: 60_000, log: quiet, send: { answer: answerSender({ db, tasks }) }, onChange: (r) => tasks.changed(r.task_id) });
  tasks.heldYesBy(held);
  const app = createApp({ db, tasks, heldYes: held, adapter, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    held.stop();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', ...opts })).newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = (i) => `form.answer[action="/t/${refs[i]}/message"] button[value^="Go ahead"]`;
  const line = (i) => page.locator('.mi-toast', { hasText: JOBS[i][0] });
  const undo = (i) => line(i).getByRole('button', { name: 'Undo' });
  const over = (i) => held.first(`t${getTask(db, refs[i]).id}`);
  const sent = (i) => adapter.runs.filter((r) => r.input.includes(JOBS[i][1])).length;
  return { db, page, base, refs, go, line, undo, over, sent };
}

for (const [off, on] of [[0, 1], [1, 0]]) test(`two cards said yes to: Undo on the ${off ? 'second' : 'first'} stops that one, and the other goes`, { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.page.goto(`${x.base}/?tab=needs_you`);
  for (const i of [0, 1]) {
    await tapSettled(x.page, x.go(i));
    await x.undo(i).waitFor();
  }
  assert.equal(await x.page.locator('.mi-toast').count(), 2, 'both are on screen, each with its title');
  assert.match(await x.line(0).innerText(), /^Approved\s+Proof for Taylor\s+Undo$/);
  for (const i of [0, 1]) assert.equal(await x.page.locator(x.go(i)).filter({ visible: true }).count(), 0, 'answered, so off the list');
  await x.page.waitForTimeout(700); // long enough on screen for a press to count
  await x.undo(off).click();
  await x.line(off).getByText('Undone. Nothing was sent.').waitFor();
  assert.equal(await x.undo(on).count(), 1, 'the other one keeps its Undo');
  await x.page.locator(x.go(off)).first().waitFor();
  for (const i of [0, 1]) await x.over(i);
  await until(() => x.sent(on) === 1);
  await tick(100);
  assert.equal(x.sent(off), 0);
  assert.equal(getTask(x.db, x.refs[on]).status, 'working');
});

test('on the task page, on a phone: the line stands clear of the message box, too late says so, and leaving changes nothing', { timeout: 120_000 }, async (t) => {
  const x = await start(t, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await x.page.goto(`${x.base}/t/${x.refs[0]}`);
  await tapSettled(x.page, x.go(0));
  await x.undo(0).waitFor();
  await x.page.locator('[data-held-yes]').first().waitFor();
  assert.equal(await x.page.locator('[data-part="outbox"] li').count(), 0);
  const [b, box] = [await x.undo(0).boundingBox(), await x.page.locator('form.composer').boundingBox()];
  assert.ok(b.y + b.height <= box.y && b.x + b.width <= 390 && b.height >= 40, JSON.stringify([b, box]));
  await x.over(0);
  await until(() => x.sent(0) === 1);
  await x.page.waitForTimeout(700);
  await x.undo(0).tap();
  await x.line(0).getByText('Too late to undo. It has already started.').waitFor();
  assert.equal(x.sent(0), 1);
  await x.page.goto(`${x.base}/t/${x.refs[1]}`);
  await tapSettled(x.page, x.go(1));
  await x.undo(1).waitFor();
  await x.page.close();
  await x.over(1);
  await until(() => x.sent(1) === 1);
});

test('a yes whose line is swiped away in its seconds of Undo still goes', { timeout: 120_000 }, async (t) => {
  const x = await start(t);
  await x.page.goto(`${x.base}/?tab=needs_you`);
  await tapSettled(x.page, x.go(0));
  await x.undo(0).waitFor();
  const at = await x.line(0).boundingBox();
  await x.page.mouse.move(at.x + 40, at.y + at.height / 2);
  await x.page.mouse.down();
  await x.page.mouse.move(at.x + 200, at.y + at.height / 2, { steps: 8 });
  await x.page.mouse.up();
  await x.line(0).waitFor({ state: 'detached' });
  assert.equal(x.sent(0), 0);
  await x.over(0);
  await until(() => x.sent(0) === 1);
});
