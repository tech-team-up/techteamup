import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsCounts } from '../src/db.js';
import { createApp } from '../src/server.js';
import { cleanRequest, createUrgent, openUrgent, urgentIdOf, urgentTag, CANT } from '../src/urgent.js';
import { urgentPayload } from '../src/notify.js';
import { inboxHtml, urgentHtml } from '../src/views.js';
import { quiet, setup, tick, until } from './helpers.js';

function service(ctx, o = {}) {
  const delivered = [];
  const pushed = [];
  let sweeps = 0;
  const u = createUrgent({
    db: ctx.db,
    log: quiet,
    handoverMs: 30,
    notifier: { urgent: (r) => pushed.push(r), sweepSoon: () => sweeps++ },
    deliver: async (task, text) => delivered.push({ ref: task.ref, text }),
    ...o,
  });
  return { u, delivered, pushed, sweeps: () => sweeps };
}

async function task(ctx) {
  return ctx.tasks.create({ brand: 'SC', title: 'Log in to the supplier portal', brief: 'b', start: false });
}

test('a request is checked: kind, one short line, 2-4 options for a confirm, a sane expiry', () => {
  assert.throws(() => cleanRequest({ kind: 'code' }), /question is required/);
  assert.throws(() => cleanRequest({ kind: 'sms', question: 'x' }), /kind is "code"/);
  assert.throws(() => cleanRequest({ question: 'x'.repeat(201) }), /one short line/);
  assert.throws(() => cleanRequest({ question: 'x', expires_in_minutes: 0 }), /1 to 60/);
  assert.throws(() => cleanRequest({ kind: 'confirm', question: 'x', options: ['a', 'b', 'c', 'd', 'e'] }), /2 to 4/);
  const c = cleanRequest({ kind: 'confirm', question: '  Approve   the prompt ' }, 1000);
  assert.deepEqual(c.options, ['Done', CANT]);
  assert.equal(c.question, 'Approve the prompt');
  assert.equal(c.expires_at, 1000 + 10 * 60_000);
  assert.deepEqual(cleanRequest({ kind: 'code', question: 'x', options: ['a', 'b'] }).options, []);
  assert.equal(urgentIdOf(urgentTag(42)), 42);
  assert.equal(urgentIdOf('SC-4'), null);
});

test('raising pushes at once; the waiting call gets the typed code straight back and nothing goes to the task', async () => {
  const ctx = setup();
  const t = await task(ctx);
  const s = service(ctx);
  const r = s.u.raise({ ref: t.ref, kind: 'code', question: 'Wise sign-in code sent to your phone', expires_in_minutes: 5, from: 'Max' });
  assert.equal(r.status, 'open');
  assert.equal(r.task.ref, t.ref);
  assert.equal(s.pushed.length, 1);
  assert.equal(s.pushed[0].task_ref, t.ref);
  const waiting = s.u.wait(r.id, 30);
  await tick(20);
  assert.equal(s.u.waiting(r.id), 1);
  const a = s.u.answer(r.id, ' 123 456 ');
  assert.equal(a.answer, '123 456');
  const got = await waiting;
  assert.equal(got.status, 'answered');
  assert.equal(got.answer, '123 456');
  await tick(80);
  assert.deepEqual(s.delivered, [], 'the call took it, so the task gets no message');
  assert.ok(s.sweeps() >= 1, 'its notification is cleared from every device');
  assert.equal(openUrgent(ctx.db).length, 0);
  assert.throws(() => s.u.answer(r.id, '999'), /Already answered/);
  ctx.tasks.stop();
  s.u.stop();
});

test('an answer no call is waiting for goes to the task as a message (it resumes the task)', async () => {
  const ctx = setup();
  const t = await task(ctx);
  const s = service(ctx);
  const r = s.u.raise({ ref: t.ref, kind: 'confirm', question: 'Approve the Google sign-in prompt', options: ['Approved', "Didn't come"] });
  assert.throws(() => s.u.answer(r.id, 'Maybe'), /Pick one of the answers/);
  s.u.answer(r.id, 'Approved');
  await until(() => s.delivered.length === 1, 1000);
  assert.equal(s.delivered[0].ref, t.ref);
  assert.match(s.delivered[0].text, /Approve the Google sign-in prompt.*Approved/);
  // A later wait still answers with it (a tapped answer stays until the request's time is up).
  assert.equal((await s.u.wait(r.id, 0)).answer, 'Approved');
  ctx.tasks.stop();
  s.u.stop();
});

