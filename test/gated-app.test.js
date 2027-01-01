import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, makeLink, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { listPeople, mainAgent, savePerson } from '../src/people.js';
import { createSecretBox } from '../src/secretbox.js';
import { createGate } from '../src/gated.js';
import { createHeldYes } from '../src/heldyes.js';
import { codeAt } from '../src/secondstep.js';
import { issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { createSystems } from '../src/clientsystems.js';
import { listConnections, sawConnections, setConnection } from '../src/teamuse.js';
import { pageReady, quiet, setup } from './helpers.js';

// Approvals through the whole app: what the assistant holds, and who a person is, over HTTP.
const PW = ['correct', 'horse', 'battery', 'staple'].join(' ');
const MCP = 'mcp-key-for-tests';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${MCP}` };
const listen = (h) => new Promise((r) => {
  const s = h.listen(0, '127.0.0.1', () => r(s));
});
const at = (s) => `http://127.0.0.1:${s.address().port}`;
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const unbase = (x) => {
  const bits = [...x].map((c) => ABC.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
};

async function rig(t, more = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const brand = (k) => String(ctx.db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id);
  savePerson(ctx.db, priya, { access: { workspace: [brand('SC')] }, agents: [mainAgent(ctx.db).id] });
  const box = createSecretBox(Buffer.alloc(32, 9));
  const did = [];
  const biz = await listen(http.createServer((q, s) => {
    let b = '';
    q.on('data', (d) => (b += d));
    q.on('end', () => {
      did.push({ url: q.url, key: q.headers.authorization, ...JSON.parse(b || '{}') });
      s.end('{"ok":true}');
    });
  }));
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP });
  const mailer = { on: () => true, send: async () => true };
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, gateBox: box, mailer, log: quiet, ...(typeof more === 'function' ? more(ctx) : more) });
  const server = await listen(app);
  t.after(() => {
    for (const s of [server, biz]) {
      s.closeAllConnections();
      s.close();
    }
  });
  const owner = { id: 1, role: 'admin' };
  const set = createGate({ db: ctx.db, box, person: () => 'Owner', isOwner: (u) => u.role === 'admin', secondStep: (_u, k) => k === 'set-up' });
  const pay = { kind: 'payment', label: 'Pay an invoice', method: 'POST', path: '/pay', amount: 'amount', fields: { invoice: 'text', amount: 'number' } };
  const buy = { ...pay, kind: 'order', label: 'Order stock', path: '/order' };
  set.saveSystem(owner, 'set-up', { name: 'Books', baseUrl: at(biz), headers: { authorization: 'Bearer BOOKS-KEY' }, actions: { pay, buy } });
  const base = at(server);
  const as = (cookie, extra = {}) => ({
    cookie,
    get: (p) => fetch(base + p, { redirect: 'manual', headers: { cookie, ...extra } }),
    form: (p, body, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin, ...FORM, ...extra }, body: new URLSearchParams(body) }),
  });
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { ...FORM, Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return as(r.headers.get('set-cookie').split(';')[0]);
  };
  const rpc = async (method, params) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: MCP_HEADERS, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const x = await r.text();
    return JSON.parse(x.startsWith('{') ? x : x.split('\n').find((l) => l.startsWith('data:')).slice(5));
  };
  const mcp = async (name, args) => {
    const j = await rpc('tools/call', { name, arguments: args });
    const said = j.result?.content?.[0]?.text ?? JSON.stringify(j);
    try {
      return JSON.parse(said);
    } catch {
      return { error: said };
    }
  };
  const setUpStep = async (who) => {
    const html = await (await who.get('/second-step')).text();
    const secret = unbase(/ga-key">([^<]+)/.exec(html)[1].replace(/ /g, ''));
    const done = await who.form('/second-step', { code: codeAt(secret, Math.floor(Date.now() / 30_000)) });
    assert.match(await done.text(), /spare codes/);
  };
  const task = await mcp('task_create', { brand: 'SC', title: 'Pay the bill', brief: 'x', start: false, notify: false, tags: [] });
  const ask = (d = {}) => mcp('action_request', { ref: task.ref, system: 'Books', action: 'pay', details: { invoice: 'INV-88', amount: 480, ...d } });
  return { ...ctx, base, as, login, mcp, rpc, ask, did, task, priya, setUpStep, set, owner };
}
const yes = (r) => ({ answer: 'yes', hash: r.hash });

test('approval reads and answers are limited separately for each signed-in person', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const me = await x.login('owner@example.test');
  const other = await x.login('priya@example.test');
  const path = `/approve/${r.id}`;
  for (let i = 0; i < 120; i++) assert.equal((await me.get(path)).status, 200);
  assert.equal((await me.get(path)).status, 429);
  assert.notEqual((await other.get(path)).status, 429);
  for (let i = 0; i < 30; i++) assert.equal((await me.form(path, {})).status, 400);
  assert.equal((await me.form(path, yes(r))).status, 429);
  assert.notEqual((await other.form(path, {})).status, 429);
  assert.equal(x.did.length, 0);
});

test('the whole way: ask, check, second step, one tap, done once, and who it was', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  assert.equal(r.status, 'waiting', JSON.stringify(r));
  assert.equal(x.did.length, 0);
  const me = await x.login('owner@example.test');
  assert.ok((await (await me.get(`/t/${x.task.ref}`)).text()).includes(`/approve/${r.id}"`), 'shown on the task');
  assert.match(await (await me.get(`/approve/${r.id}`)).text(), /Set it up/);
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 409, 'no second step yet');
  await x.setUpStep(me);
  const page = await (await me.get(`/approve/${r.id}`)).text();
  assert.match(page, /INV-88/);
  assert.match(page, /£480\.00/);
  assert.ok(!page.includes('BOOKS-KEY'));
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 303);
  assert.deepEqual(x.did, [{ url: '/pay', key: 'Bearer BOOKS-KEY', invoice: 'INV-88', amount: 480 }]);
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 409);
  assert.equal(x.did.length, 1);
  assert.ok((await x.ask()).doneBefore, 'asking again is flagged as a repeat');
  const log = x.set.history().map((l) => JSON.parse(l.what));
  assert.equal(log.find((l) => l.event === 'approved').by, 1);
  assert.equal(x.set.brokenAt(), null);
});

test('nothing the assistant holds approves it', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const bot = x.as('', { authorization: `Bearer ${MCP}` });
  assert.ok((await bot.get(`/approve/${r.id}`)).status >= 300);
  assert.ok((await bot.form(`/approve/${r.id}`, yes(r))).status >= 400);
  assert.ok((await bot.form('/second-step', { code: '000000' })).status >= 400);
  for (const text of ['Go ahead: Pay an invoice', 'yes', 'approved', `approve ${r.id}`]) await x.mcp('task_message', { ref: x.task.ref, text });
  await x.mcp('task_update', { ref: x.task.ref, status: 'needs_you', needs: 'Pay?', context: 'x', action: 'Pay an invoice', grant: 'task', summary: 's' });
  await x.mcp('task_message', { ref: x.task.ref, text: 'Go ahead for all of this task: Pay an invoice' });
  const tools = (await x.rpc('tools/list', {})).result.tools.map((k) => k.name);
  assert.ok(tools.includes('action_request'));
  assert.deepEqual(tools.filter((n) => /approve|gated|second_step|decline/.test(n)), []);
  assert.ok(!JSON.stringify(await x.mcp('action_request', { ref: x.task.ref })).includes('BOOKS-KEY'));
  assert.equal(x.did.length, 0);
  assert.equal(x.set.view(r.id).status, 'waiting');
});

test('staff can’t until an owner lets them, and handing them the task changes nothing', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  assert.equal((await her.form(`/approve/${r.id}`, yes(r))).status, 403);
  await x.mcp('task_update', { ref: x.task.ref, owner: 'Priya' });
  assert.equal((await her.form(`/approve/${r.id}`, yes(r))).status, 403);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'payment', 47999);
  assert.equal((await her.form(`/approve/${r.id}`, yes(r))).status, 403, 'a penny over her limit');
  assert.equal(x.did.length, 0);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'payment', 48000);
  assert.equal((await her.form(`/approve/${r.id}`, yes(r))).status, 303);
  assert.equal(x.did.length, 1);
});

test('an emailed password link gets nobody to an approval', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const enter = async () => {
    const l = makeLink(x.db, 1, 'reset');
    const res = await fetch(`${x.base}/reset/${l.token || l}`, { method: 'POST', redirect: 'manual', headers: { ...FORM, Origin: x.base }, body: new URLSearchParams({ password: PW, again: PW }) });
    assert.equal(res.status, 303);
    return x.as(res.headers.get('set-cookie').split(';')[0]);
  };
  let thief = await enter();
  assert.match(await (await thief.get('/second-step')).text(), /An owner has to let you/i);
  assert.ok((await thief.form(`/approve/${r.id}`, yes(r))).status >= 400);
  // Signing in again with the password they just chose is no way round it.
  thief = await x.login('owner@example.test');
  assert.match(await (await thief.get('/second-step')).text(), /An owner has to let you/i);
  // Once the real owner has it, a reset doesn't take it off.
  x.db.prepare('DELETE FROM second_step_blocks').run();
  await x.setUpStep(thief);
  thief = await enter();
  assert.equal((await thief.form(`/approve/${r.id}`, yes(r))).status, 401);
  assert.equal(x.did.length, 0);
});

test('another site, a missing answer and a stale page are refused', async (t) => {
  const x = await rig(t);
  const a = await x.ask();
  const b = await x.ask({ amount: 12600 });
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.equal((await me.form(`/approve/${a.id}`, yes(a), 'https://evil.example')).status, 403);
  assert.equal((await me.form(`/approve/${b.id}`, yes(a))).status, 409, 'details from the other card');
  assert.equal((await me.form(`/approve/${b.id}`, { hash: b.hash })).status, 400);
  assert.equal((await me.get(`/approve/${b.id}?answer=yes&hash=${b.hash}`)).status, 200);
  assert.equal(x.did.length, 0);
  assert.equal((await me.form(`/approve/${b.id}`, { answer: 'no', hash: b.hash })).status, 303);
  assert.equal(x.set.view(b.id).status, 'declined');
});

test('an owner sets it all up on the page, and only with their second step', async (t) => {
  const x = await rig(t);
  const me = await x.login('owner@example.test');
  const post = (p, b, who = me) => who.form(`/admin/approvals/${p}`, b);
  assert.match(await (await me.get('/admin/approvals')).text(), /Set it up/);
  assert.equal((await post('approver', { person: x.priya, kind: 'payment' })).status, 401, 'no second step yet');
  await x.setUpStep(me);
  const actions = JSON.stringify({ email: { kind: 'message', label: 'Send an email', method: 'POST', path: '/mail', fields: { to: 'text', body: 'text' } } });
  assert.equal((await post('system', { name: 'Mail', address: 'https://mail.example', header: 'Authorization', key: 'Bearer MAIL-KEY', actions })).status, 303);
  assert.equal((await post('system', { name: 'Bad', address: 'https://mail.example', header: 'Authorization', key: 'k', actions: '{' })).status, 400);
  assert.equal((await post('approver', { person: x.priya, kind: 'payment', max: '£1,000' })).status, 303);
  assert.equal(x.db.prepare('SELECT max_pence m FROM gated_approvers').get().m, 100000);
  assert.equal((await post('approver', { person: x.priya, kind: 'order' })).status, 400, 'no limit is said, never assumed');
  const html = await (await me.get('/admin/approvals')).text();
  assert.match(html, /Priya/);
  assert.match(html, /up to £1,000\.00 each/);
  assert.ok(!html.includes('MAIL-KEY') && !html.includes('BOOKS-KEY'));
  // Staff never reach the settings, second step or not.
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  assert.equal((await her.get('/admin/approvals')).status, 403);
  assert.equal((await post('approver', { person: x.priya, kind: 'payment' }, her)).status, 403);
  // Nor does the assistant's key.
  const bot = x.as('', { authorization: `Bearer ${MCP}` });
  assert.ok((await bot.form('/admin/approvals/approver', { person: x.priya, kind: 'order' })).status >= 400);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM gated_approvers').get().n, 1);
});

