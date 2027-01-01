import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createSystems } from '../src/clientsystems.js';
import { createKeyAsks } from '../src/keyasks.js';
import { createSecretBox } from '../src/secretbox.js';
import { codeAt } from '../src/secondstep.js';
import { ensureTag } from '../src/db.js';
import { issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sawConnections } from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

// Connecting a system from the task it's needed in: the assistant asks, a card takes the person through it, an
// owner's press connects, and the assistant hears only that it's done (src/connectcards.js).
const PW = ['correct', 'horse', 'battery', 'staple'].join(' ');
const MCP = 'mcp-key-for-tests';
function command() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cards-'));
  fs.writeFileSync(`${dir}/cmd.mjs`, `import fs from 'node:fs';
const S = '${dir}/state'; const on = fs.existsSync(S) ? JSON.parse(fs.readFileSync(S)) : []; const given = fs.readFileSync(0, 'utf8');
const [act, svc] = process.argv.slice(2); const say = (o) => console.log(JSON.stringify(o)); const keep = (l) => fs.writeFileSync(S, JSON.stringify(l));
if (act === 'list') say({ ok: true, connected: on, settling: fs.existsSync('${dir}/settling'), prepared: [], offered: ['xero', 'linnworks', 'onepassword'] });
else if (given.includes('wrong')) say({ ok: false, message: 'Xero didn’t accept the sign-in.' });
else if (act === 'check' && fs.existsSync('${dir}/refuse')) say({ ok: false, message: 'Xero refused the login.' });
else { if (act === 'set') keep([...new Set([...on, svc])]); if (act === 'remove') keep(on.filter((x) => x !== svc)); say({ ok: true, message: 'Connected to Harbour Ltd.' }); }
`);
  return { command: `${process.execPath} ${dir}/cmd.mjs`, on: () => (fs.existsSync(`${dir}/state`) ? JSON.parse(fs.readFileSync(`${dir}/state`)) : []), settle: (yes) => (yes ? fs.writeFileSync(`${dir}/settling`, '') : fs.rmSync(`${dir}/settling`)), refuse: (yes) => (yes ? fs.writeFileSync(`${dir}/refuse`, '') : fs.rmSync(`${dir}/refuse`)) };
}
async function start(t) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  db.prepare("UPDATE users SET name = 'Nina' WHERE id = 1").run();
  const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  const id = (n) => ensureTag(db, n, 'brand').brand_id;
  const [sales, own] = [id('Sales'), id('Private')];
  T.switchOn(db, 1);
  T.saveTeam(db, sales, { entry: 'closed' }, 1);
  T.saveTeam(db, own, { entry: 'hidden' }, 1);
  T.setPeople(db, sales, [kate, sam], 1);
  for (const p of [kate, sam]) T.setAgentOff(db, p, false, 1);
  sawConnections(db, 1, ['web']); // a guard in the assistant holds who uses what
  const cmd = command();
  const keys = createKeyAsks({ db, deliver: [process.execPath, '-e', '0'], log: quiet });
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: MCP });
  const app = createApp({ db, tasks, adapter, keyAsks: keys, mcpToken: MCP, systems: createSystems({ command: cmd.command }), auth, gateBox: createSecretBox(Buffer.alloc(32, 3)), log: quiet });
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => (srv.closeAllConnections(), srv.close(), tasks.stop()));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const login = async (who) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const get = async (p) => { const x = await fetch(base + p, { redirect: 'manual', headers: { cookie, accept: 'text/html' } }); return { s: x.status, t: await x.text(), to: x.headers.get('location') }; };
    const post = async (p, body, { json = true, origin = base } = {}) => {
      const x = await fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, origin, accept: json ? 'application/json' : 'text/html', 'content-type': typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded' }, body: typeof body === 'string' ? body : new URLSearchParams(body) });
      const text = await x.text();
      return { s: x.status, t: text, to: x.headers.get('location'), d: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };
    const step = async () => {
      const k = /ga-key">([^<]+)/.exec((await get('/second-step')).t)[1].replace(/ /g, '');
      const bits = [...k].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
      await post('/second-step', { code: codeAt(Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))), Math.floor(Date.now() / 30_000)) }, { json: false });
    };
    return { get, post, step };
  };
  const task = async (user, brand = 'Sales') => (await tasks.create({ brand, title: 'Check the bills', brief: 'b', start: false, owner: String(user) })).ref;
  const row = (ref) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
  // The assistant calling a tool in a run for this person on this task.
  const tool = async (user, ref, name, args = {}) => {
    const run = issueRunKey(db, user, { taskId: row(ref).id }).token;
    const r = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${MCP}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...(name === 'connections' ? {} : { ref }), ...args, run } } }) })).json();
    const text = r.result?.content?.[0]?.text ?? JSON.stringify(r);
    return { text, d: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  // Told in the background, once the assistant has the change.
  const notes = async (ref, n = 1) => {
    const read = () => db.prepare('SELECT text FROM notes WHERE task_id = ?').all(row(ref).id).map((x) => x.text);
    for (let i = 0; i < 100 && read().length < n; i++) await new Promise((r) => setTimeout(r, 100));
    return read();
  };
  return { db, app, cmd, login, task, row, tool, notes, ids: { kate, sam, sales, own } };
}
const XERO = { client_id: 'the-id', client_secret: 'the-secret' };
const card = (h) => /<section class="cc"[\s\S]*?<\/section>/.exec(h)?.[0] || '';

