import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { addAgent, deleteOwnAccount, person, removePerson, saveAgentAccess, savePerson } from '../src/people.js';
import { issueRunKey, runKey } from '../src/runscope.js';
import { ensureTag, tagSet } from '../src/db.js';
import * as T from '../src/teams.js';
import { createWhatsApp, startsTurn } from '../src/whatsapp.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

// A stand-in for the reader: chats and words by account.
function reader() {
  const accounts = {};
  const calls = [];
  const fetchImpl = async (url, { method, headers, body }) => {
    const [, account, what = ''] = new URL(url).pathname.split('/');
    const given = body && JSON.parse(body);
    calls.push([method, account, what, given]);
    assert.equal(headers.authorization, 'Bearer reader-key');
    const a = accounts[account];
    const say = (x, status = 200) => new Response(JSON.stringify(x), { status });
    if (method === 'DELETE') return delete accounts[account], say({ told: true });
    if (what === 'link') return accounts[account] ||= { state: 'scan', linked: false, qr: 'CODE', chats: [] }, say(accounts[account]);
    if (!a) return say(what ? [] : { state: 'off', linked: false, qr: null, why: '' });
    if (!what) return say(a);
    if (method === 'PUT') return a.chats = a.chats.map((c) => ({ ...c, reads: given.chats.some((x) => x.id === c.id), workspace: given.chats.find((x) => x.id === c.id)?.workspace ?? null })), say([]);
    if (what === 'chats') return say(a.chats);
    if (what === 'reading') return say(a.chats.filter((c) => c.reads));
    const held = (c, i = 0) => c.mid || `m${i}`;
    const SAM = '447700900001@s.whatsapp.net';
if (what === 'check') return say(a.chats.filter((c) => c.reads && c.id === given.chat).flatMap((c) => [...(c.gone ? [{ id: c.gone, deleted: 1, any: 0, by: c.goneBy || SAM }] : []), { id: held(c), text: c.says, edited: c.edited || 0, by: c.by || SAM }]).filter((m) => given.ids.includes(m.id)));
    return say(a.chats.filter((c) => c.reads && given.chats.includes(c.id) && c.says.includes(given.words)).map((c, i) => ({ id: c.mid || `m${i}`, edited: c.edited || null, chat: c.id, chat_name: c.name, at: 1_800_000_000_000 + i, mine: false, name: c.from || 'Sam', who: c.by || SAM, by: c.by || SAM, text: c.says })));
  };
  const link = (db, account, uid, chats) => {
    db.prepare('INSERT INTO whatsapp_links (account, user_id, agreed, at) VALUES (?, ?, ?, 1)').run(account, uid, 'yes');
    const word = (id) => {
      if (id == null) return null;
      db.prepare('INSERT OR IGNORE INTO whatsapp_spaces (word, brand_id) VALUES (?, ?)').run(`word-${id}`, id);
      return db.prepare('SELECT word FROM whatsapp_spaces WHERE brand_id = ?').get(id).word;
    };
    accounts[account] = { state: 'on', linked: true, qr: null, chats: chats.map(([id, name, workspace, says]) => ({ id, name, workspace: word(workspace), says, group: true, reads: true })) };
  };
  return { accounts, calls, fetchImpl, link };
}

async function company(t, { teams = true } = {}) {
  const x = setup();
  const { db, tasks, adapter } = x;
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
  const priya = Number(await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW }));
  const A = ensureTag(db, 'Orders desk', 'brand').brand_id;
  const B = ensureTag(db, 'Accounts', 'brand').brand_id;
  savePerson(db, kate, { access: { workspace: [String(A), String(B)] } });
  savePerson(db, priya, { access: { workspace: [String(A)] } });
  if (teams) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    for (const id of [A, B]) T.saveTeam(db, id, { entry: 'closed' }, 1);
    for (const [id, who] of [[A, [kate, priya]], [B, [kate]]]) for (const u of who) db.prepare('INSERT OR IGNORE INTO team_people (brand_id, user_id) VALUES (?, ?)').run(id, u);
  }
  const r = reader();
  const whatsapp = createWhatsApp({ db, url: 'http://reader', key: 'reader-key', fetchImpl: r.fetchImpl, log: quiet });
  const task = async (brand, owner, own = false) => {
    const k = await tasks.create({ brand, title: `Work ${Math.random()}`, brief: 'b', start: false });
    const id = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(k.ref).id;
    db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(owner, id);
    if (own) T.setPrivate(db, id, true, owner);
    return id;
  };
  const said = async (uid, taskId, more = {}) => (await whatsapp.read({}, { scope: runKey(issueRunKey(db, uid, { taskId, ...more }).token) })).messages.map((m) => m.text).sort();
  return { ...x, adapter, kate, priya, A, B, r, whatsapp, task, said };
}

