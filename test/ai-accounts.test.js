import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { AI_PROVIDERS, createAiAccounts, commandArgv } from '../src/aiaccounts.js';
import { aiAccountsPage } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// AI accounts (src/aiaccounts.js): the agent's own Claude and ChatGPT accounts, connected through the
// install's command. A pasted code or an API key goes to that command's standard input only, and is
// never kept, logged or shown. The real command for Hermes is scripts/hermes-ai-accounts.py; this
// fake speaks the same JSON lines.
const PW = 'correct horse battery staple';
const CODE = 'AbCdEfGhIjKlMnOp1234#StAtEsTaTe5678';
const KEY = 'sk-ant-api03-SECRET9f3a7c1e5b2d4a6f8e0c';
const CLAUDE = 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz';

function fakeCommand({ link = CLAUDE } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ai-'));
  const got = path.join(dir, 'got.jsonl');
  const state = path.join(dir, 'accounts.json');
  fs.writeFileSync(state, JSON.stringify({ anthropic: [], 'openai-codex': [], 'openai-api': [] }));
  const script = path.join(dir, 'ai.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [cmd, p, id] = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
const acc = () => JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = (a) => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(a));
const rec = (o) => fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(o) + '\\n');
const line = () => new Promise((r) => { let v = ''; process.stdin.on('data', (d) => { v += d; if (v.includes('\\n')) r(v.split('\\n')[0]); }); process.stdin.on('end', () => r(v)); });
console.error('noise that must never be shown');
if (cmd === 'status') { say({ event: 'status', accounts: acc() }); }
else if (cmd === 'connect' && p === 'anthropic') {
  say({ event: 'link', url: ${JSON.stringify(link)}, needs_code: true });
  const c = await line(); rec({ cmd, p, value: c });
  if (c === ${JSON.stringify(CODE)}) { const a = acc(); a.anthropic.push({ id: 'aa11bb', label: 'anthropic-oauth-1', kind: 'sign_in' }); save(a); say({ event: 'done', label: 'anthropic-oauth-1' }); }
  else { say({ event: 'failed', why: "Claude didn't accept that code." }); process.exit(1); }
}
else if (cmd === 'connect' && p === 'openai-codex') {
  say({ event: 'link', url: 'https://auth.openai.com/codex/device', code: 'G5LM-XV25A', needs_code: false });
  setTimeout(() => { const a = acc(); a['openai-codex'].push({ id: 'cc22dd', label: 'nick@example.test', kind: 'sign_in' }); save(a); say({ event: 'done', label: 'nick@example.test' }); }, 400);
}
else if (cmd === 'key') { const v = await line(); rec({ cmd, p, value: v }); const a = acc(); a[p].push({ id: 'ee33ff', label: 'API key', kind: 'api_key' }); save(a); say({ event: 'done' }); }
else if (cmd === 'remove') { const a = acc(); a[p] = a[p].filter((x) => x.id !== id); save(a); rec({ cmd, p, id }); say({ event: 'done' }); }
else { say({ event: 'failed', why: 'Unknown command.' }); process.exit(2); }
`);
  return { argv: [process.execPath, script], got: () => (fs.existsSync(got) ? fs.readFileSync(got, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

async function install(t, { command = fakeCommand() } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const lines = [];
  const log = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
  const aiAccounts = createAiAccounts({ command: command ? command.argv : null, log });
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
    form: (p, body, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }),
  });
  return { ...ctx, base, login, as, command, lines };
}

test('the command is an argument list, run with no shell', () => {
  assert.deepEqual(commandArgv(' sudo -n /usr/local/sbin/ttu-agent-key  ai-accounts '), ['sudo', '-n', '/usr/local/sbin/ttu-agent-key', 'ai-accounts']);
  assert.deepEqual(commandArgv(''), []);
});

test('Claude: Connect shows the sign-in link, the pasted code goes to the command only, and the account shows as connected', async (t) => {
  const c = await install(t);
  const admin = c.as(await c.login('owner@example.test'));
  let page = await (await admin.get('/admin/ai-accounts')).text();
  assert.match(page, /AI accounts/);
  assert.equal((page.match(/Not connected/g) || []).length, 2, 'both start not connected');
  assert.match(page, /Anthropic.s terms/, 'the plan-login terms are stated beside the sign-in');
  const r = await admin.form('/admin/ai-accounts/connect', { provider: 'anthropic' });
  assert.equal(r.status, 303);
  const loc = r.headers.get('location');
  const id = new URL(loc, c.base).searchParams.get('signin');
  page = await (await admin.get(loc)).text();
  assert.ok(page.includes(CLAUDE.replace(/&/g, '&amp;')), 'the provider page link is shown');
  assert.match(page, /The code from Claude/);
  const done = await admin.form(`/admin/ai-accounts/signin/${id}/code`, { code: CODE });
  assert.equal(done.status, 303);
  page = await (await admin.get(done.headers.get('location'))).text();
  assert.match(page, /Claude is connected/);
  assert.match(page, /Signed in/);
  assert.ok(!page.includes(CODE) && !page.includes('StAtEsTaTe'), 'the code is never shown back');
  assert.ok(!page.includes('noise that must never be shown'), 'the command\'s own output is never shown');
  assert.deepEqual(c.command.got(), [{ cmd: 'connect', p: 'anthropic', value: CODE }]);
  assert.ok(!c.lines.join('\n').includes('StAtEsTaTe'), 'the code is never logged');
});

test('a wrong Claude code says so and nothing is connected', async (t) => {
  const c = await install(t);
  const admin = c.as(await c.login('owner@example.test'));
  const r = await admin.form('/admin/ai-accounts/connect', { provider: 'anthropic' });
  const id = new URL(r.headers.get('location'), c.base).searchParams.get('signin');
  const bad = await admin.form(`/admin/ai-accounts/signin/${id}/code`, { code: 'WrongCodeWrong12345' });
  const page = await (await admin.get(bad.headers.get('location'))).text();
  assert.match(page, /didn&#39;t accept that code|didn't accept that code/);
  assert.equal((page.match(/Not connected/g) || []).length, 2);
});

test('ChatGPT: the device code is shown and the sign-in finishes by itself', async (t) => {
  const c = await install(t);
  const admin = c.as(await c.login('owner@example.test'));
  const r = await admin.form('/admin/ai-accounts/connect', { provider: 'openai-codex' });
  const loc = r.headers.get('location');
  const id = new URL(loc, c.base).searchParams.get('signin');
  const page = await (await admin.get(loc)).text();
  assert.match(page, /https:\/\/auth\.openai\.com\/codex\/device/);
  assert.match(page, /G5LM-XV25A/);
  assert.match(page, /data-signin-poll/);
  // A company's ChatGPT can refuse sign-in by code: the page names the switch and links to it.
  assert.match(page, /contact your workspace admin/);
  assert.match(page, /https:\/\/chatgpt\.com\/admin\/settings/);
  assert.match(page, /Enable device code authentication for Codex CLI/);
  let state = 'waiting';
  for (let i = 0; i < 40 && state === 'waiting'; i++) {
    await new Promise((x) => setTimeout(x, 100));
    state = (await (await admin.get(`/admin/ai-accounts/signin/${id}`)).json()).state;
  }
  assert.equal(state, 'done');
  const after = await (await admin.get(loc)).text();
  assert.match(after, /ChatGPT is connected \(nick@example\.test\)/);
});

test('an API key from the masked form reaches the command only; disconnect removes the account', async (t) => {
  const c = await install(t);
  const admin = c.as(await c.login('owner@example.test'));
  const r = await admin.form('/admin/ai-accounts/key', { provider: 'anthropic', value: KEY });
  assert.equal(r.status, 303);
  let page = await (await admin.get(r.headers.get('location'))).text();
  assert.match(page, /API key/);
  assert.ok(!page.includes(KEY), 'the key is never shown');
  assert.ok(!c.lines.join('\n').includes(KEY), 'the key is never logged');
  assert.ok(!JSON.stringify(c.db.prepare("SELECT * FROM sqlite_master").all()).includes(KEY));
  assert.deepEqual(c.command.got().at(-1), { cmd: 'key', p: 'anthropic', value: KEY });
  const gone = await admin.form('/admin/ai-accounts/remove', { provider: 'anthropic', id: 'ee33ff' });
  assert.equal(gone.status, 303);
  page = await (await admin.get(gone.headers.get('location'))).text();
  assert.equal((page.match(/Not connected/g) || []).length, 2);
});

test('only an admin, from the app itself, can use it', async (t) => {
  const c = await install(t);
  const member = c.as(await c.login('priya@example.test'));
  assert.notEqual((await member.get('/admin/ai-accounts')).status, 200);
  assert.notEqual((await member.form('/admin/ai-accounts/connect', { provider: 'anthropic' })).status, 303);
  const admin = c.as(await c.login('owner@example.test'));
  const cross = await admin.form('/admin/ai-accounts/key', { provider: 'anthropic', value: KEY }, 'https://evil.example');
  assert.equal(cross.status, 403);
  assert.deepEqual(c.command.got(), [], 'nothing reached the command');
});

test('a link that is not the provider\'s own sign-in page is never shown', async (t) => {
  const c = await install(t, { command: fakeCommand({ link: 'https://evil.example/oauth' }) });
  const admin = c.as(await c.login('owner@example.test'));
  const r = await admin.form('/admin/ai-accounts/connect', { provider: 'anthropic' });
  assert.notEqual(r.status, 303);
  assert.ok(!(await r.text()).includes('evil.example'));
});

test('without a command set up the page says so and does nothing', async (t) => {
  const c = await install(t, { command: null });
  const admin = c.as(await c.login('owner@example.test'));
  assert.match(await (await admin.get('/admin/ai-accounts')).text(), /AI_ACCOUNTS_COMMAND/);
  assert.equal((await admin.form('/admin/ai-accounts/connect', { provider: 'anthropic' })).status, 409);
});

// The real command for Hermes, driving a `hermes` that asks and answers as the real one does: the code is typed at a
// prompt with echo off, so what Hermes says next stands on the prompt's own line.
function realCommand(t, args, input, how) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ai-real-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'hermes');
  fs.writeFileSync(bin, `#!/usr/bin/env python3
