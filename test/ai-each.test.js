import { spawn } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createAiAccounts } from '../src/aiaccounts.js';
import { createAiPeople, labelFor, noteTurn, sameTurn } from '../src/aipeople.js';
import { listPeople, removePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// Each person's own Claude and ChatGPT in the agent's one pool (src/aipeople.js, scripts/hermes-team-guard).
const PW = 'correct horse battery staple';
const CODE = 'AbCdEfGhIjKlMnOp1234#StAtEsTaTe5678';

// Speaks as scripts/hermes-ai-accounts.py does, the name each sign-in is saved under included.
function pool(start = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-aip-'));
  const state = path.join(dir, 's.json');
  const write = (a) => fs.writeFileSync(state, JSON.stringify(a));
  const read = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  write({ anthropic: [], 'openai-codex': [], 'openai-api': [], ...start });
  const script = path.join(dir, 'ai.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [cmd, p, x] = process.argv.slice(2); const f = ${JSON.stringify(state)};
const say = (o) => console.log(JSON.stringify(o)); const acc = () => JSON.parse(fs.readFileSync(f, 'utf8'));
const add = () => { const a = acc(); const id = 'n' + Math.random().toString(36).slice(2, 8); a[p].push({ id, label: x, kind: 'sign_in' }); fs.writeFileSync(f, JSON.stringify(a)); say({ event: 'done', label: x, id }); };
if (cmd === 'status') say({ event: 'status', accounts: acc() });
else if (cmd === 'remove') { if (fs.existsSync(f + '.stuck')) { say({ event: 'failed', why: 'busy' }); process.exit(1); } const a = acc(); a[p] = a[p].filter((y) => y.id !== x); fs.writeFileSync(f, JSON.stringify(a)); say({ event: 'done' }); }
else if (p === 'anthropic') { say({ event: 'link', url: 'https://claude.ai/oauth/authorize?code=true&state=' + x, needs_code: true }); process.stdin.once('data', () => { add(); process.exit(0); }); }
else { say({ event: 'link', url: 'https://auth.openai.com/codex/device', code: 'G5LM-XV25A', needs_code: false }); setTimeout(add, 300); }
`);
  return { argv: [process.execPath, script], read, write, stuck: (on) => (on ? fs.writeFileSync(`${state}.stuck`, '') : fs.rmSync(`${state}.stuck`)) };
}

async function install(t, { aiEach = true, start } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'olive@example.test', PW);
  await addPerson(ctx.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const command = pool(start);
  const aiAccounts = createAiAccounts({ command: command.argv, log: quiet });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: 'mcp' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp', aiAccounts, aiEach, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    for (const p of listPeople(ctx.db)) aiAccounts.cancelOf(p.id); // one left open would hold this file for its 15 minutes
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const out = async (x) => ({ status: x.status, text: await x.text(), at: x.headers.get('location') });
    return {
      get: async (p) => out(await fetch(base + p, { redirect: 'manual', headers: { cookie } })),
      post: async (p, body = {}) => out(await fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) })),
    };
  };
  const id = (name) => listPeople(ctx.db).find((p) => p.email.startsWith(name)).id;
  const may = (body) => fetch(`${base}/api/agent/may`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp' }, body: JSON.stringify(body) }).then((r) => r.json());
  return { ...ctx, command, login, id, may, base };
}
const signIn = async (who, provider = 'anthropic') => {
  const s = new URL((await who.post('/connections/ai/connect', { provider })).at, 'http://x').searchParams.get('signin');
  if (provider === 'anthropic') await who.post(`/connections/ai/signin/${s}/code`, { code: CODE });
  return s;
};
const OLIVES = { anthropic: [{ id: 'olive1', label: 'anthropic-oauth-1', kind: 'sign_in' }] };

test('each person signs in to their own, sees only their own, and can disconnect only their own; an owner sees whose each is', async (t) => {
  const c = await install(t, { start: OLIVES });
  const [olive, sam, priya] = [await c.login('olive@example.test'), await c.login('sam@example.test'), await c.login('priya@example.test')];
  let page = (await sam.get('/connections')).text;
  assert.match(page, /Your AI accounts/);
  assert.equal((page.match(/Not connected/g) || []).length, 2, 'the owner’s account is not shown to Sam');
  await signIn(sam);
  page = (await sam.get('/connections')).text;
  assert.match(page, /Signed in/);
  const sams = c.command.read().anthropic.find((a) => a.label === 'Sam');
  assert.ok(sams, 'the agent’s own store has it under his name');
  page = (await priya.get('/connections')).text;
  assert.ok(!page.includes(sams.id) && !/Signed in/.test(page), 'Priya sees nothing of it');
  for (const id of [sams.id, 'olive1']) assert.equal((await priya.post('/connections/ai/remove', { provider: 'anthropic', id })).status, 404);
  assert.equal(c.command.read().anthropic.length, 2, 'and can take neither out');
  assert.notEqual((await priya.get('/admin/ai-accounts')).status, 200);
  page = (await olive.get('/admin/ai-accounts')).text;
  assert.match(page, /<b>olive[^<]*<\/b> · Signed in/i);
  assert.match(page, /<b>Sam<\/b> · Signed in/);
  await sam.post('/connections/ai/remove', { provider: 'anthropic', id: sams.id });
  assert.deepEqual(c.command.read().anthropic.map((a) => a.id), ['olive1']);
});

test('two people signing in at once each have a sign-in of their own, and nobody can use or read another’s', async (t) => {
  const c = await install(t);
  const [sam, priya] = [await c.login('sam@example.test'), await c.login('priya@example.test')];
  const ids = (await Promise.all([sam, priya].map((w) => w.post('/connections/ai/connect', { provider: 'anthropic' })))).map((r) => new URL(r.at, 'http://x').searchParams.get('signin'));
  assert.notEqual(ids[0], ids[1]);
  assert.ok(!(await priya.get(`/connections?signin=${ids[0]}`)).text.includes('claude.ai/oauth'), 'Sam’s link is never shown to Priya');
  assert.equal((await priya.get(`/connections/ai/signin/${ids[0]}`)).status, 404);
  assert.equal((await priya.post(`/connections/ai/signin/${ids[0]}/code`, { code: CODE })).status, 410);
  await priya.post(`/connections/ai/signin/${ids[0]}/cancel`);
  await sam.post(`/connections/ai/signin/${ids[0]}/code`, { code: CODE });
  assert.match((await sam.get('/connections')).text, /Signed in/, 'and Priya could not cancel it');
});

test('a turn is for the person whose words it carries; an account nobody is recorded for is the owner’s', async (t) => {
  const c = await install(t, { start: OLIVES });
  await signIn(await c.login('sam@example.test'));
  const sams = c.command.read().anthropic.find((a) => a.label === 'Sam').id;
  noteTurn('s-sam', c.id('sam'));
  noteTurn('s-olive', c.id('olive'));
  noteTurn('s-nobody', 0);
  sameTurn('label-1', 's-sam');
  const of = async (session) => (await c.may({ session, ai: true })).accounts;
  assert.deepEqual(await of('s-sam'), { mine: [sams], others: [], unclaimed: false, last: [] });
  assert.deepEqual((await of('label-1')).mine, [sams], 'wording the steps of his work is his too');
  assert.deepEqual(await of('s-olive'), { mine: [], others: [sams], unclaimed: true, last: [] });
  assert.deepEqual(await of('s-nobody'), { mine: [], others: [sams], unclaimed: false, last: [] });
  assert.deepEqual(await of('s-never-heard-of'), { mine: [], others: [sams], unclaimed: false, last: [] });
  const wrong = await fetch(`${c.base}/api/agent/may`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer no' }, body: '{"ai":true}' });
  assert.equal(wrong.status, 401);
});

test('a message from a colleague on somebody’s task runs on the colleague’s account, and the next one on theirs', async (t) => {
  const c = await install(t);
  const sam = c.id('sam');
  const priya = c.id('priya');
  const order = (who) => { noteTurn('shared', who); return c.may({ session: 'shared', ai: true }); };
  await signIn(await c.login('sam@example.test'));
  await signIn(await c.login('priya@example.test'));
  const of = (name) => c.command.read().anthropic.find((a) => a.label === name).id;
  assert.deepEqual((await order(sam)).accounts.mine, [of('Sam')]);
  assert.deepEqual((await order(priya)).accounts.mine, [of('Priya')]);
  assert.deepEqual((await order(sam)).accounts.mine, [of('Sam')]);
});

test('somebody who leaves takes their accounts out of the pool, and it is tried again until they are', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'olive@example.test', PW);
  await addPerson(ctx.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const sam = listPeople(ctx.db).find((p) => p.label === 'Sam').id;
  const command = pool({ anthropic: [{ id: 'sc1', label: 'Sam', kind: 'sign_in' }, ...OLIVES.anthropic] });
  const told = [];
  const people = createAiPeople({ db: ctx.db, accounts: createAiAccounts({ command: command.argv, log: quiet }), log: quiet, tell: (...a) => told.push(a) });
  people.record('anthropic', 'sc1', sam);
  command.write({ ...command.read(), anthropic: [{ id: 'sc1', label: 'Sam', kind: 'sign_in', signed_out: true }, ...OLIVES.anthropic] });
  await people.look();
  await people.look();
  assert.deepEqual(told, [[sam, 'Claude']], 'told once that it was signed out');
  const whole = command.read();
  command.write({ anthropic: [], 'openai-codex': [], 'openai-api': [] });
  await people.mine(sam);
  await people.look();
  command.write(whole);
  assert.equal(people.ownerOf('anthropic', 'sc1'), sam, 'one empty reading never hands his account to the owner');
  command.stuck(true);
  removePerson(ctx.db, sam);
  await people.leaves(sam);
  noteTurn('s', 0);
  assert.deepEqual(people.order('s').last, ['sc1'], 'used last while it is still there');
  command.stuck(false);
  await people.look();
  assert.deepEqual(command.read().anthropic.map((a) => a.id), ['olive1']);
});

test('off: staff see nothing of AI accounts and the agent’s own order stands', async (t) => {
  const c = await install(t, { aiEach: false, start: OLIVES });
  const sam = await c.login('sam@example.test');
  assert.ok(!(await sam.get('/connections')).text.includes('Your AI accounts'));
  assert.equal((await sam.post('/connections/ai/connect', { provider: 'anthropic' })).status, 404);
  assert.equal((await c.may({ session: 's', ai: true })).accounts, null);
});

test('a name the agent’s store can take, whatever the person is called', () => {
  assert.equal(labelFor({ id: 3, label: 'Zoë O’Hara-Smith' }), 'Zoe-O-Hara-Smith');
  assert.equal(labelFor({ id: 3, label: '李' }), 'person-3');
  for (const label of ['a'.repeat(90), 'abcdefghijklmnopqrstuvw xyz', '12']) assert.match(labelFor({ id: 3, label }), /^[A-Za-z][A-Za-z0-9-]{0,30}[A-Za-z0-9]$/);
});

const PY = `
import contextvars, importlib.util, json, os, sys, threading, types
def mod(n, **k):
    m = types.ModuleType(n); m.__dict__.update(k); sys.modules[n] = m; return m
mod('hermes_cli'); mod('hermes_cli.config', load_config_readonly=lambda: {'mcp_servers': {'techteamup': {'url': sys.argv[2]}}}, get_env_value=lambda k: 'key')
class Pool:
    provider = 'anthropic'
    def _strategy_pick(self, available): return available[0]
class Api:
    def _create_agent(self, session_id=None): return pick()
mod('agent'); mod('agent.credential_pool_selection', CredentialPoolSelectionMixin=Pool)
mod('gateway'); mod('gateway.platforms'); mod('gateway.platforms.api_server', APIServerAdapter=Api)
chat, ses = contextvars.ContextVar('c', default=object()), contextvars.ContextVar('s', default=object())
mod('gateway.session_context', _SESSION_CHAT_ID=chat, _SESSION_ID=ses)
E = lambda i: types.SimpleNamespace(id=i)
rows = [E('olive'), E('sam'), E('priya'), E('gone')]
def pick(r=None): return Pool()._strategy_pick(r or rows).id
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
assert g._own_account_first() == ''
out = {'making': Api()._create_agent(session_id='sam'), 'none': pick()}
chat.set('sam'); ses.set('shortened')
out['turn'] = pick(); out['out'] = pick([E('gone'), E('olive'), E('priya')])
chat.set('owner'); out['owner'] = pick([E('sam'), E('olive')])
chat.set('nobody'); out['soonest'] = pick()
chat.set('off'); out['off'] = pick()
chat.set('broken'); out['broken'] = pick()
Pool._strategy_pick = None; out['changed'] = g._own_account_first()
print(json.dumps(out))
`;
test('the agent takes the person’s own account first, then the one that resets soonest, and its own order when TechTeamUp has nothing to say', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-aih-'));
  fs.mkdirSync(path.join(home, 'state'));
  const at = Date.now() / 1000;
  fs.writeFileSync(path.join(home, 'state', 'ttu-ai-usage.json'), JSON.stringify({ resets: { olive: at + 9000, priya: at + 500, sam: at + 7000, gone: at + 10 } }));
  const last = ['gone'];
  const says = { '': { mine: [], others: ['sam', 'priya', 'gone'], unclaimed: false, last }, sam: { mine: ['sam'], others: ['priya', 'gone'], unclaimed: false, last }, owner: { mine: [], others: ['sam', 'priya', 'gone'], unclaimed: true, last }, nobody: { mine: [], others: ['sam', 'priya', 'gone'], unclaimed: false, last }, off: null };
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      const accounts = says[JSON.parse(b).session];
      if (accounts === undefined) return res.destroy();
      res.end(JSON.stringify({ ok: true, accounts }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  const guard = fileURLToPath(new URL('../scripts/hermes-team-guard/__init__.py', import.meta.url));
  const out = await new Promise((resolve) => {
    const p = spawn('python3', ['-c', PY, guard, `http://127.0.0.1:${s.address().port}/mcp`], { env: { PATH: process.env.PATH, HERMES_HOME: home, TECHTEAMUP_MCP_TOKEN: 'key', PYTHONDONTWRITEBYTECODE: '1' } });
    let o = '';
    let e = '';
    p.stdout.on('data', (d) => (o += d));
    p.stderr.on('data', (d) => (e += d));
    p.on('close', () => resolve(o || e));
  });
  assert.deepEqual(JSON.parse(out), { making: 'sam', none: 'priya', turn: 'sam', out: 'priya', owner: 'olive', soonest: 'priya', off: 'olive', broken: 'olive', changed: 'the place Hermes picks an account' });
});