test('an owner is taken through it on the task, and the assistant hears only that it’s done', async (t) => {
  const { db, cmd, login, task, row, tool, notes, ids } = await start(t);
  const nina = await login('owner');
  const ref = await task(1);
  const asked = await tool(1, ref, 'connection_request', { system: 'xero' });
  assert.equal(asked.d.asking, 'Connect Xero');
  assert.deepEqual([row(ref).status, row(ref).needs], ['needs_you', 'Connect Xero']);
  assert.equal((await tool(1, ref, 'connection_request', { system: 'xero' })).d.id, asked.d.id, 'asked twice is one card');
  const set = { ...XERO, card: asked.d.id, place: `w${ids.sales}` };
  assert.match((await nina.post('/admin/systems/xero/set', set)).d.go, /^\/second-step/, 'not before the second step');
  assert.match(card((await nina.get(`/t/${ref}`)).t), /set up a sign-in code/);
  await nina.step();
  const h = card((await nina.get(`/t/${ref}`)).t);
  assert.match(h, new RegExp(`value="w${ids.own}" checked`), 'it starts with owners');
  assert.doesNotMatch(h, new RegExp(`value="w${ids.sales}" checked`), 'never with the workspace it was asked from');
  assert.match(h, /Kate and Sam could then ask about your profit, bank balances, total wages/, 'what ticking it would show them');
  assert.match(h, /developer\.xero\.com/, 'each page is a tap away');
  await nina.post(`/connect/card/${asked.d.id}/step`, JSON.stringify({ step: 6 }));
  assert.match((await tool(1, ref, 'connections')).d.cards_open[0].on_step, /Client secret/, 'it knows where they are');
  const no = await nina.post('/admin/systems/xero/set', { ...set, client_secret: 'wrong' });
  assert.deepEqual([no.s, no.d.error, cmd.on()], [400, 'Xero didn’t accept the sign-in.', []]);
  assert.equal((await nina.post('/admin/systems/xero/set', set, { origin: 'https://evil.example' })).s, 403);
  const yes = await nina.post('/admin/systems/xero/set', set);
  assert.match(yes.d.html, /Xero is connected/);
  assert.deepEqual(cmd.on(), ['xero']);
  assert.notEqual(row(ref).status, 'needs_you');
  assert.deepEqual(await notes(ref), ['Nina finished the card and Xero is connected.']);
  assert.equal(card((await nina.get(`/t/${ref}`)).t), '');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'search%'").all()) assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), /the-secret/, `${name} keeps no login`);
  // Looked after the same way.
  const who = await tool(1, ref, 'connection_request', { system: 'xero', do: 'who' });
  assert.equal(who.d.asking, 'Who can use Xero');
  const off = await tool(1, ref, 'connection_request', { system: 'xero', do: 'disconnect' });
  assert.deepEqual(cmd.on(), ['xero'], 'asking does nothing by itself');
  await nina.post('/admin/systems/xero/remove', { card: off.d.id });
  assert.deepEqual(cmd.on(), []);
  assert.match((await notes(ref, 2)).at(-1), /disconnected Xero/);
});

