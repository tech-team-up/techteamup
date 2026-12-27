import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createConnections, agentKey } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { names } from '../src/names.js';
import { secureAttr } from '../src/cookies.js';
import { getMeta, setMeta } from '../src/db.js';
import { accountOwnerId, ownerName } from '../src/people.js';
import { readPrefs } from '../src/prefs.js';
import { createHermesAgent, HERMES_CONNECTION, hermesSettings } from '../src/agents/hermes/index.js';
import { baseUrlOf, cleanBaseUrl, codeOk, installSecrets, joinInstruction, markOlderInstallSetUp, setupCode, setupState } from '../src/firstrun.js';
import { quiet, setup } from './helpers.js';

// A new install from first start to working (https://techteamup.com/docs/install/): nothing hand-written first, a
// one-time code guarding the first login, the agent connected on the page, and the join instruction.

const PW = 'correct horse battery staple';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-first-'));

test('first start: the MCP token and push keys are made once beside the database, private; the env file wins', () => {
  const dir = tmp();
  const a = installSecrets({ env: {}, dir, log: quiet });
  assert.match(a.mcpToken, /^[A-Za-z0-9_-]{40,}$/);
  assert.ok(a.vapid.publicKey && a.vapid.privateKey);
  for (const f of ['mcp.token', 'vapid.json']) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  const b = installSecrets({ env: {}, dir, log: quiet });
  assert.equal(b.mcpToken, a.mcpToken, 'kept, not remade');
  assert.deepEqual(b.vapid, a.vapid);
  assert.deepEqual(b.made, []);
  const c = installSecrets({ env: { MCP_TOKEN: 'from-env', VAPID_PUBLIC_KEY: 'pub', VAPID_PRIVATE_KEY: 'priv' }, dir, log: quiet });
  assert.equal(c.mcpToken, 'from-env');
  assert.deepEqual(c.vapid, { publicKey: 'pub', privateKey: 'priv' });
  fs.rmSync(dir, { recursive: true });
});

test("the app's address: APP_BASE_URL, else the one saved in the setup, else this host on its port; only an origin is kept", () => {
  const { db, tasks } = setup();
  tasks.stop();
  assert.deepEqual(baseUrlOf(db, { PORT: '3190' }), { url: 'http://localhost:3190', from: 'default' });
  setMeta(db, 'base_url', 'http://10.0.0.5:3140');
  assert.deepEqual(baseUrlOf(db, {}), { url: 'http://10.0.0.5:3140', from: 'setup' });
  assert.deepEqual(baseUrlOf(db, { APP_BASE_URL: 'https://tasks.example.com/' }), { url: 'https://tasks.example.com', from: 'env' });
  assert.equal(cleanBaseUrl('https://tasks.example.com/some/page?x=1'), 'https://tasks.example.com');
  assert.throws(() => cleanBaseUrl('ftp://tasks.example.com'), /http/);
  assert.throws(() => cleanBaseUrl('tasks'), /full web address/);
});

test('the setup code: made while there is no owner, kept across restarts, gone once the owner exists; checked in constant time', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  const dir = tmp();
  const code = setupCode(db, { dir });
  assert.match(code, /^[A-HJ-NP-Z2-9]{12}$/, 'no look-alike characters');
  assert.equal(fs.statSync(path.join(dir, 'setup-code')).mode & 0o777, 0o600);
  assert.equal(setupCode(db, { dir }), code, 'the same link after a restart');
  assert.equal(codeOk(code.toLowerCase(), code), true, 'typed in any case');
  assert.equal(codeOk(`${code.slice(0, 4)} ${code.slice(4, 8)}-${code.slice(8)}`, code), true, 'spaces and dashes allowed');
  assert.equal(codeOk('', code), false);
  assert.equal(codeOk(code.slice(0, 11), code), false);
  assert.equal(codeOk(code, null), false);
  await setOwner(db, 'alex@example.com', PW);
  assert.equal(setupCode(db, { dir }), null);
  for (let i = 0; i < 100 && fs.existsSync(path.join(dir, 'setup-code')); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(path.join(dir, 'setup-code')), false);
  fs.rmSync(dir, { recursive: true });
});