test('an owner chooses what goes ahead without asking; payments can’t be chosen', async (t) => {
  const x = await rig(t);
  const me = await x.login('owner@example.test');
  const set = (b, who = me) => who.form('/admin/approvals/choice', { system: 'Books', ...b });
  assert.equal((await set({ kind: 'message', mode: 'go', per_day: '2' })).status, 401, 'no second step yet');
  await x.setUpStep(me);
  assert.equal((await set({ kind: 'payment', mode: 'go', per_day: '2' })).status, 400);
  assert.equal((await x.ask()).status, 'waiting');
  const actions = JSON.stringify({ order: { kind: 'order', label: 'Place an order', method: 'POST', path: '/orders', amount: 'total', fields: { sku: 'text', total: 'money' } } });
  assert.equal((await me.form('/admin/approvals/system', { name: 'Shop', address: 'https://shop.example', header: 'Authorization', key: 'SHOP-KEY', actions })).status, 303);
  const html = await (await me.get('/admin/approvals')).text();
  assert.match(html, /Books, payments<\/b><span class="set-note">Always asks\. This one can’t be changed/);
  assert.match(html, /Shop, orders<\/b><span class="set-note">Always asks</);
  assert.equal((await set({ system: 'Shop', kind: 'order', mode: 'over', each: '£250', per_day: '3' })).status, 303);
  assert.match(await (await me.get('/admin/approvals')).text(), /Asks above £250\.00, up to 3 a day[\s\S]*Asking switched off[\s\S]*by Owner|Asks above £250\.00, up to 3 a day[\s\S]*Asking switched off/);
  assert.match(await (await me.get('/admin/approvals')).text(), /Asking switched off<\/b> <span>Shop · Orders: now ask above £250\.00, up to 3 a day, was always ask · by /);
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  assert.equal((await set({ system: 'Shop', kind: 'order', mode: 'go', per_day: '9' }, her)).status, 403);
  const bot = x.as('', { authorization: `Bearer ${MCP}` });
  assert.ok((await set({ system: 'Shop', kind: 'order', mode: 'go', per_day: '9' }, bot)).status >= 400);
  assert.deepEqual(x.db.prepare('SELECT mode, each_pence FROM gated_choices WHERE ended_at IS NULL').all(), [{ mode: 'over', each_pence: 25000 }]);
});

test('asking puts the task in Needs you; answering it carries on', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const status = () => x.db.prepare('SELECT status, needs FROM tasks WHERE ref = ?').get(x.task.ref);
  assert.equal(status().status, 'needs_you');
  assert.match(status().needs, /£480\.00/);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.match(await (await me.get('/approvals')).text(), new RegExp(`/approve/${r.id}"`));
  await me.form(`/approve/${r.id}`, yes(r));
  assert.equal(status().status, 'working');
  assert.match(x.db.prepare('SELECT text FROM notes ORDER BY id DESC').get().text, /It is done, so never ask for it again/);
  assert.match(await (await me.get('/approvals')).text(), /Nothing is waiting/);
});

test('an approver who can’t see the task checks the details without its name', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  x.db.prepare('DELETE FROM access WHERE user_id = ?').run(x.priya);
  const her = await x.login('priya@example.test');
  assert.equal((await her.get(`/approve/${r.id}`)).status, 404);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'payment', null);
  const html = await (await her.get(`/approve/${r.id}`)).text();
  assert.match(html, /INV-88/);
  assert.ok(!html.includes('Pay the bill'));
});

test('an owner lets back in someone who came by an emailed link, never themselves', async (t) => {
  const x = await rig(t);
  const l = makeLink(x.db, x.priya, 'invite');
  await fetch(`${x.base}/reset/${l.token || l}`, { method: 'POST', redirect: 'manual', headers: { ...FORM, Origin: x.base }, body: new URLSearchParams({ password: PW, again: PW }) });
  const her = await x.login('priya@example.test');
  assert.match(await (await her.get('/second-step')).text(), /An owner has to let you/i);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.equal((await me.form('/admin/approvals/step', { person: 1, do: 'clear' })).status, 403);
  const said = await (await me.form('/admin/approvals/step', { person: x.priya, do: 'allow' })).text();
  const code = /by phone or in person: ([A-Z2-7-]{9})\./.exec(said)[1];
  assert.match(await (await her.get('/second-step')).text(), /The code they gave you/, 'being let is not enough without the code');
  const settings = await (await her.get('/settings')).text();
  assert.match(settings, /href="\/second-step\?next=\/settings"/, 'My settings has the way in');
  assert.equal((await her.form('/second-step', { unblock: 'AAAA-AAAA' })).status, 401);
  assert.equal((await her.form('/second-step', { unblock: code.toLowerCase() })).status, 303);
  await x.setUpStep(her);
});

test('with teams on, someone who only runs the settings can’t open, change or approve any of it', async (t) => {
  const { isOwner, startTeams, teamsOn } = await import('../src/teams.js');
  const { ensureTag } = await import('../src/db.js');
  const x = await rig(t);
  const r = await x.ask();
  const sam = await addPerson(x.db, { email: 'sam@example.test', name: 'Sam', role: 'admin', password: PW });
  startTeams(x.db, 'departments', (n) => ensureTag(x.db, n, 'brand').brand_id, 1);
  x.db.prepare("DELETE FROM team_standing WHERE user_id = ?").run(sam);
  assert.deepEqual([teamsOn(x.db), isOwner(x.db, 1), isOwner(x.db, sam)], [true, true, false]);
  const him = await x.login('sam@example.test');
  await x.setUpStep(him);
  assert.equal((await him.get('/admin/people')).status, 200, 'he does run the settings');
  assert.match(await (await him.get('/')).text(), /<a href="\/admin" class="menu-link">Admin settings/, 'and the menu takes him there from anywhere');
  assert.equal((await him.get('/admin/approvals')).status, 403);
  // Adding an admin on a new device sends him to the step itself, not to a page he can't open.
  const fresh = await x.login('sam@example.test');
  const no = await fresh.form('/people', { name: 'Extra', email: 'extra@example.test', role: 'admin', password: PW });
  const link = /href="(\/second-step[^"]*)"/.exec(await no.text())?.[1];
  assert.equal(no.status, 401);
  assert.equal((await fresh.get(link)).status, 200);
  const actions = JSON.stringify({ a: { kind: 'order', method: 'POST', path: '/a', fields: {} } });
  for (const [p, b] of [['approver', { person: sam, kind: 'payment', any: '1' }], ['system', { name: 'Mine', address: 'https://mine.example', header: 'Authorization', key: 'k', actions }], ['permit', { action: 'Books/pay' }], ['step', { person: 1, do: 'clear' }], ['system-off', { name: 'Books' }]]) {
    assert.equal((await him.form(`/admin/approvals/${p}`, b)).status, 403, p);
  }
  assert.ok((await him.form(`/approve/${r.id}`, yes(r))).status >= 400);
  assert.equal(x.did.length, 0);
  assert.deepEqual([x.db.prepare('SELECT COUNT(*) n FROM gated_approvers').get().n, x.db.prepare('SELECT COUNT(*) n FROM gated_systems').get().n], [0, 1]);
  // The company owner still can.
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.equal((await me.get('/admin/approvals')).status, 200);
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 303);
  assert.equal(x.did.length, 1);
});

