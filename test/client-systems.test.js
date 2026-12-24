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
import { listConnections, sawConnections, setConnection } from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

const PW = ['correct', 'horse', 'battery', 'staple'].join(' ');
const ID = '11111111-2222-3333-4444-555555555555';
// A stand-in for the server's command: it writes down what it was asked and given.
function command() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sys-'));
  const file = path.join(dir, 'cmd.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';
const given = fs.readFileSync(0, 'utf8');
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(`${dir}/log`)}, JSON.stringify({ a, given }) + '\\n');
const act = a.find((x) => ['list', 'set', 'check', 'remove', 'prepare'].includes(x));
console.error('noise ' + given);
if (given.includes('wrong')) console.log(JSON.stringify({ ok: false, message: 'Linnworks didn’t accept the sign-in. Nothing was changed.' }));
else if (act === 'list') console.log(JSON.stringify({ ok: true, connected: ['xero'], prepared: [], ...(a.includes('a2') ? { offered: ['slack'] } : {}) }));
else if (act === 'prepare') console.log(JSON.stringify({ ok: true, certificate: 'CERT <b>', ends: '2028-12-23' }));
else console.log(JSON.stringify({ ok: true, message: 'Connected.' }));
`);
  return { command: `${process.execPath} ${file}`, calls: () => (fs.existsSync(`${dir}/log`) ? fs.readFileSync(`${dir}/log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []) };
}
async function start(t, cmd = command(), { workspaces = false } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const ann = Number(await addPerson(db, { email: 'ann@example.test', name: 'Ann', role: 'admin', password: PW }));
  if (workspaces) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    T.setStanding(db, ann, null, 1);
    assert.equal(T.isOwner(db, ann), false);
  }
  const app = createApp({ db, tasks, adapter, systems: createSystems({ command: cmd.command, agents: ['a2'] }), auth: createAuth({ db, log: quiet, delayMs: 1 }), gateBox: createSecretBox(Buffer.alloc(32, 3)), log: quiet });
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
  return { db, login, cmd };
}
const LW = { application_id: ID, application_secret: ID, token: 'tok-secret-value-123', agree: '1' };

test('an owner past their second step connects a system, and the login is kept nowhere here', async (t) => {
  const { db, login, cmd } = await start(t);
  const me = await login('owner');
  assert.match((await me.get('/admin/systems')).headers.get('location'), /^\/second-step/);
  assert.match((await me.post('/admin/systems/linnworks/set', LW)).headers.get('location'), /^\/second-step/);
  assert.equal(cmd.calls().length, 0, 'nothing runs before the code');
  await me.step();
  const page = await (await me.get('/admin/systems')).text();
  assert.match(page, /Linnworks has no read-only login/);
  assert.match(page, /Disconnect Xero/);
  const some = await (await me.get('/admin/systems?agent=a2')).text();
  assert.deepEqual([...some.matchAll(/id="s-(\w+)"/g)].map((m) => m[1]), ['xero', 'slack'], 'only what is offered, and what is already connected');
  const r = await me.post('/admin/systems/linnworks/set', LW);
  const said = await r.text();
  assert.equal(r.status, 200);
  assert.match(said, /Linnworks: Connected\./);
  assert.ok(!said.includes(LW.token), 'never shown again');
  const c = cmd.calls().find((x) => x.a.includes('set'));
  assert.deepEqual(c.a, ['set', 'linnworks'], 'never in its arguments, which every user on the server can see');
  assert.deepEqual(JSON.parse(c.given), { application_id: ID, application_secret: ID, token: LW.token });
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%'").all()) assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()).includes(LW.token), `in ${name}`);
  const rec = JSON.parse(db.prepare('SELECT what FROM gated_log ORDER BY id DESC LIMIT 1').get().what);
  assert.equal(rec.event, 'look-ups connected');
  assert.match(rec.agreed, /could change anything in your Linnworks account.*I understand/);
  const shown = await (await me.get('/admin/approvals')).text();
  assert.match(shown, /Look-ups connected<\/b> <span>Linnworks · for [^·]+ · by [^<]+<\/span><span class="set-note">Agreed to: [^<]*I understand/, 'which agent, and the words agreed to');
  assert.match(page, /Everyone this assistant works for can use what you connect/, 'no owners-only promise with nothing to hold it');
});

