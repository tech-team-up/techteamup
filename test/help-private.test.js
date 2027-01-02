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
import { removePerson } from '../src/people.js';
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
  assert.equal(help.ticket(r.id, staff).replies[0].words, 'Fixed, try it now.');
  assert.equal(help.ticket(r.id, owner), null);
  assert.throws(() => help.reply(r.id, owner, { message: 'Me too' }), (e) => e.status === 404, 'nor writes on it');
  assert.equal(help.one(r.id, owner), null, 'not even the owner reads another person’s report here');
  assert.ok(!JSON.stringify(help.mine(owner)).includes('Fixed, try'));
  assert.deepEqual([help.unread(staff), help.unread(owner)], [1, 0]);
  assert.equal(help.read(r.id, owner), 0);
  assert.equal(help.unread(staff), 1, 'somebody else opening the address reads nothing');
  help.read(r.id, staff);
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
  assert.equal(help.ticket(r.id, owner), null, 'its page is on GitHub');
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
  assert.match(await (await fetch(`${base}/feedback`)).text(), /New answer/);
  const own = await fetch(`${base}/feedback/${j.id}`);
  assert.match(own.headers.get('cache-control'), /no-store/);
  assert.match(await own.text(), /Like this\./);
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

test('/feedback lists everything, an answer not read yet first', async (t) => {
  const { db, help, owner } = await rig(t);
  const ids = Array.from({ length: 7 }, (_, i) => Number(db.prepare("INSERT INTO help_reports (user_id, kind, words, title, status, created_at) VALUES (?, 'question', 'How?', 'How?', 'sent', ?)").run(owner, 1000 + i).lastInsertRowid));
  assert.deepEqual(help.mine(owner).map((r) => r.id), [...ids].reverse());
  help.answer(ids[0], 'Like this.');
  help.answer(ids[1], 'And this.');
  help.read(ids[1], owner);
  assert.deepEqual(help.mine(owner).map((r) => [r.id, r.unread, r.answered]).slice(0, 3), [[ids[0], true, true], [ids[1], false, true], [ids[6], false, false]]);
});

test('a reply goes back to the people who run the server with what came before, once, and no answer skips it', async (t) => {
  const { help, staff, call } = await rig(t);
  const { id } = help.submit({ kind: 'problem', message: 'It broke' }, { userId: staff });
  await until(() => help.one(id, staff).status === 'sent');
  await call('POST', '/help/answer', { id, answer: 'Fixed.' });
  assert.equal((await call('GET', '/help')).reports.length, 0);
  const cid = '11111111-2222-4333-8444-555555555555';
  const one = help.reply(id, staff, { message: 'Still broken', client_id: cid });
  assert.deepEqual(help.reply(id, staff, { message: 'Still broken', client_id: cid }), one, 'sent twice, there once');
  const two = help.reply(id, staff, { message: 'On my phone too' });
  const [r] = (await call('GET', '/help')).reports;
  assert.deepEqual([r.id, r.reply, r.words, r.email], [id, two.id, 'Still broken\n\nOn my phone too', 'staff@example.test']);
  assert.deepEqual(r.parts, [{ id: one.id, words: 'Still broken' }, { id: two.id, words: 'On my phone too' }]);
  assert.deepEqual(r.earlier.map((x) => [x.from, x.words]), [['them', 'It broke'], ['support', 'Fixed.']]);
  for (const reply of [undefined, one.id]) assert.equal((await call('POST', '/help/answer', { id, answer: 'Sorry', reply })).code, 400, 'there is more they have not read');
  assert.equal((await call('POST', '/help/answer', { id, answer: 'Now it is.', reply: two.id })).code, 200);
  assert.equal((await call('GET', '/help')).reports.length, 0);
  assert.deepEqual(help.ticket(id, staff).replies.map((x) => x.words), ['Fixed.', 'Still broken', 'On my phone too', 'Now it is.']);
  assert.throws(() => help.reply(id, staff, { message: '  ' }), /Write your reply/);
});

test('an answer from before there were replies is on the report, once, read or not as it was', async (t) => {
  const { db, owner } = await rig(t);
  const add = (seen) => Number(db.prepare("INSERT INTO help_reports (user_id, kind, words, title, status, created_at, answer, answered_at, answer_seen_at, private) VALUES (?, 'question', 'How?', 'How?', 'sent', 1, 'Like this.', 2, ?, 1)").run(owner, seen).lastInsertRowid);
  const ids = [add(null), add(3)];
  for (let i = 0; i < 2; i++) {
    const help = createHelp({ db, version: '1', keepPrivate: true, log: quiet });
    assert.deepEqual(ids.map((id) => help.ticket(id, owner).replies.map((x) => [x.words, x.seen_at])), [[['Like this.', null]], [['Like this.', 3]]]);
    assert.equal(help.inbox().length, 0);
  }
});

test('someone new never finds the reports of a person who was removed', async (t) => {
  const { db, help, staff } = await rig(t);
  const { id } = help.submit({ kind: 'problem', message: 'My private words' }, { userId: staff });
  await until(() => help.one(id, staff).status === 'sent');
  removePerson(db, staff);
  const next = await addPerson(db, { email: 'new@example.test', name: 'New', role: 'member', password: PW });
  assert.deepEqual([help.mine(next), help.ticket(id, next), help.one(id, next)], [[], null, null]);
  assert.equal(help.inbox()[0].words, 'My private words', 'whoever answers still has it');
});

test('HELP_PRIVATE is private unless it plainly says no', () => {
  for (const v of ['on', 'true', '1', 'ON', 'yes']) assert.ok(wantsPrivate(v), v);
  for (const v of [undefined, '', 'off', 'false', '0', 'no']) assert.ok(!wantsPrivate(v), String(v));
});