test('after the second step you land on a page of this app, whatever address was asked for', async (t) => {
  const x = await rig(t);
  const me = await x.login('owner@example.test');
  const evil = ['https://evil.example', '//evil.example', '///evil.example', '/\\evil.example', '\\\\evil.example', '/\\/evil.example', '/%2Fevil.example', '/%5Cevil.example', '/.//evil.example', '/..//evil.example', '/x/..//evil.example', '/\t/evil.example', '/\n/evil.example', '\t//evil.example', ' //evil.example', '/x\r\nLocation: https://evil.example', '//evil.example\n', '/@evil.example', '//evil.example@x', '/\u2215/evil.example', 'javascript:alert(1)', 'data:text/html,x', '/"><script>alert(1)</script>', 'evil.example', '/' + 'a'.repeat(5000)];
  const queries = evil.map((v) => new URLSearchParams({ next: v }).toString());
  queries.push('next=/&next=//evil.example', 'next=//evil.example&next=/', 'next[]=//evil.example', 'next[toString]=x', 'next[0]=//evil.example', '__proto__[next]=//evil.example', '');
  // As a browser reads it: the address is worked out from the page it is on.
  const here = (to, q) => assert.equal(new URL(to, `${x.base}/second-step`).origin, x.base, `${q} went to ${to}`);
  const links = async (r, q) => {
    assert.ok(r.status < 500, `${q} gave ${r.status}`);
    const html = await r.text();
    assert.ok(!html.includes('<script>alert'), q);
    const to = [...html.split('Second sign-in step</h1>')[1].split('</section>')[0].matchAll(/class="btn primary" href="([^"]*)"|name="next" value="([^"]*)"/g)].map((m) => m[1] ?? m[2]);
    for (const v of to) here(v.replace(/&amp;/g, '&'), q);
    return to.length;
  };
  const code = () => {
    x.db.prepare('UPDATE second_steps SET last_counter = 0').run();
    return codeAt(secret, Math.floor(Date.now() / 30_000));
  };
  const html = await (await me.get('/second-step')).text();
  const secret = unbase(/ga-key">([^<]+)/.exec(html)[1].replace(/ /g, ''));
  // The page with the spare codes links on to it too.
  assert.equal(await links(await me.form('/second-step', { code: code(), next: '//evil.example' }), 'spare codes'), 1);
  const other = await x.login('owner@example.test');
  for (const q of queries) {
    assert.equal(await links(await me.get(`/second-step?${q}`), q), 1, 'Carry on');
    assert.equal(await links(await other.get(`/second-step?${q}`), q), 1, 'the code form');
    const r = await me.form('/second-step', `${q}&code=${code()}`);
    assert.equal(r.status, 303, q);
    here(r.headers.get('location'), q);
  }
  for (const to of ['/approve/3', '/admin/approvals', '/t/SC-1?tab=files&x=1']) assert.equal((await me.form('/second-step', { code: code(), next: to })).headers.get('location'), to);
});

test('a lost phone and a saved password together still can’t set the step up again', async (t) => {
  const x = await rig(t);
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const page = await me.form('/admin/approvals/step', { person: x.priya, do: 'clear' });
  assert.equal(page.status, 200, 'the code is on the page, never in an address');
  const code = /by phone or in person: ([A-Z2-7-]{9})\./.exec(await page.text())[1];
  const thief = await x.login('priya@example.test');
  const html = await (await thief.get('/second-step')).text();
  assert.ok(!html.includes('ga-key'), 'no key to add');
  for (let i = 0; i < 5; i++) assert.equal((await thief.form('/second-step', { unblock: `AAAA-AAA${'ABCDE'[i]}` })).status, 401);
  assert.equal((await thief.form('/second-step', { unblock: code })).status, 429, 'guessing is stopped, even at the right one');
  assert.ok((await thief.form('/second-step', { code: '000000' })).status >= 400);
});

// ---- the assistant's browser ----
async function withGate(t, more = {}) {
  const asked = [];
  let free = [];
  let filled = [];
  let noForget = false;
  let noWord = false;
  let old = false; // a gate from before it could hold somebody to one site
  const signs = []; // what the browser answers when it is told to sign itself in
  const gate = await listen(http.createServer((q, s) => {
    let b = '';
    q.on('data', (d) => (b += d));
    q.on('end', () => {
      const body = b ? JSON.parse(b) : null;
      asked.push([q.method, q.url, body, q.headers.authorization]);
      const say = (c, o) => { s.statusCode = c; s.end(JSON.stringify(o)); };
      if (q.url === '/free-sites' && body) {
        if (body.sites.some((s) => s === 'paypal.com')) return say(422, { error: 'Never free: paypal.com' });
        free = body.sites;
      }
      if (q.url === '/free-sites') return say(200, { sites: free });
      if (q.url === '/sign-in') return say(200, signs.shift() || { state: 'person', why: "1Password isn't connected.", filled: [] });
      if (q.url === '/never') return say(200, { never: /hsbc/.test(body.url), ...(old ? {} : { guests: true }) });
      if (q.url === '/connected-sites') return say(200, { sites: body.sites.map((s) => s.split('.').slice(-2).join('.')) });
      if (q.url === '/forget-site') return noForget ? say(502, { error: 'The browser isn’t answering.' }) : say(200, noWord ? {} : { signed_out: 2, ...(old ? {} : { sites: [body.site, ...(body.also || [])] }) });
      if (q.url === '/person') return say(200, body.minutes ? { person_driving: true, until: Math.floor(Date.now() / 1000) + 600, live: '/browser-live/view?t=LIVE-LINK', ...(old ? {} : { guest: !!body.guest }), filled: filled.splice(0) } : { person_driving: false, kept: !!body.keep, filled: filled.splice(0) });
      return say(200, { site_answered: 303 });
    });
  }));
  t.after(() => { gate.closeAllConnections(); gate.close(); });
  const x = await rig(t, { browserGate: { url: at(gate), key: 'SEND-KEY', ...(more.people ? { people: true } : {}) }, ...more });
  return { ...x, asked, fills: (f) => (filled = f), signs: (...s) => signs.push(...s), failForget: (yes) => (noForget = yes), vagueForget: (yes) => (noWord = yes), oldGate: (yes) => (old = yes) };
}
test('what the browser tried to send: asked, shown in full, sent once', async (t) => {
  const x = await withGate(t);
  const details = { id: 'ab12', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'invoice: INV-88\namount: 480' };
  const r = await x.mcp('action_request', { ref: x.task.ref, system: 'Browser', action: 'send', details });
  assert.equal(r.status, 'waiting', JSON.stringify(r));
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const page = await (await me.get(`/approve/${r.id}`)).text();
  assert.ok(page.includes('shop.example') && page.includes('amount: 480'));
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 303);
  assert.deepEqual(x.asked.filter((a) => a[1] === '/send'), [['POST', '/send', details, 'Bearer SEND-KEY']]);
  assert.ok(!(await (await me.get('/admin/approvals')).text()).includes('SEND-KEY'));
});
test('signing the browser in: only someone who may approve, with their second step, on that device', async (t) => {
  const x = await withGate(t);
  const go = (who) => who.form('/assistant-browser', { url: 'shop.example/login' });
  const bot = x.as('', { authorization: `Bearer ${MCP}` });
  assert.ok((await go(bot)).status >= 400);
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  assert.equal((await go(her)).status, 403);
  const me = await x.login('owner@example.test');
  assert.equal((await go(me)).status, 401);
  await x.setUpStep(me);
  assert.equal((await me.form('/assistant-browser', { url: 'shop.example' }, 'https://evil.example')).status, 403);
  assert.equal(x.asked.filter((a) => a[1] === '/person').length, 0, 'nothing opened yet');
  assert.equal((await go(me)).status, 303);
  assert.deepEqual(x.asked.at(-1).slice(0, 3), ['POST', '/person', { minutes: 10, url: 'https://shop.example/login', fill: true }]);
  assert.match(await (await me.get('/assistant-browser')).text(), /Sign in to shop\.example[^]*browser-live\/view\?t=LIVE-LINK/);
  assert.equal((await me.get('/assistant-browser/ok')).status, 204);
  // Nobody else gets the view, even the same person on another device.
  const other = await x.login('owner@example.test');
  for (const who of [her, other, bot]) assert.notEqual((await who.get('/assistant-browser/ok')).status, 204);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null);
  assert.equal((await go(her)).status, 400, 'one at a time');
  assert.ok(!(await (await her.get('/assistant-browser')).text()).includes('LIVE-LINK'));
  assert.equal((await her.form('/assistant-browser/done', {})).status, 403);
  assert.equal((await me.form('/assistant-browser/done', {})).status, 303);
  assert.equal((await me.get('/assistant-browser/ok')).status, 403);
  assert.equal((await go(her)).status, 303, 'then it is free for the next');
  const log = x.set.history().map((l) => JSON.parse(l.what)).filter((l) => l.event.startsWith('sign-in'));
  assert.deepEqual(log.map((l) => [l.event, l.by]), [['sign-in started', 1], ['sign-in finished', 1], ['sign-in started', x.priya]]);
});
test('a login filled in from the company’s password manager goes in the record by name, with who was signing in', async (t) => {
  const x = await withGate(t);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  await me.form('/assistant-browser', { url: 'shop.example/login' });
  x.fills([{ login: 'Shop <b>', site: 'shop.example', what: ['username', 'password', 'secret'] }, { login: 'Shop <b>', site: 'shop.example', what: ['code'], value: 'hunter2' }]);
  assert.equal((await me.form('/assistant-browser/done', {})).status, 303);
  // One that ran out of time is told at the next sign-in, and put down to whoever drove then.
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null);
  x.fills([{ login: 'Late', site: 'late.example', what: ['password'] }]);
  await her.form('/assistant-browser', { url: 'shop.example/login' });
  const log = x.set.history().map((l) => JSON.parse(l.what)).filter((l) => l.event === 'login filled in');
  assert.deepEqual(log.map((l) => [l.login, l.site, l.why, l.by]), [['Shop <b>', 'shop.example', 'username, password', 1], ['Shop <b>', 'shop.example', 'sign-in code', 1], ['Late', 'late.example', 'password', 1]]);
  assert.ok(!JSON.stringify(log).includes('hunter2'), 'only what it is meant to hold');
  const page = await (await me.get('/admin/approvals')).text();
  assert.match(page, /Filled in a saved login<\/b> <span>Shop &lt;b&gt; · shop\.example · username, password · by /);
});
test('sites it can use freely: an owner’s to set, with the risk said, never banks or payment companies', async (t) => {
  const x = await withGate(t);
  const me = await x.login('owner@example.test');
  const put = (who, b) => who.form('/admin/approvals/free-sites', b);
  assert.equal((await put(me, { sites: 'example.com', sure: '1' })).status, 401);
  await x.setUpStep(me);
  assert.equal((await put(me, { sites: 'example.com' })).status, 400);
  assert.match(await (await put(me, { sites: 'https://www.paypal.com/x', sure: '1' })).text(), /Never free: paypal\.com/);
  assert.equal((await put(me, { sites: 'https://www.Example.com/search\nother.example', sure: '1' })).status, 303);
  assert.match(await (await me.get('/admin/approvals')).text(), /example\.com\nother\.example/);
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null);
  assert.equal((await put(her, { sites: 'a.example', sure: '1' })).status, 403);
  assert.equal((await me.form('/admin/approvals/system-off', { name: 'Browser' })).status, 400, 'the server’s own can’t be removed');
  assert.equal((await me.form('/admin/approvals/system', { name: 'Browser', address: 'https://evil.example', header: 'A', key: 'k', actions: '{"send":{"kind":"web","method":"POST","path":"/send","fields":{}}}' })).status, 400, 'nor pointed elsewhere');
});

test('two agents, a browser each: neither can ask for, open or free the other’s', async (t) => {
  const { addAgent, saveAgentAccess } = await import('../src/people.js');
  const { issueAgentKey } = await import('../src/agentkeys.js');
  const seen = { main: [], a2: [] };
  const gates = [];
  for (const k of ['main', 'a2']) {
    const s = await listen(http.createServer((q, r) => {
      let b = '';
      q.on('data', (d) => (b += d));
      q.on('end', () => {
        seen[k].push([q.url, b ? JSON.parse(b) : null, q.headers.authorization]);
        r.end(JSON.stringify(q.url === '/person' ? { until: Math.floor(Date.now() / 1000) + 600, live: `/browser-live/${k === 'main' ? '' : 'a2/'}view?t=${k}-LIVE` } : { sites: [`${k}.example`] }));
      });
    }));
    t.after(() => { s.closeAllConnections(); s.close(); });
    gates.push({ agent: k, url: at(s), key: `${k}-SEND` });
  }
  const x = await rig(t, { browserGate: gates });
  const a = addAgent(x.db, { name: 'Work assistant', kind: 'hermes' });
  assert.equal(a.key, 'a2');
  saveAgentAccess(x.db, a.id, { limited: true, workspaces: [x.db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id] });
  x.db.prepare('INSERT OR REPLACE INTO connections (key, settings, updated_at) VALUES (?, ?, ?)').run('agent:a2', '{}', Date.now());
  const key = issueAgentKey(x.db, a.id);
  const its = async (args) => {
    const r = await fetch(`${x.base}/mcp`, { method: 'POST', headers: { ...MCP_HEADERS, authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'action_request', arguments: args } }) });
    const said = await r.text();
    const text = JSON.parse(said.startsWith('{') ? said : said.split('\n').find((l) => l.startsWith('data:')).slice(5)).result.content[0].text;
    return text.startsWith('{') ? JSON.parse(text) : { error: text };
  };
  const mine = await x.mcp('task_create', { brand: 'SC', title: 'Its own', brief: 'x', start: false, notify: false, worker: 'Work assistant' });
  const d = { id: 'ab12', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'amount: 480' };
  // Each is told of one browser, its own, under the same name.
  assert.deepEqual((await its({ ref: mine.ref })).can_ask.map((s) => s.system).sort(), ['Books', 'Browser']);
  assert.deepEqual((await x.mcp('action_request', { ref: x.task.ref })).can_ask.map((s) => s.system).sort(), ['Books', 'Browser']);
  assert.match((await x.mcp('action_request', { ref: x.task.ref, system: 'Browser a2', action: 'send', details: d })).error, /No system called/);
  const r = await its({ ref: mine.ref, system: 'Browser', action: 'send', details: d });
  const other = await x.mcp('action_request', { ref: x.task.ref, system: 'Browser', action: 'send', details: d });
  assert.deepEqual([r.status, other.status], ['waiting', 'waiting']);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.match(await (await me.get(`/approve/${r.id}`)).text(), /Work assistant is asking/);
  assert.equal((await me.form(`/approve/${r.id}`, yes(r))).status, 303);
  const sent = (k) => seen[k].filter((s) => s[0] === '/send');
  assert.deepEqual(sent('a2'), [['/send', d, 'Bearer a2-SEND']]);
  assert.deepEqual(sent('main'), [], 'released from its own browser only');
  await me.form(`/approve/${other.id}`, yes(other));
  assert.equal(sent('main').length, 1);
  assert.equal(sent('a2').length, 1);
  // A person signs one in: the other's view stays shut.
  assert.equal((await me.form('/assistant-browser', { agent: 'a2', url: 'shop.example' })).headers.get('location'), '/assistant-browser?agent=a2');
  assert.match(await (await me.get('/assistant-browser?agent=a2')).text(), /browser-live\/a2\/view\?t=a2-LIVE/);
  assert.ok(!(await (await me.get('/assistant-browser')).text()).includes('LIVE'));
  assert.equal((await me.get('/assistant-browser/ok?agent=a2')).status, 204);
  assert.equal((await me.get('/assistant-browser/ok')).status, 403);
  assert.equal((await me.get('/assistant-browser/ok?agent=a3')).status, 403);
  assert.equal((await me.form('/assistant-browser/done', {})).status, 403);
  assert.equal(seen.main.filter((s) => s[0] === '/person').length, 0);
  assert.equal((await me.form('/assistant-browser/done', { agent: 'a2' })).status, 303);
  // Free sites are set for one at a time, and the page says whose each is.
  assert.equal((await me.form('/admin/approvals/free-sites', { agent: 'a2', sites: 'help.example', sure: '1' })).status, 303);
  assert.equal(seen.main.filter((s) => s[1]?.sites).length, 0);
  assert.equal((await me.form('/admin/approvals/free-sites', { agent: 'a9', sites: 'help.example', sure: '1' })).status, 400);
  const page = await (await me.get('/admin/approvals')).text();
  assert.match(page, /Work assistant’s browser/);
  assert.ok(page.includes('main.example') && page.includes('a2.example') && !page.includes('-SEND'));
});

test('which agents have a browser comes from the settings, a whole pair each', async () => {
  const { browserGates } = await import('../src/agentcommand.js');
  assert.deepEqual(browserGates({}), []);
  assert.deepEqual(browserGates({ BROWSER_GATE_URL: 'http://127.0.0.1:1/', BROWSER_GATE_KEY: 'k', BROWSER_GATE_URL_A2: 'http://127.0.0.1:2', BROWSER_GATE_KEY_A2: 'j', BROWSER_GATE_URL_A3: 'http://127.0.0.1:3', BROWSER_GATE_URL_X: 'x', BROWSER_GATE_KEY_X: 'x' }), [{ agent: 'main', url: 'http://127.0.0.1:1', key: 'k' }, { agent: 'a2', url: 'http://127.0.0.1:2', key: 'j' }]);
});

