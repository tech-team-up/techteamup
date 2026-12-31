import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createSystems } from '../src/clientsystems.js';
import { createSecretBox } from '../src/secretbox.js';
import { codeAt } from '../src/secondstep.js';
import { ensureTag } from '../src/db.js';
import * as T from '../src/teams.js';
import { createConnections } from '../src/connections.js';
import { whoUses } from '../src/connectionuse.js';
import { addAgent, agentById, saveAgentAccess, saveWorkspaceRule } from '../src/people.js';
import { listConnections, mayUse, sawConnections, setConnection } from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

const PW = ['correct', 'horse', 'battery', 'staple'].join(' ');
const ID = '11111111-2222-3333-4444-555555555555';
// A stand-in for the server's command: it writes down what it was asked and given.
function command({ offered = null, noShare = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sys-'));
  const file = path.join(dir, 'cmd.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';
const given = fs.readFileSync(0, 'utf8');
const offered = ${JSON.stringify(offered)};
const noShare = ${noShare};
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(`${dir}/log`)}, JSON.stringify({ a, given }) + '\\n');
const act = a.find((x) => ['list', 'set', 'share', 'check', 'remove', 'prepare'].includes(x));
const S = ${JSON.stringify(`${dir}/state`)};
const st = fs.existsSync(S) ? JSON.parse(fs.readFileSync(S, 'utf8')) : { main: [], a2: [] };
const me = a.includes('--agent') ? a[1] : 'main';
const svc = a[a.indexOf(act) + 1];
const keep = () => fs.writeFileSync(S, JSON.stringify(st));
console.error('noise ' + given);
if (given.includes('wrong')) console.log(JSON.stringify({ ok: false, message: 'Linnworks didn’t accept the sign-in. Nothing was changed.' }));
else if (act === 'list') console.log(JSON.stringify({ ok: true, connected: st[me], prepared: [], ...(offered ? { offered } : {}) }));
else if (act === 'share' && noShare) console.log(JSON.stringify({ ok: false, message: 'usage' }));
else if (act === 'share' && !st[a.at(-1)].includes(svc)) console.log(JSON.stringify({ ok: false, message: 'There is no login to share.' }));
else if (act === 'prepare') console.log(JSON.stringify({ ok: true, certificate: 'CERT <b>', ends: '2028-12-23' }));
else {
  if (act === 'set' || act === 'share') st[me] = [...new Set([...st[me], svc])];
  if (act === 'remove') st[me] = st[me].filter((x) => x !== svc);
  keep();
  console.log(JSON.stringify({ ok: true, message: act === 'remove' ? 'Disconnected.' : 'Connected to Harbour Ltd.' }));
}
`);
  return { command: `${process.execPath} ${file}`, calls: () => (fs.existsSync(`${dir}/log`) ? fs.readFileSync(`${dir}/log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
// shape: 'two' is a company with an assistant of its own for Sales and the main one for the owners' Private.
async function start(t, cmd = command(), { workspaces = false, two = false } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  const ann = Number(await addPerson(db, { email: 'ann@example.test', name: 'Ann', role: 'admin', password: PW }));
  if (workspaces) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    T.setStanding(db, ann, null, 1);
    assert.equal(T.isOwner(db, ann), false);
  }
  let ids = null;
  if (two) {
    db.prepare('UPDATE brands SET archived_at = 1').run();
    const [sales, own] = ['Sales team', 'Private'].map((n) => ensureTag(db, n, 'brand').brand_id);
    T.switchOn(db, 1);
    T.setStanding(db, ann, null, 1);
    T.setAgentOff(db, kate, false, 1);
    T.saveTeam(db, sales, { entry: 'closed' }, 1);
    T.saveTeam(db, own, { entry: 'hidden' }, 1);
    T.setPeople(db, sales, [kate], 1);
    T.setPeople(db, own, [], 1);
    const a2 = addAgent(db, { name: 'Sales assistant', kind: 'hermes' });
    createConnections({ db, box: createSecretBox(Buffer.alloc(32, 3)), log: quiet });
    db.prepare("INSERT INTO connections (key, settings, connected_at, updated_at) VALUES ('agent:a2', '{}', 1, 1)").run();
    saveAgentAccess(db, a2.id, { limited: true, workspaces: [sales] });
    saveWorkspaceRule(db, sales, { default_worker: `agent:${a2.id}` });
    T.saveTeam(db, sales, { own_agent: 1 }, 1);
    for (const id of [1, a2.id]) sawConnections(db, id, ['web']);
    ids = { sales, own, a2: a2.id, kate, ann };
  }
  const told = [];
  const app = createApp({ db, tasks, adapter, notifier: { tell: async (task, line, to) => told.push({ task, line, to }) }, systems: createSystems({ command: cmd.command, agents: ['a2'] }), operatorLogins: ['owner@example.test'], auth: createAuth({ db, log: quiet, delayMs: 1 }), gateBox: createSecretBox(Buffer.alloc(32, 3)), log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (who) => {
    const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const me = {
      get: (p) => fetch(base + p, { redirect: 'manual', headers: { cookie } }),
      post: (p, b = {}, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { ...H, Origin: origin, cookie }, body: new URLSearchParams(b) }),
      step: async () => {
        const key = /ga-key">([^<]+)/.exec(await (await me.get('/second-step')).text())[1].replace(/ /g, '');
        const bits = [...key].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
        await me.post('/second-step', { code: codeAt(Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2))), Math.floor(Date.now() / 30_000)) });
      },
    };
    return me;
  };
  return { db, login, cmd, ids, told };
}
const LW = { application_id: ID, application_secret: ID, token: 'tok-secret-value-123', agree: '1' };