test('out of time: it closes by itself, the waiting call says expired and the owner can no longer answer', async () => {
  const ctx = setup();
  let clock = Date.now();
  const s = service(ctx, { now: () => clock });
  const r = s.u.raise({ kind: 'code', question: 'Code', expires_in_minutes: 1 });
  assert.equal(needsCounts(ctx.db).urgent, 1);
  clock += 61_000;
  assert.equal(s.u.expireDue(), 1);
  assert.equal((await s.u.wait(r.id, 5)).status, 'expired');
  assert.throws(() => s.u.answer(r.id, '1'), /Out of time/);
  assert.equal(needsCounts(ctx.db).urgent, 0);
  ctx.tasks.stop();
  s.u.stop();
});

test('cancelled by the agent: off the page, and a waiting call returns cancelled', async () => {
  const ctx = setup();
  const s = service(ctx);
  const r = s.u.raise({ kind: 'confirm', question: 'Tap approve' });
  const w = s.u.wait(r.id, 30);
  await tick(10);
  assert.equal(s.u.cancel(r.id).status, 'cancelled');
  assert.equal((await w).status, 'cancelled');
  assert.equal(openUrgent(ctx.db).length, 0);
  ctx.tasks.stop();
  s.u.stop();
});

test('urgent requests sit above the inbox tabs in their own block and count in Needs you', async () => {
  const ctx = setup();
  const t = await task(ctx);
  const s = service(ctx);
  s.u.raise({ ref: t.ref, kind: 'code', question: 'Code sent to your phone', from: 'Max' });
  s.u.raise({ kind: 'confirm', question: 'Approve the login', options: ['Approved', "Can't now"] });
  const list = openUrgent(ctx.db);
  const html = inboxHtml({ urgent: list, groups: {}, counts: {}, optionsOf: () => [], nowOf: () => null });
  assert.ok(html.indexOf('class="urgent"') < html.indexOf('role="tablist"'), 'above the tabs');
  assert.match(html, /id="tab-needs_you"[^>]*>.*?<span class="tab-n">2<\/span>/s);
  assert.match(html, /autocomplete="one-time-code"/);
  assert.match(html, /inputmode="numeric"/);
  assert.equal(cleanRequest({ question: 'x', numeric: false }).numeric, 0);
  assert.match(urgentHtml([{ ...list[0], numeric: 0 }]), /inputmode="text"/);
  assert.match(html, new RegExp(`<a href="/t/${t.ref}">Log in to the supplier portal</a>`));
  assert.match(html, /name="answer" value="Approved"/);
  assert.equal((html.match(/value="Can't now"/g) || []).length, 2, 'both cards have one way out');
  assert.match(html, /data-keep data-expires/);
  assert.equal(urgentHtml([]), '');
  assert.equal(needsCounts(ctx.db).total, 2);
  ctx.tasks.stop();
  s.u.stop();
});

test('the phone notification: stays until handled, answer buttons for a confirm, opens on the box for a code', () => {
  const at = Date.now();
  const c = urgentPayload({ id: 7, kind: 'confirm', question: 'Approve the login', options: JSON.stringify(['Approved', "Can't now", 'Other']), source: 'Max', task_title: 'Wise statements', expires_at: at + 5 * 60_000 }, at);
  assert.equal(c.tag, 'urgent-7');
  assert.equal(c.url, '/?u=7');
  assert.deepEqual(c.actions, [{ action: 'u0', title: 'Approved' }, { action: 'u1', title: "Can't now" }]);
  assert.equal(c.body, 'Max · Wise statements · 5 min left');
  const k = urgentPayload({ id: 8, kind: 'code', question: 'Code', options: '[]', expires_at: at + 60_000 }, at);
  assert.deepEqual(k.actions, []);
  assert.match(k.title, /^Code needed: Code/);
});

async function serve(t, o = {}) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', urgentToken: 'only-urgent', log: quiet, ...o });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

