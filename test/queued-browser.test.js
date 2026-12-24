/* global document */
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
import { holdAskAgain, lapse, until } from './helpers.js';

// Edit, Cancel and Send now on queued messages, through the real page and server, on a
// computer and on a phone-sized screen. The stand-in Hermes keeps a run going until told to end it.
const MARK = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]';

for (const [label, viewport] of [['computer', { width: 1280, height: 900 }], ['phone', { width: 412, height: 915 }]]) {
  test(`queued message controls in the browser (${label})`, { timeout: 240000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queued-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const shots = process.env.SHOTS_DIR ? path.join(process.env.SHOTS_DIR, label) : '';
    if (shots) fs.mkdirSync(shots, { recursive: true });
    const runs = []; // { id, input }
    const ended = new Set();
    const steers = [];
    // Words pushed into a run reach its session only once the run reads them, after its current step.
    const unread = [];
    const read = () => {
      for (const text of unread.splice(0)) session.push({ role: 'user', content: `${MARK}\n${text}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: Date.now() / 1000 });
    };
    const session = []; // the session's messages
    const stub = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const body = raw ? JSON.parse(raw) : {};
      const reply = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      const url = new URL(req.url, 'http://x');
      if (req.method === 'POST' && url.pathname === '/api/sessions') return reply(201, { session: { id: body.id || 'api_1' } });
      if (url.pathname.endsWith('/messages')) return reply(200, { data: url.searchParams.get('order') === 'latest' ? [...session].reverse() : session });
      if (url.pathname.startsWith('/api/sessions/')) return reply(200, { session: {} });
      if (req.method === 'POST' && url.pathname === '/v1/runs') {
        const run = { id: `run-${runs.length + 1}`, input: String(body.input) };
        runs.push(run);
        session.push({ role: 'user', content: run.input, timestamp: Date.now() / 1000 });
        return reply(200, { run_id: run.id });
      }
      const steer = url.pathname.match(/^\/v1\/runs\/([^/]+)\/steer$/);
      if (steer) {
        if (ended.has(steer[1])) return reply(409, { error: { message: 'not accepting steer' } });
        steers.push({ run: steer[1], text: body.input });
        unread.push(body.input);
        return reply(200, { accepted: true });
      }
      const st = url.pathname.match(/^\/v1\/runs\/([^/]+)$/);
      if (st) return reply(200, { status: ended.has(st[1]) ? 'completed' : 'running' });
      return reply(404, {});
    }).listen(0, '127.0.0.1');
    await once(stub, 'listening');
    t.after(() => { stub.closeAllConnections(); stub.close(); });
    // The run going now (the app may start its own nudge after a run that left the task Working).
    const current = () => runs.filter((r) => !ended.has(r.id)).at(-1)?.id;
    const sent = (text) => runs.filter((r) => r.input.includes(text)).length;
    const end = (id) => {
      read();
      session.push({ role: 'assistant', content: `Done with ${id}.`, timestamp: Date.now() / 1000 });
      ended.add(id);
    };

    const dbPath = path.join(dir, 'app.db');
    const child = fork(new URL('./fixtures/ask-outage-app.js', import.meta.url), [], { env: { ...process.env, TEST_DB: dbPath, TEST_PORT: '0', TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => child.kill('SIGKILL'));
    const appPort = (await once(child, 'message'))[0].port;
    const db = new Database(dbPath);
    t.after(() => db.close());
    const mcp = await fetch(`http://127.0.0.1:${appPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'task_create', arguments: { brand: 'SYS', title: 'Queue test', brief: 'Check the inbox.' } } }),
    }).then((r) => r.json());
    const ref = JSON.parse(mcp.result.content[0].text).ref;
    await until(() => runs.length === 1, 10000);

    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await holdAskAgain(page);
    await page.goto(`http://127.0.0.1:${appPort}/t/${ref}`);
    const say = async (text) => {
      await page.fill('form.composer textarea', text);
      await page.click('form.composer .send');
    };
    const queued = () => db.prepare('SELECT * FROM queued ORDER BY id').all();
    // A change made by the assistant (a task_update), waited for until the page shows it.
    let mcpId = 100;
    const change = async (args, shows) => {
      const refreshed = page.waitForResponse((r) => r.url().includes('/partial'), { timeout: 15000 });
      await fetch(`http://127.0.0.1:${appPort}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer test' },
        body: JSON.stringify({ jsonrpc: '2.0', id: mcpId++, method: 'tools/call', params: { name: 'task_update', arguments: { ref, ...args } } }),
      }).then((r) => r.json());
      await refreshed;
      if (shows) await page.waitForFunction((w) => (document.body.innerText || '').includes(w), shows, { timeout: 15000 });
      await page.waitForTimeout(800);
    };
    // The box keeps focus, caret and words through live changes while the owner types in it.
    const typingKept = async (sel, words, at, label) => {
      await page.$eval(sel, (ta, a) => { ta.focus(); ta.setSelectionRange(a, a); }, at);
      for (const [i, summary] of [`${label}: first change`, `${label}: second change`].entries()) {
        await change({ summary }, label === 'Answer box' ? '' : summary);
        const st = await page.$eval(sel, (ta) => ({ focused: document.activeElement === ta, at: ta.selectionStart, end: ta.selectionEnd, value: ta.value }));
        assert.deepEqual(st, { focused: true, at, end: at, value: words }, `${label}, after live change ${i + 1}`);
      }
    };
    const bubbles = () => page.$$eval('[data-part="queue"] li', (els) => els.map((e) => ({ id: e.dataset.qid, cls: e.className, text: e.innerText })));

    // 1. Two messages queue while the run goes; each bubble has Edit, Cancel and Send now.
    await say('I meant the inbox');
    await say('Also check the spam folder');
    await page.waitForFunction(() => document.querySelectorAll('[data-part="queue"] li[data-qid]').length === 2);
    let b = await bubbles();
    assert.ok(b.every((x) => /Edit/.test(x.text) && /Cancel/.test(x.text) && /Send now/.test(x.text)), JSON.stringify(b));
    if (shots) await page.screenshot({ path: path.join(shots, '1-queued-with-controls.png') });

    // 2. Edit the first: the editor opens in place with its words; Save changes what will be sent.
    await page.click('[data-part="queue"] li:nth-child(1) [data-qact="edit"]');
    await page.waitForSelector('[data-part="queue"] li.editing textarea');
    assert.equal(await page.inputValue('[data-part="queue"] li.editing textarea'), 'I meant the inbox');
    await page.fill('[data-part="queue"] li.editing textarea', 'I meant just in the contact@ inbox that Priya uses.');
    // Live changes while the owner types keep the editor focused, its caret where it was and its words.
    await page.waitForTimeout(1500);
    await typingKept('[data-part="queue"] li.editing textarea', 'I meant just in the contact@ inbox that Priya uses.', 7, 'Queued edit');
    if (shots) await page.screenshot({ path: path.join(shots, '2-editing.png') });
    await page.click('[data-part="queue"] li.editing [data-qed="save"]');
    await until(() => queued()[0]?.text === 'I meant just in the contact@ inbox that Priya uses.', 5000);
    await page.waitForFunction(() => /contact@ inbox/.test(document.querySelector('[data-part="queue"] li:nth-child(1)')?.innerText || '') && !document.querySelector('[data-part="queue"] li.editing'));

    // 3. Cancel the second: a first tap asks, a second removes it for good.
    const cancelOf = (id) => page.locator(`[data-part="queue"] li[data-qid="${id}"] [data-qact="cancel"]`);
    const second = queued()[1].id;
    await cancelOf(second).click();
    assert.match(await cancelOf(second).innerText(), /Tap again/);
    assert.equal(queued().length, 2, 'one tap cancels nothing');
    // Left alone, it goes back to Cancel, and the next tap only asks again.
    await lapse(page);
    assert.equal(await cancelOf(second).innerText(), 'Cancel');
    await cancelOf(second).click();
    // The queue is redrawn between the two taps (a live change): it still asks, and only on that message.
    await change({ summary: 'Changed between the two taps' }, 'Changed between the two taps');
    assert.match(await cancelOf(second).innerText(), /Tap again/, 'still asked after a live change');
    assert.equal(await cancelOf(queued()[0].id).innerText(), 'Cancel');
    // The same with another message open in its editor, when the rest of the queue is built anew.
    await page.click('[data-part="queue"] li:nth-child(1) [data-qact="edit"]');
    await change({ summary: 'Changed beside an open editor' }, 'Changed beside an open editor');
    assert.match(await cancelOf(second).innerText(), /Tap again/, 'still asked beside an open editor');
    await page.click('[data-part="queue"] li.editing [data-qed="discard"]');
    await page.waitForFunction(() => !document.querySelector('[data-part="queue"] li.editing'));
    // Once its time is up it goes back, though the button was redrawn since the tap.
    await lapse(page);
    assert.equal(await cancelOf(second).innerText(), 'Cancel', 'the time limit still holds after a redraw');
    // A message that leaves the queue takes its asked state with it: the next one, now in its place, is not half cancelled.
    await say('Check the archive as well');
    await page.waitForFunction(() => document.querySelectorAll('[data-part="queue"] li[data-qid]').length === 3);
    const third = queued()[2].id;
    await cancelOf(second).click();
    await fetch(`http://127.0.0.1:${appPort}/t/${ref}/queued/${second}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' });
    await until(() => queued().length === 2, 5000);
    await change({ summary: 'Cancelled on another device' }, 'Cancelled on another device');
    await page.waitForFunction(() => document.querySelectorAll('[data-part="queue"] li[data-qid]').length === 2);
    assert.equal(await cancelOf(third).innerText(), 'Cancel', 'the next message is not asked for');
    // Nor is a message sent straight after a cancelled one: one tap on it only asks.
    await cancelOf(third).click();
    await cancelOf(third).click();
    await until(() => queued().length === 1, 5000);
    await say('Sent right after a cancelled one');
    await until(() => queued().length === 2, 5000);
    const fresh = queued()[1].id;
    await cancelOf(fresh).waitFor();
    assert.equal(await cancelOf(fresh).innerText(), 'Cancel', 'a new message starts unasked');
    await cancelOf(fresh).click();
    await change({ summary: 'Changed once more' }, 'Changed once more');
    assert.equal(queued().length, 2, 'one tap cancels nothing');
    await cancelOf(fresh).click();
    await until(() => queued().length === 1, 5000);
    await page.waitForFunction(() => document.querySelectorAll('[data-part="queue"] li[data-qid]').length === 1);

    // 4. A reload keeps the queue as it stands.
    await page.reload();
    b = await bubbles();
    assert.equal(b.length, 1);
    assert.match(b[0].text, /contact@ inbox/);
    // The message box does the same (nothing sent: it is emptied after).
    await page.fill('form.composer textarea', 'Half a thought about the');
    await typingKept('form.composer textarea', 'Half a thought about the', 12, 'Message box');
    await page.fill('form.composer textarea', '');

    // 5. Send now: straight into the going run; shown as sent, without controls.
    await page.click('[data-part="queue"] li:nth-child(1) [data-qact="now"]');
    await until(() => steers.length === 1, 5000);
    assert.deepEqual(steers[0], { run: 'run-1', text: 'I meant just in the contact@ inbox that Priya uses.' });
    await page.waitForFunction(() => /Sent now[\s\S]*\w+ reads it as soon as the current step finishes/.test(document.querySelector('[data-part="queue"] li')?.innerText || ''));
    assert.equal(await page.locator('[data-part="queue"] li [data-qact]').count(), 0);
    if (shots) await page.screenshot({ path: path.join(shots, '3-sent-now.png') });

    // 5b. The run reads it and answers first: the message leaves the queue for the
    // conversation, with the answer after it as a reply, while the run goes on.
    read();
    session.push({ role: 'assistant', content: 'Yes, only that inbox.', tool_calls: [{ id: 'ans1', function: { name: 'terminal', arguments: '{"command":"ls"}' } }], timestamp: Date.now() / 1000 });
    session.push({ role: 'tool', tool_call_id: 'ans1', tool_name: 'terminal', content: '{"output":"ok","exit_code":0}', timestamp: Date.now() / 1000 });
    await page.waitForFunction(() => !document.querySelector('[data-part="queue"] li'), null, { timeout: 20000 });
    await page.waitForFunction(() => {
      const owner = [...document.querySelectorAll('.task-flow li.t-owner')].find((li) => /contact@ inbox/.test(li.innerText));
      const reply = [...document.querySelectorAll('.task-flow li.t-assistant')].find((li) => /Yes, only that inbox/.test(li.innerText));
      return owner && reply && owner.compareDocumentPosition(reply) & 4; // DOCUMENT_POSITION_FOLLOWING
    }, null, { timeout: 20000 });
    // The message itself now says the run read it, and when.
    await page.waitForFunction(() => [...document.querySelectorAll('.task-flow li.t-owner')].some((li) => /contact@ inbox/.test(li.innerText) && /Sent now[\s\S]*read it at \d\d:\d\d/.test(li.innerText)), null, { timeout: 20000 });
    if (shots) await page.screenshot({ path: path.join(shots, '3b-read-and-answered.png') });

    // 6. The run ends: the message is in the conversation as the owner's, and not sent again.
    end('run-1');
    await until(() => queued().length === 0, 10000);
    await page.waitForFunction(() => !document.querySelector('[data-part="queue"] li') && /contact@ inbox/.test(document.querySelector('[data-part="thread"]')?.innerText || ''), null, { timeout: 15000 });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(sent('contact@ inbox'), 0, 'the sent-now words are never sent again as a run');
    const thread = await page.locator('[data-part="thread"]').innerText();
    assert.doesNotMatch(thread, /OUT-OF-BAND/);
    // ...and still says so from the stored conversation after the run, and after a reload.
    assert.match(thread, /Sent now[^\n]*read it at \d\d:\d\d\s*\n?I meant just in the contact@ inbox/);
    await page.reload();
    assert.match(await page.locator('[data-part="thread"]').innerText(), /Sent now[^\n]*read it at \d\d:\d\d/);

    // 7. Delivered while being edited: a new run is going, one message queues, the editor is open,
    // and the run ends so the message goes. The editor says so and offers the change as a new message.
    // Every run ended, including a nudge the app starts after run-1 a moment later: quiet for 1.5s.
    for (let calm = 0; calm < 3;) {
      for (let id = current(); id; id = current()) end(id);
      await new Promise((r) => setTimeout(r, 500));
      calm = !current() && !db.prepare("SELECT 1 FROM task_runs WHERE status = 'running'").get() ? calm + 1 : 0;
    }
    await say('Start on the next bit');
    await until(() => sent('Start on the next bit') === 1 && current(), 10000);
    const going = current();
    await say('Use the label too');
    await page.waitForFunction(() => document.querySelectorAll('[data-part="queue"] li[data-qid]').length === 1);
    await page.click('[data-part="queue"] li:nth-child(1) [data-qact="edit"]');
    await page.fill('[data-part="queue"] li.editing textarea', 'Use the Sample Co label too');
    end(going);
    await until(() => sent('Use the label too') === 1, 10000);
    assert.equal(runs.at(-1).input, 'Use the label too');
    await page.waitForFunction(() => /Too late to edit/.test(document.querySelector('[data-part="queue"] li.editing')?.innerText || ''), null, { timeout: 15000 });
    assert.equal(await page.inputValue('[data-part="queue"] li.editing textarea'), 'Use the Sample Co label too', 'the change is kept');
    if (shots) await page.screenshot({ path: path.join(shots, '4-delivered-while-editing.png') });
    await page.click('[data-part="queue"] li.editing [data-qed="save"]');
    await until(() => queued().some((q) => q.text === 'Use the Sample Co label too'), 10000);
    end(current());
    await until(() => sent('Use the Sample Co label too') === 1, 10000);
    assert.equal(sent('Use the label too'), 1, 'the original went once');
    // 8. A question's answer box sits in the header, which every change patches: it keeps the owner's typing too.
    await change({ status: 'needs_you', needs: 'Two quick questions', questions: [{ question: 'Which inbox?', context: 'The shared one or Priya\'s.', options: ['Shared', 'Priya'] }, { question: 'Label too?', context: 'The Sample Co label.', options: ['Yes', 'No'] }] }, 'Which inbox?');
    await page.waitForSelector('form.qreply textarea');
    await page.fill('form.qreply textarea', 'Priya, but only for the');
    await typingKept('form.qreply textarea', 'Priya, but only for the', 9, 'Answer box');
    assert.deepEqual(pageErrors, []);
  });
}
