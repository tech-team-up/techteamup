/* global document, window, getComputedStyle */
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
import { until, WAIT } from './helpers.js';

// In the real page and server, on a computer and a phone-sized screen: queued tasks show
// their priority and up / down arrows; a move changes the order on screen and which task starts
// next when the slot frees. The stand-in Hermes keeps each run going until told to end it.

for (const [label, viewport] of [['computer', { width: 1280, height: 900 }], ['phone', { width: 412, height: 915 }]]) {
  test(`moving queued tasks in the browser (${label})`, { timeout: 120000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const shots = process.env.SHOTS_DIR ? path.join(process.env.SHOTS_DIR, label) : '';
    if (shots) fs.mkdirSync(shots, { recursive: true });
    const runs = [];
    const ended = new Set();
    const stub = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const url = new URL(req.url, 'http://x');
      if (req.method === 'POST' && url.pathname === '/api/sessions') return reply(201, { session: { id: body.id || 'api_1' } });
      if (url.pathname.endsWith('/messages')) return reply(200, { data: [] });
      if (url.pathname.startsWith('/api/sessions/')) return reply(200, { session: {} });
      if (req.method === 'POST' && url.pathname === '/v1/runs') {
        const run = { id: `run-${runs.length + 1}`, input: String(body.input) };
        runs.push(run);
        return reply(200, { run_id: run.id });
      }
      const st = url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
      if (st) return reply(200, { status: ended.has(st[1]) ? 'completed' : 'running' });
      return reply(404, {});
    }).listen(0, '127.0.0.1');
    await once(stub, 'listening');
    t.after(() => { stub.closeAllConnections(); stub.close(); });

    const dbPath = path.join(dir, 'app.db');
    const child = fork(new URL('./fixtures/line-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => child.kill('SIGKILL'));
    const appPort = (await once(child, 'message'))[0].port;
    const db = new Database(dbPath);
    t.after(() => db.close());
    const tool = (name, args) => fetch(`http://127.0.0.1:${appPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }).then((r) => r.json()).then((j) => JSON.parse(j.result.content[0].text));

    // One slot: the first task takes it, the other three wait in line (high, normal, low).
    const first = (await tool('task_create', { brand: 'SYS', title: 'Running task', brief: 'brief-running' })).ref;
    await until(() => runs.length === 1, 10000);
    const refs = {};
    for (const [name, priority] of [['Urgent fix', 'high'], ['Normal job', 'normal'], ['Low tidy-up', 'low']]) {
      refs[name] = (await tool('task_create', { brand: 'SYS', title: name, brief: `brief-${name}`, priority })).ref;
    }
    await until(() => db.prepare('SELECT COUNT(*) n FROM tasks WHERE slot_wait_since IS NOT NULL').get().n === 3, 10000);

    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(`http://127.0.0.1:${appPort}/?tab=working`);
    const waitOrder = (want) => page.waitForFunction((w) => [...document.querySelectorAll('#panel-working .line-rows .lrow a[data-task] .row-title')].map((e) => e.innerText.trim()).join() === w, want, { timeout: 8000 });
    const lineOrder = () => page.$$eval('#panel-working .line-rows .lrow a[data-task]', (els) => els.map((e) => e.querySelector('.row-title').innerText.trim()));
    await page.waitForFunction(() => document.querySelectorAll('#panel-working .line-rows .lrow').length === 3);
    assert.deepEqual(await lineOrder(), ['Urgent fix', 'Normal job', 'Low tidy-up']);

    // Priority badges on the rows, coloured by level; the rows themselves are not coloured.
    const badges = await page.$$eval('#panel-working .prio-b', (els) => els.map((e) => [e.innerText.trim(), getComputedStyle(e).backgroundColor]));
    assert.deepEqual(badges.map((b) => b[0]).sort(), ['High', 'Low', 'Normal', 'Normal']);
    assert.equal(new Set(badges.map((b) => b[1])).size, 3, 'three levels, three colours');
    const rowBg = await page.$$eval('#panel-working .line-rows .lrow', (els) => els.map((e) => getComputedStyle(e).backgroundColor));
    assert.equal(new Set(rowBg).size, 1, 'queued rows share one background whatever their priority');
    // Arrows: the first can't go up, the last can't go down; each is a decent tap size.
    assert.equal(await page.locator('#panel-working .lrow').nth(0).locator('.mv[value="up"]').isDisabled(), true);
    assert.equal(await page.locator('#panel-working .lrow').nth(2).locator('.mv[value="down"]').isDisabled(), true);
    const box = await page.locator('#panel-working .lrow').nth(1).locator('.mv[value="up"]').boundingBox();
    assert.ok(box.width >= 36 && box.height >= 30, JSON.stringify(box));
    // Nothing spills off the side on the phone.
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'no sideways scroll');
    if (shots) await page.screenshot({ path: path.join(shots, '1-line.png') });

    // A row state covers the whole queued row, never just its controls. The task open in
    // the pane (on a computer, a click opens it there) tints the row and its controls as one; the
    // other rows keep the plain queued background.
    if (label === 'computer') await page.locator('#panel-working .lrow').nth(0).locator('a[data-task]').click();
    else await page.evaluate(() => document.querySelector('#panel-working .lrow a[data-task]').classList.add('sel'));
    await page.waitForFunction(() => document.querySelector('#panel-working .lrow a[data-task]')?.classList.contains('sel'));
    const paint = () => page.$$eval('#panel-working .line-rows .lrow', (els) => els.map((e) => {
      const a = e.querySelector('a[data-task]');
      const c = e.querySelector('.line-ctl');
      const box = (el) => el.getBoundingClientRect();
      // What actually shows behind the task text and behind the controls, read from the page.
      const under = (el) => { let n = el; while (n && n !== document.body) { const bg = getComputedStyle(n).backgroundColor; if (bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') return bg; n = n.parentElement; } return ''; };
      const at = (x, y) => under(document.elementFromPoint(x, y));
      const ba = box(a), bc = box(c);
      return { task: at(ba.left + 6, ba.top + 6), ctl: at(bc.left + 2, bc.top + 2) };
    }));
    let seen = await paint();
    assert.equal(seen[0].task, seen[0].ctl, `the open task's row is one colour across: ${JSON.stringify(seen[0])}`);
    assert.notEqual(seen[0].task, seen[1].task, 'the open task stands out from the others');
    for (const r of seen.slice(1)) assert.equal(r.task, r.ctl, `a closed queued row is one colour across: ${JSON.stringify(r)}`);
    if (shots) await page.screenshot({ path: path.join(shots, '1b-open-row.png') });
    if (label === 'computer') {
      // Hover on another row lights that whole row too.
      await page.locator('#panel-working .lrow').nth(1).locator('.row-title').hover();
      seen = await paint();
      assert.equal(seen[1].task, seen[1].ctl, `a hovered queued row is one colour across: ${JSON.stringify(seen[1])}`);
      await page.mouse.move(0, 0);
      await page.goto(`http://127.0.0.1:${appPort}/?tab=working`);
      await page.waitForFunction(() => document.querySelectorAll('#panel-working .line-rows .lrow').length === 3);
    } else {
      await page.evaluate(() => document.querySelector('#panel-working .lrow a[data-task]').classList.remove('sel'));
    }

    // Move the low task up twice: past Normal (it becomes Normal), then past High (it becomes High).
    await page.locator('#panel-working .lrow').nth(2).locator('.mv[value="up"]').click();
    await waitOrder('Urgent fix,Low tidy-up,Normal job');
    assert.equal(db.prepare('SELECT priority FROM tasks WHERE ref = ?').get(refs['Low tidy-up']).priority, 'normal');
    await page.locator('#panel-working .lrow').nth(1).locator('.mv[value="up"]').click();
    await waitOrder('Low tidy-up,Urgent fix,Normal job');
    assert.equal(db.prepare('SELECT priority FROM tasks WHERE ref = ?').get(refs['Low tidy-up']).priority, 'high');
    await page.waitForFunction(() => /1/.test(document.querySelector('#panel-working .line-rows .lrow .line-pos')?.innerText || '') && /High/.test(document.querySelector('#panel-working .line-rows .lrow .prio-b')?.innerText || ''));
    if (shots) await page.screenshot({ path: path.join(shots, '2-moved.png') });

    // A reload keeps the order.
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll('#panel-working .line-rows .lrow').length === 3);
    assert.deepEqual(await lineOrder(), ['Low tidy-up', 'Urgent fix', 'Normal job']);

    // The slot frees: the task moved to the top is the one that starts.
    await tool('task_update', { ref: first, status: 'waiting', ...WAIT(), summary: 'Waiting on someone', check_at: new Date(Date.now() + 86400000).toISOString() });
    ended.add('run-1');
    await until(() => runs.length >= 2, 15000);
    assert.match(runs[1].input, /brief-Low tidy-up/);

    // The task page's priority buttons: the chosen one carries its colour.
    await page.goto(`http://127.0.0.1:${appPort}/t/${refs['Normal job']}`);
    await page.waitForSelector('.prio .seg.on');
    const on = await page.$eval('.prio .seg.on', (e) => [e.innerText.trim(), getComputedStyle(e).backgroundColor]);
    const off = await page.$eval('.prio .seg.p-high', (e) => getComputedStyle(e).backgroundColor);
    assert.equal(on[0], 'Normal');
    assert.notEqual(on[1], off);
    if (shots) await page.screenshot({ path: path.join(shots, '3-task-priority.png') });
    assert.deepEqual(pageErrors, []);
  });
}
