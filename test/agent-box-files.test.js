import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { createFiles, AGENT_FILE_MAX, BOX_CALLS_MAX, BOX_WRONG_MAX } from '../src/files.js';
import { addAgent } from '../src/people.js';
import { issueAgentKey } from '../src/agentkeys.js';
import { issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function start(t, { teams = true } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  if (teams) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    const fin = T.allTeams(db).find((x) => x.name === 'Finance').brand_id;
    T.setPeople(db, fin, [...T.peopleIn(db, fin), kate], 1);
  }
  const files = createFiles({ db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-box-')), log: quiet });
  const app = createApp({ db, tasks, adapter, files, auth: createAuth({ db, log: quiet, bearer: 'account' }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const task = async (owner, isPrivate = false) => {
    const { ref } = await tasks.create({ brand: teams ? 'Finance' : 'SC', title: 'Work', brief: 'b', start: false, owner: String(owner), isPrivate });
    const row = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${ref}`, row.id);
    return { ...row, session: `s-${ref}` };
  };
  const put = (x, name, words, by) => files.saveUpload({ name, mime: '', stream: Readable.from([Buffer.from(words)]), taskId: x.id, by });
  const call = (p, { key = 'account', ...o } = {}) => fetch(`http://127.0.0.1:${server.address().port}/api/agent/files${p}`, { ...o, headers: key ? { Authorization: `Bearer ${key}` } : {} });
  return { db, files, kate, task, put, call };
}

for (const teams of [true, false]) test(`a box gets its own task's files and no other's (teams ${teams ? 'on' : 'off'})`, async (t) => {
  const { db, kate, task, put, call } = await start(t, { teams });
  const [mine, other, secret] = [await task(kate), await task(kate), await task(1, teams)];
  const a = await put(mine, 'prices.csv', 'cup,1', kate);
  const b = await put(other, 'other.csv', 'x', kate);
  const c = await put(secret, 'pay.csv', 'secret', 1);
  assert.deepEqual((await (await call(`?session=${mine.session}`)).json()).files.map((f) => f.name), ['prices.csv']);
  assert.equal(await (await call(`/${a.id}?session=${mine.session}`)).text(), 'cup,1');
  for (const f of [b, c]) assert.equal((await call(`/${f.id}?session=${mine.session}`)).status, 404, `${f.name} is another task's`);
  // No task behind the conversation, no key, somebody's run key or a login's cookie: nothing.
  assert.equal((await call('?session=nobody')).status, 404);
  assert.equal((await call('')).status, 404);
  for (const key of ['', 'wrong', ...(teams ? [issueRunKey(db, kate, { taskId: mine.id }).token] : [])]) assert.equal((await call(`?session=${mine.session}`, { key })).status, 401);
});

test('another agent reaches no conversation but its own', async (t) => {
  const { db, kate, task, put, call } = await start(t);
  const mine = await task(kate);
  const f = await put(mine, 'prices.csv', 'cup,1', kate);
  const key = issueAgentKey(db, addAgent(db, { name: 'Stock assistant' }).id);
  assert.equal((await call(`?session=${mine.session}`, { key })).status, 404);
  assert.equal((await call(`/${f.id}?session=${mine.session}`, { key })).status, 404);
  assert.equal((await call(`?session=${mine.session}&name=a.csv`, { key, method: 'PUT', body: 'x' })).status, 404);
});

test('what the box makes goes on its own task, within limits', async (t) => {
  const { db, kate, task, call } = await start(t);
  const mine = await task(kate);
  const send = (name, body, o = {}) => call(`?session=${o.session || mine.session}&name=${encodeURIComponent(name)}`, { method: 'PUT', body });
  const r = await (await send('../../etc/Report June.xlsx', 'PK')).json();
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(r.id);
  assert.deepEqual([row.name, row.task_id, row.sent_with, row.uploaded_by, r.link], ['Report June.xlsx', mine.id, 'agent', null, `/files/${r.id}`]);
  for (const name of ['run.sh', 'page.html', 'x.svg', 'x.exe', 'none']) assert.equal((await send(name, 'x')).status, 415, name);
  assert.equal((await send('a.pdf', 'x', { session: 'nobody' })).status, 404);
  assert.equal((await send('big.zip', Buffer.alloc(AGENT_FILE_MAX + 1)).catch(() => ({ status: 413 }))).status, 413);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM files').get().n, 1);
});

test('wrong keys are cut off, and an agent gets a ceiling', async (t) => {
  const { kate, task, call } = await start(t);
  const mine = await task(kate);
  const go = async (n, key) => {
    const all = [];
    for (let i = 0; i < n; i++) all.push((await call(`?session=${mine.session}`, { key })).status);
    return all;
  };
  assert.ok((await go(BOX_CALLS_MAX, 'account')).every((s) => s === 200));
  assert.equal((await call(`?session=${mine.session}`)).status, 429);
  const wrong = await go(BOX_WRONG_MAX + 5, 'guess');
  assert.deepEqual([wrong.filter((s) => s === 401).length, wrong.at(-1)], [BOX_WRONG_MAX, 429]);
});

test('listing, opening and handing over count towards one ceiling, each agent its own', async (t) => {
  const { db, kate, task, put, call } = await start(t);
  const mine = await task(kate);
  const f = await put(mine, 'prices.csv', 'cup,1', kate);
  const ways = [() => call(`?session=${mine.session}`), () => call(`/${f.id}?session=${mine.session}`), () => call(`?session=${mine.session}&name=run.sh`, { method: 'PUT', body: 'x' })];
  for (let i = 0; i < BOX_CALLS_MAX; i++) assert.notEqual((await ways[i % 3]()).status, 429);
  for (const go of ways) {
    const r = await go();
    assert.deepEqual([r.status, await r.json()], [429, { error: 'Too many files at once. Wait a minute.' }]);
  }
  const other = issueAgentKey(db, addAgent(db, { name: 'Stock assistant' }).id);
  assert.equal((await call(`?session=${mine.session}`, { key: other })).status, 404, 'another agent has its own ceiling');
});

test('a wrong key of any letters is refused and counted', async (t) => {
  const { kate, task, call } = await start(t);
  const mine = await task(kate);
  const odd = 'accoun\u00e9'; // as many letters as the real key, one byte more
  const all = [];
  for (let i = 0; i < BOX_WRONG_MAX + 1; i++) all.push((await call(`?session=${mine.session}`, { key: odd })).status);
  assert.deepEqual([all.filter((s) => s === 401).length, all.at(-1)], [BOX_WRONG_MAX, 429]);
  assert.equal((await call('/../may', { key: odd, method: 'POST' })).status, 401, 'the question about a connection too');
});