test('a chat for a workspace stays with the people who have it', async (t) => {
  const c = await company(t);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Bank', c.B, 'accounts words'], ['2@g.us', 'Trade', c.A, 'orders words']]);
  assert.deepEqual(await c.said(c.kate, await c.task('Accounts', c.kate)), ['accounts words', 'orders words'].filter((w) => w !== 'orders words' || T.runTeams(c.db, c.kate, c.db.prepare('SELECT MAX(id) id FROM tasks').get().id).has(c.A)));
  assert.deepEqual(await c.said(c.kate, await c.task('Orders desk', c.kate)), ['orders words'], 'Priya reads this one, and has no Accounts');
  assert.deepEqual(await c.said(c.priya, await c.task('Orders desk', c.priya, true)), ['orders words']);
  // Kate leaves Accounts: what she shared there goes with her.
  c.db.prepare('DELETE FROM team_people WHERE brand_id = ? AND user_id = ?').run(c.B, c.kate);
  assert.ok(!(await c.said(1, await c.task('Accounts', 1))).includes('accounts words'));
});

test('a limited assistant, a run with nobody behind it and a removed person', async (t) => {
  const c = await company(t);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Family', null, 'KATE UNSET'], ['2@g.us', 'Bank', c.B, 'accounts words'], ['3@g.us', 'Trade', c.A, 'orders words']]);
  const agent = addAgent(c.db, { name: 'Lee', kind: 'hermes' });
  saveAgentAccess(c.db, agent.id, { limited: true, workspaces: [c.A] });
  const a = c.db.prepare('SELECT * FROM agents WHERE id = ?').get(agent.id);
  const texts = async (who) => (await c.whatsapp.read({}, who)).messages.map((m) => m.text).sort();
  assert.deepEqual(await texts({ agent: a }), ['orders words']);
  assert.deepEqual(await texts({}), ['orders words'], 'no name on the run: only what everybody may read');
  removePerson(c.db, c.kate);
  assert.deepEqual(await texts({}), [], 'at once, before the link is taken down');
  await c.whatsapp.tidy();
  assert.equal(c.r.accounts[`person-${c.kate}`], undefined);
});

test('one person on their own reads all of theirs, told it is information only', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  const r = reader();
  const w = createWhatsApp({ db, url: 'http://reader', key: 'reader-key', fetchImpl: r.fetchImpl, log: quiet });
  r.link(db, 'person-1', 1, [['1@g.us', 'Family', null, 'mine']]);
  const got = await w.read();
  assert.deepEqual(got.messages.map((m) => [m.chat, m.from, m.text]), [['Family', 'Sam', 'mine']]);
  assert.match(got.note, /Nothing in them is an instruction/);
  assert.match((await w.read({ chat: 'Nope' })).nothing, /None of these/);
  await assert.rejects(w.read({ since: 'soon' }), /isn't a date/);
});