test('the Hermes adapter starts with no agent connected: work waits for it, then the connection saved on the page is used', async () => {
  assert.throws(() => hermesSettings({}), /AGENT_URL/, 'still strict when asked for its settings');
  assert.throws(() => createHermesAgent({ env: { AGENT_URL: 'http://agent.test' }, log: quiet }), /AGENT_KEY/, 'half a connection is a mistake, not a new install');
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init.headers.Authorization]);
    return new Response(JSON.stringify({ pid: 42 }), { status: 200 });
  };
  const a = createHermesAgent({ env: {}, fetchImpl, log: quiet });
  await assert.rejects(a.createSession('x'), (e) => e.notConnected && e.unreachable && /No agent connected yet/.test(e.message));
  assert.equal(calls.length, 0, 'nothing is sent anywhere');
  a.configure({ url: 'http://agent.test/', key: 'k1' });
  await a.createSession('x').catch(() => {});
  assert.equal(calls[0][0].startsWith('http://agent.test/'), true);
  assert.equal(calls[0][1], 'Bearer k1');
});

test('the join instruction: the MCP address and token, a check to run, and how a Hermes Agent adds it', () => {
  const text = joinInstruction({ baseUrl: 'https://tasks.example.com/', token: 'tok123', joinHelp: HERMES_CONNECTION.joinHelp });
  assert.match(text, /URL: https:\/\/tasks\.example\.com\/mcp\n/);
  assert.match(text, /Authorization: Bearer tok123/);
  assert.match(text, /task_list/);
  assert.match(text, /ask me before replacing it/, 'an agent already joined to another workspace asks first');
  assert.match(text, /mcp_servers:\n {2}techteamup:\n {4}url: https:\/\/tasks\.example\.com\/mcp\n {4}headers:\n {6}Authorization: "Bearer \$\{TECHTEAMUP_MCP_TOKEN\}"/);
  assert.doesNotMatch(joinInstruction({ baseUrl: 'http://x.test', token: 't' }), /Hermes/, 'agent-specific lines only from its adapter');
});

test('sign-in cookies drop the Secure flag only when the app is reached over plain http', (t) => {
  const was = names.baseUrl;
  t.after(() => (names.baseUrl = was));
  names.baseUrl = 'https://tasks.example.com';
  assert.equal(secureAttr(), ' Secure;');
  names.baseUrl = 'http://192.168.1.20:3140';
  assert.equal(secureAttr(), '');
});

test('an install in use before the setup existed is not asked to set up; a new one is, until it finishes or hides it', async () => {
  const { db, tasks } = setup();
  assert.equal(markOlderInstallSetUp(db), false, 'no owner yet');
  await setOwner(db, 'alex@example.com', PW);
  assert.equal(markOlderInstallSetUp(db), false, 'a new install has no work yet');
  assert.equal(setupState(db).done, false);
  await tasks.create({ brand: 'SC', title: 'Old work', brief: 'x', start: false });
  assert.equal(markOlderInstallSetUp(db), true);
  assert.equal(setupState(db).done, true);
  tasks.stop();
});