const text = async (p) => (await p).text();
const list = (html) => html.slice(html.indexOf('What the assistant can use'), html.indexOf('What TechTeamUp runs on'));
const calls = (cmd) => cmd.calls().map((c) => c.a.join(' ')).filter((c) => !/list$/.test(c));
const logged = (db) => db.prepare('SELECT what FROM gated_log ORDER BY id').all().map((r) => JSON.parse(r.what));

test('an owner past their second step connects a system, and the login is kept nowhere here', async (t) => {
  const { db, login, cmd } = await start(t);
  const me = await login('owner');
  assert.match((await me.get('/admin/systems/linnworks')).headers.get('location'), /^\/second-step/);
  assert.match((await me.post('/admin/systems/linnworks/set', LW)).headers.get('location'), /^\/second-step/);
  assert.equal(cmd.calls().length, 0, 'nothing runs before the code');
  await me.step();
  assert.equal((await me.get('/admin/systems')).headers.get('location'), '/admin/connections', 'the old address still leads there');
  assert.match(await text(me.get('/admin/systems/linnworks')), /Linnworks has no read-only login/);
  const r = await me.post('/admin/systems/linnworks/set', { ...LW, place: 'a1' });
  assert.equal(r.status, 303);
  assert.match(decodeURIComponent(r.headers.get('location')), /Linnworks is connected\./);
  const page = await text(me.get('/admin/connections'));
  assert.match(list(page), /Linnworks<span class="pill h-ok">/);
  assert.match(list(page), /Connected to Harbour Ltd/, 'which account, on its line');
  assert.ok(!page.includes(LW.token), 'never shown again');
  const c = cmd.calls().find((x) => x.a.includes('set'));
  assert.deepEqual(c.a, ['set', 'linnworks'], 'never in its arguments, which every user on the server can see');
  assert.deepEqual(JSON.parse(c.given), { application_id: ID, application_secret: ID, token: LW.token });
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all()) assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(LW.token), `in ${name}`);
  const rec = logged(db).at(-1);
  assert.equal(rec.event, 'look-ups connected');
  assert.match(rec.agreed, /could change anything in your Linnworks account.*I understand/);
  assert.match(await text(me.get('/admin/approvals')), /Look-ups connected<\/b> <span>Linnworks · for [^·]+ · by [^<]+<\/span><span class="set-note">Agreed to: [^<]*I understand/, 'which agent, and the words agreed to');
});