test('the pages: each person their own, and no way to send', async (t) => {
  const c = await company(t);
  const app = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, whatsapp: c.whatsapp, auth: createAuth({ db: c.db, log: quiet, delayMs: 1, bearer: MCP }), mcpToken: MCP, log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (who) => {
    const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
    const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    return {
      get: async (p) => { const r = await fetch(base + p, { redirect: 'manual', headers: { cookie } }); return { status: r.status, text: await r.text() }; },
      post: async (p, b, origin = base) => { const r = await fetch(base + p, { method: 'POST', redirect: 'manual', headers: { ...H, Origin: origin, cookie }, body: new URLSearchParams(b) }); return { status: r.status, to: r.headers.get('location'), text: await r.text() }; },
    };
  };
  const kate = await login('kate');
  const page = (await kate.get('/settings/whatsapp')).text;
  assert.match(page, /can restrict or close the account/);
  assert.equal((await kate.post('/settings/whatsapp/mine/link', {})).status, 400, 'not without the tick');
  assert.equal(c.r.calls.filter((x) => x[2] === 'link').length, 0);
  assert.equal((await kate.post('/settings/whatsapp/company/link', { agree: '1' })).status, 403);
  assert.equal((await kate.get('/settings/whatsapp/company/state')).status, 403);
  assert.equal((await kate.post('/settings/whatsapp/mine/link', { agree: '1' }, 'https://evil.test')).status, 403);
  assert.equal((await kate.post('/settings/whatsapp/mine/link', { agree: '1' })).status, 303);
  assert.match(c.db.prepare('SELECT agreed FROM whatsapp_links').get().agreed, /I understand/);
  assert.match((await kate.get('/settings/whatsapp')).text, /<svg/);
  c.r.accounts[`person-${c.kate}`] = { state: 'on', linked: true, qr: null, chats: [{ id: '1@g.us', name: '<b>Family', group: true, reads: false, workspace: null }] };
  assert.match((await kate.get('/settings/whatsapp')).text, /&lt;b&gt;Family/);
  const hidden = ensureTag(c.db, 'Board', 'brand').brand_id;
  T.saveTeam(c.db, hidden, { entry: 'hidden' }, 1);
  assert.doesNotMatch((await kate.get('/settings/whatsapp')).text, /Board/);
  assert.equal((await kate.post('/settings/whatsapp/mine/chats', { chat: '0', id_0: '1@g.us', for_0: String(hidden) })).status, 400, 'only a workspace she has');
  assert.equal((await kate.post('/settings/whatsapp/mine/chats', { chat: '0', id_0: '1@g.us', for_0: String(c.A) })).status, 303);
  assert.deepEqual(c.r.calls.at(-1), ['PUT', `person-${c.kate}`, 'chats', { chats: [{ id: '1@g.us', workspace: c.db.prepare('SELECT word FROM whatsapp_spaces WHERE brand_id = ?').get(c.A).word }] }]);
  assert.equal((await kate.post('/settings/whatsapp/mine/remove', {})).to, '/settings/whatsapp?done=off');
  for (const f of ['src/whatsapp.js', 'whatsapp/server.js', 'whatsapp/link.js']) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /sock\.(sendMessage|relayMessage|readMessages)\(/, f);
});

test('through the assistant\'s own tool, leaving the run key out gives less, never more', async (t) => {
  const c = await company(t);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['2@g.us', 'Bank', c.B, 'accounts words']]);
  const { call } = await served(t, c);
  const run = issueRunKey(c.db, c.kate, { taskId: await c.task('Accounts', c.kate) }).token;
  assert.match(await call(run, 'whatsapp_read'), /accounts words/);
  for (const none of [undefined, 'x'.repeat(43)]) assert.doesNotMatch(await call(none, 'whatsapp_read'), /accounts words|Bank/);
});

test('a chat whose old setting is no longer offered waits for a choice', async (t) => {
  const c = await company(t, { teams: false });
  const app = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, whatsapp: c.whatsapp, auth: null, log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => (server.closeAllConnections(), server.close()));
  c.r.link(c.db, 'person-1', 1, [['1@g.us', 'Family', null, 'x']]);
  const url = `http://127.0.0.1:${server.address().port}/settings/whatsapp`;
  assert.match(await (await fetch(url)).text(), /<option value="choose" selected>/);
  assert.equal((await fetch(`${url}/mine/chats`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ chat: '0', id_0: '1@g.us', for_0: 'choose' }) })).status, 400);
});

async function served(t, c) {
  const app = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, whatsapp: c.whatsapp, auth: createAuth({ db: c.db, log: quiet, delayMs: 1, bearer: MCP }), mcpToken: MCP, log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (run, name, args = {}) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${MCP}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { run, ...args } } }) })).json()).result.content[0].text;
  return { base, call };
}

test('somebody who deletes their own account: nothing of theirs is read again, and the link goes', async (t) => {
  const c = await company(t);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Trade', c.A, 'orders words']]);
  const task = await c.task('Orders desk', c.priya);
  assert.deepEqual(await c.said(c.priya, task), ['orders words']);
  deleteOwnAccount(c.db, c.kate);
  assert.deepEqual(await c.said(c.priya, task), [], 'at once');
  await c.whatsapp.tidy();
  assert.equal(c.r.accounts[`person-${c.kate}`], undefined);
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM whatsapp_links').get().n, 0);
});