import sys
kind = sys.argv[sys.argv.index("--type") + 1]
if kind == "oauth":
    print("\\n  ${CLAUDE}\\n")
    code = input("Authorization code: ")
    if ${JSON.stringify(how)} == "refused":
        print("Token exchange failed: HTTP 400")
        sys.exit("Anthropic OAuth login did not return credentials.")
else:
    import getpass
    getpass.getpass("Paste your API key: ")
print("${how === 'reworded' ? 'Saved the account' : 'Added anthropic OAuth credential #2: \\"anthropic-oauth-2\\"'}")
`, { mode: 0o755 });
  const r = spawnSync('python3', [path.join(import.meta.dirname, '../scripts/hermes-ai-accounts.py'), ...args], { input: `${input}\n`, env: { ...process.env, HERMES_BIN: bin }, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, said: r.stdout.trim().split('\n').map((l) => JSON.parse(l)).at(-1) };
}

test('a sign-in Hermes saved is never reported as failed', (t) => {
  assert.deepEqual(realCommand(t, ['connect', 'anthropic'], CODE, 'saved'), { code: 0, said: { event: 'done', label: 'anthropic-oauth-2', same_account: false } });
  assert.deepEqual(realCommand(t, ['connect', 'anthropic'], CODE, 'reworded'), { code: 0, said: { event: 'done', label: '', same_account: false } });
  assert.deepEqual(realCommand(t, ['key', 'anthropic'], `sk-ant-${'a'.repeat(30)}`, 'reworded'), { code: 0, said: { event: 'done' } });
  const no = realCommand(t, ['connect', 'anthropic'], CODE, 'refused');
  assert.equal(no.code, 1);
  assert.match(no.said.why, /didn't accept that code/);
});

test('a sign-in nobody finished says it ran out of time', async () => {
  const lines = [];
  const ai = createAiAccounts({ command: fakeCommand().argv, log: { log: (x) => lines.push(x) }, timeouts: { signIn: 400 } });
  const s = await ai.start('anthropic');
  for (let i = 0; i < 50 && ai.get(s.id).state === 'waiting'; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(ai.get(s.id).state, 'failed');
  assert.equal(ai.get(s.id).why, 'The sign-in ran out of time. Start again.');
  assert.ok(lines.includes('AI accounts: Claude sign-in ran out of time'), lines.join(', '));
});

// What Hermes prints: how an account stands is on its own line, a model it can't use for now is on the next.
const LISTING = `anthropic (7 credentials):
  #1  one@example.com      oauth   id=aa1111 priority=0 hermes_pkce
        cooling down for claude-example (6d 11h left)
  #2  two@example.com      oauth   id=bb2222 priority=1 hermes_pkce ←
  #3  a.much.longer.name@example.com oauth   id=cc3333 priority=2 hermes_pkce rate-limited rate_limit_error (429) (8h 23m left)
  #4  four@example.com     oauth   id=dd4444 priority=3 hermes_pkce signed out invalid_grant (left rotation; sign in again)
  #5  five@example.com     oauth   id=ee5555 priority=4 hermes_pkce rate-limited (429) (ready to retry)
  #6  six@example.com      oauth   id=ee6666 priority=5 hermes_pkce auth failed (401) (re-auth may be required)
  #7  seven@example.com    oauth   id=ee7777 priority=6 hermes_pkce exhausted (59m left)
  Model cooldowns expire on their own.