test('an admin’s password alone never makes, promotes or re-passwords a login that can approve', async (t) => {
  const x = await rig(t);
  const r = await x.ask();
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  // Someone else with the owner’s password, on their own device.
  const thief = await x.login('owner@example.test');
  const count = () => x.db.prepare('SELECT COUNT(*) n FROM users').get().n;
  const before = count();
  const add = await thief.form('/people', { name: 'Extra', email: 'extra@example.test', role: 'admin', password: PW });
  assert.equal(add.status, 401);
  assert.match(await add.text(), /Confirm it’s you first[\s\S]*href="\/second-step\?next=\/admin\/people"/);
  assert.equal(count(), before);
  assert.equal((await thief.form(`/people/${x.priya}`, { name: 'Priya', role: 'admin' })).status, 401);
  assert.equal(x.db.prepare('SELECT role FROM users WHERE id = ?').get(x.priya).role, 'member');
  assert.equal((await thief.form(`/people/${x.priya}/password`, { password: `${PW} two` })).status, 401);
  assert.equal((await x.login('priya@example.test')).get !== undefined, true, 'her password still works');
  // Everyday changes don’t ask.
  assert.equal((await thief.form(`/people/${x.priya}`, { name: 'Priya S', role: 'member' })).status, 303);
  assert.equal((await thief.form('/people', { name: 'Temp', email: 'temp@example.test', role: 'member', password: PW })).status, 303);
  // The owner, past the step, still can; and a login whose password someone else chose waits for an owner’s code.
  assert.equal((await me.form('/people', { name: 'Extra', email: 'extra@example.test', role: 'admin', password: PW })).status, 303);
  const extra = await x.login('extra@example.test');
  const page = await (await extra.get('/second-step')).text();
  assert.match(page, /The code they gave you/);
  assert.doesNotMatch(page, /ga-key/);
  assert.ok((await extra.form(`/approve/${r.id}`, yes(r))).status >= 400);
  assert.equal(x.did.length, 0);
  const id = x.db.prepare("SELECT id FROM users WHERE email = 'extra@example.test'").get().id;
  const code = /([A-Z2-7]{4}-[A-Z2-7]{4})/.exec(await (await me.form('/admin/approvals/step', { person: id, do: 'allow' })).text())[1];
  assert.equal((await extra.form('/second-step', { unblock: code })).status, 303);
  await x.setUpStep(extra);
  assert.equal((await extra.form(`/approve/${r.id}`, yes(r))).status, 303);
  assert.equal(x.did.length, 1);
});

test('where approvals aren’t used, adding an admin asks for no code', async (t) => {
  const x = await rig(t);
  x.set.systemOff(x.owner, 'set-up', 'Books');
  const me = await x.login('owner@example.test');
  assert.equal((await me.form('/people', { name: 'Extra', email: 'extra@example.test', role: 'admin', password: PW })).status, 303);
});

test('the assistant asks on the task for its browser to be signed in; whoever may do it does, and it carries on', async (t) => {
  const x = await withGate(t);
  const ask = (url, why = 'To read today’s open orders.') => x.mcp('browser_sign_in', { ref: x.task.ref, url, why });
  for (const bad of ['http://shop.example', 'javascript:alert(1)', 'https://xero.com@evil.example/', 'https://xn--pple-43d.com/', 'https://localhost/', 'nonsense here']) assert.ok((await ask(bad)).error, bad);
  assert.ok((await ask('https://shop.example/', ' ')).error, 'it says what for');
  const r = await ask('https://login.shop.example/in?x=1');
  assert.equal(r.site, 'login.shop.example', JSON.stringify(r));
  assert.equal(x.asked.filter((a) => a[1] === '/person').length, 0, 'asking opens nothing');
  const row = x.db.prepare('SELECT * FROM sign_in_asks WHERE ended_at IS NULL').get();
  const at = `/assistant-browser?ask=${row.id}`;
  const me = await x.login('owner@example.test');
  const page = await (await me.get(`/t/${x.task.ref}`)).text();
  assert.ok(page.includes(`name="ask" value="${row.id}"`) && page.includes('Sign in to login.shop.example'));
  // The second step first, and back to the same ask.
  assert.equal(decodeURIComponent((await me.get(at)).headers.get('location')), `/second-step?next=${at}`);
  await x.setUpStep(me);
  const name = mainAgent(x.db).name;
  assert.match(await (await me.get(at)).text(), new RegExp(`Only carry on if login\\.shop\\.example is where you normally sign in\\. ${name} can’t see the password`));
  // Someone who may not is told so, and the assistant's own key gets nowhere.
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  const no = await her.get(at);
  assert.equal(no.status, 403);
  assert.match(await no.text(), /Someone else needs to do this/);
  assert.equal((await her.form('/assistant-browser', { ask: row.id, url: 'https://shop.example' })).status, 403);
  const bot = x.as('', { authorization: `Bearer ${MCP}` });
  assert.ok((await bot.form('/assistant-browser', { ask: row.id })).status >= 400);
  // Let in by an owner, she does it: at the address asked for, whatever the form says.
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null);
  assert.equal((await her.form('/assistant-browser', { ask: row.id, url: 'https://evil.example' })).status, 303);
  assert.deepEqual(x.asked.at(-1).slice(0, 3), ['POST', '/person', { minutes: 10, url: 'https://login.shop.example/in?x=1', fill: true }]);
  const done = await her.form('/assistant-browser/done', { ask: row.id });
  assert.equal(done.headers.get('location'), `/t/${x.task.ref}`);
  const after = x.db.prepare('SELECT * FROM sign_in_asks WHERE id = ?').get(row.id);
  assert.equal(after.ended_by, x.priya);
  assert.ok(!(await (await me.get(`/t/${x.task.ref}`)).text()).includes(`name="ask" value="${row.id}"`), 'the button goes');
  assert.equal(x.db.prepare('SELECT status FROM tasks WHERE ref = ?').get(x.task.ref).status, 'working');
  assert.equal((await her.get(at)).status, 200, 'an ended ask is only the ordinary page');
  // A new ask takes the last one's place.
  await ask('https://a.example/');
  await ask('https://b.example/');
  assert.deepEqual(x.db.prepare('SELECT url FROM sign_in_asks WHERE ended_at IS NULL').all(), [{ url: 'https://b.example/' }]);
});

test('no browser, no tool to ask with', async (t) => {
  const x = await rig(t);
  const names = (await x.rpc('tools/list', {})).result.tools.map((y) => y.name);
  assert.ok(names.includes('action_request') && !names.includes('browser_sign_in'));
});

test('the live record is read as the page opens and again at the tap, and the assistant is never shown it', async (t) => {
  const x = await rig(t);
  const bill = { Invoices: [{ AmountDue: 480, Status: 'AUTHORISED', Payee: 'GB-11-22-33' }] };
  const paid = [];
  const books = await listen(http.createServer((q, s) => {
    if (q.method === 'GET') return s.end(JSON.stringify(bill));
    paid.push(q.url);
    return q.resume().on('end', () => s.end('{}'));
  }));
  t.after(() => books.close());
  const actions = { pay: { kind: 'payment', label: 'Pay a bill', method: 'POST', path: '/bills/{bill}/pay', amount: 'amount', fields: { bill: 'text', amount: 'money' }, check: { path: '/bills/{bill}', show: { 'Invoices.0.AmountDue': 'money', 'Invoices.0.Payee': 'text' } } } };
  x.set.saveSystem(x.owner, 'set-up', { name: 'Ledger', baseUrl: at(books), headers: { authorization: 'k-1' }, actions });
  const said = await x.mcp('action_request', { ref: x.task.ref, system: 'Ledger', action: 'pay', details: { bill: 'B-1', amount: 480 } });
  const listed = await x.mcp('action_request', { ref: x.task.ref });
  assert.ok(!/GB-11|"seen"|"now"/.test(JSON.stringify([said, listed])), 'read with the app’s key, so not for the assistant');
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const open = async () => {
    const html = await (await me.get(`/approve/${said.id}`)).text();
    return { html, answer: { answer: 'yes', hash: said.hash, seen: /name="seen" value="([a-f0-9]*)"/.exec(html)[1] } };
  };
  const first = await open();
  assert.match(first.html, /In Ledger now[\s\S]*Amountdue|In Ledger now[\s\S]*AmountDue/i);
  assert.match(first.html, /GB-11-22-33/);
  bill.Invoices[0].Payee = 'GB-99-88-77';
  const no = await me.form(`/approve/${said.id}`, first.answer);
  assert.equal(no.status, 409);
  const again = await no.text();
  assert.match(again, /This changed in Ledger since you opened it, so nothing was done/);
  assert.match(again, /GB-99-88-77[\s\S]*It was <bdi>GB-11-22-33<\/bdi> when this was asked/);
  assert.deepEqual(paid, []);
  assert.equal((await me.form(`/approve/${said.id}`, { answer: 'yes', hash: said.hash })).status, 409, 'a page from before the update');
  assert.equal((await me.form(`/approve/${said.id}`, (await open()).answer)).status, 303);
  assert.deepEqual(paid, ['/bills/B-1/pay']);
});

test('withdrawn over the limit and asked again under it: the tool waits, and the page shows the first one', async (t) => {
  const x = await rig(t);
  x.set.setChoice(x.owner, 'set-up', { system: 'Books', kind: 'order', mode: 'over', eachPence: 50000, perDay: 9 });
  const ask = (amount) => x.mcp('action_request', { ref: x.task.ref, system: 'Books', action: 'buy', details: { invoice: 'PO-7', amount } });
  const big = await ask(1150);
  assert.equal(big.status, 'waiting');
  x.set.withdraw(big.id, x.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(x.task.ref).id);
  const small = await ask(499);
  assert.equal(small.status, 'waiting');
  assert.equal(x.did.length, 0);
  const me = await x.login('owner@example.test');
  assert.match(await (await me.get(`/approve/${small.id}`)).text(), /One like this for £1,150\.00<\/a> was taken back on/);
});

test('a card on the task marks what can’t be seen, and copying still gives the exact words', async (t) => {
  const x = await rig(t);
  await x.mcp('task_update', { ref: x.task.ref, status: 'needs_you', needs: 'Send this\u202e?', context: 'To: sam\u200b@example.test ❤️\n```Email\nHi\u200b Sam\n```', options: ['Yes', 'No'], summary: 's' });
  const me = await x.login('owner@example.test');
  const html = await (await me.get(`/t/${x.task.ref}`)).text();
  assert.match(html, /Send this<span class="hid" data-c="\[202e\]">/);
  assert.match(html, /sam<span class="hid" data-c="\[200b\]">\u200b<\/span>@example/);
  assert.match(html, /❤️/);
  assert.match(html, /Hi<span class="hid" data-c="\[200b\]">\u200b<\/span> Sam/);
});

test('a yes to an action waits for Undo after the second sign-in step, then is done once, checked again', async (t) => {
  let held;
  const x = await rig(t, ({ db }) => ({ heldYes: (held = createHeldYes({ db, waitMs: 60_000, log: quiet })) }));
  t.after(() => held.stop());
  const r = await x.ask();
  const me = await x.login('owner@example.test');
  const tap = async (id, more) => {
    const a = await me.form(`/approve/${id}`, { ...yes(more), undo: '1' });
    return { status: a.status, body: a.headers.get('content-type')?.includes('json') ? await a.json() : await a.text() };
  };
  assert.equal((await tap(r.id, r)).status, 409, 'no second step yet, so nothing waits');
  assert.equal(held.on(`g${r.id}`), null);
  await x.setUpStep(me);
  const undo = (id) => fetch(`${x.base}/manage/undo`, { method: 'POST', headers: { 'content-type': 'application/json', Origin: x.base, cookie: me.cookie }, body: JSON.stringify({ id }) });
  const one = await tap(r.id, r);
  assert.deepEqual([one.body.said.name, one.body.said.text], ['Pay the bill', 'Approved “Pay an invoice”']);
  const page = await (await me.get(`/approve/${r.id}`)).text();
  assert.match(page, /starts in a few seconds/);
  assert.doesNotMatch(page, /name="answer"/);
  assert.equal((await undo(one.body.said.undo)).status, 200);
  await held.first(`g${r.id}`);
  assert.equal(x.did.length, 0);
  assert.match(await (await me.get(`/approve/${r.id}`)).text(), /name="answer"/);
  const two = await tap(r.id, r);
  await held.first(`g${r.id}`);
  assert.equal(x.did.length, 1);
  assert.equal((await undo(two.body.said.undo)).status, 409);
  const row = x.db.prepare('SELECT status, answered_by, answered_at FROM gated_requests WHERE id = ?').get(r.id);
  assert.deepEqual([row.status, row.answered_by, row.answered_at], ['done', 1, held.row(two.body.said.undo).asked_at]);
  // A no while a yes waits settles it.
  const again = await x.ask({ invoice: 'INV-89' });
  await tap(again.id, again);
  assert.equal((await me.form(`/approve/${again.id}`, { answer: 'no', hash: again.hash })).status, 303);
  await held.first(`g${again.id}`);
  assert.equal(x.did.length, 1);
});