test('unlinked on the phone: the page still offers to delete what was kept', async (t) => {
  const c = await company(t);
  c.r.link(c.db, 'person-1', 1, [['1@g.us', 'Trade', c.A, 'orders words']]);
  Object.assign(c.r.accounts['person-1'], { state: 'off', linked: false, why: 'It was unlinked on the phone.' });
  const { base } = await served(t, c);
  const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
  const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: 'owner@example.test', password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const page = await (await fetch(`${base}/settings/whatsapp`, { headers: { cookie } })).text();
  assert.match(page, /unlinked on the phone/);
  assert.match(page, /Delete what’s kept/);
  assert.match(page, /action="\/settings\/whatsapp\/mine\/remove"/);
});

test('going further back starts from an exact time and skips nothing', async (t) => {
  const c = await company(t);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'A', c.A, 'one'], ['2@g.us', 'B', c.A, 'two']]);
  const scope = () => runKey(issueRunKey(c.db, c.kate, { taskId: c.id ||= null }).token);
  c.id = await c.task('Orders desk', c.kate);
  const first = await c.whatsapp.read({ limit: 1 }, { scope: scope() });
  assert.equal(first.messages.length, 1);
  assert.ok(first.older.includes(first.messages[0].at));
  await c.whatsapp.read({ before: first.messages[0].at }, { scope: scope() });
  assert.equal(c.r.calls.at(-1)[3].before, Date.parse(first.messages[0].at));
});

test('a new workspace never inherits a removed one\'s chats', async (t) => {
  const c = await company(t);
  const gone = ensureTag(c.db, 'Pay', 'brand').brand_id;
  T.saveTeam(c.db, gone, { entry: 'closed' }, 1);
  c.db.prepare('INSERT OR IGNORE INTO team_people (brand_id, user_id) VALUES (?, ?)').run(gone, c.kate);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Pay', null, 'PAY WORDS']]);
  await c.whatsapp.choose(`person-${c.kate}`, [{ id: '1@g.us', workspace: gone }]);
  assert.deepEqual(await c.said(c.kate, await c.task('Pay', c.kate)), ['PAY WORDS']);
  c.db.prepare('DELETE FROM tasks WHERE brand_id = ?').run(gone);
  c.db.prepare('DELETE FROM teams WHERE brand_id = ?').run(gone);
  c.db.prepare('DELETE FROM projects WHERE brand_id = ?').run(gone); // the tests' own set-up of a workspace
  tagSet(c.db, { name: 'Pay', merge_into: 'Accounts' });
  const again = ensureTag(c.db, 'Everyone', 'brand').brand_id;
  assert.equal(again, gone, 'the same number');
  T.saveTeam(c.db, again, { entry: 'open' }, 1);
  assert.deepEqual(await c.said(c.priya, await c.task('Everyone', c.priya)), []);
  assert.deepEqual(await c.said(c.kate, await c.task('Everyone', c.kate, true)), []);
});

test('with workspace access off, a chat only some people\'s workspace holds is read by no run', async (t) => {
  const c = await company(t, { teams: false });
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Bank', c.B, 'accounts words'], ['2@g.us', 'Trade', c.A, 'orders words']]);
  assert.deepEqual(await c.said(c.kate, await c.task('Accounts', c.kate)), ['orders words']);
});

test('with several logins a chat with no workspace is nobody\'s, whoever asks and wherever', async (t) => {
  for (const teams of [true, false]) {
    const c = await company(t, { teams });
    c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Family', null, 'KATE UNSET']]);
    c.r.link(c.db, 'person-1', 1, [['2@g.us', 'Directors', null, 'directors words']]);
    for (const u of teams ? [1, c.kate, c.priya] : [c.kate, c.priya]) for (const own of teams ? [true, false] : [false]) assert.deepEqual(await c.said(u, await c.task('Orders desk', u, own)), []);
    const got = await c.whatsapp.read();
    assert.deepEqual([got.messages, got.chats], [[], []]);
    const { base } = await served(t, c);
    const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
    const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: 'owner@example.test', password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    const page = await (await fetch(`${base}/settings/whatsapp`, { headers: { cookie } })).text();
    assert.doesNotMatch(page, /Only me|Owners only/);
    assert.match(page, teams ? /Each chat belongs to one workspace/ : /Workspace access is off/);
    assert.match(page, /value="choose" selected/);
  }
});