test('it must be agreed to, filled in and accepted, and what was typed is kept but never a secret', async (t) => {
  const { login, cmd } = await start(t, command(), { two: true });
  const me = await login('owner');
  await me.step();
  const sets = () => cmd.calls().filter((x) => x.a.includes('set'));
  assert.match(await text(me.post('/admin/systems/linnworks/set', { ...LW, agree: '', place: 'owners' })), /Tick the box/);
  assert.match(await text(me.post('/admin/systems/linnworks/set', LW)), /Choose who can use it/, 'nobody is chosen for you');
  const [w] = /name="place" value="(w\d+)"/.exec(await text(me.get('/admin/systems/linnworks'))).slice(1);
  assert.match(await text(me.post('/admin/systems/linnworks/set', { ...LW, place: w, token: ' ' })), /Fill in Permanent token/);
  assert.equal(sets().length, 0);
  const no = await me.post('/admin/systems/linnworks/set', { ...LW, place: w, token: 'wrong' });
  assert.equal(no.status, 400);
  const said = await no.text();
  assert.match(said, /Nothing was changed/);
  assert.match(said, new RegExp(`name="application_id" type="text" value="${ID}"`));
  assert.match(said, new RegExp(`value="${w}" checked`));
  assert.match(said, /name="application_secret" type="password" value=""/);
  assert.match(await text(me.get('/admin/systems/outlook')), /CERT &lt;b&gt;/);
  await me.post('/admin/systems/slack/set', { place: w, token: 'xoxb-1', channels: 'C1, C2\nC1' });
  assert.deepEqual(JSON.parse(sets().at(-1).given).channels, ['C1', 'C2']);
  assert.equal((await me.post('/admin/systems/linnworks/refresh')).status, 404);
  assert.equal((await me.post('/admin/systems/constructor/set')).status, 404);
  assert.equal((await me.get('/admin/systems/constructor')).status, 404);
});

test('nobody else reaches it, from here or from another site', async (t) => {
  const { login, cmd } = await start(t, command(), { workspaces: true });
  const [kate, ann, me] = [await login('kate'), await login('ann'), await login('owner')];
  await me.step();
  await ann.step();
  for (const p of [kate, ann]) {
    assert.ok((await p.get('/admin/systems/linnworks')).status >= 400);
    for (const act of ['set', 'use', 'check', 'remove', 'ask', 'unask']) assert.ok((await p.post(`/admin/systems/linnworks/${act}`, LW)).status >= 400, act);
    assert.ok((await p.post('/admin/connections/use/web', { place: 'owners' })).status >= 400);
  }
  const hers = await text(ann.get('/admin/connections'));
  assert.match(hers, /What TechTeamUp runs on/, 'an admin still opens Connections');
  assert.doesNotMatch(hers, /What the assistant can use/, 'and is not offered what refuses them');
  assert.equal((await me.post('/admin/systems/linnworks/set', LW, 'https://evil.example')).status, 403);
  assert.deepEqual(calls(cmd), []);
});

test('a command that never answers leaves a line saying it is not confirmed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sys-'));
  const file = path.join(dir, 'cmd.mjs');
  const answer = (connected) => fs.writeFileSync(file, `if (process.argv.includes('list')) console.log(JSON.stringify({ ok: true, connected: ${JSON.stringify(connected)}, prepared: [] }));`);
  answer([]);
  const { db, login } = await start(t, { command: `${process.execPath} ${file}` });
  const me = await login('owner');
  await me.step();
  assert.equal((await me.post('/admin/systems/linnworks/set', { ...LW, place: 'a1' })).status, 502);
  assert.equal(logged(db).at(-1).event, 'look-ups connection unclear');
  assert.match(logged(db).at(-1).agreed, /I understand/, 'the login may have been kept, so what was agreed to is too');
  answer(['linnworks']);
  assert.equal((await me.post('/admin/systems/linnworks/remove')).status, 502);
  assert.equal(logged(db).at(-1).event, 'look-ups disconnection unclear');
  fs.writeFileSync(file, '');
  const blind = list(await text(me.get('/admin/connections')));
  assert.match(blind, /The server didn’t answer/);
  assert.doesNotMatch(blind, /Connect Linnworks/, 'nothing is offered as not connected when nobody knows');
});

test('with no command there is no page', async (t) => {
  const { login } = await start(t, { command: '', calls: () => [] });
  const me = await login('owner');
  assert.equal((await me.get('/admin/systems')).status, 404);
  assert.doesNotMatch(await text(me.get('/admin/connections')), /What the assistant can use/);
});

