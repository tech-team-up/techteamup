import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createAiAccounts } from '../src/aiaccounts.js';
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
else { say({ event: 'failed', why: 'Unknown command.' }); process.exit(2); }
`);
  return { argv: [process.execPath, script], got: () => (fs.existsSync(got) ? fs.readFileSync(got, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

async function install(t, command) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const lines = [];
  const log = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
  const aiAccounts = createAiAccounts({ command: command.argv, log });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: 'mcp' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp', aiAccounts, log });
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
  return { base, login, as, command, lines };
}

const CHATGPT = { 'openai-codex': [{ id: 'cc22dd', label: 'nick@example.test', kind: 'sign_in' }] };
const memorySection = (page) => (page.match(/<section class="set-card" id="memory">[\s\S]*?<\/section>/) || [''])[0];

test('ChatGPT connected: Connect ChatGPT for memory, paste the address back, memory shows connected, Disconnect', async (t) => {
  const c = await install(t, fakeCommand({ accounts: CHATGPT }));
  const admin = c.as(await c.login('owner@example.test'));
  let mem = memorySection(await (await admin.get('/admin/ai-accounts')).text());
  assert.match(mem, /Not connected, recall off/);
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
  assert.match(memorySection(after), /Not connected, recall off/);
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
  assert.match(mem, /Memory runs on your Anthropic API key/);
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
