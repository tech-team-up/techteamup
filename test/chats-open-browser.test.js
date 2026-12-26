/* global document, window, location */
// Chats in a real browser on a computer: moving between chats swaps the chat alone, and one opened while
// the agent is busy fills in by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { projectSet } from '../src/projects.js';
import { pageReady, quiet, setup } from './helpers.js';

const said = (text) => [
  { role: 'user', content: 'What did it cost?', timestamp: Date.now() / 1000 - 60 },
  { role: 'assistant', content: text, timestamp: Date.now() / 1000 - 50 },
];

test('moving between chats keeps the page, and Back, a refresh and a slow agent all come out right', { timeout: 120_000 }, async (t) => {
  const ctx = setup();
  const { db, tasks, adapter } = ctx;
  const slow = new Set();
  let free = () => {};
  const gate = new Promise((r) => (free = r));
  const messages = adapter.messages;
  adapter.messages = async (sid, ...a) => {
    if (slow.has(sid)) await gate;
    return messages(sid, ...a);
  };
  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    free();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const group = await tasks.ensureChat(null);
  adapter.messagesBySession[group.session_id] = said('The group answer');
  for (const [name, text] of [['Spring Shoot', 'The shoot answer'], ['Autumn Fair', 'The fair answer']]) {
    projectSet(db, { name, brand: 'HC', ongoing: true });
    const c = await tasks.ensureChat(db.prepare('SELECT * FROM projects WHERE name = ?').get(name));
    db.prepare('UPDATE tasks SET created_at = 1000, updated_at = 2000 WHERE id = ?').run(c.id);
    adapter.messagesBySession[c.session_id] = said(text);
    if (name === 'Autumn Fair') slow.add(c.session_id);
  }

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const failed = [];
  page.on('pageerror', (e) => failed.push(e.message));
  await page.goto(`${base}/chats`);
  await pageReady(page);
  await page.evaluate(() => {
    window.samePage = true;
  });
  const row = (key) => `.chats-list a.chat-row[data-chat="${key}"]`;
  const at = () => page.evaluate(() => ({ same: !!window.samePage, path: location.pathname, sel: [...document.querySelectorAll('.chat-row.sel')].map((a) => a.dataset.chat), roots: document.querySelectorAll('[data-task-root]').length }));

  await page.click(row('group'));
  await page.waitForSelector('#detail .thread:has-text("The group answer")');
  assert.deepEqual(await at(), { same: true, path: '/chats/group', sel: ['group'], roots: 1 });
  await page.click(row('p/spring-shoot'));
  await page.waitForSelector('#detail .thread:has-text("The shoot answer")');
  assert.deepEqual(await at(), { same: true, path: '/chats/p/spring-shoot', sel: ['p/spring-shoot'], roots: 1 });
  assert.match(await page.title(), /Spring Shoot/);
  // Opening it moves it up the list. The mark goes with the chat, never left on the row now in its old place.
  await page.waitForFunction(() => document.querySelector('.chats-list .chat-sub').dataset.chat === 'p/spring-shoot');
  assert.deepEqual((await at()).sel, ['p/spring-shoot']);
  // What is typed goes to the chat on screen.
  const ref = await page.getAttribute('#detail [data-task-root]', 'data-ref');
  assert.equal(await page.getAttribute('#detail form.composer', 'action'), `/t/${ref}/message`);

  // The agent is busy with the next one: the chat opens, says so, and the words come by themselves.
  await page.click(row('p/autumn-fair'));
  await page.waitForSelector('#detail .thread-wait', { state: 'visible' });
  assert.equal(await page.isVisible('#detail .chat-empty'), false, 'never "Nothing said here yet" before it is known');
  assert.deepEqual((await at()).sel, ['p/autumn-fair']);
  free();
  await page.waitForSelector('#detail .thread:has-text("The fair answer")');
  assert.equal(await page.isVisible('#detail .thread-wait'), false);

  // The list drawn again keeps the right chat marked.
  tasks.broadcast('task');
  await page.waitForTimeout(1500);
  assert.deepEqual((await at()).sel, ['p/autumn-fair']);

  await page.goBack();
  await page.waitForSelector('#detail .thread:has-text("The shoot answer")');
  assert.deepEqual(await at(), { same: true, path: '/chats/p/spring-shoot', sel: ['p/spring-shoot'], roots: 1 });
  // Picked quickly one after another: the last one wins.
  await page.evaluate(() => {
    for (const k of ['p/autumn-fair', 'group']) document.querySelector(`.chat-row[data-chat="${k}"]`).click();
  });
  await page.waitForSelector('#detail .thread:has-text("The group answer")');
  await page.waitForTimeout(500);
  assert.deepEqual(await at(), { same: true, path: '/chats/group', sel: ['group'], roots: 1 });
  await page.reload();
  await page.waitForSelector('#detail .thread:has-text("The group answer")');
  assert.deepEqual(failed, []);
});
