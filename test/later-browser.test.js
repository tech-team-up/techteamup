/* global document, innerWidth */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';
import { holdAskAgain, until } from './helpers.js';

for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
  test(`Send later real UI: schedule/edit/cancel/restart/deliver/send-now (${label}, non-UK browser)`, { timeout: 120000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'later-ui-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const shots = process.env.SHOTS_DIR ? path.join(process.env.SHOTS_DIR, label) : '';
    if (shots) fs.mkdirSync(shots, { recursive: true });
    const runs = [];
    const stub = http.createServer(async (req, res) => {
      let raw = ''; for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const reply = (data) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const url = new URL(req.url, 'http://test');
      if (req.method === 'POST' && url.pathname === '/api/sessions') return reply({ session: { id: body.id || 'api_test' } });
      if (url.pathname.endsWith('/messages')) return reply({ data: [] });
      if (url.pathname.startsWith('/api/sessions/')) return reply({ session: {} });
      if (req.method === 'POST' && url.pathname === '/v1/runs') {
        runs.push({ id: `run_${runs.length}`, input: String(body.input) });
        return reply({ run_id: runs.at(-1).id });
      }
      if (url.pathname.startsWith('/v1/runs/')) return reply({ status: 'completed', output: 'Scheduled request received.' });
      reply({});
    }).listen(0, '127.0.0.1');
    await once(stub, 'listening');
    t.after(() => { stub.closeAllConnections(); stub.close(); });
    let child, port = 0;
    const dbPath = path.join(dir, 'app.db');
    const launch = async () => {
      child = fork(new URL('./fixtures/later-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: String(port), TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      port = (await once(child, 'message'))[0].port;
    };
    const kill = async () => { const c = child; child = null; c.kill('SIGKILL'); await once(c, 'exit'); };
    t.after(async () => { if (child) await kill(); });
    await launch();
    const db = new Database(dbPath);
    t.after(() => db.close());
    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, timezoneId: 'America/New_York', ...(label === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await holdAskAgain(page);
    await page.goto(`http://127.0.0.1:${port}`);
    const postResponse = (suffix) => page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(suffix));
    const schedule = async (text, form = 'form.ask') => {
      await page.fill(`${form} > textarea`, text);
      await page.click(`${form} .later-btn`);
      const response = postResponse('/later');
      await page.click(`${form} [data-at="hour"]`);
      return (await (await response).json()).item;
    };
    const item = await schedule('UI scheduled ask');
    assert.equal(runs.length, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM tasks').get().n, 0);
    let card = page.locator('.ask-msg').filter({ hasText: 'UI scheduled ask' });
    await card.locator('[data-lact="edit"]').waitFor();
    await card.locator('[data-lact="edit"]').click();
    card = page.locator('.ask-msg.is-ledit');
    await card.locator('textarea').fill('UI edited ask');
    const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    await card.locator('input').fill(`${date}T09:00`);
    let response = postResponse(`/later/${item.id}/edit`);
    await card.locator('[data-led="save"]').click();
    assert.equal((await response).status(), 200);
    const scheduled = db.prepare('SELECT * FROM later WHERE id=?').get(item.id);
    assert.equal(scheduled.text, 'UI edited ask');
    const formatted = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(scheduled.due_at));
    assert.equal(formatted, '09:00');
    await kill(); await launch(); await page.reload();
    card = page.locator('.ask-msg').filter({ hasText: 'UI edited ask' });
    await card.locator('[data-lact="cancel"]').waitFor();
    if (shots) await page.screenshot({ path: path.join(shots, 'held-after-restart.png') });
    // Cancel another one, leaving this one to fire automatically.
    const other = await schedule('UI cancelled ask');
    const cancel = page.locator('.ask-msg').filter({ hasText: 'UI cancelled ask' }).locator('[data-lact="cancel"]');
    await cancel.click();
    // The cards are redrawn between the two taps (another one is held on another device): it still asks.
    const elsewhere = (body) => fetch(`http://127.0.0.1:${port}/later`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ files: [], at: 'hour', ...body }) }).then((r) => r.json());
    const third = (await elsewhere({ kind: 'ask', text: 'Held on another device' })).item;
    await page.evaluate(() => document.dispatchEvent(new Event('later-changed')));
    await page.locator('.ask-msg').filter({ hasText: 'Held on another device' }).waitFor();
    assert.match(await cancel.innerText(), /Tap again/, 'still asked after the cards are redrawn');
    assert.equal(db.prepare('SELECT status FROM later WHERE id=?').get(other.id).status, 'pending', 'one tap cancels nothing');
    response = postResponse(`/later/${other.id}/cancel`); await cancel.click(); await response;
    db.prepare('DELETE FROM later WHERE id=?').run(third.id);
    assert.equal(db.prepare('SELECT status FROM later WHERE id=?').get(other.id).status, 'cancelled');
    // Deterministic time travel of the persisted due time, then a real restart starts the timer.
    await kill();
    db.prepare('UPDATE later SET due_at=? WHERE id=?').run(Date.now() - 1, item.id);
    await launch(); await page.reload();
    await until(() => runs.some((r) => r.input === 'UI edited ask'), 10000);
    await page.locator('.ask-msg.is-task').filter({ hasText: 'UI edited ask' }).locator('.ask-open').waitFor();
    assert.equal(runs.filter((r) => r.input === 'UI edited ask').length, 1);
    assert.equal(runs.filter((r) => r.input === 'UI cancelled ask').length, 0);
    // Ordinary Send is still one click, with no popup/date required.
    await page.fill('form.ask > textarea', 'Immediate ask');
    await page.click('form.ask .send');
    await until(() => runs.some((r) => r.input === 'Immediate ask'), 5000);
    // The same option belongs beside the task's normal composer, not in the question-answer box.
    const mcp = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { brand: 'SYS', title: 'Scheduling UI test', brief: 'No work', start: false } } }) }).then((r) => r.json());
    const ref = JSON.parse(mcp.result.content[0].text).ref;
    await page.goto(`http://127.0.0.1:${port}/t/${ref}`);
    const taskHeld = await schedule('UI task message', 'form.composer');
    const li = page.locator(`[data-lid="${taskHeld.id}"]`);
    await li.locator('[data-lact="edit"]').click();
    await li.locator('textarea').fill('UI task message changed ' + 'Long message preview. '.repeat(30));
    response = postResponse(`/later/${taskHeld.id}/edit`);
    await li.locator('[data-led="save"]').click(); await response;
    await page.reload();
    await li.locator('[data-lact="now"]').waitFor();
    assert.equal(await li.locator('.later-words').evaluate((el) => el.clientHeight < el.scrollHeight), true);
    assert.match(await li.getAttribute('data-words'), /Long message preview/);
    if (shots) {
      await page.click('form.composer .later-btn');
      await page.screenshot({ path: path.join(shots, 'task-control.png') });
      await page.click('form.composer .later-btn');
    }
    // A held message on the task keeps asking through a live change too.
    const spare = await schedule('UI spare message', 'form.composer');
    const spareCancel = page.locator(`[data-lid="${spare.id}"] [data-lact="cancel"]`);
    await spareCancel.click();
    await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'task_update', arguments: { ref, summary: 'Changed between the two taps' } } }) }).then((r) => r.json());
    await page.waitForFunction(() => document.body.innerText.includes('Changed between the two taps'));
    assert.match(await spareCancel.innerText(), /Tap again/, 'still asked after a live change');
    assert.equal(await li.locator('[data-lact="cancel"]').innerText(), 'Cancel');
    response = postResponse(`/later/${spare.id}/cancel`); await spareCancel.click(); await response;
    assert.equal(db.prepare('SELECT status FROM later WHERE id=?').get(spare.id).status, 'cancelled');
    response = postResponse(`/later/${taskHeld.id}/now`);
    await li.locator('[data-lact="now"]').click(); await response;
    await until(() => runs.some((r) => r.input.includes('UI task message changed')), 5000);
    assert.equal(db.prepare('SELECT status FROM later WHERE id=?').get(taskHeld.id).status, 'sent');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
  });
}
