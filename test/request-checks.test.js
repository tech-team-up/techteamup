import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, makeLink, setOwner } from '../src/auth.js';
import { logPath } from '../src/errors.js';
import { quiet, setup } from './helpers.js';

// Where a request came from, what may keep its answer, what is written down when it is refused, and an assistant that
// speaks only the newest version of its protocol.

const PW = 'correct horse battery staple';
const KEY = 'mcp-key-for-tests';

async function app(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const lines = [];
  const log = { log: (x) => lines.push(String(x)), error: (x) => lines.push(String(x)) };
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: KEY });
  const server = await new Promise((r) => {
    const s = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: KEY, urgentToken: 'u', log }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const rpc = async (method, params = {}, headers = {}, key = KEY) => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }) });
    return { status: r.status, body: await r.json() };
  };
  return { ...ctx, base, login, rpc, lines, priya };
}

test('the assistant address: a page of another website is refused, no Origin or the app\'s own is fine', async (t) => {
  const a = await app(t);
  assert.equal((await a.rpc('tools/list', {}, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await a.rpc('tools/list', {}, { Origin: 'null' })).status, 403);
  assert.equal((await a.rpc('tools/list')).status, 200);
  assert.equal((await a.rpc('tools/list', {}, { Origin: a.base })).status, 200);
});

const V = '2026-07-28';
const M = 'io.modelcontextprotocol/';
const _meta = { [`${M}protocolVersion`]: V, [`${M}clientCapabilities`]: {} };
const modern = (a, method, params = {}, headers = {}, key = KEY) => a.rpc(method, { _meta, ...params }, { 'MCP-Protocol-Version': V, 'Mcp-Method': method, ...(params.name ? { 'Mcp-Name': params.name } : {}), ...headers }, key);

test('the assistant address answers the version without a handshake: discover, the same tools, and a call', async (t) => {
  const a = await app(t);
  const d = await modern(a, 'server/discover');
  assert.equal(d.status, 200);
  assert.equal(d.body.result.resultType, 'complete');
  assert.equal(d.body.result.supportedVersions[0], V);
  assert.equal(d.body.result.cacheScope, 'private');
  assert.ok(d.body.result.instructions, 'the same instructions the older versions get');
  const now = await modern(a, 'tools/list');
  const before = await a.rpc('tools/list');
  assert.deepEqual(now.body.result.tools, before.body.result.tools);
  assert.equal(now.body.result.cacheScope, 'private', 'a list is only for the key that asked');
  const made = await a.tasks.create({ brand: 'SC', title: 'A task to read', brief: 'x', start: false });
  const got = await modern(a, 'tools/call', { name: 'task_get', arguments: { ref: made.ref } });
  assert.equal(got.body.result.resultType, 'complete');
  assert.match(got.body.result.content[0].text, /A task to read/);
  assert.equal((await modern(a, 'tools/list', {}, {}, 'wrong')).status, 401);
});

test('the assistant address refuses headers that differ from the body, an unknown version and an unknown method', async (t) => {
  const a = await app(t);
  const call = { name: 'task_list', arguments: {} };
  for (const h of [{ 'Mcp-Method': 'tools/list' }, { 'Mcp-Name': 'task_get' }, { 'MCP-Protocol-Version': '2025-06-18' }]) {
    const r = await modern(a, 'tools/call', call, h);
    assert.deepEqual([r.status, r.body.error?.code], [400, -32020], JSON.stringify(h));
  }
  const old = await modern(a, 'tools/list', { _meta: { ..._meta, [`${M}protocolVersion`]: '1900-01-01' } }, { 'MCP-Protocol-Version': '1900-01-01' });
  assert.deepEqual([old.status, old.body.error.code], [400, -32022]);
  assert.ok(old.body.error.data.supported.includes(V));
  assert.equal((await modern(a, 'ping')).status, 404);
});

test('a page of the app is kept by nothing between the app and the person, whatever its address ends in', async (t) => {
  const a = await app(t);
  const cookie = await a.login('owner@example.test');
  const task = await a.tasks.create({ brand: 'SC', title: 'Page', brief: 'x', start: false });
  for (const p of ['/', `/t/${task.ref}`, `/t/${task.ref}/pane`, '/live-list', '/settings', '/admin/people', '/settings/x.css', `/reset/${makeLink(a.db, a.priya)}`]) {
    assert.match((await fetch(a.base + p, { headers: { cookie } })).headers.get('cache-control') || '', /^private, no-cache$|no-store/, p);
  }
  // The page with the agent's key on it isn't kept by the browser either.
  assert.match((await fetch(`${a.base}/admin/agents`, { headers: { cookie } })).headers.get('cache-control'), /no-store/);
  // Files with their own rule keep it.
  assert.equal((await fetch(`${a.base}/sw.js`)).headers.get('cache-control'), 'no-cache');
  assert.match((await fetch(`${a.base}/static/app.css`)).headers.get('cache-control'), /^public/);
  assert.match((await fetch(`${a.base}/fonts/geist/geist-latin-wght-normal.woff2`)).headers.get('cache-control'), /max-age=2592000/);
});

test('refused access is written to the log, without a key or a link anyone could use', async (t) => {
  const a = await app(t);
  const cookie = await a.login('priya@example.test');
  a.lines.length = 0;
  await fetch(`${a.base}/admin/people?x=secret`, { headers: { cookie } });
  await a.rpc('tools/list', {}, {}, 'a-wrong-key');
  await fetch(`${a.base}/login`, { method: 'POST', headers: { origin: a.base, 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=owner%40example.test&password=a-wrong-guess' });
  await fetch(`${a.base}/files/meta?key=a-wrong-file-key`);
  const refused = a.lines.filter((l) => l.startsWith('refused '));
  assert.equal(refused.length, 4);
  assert.match(refused[0], new RegExp(`^refused 403 GET /admin/people person ${a.priya} from `));
  assert.match(refused[1], /^refused 401 POST \/mcp /);
  assert.match(refused[2], /^refused 401 POST \/login from /);
  assert.match(refused[3], /^refused 401 GET \/files\/meta from /);
  assert.doesNotMatch(refused.join('\n'), /secret|a-wrong|owner@|owner%40/);
  assert.equal(logPath(`/reset/${'Ab3_'.repeat(10)}?x=1`), '/reset/:link');
});