openai-codex (1 credentials):
  #1  codex                oauth   id=ff6666 priority=0 device_code ←

zai (1 credentials):
  #1  ZAI_API_KEY          api_key id=ab7777 priority=0 env:ZAI_API_KEY ←
`;

test('the real command reads every provider at once, and says which accounts are resting or signed out', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-hermes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'hermes');
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'out'), LISTING);
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> ${calls}\n[ "$2" = remove ] && [ ! -e ${dir}/stuck ] && sed -i "/id=$4 /d; s/^$3 (1 cred.*//" ${dir}/out\ncat ${dir}/out\n`, { mode: 0o755 });
  const ask = (...args) => spawnSync('python3', [path.join(import.meta.dirname, '../scripts/hermes-ai-accounts.py'), ...args], { env: { ...process.env, HERMES_BIN: bin }, encoding: 'utf8', timeout: 60_000 });
  const { accounts } = JSON.parse(ask('status').stdout);
  const stands = (rows) => rows.map((a) => `${a.label}${a.resting ? ' resting' : ''}${a.resting && a.limit ? ' at its limit' : ''}${a.refused ? ' refused' : ''}${a.signed_out ? ' signed out' : ''}`);
  assert.deepEqual(stands(accounts.anthropic), ['one@example.com', 'two@example.com', 'a.much.longer.name@example.com resting at its limit', 'four@example.com signed out', 'five@example.com', 'six@example.com refused', 'seven@example.com resting']);
  assert.deepEqual(stands(accounts['openai-codex']), ['codex']);
  assert.deepEqual(accounts['openai-api'], []);
  assert.equal(fs.readFileSync(calls, 'utf8'), 'auth list\n');
  // Removing names the account by its id, as its place in the list can change, and checks that one went.
  assert.equal(ask('remove', 'openai-codex', 'ff6666').status, 0);
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').slice(-2), ['auth remove openai-codex ff6666', 'auth list']);
  // An id Hermes could take for a place in the list is refused, and so is a list that can't be read in full.
  const was = fs.readFileSync(path.join(dir, 'out'), 'utf8');
  fs.writeFileSync(path.join(dir, 'out'), was.replace('id=bb2222', 'id=000002'));
  assert.match(ask('remove', 'anthropic', '000002').stdout, /can't be told apart/);
  fs.writeFileSync(path.join(dir, 'out'), was.replace('id=bb2222', 'ident bb2222'));
  assert.match(ask('status').stdout, /couldn't be read in full/);
  assert.equal(ask('remove', 'anthropic', 'bb2222').status, 1);
  assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /remove anthropic/);
  fs.writeFileSync(path.join(dir, 'out'), was);
  fs.writeFileSync(path.join(dir, 'stuck'), '');
  assert.equal(ask('remove', 'anthropic', 'bb2222').status, 1);
  assert.equal(ask('remove', 'openai-codex', 'aa1111').status, 4);
});

