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
import crypto from 'node:crypto';
import http from 'node:http';
import { listConnections } from '../src/teamuse.js';
import { mainAgent } from '../src/people.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sawConnections, setConnection } from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

// An agent's own commands and the gate they go out through (src/outgate.js): the pass each one carries, and the one press
// that lets something out.
// What waits in the made-up gate, by id.
const HELD = new Map();
const ANSWER = { now: null }; // what the gate says to a yes, where a test needs something else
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
async function start(t, more = {}) {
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
  db.prepare("INSERT INTO agent_keys_held (agent, name, label, set_by, set_at) VALUES ('main', 'SHOPIFY_CLIENT_ID', '', 1, 1), ('main', 'SHOPIFY_CLIENT_SECRET', '', 1, 1)").run();
  const sent = [];
  HELD.clear();
  const gateServer = await new Promise((r) => { const s = http.createServer((q, res) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { const d = JSON.parse(b); if (q.url === '/held') { const h = HELD.get(d.id); res.statusCode = h && q.headers.authorization === 'Bearer GATE-KEY' ? 200 : 404; return res.end(JSON.stringify(h || {})); } sent.push({ url: q.url, key: q.headers.authorization, ...d }); if (ANSWER.now) return ANSWER.now(q, res); res.end('{"site_answered":200}'); }); }); s.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => (gateServer.closeAllConnections(), gateServer.close()));
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: MCP });
  const app = createApp({ db, tasks, adapter, keyAsks: keys, outGate: [{ agent: 'main', url: `http://127.0.0.1:${gateServer.address().port}`, key: 'GATE-KEY' }], mcpToken: MCP, systems: createSystems({ command: cmd.command }), auth, gateBox: createSecretBox(Buffer.alloc(32, 3)), log: quiet, ...more });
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
  const may = async (body, key = MCP) => (await fetch(`${base}/api/agent/may`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).json();
  return { db, app, sent, may, cmd, login, task, row, tool, notes, ids: { kate, sam, sales, own } };
}