test('agents raise and wait over HTTP (MCP token or the urgent-only token); the owner answers from the page', async (t) => {
  const { base } = await serve(t);
  const post = (path, body, token) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post('/api/urgent', { kind: 'code', question: 'x' })).status, 401);
  assert.equal((await post('/api/urgent', { kind: 'code', question: 'x' }, 'wrong')).status, 401);
  const r = await (await post('/api/urgent', { kind: 'code', question: 'Bank code', wait_s: 0 }, 'only-urgent')).json();
  assert.equal(r.status, 'open');
  // the urgent-only token can't use the task tools
  const m = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer only-urgent' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  assert.equal(m.status, 401);
  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, new RegExp(`id="u-${r.id}"`));
  const waiting = fetch(`${base}/api/urgent/${r.id}?wait_s=20`, { headers: { Authorization: 'Bearer secret' } }).then((x) => x.json());
  await tick(50);
  const a = await post(`/u/${r.id}/answer`, { answer: '4821' });
  assert.equal(a.status, 200);
  const got = await waiting;
  assert.equal(got.status, 'answered');
  assert.equal(got.answer, '4821');
  assert.equal((await post(`/u/${r.id}/answer`, { answer: '1' })).status, 409);
  const after = await (await fetch(`${base}/urgent`)).text();
  assert.equal(after, '');
});

test('MCP urgent_ask raises and returns the answer in the same call', async (t) => {
  const { base, db } = await serve(t);
  const call = fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'urgent_ask', arguments: { kind: 'confirm', question: 'Approve the login on your phone', wait_seconds: 20 } } }) }).then((x) => x.json());
  await until(() => openUrgent(db).length === 1, 2000);
  const id = openUrgent(db)[0].id;
  assert.equal(openUrgent(db)[0].source, 'Assistant');
  const a = await fetch(`${base}/u/${id}/answer`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ answer: 'Done' }) });
  assert.equal(a.status, 200);
  const res = await call;
  const data = JSON.parse(res.result.content[0].text);
  assert.equal(data.status, 'answered');
  assert.equal(data.answer, 'Done');
});

test('the urgent-only token reaches only the requests it raised itself: never a code raised with the MCP token (security, 17 Nov 2026)', async (t) => {
  const { base } = await serve(t);
  const call = (method, path, body, token) => fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  // The main agent's sign-in code, answered by the owner.
  const main = await (await call('POST', '/api/urgent', { kind: 'code', question: 'Bank code', wait_s: 0 }, 'secret')).json();
  assert.equal((await call('POST', `/u/${main.id}/answer`, { answer: '4821' })).status, 200);
  const read = await call('GET', `/api/urgent/${main.id}?wait_s=0`, null, 'only-urgent');
  assert.equal(read.status, 404);
  assert.doesNotMatch(await read.text(), /4821/);
  assert.equal((await call('POST', `/api/urgent/${main.id}/report`, { text: 'not mine' }, 'only-urgent')).status, 404);
  const open = await (await call('POST', '/api/urgent', { kind: 'confirm', question: 'Approve it', wait_s: 0 }, 'secret')).json();
  assert.equal((await call('POST', `/api/urgent/${open.id}/cancel`, {}, 'only-urgent')).status, 404);
  assert.equal((await (await call('GET', `/api/urgent/${open.id}?wait_s=0`, null, 'secret')).json()).status, 'open');
  // Its own requests work end to end, and the MCP token still reaches every request.
  const own = await (await call('POST', '/api/urgent', { kind: 'confirm', question: 'Approve the prompt', wait_s: 0 }, 'only-urgent')).json();
  assert.equal((await call('POST', `/u/${own.id}/answer`, { answer: 'Done' })).status, 200);
  assert.equal((await (await call('GET', `/api/urgent/${own.id}?wait_s=0`, null, 'only-urgent')).json()).answer, 'Done');
  assert.equal((await call('POST', `/api/urgent/${own.id}/report`, { text: 'signed in' }, 'only-urgent')).status, 200);
  assert.equal((await (await call('GET', `/api/urgent/${main.id}?wait_s=0`, null, 'secret')).json()).answer, '4821');
  assert.equal((await call('GET', `/api/urgent/${own.id}?wait_s=0`, null, 'secret')).status, 200);
});