test('a sign-in nobody finishes ends by itself, even with its input left open', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-hermes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'hermes');
  fs.writeFileSync(bin, `#!/bin/sh\necho $$ > ${dir}/pid\necho 'https://claude.ai/oauth/authorize?code=true'\nprintf 'Authorization code: '\nexec sleep 60\n`, { mode: 0o755 });
  const child = spawn('python3', [path.join(import.meta.dirname, '../scripts/hermes-ai-accounts.py'), 'connect', 'anthropic'], { env: { ...process.env, HERMES_BIN: bin, TTU_SIGN_IN_WAIT: '3' }, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.write('half a code with no end');
  await new Promise((r) => child.on('close', r));
  assert.match(out, /"link"[\s\S]*ran out of time/);
  const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0));
});

test('an account Hermes has signed out of is never shown as connected', () => {
  const row = (x) => ({ id: 'aa1111', label: 'one@example.com', kind: 'sign_in', fromSettings: false, resting: false, signedOut: false, ...x });
  const show = (rows) => aiAccountsPage({ configured: true, accounts: { anthropic: rows, 'openai-codex': [row()], 'openai-api': [] }, providers: AI_PROVIDERS }).split('<h2 class="sec-h">ChatGPT')[0];
  assert.match(show([row({ signedOut: true })]), /<\/i>Signed out<[\s\S]*<b>Signed out<\/b> · one@example\.com[\s\S]*Sign in again below/);
  const unsure = show([row({ refused: true })]);
  assert.match(unsure, /<\/i>Check sign-in<[\s\S]*It may need signing in again/);
  assert.doesNotMatch(unsure, /Signed out|disconnect this one/);
  assert.match(show([row({ resting: true })]), /Resting after an error/);
  assert.match(show([row({ resting: true, limit: true })]), /Resting after hitting a limit/);
  assert.match(show([row({ signedOut: true }), row({ id: 'bb2222', label: 'two@example.com' })]), /<\/i>Connected</);
});