test('an owner picks workspaces, and the login goes to the assistants that work there', async (t) => {
  const { db, login, cmd, ids } = await start(t, command(), { two: true });
  const me = await login('owner');
  await me.step();
  const X = { client_id: 'a', client_secret: 'b' };
  const uses = (id) => listConnections(db, id).filter((c) => c.name === 'xero').map((c) => [c.used_by, ...c.teams]);
  assert.equal((await me.post('/admin/systems/xero/set', { ...X, place: `w${ids.sales}` })).status, 303);
  assert.deepEqual(calls(cmd), ['--agent a2 set xero'], 'and to no other');
  assert.deepEqual([uses(1), uses(ids.a2)], [[], [['teams', ids.sales]]]);
  assert.match(list(await text(me.get('/admin/connections'))), /Kate<\/b><small>in&nbsp;Sales team|and Kate<\/b><small>in&nbsp;Sales team/);
  // Wider: the server passes the login on, so nobody types it again.
  assert.equal((await me.post('/admin/systems/xero/use', [['place', `w${ids.sales}`], ['place', `w${ids.own}`]])).status, 303);
  assert.deepEqual(calls(cmd).slice(1), ['share xero a2']);
  assert.deepEqual(uses(1), [['owners']], 'where only owners work, it is held to owners');
  // Narrower: it leaves the assistant that no longer needs it.
  await me.post('/admin/systems/xero/use', { place: `w${ids.own}` });
  assert.deepEqual(calls(cmd).slice(2), ['--agent a2 remove xero']);
  await me.post('/admin/systems/xero/remove');
  assert.deepEqual(calls(cmd).slice(3), ['remove xero']);
  assert.match(list(await text(me.get('/admin/connections'))), /aria-label="Connect Xero"/);
  // Connected again it is whoever is chosen now, and until it works, owners only.
  assert.deepEqual(uses(ids.a2), [['teams', ids.sales]]);
  assert.equal((await me.post('/admin/systems/xero/set', { ...X, client_secret: 'wrong', place: `w${ids.sales}` })).status, 400);
  assert.deepEqual(uses(ids.a2), [['owners']], 'whoever had it before has not got it back');
});

test('a command that cannot share is given the login for each assistant', async (t) => {
  const { login, cmd, ids } = await start(t, command({ noShare: true }), { two: true });
  const me = await login('owner');
  await me.step();
  const both = [['place', `w${ids.sales}`], ['place', `w${ids.own}`]];
  assert.equal((await me.post('/admin/systems/xero/set', [['client_id', 'a'], ['client_secret', 'b'], ...both])).status, 303);
  assert.deepEqual(calls(cmd), ['--agent a2 set xero', 'share xero a2', 'set xero']);
});

test('the names shown are the people it works for', async (t) => {
  const { db, ids } = await start(t, command(), { two: true });
  const people = db.prepare('SELECT id FROM users').all().map((u) => u.id);
  const agents = { main: agentById(db, 1), a2: agentById(db, ids.a2) };
  const work = { [ids.sales]: 'a2', [ids.own]: 'main' };
  let n = 0;
  // A chat not filed yet, in each workspace, for each person who may start one there.
  const works = (uid, w, name) => {
    if (!T.startsIn(db, uid).some((x) => x.brand_id === w)) return false;
    const sid = `s${++n}`;
    db.prepare('INSERT INTO agent_sessions (session_id, agent_id, since) VALUES (?, ?, 1)').run(sid, agents[work[w]].id);
    db.prepare("INSERT INTO tasks (ref, title, status, brand_id, owner_id, session_id, created_at, updated_at) VALUES (?, 'x', 'working', ?, ?, ?, 1, 1)").run(`X-${n}`, w, uid, sid);
    return mayUse(db, agents[work[w]], sid, name).ok;
  };
  for (const id of [1, ids.a2]) sawConnections(db, id, ['xero']);
  const set = (id, used_by, teams = []) => setConnection(db, id, 'xero', { used_by, teams }, 1);
  for (const [main, sales] of [['owners', 'owners'], ['owners', 'teams'], ['everyone', 'everyone'], ['teams', 'owners']]) {
    set(1, main, main === 'teams' ? [ids.own] : []);
    set(ids.a2, sales, sales === 'teams' ? [ids.sales] : []);
    const u = whoUses(db, 'xero', ['main', 'a2']);
    for (const w of [ids.sales, ids.own]) for (const p of people) assert.equal(!!u.places.find((x) => x.id === w)?.people.some((x) => x.id === p), works(p, w, 'xero'), `${main}/${sales}: person ${p} in ${w}`);
  }
});