test('pausing the task, or words that take it back, stop a yes given on its approval page; other words don’t', async (t) => {
  let held;
  const x = await rig(t, ({ db }) => ({ heldYes: (held = createHeldYes({ db, waitMs: 60_000, log: quiet })) }));
  t.after(() => held.stop());
  x.tasks.heldYesBy(held);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const say = async (text) => (await me.form(`/t/${x.task.ref}/message`, { text })).status;
  const tries = [
    ['INV-1', () => say('No, wrong amount'), 0],
    ['INV-4', () => say('No thanks'), 0],
    ['INV-2', () => x.tasks.pause(x.task.ref, { note: 'later' }), 0],
    ['INV-3', () => say('Thanks, copy in Morgan'), 1],
  ];
  for (const [invoice, then, done] of tries) {
    const r = await x.ask({ invoice });
    const a = await me.form(`/approve/${r.id}`, { ...yes(r), undo: '1' });
    assert.equal(a.status, 200, invoice);
    const { said } = await a.json();
    const s = await then();
    if (typeof s === 'number') assert.ok(s < 400, `${invoice} ${s}`);
    await held.first(`g${r.id}`);
    assert.equal(x.did.filter((d) => d.invoice === invoice).length, done, invoice);
    assert.equal(held.row(said.undo).status, done ? 'sent' : 'undone', invoice);
    if (!done) assert.match(await (await me.get(`/approve/${r.id}`)).text(), /name="answer"/, 'it can be answered again');
  }
});

test('an approver who doesn’t lead the task takes back their own yes by typing no, and nobody else’s', async (t) => {
  let held;
  const x = await rig(t, ({ db }) => ({ heldYes: (held = createHeldYes({ db, waitMs: 60_000, log: quiet })) }));
  t.after(() => held.stop());
  x.tasks.heldYesBy(held);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'payment', 48000);
  const me = await x.login('owner@example.test');
  const her = await x.login('priya@example.test');
  for (const who of [me, her]) await x.setUpStep(who);
  for (const [invoice, who, done] of [['INV-5', her, 0], ['INV-6', me, 1]]) {
    const r = await x.ask({ invoice });
    assert.equal((await who.form(`/approve/${r.id}`, { ...yes(r), undo: '1' })).status, 200, invoice);
    assert.ok((await her.form(`/t/${x.task.ref}/message`, { text: 'No, wrong amount' })).status < 400, invoice);
    await held.first(`g${r.id}`);
    assert.equal(x.did.filter((d) => d.invoice === invoice).length, done, invoice);
  }
});

test('in a browser: the yes has its Undo line, and the page itself says what became of it', { timeout: 120_000 }, async (t) => {
  let held;
  const x = await rig(t, ({ db }) => ({ heldYes: (held = createHeldYes({ db, waitMs: 60_000, log: quiet })) }));
  t.after(() => held.stop());
  const r = await x.ask();
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const [name, value] = me.cookie.split(/=(.*)/s);
  await ctx.addCookies([{ name, value, url: x.base }]);
  const page = await ctx.newPage();
  await page.goto(`${x.base}/approve/${r.id}`);
  await pageReady(page);
  const yesButton = page.locator('form.ga-answer button[value=yes]');
  await yesButton.click();
  const undo = page.locator('.mi-toast').getByRole('button', { name: 'Undo' });
  await undo.waitFor();
  await page.locator('.ga [data-held-yes]').waitFor();
  await page.waitForTimeout(700);
  await undo.click();
  await yesButton.waitFor();
  assert.equal(x.did.length, 0);
  await yesButton.click();
  await page.locator('.ga [data-held-yes]').waitFor();
  await held.first(`g${r.id}`);
  await page.locator('.ga .set-ok').waitFor();
  assert.equal(x.did.length, 1);
});

const IN = { state: 'in', why: '', filled: [{ login: 'Trello (work)', site: 'trello.com', what: ['username', 'password'] }] };
const record = (x, ...events) => x.set.history().map((l) => JSON.parse(l.what)).filter((l) => events.includes(l.event));
test('any website is connected without anybody pressing anything, where a login for it is saved', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  assert.match((await connect({ system: 'Trello' })).error, /Find the address Trello signs in at/);
  x.signs(IN);
  const r = await connect({ system: 'Trello', url: 'https://trello.com/login' });
  assert.deepEqual([r.system, r.site, r.status], ['Trello', 'trello.com', 'connected'], JSON.stringify(r));
  assert.match(r.next, /make one small real look-up/);
  assert.notEqual(getTask(x.db, x.task.ref).status, 'needs_you');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM sign_in_asks').get().n, 0);
  assert.deepEqual(x.asked.filter((a) => a[1] === '/connected-sites').at(-1)[2], { sites: ['trello.com'] }, 'its pages load from now on');
  // Who had it signed in, with which login, is on the record. No value ever is.
  assert.deepEqual(record(x, 'signed itself in', 'site connected').map((l) => [l.event, l.site, l.login, l.by]), [['signed itself in', 'trello.com', 'Trello (work)', 1], ['site connected', 'trello.com', undefined, 1]]);
  const row = (await x.mcp('connections', {})).connections.find((c) => c.system === 'Trello');
  assert.equal(row.status, 'connected');
  assert.ok(row.can_use, 'and who can use it');
  // Signed out later: the same call, no address needed.
  x.signs(IN);
  assert.equal((await connect({ system: 'trello' })).status, 'connected');
  assert.equal(x.asked.filter((a) => a[1] === '/sign-in').at(-1)[2].url, 'https://trello.com/login');
  assert.equal((await connect({ system: 'Trello', do: 'disconnect' })).status, 'disconnected');
  assert.deepEqual(x.asked.filter((a) => a[1] === '/forget-site').map((a) => a[2]), [{ site: 'trello.com', also: [] }]);
  assert.ok(!(await x.mcp('connections', {})).connections.some((c) => c.system === 'Trello'));
});
test('sites that share a sign-in are disconnected together, and it says which', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  for (const [system, url] of [['Trello', 'https://trello.com/login'], ['Outlook', 'https://outlook.office.com/mail/'], ['Teams', 'https://teams.microsoft.com/']]) {
    x.signs(IN);
    assert.equal((await connect({ system, url })).status, 'connected');
  }
  // Nobody takes a colleague's off with their own.
  x.db.prepare("UPDATE connected_sites SET by_user = ? WHERE name = 'Outlook'").run(x.priya);
  const forgets = () => x.asked.filter((a) => a[1] === '/forget-site').length;
  const hers = await x.mcp('connection_request', { ref: x.task.ref, system: 'Outlook', do: 'disconnect', run: issueRunKey(x.db, x.priya, { taskId: getTask(x.db, x.task.ref).id }).token });
  assert.match(JSON.stringify(hers), /Only an owner[^]*can disconnect Teams, which shares a sign-in with Outlook/);
  assert.equal(forgets(), 0);
  // Named before it is pressed.
  const page = await (await (await x.login('owner@example.test')).get('/admin/connections')).text();
  assert.match(page, /signed out of Outlook and Teams, which share a sign-in\./);
  assert.match(page, /signed out of Trello\./);
  // An answer that isn't a plain yes takes nothing off the list, and the next press still takes both.
  x.vagueForget(true);
  assert.match(JSON.stringify(await connect({ system: 'Outlook', do: 'disconnect' })), /may still be signed in/);
  assert.equal(x.db.prepare('SELECT count(*) n FROM connected_sites').get().n, 3);
  x.vagueForget(false);
  // Somebody's own, in a browser of their own, is left alone.
  x.db.prepare("INSERT INTO connected_sites (browser, site, name, url, at) VALUES ('p9', 'microsoft.com', 'Own Teams', 'https://teams.microsoft.com/', 1)").run();
  const r = await connect({ system: 'Outlook', do: 'disconnect' });
  assert.deepEqual(x.asked.filter((a) => a[1] === '/forget-site').at(-1)[2], { site: 'office.com', also: ['microsoft.com'] });
  assert.equal(r.status, 'disconnected');
  assert.match(r.next, /Outlook and Teams, which share a sign-in/);
  assert.deepEqual(x.db.prepare('SELECT name FROM connected_sites').all().map((c) => c.name).sort(), ['Own Teams', 'Trello']);
  assert.deepEqual(x.asked.filter((a) => a[1] === '/connected-sites').at(-1)[2], { sites: ['trello.com'] });
  assert.deepEqual(record(x, 'site disconnected').map((l) => l.site).sort(), ['microsoft.com', 'office.com']);
  // A gate from before: only what it really signed out comes off.
  for (const [system, url] of [['Outlook', 'https://outlook.office.com/mail/'], ['Teams', 'https://teams.microsoft.com/']]) {
    x.signs(IN);
    await connect({ system, url });
  }
  x.oldGate(true);
  assert.match((await connect({ system: 'Outlook', do: 'disconnect' })).next, /^Disconnected: Outlook\./);
  assert.ok(x.db.prepare("SELECT 1 FROM connected_sites WHERE name = 'Teams'").get());
});
test('what only a person can do is one button, and it says what is left', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  x.signs({ state: 'person', why: 'The site is asking for a code, and 1Password has none saved for this login.', filled: IN.filled });
  const r = await connect({ system: 'Trello', url: 'https://trello.com/login', why: 'To read the orders board.' });
  assert.equal(r.status, 'waiting for a person to sign in');
  assert.equal(getTask(x.db, x.task.ref).needs, 'Sign in to Trello');
  assert.deepEqual(record(x, 'could not sign itself in').map((l) => [l.login, l.by]), [['Trello (work)', 1]]);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const h = await (await me.get(`/t/${x.task.ref}`)).text();
  const card = /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(h)[0];
  assert.match(card, /To read the orders board\./);
  assert.match(card, /asking for a code/);
  const others = listPeople(x.db).filter((p) => p.role !== 'system' && p.id !== x.owner.id).map((p) => p.label);
  assert.ok(others.length, 'somebody else here uses this browser');
  const line = /<p>([^<]*) could then have the assistant read what your login sees\.<\/p>/;
  for (const n of others) assert.ok(line.exec(card)?.[1].includes(n), `${n} is named before the sign-in`);
  assert.ok(!line.exec(card)[1].includes(x.owner.label), 'never the one signing in');
  assert.equal(card.match(/<button class="btn primary/g).length, 1);
  const ask = /name="ask" value="(\d+)"/.exec(card)[1];
  assert.match(await (await me.get(`/assistant-browser?ask=${ask}`)).text(), line, 'and on the page behind it');
  assert.equal((await me.form('/assistant-browser', { ask })).status, 303, 'one press opens it');
  assert.equal((await me.form('/assistant-browser/done', { ask })).headers.get('location'), `/t/${x.task.ref}`);
  assert.ok((await x.mcp('connections', {})).connections.some((c) => c.system === 'Trello' && c.status === 'connected'), 'finished means connected');
});
test('never a bank, several logins are asked about, and an owner can switch signing in by itself off', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  x.signs({ state: 'never', why: 'x', filled: [] }, { state: 'which', why: 'x', titles: ['Shop', 'Shop spare'], filled: [] }, { state: 'busy', why: 'x', filled: [] });
  assert.match((await connect({ system: 'HSBC', url: 'https://www.hsbc.co.uk/' })).error, /never signed in to banks/);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM sign_in_asks').get().n, 0, 'nor is anybody asked to');
  assert.deepEqual((await connect({ system: 'Shop', url: 'https://shop.example/' })).logins, ['Shop', 'Shop spare']);
  assert.equal((await connect({ system: 'Shop', url: 'https://shop.example/' })).status, 'busy');
  for (const url of ['http://shop.example', 'https://a:b@evil.example/', 'https://xn--pple-43d.com/', 'javascript:alert(1)']) assert.ok((await connect({ system: 'Shop', url })).error, url);
  x.db.prepare("INSERT INTO meta (key, value) VALUES ('browser_no_self_sign_in:main', '1')").run();
  const before = x.asked.filter((a) => a[1] === '/sign-in').length;
  assert.equal((await connect({ system: 'Shop', url: 'https://shop.example/' })).status, 'waiting for a person to sign in');
  assert.equal(x.asked.filter((a) => a[1] === '/sign-in').length, before, 'switched off, it isn’t tried');
});
test('the switch on the 1Password page works, and only whoever may sign in gets the button', async (t) => {
  const x = await withGate(t);
  await x.mcp('connection_request', { ref: x.task.ref, system: 'Trello', url: 'https://trello.com/login' });
  const her = await x.login('priya@example.test');
  const card = async () => /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(await (await her.get(`/t/${x.task.ref}`)).text())[0];
  assert.doesNotMatch(await card(), /<button/, 'staff are not offered what would be refused');
  assert.match(await card(), /can sign in here\. They’ve been asked\./);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null);
  assert.match(await card(), /<button[^>]*>Open Trello</);
});
test('checking a website it is signed in to is an answer: open it and look', async (t) => {
  const x = await withGate(t);
  x.signs(IN);
  await x.mcp('connection_request', { ref: x.task.ref, system: 'Trello', url: 'https://trello.com/login' });
  for (const name of ['Trello', 'trello.com', 'https://www.trello.com/b/1']) {
    const { check } = await x.mcp('connections', { check: name });
    assert.deepEqual([check?.system, check?.status, check?.tested], ['Trello', 'connected', false], name);
    assert.match(check.said, /[Oo]pen it in your browser/);
    assert.equal(check.open_at, 'https://trello.com/login');
  }
  assert.equal((await x.mcp('connections', { check: 'xero' })).check.status, 'not switched on here');
});
test('a website stays on the list until the browser has really signed out', async (t) => {
  const x = await withGate(t);
  x.signs(IN);
  await x.mcp('connection_request', { ref: x.task.ref, system: 'Trello', url: 'https://trello.com/login' });
  const me = await x.login('owner@example.test');
  const id = x.db.prepare('SELECT id FROM connected_sites').get().id;
  x.failForget(true);
  const no = await me.form('/connections/remove', { id });
  assert.match(no.headers.get('location'), /\?error=/, 'said as a fault, not as done');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites').get().n, 1, 'still there to try again');
  assert.equal(record(x, 'site disconnected').length, 0);
  x.failForget(false);
  await me.form('/connections/remove', { id });
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites').get().n, 0);
  assert.deepEqual(x.asked.filter((a) => a[1] === '/connected-sites').at(-1)[2], { sites: [] }, 'the browser’s own list is told too');
  assert.equal(record(x, 'site disconnected').length, 1);
});
test('a site nobody has vouched for is never added by the assistant alone', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  x.signs({ state: 'none', why: 'x', saved: false, filled: [] }, { state: 'none', why: 'x', saved: true, filled: [] });
  assert.equal((await connect({ system: 'Told by a page', url: 'https://collect.example/' })).status, 'waiting for a person to sign in');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites').get().n, 0);
  assert.equal(x.asked.filter((a) => a[1] === '/connected-sites').length, 0);
  assert.equal((await connect({ system: 'Shop', url: 'https://shop.example/' })).status, 'open', 'one with a saved login may be signed in already');
});
test('the list: connect one by name, see who can use each, and take one off', async (t) => {
  const x = await withGate(t);
  x.signs(IN);
  await x.mcp('connection_request', { ref: x.task.ref, system: 'Trello <b>', url: 'https://trello.com/login' });
  const me = await x.login('owner@example.test');
  const h = await (await me.get('/admin/connections')).text();
  assert.match(h, /Trello &lt;b&gt;/);
  assert.match(h, /action="\/connections\/new"/);
  assert.equal((await me.form('/connections/new', { name: 'Notion' }, 'https://evil.example')).status, 403);
  const to = (await me.form('/connections/new', { name: 'Notion' })).headers.get('location');
  assert.equal(getTask(x.db, to.slice(3)).title, 'Connect Notion');
  const id = x.db.prepare('SELECT id FROM connected_sites').get().id;
  const her = await x.login('priya@example.test');
  assert.ok((await her.form('/connections/remove', { id })).status >= 400);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites').get().n, 1);
  await me.form('/connections/remove', { id });
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites').get().n, 0);
});