test('staff can ask, an owner decides, and the login can come from the one who has it', async (t) => {
  const { login, task, row, tool, notes, ids, cmd } = await start(t);
  const [nina, kate, sam] = [await login('owner'), await login('kate'), await login('sam')];
  await nina.step();
  const ref = await task(ids.kate);
  const asked = await tool(ids.kate, ref, 'connection_request', { system: 'xero' });
  assert.equal(row(ref).needs, 'Nina needs to turn on Xero');
  const h = card((await kate.get(`/t/${ref}`)).t);
  assert.match(h, /Nina can turn this on for you/);
  assert.doesNotMatch(h, /<form|<input/);
  assert.equal((await kate.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.sales}` })).s, 403);
  assert.match((await nina.get('/')).t, /Kate asked for this/);
  assert.match((await nina.get(`/admin/systems/xero?card=${asked.d.id}`)).t, /Kate asked for this/);
  await nina.post('/admin/systems/xero/ask', { place: `w${ids.sales}`, person: ids.kate, card: asked.d.id });
  assert.equal(row(ref).needs, 'Add the Xero login');
  assert.match(card((await kate.get(`/t/${ref}`)).t), /action="\/connect\/1"/);
  assert.doesNotMatch(card((await sam.get(`/t/${ref}`)).t), /<input/, 'a colleague nobody asked has no box');
  assert.equal((await sam.post('/connect/1', XERO)).s, 404);
  assert.equal((await kate.post(`/connect/card/${asked.d.id}/step`, '{"step":2}')).s, 200);
  assert.match((await kate.post('/connect/1', XERO)).d.html, /Xero is connected/);
  assert.deepEqual(cmd.on(), ['xero']);
  assert.deepEqual(await notes(ref), ['Kate finished the card and Xero is connected.']);
});

test('staff aren’t told what owners have, and can’t reach a card on work they can’t open', async (t) => {
  const { login, task, tool, ids } = await start(t);
  const [nina, kate] = [await login('owner'), await login('kate')];
  await nina.step();
  const [mine, theirs] = [await task(1, 'Private'), await task(ids.kate)];
  const before = (await tool(ids.kate, theirs, 'connections')).text;
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.own}` });
  assert.equal((await tool(1, mine, 'connections')).d.connections.find((c) => c.system === 'xero').status, 'connected');
  const open = await tool(1, mine, 'connection_request', { system: 'xero', do: 'who' });
  const told = await tool(ids.kate, theirs, 'connections');
  assert.equal(told.text, before, 'the same words, whether an owner has it or nobody does');
  const after = told.d;
  assert.ok(!after.workspaces && !JSON.stringify(after).includes('Private') && !after.cards_open.length);
  assert.ok(JSON.parse(before).connections.every((c) => !c.can_use && !c.account));
  await nina.post('/admin/systems/xero/use', { place: `w${ids.sales}` });
  assert.match((await tool(ids.kate, theirs, 'connections')).d.connections.find((c) => c.system === 'xero').can_use_in_this_workspace, /Kate and Sam/);
  await nina.post('/admin/systems/xero/use', { place: `w${ids.own}` });
  for (const act of ['login', 'disconnect', 'who']) assert.match((await tool(ids.kate, theirs, 'connection_request', { system: 'xero', do: act })).text, /Only a company owner/);
  assert.match((await tool(ids.kate, theirs, 'connection_request', { system: 'xero' })).d.asking, /^Connect Xero$/);
  for (const act of ['step', 'cancel']) assert.equal((await kate.post(`/connect/card/${open.d.id}/${act}`, '{}')).s, 404);
  assert.match((await tool(ids.kate, theirs, 'connection_request', { system: 'sage' })).text, /can’t be connected this way here/);
});