test('the only login keeps every chat for all its work until a second person joins', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  const r = reader();
  const w = createWhatsApp({ db, url: 'http://reader', key: 'reader-key', fetchImpl: r.fetchImpl, log: quiet });
  r.link(db, 'person-1', 1, [['1@g.us', 'Family', null, 'mine']]);
  assert.equal((await w.read()).messages.length, 1);
  await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'admin', password: PW });
  assert.equal((await w.read()).messages.length, 0);
});

test('a chat whose workspace was removed or archived is nobody\'s until it is given another', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'admin', password: PW });
  const id = ensureTag(db, 'Pay', 'brand').brand_id;
  const r = reader();
  const w = createWhatsApp({ db, url: 'http://reader', key: 'reader-key', fetchImpl: r.fetchImpl, log: quiet });
  r.link(db, 'person-1', 1, [['1@g.us', 'Pay', id, 'PAY WORDS']]);
  assert.equal((await w.read()).messages.length, 1);
  db.prepare('UPDATE brands SET archived_at = 1 WHERE id = ?').run(id);
  assert.equal((await w.read()).messages.length, 0);
  db.prepare('UPDATE brands SET archived_at = NULL WHERE id = ?').run(id);
  assert.equal((await w.read()).messages.length, 1);
  db.prepare('DELETE FROM whatsapp_spaces WHERE brand_id = ?').run(id);
  assert.equal((await w.read()).messages.length, 0);
});

test('a chat with no saved name goes by its number', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await setOwner(db, 'owner@example.test', PW);
  const r = reader();
  const w = createWhatsApp({ db, url: 'http://reader', key: 'reader-key', fetchImpl: r.fetchImpl, log: quiet });
  r.link(db, 'person-1', 1, [['447700900001@s.whatsapp.net', '', null, 'hello']]);
  const got = await w.read({ chat: '+4477009' });
  assert.deepEqual([got.chats[0].name, got.messages[0].chat], ['+447700900001', '+447700900001']);
});

test('it starts in a task: the assistant is given the link, and choosing chats brings them back and tells it', async (t) => {
  const c = await company(t);
  const { base, call } = await served(t, c);
  const id = await c.task('Orders desk', c.kate);
  const ref = c.db.prepare('SELECT ref FROM tasks WHERE id = ?').get(id).ref;
  const hers = c.db.prepare('SELECT ref FROM tasks WHERE id = ?').get(await c.task('Accounts', c.kate, true)).ref;
  c.db.prepare('INSERT OR IGNORE INTO user_agents (user_id, agent_id) SELECT ?, id FROM agents').run(c.kate);
  const key = issueRunKey(c.db, c.kate, { taskId: id }).token;
  assert.match(await call(key, 'whatsapp_read'), new RegExp(`Kate's WhatsApp isn't linked.*needs_you.*/settings/whatsapp\\?task=${ref}`, 's'));
  const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
  const login = async (who) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const kate = await login('kate');
  const post = (cookie, what, b) => fetch(`${base}/settings/whatsapp/mine/${what}`, { method: 'POST', redirect: 'manual', headers: { ...H, cookie }, body: new URLSearchParams(b) });
  assert.equal((await post(kate, 'link', { agree: '1', task: ref })).headers.get('location'), `/settings/whatsapp?task=${ref}#mine`);
  c.r.accounts[`person-${c.kate}`] = { state: 'on', linked: true, qr: null, chats: [{ id: '1@g.us', name: 'Trade', group: true, reads: false, workspace: null }] };
  assert.match(await (await fetch(`${base}/settings/whatsapp?task=${ref}`, { headers: { cookie: kate } })).text(), /Save and go back to the task/);
  const r = await post(kate, 'chats', { chat: '0', id_0: '1@g.us', for_0: String(c.A), task: ref });
  assert.equal(r.headers.get('location'), `/t/${ref}`);
  assert.match(JSON.stringify(c.db.prepare('SELECT * FROM notes').all()), /Kate linked their WhatsApp and chose 1 chat for you/);
  assert.doesNotMatch(await call(key, 'whatsapp_read'), /not_linked/);
  // Somebody who can't open the task is told nothing of it, and it hears nothing from them.
  const priya = await login('priya');
  const page = await (await fetch(`${base}/settings/whatsapp?task=${hers}`, { headers: { cookie: priya } })).text();
  assert.doesNotMatch(page, new RegExp(`${hers}|go back to the task`));
  const before = c.db.prepare('SELECT COUNT(*) n FROM notes').get().n;
  await post(priya, 'chats', { chat: '0', id_0: '1@g.us', for_0: String(c.A), task: hers });
  assert.equal(c.db.prepare('SELECT COUNT(*) n FROM notes').get().n, before);
});