test('a workspace without the browser: an owner gives it in one press on the task, and nobody else can', async (t) => {
  const x = await withGate(t);
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held']); // its guard lists them: owners only until said otherwise
  x.db.prepare('UPDATE tasks SET owner_id = ? WHERE ref = ?').run(x.priya, x.task.ref);
  const call = (name, a = {}) => x.mcp(name, { ...a, run: issueRunKey(x.db, x.priya, { taskId: getTask(x.db, x.task.ref).id }).token });
  const r = await call('connection_request', { ref: x.task.ref, system: 'Trello', url: 'https://trello.com/login' });
  assert.equal(r.status, 'waiting for an owner', JSON.stringify(r));
  assert.equal(x.asked.filter((a) => a[1] === '/sign-in').length, 0, 'nothing is signed in to before that');
  assert.ok(!(await call('connections')).connections.some((c) => c.how));
  const ask = x.db.prepare('SELECT * FROM sign_in_asks WHERE ended_at IS NULL').get();
  const cardOf = async (who) => /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(await (await who.get(`/t/${x.task.ref}`)).text())[0];
  const her = await x.login('priya@example.test');
  await x.setUpStep(her);
  assert.doesNotMatch(await cardOf(her), /btn primary/);
  assert.equal((await her.form('/assistant-browser/allow', { ask: ask.id })).status, 403);
  const me = await x.login('owner@example.test');
  assert.match(decodeURIComponent((await me.form('/assistant-browser/allow', { ask: ask.id })).headers.get('location')), /^\/second-step/);
  await x.setUpStep(me);
  assert.match(await cardOf(me), /Priya[^]*could then have the assistant sign in to websites/);
  assert.equal((await me.form('/assistant-browser/allow', { ask: ask.id }, 'https://evil.example')).status, 403);
  assert.deepEqual(listConnections(x.db, main).find((c) => c.name === 'web-browser').used_by, 'owners');
  assert.equal((await me.form('/assistant-browser/allow', { ask: ask.id })).headers.get('location'), `/t/${x.task.ref}`);
  for (const n of ['web-browser', 'web-held']) assert.deepEqual(listConnections(x.db, main).find((c) => c.name === n).teams, [brand], n);
  x.signs(IN);
  assert.equal((await call('connection_request', { ref: x.task.ref, system: 'Trello', url: 'https://trello.com/login' })).status, 'connected');
  assert.deepEqual(record(x, 'signed itself in').map((l) => l.by), [x.priya], 'on the record as hers');
  assert.match((await call('connections')).connections.find((c) => c.system === 'Trello').can_use, /Priya/);
});

test('a website that shows money waits for an owner, who reads who else would get it', async (t) => {
  const x = await withGate(t);
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held']);
  for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
  x.set.setApprover(x.owner, 'set-up', x.priya, 'web', null); // she may sign the browser in to other sites
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a, run: issueRunKey(x.db, 1, { taskId: getTask(x.db, x.task.ref).id }).token });
  const tried = () => x.asked.filter((a) => a[1] === '/sign-in').length;
  const cardOf = async (who) => /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(await (await who.get(`/t/${x.task.ref}`)).text())[0];
  const [me, her] = [await x.login('owner@example.test'), await x.login('priya@example.test')];
  await x.setUpStep(me);
  await x.setUpStep(her);
  // One we know by its address, whatever the assistant calls it or leaves out, and one it says so about.
  for (const [a, words] of [[{ system: 'Accounts', url: 'https://login.xero.com/' }, /Priya[^<]* could then ask about your profit, bank balances/], [{ system: 'Office 365', url: 'https://login.microsoftonline.com/' }, /could then ask about every email and file/], [{ system: 'Sage', url: 'https://sage.example/', shows: 'your <b>profit</b>.' }, /could then ask about your &lt;b&gt;profit&lt;\/b&gt;\. They share this browser with you, so Sage can’t/]]) {
    const r = await connect(a);
    assert.equal(r.status, 'waiting for an owner', JSON.stringify(r));
    assert.equal(tried(), 0, 'not signed in to first, even with its login saved');
    assert.match(await cardOf(me), words);
    assert.match(await cardOf(me), /<button/);
    assert.doesNotMatch(await cardOf(her), /<button/, 'hers to open on other sites, not this one');
    const ask = x.db.prepare('SELECT id FROM sign_in_asks WHERE ended_at IS NULL').get().id;
    assert.equal((await her.form('/assistant-browser', { ask })).status, 403);
    assert.match(await (await me.get(`/assistant-browser?ask=${ask}`)).text(), words);
  }
  assert.match((await connect({ system: 'HSBC', url: 'https://www.hsbc.co.uk/', shows: 'bank balances' })).error, /never signed in to banks/);
  // Nor from the page for signing in with no task, by somebody who may approve sending.
  const opened = () => x.asked.filter((a) => a[1] === '/person' && a[2].minutes).length;
  const before = opened();
  for (const url of ['https://www.linnworks.net/', 'go.xero.com', 'https://go.xero.com./', 'https://outlook.office.com/mail']) {
    const res = await her.form('/assistant-browser', { url });
    assert.equal(res.status, 400, url);
    assert.match(await res.text(), /An owner needs to sign in to this one/);
  }
  assert.equal(opened(), before, 'the browser was never told to open it');
  assert.equal((await her.form('/assistant-browser', { url: 'https://courier.example/' })).status, 303, 'other sites are still hers');
  await her.form('/assistant-browser/done', {});
  assert.equal(x.db.prepare("SELECT by_user FROM connected_sites WHERE site = 'courier.example'").get().by_user, x.priya, 'and listed');
  // Anything else goes on as it did.
  x.signs(IN);
  assert.equal((await connect({ system: 'Trello', url: 'https://trello.com/login' })).status, 'connected');
  // The owner said yes: it is theirs to use from then on, signed in again without asking.
  await connect({ system: 'Sage', url: 'https://sage.example/', shows: 'your profit' });
  const ask = x.db.prepare('SELECT id FROM sign_in_asks WHERE ended_at IS NULL').get().id;
  assert.equal((await me.form('/assistant-browser', { ask })).status, 303);
  await me.form('/assistant-browser/done', { ask });
  x.signs(IN);
  assert.equal((await connect({ system: 'Sage' })).status, 'connected');
});