test('Not now puts it away, and the list in settings starts it on a task', async (t) => {
  const { login, task, row, tool, notes } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const ref = await task(1);
  const c = await tool(1, ref, 'connection_request', { system: 'linnworks' });
  await nina.post(`/connect/card/${c.d.id}/cancel`, {}, { json: false });
  assert.match((await notes(ref))[0], /pressed Not now/);
  assert.notEqual(row(ref).status, 'needs_you');
  const to = (await nina.post('/admin/systems/linnworks/start', {}, { json: false })).to;
  assert.match(card((await nina.get(to)).t), /Connect Linnworks/);
  assert.equal((await nina.post('/admin/systems/linnworks/start', {}, { json: false })).to, to, 'pressed again is the same task');
});

test('the assistant is told only once it has started again with the connection', async (t) => {
  const { login, task, tool, notes, ids, cmd } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const ref = await task(1);
  await tool(1, ref, 'connection_request', { system: 'xero' });
  cmd.settle(true);
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.sales}` });
  await new Promise((r) => setTimeout(r, 5000));
  assert.deepEqual(await notes(ref, 0), [], 'it would look for a tool it hasn’t got');
  assert.match((await nina.get(`/t/${ref}`)).t, /picking up the change and then carries on here/);
  cmd.settle(false);
  assert.equal((await notes(ref)).length, 1);
  assert.doesNotMatch((await nina.get(`/t/${ref}`)).t, /picking up the change/);
});

test('one its system keeps refusing gets a task with the card for a new login, once', async (t) => {
  const { db, app, cmd, login, ids } = await start(t);
  const nina = await login('owner');
  await nina.step();
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.sales}` });
  const mine = () => db.prepare("SELECT * FROM tasks WHERE title LIKE 'Xero has stopped%'").all();
  const H = 3600_000;
  let at = Date.now();
  await app.watchConnections((at += H));
  cmd.refuse(true);
  for (let i = 0; i < 8; i++) await app.watchConnections((at += H));
  assert.equal(mine().length, 1);
  assert.equal(mine()[0].needs, 'A new login for Xero');
  assert.match(card((await nina.get(`/t/${mine()[0].ref}`)).t), /A new login for Xero/);
  for (let i = 0; i < 20; i++) await app.watchConnections((at += H));
  assert.equal(mine().length, 1);
});

test('a key is asked for with the steps for getting it', async (t) => {
  const { login, task, tool, ids } = await start(t);
  const kate = await login('kate');
  const ref = await task(ids.kate);
  const K = { name: 'PARCEL_KEY', label: 'Parcel service key' };
  for (const link of ['http://parcels.example', 'https://parcels.example@evil.example/x', 'javascript:alert(1)']) assert.match((await tool(ids.kate, ref, 'key_request', { ...K, steps: [{ text: 'Open it', link }] })).text, /Nothing was asked/);
  await tool(ids.kate, ref, 'key_request', { ...K, steps: [{ text: 'Open <b>Settings</b>.', link: 'https://parcels.example/api' }, { text: 'Press Create key.' }] });
  const h = card((await kate.get(`/t/${ref}`)).t);
  assert.match(h, /Open &lt;b&gt;Settings/);
  assert.match(h, /<small>parcels\.example<\/small>/);
  assert.match((await kate.post('/keys/1', { value: 'abc' })).d.html, /has it/);
  assert.equal(card((await kate.get(`/t/${ref}`)).t), '');
});