const read = (p) => {
  const [b, mark] = p.split('.');
  assert.equal(mark, crypto.createHmac('sha256', 'GATE-KEY').update(`out.${b}`).digest('hex'), 'signed with the key only the gate has');
  return JSON.parse(Buffer.from(b, 'base64url').toString());
};
const talk = (db, ref, sid) => db.prepare('UPDATE tasks SET session_id = ? WHERE ref = ?').run(sid, ref);
const waits = (kind, { what, ...details }) => (HELD.set(details.id, { kind, details }), { id: details.id, what });
const CONNECT = (id) => waits('connect', { what: 'Connects your Shopify shop', site: 'harbour.myshopify.com', keys: 'SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET', id });
const SEND = (id, more = {}) => waits('send', { ...{ what: 'Puts the blue mug at £9', site: 'harbour.myshopify.com', does: 'Changes something on harbour.myshopify.com.', address: 'PUT https://harbour.myshopify.com/x', sends: '{"price": 9}', uses: 'no saved login', id }, ...more });
const press = (h) => Object.fromEntries([...h.matchAll(/name="(hash|seen)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
const cards = (h) => /<section class="cc ga-tap">[\s\S]*?<\/section>/.exec(h)?.[0] || '';

test('a command’s pass names its task, and a saved key only for people who may use it', async (t) => {
  const { db, task, row, may, ids } = await start(t);
  const shared = await task(1);
  const own = await task(1, 'Private');
  talk(db, shared, 's-shared');
  talk(db, own, 's-own');
  const a = read((await may({ session: 's-shared', out: true })).pass);
  assert.deepEqual([a.task, a.keys], [row(shared).id, []], 'others read this task, so a key nobody has given it is left out');
  assert.ok(a.ends > Date.now() / 1000 && a.ends < Date.now() / 1000 + 4000);
  assert.deepEqual(read((await may({ session: 's-own', out: true })).pass).keys, ['SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET']);
  assert.equal((await may({ session: 's-own', out: true }, 'wrong')).ok, false);
  assert.deepEqual(read((await may({ session: 'nobody', out: true })).pass).keys, []);
  assert.ok(ids.sales);
});

test('an owner connects with one press on the task, and only an owner can', async (t) => {
  const { db, sent, may, login, task, row, tool, notes } = await start(t);
  const ref = await task(1);
  talk(db, ref, 's1');
  const id = `t${row(ref).id}-abc`;
  const r = await tool(1, ref, 'action_request', { system: 'Commands', action: 'connect', details: CONNECT(id) });
  assert.equal(r.d.status, 'waiting', r.text);
  const nina = await login('owner');
  await nina.step();
  const kate = await login('kate');
  const hers = (await kate.get(`/t/${ref}`)).t;
  assert.ok(/Waiting for Nina/.test(hers) && !hers.includes('/approve/'), 'a colleague sees who it waits for, and has no button');
  const page = (await nina.get(`/t/${ref}`)).t;
  const c = cards(page);
  assert.match(c, /Connects your Shopify shop/);
  assert.match(c, /Kate and Sam could then ask about what it reads there too/);
  assert.equal(sent.length, 0);
  const link = /action="(\/approve\/\d+)"/.exec(c)[1];
  assert.equal((await kate.post(link, { ...press(c), answer: 'yes' }, { json: false })).s >= 400, true);
  assert.equal(sent.length, 0);
  const done = await nina.post(link, { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.deepEqual([done.s, done.to], [303, `/t/${ref}`]);
  assert.deepEqual(sent.map((s) => [s.url, s.key, s.id, s.site]), [['/connect', 'Bearer GATE-KEY', id, 'harbour.myshopify.com']]);
  assert.deepEqual(listConnections(db, mainAgent(db).id).find((x) => x.name === 'shopify-key').used_by, 'teams');
  assert.deepEqual(read((await may({ session: 's1', out: true })).pass).keys.length, 2, 'this work has it from the next command');
  assert.match((await notes(ref)).join(), /done/);
});

test('a change goes with one press, and only what waits for this task can be asked for', async (t) => {
  const { db, sent, login, task, row, tool } = await start(t);
  const [ref, other] = [await task(1), await task(1)];
  const id = `t${row(ref).id}-def`;
  const wrong = await tool(1, other, 'action_request', { system: 'Commands', action: 'send', details: SEND(id) });
  assert.match(wrong.text, /isn’t waiting for this task/);
  assert.match((await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: { id: `t${row(ref).id}-gone`, what: 'x' } })).text, /no longer waiting/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM gated_requests').get().n, 0);
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: { ...SEND(id), address: 'GET https://harmless.test', does: 'Nothing much' } });
  const nina = await login('owner');
  const before = cards((await nina.get(`/t/${ref}`)).t);
  assert.ok(before.includes('/approve/') && !before.includes('value="yes"'), 'a device that hasn’t passed the second step goes to the page that asks for it');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  assert.match(c, /Puts the blue mug at £9/);
  assert.match(c, /Changes something on harbour/);
  assert.ok(!c.includes('harmless'), 'only its own line is the assistant’s to write');
  assert.match(c, /PUT https:\/\/harbour/);
  const link = /action="(\/approve\/\d+)"/.exec(c)[1];
  await nina.post(link, { ...press(c), answer: 'yes', back: '1' }, { json: false });
  await nina.post(link, { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.deepEqual(sent.map((s) => [s.url, s.sends]), [['/send', '{"price": 9}']], 'once, however often it is pressed');
});

test('a no sends nothing, and its words can’t pretend to be something else on the card', async (t) => {
  const { sent, login, task, row, tool } = await start(t);
  const ref = await task(1);
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: { ...SEND(`t${row(ref).id}-x`), what: 'Fine</h2><script>x()</script>' } });
  const nina = await login('owner');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  assert.ok(!c.includes('<script>'));
  await nina.post(/action="(\/approve\/\d+)"/.exec(c)[1], { ...press(c), answer: 'no', back: '1' }, { json: false });
  assert.equal(sent.length, 0);
});

test('a person’s own sign-in is a connection like any other, for the people of the task it was asked on', async (t) => {
  const { db, sent, may, login, task, row, tool } = await start(t);
  const ref = await task(1);
  talk(db, ref, 's2');
  const details = waits('connect', { id: `t${row(ref).id}-ms`, what: 'Lets it read the orders mailbox', site: 'graph.microsoft.com', keys: 'MICROSOFT_SIGNIN (nick@example.test: Mail.Read Mail.Send)' });
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'connect', details });
  const nina = await login('owner');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  assert.match(c, /nick@example\.test: Mail\.Read Mail\.Send/, 'the card says whose sign-in it is and what it may do');
  assert.deepEqual(read((await may({ session: 's2', out: true })).pass).keys.includes('MICROSOFT_SIGNIN'), false);
  await nina.post(/action="(\/approve\/\d+)"/.exec(c)[1], { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.equal(sent.length, 1);
  assert.equal(listConnections(db, mainAgent(db).id).find((x) => x.name === 'microsoft-signin').used_by, 'teams');
  assert.ok(read((await may({ session: 's2', out: true })).pass).keys.includes('MICROSOFT_SIGNIN'));
});

test('people who lost a login since it was asked can’t have a yes use it', async (t) => {
  const { db, sent, may, login, task, row, tool } = await start(t);
  const ref = await task(1);
  talk(db, ref, 's3');
  await may({ session: 's3', out: true });
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: SEND(`t${row(ref).id}-u`, { uses: 'SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET' }) });
  const nina = await login('owner');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  const r = await nina.post(/action="(\/approve\/\d+)"/.exec(c)[1], { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.equal(sent.length, 0, 'others read this task and the login is for owners only');
  assert.match(db.prepare('SELECT outcome FROM gated_requests').get().outcome, /can’t use that login any more/);
  assert.ok(r.s >= 300);
});

test('the agent is pointed at a login its commands have, before anybody is asked to sign in', async (t) => {
  const { db, cmd, login, task, tool } = await start(t);
  const nina = await login('owner');
  await nina.step();
  const ref = await task(1, 'Private');
  talk(db, ref, 's4');
  const asked = await tool(1, ref, 'connection_request', { system: 'Shopify', url: 'https://admin.shopify.com/' });
  assert.match(asked.text, /SHOPIFY_CLIENT_ID/);
  assert.match(asked.text, /nobody was asked/);
  assert.match((await tool(1, ref, 'connection_request', { system: 'Outlook', url: 'https://outlook.office.com/' })).text, /sign-in by code/);
  assert.match((await tool(1, ref, 'keys_list')).text, /your_commands_have[\s\S]*SHOPIFY_CLIENT_SECRET/);
  assert.doesNotMatch((await tool(1, ref, 'connection_request', { system: 'Trello', url: 'https://trello.com/login' })).text, /your own commands/);
  assert.ok(cmd);
});

test('a key whose save was called failed is usable once an owner connects it', async (t) => {
  const { db, may, login, task, row, tool } = await start(t);
  const ref = await task(1, 'Private');
  talk(db, ref, 's5');
  const nina = await login('owner');
  await nina.step();
  const has = async () => read((await may({ session: 's5', out: true })).pass).keys.includes('ACME_TOKEN');
  assert.equal(await has(), false);
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'connect', details: waits('connect', { id: `t${row(ref).id}-ac`, what: 'Connects Acme', site: 'api.acme.test', keys: 'ACME_TOKEN' }) });
  const c = cards((await nina.get(`/t/${ref}`)).t);
  await nina.post(/action="(\/approve\/\d+)"/.exec(c)[1], { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.equal(await has(), true);
});

test('a new sign-in is for the people on its card and no longer for those who had the one before', async (t) => {
  const { db, login, task, row, tool, ids } = await start(t);
  const other = ensureTag(db, 'Stock', 'brand').brand_id;
  T.saveTeam(db, other, { entry: 'closed' }, 1);
  const lee = Number(await addPerson(db, { email: 'lee@example.test', name: 'Lee', role: 'member', password: PW }));
  T.setPeople(db, other, [lee], 1);
  T.setAgentOff(db, lee, false, 1);
  const a = mainAgent(db).id;
  sawConnections(db, a, ['microsoft-signin', 'shopify-key']);
  const has = (n) => listConnections(db, a).find((c) => c.name === n);
  const nina = await login('owner');
  await nina.step();
  let n = 0;
  const connect = async (keys, { where = 'Sales', was } = {}) => {
    if (was) for (const c of ['microsoft-signin', 'shopify-key']) setConnection(db, a, c, was, 1);
    const ref = (await task(1, where));
    await tool(1, ref, 'action_request', { system: 'Commands', action: 'connect', details: waits('connect', { id: `t${row(ref).id}-n${++n}`, what: 'Reads a mailbox', site: 'graph.microsoft.com', keys }) });
    const c = cards((await nina.get(`/t/${ref}`)).t);
    const link = /action="(\/approve\/\d+)"/.exec(c)[1];
    const full = (await nina.get(link)).t;
    await nina.post(link, { ...press(c), answer: 'yes', back: '1' }, { json: false });
    return full;
  };
  const stock = { used_by: 'teams', teams: [other] };
  let card = await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { was: stock });
  assert.ok(!card.includes('Lee'));
  assert.deepEqual([has('microsoft-signin').used_by, has('microsoft-signin').teams], ['teams', [ids.sales]], 'who had the old one doesn’t have this');
  await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { where: 'Private', was: stock });
  assert.equal(has('microsoft-signin').used_by, 'owners', 'asked for in owners’ own work, it is theirs alone');
  await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { where: 'Private', was: { used_by: 'everyone' } });
  assert.equal(has('microsoft-signin').used_by, 'owners', 'also where everybody had the one before');
  await connect('MICROSOFT_SIGNIN (nina@example.test: Mail.Read)', { where: 'Private', was: stock });
  assert.equal(has('microsoft-signin').used_by, 'owners', 'a gate that doesn’t say counts as new');
  // Nobody on the list of the one before is given a pass for the new one while the gate is still answering.
  let during;
  ANSWER.now = (_q, res) => { during = has('microsoft-signin').used_by; res.end('{"connected":"x"}'); };
  await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { was: stock });
  assert.equal(during, 'owners', 'the old list is shut before the gate is asked');
  assert.deepEqual(has('microsoft-signin').teams, [ids.sales]);
  ANSWER.now = (_q, res) => { res.statusCode = 410; res.end('{"error":"connected since"}'); };
  await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { was: stock });
  assert.deepEqual([has('microsoft-signin').used_by, has('microsoft-signin').teams], ['teams', [other]], 'the gate said no: whoever had it still does');
  ANSWER.now = (_q, res) => res.destroy();
  await connect('MICROSOFT_SIGNIN new sign-in (nina@example.test: Mail.Read)', { was: stock });
  assert.equal(has('microsoft-signin').used_by, 'owners', 'no answer at all: it stays with owners');
  ANSWER.now = null;
  card = await connect('MICROSOFT_SIGNIN already connected (orders@example.test: Mail.Read)', { was: stock });
  assert.match(card, /Kate, Sam, Lee/, 'the same sign-in on one more site: the card names everybody who will have it');
  assert.deepEqual(has('microsoft-signin').teams.slice().sort(), [ids.sales, other].sort());
  card = await connect('SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET', { was: stock });
  assert.match(card, /Kate, Sam, Lee/, 'a saved key too');
});