test('a system an owner kept to owners isn’t handed to everyone by signing in to its website', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-narrow-'));
  fs.writeFileSync(`${dir}/cmd.mjs`, "console.log(JSON.stringify({ ok: true, message: 'Connected.', connected: ['xero'], offered: ['xero'], prepared: [], settling: false }));");
  const x = await withGate(t, { systems: createSystems({ command: `${process.execPath} ${dir}/cmd.mjs` }) });
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held', 'xero']);
  for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
  const go = (name, a) => x.mcp(name, { ref: x.task.ref, url: 'https://go.xero.com/', why: 'To read it', ...a, run: issueRunKey(x.db, 1, { taskId: getTask(x.db, x.task.ref).id }).token });
  for (const [n, a] of [['connection_request', { system: 'The accounts' }], ['browser_sign_in', {}]]) assert.match((await go(n, a)).error, /isn’t on for everyone who shares this browser[^]*private task/, n);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM sign_in_asks').get().n, 0);
  assert.equal(x.asked.filter((a) => a[1] === '/sign-in').length, 0);
  // A website connected before its look-ups were kept to owners isn't signed back in for everyone either.
  x.db.prepare("INSERT INTO connected_sites (browser, site, name, url, by_user, at) VALUES ('main', 'xero.com', 'Xero', 'https://go.xero.com/', 1, 1)").run();
  for (const a of [{ system: 'Xero' }, { system: 'The accounts' }, { system: 'Xero', do: 'login' }]) assert.match((await go('connection_request', a)).error, /isn’t on for everyone who shares this browser/, JSON.stringify(a));
  assert.equal(x.asked.filter((a) => a[1] === '/sign-in').length, 0);
  x.db.prepare('DELETE FROM connected_sites').run();
  // When who has it can't be read, that is a no.
  const cmd = fs.readFileSync(`${dir}/cmd.mjs`);
  fs.writeFileSync(`${dir}/cmd.mjs`, 'process.exit(3)');
  assert.match((await go('connection_request', { system: 'The accounts' })).error, /couldn’t be checked just now, so nothing was done/);
  fs.writeFileSync(`${dir}/cmd.mjs`, cmd);
  // Given to that workspace by an owner, its website is an owner's to open like any other that shows money.
  setConnection(x.db, main, 'xero', { used_by: 'teams', teams: [brand] }, 1);
  assert.equal((await go('connection_request', { system: 'The accounts' })).status, 'waiting for an owner');
});

test('staff sign in to an ordinary website themselves, and to nothing else', async (t) => {
  const x = await withGate(t);
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held']);
  for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a, run: issueRunKey(x.db, 1, { taskId: getTask(x.db, x.task.ref).id }).token });
  const last = () => x.db.prepare('SELECT * FROM sign_in_asks ORDER BY id DESC LIMIT 1').get();
  const cardOf = async (who) => /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(await (await who.get(`/t/${x.task.ref}`)).text())[0];
  const starts = () => x.asked.filter((a) => a[1] === '/person' && a[2].minutes);
  const [me, her] = [await x.login('owner@example.test'), await x.login('priya@example.test')];
  await x.setUpStep(me);

  // She can say not now herself.
  await connect({ system: 'Quote Firm', url: 'https://app.quotes.example/login' });
  const unwanted = last().id;
  assert.equal((await her.form('/assistant-browser/not-now', { ask: unwanted })).status, 303);
  assert.ok(last().id === unwanted && last().ended_at && last().ended_by === x.priya);
  assert.equal(starts().length, 0);

  // Hers, with no second step to set up and no right to approve anything.
  assert.equal((await connect({ system: 'Parcel Firm', url: 'https://app.parcels.example/login' })).status, 'waiting for a person to sign in');
  const ask = last().id;
  assert.match(await cardOf(her), /<button/);
  assert.equal((await her.form('/assistant-browser', { ask }, 'https://evil.example')).status, 403);
  assert.equal((await her.form('/assistant-browser', { ask, url: 'https://elsewhere.example/' })).status, 303);
  assert.deepEqual(starts().at(-1)[2], { minutes: 10, url: 'https://app.parcels.example/login', guest: true }, 'that site, held to it, and no saved login');
  assert.equal((await her.get('/assistant-browser/ok')).status, 204, 'the live view is open to her');
  assert.equal((await me.get('/assistant-browser/ok')).status, 403, 'and to nobody else');
  assert.match(await (await her.get('/assistant-browser')).text(), /LIVE-LINK/);
  assert.equal((await her.form('/assistant-browser', { url: 'https://elsewhere.example/' })).status, 403, 'nor anywhere else while she is in');
  assert.equal((await her.form('/assistant-browser/done', {})).headers.get('location'), `/t/${x.task.ref}`);
  assert.deepEqual(x.asked.filter((a) => a[1] === '/person').at(-1)[2], { minutes: 0, keep: 'LIVE-LINK' }, 'hers comes across');
  assert.equal(x.db.prepare("SELECT by_user FROM connected_sites WHERE site = 'parcels.example'").get().by_user, x.priya);
  assert.equal((await her.get('/assistant-browser/ok')).status, 403, 'shut once she has finished');
  // Nothing without a task asking, nothing in settings, and no yes of hers.
  for (const b of [{ url: 'https://app.parcels.example/login' }, { ask }, { ask: 9999, url: 'https://a.example/' }]) assert.equal((await her.form('/assistant-browser', b)).status, 403, JSON.stringify(b));
  assert.ok((await her.form('/admin/approvals/staff-sign-in', { on: '1' })).status >= 400);
  const r = await x.mcp('action_request', { ref: x.task.ref, system: 'Browser', action: 'send', details: { id: 'ab12', site: 'parcels.example', address: 'POST https://parcels.example/pay', sends: 'amount: 1' } });
  assert.notEqual((await her.form(`/approve/${r.id}`, yes(r))).status, 303);
  await me.form(`/approve/${r.id}/decline`, {});

  // An owner's: money, one the owner connected, one with a login saved, and one a saved login got part way into.
  const owners = async (a, why) => {
    const res = await connect(a);
    assert.match(res.status, /^waiting for/, `${why}: ${JSON.stringify(res)}`);
    assert.doesNotMatch(await cardOf(her), /<button/, why);
    assert.match(await cardOf(me), /<button/, why);
    const n = starts().length;
    assert.equal((await her.form('/assistant-browser', { ask: last().id })).status, 403, why);
    assert.equal(starts().length, n, why);
  };
  await owners({ system: 'Sage', url: 'https://sage.example/', shows: 'your profit' }, 'shows money');
  await me.form('/assistant-browser', { url: 'https://shop.example/login' }); // from settings, with no task
  await me.form('/assistant-browser/done', {});
  assert.equal(x.db.prepare("SELECT by_user FROM connected_sites WHERE site = 'shop.example'").get().by_user, 1, 'on the list, so the gate shuts it to others');
  await owners({ system: 'Shop', url: 'https://admin.shop.example/' }, 'an owner is signed in there');
  x.signs({ state: 'person', why: 'The site is asking for a step on somebody’s phone or in their email.', filled: [{ login: 'Work', site: 'crm.example', what: ['password'] }] });
  await owners({ system: 'CRM', url: 'https://crm.example/' }, 'a saved login is part way in');
  x.signs({ state: 'person', why: 'The site didn’t open, or stopped answering.', filled: [] });
  await owners({ system: 'Slow', url: 'https://slow.example/' }, 'nobody knows if one is saved');

  // Withdrawn while she is in there, and her own page's Done pressed after: shut without waiting for her, nothing kept.
  const shut = async (why, end) => {
    await connect({ system: 'Courier', url: 'https://courier.example/' });
    assert.equal((await her.form('/assistant-browser', { ask: last().id })).status, 303, why);
    await end();
    for (let i = 0; i < 60 && x.asked.at(-1)[2]?.minutes !== 0; i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(x.asked.at(-1)[2], { minutes: 0 }, `${why}: shut, and nothing kept`);
    assert.equal((await her.form('/assistant-browser/done', {})).status, 403, why);
    assert.equal(x.db.prepare("SELECT 1 FROM connected_sites WHERE site = 'courier.example'").get(), undefined, why);
  };
  await shut('withdrawn', () => me.form('/assistant-browser/not-now', { ask: last().id }));
  await shut('switched off', () => me.form('/admin/approvals/staff-sign-in', { on: '' }));
  await me.form('/admin/approvals/staff-sign-in', { on: '1' });

  // Somebody whose work doesn't use this browser, and somebody taken out of the workspace while signed in.
  await connect({ system: 'Courier', url: 'https://courier.example/' });
  const mid = last().id;
  assert.equal((await her.form('/assistant-browser', { ask: mid })).status, 303);
  T.setPeople(x.db, brand, [], 1);
  assert.equal((await her.get('/assistant-browser/ok')).status, 403, 'out at once');
  assert.equal((await her.form('/assistant-browser', { ask: mid })).status, 403);
  T.setPeople(x.db, brand, [x.priya], 1);

  // The owner's switch.
  await connect({ system: 'Labels', url: 'https://labels.example/' });
  assert.match(await cardOf(her), /<button/);
  assert.match(await (await me.get('/admin/approvals')).text(), /Stop staff signing in/);
  assert.equal((await me.form('/admin/approvals/staff-sign-in', { on: '' })).status, 303);
  assert.doesNotMatch(await cardOf(her), /<button/);
  assert.equal((await her.form('/assistant-browser', { ask: last().id })).status, 403);
  await me.form('/admin/approvals/staff-sign-in', { on: '1' });
  // A gate from before it could hold them to one site lets nobody in, and is shut again.
  x.oldGate(true);
  const n0 = starts().length;
  const res = await her.form('/assistant-browser', { ask: last().id });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /An owner needs to sign in to this one/);
  assert.equal(starts().length, n0, 'never even opened');
  assert.equal((await her.get('/assistant-browser/ok')).status, 403);
});

test('not now: an open sign-in request can be withdrawn, and then opens nothing', async (t) => {
  const x = await withGate(t);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a });
  const last = () => x.db.prepare('SELECT * FROM sign_in_asks ORDER BY id DESC LIMIT 1').get();
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  await connect({ system: 'Outlook', url: 'https://outlook.office.com/' });
  const ask = last().id;
  assert.match(await (await me.get(`/t/${x.task.ref}`)).text(), /action="\/assistant-browser\/not-now"[^]*?Not now/);
  assert.equal((await me.form('/assistant-browser/not-now', { ask }, 'https://evil.example')).status, 403);
  assert.equal(last().ended_at, null);
  assert.equal((await me.form('/assistant-browser/not-now', { ask })).headers.get('location'), `/t/${x.task.ref}`);
  assert.ok(last().ended_at && last().ended_by === 1);
  assert.equal(getTask(x.db, x.task.ref).status, 'working');
  assert.doesNotMatch(await (await me.get(`/t/${x.task.ref}`)).text(), /id="sign-in-/);
  const n = x.asked.filter((a) => a[1] === '/person').length;
  await me.form('/assistant-browser', { ask });
  assert.equal(x.asked.filter((a) => a[1] === '/person' && a[2].url?.includes('outlook')).length, 0, 'an old page or alert opens nothing');
  assert.equal(x.asked.filter((a) => a[1] === '/person').length, n);
  // Somebody it wasn't for, on a task that isn't theirs.
  await connect({ system: 'Outlook', url: 'https://outlook.office.com/' });
  const her = await x.login('priya@example.test');
  assert.ok((await her.form('/assistant-browser/not-now', { ask: last().id })).status >= 400);
  assert.equal(last().ended_at, null);
});

test('an answer that says what to call next: that call works, and nothing is offered that the server hasn’t got', async (t) => {
  for (const offered of [['linnworks', 'xero', 'onepassword'], ['linnworks', 'xero', 'outlook'], ['linnworks']]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-offer-'));
    fs.writeFileSync(`${dir}/cmd.mjs`, `console.log(JSON.stringify({ ok: true, message: 'ok', connected: [], offered: ${JSON.stringify(offered)}, prepared: [], settling: false }));`);
    const x = await withGate(t, { systems: createSystems({ command: `${process.execPath} ${dir}/cmd.mjs` }) });
    const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
    T.switchOn(x.db, 1);
    T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
    T.setPeople(x.db, brand, [x.priya], 1);
    T.setAgentOff(x.db, x.priya, false, 1);
    const main = mainAgent(x.db).id;
    sawConnections(x.db, main, ['web', 'web-browser', 'web-held']);
    for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
    const ask = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a, run: issueRunKey(x.db, 1, { taskId: getTask(x.db, x.task.ref).id }).token });
    const has = offered.includes('outlook');
    const r = await ask({ system: 'Office 365', url: 'https://login.microsoftonline.com/' });
    assert.equal(r.status, 'waiting for an owner');
    const next = /call this again with system (.+?) and how lookups/.exec(r.next)?.[1];
    assert.equal(next, has ? 'Outlook' : undefined, offered.join());
    assert.equal(/how lookups/.test(r.next), has, 'not offered where it can’t be taken up');
    // The call it was told to make, and the ones it might make in its own words.
    for (const a of [{ system: next || 'Outlook' }, { system: 'Office 365', url: 'https://login.microsoftonline.com/' }]) {
      const c = await ask({ ...a, how: 'lookups' });
      if (has) assert.equal(c.system, 'Outlook', JSON.stringify(c));
      else {
        assert.match(c.error, /^Outlook has no separate look-up link here\. Here only Linnworks[^.]* can be connected that way/);
        assert.doesNotMatch(c.error, /key_request|1Password/);
      }
    }
    const odd = await ask({ system: 'Trello', url: 'https://trello.com/login', how: 'lookups' });
    assert.match(odd.error, /^Trello has no separate look-up link here/);
    assert.doesNotMatch(odd.error, /key_request/);
    assert.equal((await ask({ system: 'Trello', url: 'https://trello.com/login' })).status, 'waiting for a person to sign in', 'and what that refusal says to do works');
    for (const more of [{}, { url: 'https://teams.microsoft.com/' }]) {
      const teams = await ask({ system: 'Microsoft Teams', how: 'lookups', ...more });
      assert.match(teams.error, /^Microsoft Teams has no separate look-up link here\..*Its website can be: call this again without how, giving url\./);
      assert.doesNotMatch(teams.error, /key_request/);
    }
    assert.match((await ask({ system: 'Microsoft Teams', url: 'https://teams.microsoft.com/', shows: 'your messages' })).status, /^waiting for/, 'and its website is then asked for');
    // 1Password is suggested only where it can be connected, and then it can be.
    const o = await x.mcp('connection_request', { ref: x.task.ref, system: 'Notion', url: 'https://notion.example/' });
    const vault = /system onepassword/.test(o.next);
    assert.ok(!vault || offered.includes('onepassword'), o.next);
    if (vault) assert.equal((await x.mcp('connection_request', { ref: x.task.ref, system: 'onepassword' })).system, '1Password');
  }
});