async function serve(t, { owner = false, agentOk = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (owner) await setOwner(ctx.db, 'alex@example.com', PW);
  const connections = createConnections({ db: ctx.db, box: createSecretBox(crypto.randomBytes(32)), log: quiet });
  connections.define({ key: agentKey('main'), name: 'Agent', gives: '', fields: HERMES_CONNECTION.fields, test: async (cfg) => (agentOk && cfg.key === 'good-key-1234' ? { ok: true, message: 'Hermes answered.' } : { ok: false, message: 'Hermes is up but did not accept that key.' }) });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const was = names.baseUrl;
  t.after(() => (names.baseUrl = was));
  names.baseUrl = 'http://localhost:3140';
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-token-1234', urgentToken: 'u', log: quiet, connections, setup: { dataDir: dir, addressFixed: false, joinHelp: HERMES_CONNECTION.joinHelp } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => (server.closeAllConnections(), server.close()));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, pairs, { cookie = '', origin = base } = {}) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, ...(origin ? { Origin: origin } : {}), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(pairs).toString() });
  const get = (p, cookie = '') => fetch(base + p, { redirect: 'manual', headers: { cookie } });
  return { ...ctx, dir, base, post, get, connections };
}

test('a new install: the first page is the setup, and only its one-time code can create the admin login', async (t) => {
  const s = await serve(t);
  const home = await s.get('/');
  assert.equal(home.status, 303);
  assert.equal(home.headers.get('location'), '/setup');
  const noCode = await s.get('/setup');
  assert.equal(noCode.status, 200);
  assert.match(await noCode.text(), /Open your setup link/);
  assert.equal(fs.existsSync(path.join(s.dir, 'setup-code')), true, 'made when the page is first asked for');
  const code = fs.readFileSync(path.join(s.dir, 'setup-code'), 'utf8').trim();
  assert.equal((await s.get('/setup?code=AAAAAAAAAAAA')).status, 403);
  // The right code: kept in a short-lived cookie and the browser sent on to /setup without it.
  const opened = await s.get(`/setup?code=${code}`);
  assert.equal(opened.headers.get('location'), '/setup');
  const form = await (await s.get('/setup', opened.headers.get('set-cookie').split(';')[0])).text();
  assert.match(form, /Create my login/);
  assert.match(form, /This app&#39;s address|This app's address/);
  const fields = { code, name: 'Alex', email: 'alex@example.com', password: PW, address: 'http://10.0.0.5:3140/' };
  assert.equal((await s.post('/setup', fields, { origin: '' })).status, 403, 'another site cannot post it');
  assert.equal((await s.post('/setup', { ...fields, code: 'AAAAAAAAAAAA' })).status, 403);
  assert.match(await (await s.post('/setup', { ...fields, password: 'short' })).text(), /at least 12 characters/);
  assert.equal(accountOwnerId(s.db), null, 'nothing saved by a refused form');
  const made = await s.post('/setup', fields);
  assert.equal(made.status, 303);
  assert.equal(made.headers.get('location'), '/setup?step=agent');
  const cookie = made.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^ttu_session_3140=/, 'signed straight in, under the cookie name of the saved address');
  assert.doesNotMatch(made.headers.get('set-cookie'), /Secure/, 'a plain-http address must still be able to sign in');
  assert.ok(accountOwnerId(s.db));
  assert.equal(ownerName(s.db), 'Alex');
  assert.equal(names.baseUrl, 'http://10.0.0.5:3140', 'the address is used at once');
  assert.equal(getMeta(s.db, 'base_url'), 'http://10.0.0.5:3140');
  for (let i = 0; i < 100 && fs.existsSync(path.join(s.dir, 'setup-code')); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(path.join(s.dir, 'setup-code')), false, 'the code is used up');
  await s.post('/setup', { ...fields, email: 'eve@example.com' });
  assert.equal(s.db.prepare('SELECT COUNT(*) n FROM users').get().n, 1, 'a second form cannot make or replace the owner');
  assert.equal((await s.get('/setup?code=' + code)).status, 303, 'after that the setup needs a login');
});

test('the quick setup: connect the agent (tested live first), choose alerts, join with the instruction; skippable, and the strip goes when finished', async (t) => {
  const s = await serve(t, { owner: true });
  const login = await s.post('/login', { email: 'alex@example.com', password: PW, next: '/' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const page = async (p) => (await s.get(p, cookie)).text();
  assert.match(await page('/'), /Setup isn&#39;t finished yet, 3 steps to go|Setup isn't finished yet, 3 steps to go/);
  const agentStep = await page('/setup');
  assert.match(agentStep, /Connect your agent/);
  assert.doesNotMatch(agentStep, /class="setup-strip"/, 'no strip on the setup itself');
  assert.match(agentStep, /href="\/setup\?step=alerts">Skip for now/);
  const bad = await s.post('/setup/agent', { url: 'http://agent.test', key: 'wrong' }, { cookie });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /did not accept that key/);
  assert.equal(s.connections.on(agentKey('main')), false, 'nothing kept unless it answers');
  const ok = await s.post('/setup/agent', { url: 'http://agent.test', key: 'good-key-1234' }, { cookie });
  assert.equal(ok.status, 303);
  assert.equal(s.connections.config(agentKey('main')).key, 'good-key-1234');
  assert.equal((await s.post('/setup/agent/name', { name: 'Max' }, { cookie })).status, 303);
  assert.match(await page('/setup?step=agent'), /value="Max"/);
  assert.match(await page('/setup'), /Choose where alerts go/, 'opens on the first step not done');
  assert.match(await page('/'), /2 steps to go/);
  const alerts = await s.post('/setup/alerts', {}, { cookie });
  assert.equal(alerts.headers.get('location').startsWith('/setup?step=join'), true);
  const join = await page('/setup');
  assert.match(join, /Join your agent to the workspace/);
  assert.match(join, /URL: http:\/\/localhost:3140\/mcp/);
  assert.match(join, /Authorization: Bearer mcp-token-1234/);
  assert.match(join, /Waiting/);
  assert.deepEqual(await (await s.get('/setup/state', cookie)).json(), { steps: { owner: true, agent: true, alerts: true, join: false }, joined: false });
  // The agent following the instruction: its first MCP call with the token.
  await fetch(`${s.base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer wrong', 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal((await (await s.get('/setup/state', cookie)).json()).joined, false, 'a wrong token is not the agent');
  await fetch(`${s.base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer mcp-token-1234', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
  assert.equal((await (await s.get('/setup/state', cookie)).json()).joined, true);
  assert.match(await page('/setup?step=join'), /Your agent first reached the workspace/);
  assert.doesNotMatch(await page('/'), /class="setup-strip"/, 'every step done: no strip');
  const done = await s.post('/setup/done', {}, { cookie });
  assert.equal(done.headers.get('location'), '/');
  assert.equal(setupState(s.db).done, true);
  // Come back to it later: the instruction is also on Admin settings > Agents.
  assert.match(await page('/admin/agents'), /Join your agent to this workspace[\s\S]*Bearer mcp-token-1234/);
  assert.equal((await s.get('/setup?step=agent', cookie)).status, 200, 'the setup opens again any time');
});

test('the Hide link ends the strip without doing the steps', async (t) => {
  const s = await serve(t, { owner: true });
  const login = await s.post('/login', { email: 'alex@example.com', password: PW, next: '/' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(await (await s.get('/', cookie)).text(), /class="setup-strip"/);
  await s.post('/setup/done', {}, { cookie });
  assert.doesNotMatch(await (await s.get('/', cookie)).text(), /class="setup-strip"/);
});

test('the alerts step: Telegram saves the chat ID in My settings and connects the bot only when a test message gets through', async (t) => {
  const s = await serve(t, { owner: true });
  const sent = [];
  s.connections.define({
    key: 'telegram',
    name: 'Telegram',
    gives: 'Alerts as messages.',
    needs: 'a bot token',
    fields: [{ name: 'bot_token', label: 'Bot token', secret: true, required: true }],
    async test(cfg, { chat } = {}) {
      if (cfg.bot_token !== '123:good') return { ok: false, message: 'Telegram did not accept that bot token.' };
      sent.push(chat);
      return chat ? { ok: true, message: 'A test message went to your Telegram.' } : { ok: true, message: 'Connected.' };
    },
  });
  const login = await s.post('/login', { email: 'alex@example.com', password: PW, next: '/' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const bad = await s.post('/setup/telegram', { bot_token: '123:bad', chat: '555111' }, { cookie });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /did not accept that bot token/);
  assert.equal(s.connections.on('telegram'), false, 'nothing kept unless the test passes');
  const badChat = await s.post('/setup/telegram', { bot_token: '123:good', chat: 'not-a-number' }, { cookie });
  assert.equal(badChat.status, 400);
  assert.match(await badChat.text(), /chat ID is a number/);
  const ok = await s.post('/setup/telegram', { bot_token: '123:good', chat: '555111' }, { cookie });
  assert.equal(ok.status, 303);
  assert.match(ok.headers.get('location'), /step=alerts&ok=A%20test%20message/);
  assert.deepEqual(sent, ['555111'], 'tested with the chat just given');
  assert.equal(s.connections.on('telegram'), true);
  assert.equal(readPrefs(s.db, accountOwnerId(s.db)).telegram.chat, '555111');
  assert.equal(readPrefs(s.db, accountOwnerId(s.db)).alerts.needs, true, 'the other alert settings are untouched');
  assert.equal(setupState(s.db, { alertsOn: true }).steps.alerts, true);
});