test('staff see what works for them, and nothing of what is only an owner’s', async (t) => {
  const { login, ids } = await start(t, command({ offered: ['linnworks', 'xero'] }), { two: true });
  const [me, kate] = [await login('owner'), await login('kate')];
  await me.step();
  const X = { client_id: 'a', client_secret: 'b' };
  const before = await text(kate.get('/connections'));
  assert.match(before, /Not set up for you[\s\S]*Xero/);
  assert.match(before, /href="\/connections" class="menu-link"/);
  await me.post('/admin/systems/xero/set', { ...X, place: `w${ids.own}` });
  const body = (h) => h.slice(h.indexOf('<h1 class="headline">Connections'));
  assert.equal(body(await text(kate.get('/connections'))), body(before), 'the same words whether an owner has it or nobody does');
  await me.post('/admin/systems/xero/use', [['place', `w${ids.sales}`], ['place', `w${ids.own}`]]);
  const after = body(await text(kate.get('/connections')));
  assert.match(after, /You can use these[\s\S]*Xero[\s\S]*You[\s\S]*in&nbsp;Sales team/);
  assert.doesNotMatch(after, /Private|Harbour/, 'not the hidden workspace, nor the account');
  assert.equal((await me.get('/connections')).headers.get('location'), '/admin/connections');
});

test('a colleague who holds the login adds it, once, and only for whom the owner chose', async (t) => {
  const { db, login, cmd, ids, told } = await start(t, command(), { two: true });
  const [me, kate, ann] = [await login('owner'), await login('kate'), await login('ann')];
  await me.step();
  const ask = { place: `w${ids.sales}`, person: ids.kate };
  assert.match(await text(me.post('/admin/systems/linnworks/ask', ask)), /Tick the box/, 'its risk is the owner’s to agree to');
  const form = await text(me.get('/admin/systems/linnworks'));
  assert.match(form.slice(form.indexOf('Somebody else has this login')).split('</details>')[0], /name="agree"/, 'the box is beside the button that needs it');
  assert.equal((await me.post('/admin/systems/linnworks/ask', { ...ask, agree: '1' })).status, 303);
  assert.deepEqual([told[0].task.url, told[0].to], ['/connect/1', [ids.kate]]);
  assert.match(list(await text(me.get('/admin/connections'))), /Waiting for Kate/);
  assert.match(await text(kate.get('/')), /href="\/connect\/1"/);
  assert.equal((await ann.get('/connect/1')).status, 404);
  assert.equal((await me.get('/connect/1')).status, 404, 'an owner does it on their own page');
  const page = await text(kate.get('/connect/1'));
  assert.doesNotMatch(page, /name="place"|name="agree"/);
  assert.equal((await kate.post('/connect/1', { ...LW, token: 'wrong' })).status, 400);
  assert.match(await text(kate.post('/connect/1', { ...LW, place: `w${ids.own}` })), /Linnworks is connected/);
  assert.deepEqual(calls(cmd), ['--agent a2 set linnworks', '--agent a2 set linnworks'], 'where the owner said, whatever was sent');
  assert.deepEqual([told.at(-1).to, told.at(-1).task.title], [[1], 'Linnworks is connected']);
  const rec = logged(db).at(-1);
  assert.deepEqual([rec.name, rec.asked_by !== rec.name, /I understand/.test(rec.agreed)], ['Kate', true, true]);
  assert.match(await text(kate.post('/connect/1', LW)), /dealt with/);
  assert.equal(calls(cmd).length, 2, 'it can’t be used again');
  // Taken back, or by an owner who isn't one any more, it is over too.
  await me.post('/admin/systems/xero/ask', ask);
  await me.post('/admin/systems/xero/unask');
  assert.match(await text(kate.get('/connect/2')), /dealt with/);
  await me.post('/admin/systems/xero/ask', ask);
  db.prepare('UPDATE system_asks SET by_user = ? WHERE id = 3').run(ids.ann);
  assert.match(await text(kate.post('/connect/3', { client_id: 'a', client_secret: 'b' })), /dealt with/);
  assert.equal(calls(cmd).length, 2);
});

