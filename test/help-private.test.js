// Help & feedback on a server someone else looks after (HELP_PRIVATE): nothing goes to GitHub or the relay, only
// the operator's socket hands reports over, and the answer comes back to the person who asked and nobody else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { addPerson, setOwner } from '../src/auth.js';
import { createHelp, wantsPrivate } from '../src/help.js';
import { operatorSocket } from '../src/operator.js';
import { createApp } from '../src/server.js';
import { quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
async function rig(t, keepPrivate = true) {
  const s = setup();
  await setOwner(s.db, 'owner@example.test', PW);
  const owner = s.db.prepare("SELECT id FROM users WHERE email = 'owner@example.test'").get().id;
  const staff = await addPerson(s.db, { email: 'staff@example.test', name: 'Sam Lee', role: 'member', password: PW });
  const out = [];
  const asked = [];
  const help = createHelp({ db: s.db, adapter: { complete: async (...a) => (asked.push(a), '{}') }, version: '1.2.3', keepPrivate, log: quiet, retryMs: 10, fetchImpl: async (u, o) => (out.push([u, o]), new Response('{"url":"https://github.com/x/y/issues/1","number":1}', { status: 201 })) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-hp-'));
  const file = path.join(dir, 'o.sock');
  const server = operatorSocket({ file, errors: {}, help: help.private ? help : null, log: { log() {}, error() {} } });
  await until(() => fs.existsSync(file));
  t.after(() => { s.tasks.stop(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const call = (method, url, body) => new Promise((ok, no) => {
    http.request({ socketPath: file, path: url, method }, async (res) => {
      let x = '';
      for await (const p of res) x += p;
      ok({ code: res.statusCode, ...JSON.parse(x) });
    }).on('error', no).end(body ? JSON.stringify(body) : undefined);
  });
  return { ...s, owner, staff, help, out, asked, call };
}

test('private: kept word for word, never sent out or shown to an agent, answered to the person who asked', async (t) => {
  const { help, owner, staff, out, asked, call } = await rig(t);
  const said = 'Acme order 123 to bob@acme.test will not open';
  const r = help.submit({ kind: 'problem', message: said, page: 'https://x.test/t/WORK-7?key=abc' }, { userId: staff });
  await until(() => help.one(r.id, staff).status === 'sent');
  help.submit({ kind: 'question', message: 'How do I add a person?' }, { userId: owner });
  const { reports } = await call('GET', '/help');
  assert.equal(reports.length, 2);
  assert.deepEqual([reports[0].words, reports[0].page, reports[0].email, reports[0].name], [said, '/t/WORK-7', 'staff@example.test', 'Sam Lee']);
  assert.equal(out.length, 0, 'nothing left the server');
  assert.equal(asked.length, 0, 'no agent was asked');
  assert.equal(help.unread(staff), 0);
  assert.deepEqual(await call('POST', '/help/answer', { id: r.id, answer: 'Fixed, try it now.' }), { code: 200, id: r.id, answer: 'Fixed, try it now.' });
  assert.equal(help.one(r.id, staff).answer, 'Fixed, try it now.');
  assert.equal(help.one(r.id, owner), null, 'not even the owner reads another person’s report here');
  assert.ok(!JSON.stringify(help.mine(owner)).includes('Fixed, try'));
  assert.deepEqual([help.unread(staff), help.unread(owner)], [1, 0]);
  help.seen(staff);
  assert.equal(help.unread(staff), 0);
  assert.equal((await call('GET', '/help')).reports.length, 1, 'an answered one is off the list');
  assert.equal((await call('POST', '/help/answer', { id: 999, answer: 'x' })).code, 400);
  assert.equal((await call('POST', '/help/answer', { id: r.id, answer: '' })).code, 400);
});

test('not private: the socket has no help on it and reports go to the project as before', async (t) => {
  const { help, owner, out, call } = await rig(t, false);
  const r = help.submit({ kind: 'idea', message: 'Group tasks by week' }, { userId: owner });
  await until(() => help.one(r.id, owner).status === 'posted');
  assert.equal(out.length, 1);
  assert.equal((await call('GET', '/help')).code, 404);
  assert.ok(!('words' in help.one(r.id, owner)));
});

test('the page says it is private, and shows a dot only for an answer not read yet', async (t) => {
  const { db, tasks, adapter, help } = await rig(t);
  const srv = createApp({ db, tasks, adapter, labeller: null, ask: null, help, voiceTyped: () => true, mcpToken: 'x', log: quiet }).listen(0);
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const page = async () => (await fetch(`${base}/`)).text();
  assert.match(await page(), /help\.js" data-voice="1" data-private="1"/);
  assert.doesNotMatch(await page(), /help-dot/);
  const j = await (await fetch(`${base}/api/help`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"kind":"question","message":"How do I start?"}' })).json();
  await until(() => help.one(j.id).status === 'sent');
  help.answer(j.id, 'Like this.');
  assert.match(await page(), /help-dot/);
  assert.match(await page(), /<span class="account-label">[^<]*<\/span><i class="help-dot"/, "on phones the button is inside the Account menu, so its icon has the dot too");
  assert.equal((await (await fetch(`${base}/api/help/seen`, { method: 'POST' })).json()).seen, 1);
  assert.doesNotMatch(await page(), /help-dot/);
});

test('a report written up for GitHub before the switch, and not posted, stays here after it', async (t) => {
  const { db, help, owner, out } = await rig(t);
  const add = (status) => Number(db.prepare("INSERT INTO help_reports (user_id, kind, words, title, body, status, created_at) VALUES (?, 'problem', 'It broke', 'It broke', 'Body', ?, ?)").run(owner, status, Date.now()).lastInsertRowid);
  const failed = add('failed');
  const midway = add('posting');
  help.retry(failed, owner);
  help.resume();
  await until(() => [failed, midway].every((id) => help.one(id, owner).status === 'sent'));
  assert.equal(out.length, 0, 'nothing went to the relay');
  assert.deepEqual(help.inbox().map((r) => r.id), [failed, midway]);
});

test('an answer to an older report is listed until it is read, past the newest five', async (t) => {
  const { db, help, owner } = await rig(t);
  const ids = Array.from({ length: 7 }, (_, i) => Number(db.prepare("INSERT INTO help_reports (user_id, kind, words, title, status, created_at) VALUES (?, 'question', 'How?', 'How?', 'sent', ?)").run(owner, 1000 + i).lastInsertRowid));
  assert.deepEqual(help.mine(owner).map((r) => r.id), ids.slice(2).reverse());
  help.answer(ids[0], 'Like this.');
  assert.deepEqual(help.mine(owner).map((r) => r.id), [ids[0], ...ids.slice(2).reverse()]);
  help.seen(owner);
  assert.equal(help.mine(owner).length, 5);
});

test('HELP_PRIVATE is private unless it plainly says no', () => {
  for (const v of ['on', 'true', '1', 'ON', 'yes']) assert.ok(wantsPrivate(v), v);
  for (const v of [undefined, '', 'off', 'false', '0', 'no']) assert.ok(!wantsPrivate(v), String(v));
});
