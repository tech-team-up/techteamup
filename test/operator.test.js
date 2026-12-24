// The operator's socket (src/operator.js): error entries are closed on the server with teams on or off, while
// an agent holding the account key alone still can't.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { addPerson, setOwner } from '../src/auth.js';
import { issueAgentKey } from '../src/agentkeys.js';
import { createErrorLog } from '../src/errors.js';
import { agentsHeard } from '../src/heard.js';
import { operatorSocket } from '../src/operator.js';
import { createApp } from '../src/server.js';
import { addAgent } from '../src/people.js';
import { switchOn } from '../src/teams.js';
import { quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';

async function install(t, { teams }) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'staff@example.test', name: 'staff', role: 'member', password: PW });
  if (teams) switchOn(db, 1);
  const errors = createErrorLog({ db, build: 'b1' });
  const id = errors.record({ source: 'server', kind: 'log', message: 'boom' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-op-'));
  const file = path.join(dir, 'operator.sock');
  const said = [];
  const server = operatorSocket({ file, errors, agents: () => agentsHeard(db), log: { log() {}, error: (m) => said.push(m) } });
  const web = createApp({ db, tasks, adapter, errors, mcpToken: 'account-key', version: 'test' }).listen(0, '127.0.0.1');
  await until(() => fs.existsSync(file) && web.address());
  t.after(() => { tasks.stop(); server.close(); web.closeAllConnections(); web.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const post = (body, url = '/errors/mark') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: file, path: url, method: 'POST' }, async (res) => {
      let text = '';
      for await (const part of res) text += part;
      resolve({ code: res.statusCode, ...JSON.parse(text) });
    });
    req.on('error', reject).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  const byKey = async (name, args) => {
    const r = await fetch(`http://127.0.0.1:${web.address().port}/mcp`, {
      method: 'POST',
      headers: { Authorization: 'Bearer account-key', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const text = await r.text();
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').filter((l) => l.startsWith('data:')).at(-1).slice(5)).result;
  };
  const ask = (key, method = 'ping') => fetch(`http://127.0.0.1:${web.address().port}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
  }).then(async (r) => { await r.text(); return r.status; });
  const agents = () => new Promise((resolve, reject) => {
    http.get({ socketPath: file, path: '/agents' }, async (res) => {
      let text = '';
      for await (const part of res) text += part;
      resolve(JSON.parse(text));
    }).on('error', reject);
  });
  return { db, errors, id, file, post, byKey, said, ask, agents };
}

for (const teams of [false, true]) {
  test(`teams ${teams ? 'on' : 'off'}: an entry is marked and comes back as stored`, async (t) => {
    const { errors, id, post } = await install(t, { teams });
    assert.deepEqual(await post({ ids: [id], status: 'reviewed', note: 'Being fixed' }), { code: 200, errors: [{ id, status: 'reviewed', note: 'Being fixed' }], not_found: [] });
    assert.equal(errors.group(id).status, 'reviewed');
  });
}

test('teams on: the account key alone is still refused, and nothing changes', async (t) => {
  const { errors, id, byKey } = await install(t, { teams: true });
  const r = await byKey('errors_mark', { ids: [id], status: 'fixed' });
  assert.ok(!r.isError);
  assert.match(JSON.parse(r.content[0].text).refused, /only with the run key/);
  assert.equal(errors.group(id).status, 'new');
});

test('an unknown id, a wrong status, bad input and any other address are said, not taken as done', async (t) => {
  const { errors, id, post } = await install(t, { teams: true });
  assert.deepEqual(await post({ ids: [id + 99], status: 'fixed' }), { code: 200, errors: [], not_found: [id + 99] });
  for (const bad of [{ ids: [id], status: 'done' }, { status: 'fixed' }, 'not json']) {
    const r = await post(bad);
    assert.equal(r.code, 400);
    assert.ok(r.refused);
  }
  assert.equal((await post({ ids: [id], status: 'fixed' }, '/errors/list')).code, 404);
  assert.equal(errors.group(id).status, 'new');
});

test('only its own user can open the socket; one left behind is replaced, another file never is', async (t) => {
  const { file, errors } = await install(t, { teams: false });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const again = operatorSocket({ file, errors, log: quiet });
  t.after(() => again.close());
  await until(() => again.listening);
  const mine = path.join(path.dirname(file), 'notes.txt');
  fs.writeFileSync(mine, 'keep');
  const said = [];
  operatorSocket({ file: mine, errors, log: { log() {}, error: (m) => said.push(m) } });
  await until(() => said.length);
  assert.match(said[0], /EADDRINUSE/);
  assert.equal(fs.readFileSync(mine, 'utf8'), 'keep');
});

test('an agent is heard from by its own key only, and one that is refused is not heard from', async (t) => {
  const { db, ask, agents } = await install(t, { teams: true });
  const second = addAgent(db, { name: 'Second' });
  const key = issueAgentKey(db, second.id);
  const heard = async () => Object.fromEntries((await agents()).agents.map((a) => [a.key, a.heard]));
  assert.deepEqual(await heard(), { main: null, [second.key]: null });
  assert.equal(await ask('an old key'), 401);
  assert.deepEqual(await heard(), { main: null, [second.key]: null });
  assert.equal(await ask(key), 200);
  assert.deepEqual(await heard(), { main: null, [second.key]: 0 });
  assert.equal(await ask('account-key'), 200);
  assert.deepEqual(await heard(), { main: 0, [second.key]: 0 });
  assert.ok((await agents()).up >= 0);
  assert.deepEqual(agentsHeard(db, Date.now() + 600_000).map((a) => a.heard >= 599), [true, true]);
});
