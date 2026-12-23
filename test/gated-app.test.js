import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, makeLink, setOwner } from '../src/auth.js';
import { mainAgent, savePerson } from '../src/people.js';
import { createSecretBox } from '../src/secretbox.js';
import { createGate } from '../src/gated.js';
import { codeAt } from '../src/secondstep.js';
import { quiet, setup } from './helpers.js';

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

async function rig(t) {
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
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, gateBox: box, mailer, log: quiet });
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
  set.saveSystem(owner, 'set-up', { name: 'Books', baseUrl: at(biz), headers: { authorization: 'Bearer BOOKS-KEY' }, actions: { pay } });
  const base = at(server);
  const as = (cookie, extra = {}) => ({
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
  assert.match(await (await thief.get('/second-step')).text(), /an owner has to let you/);
  assert.ok((await thief.form(`/approve/${r.id}`, yes(r))).status >= 400);
  // Signing in again with the password they just chose is no way round it.
  thief = await x.login('owner@example.test');
  assert.match(await (await thief.get('/second-step')).text(), /an owner has to let you/);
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

test('a written permission set on the page lets the assistant’s request go ahead, inside its limits only', async (t) => {
  const x = await rig(t);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  const ends = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const res = await me.form('/admin/approvals/permit', { action: 'Books/pay', words: 'Alex wrote on 2 January, pay up to £500', most: 'amount = 500', per_day: '1', pence_day: '500', ends });
  assert.equal(res.status, 303, await res.text());
  assert.equal((await x.ask()).status, 'done');
  assert.equal(x.did.length, 1);
  assert.equal((await x.ask({ invoice: 'INV-91', amount: 12600 })).status, 'waiting');
  assert.equal(x.did.length, 1);
  assert.match(await (await me.get('/admin/approvals')).text(), /Went ahead under a written permission/);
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
  assert.match(await (await her.get('/second-step')).text(), /an owner has to let you/);
  const me = await x.login('owner@example.test');
  await x.setUpStep(me);
  assert.equal((await me.form('/admin/approvals/step', { person: 1, do: 'clear' })).status, 403);
  assert.equal((await me.form('/admin/approvals/step', { person: x.priya, do: 'allow' })).status, 303);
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
  assert.equal((await him.get('/admin/approvals')).status, 403);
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
