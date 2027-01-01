import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { AI_PROVIDERS, createAiAccounts } from '../src/aiaccounts.js';
import { createKeyAsks } from '../src/keyasks.js';
import { agentKeysPage, aiAccountsPage } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// Memory on Admin settings > AI accounts (src/aiaccounts.js memory*): an install whose command also
// answers `memory status|start|finish|remove` lets an admin connect the agent's memory to ChatGPT with
// its own sign-in. OpenAI sends the browser to a local address that won't load; the person pastes it
// back and it goes to the command's standard input only, never kept, logged or shown.
const PW = 'correct horse battery staple';
const LINK = 'https://auth.openai.com/api/accounts/authorize?response_type=code&client_id=dynamic_agent_client&state=st4te&code_challenge=abc123';
const BACK = 'http://127.0.0.1:1455/auth/callback?code=GoodCodeSeCrEt123&state=st4te&client_id=app_123';

function fakeCommand({ accounts = {}, memory = { state: 'none', account: '' }, link = LINK } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ai-mem-'));
  const got = path.join(dir, 'got.jsonl');
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(state, JSON.stringify({ accounts: { anthropic: [], 'openai-codex': [], 'openai-api': [], ...accounts }, memory }));
  const script = path.join(dir, 'ai.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [cmd, sub] = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
const st = () => JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = (a) => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(a));
const rec = (o) => fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(o) + '\\n');
const line = () => new Promise((r) => { let v = ''; process.stdin.on('data', (d) => { v += d; if (v.includes('\\n')) r(v.split('\\n')[0]); }); process.stdin.on('end', () => r(v)); });
console.error('noise that must never be shown');
if (cmd === 'status') say({ event: 'status', accounts: st().accounts });
else if (cmd === 'memory' && sub === 'status') say({ event: 'memory', ...st().memory });
else if (cmd === 'memory' && sub === 'start') { rec({ cmd, sub }); say({ event: 'link', url: ${JSON.stringify(link)} }); }
else if (cmd === 'memory' && sub === 'finish') {
  const v = await line(); rec({ cmd, sub, value: v });
  if (v.includes('GoodCode')) { const s = st(); s.memory = { state: 'chatgpt', account: 'nick@example.test' }; save(s); say({ event: 'done', state: 'chatgpt', account: 'nick@example.test' }); }
  else { say({ event: 'failed', why: "OpenAI didn't accept that sign-in. Start again." }); process.exit(1); }
}
else if (cmd === 'memory' && sub === 'remove') { rec({ cmd, sub }); const s = st(); const back = s.accounts.anthropic.some((a) => a.kind === 'api_key') ? 'anthropic' : 'none'; s.memory = { state: back, account: '' }; save(s); say({ event: 'done', state: back }); }
else if (cmd === 'remove') { rec({ cmd, sub }); const s = st(); const id = process.argv[4]; s.accounts[sub] = s.accounts[sub].filter((a) => a.id !== id); if (s.memory.keys) { s.memory.keys = s.memory.keys.filter((k) => k.id !== id); s.memory.changing = true; } if (s.memory.state === 'anthropic' && !(s.memory.keys || s.accounts.anthropic.filter((a) => a.kind === 'api_key')).length) s.memory.state = 'none'; save(s); say({ event: 'done' }); }
else { say({ event: 'failed', why: 'Unknown command.' }); process.exit(2); }
`);
  return { argv: [process.execPath, script], got: () => (fs.existsSync(got) ? fs.readFileSync(got, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

async function install(t, command, { deliver = null } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const lines = [];
  const log = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
  const aiAccounts = createAiAccounts({ command: command.argv, log });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: 'mcp' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp', aiAccounts, ...(deliver && { keyAsks: createKeyAsks({ db: ctx.db, deliver, log: quiet }) }), log });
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
    form: (p, body = {}, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }),
  });
  return { db: ctx.db, base, login, as, command, lines };
}

const CHATGPT = { 'openai-codex': [{ id: 'cc22dd', label: 'nick@example.test', kind: 'sign_in' }] };
const memorySection = (page) => (page.match(/<section class="set-card" id="memory">[\s\S]*?<\/section>/) || [''])[0];

test('ChatGPT connected: Connect ChatGPT for memory, paste the address back, memory shows connected, Disconnect', async (t) => {
  const c = await install(t, fakeCommand({ accounts: CHATGPT }));
  const admin = c.as(await c.login('owner@example.test'));
  let mem = memorySection(await (await admin.get('/admin/ai-accounts')).text());
  assert.match(mem, /<i><\/i>Off</);
  assert.match(mem, /Connect ChatGPT for memory/);
  const r = await admin.form('/admin/ai-accounts/memory/connect');
  assert.equal(r.status, 303);
  mem = memorySection(await (await admin.get(r.headers.get('location'))).text());
  assert.ok(mem.includes(LINK.replace(/&/g, '&amp;')), "OpenAI's sign-in page is linked");
  assert.match(mem, /won&#39;t load|won't load/);
  assert.match(mem, /http:\/\/127\.0\.0\.1:1455/);
  // Something that isn't the local address is refused before it reaches the command.
  const wrong = await admin.form('/admin/ai-accounts/memory/finish', { address: 'https://evil.example/cb?code=x' });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /isn&#39;t the address ChatGPT sent you to|isn't the address ChatGPT sent you to/);
  assert.deepEqual(c.command.got().map((g) => g.sub), ['start']);
  const done = await admin.form('/admin/ai-accounts/memory/finish', { address: ` ${BACK} ` });
  assert.equal(done.status, 303);
  const page = await (await admin.get(done.headers.get('location'))).text();
  assert.match(page, /Memory is connected to ChatGPT \(nick@example\.test\)/);
  mem = memorySection(page);
  assert.match(mem, /pill h-ok"><i><\/i>Connected/);
  assert.match(mem, /Signed in with ChatGPT<\/b> · nick@example\.test/);
  assert.ok(!page.includes('GoodCodeSeCrEt') && !c.lines.join('\n').includes('GoodCodeSeCrEt'), 'the address is never shown or logged');
  assert.ok(!page.includes('noise that must never be shown'));
  assert.deepEqual(c.command.got().at(-1), { cmd: 'memory', sub: 'finish', value: BACK });
  const gone = await admin.form('/admin/ai-accounts/memory/remove');
  assert.equal(gone.status, 303);
  const after = await (await admin.get(gone.headers.get('location'))).text();
  assert.match(after, /Memory is disconnected/);
  assert.match(memorySection(after), /<i><\/i>Off</);
});

test('only Claude connected: memory can still be connected to ChatGPT, or use an Anthropic API key', async (t) => {
  const c = await install(t, fakeCommand({ accounts: { anthropic: [{ id: 'aa11bb', label: 'anthropic-oauth-1', kind: 'sign_in' }] } }));
  const admin = c.as(await c.login('owner@example.test'));
  const mem = memorySection(await (await admin.get('/admin/ai-accounts')).text());
  assert.match(mem, /your ChatGPT plan, or an Anthropic API key added under Claude/);
  assert.match(mem, /Connect ChatGPT for memory/, 'memory signs in on its own, so it does not wait for the agent sign-in');
});

test('an Anthropic API key powering memory reads as Using Anthropic API key', async (t) => {
  const c = await install(t, fakeCommand({ accounts: { anthropic: [{ id: 'ee33ff', label: 'API key', kind: 'api_key' }] }, memory: { state: 'anthropic', account: '' } }));
  const admin = c.as(await c.login('owner@example.test'));
  const mem = memorySection(await (await admin.get('/admin/ai-accounts')).text());
  assert.match(mem, /Using Anthropic API key/);
  assert.match(mem, /Memory runs on an Anthropic API key/);
  assert.match(mem, /Connect ChatGPT for memory/, 'the way to keep memory on is there while the key still is');
});

test('a refused sign-in says why and the next try starts afresh', async (t) => {
  const c = await install(t, fakeCommand({ accounts: CHATGPT }));
  const admin = c.as(await c.login('owner@example.test'));
  await admin.form('/admin/ai-accounts/memory/connect');
  const bad = await admin.form('/admin/ai-accounts/memory/finish', { address: 'http://127.0.0.1:1455/auth/callback?code=BadCode123&state=st4te' });
  assert.equal(bad.status, 502);
  const page = await bad.text();
  assert.match(page, /didn&#39;t accept that sign-in|didn't accept that sign-in/);
  assert.match(memorySection(page), /Connect ChatGPT for memory/, 'the paste box is gone, the button is back');
});

test("a link that isn't OpenAI's own sign-in page is never shown", async (t) => {
  const c = await install(t, fakeCommand({ accounts: CHATGPT, link: 'https://evil.example/authorize?x=1234567890123456789012' }));
  const admin = c.as(await c.login('owner@example.test'));
  const r = await admin.form('/admin/ai-accounts/memory/connect');
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes('evil.example'));
});

test('memory actions are for admins, from the app itself', async (t) => {
  const c = await install(t, fakeCommand({ accounts: CHATGPT }));
  const member = c.as(await c.login('priya@example.test'));
  assert.notEqual((await member.form('/admin/ai-accounts/memory/connect')).status, 303);
  assert.notEqual((await member.form('/admin/ai-accounts/memory/remove')).status, 303);
  const admin = c.as(await c.login('owner@example.test'));
  assert.equal((await admin.form('/admin/ai-accounts/memory/connect', {}, 'https://evil.example')).status, 403);
  assert.equal((await admin.form('/admin/ai-accounts/memory/remove', {}, 'https://evil.example')).status, 403);
  assert.deepEqual(c.command.got(), [], 'nothing reached the command');
});

test('a command without memory shows no memory section', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ai-nomem-'));
  const script = path.join(dir, 'ai.mjs');
  fs.writeFileSync(script, `const [cmd] = process.argv.slice(2);