test('it must be agreed to, filled in and accepted, for the assistant chosen', async (t) => {
  const { login, cmd } = await start(t);
  const me = await login('owner');
  await me.step();
  const sets = () => cmd.calls().filter((x) => x.a.includes('set'));
  assert.match(await (await me.post('/admin/systems/linnworks/set', { ...LW, agree: '' })).text(), /Tick the box/);
  assert.match(await (await me.post('/admin/systems/linnworks/set', { ...LW, token: ' ' })).text(), /Fill in Token/);
  assert.equal(sets().length, 0);
  const no = await me.post('/admin/systems/linnworks/set', { ...LW, token: 'wrong' });
  assert.equal(no.status, 400);
  assert.match(await no.text(), /Nothing was changed/);
  await me.post('/admin/systems/slack/set', { agent: 'a2', token: 'xoxb-1', channels: 'C1, C2\nC1' });
  assert.deepEqual([sets().at(-1).a, JSON.parse(sets().at(-1).given).channels], [['--agent', 'a2', 'set', 'slack'], ['C1', 'C2']]);
  assert.match(await (await me.post('/admin/systems/outlook/prepare')).text(), /CERT &lt;b&gt;/);
  assert.equal((await me.post('/admin/systems/linnworks/refresh')).status, 404);
  assert.equal((await me.post('/admin/systems/constructor/set')).status, 404);
});

test('nobody else reaches it, from here or from another site', async (t) => {
  const { login, cmd } = await start(t, command(), { workspaces: true });
  const [kate, ann, me] = [await login('kate'), await login('ann'), await login('owner')];
  await me.step();
  await ann.step();
  for (const p of [kate, ann]) {
    assert.ok((await p.get('/admin/systems')).status >= 400);
    assert.ok((await p.post('/admin/systems/linnworks/set', LW)).status >= 400);
  }
  const conns = async (p) => (await p.get('/admin/connections')).text();
  assert.match(await conns(me), /href="\/admin\/systems"/);
  const hers = await conns(ann);
  assert.match(hers, /Outside services the app's features use/, 'an admin still opens Connections');
  assert.doesNotMatch(hers, /Your own systems/, 'and is not offered a page that refuses them');
  assert.equal((await me.post('/admin/systems/linnworks/set', LW, 'https://evil.example')).status, 403);
  assert.equal(cmd.calls().length, 0);
});

test('a command that never answers leaves a line saying it is not confirmed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sys-'));
  const file = path.join(dir, 'cmd.mjs');
  fs.writeFileSync(file, "if (process.argv.includes('list')) console.log(JSON.stringify({ ok: true, connected: [], prepared: [] }));");
  const { db, login } = await start(t, { command: `${process.execPath} ${file}` });
  const me = await login('owner');
  await me.step();
  assert.equal((await me.post('/admin/systems/linnworks/set', LW)).status, 502);
  const line = () => JSON.parse(db.prepare('SELECT what FROM gated_log ORDER BY id DESC LIMIT 1').get().what);
  const last = () => line().event;
  assert.equal(last(), 'look-ups connection unclear');
  assert.match(line().agreed, /I understand/, 'the login may have been kept, so what was agreed to is too');
  assert.equal((await me.post('/admin/systems/linnworks/remove')).status, 502);
  assert.equal(last(), 'look-ups disconnection unclear');
  fs.writeFileSync(file, '');
  const blind = await (await me.get('/admin/systems')).text();
  assert.match(blind, /The server didn’t answer/);
  assert.doesNotMatch(blind, /Not connected/, 'nothing is called not connected when nobody knows');
});

test('with no command there is no page', async (t) => {
  const { login } = await start(t, { command: '', calls: () => [] });
  const me = await login('owner');
  assert.equal((await me.get('/admin/systems')).status, 404);
  assert.doesNotMatch(await (await me.get('/admin/connections')).text(), /Your own systems/);
});

test('connected again, a system starts with company owners; a changed login keeps who uses it', async (t) => {
  const { db, login } = await start(t, command(), { workspaces: true });
  const me = await login('owner');
  await me.step();
  const agent = db.prepare('SELECT id FROM agents ORDER BY id LIMIT 1').get().id;
  const team = T.allTeams(db)[0].brand_id;
  assert.match(await (await me.get('/admin/systems')).text(), /Everyone this assistant works for/, 'no guard has reported yet');
  sawConnections(db, agent, ['linnworks', 'xero']);
  assert.match(await (await me.get('/admin/systems')).text(), /works only on company owners’ tasks that nobody else can read/);
  for (const n of ['linnworks', 'xero']) setConnection(db, agent, n, { used_by: 'teams', teams: [team] }, 1);
  const uses = () => Object.fromEntries(listConnections(db, agent).map((c) => [c.name, [c.used_by, c.teams.length]]));
  // The stand-in says xero is connected and linnworks isn't.
  assert.equal((await me.post('/admin/systems/linnworks/set', { ...LW, agree: '' })).status, 400);
  assert.deepEqual(uses().linnworks, ['teams', 1], 'a form not filled in changes nothing');
  assert.equal((await me.post('/admin/systems/linnworks/set', LW)).status, 200);
  assert.equal((await me.post('/admin/systems/xero/set', { client_id: 'a', client_secret: 'b' })).status, 200);
  assert.deepEqual(uses(), { linnworks: ['owners', 0], xero: ['teams', 1] });
  assert.equal((await me.post('/admin/systems/slack/set', { token: 'xoxb-1', channels: 'C1' })).status, 200);
  assert.deepEqual(uses().slack, ['owners', 0], 'on the card at once, for owners');
});