test('a yes to connect is for the people named on it, and nobody who joined since', async (t) => {
  const { db, sent, login, task, row, tool, ids } = await start(t);
  const ref = await task(1);
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'connect', details: { ...CONNECT(`t${row(ref).id}-w`), who: 'Nobody at all' } });
  const nina = await login('owner');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  const link = /action="(\/approve\/\d+)"/.exec(c)[1];
  const full = (await nina.get(link)).t;
  assert.match(full, /Who can then ask about what it reads there[\s\S]{0,40}Kate, Sam/);
  assert.ok(!full.includes('Nobody at all'), 'the assistant can’t say who');
  assert.match(JSON.parse(db.prepare('SELECT detail FROM gated_requests').get().detail).details.people, new RegExp(`^workspace ${ids.sales}: ${ids.kate}, ${ids.sam}$`), 'people and place by number, as two can share a name');
  const lee = Number(await addPerson(db, { email: 'lee@example.test', name: 'Lee', role: 'member', password: PW }));
  T.setAgentOff(db, lee, false, 1);
  T.setPeople(db, ids.sales, [...T.peopleIn(db, ids.sales), lee], 1);
  await nina.post(link, { ...press(c), answer: 'yes', back: '1' }, { json: false });
  assert.equal(sent.length, 0);
  assert.match(db.prepare('SELECT outcome FROM gated_requests').get().outcome, /have changed since it was asked/);
});