test('a request still open follows who the owner has given it to since', async (t) => {
  const { db, login, ids } = await start(t, command(), { two: true });
  const [me, kate] = [await login('owner'), await login('kate')];
  await me.step();
  const X = { client_id: 'a', client_secret: 'b' };
  const both = [['place', `w${ids.sales}`], ['place', `w${ids.own}`]];
  await me.post('/admin/systems/xero/set', [['client_id', 'a'], ['client_secret', 'b'], ...both]);
  await me.post('/admin/systems/xero/ask', [...both, ['person', String(ids.kate)]]);
  await me.post('/admin/systems/xero/use', { place: `w${ids.own}` });
  assert.match(await text(kate.post('/connect/1', X)), /is connected/);
  assert.deepEqual(whoUses(db, 'xero', ['main']).places.map((w) => w.id), [ids.own]);
  assert.doesNotMatch(list(await text(me.get('/admin/connections'))), /id="s-xero"[\s\S]*?Sales team[\s\S]*?aria-label="Change Xero"/, 'Sales doesn’t get it back');
  await me.post('/admin/systems/xero/ask', { place: `w${ids.own}`, person: ids.kate });
  await me.post('/admin/systems/xero/remove');
  assert.match(await text(kate.get('/connect/2')), /dealt with/, 'disconnecting ends it');
});

test('the assistant’s other connections are given out the same way', async (t) => {
  const { db, login, ids } = await start(t, command(), { two: true });
  const me = await login('owner');
  sawConnections(db, ids.a2, ['stock-sheet', 'web-browser', 'web-held']);
  const page = list(await text(me.get('/admin/connections')));
  assert.match(page, /Stock sheet/);
  assert.equal((page.match(/The assistant’s browser/g) || []).length > 0 && !/Sending from its browser/.test(page), true, 'two parts of one thing are one line');
  assert.equal((await me.post('/admin/connections/use/web-browser', { place: `w${ids.sales}` })).status, 303);
  const of = (n) => listConnections(db, ids.a2).find((c) => c.name === n);
  assert.deepEqual([of('web-browser').teams, of('web-held').teams], [[ids.sales], [ids.sales]]);
  assert.match(await text(me.post('/admin/connections/use/stock-sheet')), /Choose who can use it/);
  assert.equal((await me.post('/admin/connections/use/xero', { place: `w${ids.sales}` })).status, 404, 'a system has its own page');
});

test('without a guard in the assistant, its workspaces are one choice, and it says who that is', async (t) => {
  const { login } = await start(t, command(), { workspaces: true });
  const me = await login('owner');
  await me.step();
  const page = await text(me.get('/admin/systems/xero'));
  assert.doesNotMatch(page, /name="place"/, 'nothing to choose that wouldn’t be held to');
  assert.match(page, /Who can use it<\/legend><p>/);
  assert.match(page, /all of them or none/);
});

test('a system’s login is never taken as a key for the assistant to hold', async () => {
  const s = createSystems({ command: command({ offered: ['linnworks'] }).command, agents: ['a2'] });
  assert.equal(await s.notAKey('LINNWORKS_TOKEN'), 'Linnworks');
  assert.equal(await s.notAKey('XERO_CLIENT_SECRET'), null, 'not offered here');
  assert.equal(await createSystems({ command: command().command, agents: ['a2'] }).notAKey('SLACK_POST_TOKEN'), null, 'an install that offers all four by default is left alone');
  assert.equal(await createSystems({}).notAKey('LINNWORKS_TOKEN'), null);
});

test('a command that doesn’t say what it offers is never shown 1Password, which needs a browser’s gate as well', async (t) => {
  const cmd = command();
  const { login } = await start(t, cmd);
  const me = await login('owner');
  await me.step();
  const page = await (await me.get('/admin/connections')).text();
  assert.match(page, /Connect Linnworks/);
  assert.doesNotMatch(page, /1Password/);
  assert.notEqual((await me.post('/admin/systems/onepassword/set', { browser: 'main', token: `ops_${'x'.repeat(120)}` })).status, 303);
  assert.ok(!cmd.calls().some((x) => x.a.includes('set')));
});

