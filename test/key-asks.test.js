import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { accountOwnerId, mainAgent, savePerson } from '../src/people.js';
import { createKeyAsks, nameProblem, valueProblem, deliverArgv } from '../src/keyasks.js';
import { quiet, setup } from './helpers.js';

// Keys for the agent (src/keyasks.js): typed on a page of their own, handed straight to the
// install's delivery command, and never kept, logged or shown, nor put into a task's conversation.
const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const KEY = 'lw-SECRET-3f9a7c1e5b2d4a6f8e0c';

// A delivery command that records what it was given: `set NAME` with the value on stdin, or `remove NAME`.
function fakeDeliver({ fail = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-keys-'));
  const out = path.join(dir, 'got.jsonl');
  const script = path.join(dir, 'deliver.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
let v = ''; process.stdin.on('data', (d) => (v += d)); process.stdin.on('end', () => {
  console.log('echoing ' + v); console.error('echoing ' + v);
  fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify({ action: process.argv[2], name: process.argv[3], value: v, home: process.env.HOME || null, secret: process.env.MCP_TOKEN || null }) + '\\n');
  process.exit(${fail ? 3 : 0});
});`);
  return { argv: [process.execPath, script], got: () => (fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

async function account(t, { deliver = fakeDeliver() } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const brand = (k) => String(ctx.db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id);
  savePerson(ctx.db, priya, { access: { workspace: [brand('SC')] }, agents: [mainAgent(ctx.db).id] });
  const lines = [];
  const log = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
  const keyAsks = createKeyAsks({ db: ctx.db, deliver: deliver ? deliver.argv : null, log });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, keyAsks, log });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const as = (cookie) => ({
    get: (p) => fetch(base + p, { redirect: 'manual', headers: { cookie } }),
    form: (p, body, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }),
  });
  const mcp = async (name, args) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${MCP}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }).then((x) => x.json());
    const text = r.result?.content?.[0]?.text || '';
    return { error: !!r.result?.isError, text, data: (() => { try { return JSON.parse(text); } catch { return null; } })() };
  };
  return { ...ctx, base, login, as, mcp, keyAsks, deliver, lines, owner: accountOwnerId(ctx.db) };
}

// Everything the app holds about a task and the install, as text: the database file's rows.
function everything(db) {
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    try {
      for (const r of db.prepare(`SELECT * FROM "${name}"`).all()) out.push(JSON.stringify(r));
    } catch {
      /* virtual tables */
    }
  }
  return out.join('\n');
}

test('names and values are checked; the agent\'s own settings can never be given as a key', () => {
  assert.equal(nameProblem('LINNWORKS_TOKEN'), null);
  assert.match(nameProblem('linnworks'), /capital letters/);
  for (const n of ['API_SERVER_KEY', 'HERMES_HOME', 'PATH', 'LD_PRELOAD', 'TTU_X', 'MCP_TOKEN']) assert.match(nameProblem(n), /agent's own settings/, n);
  assert.equal(valueProblem('abc'), null);
  assert.match(valueProblem(''), /Type or paste/);
  assert.match(valueProblem('a\nb'), /one line/);
  assert.deepEqual(deliverArgv('  sudo -n /usr/local/sbin/ttu-agent-key '), ['sudo', '-n', '/usr/local/sbin/ttu-agent-key']);
});

test('the agent asks on a task, a member who can see it gives the key, and only the delivery command ever has it', async (t) => {
  const a = await account(t);
  const task = await a.tasks.create({ brand: 'SC', title: 'Sync Linnworks stock', brief: 'b', start: false });
  const asked = await a.mcp('key_request', { ref: task.ref, name: 'LINNWORKS_TOKEN', label: 'Your Linnworks application token', why: 'To read stock levels' });
  assert.equal(asked.error, false, asked.text);
  assert.equal(asked.data.status, 'open');
  assert.equal(asked.data.page, `/keys/${asked.data.id}`);
  // Asking again for the same key on the same task gives the same request.
  assert.equal((await a.mcp('key_request', { ref: task.ref, name: 'LINNWORKS_TOKEN', label: 'Your Linnworks application token' })).data.id, asked.data.id);

  const priya = a.as(await a.login('priya@example.test'));
  // The task page shows the request with its own button; the message box is not where it goes.
  const pageHtml = await (await priya.get(`/t/${task.ref}`)).text();
  assert.match(pageHtml, new RegExp(`href="/keys/${asked.data.id}"`));
  const form = await priya.get(`/keys/${asked.data.id}`);
  assert.equal(form.status, 200);
  assert.match(form.headers.get('cache-control'), /no-store/);
  assert.match(await form.text(), /type="password"/);

  // Another site's page can't post a key into it.
  assert.equal((await priya.form(`/keys/${asked.data.id}`, { value: KEY }, 'https://evil.example')).status, 403);
  assert.deepEqual(a.deliver.got(), []);

  const done = await priya.form(`/keys/${asked.data.id}`, { value: `  ${KEY}  ` });
  assert.equal(done.status, 200);
  const doneHtml = await done.text();
  assert.match(doneHtml, /has it/);
  assert.ok(!doneHtml.includes(KEY), 'the value is not on the page');
  assert.deepEqual(a.deliver.got(), [{ action: 'set', name: 'LINNWORKS_TOKEN', value: `${KEY}\n`, home: process.env.HOME, secret: null }], 'the command gets HOME, never the app secrets');

  // Nowhere in the app: not its database (task, notes, conversation, request), not its log.
  assert.ok(!everything(a.db).includes(KEY), 'the value is in no table');
  assert.ok(!a.lines.join('\n').includes(KEY), 'the value is in no log line (the command echoed it)');
  assert.equal(a.keyAsks.get(asked.data.id).status, 'given');
  // The task is told by name only, and the agent sees the name, never the value.
  const list = await a.mcp('keys_list', {});
  assert.deepEqual(list.data.keys.map((k) => k.name), ['LINNWORKS_TOKEN']);
  assert.ok(!list.text.includes(KEY));
  assert.ok(!(await (await priya.get(`/t/${task.ref}`)).text()).includes(KEY));
  // The request works once: a second post changes nothing.
  assert.equal((await priya.form(`/keys/${asked.data.id}`, { value: 'another' })).status, 410);
  assert.equal(a.deliver.got().length, 1);
});

test('a member cannot reach a key request on a task they cannot see, and is refused the admin page', async (t) => {
  const a = await account(t);
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Director payroll', brief: 'b', start: false });
  const r = await a.mcp('key_request', { ref: hidden.ref, name: 'PAYROLL_TOKEN', label: 'Payroll token' });
  const priya = a.as(await a.login('priya@example.test'));
  assert.equal((await priya.get(`/keys/${r.data.id}`)).status, 404);
  assert.equal((await priya.form(`/keys/${r.data.id}`, { value: KEY })).status, 404);
  assert.equal((await priya.get('/admin/keys')).status, 403);
  assert.equal((await priya.form('/admin/keys', { name: 'X_TOKEN', value: KEY })).status, 403);
  assert.deepEqual(a.deliver.got(), []);
});

test('an admin adds, replaces and removes keys in Admin settings; an open request for the same name is answered', async (t) => {
  const a = await account(t);
  const task = await a.tasks.create({ brand: 'SC', title: 'Xero invoices', brief: 'b', start: false });
  const r = await a.mcp('key_request', { ref: task.ref, name: 'XERO_CLIENT_SECRET', label: 'Xero client secret' });
  const admin = a.as(await a.login('owner@example.test'));
  const pg = await (await admin.get('/admin/keys')).text();
  assert.match(pg, /Agent keys/);
  assert.match(pg, /XERO_CLIENT_SECRET/);
  assert.equal((await admin.form('/admin/keys', { name: 'API_SERVER_KEY', value: KEY })).status, 400, 'the agent\'s own key is refused');
  const saved = await admin.form('/admin/keys', { name: 'XERO_CLIENT_SECRET', label: 'Xero client secret', value: KEY });
  assert.equal(saved.status, 303);
  assert.equal(a.keyAsks.get(r.data.id).status, 'given');
  const after = await (await admin.get('/admin/keys')).text();
  assert.ok(after.includes('XERO_CLIENT_SECRET') && !after.includes(KEY));
  assert.equal((await admin.form('/admin/keys/remove', { name: 'XERO_CLIENT_SECRET', at: after.match(/name="at" value="(\d+)"/)[1] })).status, 303);
  assert.deepEqual(a.deliver.got().map((g) => [g.action, g.name]), [['set', 'XERO_CLIENT_SECRET'], ['remove', 'XERO_CLIENT_SECRET']]);
  assert.equal(a.deliver.got()[1].value, '', 'a remove carries no value');
  assert.deepEqual(a.keyAsks.names(), []);
  assert.ok(!everything(a.db).includes(KEY));
});

test('a failed delivery says so without the value, keeps nothing, and the request stays open', async (t) => {
  const a = await account(t, { deliver: fakeDeliver({ fail: true }) });
  const task = await a.tasks.create({ brand: 'SC', title: 'eBay listings', brief: 'b', start: false });
  const r = await a.mcp('key_request', { ref: task.ref, name: 'EBAY_TOKEN', label: 'eBay token' });
  const admin = a.as(await a.login('owner@example.test'));
  const res = await admin.form(`/keys/${r.data.id}`, { value: KEY });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /was not saved/);
  assert.ok(!html.includes(KEY));
  assert.equal(a.keyAsks.get(r.data.id).status, 'open');
  assert.ok(!everything(a.db).includes(KEY));
  assert.ok(!a.lines.join('\n').includes(KEY));
});

test('with no delivery command set up, the agent is told so and nothing is asked for', async (t) => {
  const a = await account(t, { deliver: null });
  const task = await a.tasks.create({ brand: 'SC', title: 'Amazon', brief: 'b', start: false });
  const r = await a.mcp('key_request', { ref: task.ref, name: 'AMAZON_TOKEN', label: 'Amazon token' });
  assert.equal(r.error, false, 'an answer, not a fault');
  assert.match(r.data.refused, /AGENT_KEYS_DELIVER is not set/);
  assert.match(r.data.refused, /Nothing was asked for/);
  assert.match(r.data.refused, /Never ask anyone to put a key, token or password in a chat/);
  assert.deepEqual(a.keyAsks.openAll(), []);
  const admin = a.as(await a.login('owner@example.test'));
  assert.match(await (await admin.get('/admin/keys')).text(), /isn't set up to hand keys over yet/);
});