test('1Password is for the browser that does this task’s work, so nobody is asked whose', async (t) => {
  const { login, task, row, tool, notes, cmd } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const ref = await task(1);
  assert.equal((await tool(1, ref, 'connection_request', { system: 'onepassword' })).d.asking, 'Connect 1Password');
  const h = card((await nina.get(`/t/${ref}`)).t);
  assert.match(h, /name="browser" value="main"/);
  assert.doesNotMatch(h, /name="place"|Somebody else has this login/);
  assert.equal(h.match(/use every login in the vault/g).length, 2, 'said before they start and above the button');
  assert.match((await nina.post('/admin/systems/onepassword/set', { browser: 'main', token: 'ops_the-token' })).d.html, /1Password is connected/);
  assert.deepEqual(cmd.on(), ['onepassword']);
  assert.match((await notes(ref))[0], /isn’t a tool of yours/);
  assert.notEqual(row(ref).status, 'needs_you');
  assert.match((await tool(1, ref, 'connection_request', { system: 'onepassword', do: 'who' })).text, /Nothing was asked/);
  assert.equal((await tool(1, ref, 'connection_request', { system: 'onepassword', do: 'disconnect' })).d.asking, 'Disconnect 1Password');
  await nina.post('/admin/systems/onepassword/remove', { browser: 'main' });
  assert.deepEqual(cmd.on(), []);
});

test('asked whether one is connected: a plain answer for any it knows, and only an unknown name is refused', async (t) => {
  const { login, task, tool, ids } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const [ref, other] = [await task(1, 'Private'), await task(1, 'Private')];
  const check = async (name, on = ref, who = 1) => (await tool(who, on, 'connections', { check: name })).d?.check;
  const none = await check('xero');
  assert.deepEqual([none?.system, none?.status, none?.tested, none?.card], ['Xero', 'not connected', false, undefined]);
  assert.match(none.said, /isn’t connected[^]*connection_request/);
  await tool(1, ref, 'connection_request', { system: 'xero' });
  for (const on of [ref, other]) { // its own work, and other work this owner can open
    const waits = await check(' Xero ', on);
    assert.deepEqual([waits.tested, waits.card.task, waits.card.asking], [false, ref, 'Connect Xero']);
    assert.match(waits.card.waiting_for, /Nina/);
  }
  assert.match((await tool(1, ref, 'connections', { check: 'xero' })).text, /"connections"/, 'the usual list comes with it');
  const no = (await tool(1, ref, 'connections', { check: 'sage' })).text;
  assert.match(no, /Nothing was tested[^]*Linnworks[^]*Xero[^]*1Password/);
  assert.doesNotMatch(no, /sage/, 'what was typed isn’t kept in the error log’s words');
  assert.equal((await check('outlook')).status, 'not switched on here', 'one of ours this install doesn’t offer');
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.own}` });
  const yes = await check('XERO');
  assert.deepEqual([yes.tested, yes.works, yes.status, yes.said], [true, true, 'connected', 'Connected to Harbour Ltd.']);
});

test('checking one tells staff nothing an owner has kept from them', async (t) => {
  const { db, login, task, tool, ids } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const [mine, theirs] = [await task(1, 'Private'), await task(ids.kate)];
  sawConnections(db, 1, ['payroll']); // owners only until an owner says otherwise
  const ask = (name) => tool(ids.kate, theirs, 'connections', { check: name });
  const before = await ask('xero');
  assert.deepEqual([before.d?.check.status, before.d?.check.tested], ['not set up for them', false]);
  await tool(1, mine, 'connection_request', { system: 'xero' });
  assert.equal((await ask('xero')).text, before.text, 'a card on work she can’t open is not mentioned');
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.own}` });
  assert.equal((await ask('xero')).text, before.text, 'the same words once an owner has it');
  assert.equal((await tool(1, mine, 'connections', { check: 'payroll' })).d.check.status, 'connected');
  const hidden = (await ask('payroll')).text;
  assert.equal(hidden, (await ask('nonsense')).text, 'one she isn’t told of reads as a name nobody knows');
  assert.doesNotMatch(hidden, /payroll/i);
  await tool(ids.kate, theirs, 'connection_request', { system: 'xero' });
  assert.deepEqual([(await ask('xero')).d.check.card.task, (await ask('xero')).d.check.card.asking], [theirs, 'Connect Xero']);
  await nina.post('/admin/systems/xero/use', { place: `w${ids.sales}` });
  assert.equal((await ask('xero')).d.check.works, true, 'hers to test once it is set up for her work');
});