test('1Password is set for one browser, never shared or listed as the assistant’s, and says who gets what it signs in to', async (t) => {
  const cmd = command({ offered: ['linnworks', 'onepassword'] });
  const { db, login } = await start(t, cmd, { two: true });
  const me = await login('owner');
  await me.step();
  const token = `ops_${'x'.repeat(120)}`;
  let page = await (await me.get('/admin/systems/onepassword')).text();
  const card = page.slice(page.indexOf('id="b-a2"')).split('</section>')[0];
  const seen = card.slice(0, card.indexOf('<details')); // said without opening anything
  assert.match(seen, /Kate[^<]* share this browser\. Work for any of them can have it sign in with these logins and read what’s there/);
  assert.match(seen, /can also sign it in by hand, and use every login in the vault\. So can anyone you let approve “Sending on a website” later\./);
  assert.doesNotMatch(seen, /Kate[^<]*can sign it in/, 'she approves nothing, so she can’t');
  assert.match(seen, /separate vault, holding only logins that everyone named here may use\. Leave out banking, payroll and HR/);
  assert.match(seen, /is the support login of the people who look after this server for you/);
  assert.ok(!/id="b-main"[^]*?Kate/.test(page.slice(page.indexOf('id="b-main"')).split('</section>')[0]), 'the owners’ own browser doesn’t name her');
  assert.match(await (await me.post('/admin/systems/onepassword/set', { token })).text(), /Choose whose browser/);
  assert.match(await (await me.post('/admin/systems/onepassword/set', { browser: 'a2', token: '' })).text(), /Fill in Service account token/);
  assert.equal(cmd.calls().filter((x) => x.a.includes('set')).length, 0);
  // Ticking workspaces, as the other systems do, gives it to nobody.
  assert.equal((await me.post('/admin/systems/onepassword/use', { place: ['w1', 'w2'] })).status, 404);
  assert.equal((await me.post('/admin/systems/onepassword/ask', { person: '2' })).status, 404);
  assert.equal((await me.post('/admin/systems/onepassword/set', { browser: 'a2', token })).status, 303);
  const c = cmd.calls().filter((x) => x.a.includes('set') || x.a.includes('share'));
  assert.deepEqual(c.map((x) => x.a), [['--agent', 'a2', 'set', 'onepassword']], 'one assistant, by set alone');
  assert.deepEqual(JSON.parse(c[0].given), { token });
  assert.ok(!listConnections(db, 1).concat(listConnections(db, 2)).some((x) => x.name === 'onepassword'), 'not one of an assistant’s own');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all()) assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(token), `in ${name}`);
  page = await (await me.get('/admin/connections')).text();
  assert.match(page.slice(page.indexOf('id="s-onepassword"')).split('</li>')[0], /Kate/, 'the list names everyone who gets it');
  // The switch for signing in by itself, for that browser alone.
  assert.match(await (await me.get('/admin/systems/onepassword')).text(), /It signs in by itself when work needs a website/);
  assert.equal((await me.post('/admin/systems/onepassword/itself', { browser: 'a2', on: '' })).status, 303);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'browser_no_self_sign_in:a2'").get().value, '1');
  assert.match(await (await me.get('/admin/systems/onepassword')).text(), /It waits f/);
  assert.equal((await me.post('/admin/systems/onepassword/itself', { browser: 'a2', on: '1' })).status, 303);
  assert.equal((await me.post('/admin/systems/linnworks/itself', { browser: 'a2', on: '' })).status, 404);
  // The second browser has a token of its own, and taking one away leaves the other.
  await me.post('/admin/systems/onepassword/set', { browser: 'main', token: `${token}y` });
  await me.post('/admin/systems/onepassword/remove', { browser: 'main' });
  page = await (await me.get('/admin/systems/onepassword')).text();
  assert.match(page.slice(page.indexOf('id="b-a2"')).split('</section>')[0], /Disconnect 1Password/);
  assert.doesNotMatch(page.slice(page.indexOf('id="b-main"')).split('</section>')[0], /Disconnect 1Password/);
  assert.match(await (await me.get('/admin/approvals')).text(), /Saved logins disconnected<\/b> <span>1Password · for /);
  // Nor can it be handed to an assistant as a key.
  assert.match(await (await me.post('/admin/keys', { name: 'OP_SERVICE_ACCOUNT_TOKEN', label: 'x', value: token })).text(), /Ask the assistant to connect 1Password instead/);
  const kate = await login('kate');
  assert.ok([302, 303, 403].includes((await kate.get('/admin/systems/onepassword')).status));
});
