// A long task's page froze the app for over a second while it was built (6.6 MB of html, most of
// it every step's tool input and output, folded away where nobody had opened it). The page now
// carries a big step folded empty and reads it, or a call's whole input or result, only when it is
// opened; and the page is built in a few stretches with the event loop turning in between.
// Pinned by what the page holds and does, never by timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { readResult } from '../src/timeline.js';
import { quiet, setup } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, server, base: `http://127.0.0.1:${server.address().port}` };
}

// A history of n calls, each with a big input and a big output, plus one small call.
const OUT = (i) => `line of output ${i} `.repeat(400); // ~7 KB each
const IN = (i) => `content to write ${i} `.repeat(150); // ~3 KB each
function history(n) {
  const at = Date.now() / 1000 - 3600;
  const rows = [{ role: 'user', content: 'Task "Long one": b', timestamp: at }];
  for (let i = 0; i < n; i++) {
    rows.push({ role: 'assistant', content: '', tool_calls: [{ id: `call_${i}`, function: { name: 'write_file', arguments: JSON.stringify({ path: `/tmp/x/f${i}.txt`, content: IN(i) }) } }], timestamp: at + i * 2 });
    rows.push({ role: 'tool', tool_call_id: `call_${i}`, content: JSON.stringify({ output: OUT(i), exit_code: 0 }), timestamp: at + i * 2 + 1 });
    // Words between calls, so each call is a step of its own.
    rows.push({ role: 'assistant', content: `Done part ${i}.`, timestamp: at + i * 2 + 1.5 });
  }
  rows.push({ role: 'assistant', content: '', tool_calls: [{ id: 'small_1', function: { name: 'terminal', arguments: JSON.stringify({ command: 'date' }) } }], timestamp: at + n * 2 + 10 });
  rows.push({ role: 'tool', tool_call_id: 'small_1', content: JSON.stringify({ output: 'Mon 7 Dec 2026', exit_code: 0 }), timestamp: at + n * 2 + 11 });
  rows.push({ role: 'assistant', content: 'All finished.', timestamp: at + n * 2 + 12 });
  return rows;
}

async function longTask(t, n = 40) {
  const ctx = await serve(t);
  await ctx.tasks.create({ brand: 'HC', title: 'Long one', brief: 'b', start: false });
  const task = getTask(ctx.db, 'HC-1');
  ctx.db.prepare("UPDATE tasks SET session_id = 'sess-long', status = 'review' WHERE id = ?").run(task.id);
  ctx.adapter.messagesBySession['sess-long'] = history(n);
  return ctx;
}

const attr = (html, name) => [...html.matchAll(new RegExp(`${name}="([^"]+)"`, 'g'))].map((m) => m[1].replace(/&amp;/g, '&'));

test("a long task's page carries no folded tool output, and opening a step reads it", async (t) => {
  const { base } = await longTask(t, 40);
  const html = await (await fetch(`${base}/t/HC-1`)).text();
  // Every step is on the page, by its label, and the words around them.
  assert.match(html, /Done part 39\./);
  assert.match(html, /All finished\./);
  // None of the 40 x 11 KB of inputs and outputs is; the page stays small.
  assert.ok(!html.includes('line of output 7 line of output 7'), 'a folded result is in the page');
  assert.ok(!html.includes('content to write 7 content to write 7'), 'a folded input is in the page');
  assert.ok(html.length < 200_000, `page is ${html.length} characters`);
  // A small step is still in the page as it was, nothing to read.
  assert.match(html, /Mon 7 Dec 2026/);

  // Opening a big step reads its detail; opening its long result and input reads them whole.
  const steps = attr(html, 'data-call').filter((u) => u.endsWith('?part=step'));
  assert.equal(steps.length, 40);
  const one = steps.find((u) => u.includes('/call_7?'));
  assert.equal(one, '/t/HC-1/calls/call_7?part=step');
  const detail = await (await fetch(base + one)).json();
  assert.match(detail.html, /write_file/);
  assert.ok(detail.html.includes('line of output 7 '.slice(0, 16)), 'the step shows the start of its result');
  const parts = attr(detail.html, 'data-call');
  assert.deepEqual(parts.sort(), ['/t/HC-1/calls/call_7?part=input', '/t/HC-1/calls/call_7?part=result']);
  const result = await (await fetch(`${base}/t/HC-1/calls/call_7?part=result`)).json();
  // Word for word what the step itself shows of it (readResult: the output, as the reader shows it).
  assert.equal(result.text, readResult(JSON.stringify({ output: OUT(7), exit_code: 0 })).text);
  assert.ok(result.text.length > 6000);
  const input = await (await fetch(`${base}/t/HC-1/calls/call_7?part=input`)).json();
  assert.equal(input.text, JSON.stringify({ path: '/tmp/x/f7.txt', content: IN(7) }, null, 2));
  // Keyed by its call, so a live update patches it in place and keeps what was read into it.
  assert.match(html, /<details id="step-call_7" data-call="[^"]+"><summary>/);
  assert.match(html, /<div class="st-detail" data-keep><\/div>/);

  // A call that is not in the task's history, or a task that does not exist: nothing.
  assert.equal((await fetch(`${base}/t/HC-1/calls/nope?part=result`)).status, 404);
  assert.equal((await fetch(`${base}/t/HC-404/calls/call_7?part=result`)).status, 404);
  // The live refresh of the page carries the same folded steps.
  const partial = await (await fetch(`${base}/t/HC-1/partial`)).json();
  assert.ok(!partial.thread.includes('line of output 7 line of output 7'));
  assert.equal(attr(partial.thread, 'data-call').filter((u) => u.endsWith('?part=step')).length, 40);
});

test('a task page is built in stretches: timers run between its list, its history and its html', async (t) => {
  const { base, tasks, server } = await longTask(t, 40);
  assert.ok(tasks.keptNotes, 'kept notes mark the end of the task view');
  // Warm: the history is held and parsed, so nothing in the page waits on anything outside.
  await (await fetch(`${base}/t/HC-1`)).text();
  let order = [];
  let inView = false;
  server.on('request', (req, res) => {
    if (!req.url.startsWith('/t/HC-1')) return;
    const end = res.end;
    res.end = function (...a) {
      order.push('answered');
      return end.apply(this, a);
    };
  });
  // The page marks the task seen first, then builds the list beside it (full page only), then reads
  // the task's view (queuedFor first, its kept notes last), then writes the html.
  const markSeen = tasks.markSeen;
  tasks.markSeen = (id) => {
    setTimeout(() => order.push('timer after seen'), 0);
    return markSeen(id);
  };
  const queuedFor = tasks.queuedFor;
  tasks.queuedFor = (id) => {
    order.push('view');
    inView = true;
    return queuedFor(id);
  };
  const keptNotes = tasks.keptNotes;
  tasks.keptNotes = (id) => {
    if (inView) {
      inView = false;
      order.push('view read');
      setTimeout(() => order.push('timer after view'), 0);
    }
    return keptNotes(id);
  };
  for (const path of ['/t/HC-1', '/t/HC-1/pane', '/t/HC-1/partial']) {
    order = [];
    await (await fetch(base + path)).text();
    await new Promise((r) => setTimeout(r, 5));
    const at = (x) => order.indexOf(x);
    assert.ok(at('timer after view') >= 0 && at('timer after view') < at('answered'), `${path}: its html was written in the same stretch as its view (${order.join(', ')})`);
    if (path === '/t/HC-1') assert.ok(at('timer after seen') >= 0 && at('timer after seen') < at('view'), `${path}: its list and its view were one stretch (${order.join(', ')})`);
  }
});
