/* global document */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { addAgent, saveAgentAccess } from '../src/people.js';
import * as T from '../src/teams.js';
import { pageReady, quiet, setup } from './helpers.js';

// A new workspace starts on the staff assistant when staff will see it and on the main one, which can be the
// owner's own, when only owners will. Both places that make one must follow the choice, in their own words.
const CHROME = '/usr/bin/google-chrome';
const PW = 'correct horse battery staple';
test('the assistant follows who will see a new workspace, on the card\'s page and in Admin settings', { timeout: 120000 }, async (t) => {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const ana = Number(await addPerson(db, { email: 'ana@example.test', name: 'Ana', role: 'member', password: PW }));
  const shop = ensureTag(db, 'Shop', 'brand').brand_id;
  T.switchOn(db);
  T.setSharing(db, true, 1);
  T.setPeople(db, shop, [ana], 1);
  T.saveTeam(db, shop, { share_down: 1 }, 1);
  const a = addAgent(db, { name: 'Staff assistant', kind: 'hermes' });
  saveAgentAccess(db, a.id, { limited: true, workspaces: [shop] });
  db.prepare("INSERT INTO connections (key, settings, updated_at) VALUES (?, '{}', 1)").run(`agent:${a.key}`);
  const made = ensureTag(db, 'Van hire', 'brand').brand_id;
  T.askWhoSees(db, made, 1);
  const app = createApp({ db, tasks, adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  // Cleaned up first: were Chrome not to start, an open server would keep this file, and the whole run, going.
  t.after(() => { tasks.stop(); server.closeAllConnections(); server.close(); });
  const browser = await chromium.launch({ executablePath: CHROME });
  t.after(() => browser.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await browser.newPage();
  await page.goto(`${base}/login`);
  await page.fill('input[name=email]', 'owner@example.test');
  await page.fill('input[type=password]', PW);
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login')), page.keyboard.press('Enter')]);
  const on = () => page.evaluate(() => document.querySelector('input[name=agent]:checked')?.value);
  const staff = String(a.id);
  const pick = (name, value) => page.check(`input[name=${name}][value="${value}"]`);

  await page.goto(`${base}/workspaces/${made}/who`);
  await pageReady(page);
  assert.equal(await on(), staff);
  await pick('who', 'owners');
  assert.equal(await on(), 'main');
  await pick('who', 'some');
  assert.equal(await on(), staff);

  const form = async () => { await page.goto(`${base}/admin/teams?team=new`); await pageReady(page); };
  await form();
  assert.equal(await on(), staff, 'open to everyone');
  await pick('entry', 'closed');
  assert.equal(await on(), 'main', 'closed with nobody in it: owners only');
  await page.selectOption('.tm-addp select', String(ana));
  assert.equal(await on(), staff, 'someone who is not an owner joins');
  await page.click('.tm-people [data-out]');
  assert.equal(await on(), 'main', 'and leaves');
  await page.selectOption('.tm-addp select', '1');
  assert.equal(await on(), 'main', 'an owner in it is still owners only');
  await page.selectOption('select[name=parent_id]', String(shop));
  assert.equal(await on(), staff, 'inside one whose people see what is in it');
  // Once a person picks, nothing changes it for them.
  await form();
  await pick('agent', 'main');
  await pick('entry', 'closed');
  await pick('entry', 'open');
  assert.equal(await on(), 'main');
  // Away: it can't be picked, and nothing is picked in its place unless only owners will see the workspace.
  db.prepare('UPDATE agents SET paused_at = 1 WHERE id = ?').run(a.id);
  await page.goto(`${base}/workspaces/${made}/who`);
  await pageReady(page);
  assert.equal(await on(), undefined);
  await pick('who', 'owners');
  assert.equal(await on(), 'main');
  await pick('who', 'all');
  assert.equal(await on(), undefined);
  assert.equal(await page.isDisabled(`input[name=agent][value="${staff}"]`), true);
});