if (cmd === 'status') console.log(JSON.stringify({ event: 'status', accounts: { anthropic: [], 'openai-codex': [], 'openai-api': [] } }));
else { console.log(JSON.stringify({ event: 'failed', why: 'Unknown command.' })); process.exit(2); }
`);
  const c = await install(t, { argv: [process.execPath, script], got: () => [] });
  const admin = c.as(await c.login('owner@example.test'));
  const page = await (await admin.get('/admin/ai-accounts')).text();
  assert.match(page, /ChatGPT/);
  assert.doesNotMatch(page, /id="memory"/);
});

// 31 December 2026: an owner signed his agent in with Claude and took its API key out. Memory ran on that key, for every
// agent, so it went off with no warning, and he read the page as having deleted it.
const KEY = { id: 'ee33ff', label: 'API key', kind: 'api_key' };
const SUB = { id: 'aa11bb', label: 'anthropic-oauth-1', kind: 'sign_in' };
const confirms = (page) => [...page.matchAll(/action="\/admin\/ai-accounts\/remove[^"]*"[^>]*data-confirm="([^"]*)"/g)].map((m) => m[1].replace(/&#39;/g, "'"));

for (const keys of [undefined, [{ agent: 'main', id: 'ee33ff' }]]) {
  test(`taking out the only key memory runs on: said before, and after that nothing was deleted (${keys ? 'keys listed' : 'a command without a key list'})`, async (t) => {
    const c = await install(t, fakeCommand({ accounts: { anthropic: [SUB, KEY] }, memory: { state: 'anthropic', account: '', ...(keys && { keys }) } }));
    const admin = c.as(await c.login('owner@example.test'));
    const page = await (await admin.get('/admin/ai-accounts')).text();
    const [sub, key] = confirms(page);
    assert.doesNotMatch(sub, /emory/, "the Claude sign-in doesn't run memory");
    assert.match(key, keys ? /^Disconnect this API key and switch memory off\? .*Memory runs on this key too/ : /^Disconnect this API key\? .*Memory may run on this key too/);
    assert.match(key, /Nothing saved is deleted, but it can't be recalled.*press Cancel, then Connect ChatGPT for memory\.$/);
    assert.match(page, keys ? /memory runs on this key/ : /memory may run on this key/);
    const r = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'ee33ff' });
    assert.equal(r.status, 303);
    assert.match(r.headers.get('location'), /#memory$/);
    const after = await (await admin.get(r.headers.get('location'))).text();
    assert.match(after, keys ? /Memory ran on that key, so it goes off until it is connected again\. Nothing saved was deleted/ : /Memory may have run on that key\. Look at Memory/);
    assert.match(memorySection(after), /Memory is off\. Nothing has been deleted, and everything saved so far is kept/);
    assert.match(memorySection(after), /Connect ChatGPT for memory/);
  });
}

test('another key is left: memory moves to it, and the page says so before and after', async (t) => {
  const c = await install(t, fakeCommand({ accounts: { anthropic: [KEY, { id: 'dd44aa', label: 'Second', kind: 'api_key' }] }, memory: { state: 'anthropic', account: '', keys: [{ agent: 'main', id: 'ee33ff' }, { agent: 'main', id: 'dd44aa' }] } }));
  const admin = c.as(await c.login('owner@example.test'));
  const [first, second] = confirms(await (await admin.get('/admin/ai-accounts')).text());
  assert.match(first, /^Disconnect this API key\? .*moves by itself to the other Anthropic API key here once running work is done, and nothing already saved is deleted\.$/);
  assert.doesNotMatch(second, /emory/, "memory doesn't run on that one");
  const r = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'ee33ff' });
  const after = await (await admin.get(r.headers.get('location'))).text();
  assert.match(after, /Memory ran on that key and is moving to the other Anthropic API key here/);
  assert.match(memorySection(after), /Memory is moving to your Anthropic API key/);
  assert.match(memorySection(after), /Moving over/);
});

test('disconnecting something memory does not run on says nothing about memory', async (t) => {
  const c = await install(t, fakeCommand({ accounts: { anthropic: [KEY] }, memory: { state: 'chatgpt', account: 'a@example.test', keys: [{ agent: 'main', id: 'ee33ff' }] } }));
  const admin = c.as(await c.login('owner@example.test'));
  const page = await (await admin.get('/admin/ai-accounts')).text();
  assert.deepEqual(confirms(page).filter((x) => /emory/.test(x)), []);
  assert.match(memorySection(page), /memory moves to your Anthropic API key/, 'signing memory out falls back to the key');
  const r = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'ee33ff' });
  assert.equal(r.headers.get('location'), '/admin/ai-accounts?ok=Disconnected.');
});

test('several agents, one memory: whose key it is, where it moves, and where to connect it', () => {
  const agents = [{ key: 'main', name: 'Ada' }, { key: 'a2', name: 'Work' }];
  const keys = [{ agent: 'main', id: 'ee33ff' }, { agent: 'a2', id: 'ab7fe1' }];
  const view = (agent, rows, memory) => aiAccountsPage({ agent, agents, configured: true, accounts: { anthropic: rows }, providers: AI_PROVIDERS, memory });
  const both = { state: 'anthropic', account: '', keys };
  assert.match(confirms(view('main', [KEY], both))[0], /moves by itself to Work's Anthropic API key once running work is done/);
  assert.match(memorySection(view('main', [KEY], both)), /Memory runs on Ada's Anthropic API key/);
  assert.doesNotMatch(confirms(view('a2', [{ ...KEY, id: 'ab7fe1' }], both))[0], /emory/);
  const last = view('a2', [{ ...KEY, id: 'ab7fe1' }], { ...both, keys: keys.slice(1) });
  assert.match(confirms(last)[0], /switch memory off\?.*Connect ChatGPT for memory on Ada's page\.$/);
  assert.match(memorySection(last), /Memory runs on Work's Anthropic API key.*href="\/admin\/ai-accounts#memory">Ada's page/s);
  assert.doesNotMatch(memorySection(last), /<form/, "it is connected on the main agent's page only");
  assert.match(memorySection(view('main', [], { state: 'none', account: '', keys: [] })), /No agent here can recall it/);
});

test('the same warning where the key was typed on Agent keys', () => {
  const page = (keys) => agentKeysPage({ configured: true, keys: [{ name: 'ANTHROPIC_API_KEY', set_at: Date.now() }, { name: 'WEATHER_API_KEY', set_at: Date.now() }], agent: { key: 'main', name: 'Ada' }, agents: [{ key: 'main', name: 'Ada' }], memory: { state: 'anthropic', keys } });
  const asks = (html) => [...html.matchAll(/data-confirm="([^"]*)"/g)].map((m) => m[1]);
  const [claude, weather] = asks(page([{ agent: 'main', id: '' }]));
  assert.match(claude, /Memory runs on this key too.*Nothing saved is deleted.*Connect ChatGPT for memory in AI accounts\./);
  assert.doesNotMatch(weather, /emory/);
  assert.doesNotMatch(asks(page([{ agent: 'main', id: 'ee33ff' }, { agent: 'main', id: '' }]))[0], /emory/, 'memory runs on another key');
});

test('a key list from the command is read strictly', async (t) => {
  const c = await install(t, fakeCommand({ memory: { state: 'anthropic', account: '', changing: 'yes', keys: [{ agent: '<b>', id: 'x' }, { agent: 'a2', id: '../x' }, { agent: 'a2' }, null] } }));
  const m = await createAiAccounts({ command: c.command.argv, log: quiet }).memoryStatus();
  assert.deepEqual([m.keys, m.changing], [[{ agent: 'a2', id: '' }], false]);
});

// The one key in the agent's settings is on both pages: Agent keys, where it was typed, and AI accounts, which lists it
// as the server's. Memory's own list names it with no id.
const TYPED = { id: 'f0f0f0', label: 'ANTHROPIC_API_KEY', kind: 'api_key', from_settings: true };
for (const keys of [[{ agent: 'main', id: '' }], undefined]) {
  test(`a key typed on Agent keys that memory runs on: both pages say so, and disconnecting it takes it off both (${keys ? 'keys listed' : 'a command without a key list'})`, async (t) => {
    const command = fakeCommand({ accounts: { anthropic: [SUB, TYPED] }, memory: { state: 'anthropic', account: '', ...(keys && { keys }) } });
    const log = path.join(path.dirname(command.argv[1]), 'delivered');
    const deliver = path.join(path.dirname(command.argv[1]), 'deliver.mjs');
    fs.writeFileSync(deliver, `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.stdin.resume();\n`);
    const c = await install(t, command, { deliver: [process.execPath, deliver] });
    const admin = c.as(await c.login('owner@example.test'));
    assert.equal((await admin.form('/admin/keys', { agent: 'main', name: 'ANTHROPIC_API_KEY', value: 'sk-made-up' })).status, 303);
    const warning = keys ? /Memory runs on this key too.*Nothing saved is deleted/ : /Memory may run on this key too.*Nothing saved is deleted/;
    assert.match((await (await admin.get('/admin/keys')).text()).match(/data-confirm="(Remove ANTHROPIC_API_KEY[^"]*)"/)[1], warning);
    const open = await (await admin.get('/admin/ai-accounts')).text();
    const at = open.match(/name="at" value="(\d+)"/)[1];
    const [sub, key] = confirms(open);
    assert.doesNotMatch(sub, /emory|Agent keys/);
    assert.match(key, warning);
    assert.match(key, /It is taken off Agent keys too\./);
    // Replaced since that page was opened: its button must not take out the new key.
    c.db.prepare('UPDATE agent_keys_held SET set_at = set_at + 1').run();
    const stale = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'f0f0f0', at });
    assert.equal(stale.status, 409);
    assert.match(await stale.text(), /has been replaced since this page was opened, so nothing was disconnected/);
    const old = await admin.form('/admin/keys/remove', { agent: 'main', name: 'ANTHROPIC_API_KEY', at });
    assert.equal(old.status, 409);
    assert.match(await old.text(), /so nothing was removed/);
    assert.equal(fs.readFileSync(log, 'utf8'), 'set ANTHROPIC_API_KEY\n');
    const r = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'f0f0f0', at: String(Number(at) + 1) });
    assert.match(decodeURIComponent(r.headers.get('location')), keys ? /Memory ran on that key/ : /Memory may have run on that key/);
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['set ANTHROPIC_API_KEY', 'remove ANTHROPIC_API_KEY']);
    assert.doesNotMatch(await (await admin.get('/admin/keys')).text(), /Remove ANTHROPIC_API_KEY/);
  });
}