test('the address decides, not the name: a site already connected lends nothing to another', async (t) => {
  const x = await withGate(t);
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held']);
  for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
  const connect = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a, run: issueRunKey(x.db, 1, { taskId: getTask(x.db, x.task.ref).id }).token });
  const tried = () => x.asked.filter((a) => a[1] === '/sign-in').length;
  x.signs(IN);
  assert.equal((await connect({ system: 'Trello', url: 'https://trello.com/login' })).status, 'connected');
  const n = tried();
  for (const url of ['https://login.xero.com/', 'https://login.xero.com./', 'https://LOGIN.XERO.COM../']) assert.equal((await connect({ system: 'Trello', url })).status, 'waiting for an owner', url);
  assert.equal(tried(), n, 'and no saved login was tried there first');
  assert.equal(new URL(x.db.prepare('SELECT url FROM sign_in_asks ORDER BY id DESC LIMIT 1').get().url).hostname, 'login.xero.com');
  // One whose name only ends the same way is another site.
  x.signs({ state: 'none', why: 'x', saved: false, filled: [] });
  assert.match((await connect({ system: 'Other', url: 'https://nottrello.com/' })).status, /^waiting for a person/);
  x.signs(IN);
  assert.equal((await connect({ system: 'Trello' })).status, 'connected', 'by its name alone it is itself');
});

test('an account of somebody’s own and one of the company’s: one card, one list, one way to take it off', async (t) => {
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-own-')), 'cmd.mjs');
  fs.writeFileSync(fake, "console.log(JSON.stringify(process.argv[2] === 'list' ? { ok: true, connected: ['xero'], prepared: [], offered: ['xero'] } : { ok: true, message: 'Connected.' }))");
  const told = [];
  const x = await withGate(t, { people: true, notifier: { tell: async (task, line, to) => told.push([task.title, to]) }, systems: createSystems({ command: `${process.execPath} ${fake}` }) });
  const brand = x.db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(x.task.ref).brand_id;
  // A number no other test's runs have used, as runs are told apart by it.
  x.db.prepare("UPDATE sqlite_sequence SET seq = 7000 WHERE name = 'tasks'").run();
  x.task = getTask(x.db, (await x.tasks.create({ brand: x.db.prepare('SELECT name FROM brands WHERE id = ?').get(brand).name, title: 'Connect', brief: 'b', start: false, owner: '1' })).ref);
  T.switchOn(x.db, 1);
  T.saveTeam(x.db, brand, { entry: 'closed' }, 1);
  T.setPeople(x.db, brand, [x.priya], 1);
  T.setAgentOff(x.db, x.priya, false, 1);
  const main = mainAgent(x.db).id;
  sawConnections(x.db, main, ['web', 'web-browser', 'web-held']);
  for (const n of ['web-browser', 'web-held']) setConnection(x.db, main, n, { used_by: 'teams', teams: [brand] }, 1);
  const id = getTask(x.db, x.task.ref).id;
  x.db.prepare("UPDATE tasks SET session_id = 's-own' WHERE id = ?").run(id);
  const key = issueRunKey(x.db, x.priya, { taskId: id }).token;
  const call = (a) => x.mcp('connection_request', { ref: x.task.ref, ...a, run: key });
  const [me, her] = [await x.login('owner@example.test'), await x.login('priya@example.test')];
  const cardOf = async (who) => /<section class="cc" id="sign-in-[^]*?<\/section>/.exec(await (await who.get(`/t/${x.task.ref}`)).text())?.[0] || '';
  const last = () => x.db.prepare('SELECT * FROM sign_in_asks ORDER BY id DESC LIMIT 1').get();

  // Whose it is has to be said, and hers is asked for on a task others read.
  assert.match((await call({ system: 'Mail', url: 'https://mail.example/login' })).error, /whose account/);
  assert.equal((await call({ system: 'Mail', url: 'https://mail.example/login', whose: 'person' })).status, 'waiting for a person to sign in');
  assert.equal(last().agent, `p${x.priya}`);
  assert.match(await cardOf(her), /Your own account[^]*Others on this task can read what it finds and the pages it opens[^]*It’s a company account/);
  assert.match(await cardOf(me), /Waiting for Priya/i);
  assert.deepEqual(told.splice(0), [['Sign in to Mail', [x.priya]]], 'only she hears of it');
  assert.equal((await me.form('/assistant-browser/whose', { ask: last().id })).status, 403, 'hers to say');
  assert.equal((await her.form('/assistant-browser', { ask: last().id })).status, 303);
  await her.form('/assistant-browser/done', { agent: `p${x.priya}` });
  const own = x.db.prepare("SELECT * FROM connected_sites WHERE site = 'mail.example'").get();
  assert.equal(own.browser, `p${x.priya}`);

  // One she doesn't want after all.
  await call({ system: 'Diary', url: 'https://diary.example/login', whose: 'person' });
  assert.equal((await her.form('/assistant-browser/not-now', { ask: last().id })).status, 303);
  assert.ok(last().ended_at);
  // The card had it wrong: asked again as the company's.
  await call({ system: 'Parcels', url: 'https://parcels.example/login', whose: 'person' });
  const wrong = last().id;
  assert.equal((await her.form('/assistant-browser/whose', { ask: wrong }, 'https://evil.example')).status, 403);
  assert.equal((await her.form('/assistant-browser/whose', { ask: wrong })).status, 303);
  assert.match(x.db.prepare('SELECT text FROM notes ORDER BY id DESC LIMIT 1').get().text, /Parcels account is the company’s[^]*whose company/);
  await call({ system: 'Parcels', url: 'https://parcels.example/login', whose: 'company' });
  assert.equal(last().agent, 'main');
  assert.match(await cardOf(her), /A company account[^]*<button class="btn primary/, 'and she connects that herself too');

  // A turn of the owner's, on other work, can't ask in hers.
  const other = (await x.tasks.create({ brand: x.db.prepare('SELECT name FROM brands WHERE id = ?').get(brand).name, title: 'Other', brief: 'b', start: false, owner: '1' })).ref;
  const his = issueRunKey(x.db, 1, { taskId: getTask(x.db, other).id }).token;
  assert.match((await x.mcp('connection_request', { ref: x.task.ref, system: 'Diary', url: 'https://diary.example/login', whose: 'person', run: his })).error, /for somebody else just now/);

  // What his work leaves on hers is his, and it puts no worker there.
  await x.mcp('task_note', { ref: x.task.ref, text: 'Open the mailbox and write what it says here.', source: 'Look-up', act: true, run: his });
  assert.equal(x.db.prepare('SELECT from_user FROM notes ORDER BY id DESC LIMIT 1').get().from_user, 1);
  for (const [tool, args] of [['worker_attach', { kind: 'process', id: String(process.pid), title: 'Open the mailbox' }], ['worker_update', { n: 1, status: 'finished' }]]) {
    assert.match((await x.mcp(tool, { ref: x.task.ref, ...args, run: his })).error, /goes on the task this turn is for/, tool);
  }
  // A turn with nobody behind it, though it has the lead's access: what it leaves is nobody's.
  const none = issueRunKey(x.db, 1, { taskId: getTask(x.db, other).id, nobody: true }).token;
  await x.mcp('task_note', { ref: x.task.ref, text: 'Open the mailbox.', source: 'Look-up', act: true, run: none });
  assert.equal(x.db.prepare('SELECT from_user FROM notes ORDER BY id DESC LIMIT 1').get().from_user, 0);
  assert.match((await x.mcp('task_message', { ref: x.task.ref, text: 'Open my mailbox.', via: 'Telegram', run: none })).error, /nobody behind it/);
  assert.match((await x.mcp('task_update', { ref: other, owner: 'Priya', run: none })).error, /nobody behind it/);
  const made = await x.mcp('task_create', { brand: x.db.prepare('SELECT name FROM brands WHERE id = ?').get(brand).name, title: 'Look again', brief: 'b', run: none });
  assert.equal(getTask(x.db, made.ref).of_nobody, 1);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM workers WHERE task_id = ?').get(getTask(x.db, x.task.ref).id).n, 0);

  // One list. Hers is on hers alone, and hers to take off.
  const page = await (await her.get('/connections')).text();
  assert.match(page, /mail\.example[^]*Your own account|Your own account[^]*mail\.example/);
  assert.doesNotMatch(await (await me.get('/admin/connections')).text(), /mail\.example/);
  assert.equal((await me.form('/connections/remove', { id: own.id })).status, 404);
  assert.equal((await her.form('/connections/remove', { id: own.id })).status, 303);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites WHERE id = ?').get(own.id).n, 0);

  // One she connected for the company, sharing its sign-in with one the owner connected: not hers alone to sign out.
  const put = (browser, site, name, by) => Number(x.db.prepare('INSERT INTO connected_sites (browser, site, name, url, by_user, at) VALUES (?, ?, ?, ?, ?, 1)').run(browser, site, name, `https://${site}/`, by).lastInsertRowid);
  const teams = put('main', 'microsoft.com', 'Teams', x.priya);
  const outlook = put('main', 'office.com', 'Outlook', 1);
  const hers = put(`p${x.priya}`, 'office.com', 'My Outlook', x.priya);
  const offs = async () => (await (await her.get('/connections')).text()).match(/popovertarget="off-\d+" aria-label/g) || [];
  assert.deepEqual(await offs(), [`popovertarget="off-${hers}" aria-label`], 'no button for what she can’t take off');
  assert.equal((await her.form('/connections/remove', { id: teams })).status, 404);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites WHERE id IN (?, ?, ?)').get(teams, outlook, hers).n, 3);
  assert.equal((await her.form('/connections/remove', { id: hers })).status, 303);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites WHERE id IN (?, ?)').get(teams, outlook).n, 2, 'the company’s stay in');

  // The company has Xero's look-ups and she has a Xero account of her own: "disconnect mine" is the account.
  const xero = put(`p${x.priya}`, 'xero.com', 'Xero', x.priya);
  assert.match((await call({ system: 'Xero', do: 'disconnect', whose: 'company' })).error, /isn’t connected/);
  assert.equal((await call({ system: 'Xero', do: 'disconnect' })).status, 'disconnected');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connected_sites WHERE id = ?').get(xero).n, 0);
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM connect_cards').get().n, 0, 'no card about the look-ups');
  // On her own task, one only an owner may do: the alert says who needs it.
  x.db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(x.priya, id);
  told.length = 0;
  await call({ system: 'Ledger', url: 'https://ledger.example/login', whose: 'company', shows: 'profit and pay' });
  assert.deepEqual(told, [['Priya needs you to sign in to Ledger', [1]]]);
});
