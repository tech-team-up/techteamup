import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { canSee, mainAgent, mayUseAgent, savePerson } from '../src/people.js';
import { processLink, processSet } from '../src/processes.js';
import { bindRunKey, issueRunKey, runKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function company(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const add = async (name) => Number(await addPerson(db, { email: `${name}@example.test`, name, role: 'member', password: PW }));
  const [a, b] = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 2').all();
  const task = async (brand, owner = 1, isPrivate = null) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand: brand.name, title: 'Work', brief: 'b', start: false, owner: String(owner), isPrivate })).ref);
  return { ...ctx, a, b, add, task };
}

test('switching on keeps what a process or department showed someone, and an owner can take it away', async (t) => {
  const { db, a, b, add, task } = await company(t);
  const staff = await add('staff');
  const [x, hidden] = [await task(b), await task(b)];
  processSet(db, { name: 'Pay suppliers', brand: b.name, function: 'finance', steps: [{ title: 'Check the bill' }] });
  processLink(db, { process: 'Pay suppliers', step: 'Check the bill', task: x.ref, all_projects: true });
  const p = db.prepare('SELECT id, function FROM processes').get();
  for (const access of [{ process: [String(p.id)] }, { function: [p.function] }]) {
    db.prepare("DELETE FROM meta WHERE key = 'teams_on'").run();
    savePerson(db, staff, { access: { workspace: [String(a.id)], ...access } });
    const see = () => [x, hidden].map((k) => canSee(db, { id: staff, role: 'member' }, k));
    assert.deepEqual(see(), [true, false]);
    T.switchOn(db, 1);
    assert.deepEqual(see(), [true, false]);
    T.setPrivate(db, x.id, true, 1);
    assert.deepEqual(see(), [false, false], 'a private task stays private');
    T.setPrivate(db, x.id, false, 1);
    T.setStanding(db, staff, 'outside', 1);
    assert.deepEqual(see(), [false, false]);
    T.setStanding(db, staff, null, 1);
    T.keepProcessAccess(db, staff, [], 1);
    assert.deepEqual(see(), [false, false]);
  }
});

test('switching on gives nobody the use of an agent they were not allowed', async (t) => {
  const { db, a, add } = await company(t);
  const main = mainAgent(db).id;
  const [no, yes] = [await add('no'), await add('yes')];
  for (const [id, agents] of [[no, []], [yes, [main]]]) savePerson(db, id, { access: { workspace: [String(a.id)] }, agents });
  const may = () => [no, yes].map((id) => mayUseAgent(db, { id, role: 'member' }, main));
  assert.deepEqual(may(), [false, true]);
  T.switchOn(db, 1);
  assert.deepEqual(may(), [false, true]);
  T.setAgentOff(db, no, false, 1);
  assert.deepEqual(may(), [true, true]);
  const later = await add('later');
  T.setPeople(db, a.id, [no, yes, later], 1);
  assert.ok(mayUseAgent(db, { id: later, role: 'member' }, main), 'someone added after');
});

test('an agent\'s key opens a file only where its run may read the task', async (t) => {
  const { db, tasks, adapter, a, b, add, task } = await company(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-files-'));
  const files = createFiles({ db, dir, log: quiet });
  const one = await add('one');
  await add('two'); // in no team
  const [inA, inB, own] = [await task(a, one), await task(b), await task(a, one)];
  const ids = [];
  const put = async (taskId) => {
    const f = await files.saveUpload({ name: 'n.txt', mime: 'text/plain', stream: Readable.from([Buffer.from('secret')]), taskId, by: 1 });
    ids.push(f.id);
  };
  await put(inA.id);
  await put(inB.id);
  await put(own.id);
  await put(null);
  const auth = createAuth({ db, log: quiet, bearer: 'account', runBearer: (k) => runKey(k) });
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, auth, files, mcpToken: 'account', urgentToken: 'u', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const open = async (key) => Promise.all(ids.map(async (id) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/files/${id}`, { headers: { Authorization: `Bearer ${key}` } });
    return (await r.text()).includes('secret');
  }));
  assert.deepEqual(await open('account'), [true, true, true, true], 'teams off: as before');
  T.switchOn(db, 1);
  T.setPeople(db, a.id, [one], 1);
  T.setPrivate(db, own.id, true, one);
  assert.deepEqual(await open('account'), [false, false, false, false], 'the standing key alone');
  const run = (taskId) => {
    const k = issueRunKey(db, one, { taskId });
    bindRunKey(k.token, `r${taskId}`);
    return k.token;
  };
  assert.deepEqual(await open(run(inA.id)), [true, false, false, false], 'a shared task\'s run');
  assert.deepEqual(await open(run(own.id)), [true, false, true, false], 'their private task\'s run');
  assert.deepEqual(await open('nonsense'), [false, false, false, false]);
});

test('a scheduled job with the standing key reads whether work is held, and can\'t change it', async (t) => {
  const { db, tasks, adapter, add } = await company(t);
  await add('one');
  T.switchOn(db, 1);
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, mcpToken: 'account', urgentToken: 'u', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const hold = async (args) => JSON.parse((await (await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer account' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'work_hold', arguments: args } }) })).json()).result.content[0].text);
  const r = await hold({});
  assert.equal(r.refused, undefined);
  assert.equal(Object.values(r).includes(false), true, JSON.stringify(r));
  assert.match((await hold({ hold: true })).refused, /run key/);
});