test('whatever the assistant says, a new connection starts with owners and a new login adds nobody', async (t) => {
  const { db, login, task, tool, notes, ids } = await start(t);
  const nina = await login('owner');
  await nina.step();
  // Workspaces only owners read are all theirs already, so what counts is whether the one with staff in it is among them.
  const has = (h, re) => { const l = [...h.matchAll(re)].map((m) => m[1]); return [l.includes(`w${ids.own}`), l.includes(`w${ids.sales}`)]; };
  const ticked = (h) => has(h, /name="place" value="(\w+)" checked/g);
  const on = (h) => has(h, /type="hidden" name="place" value="(\w+)"/g);
  for (const svc of ['xero', 'linnworks']) {
    const ref = await task(1);
    await tool(1, ref, 'connection_request', { system: svc, how: 'lookups', workspaces: ['Sales'] });
    const h = card((await nina.get(`/t/${ref}`)).t);
    assert.deepEqual(ticked(h), [true, false], svc);
    assert.match(h, /Kate and Sam could then ask about/);
  }
  // A card from before this, with the workspace it was asked from already in it.
  const old = await task(1);
  const c = await tool(1, old, 'connection_request', { system: 'xero' });
  db.prepare('UPDATE connect_cards SET place = ? WHERE id = ?').run(JSON.stringify([`w${ids.sales}`]), c.d.id);
  assert.deepEqual(ticked(card((await nina.get(`/t/${old}`)).t)), [true, false]);
  assert.deepEqual(ticked((await nina.get(`/admin/systems/xero?card=${c.d.id}`)).t), [true, false]);
  assert.deepEqual(ticked((await nina.get('/admin/systems/xero')).t), [true, false], 'and on its own page');
  // Left as it starts: owners have it, and the task others read is told it can't use it.
  await nina.post('/admin/systems/xero/set', { ...XERO, place: `w${ids.own}`, card: c.d.id });
  assert.equal(db.prepare("SELECT used_by FROM agent_connections WHERE name = 'xero'").get().used_by, 'owners');
  assert.match((await notes(old))[0], /isn’t on for the people who can read this task[^]*private task/);
  // A new login, with a workspace slipped in beside it.
  const login2 = await task(1);
  await tool(1, login2, 'connection_request', { system: 'xero', do: 'login', workspaces: ['Sales'] });
  assert.deepEqual(on(card((await nina.get(`/t/${login2}`)).t)), [true, false]);
  const again = await task(1);
  await tool(1, again, 'connection_request', { system: 'xero', workspaces: ['Sales'] });
  assert.deepEqual(ticked(card((await nina.get(`/t/${again}`)).t)), [true, false], 'asked to connect what is on already');
  // Asked for in those words, it is there to agree to, with what it means beside it.
  const who = await task(1);
  await tool(1, who, 'connection_request', { system: 'xero', do: 'who', workspaces: ['Sales'] });
  assert.deepEqual(ticked(card((await nina.get(`/t/${who}`)).t)), [false, true]);
  // Started from settings: in the owners' own workspace, where it will work.
  db.prepare("UPDATE connect_cards SET ended_at = 1 WHERE svc = 'linnworks'").run();
  const to = (await nina.post('/admin/systems/linnworks/start', {}, { json: false })).to;
  assert.notEqual(db.prepare('SELECT brand_id FROM tasks WHERE ref = ?').get(to.slice(3)).brand_id, ids.sales);
});