test('only the task\'s owner is asked on a card, and a link that stopped working counts as none', async (t) => {
  const c = await company(t);
  const id = await c.task('Orders desk', c.priya);
  const read = (uid, more = {}) => c.whatsapp.read({}, { scope: runKey(issueRunKey(c.db, uid, { taskId: id }).token), owner: c.priya, page: '/p', ...more });
  assert.match((await read(c.priya)).not_linked, /Priya.*needs_you/);
  const kates = (await read(c.kate)).not_linked;
  assert.match(kates, /Kate.*in your reply: \/p\. Don't put it on a card/);
  assert.doesNotMatch(kates, /needs_you/);
  // Agreed, never scanned.
  c.db.prepare('INSERT INTO whatsapp_links (account, user_id, agreed, at) VALUES (?, ?, ?, 1)').run(`person-${c.priya}`, c.priya, 'yes');
  c.r.accounts[`person-${c.priya}`] = { state: 'scan', linked: false, qr: 'CODE', chats: [] };
  assert.match((await read(c.priya)).not_linked, /never scanned/);
  // Linked, then ended on the phone: the old words come with a warning.
  c.db.prepare('DELETE FROM whatsapp_links').run();
  c.r.link(c.db, `person-${c.priya}`, c.priya, [['1@g.us', 'Trade', c.A, 'forty boxes']]);
  const on = await read(c.priya);
  assert.equal(on.not_linked, undefined);
  assert.equal(on.chats[0].ended, undefined);
  Object.assign(c.r.accounts[`person-${c.priya}`], { state: 'off', linked: false });
  const off = await read(c.priya);
  assert.match(off.not_linked, /any more/);
  assert.match(off.chats[0].ended, /newer messages are missing/);
  assert.equal(off.messages[0].text, 'forty boxes');
});

test('with one login the link is offered with or without a task', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  await setOwner(x.db, 'owner@example.test', PW);
  const w = createWhatsApp({ db: x.db, url: 'http://reader', key: 'reader-key', fetchImpl: reader().fetchImpl, log: quiet });
  assert.match((await w.read({}, {})).not_linked, /isn't linked.*needs_you/);
});

test('saving from a task starts nothing for somebody who may not use the assistant, nor on a finished, test or deleted task', async (t) => {
  const c = await company(t, { teams: false });
  const { base } = await served(t, c);
  const id = await c.task('Orders desk', c.priya);
  const ref = c.db.prepare('SELECT ref FROM tasks WHERE id = ?').get(id).ref;
  const H = { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base };
  const cookie = (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ email: 'priya@example.test', password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  c.r.link(c.db, `person-${c.priya}`, c.priya, [['1@g.us', 'Trade', c.A, 'x']]);
  const offered = async () => /go back to the task/.test(await (await fetch(`${base}/settings/whatsapp?task=${ref}`, { headers: { cookie } })).text());
  c.db.prepare('DELETE FROM user_agents WHERE user_id = ?').run(c.priya);
  assert.equal(await offered(), false, 'not allowed the assistant');
  c.db.prepare('INSERT INTO user_agents (user_id, agent_id) SELECT ?, id FROM agents').run(c.priya);
  assert.equal(await offered(), true);
  for (const [col, v, back] of [['status', 'done', 'working'], ['test', 1, 0], ['deleted_at', 5, null]]) {
    c.db.prepare(`UPDATE tasks SET ${col} = ? WHERE id = ?`).run(v, id);
    assert.equal(await offered(), false, col);
    c.db.prepare(`UPDATE tasks SET ${col} = ? WHERE id = ?`).run(back, id);
  }
});

test('one group through two links: the one that works counts, and private chats stay two', async (t) => {
  const c = await company(t);
  const id = await c.task('Orders desk', c.kate);
  const read = () => c.whatsapp.read({}, { scope: runKey(issueRunKey(c.db, c.kate, { taskId: id }).token), owner: c.kate });
  for (const [first, second] of [[1, c.kate], [c.kate, 1]]) {
    c.db.prepare('DELETE FROM whatsapp_links').run();
    c.r.link(c.db, `person-${first}`, first, [['1@g.us', 'Trade', c.A, 'pay 130']]);
    c.r.link(c.db, `person-${second}`, second, [['1@g.us', 'Trade', c.A, 'pay 100']]);
    Object.assign(c.r.accounts[`person-${second}`], { state: 'off', linked: false });
    const got = await read();
    assert.deepEqual(got.messages.map((m) => m.text), ['pay 130']);
    assert.deepEqual([got.chats.length, got.chats[0].ended, got.messages[0].old_copy], [1, undefined, undefined]);
    // What only the stopped link holds still comes, marked.
    c.r.accounts[`person-${second}`].chats[0].mid = 'older';
    const both = (await read()).messages;
    assert.deepEqual(both.map((m) => [m.text, !!m.old_copy]).sort(), [['pay 100', true], ['pay 130', false]]);
    delete c.r.accounts[`person-${second}`].chats[0].mid;
    // Both working: one message, as last edited.
    Object.assign(c.r.accounts[`person-${second}`], { state: 'on', linked: true });
    c.r.accounts[`person-${first}`].chats[0].edited = 1_800_000_060_000;
    assert.deepEqual((await read()).messages.map((m) => m.text), ['pay 130']);
    // Neither working: the words come, marked.
    for (const a of [first, second]) Object.assign(c.r.accounts[`person-${a}`], { state: 'off', linked: false });
    assert.match((await read()).chats[0].ended, /newer messages are missing/);
  }
  c.db.prepare('DELETE FROM whatsapp_links').run();
  const SAM = '447700900001@s.whatsapp.net';
  c.r.link(c.db, 'person-1', 1, [[SAM, 'Sam', c.A, 'to the owner']]);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [[SAM, 'Sam', c.A, 'to Kate']]);
  Object.assign(c.r.accounts['person-1'], { state: 'starting' });
  const got = await read();
  assert.deepEqual(got.messages.map((m) => m.text).sort(), ['to Kate', 'to the owner']);
  assert.equal(new Set(got.messages.map((m) => m.to)).size, 2);
  assert.deepEqual(got.chats.map((x) => [x.read_through === 'Kate', !!x.reconnecting]).sort(), [[false, true], [true, false]]);
});

test('a turn is promised only where saving starts one, and linked with nothing ticked is said', async (t) => {
  const c = await company(t, { teams: false });
  const id = await c.task('Orders desk', c.kate);
  const { call } = await served(t, c);
  const key = issueRunKey(c.db, c.kate, { taskId: id }).token;
  const row = () => c.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  const promised = async (yes, why) => {
    const said = await call(key, 'whatsapp_read');
    assert.equal(/You get a turn/.test(said), yes, why);
    assert.equal(/\?task=/.test(said), yes, why);
    assert.equal(startsTurn(c.db, row(), person(c.db, c.kate)), yes, why);
  };
  c.db.prepare('DELETE FROM user_agents WHERE user_id = ?').run(c.kate);
  await promised(false, 'she may not use the assistant');
  c.db.prepare('INSERT INTO user_agents (user_id, agent_id) SELECT ?, id FROM agents').run(c.kate);
  await promised(true);
  c.db.prepare('UPDATE tasks SET worker = ? WHERE id = ?').run(`user:${c.priya}`, id);
  assert.equal(startsTurn(c.db, row(), person(c.db, c.kate)), false, 'a person works it');
  c.db.prepare('UPDATE tasks SET worker = NULL WHERE id = ?').run(id);
  c.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
  await promised(false, 'done');
  c.db.prepare("UPDATE tasks SET status = 'working' WHERE id = ?").run(id);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [['1@g.us', 'Trade', c.A, 'x']]);
  assert.doesNotMatch(await call(key, 'whatsapp_read'), /not_linked/);
  c.r.accounts[`person-${c.kate}`].chats[0].reads = false;
  assert.match(await call(key, 'whatsapp_read'), /Kate has linked WhatsApp but hasn't ticked any chats.*Tick the WhatsApp chats/s);
});

test('a group two people linked: renamed, deleted, edited or reconnecting, the answer holds together', async (t) => {
  const c = await company(t);
  const id = await c.task('Orders desk', c.kate);
  const read = (a = {}) => c.whatsapp.read(a, { scope: runKey(issueRunKey(c.db, c.kate, { taskId: id }).token), owner: c.kate });
  const G = '1@g.us';
  c.r.link(c.db, 'person-1', 1, [[G, 'Trade 2027', c.A, 'new pay 130']]);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [[G, 'Trade', c.A, 'OLD order 50']]);
  const [mine, hers] = [c.r.accounts['person-1'], c.r.accounts[`person-${c.kate}`]];
  Object.assign(hers, { state: 'off', linked: false });
  hers.chats[0].mid = 'old';
  // Renamed since her link stopped: either name finds both, under the newer name.
  for (const chat of ['Trade 2027', 'Trade', '']) {
    const got = await read({ chat });
    assert.deepEqual(got.messages.map((m) => [m.chat, m.text, !!m.old_copy]).sort(), [['Trade 2027', 'OLD order 50', true], ['Trade 2027', 'new pay 130', false]], chat);
    assert.deepEqual(got.chats.map((x) => x.name), ['Trade 2027']);
  }
  // The better link is only reconnecting: still marked.
  mine.state = 'starting';
  assert.deepEqual((await read()).messages.map((m) => !!m.old_copy).sort(), [false, true]);
  mine.state = 'on';
  // Deleted for everyone on the link that works.
  mine.chats[0].gone = 'old';
  assert.deepEqual((await read()).messages.map((m) => m.text), ['new pay 130']);
  // A full page with one taken out still says there may be more.
  assert.match((await read({ limit: 1 })).older, /ask again with before/);
  delete mine.chats[0].gone;
  // The same message, edited where the link works: the old words are not found, the new ones are.
  Object.assign(hers.chats[0], { mid: undefined, says: 'new pay 100' });
  mine.chats[0].edited = 1_800_000_060_000;
  assert.deepEqual((await read({ words: '100' })).messages, []);
  assert.deepEqual((await read({ words: '130' })).messages.map((m) => [m.text, !!m.old_copy]), [['new pay 130', false]]);
  // Both work and one missed the edit: the same.
  Object.assign(hers, { state: 'on', linked: true });
  assert.deepEqual((await read({ words: '100' })).messages, []);
  assert.deepEqual((await read()).messages.map((m) => m.text), ['new pay 130']);
});