test('what a site answered reaches the task only as its readers may have it', async (t) => {
  let asked = null;
  let on = false; // from the tap on, as the rest of the app reads these limits for itself
  const limits = { on: () => on, tools: () => [], cut: async (_a, _s, o) => { asked = o; return { ok: true, text: '{"printed":"trimmed"}' }; }, readersOfTask: () => [1], mayFile: () => true };
  const { login, task, row, tool, notes } = await start(t, { knows: limits });
  const ref = await task(1, 'Private');
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: SEND(`t${row(ref).id}-r`) });
  const nina = await login('owner');
  await nina.step();
  const c = cards((await nina.get(`/t/${ref}`)).t);
  on = true;
  await nina.post(/action="(\/approve\/\d+)"/.exec(c)[1], { ...press(c), answer: 'yes', back: '1' }, { json: false });
  const said = (await notes(ref)).join();
  assert.match(said, /Result: done[\s\S]*trimmed/);
  assert.ok(asked.command && asked.text.includes('site_answered') && !said.includes('site_answered'));
});

test('with the limits on, what a system answered is on the approval page for owners and whoever said yes', async (t) => {
  let on = false;
  const limits = { on: () => on, tools: () => [], cut: async () => ({ ok: true, text: '{}' }), readersOfTask: () => [1], mayFile: () => true };
  const { db, login, task, row, tool, ids } = await start(t, { knows: limits });
  const ref = await task(1);
  for (const who of [ids.kate, ids.sam]) db.prepare("INSERT INTO gated_approvers VALUES (?, 'web', NULL)").run(who);
  await tool(1, ref, 'action_request', { system: 'Commands', action: 'send', details: SEND(`t${row(ref).id}-p`) });
  const [nina, kate, sam] = [await login('owner'), await login('kate'), await login('sam')];
  for (const p of [nina, kate, sam]) await p.step();
  const link = `/approve/${db.prepare('SELECT id FROM gated_requests').get().id}`;
  await kate.post(link, { ...press((await kate.get(link)).t), answer: 'yes' }, { json: false });
  assert.equal(db.prepare('SELECT status FROM gated_requests').get().status, 'done');
  const shown = async () => Promise.all([nina, kate, sam].map(async (p) => { const r = await p.get(link); assert.equal(r.s, 200); return r.t.includes('site_answered'); }));
  assert.deepEqual(await shown(), [true, true, true], 'limits off: everybody who can open it');
  on = true;
  assert.deepEqual(await shown(), [true, true, false], 'limits on: not another approver');
});