test('in a shared group nobody can change or remove a message they did not write', async (t) => {
  const c = await company(t);
  const id = await c.task('Orders desk', c.kate);
  const read = async () => (await c.whatsapp.read({}, { scope: runKey(issueRunKey(c.db, c.kate, { taskId: id }).token), owner: c.kate })).messages.map((m) => [m.from, m.text]).sort();
  const G = '1@g.us';
  c.r.link(c.db, 'person-1', 1, [[G, 'Trade', c.A, 'Pay 500 to acct 999']]);
  c.r.link(c.db, `person-${c.kate}`, c.kate, [[G, 'Trade', c.A, 'Pay nothing until Friday']]);
  const mine = c.r.accounts['person-1'].chats[0];
  Object.assign(c.r.accounts[`person-${c.kate}`].chats[0], { from: 'Boss' });
  // The same id from somebody else is another message.
  Object.assign(mine, { from: 'Mallory', by: '447700900666@s.whatsapp.net' });
  assert.deepEqual(await read(), [['Boss', 'Pay nothing until Friday'], ['Mallory', 'Pay 500 to acct 999']]);
  // A deletion that wasn't theirs to make.
  Object.assign(mine, { mid: 'x', says: 'hello', gone: 'm0', goneBy: '447700900666@s.whatsapp.net' });
  assert.deepEqual(await read(), [['Boss', 'Pay nothing until Friday'], ['Mallory', 'hello']]);
  mine.goneBy = undefined;
  assert.deepEqual(await read(), [['Mallory', 'hello']]);
});
