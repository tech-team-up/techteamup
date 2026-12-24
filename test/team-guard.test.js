import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('../scripts/hermes-team-guard/__init__.py', import.meta.url));
// The guard run on its own, with Hermes' two modules it uses stood in for.
const PY = `
import sys, types, json, importlib.util, os
url = sys.argv[2]
cfg = types.ModuleType('hermes_cli.config'); cfg.load_config_readonly = lambda: {'mcp_servers': {'techteamup': {'url': url}, 'xero': {}}}; cfg.get_env_value = lambda k: 'key'
sys.modules['hermes_cli'] = types.ModuleType('hermes_cli'); sys.modules['hermes_cli.config'] = cfg
import threading; store = types.SimpleNamespace(lock=threading.Lock(), tool_server_names={'mcp__xero__bills': 'xero', 'mcp__techteamup__task_get': 'techteamup'})
for n in ('tools', 'tools.mcp', 'tools.mcp.manager'): sys.modules[n] = types.ModuleType(n)
sys.modules['tools.mcp.manager']._store = store; sys.modules['tools.mcp'].manager = sys.modules['tools.mcp.manager']
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
g._on_subagent_start(parent_session_id='fin', child_session_id='helper'); g._on_subagent_start(parent_session_id='helper', child_session_id='deep')
out = {k: g._on_pre_tool_call(tool_name=t, args={}, session_id=sid) is None for k, t, sid in [
  ('fin', 'mcp__xero__bills', 'fin'), ('helper', 'mcp__xero__bills', 'deep'), ('ops', 'mcp__xero__bills', 'ops'), ('unknown', 'mcp__other__x', 'fin'), ('connector', 'connectors__gmail__send', 'fin'),
  ('own', 'mcp__techteamup__task_get', 'ops'), ('web', 'web_extract', 'ops'), ('web fin', 'web_extract', 'fin'), ('history', 'session_search', 'fin'), ('notes', 'memory', 'fin'), ('skills', 'skill_manage', 'fin'), ('plain', 'read_file', 'ops')]}
store.tool_server_names['mcp__web_browser__browser_click'] = 'web-browser'
may, g._may = g._may, lambda s, n: None
use = lambda sid: g._on_pre_tool_call(tool_name='mcp__web_browser__browser_click', args={}, session_id=sid) is None
turns = [use('fin'), use('deep'), use('ops'), use('fin')]; g._browser['at'] -= 91
out['one at a time'] = turns == [True, True, False, True] and use('ops') and not use('fin')
g._may = may
out['browser on'] = g._on_pre_tool_call(tool_name='browser_exec', args={}, session_id='fin') is None
cfg.load_config_readonly = lambda: {'mcp_servers': {'techteamup': {'url': url}}, 'agent': {'disabled_toolsets': ['browser']}}
out['browser off'] = g._on_pre_tool_call(tool_name='browser_exec', args={}, session_id='fin') is None
print(json.dumps(out))
`;
const run = (url) => new Promise((resolve) => {
  const p = spawn('python3', ['-c', PY, GUARD, url], { env: { PATH: process.env.PATH, TECHTEAMUP_MCP_TOKEN: 'key', PYTHONDONTWRITEBYTECODE: '1' } });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (out += d));
  p.on('close', () => resolve(JSON.parse(out)));
});

test('the Hermes team guard: only a clear yes from TechTeamUp lets an account be used', async (t) => {
  const asked = [];
  let answer = (b) => JSON.stringify({ ok: b.name === 'xero' ? b.session === 'fin' : b.session === 'fin' && b.name === 'web' });
  const s = await new Promise((r) => {
    const x = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d)).on('end', () => {
        asked.push([req.url, req.headers.authorization]);
        res.end(answer(JSON.parse(b)));
      });
    }).listen(0, '127.0.0.1', () => r(x));
  });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.address().port}/mcp`;
  assert.deepEqual(await run(url), { fin: true, helper: true, ops: false, unknown: false, connector: false, own: true, web: false, 'web fin': true, history: false, notes: false, skills: false, plain: true, 'one at a time': true, 'browser on': true, 'browser off': false });
  assert.deepEqual(asked[0], ['/api/agent/may', 'Bearer key']);
  const shut = { fin: false, helper: false, ops: false, unknown: false, connector: false, own: true, web: false, 'web fin': false, history: false, notes: false, skills: false, plain: true, 'one at a time': true, 'browser on': false, 'browser off': false };
  for (const odd of ['', 'not json', '{"ok":"yes"}', '{"ok":1}', '[]']) {
    answer = () => odd;
    assert.deepEqual(await run(url), shut, `answer ${odd}`);
  }
  assert.deepEqual(await run('http://127.0.0.1:1/mcp'), shut, 'no answer');
});

// Memory: the guard against a stand-in app and a stand-in Honcho on the same server.
const MEM = `
import sys, types, json, importlib.util, os, tempfile
url, home = sys.argv[2], tempfile.mkdtemp()
os.environ['HERMES_HOME'] = home
json.dump({'hosts': {'hermes': {'baseUrl': url[:-4] + '/honcho', 'workspace': 'w', 'apiKey': 'hk'}}}, open(home + '/honcho.json', 'w'))
cfg = types.ModuleType('hermes_cli.config'); cfg.load_config_readonly = lambda: {'memory': {'provider': 'honcho'}, 'mcp_servers': {'techteamup': {'url': url}}}; cfg.get_env_value = lambda k: 'key'
sys.modules['hermes_cli'] = types.ModuleType('hermes_cli'); sys.modules['hermes_cli.config'] = cfg
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
g._on_pre_llm_call(session_id='s 1')
if len(sys.argv) > 3:
  print(json.dumps([(g._on_pre_tool_call(tool_name=n, args=a, session_id='s 1') or {}).get('action') for n, a in json.loads(sys.argv[3])]))
else:
  print(json.dumps([g._on_pre_tool_call(tool_name='honcho_chat', args={'query': 'q', 'scope': 'machine'}, session_id='s 1'), g._on_pre_tool_call(tool_name='honcho_search', args={}, session_id='s 1')]))
`;
test('the Hermes team guard: memory is recalled only from the places this work may use, after what must go has gone', async (t) => {
  let memory = { on: true, keep: 'team-1', read: ['team-1', 'team-2'], forget: ['old'], file: [{ session: 'past', keep: 'team-2' }] };
  let refuse = '';
  const seen = [];
  const s = await new Promise((r) => {
    const x = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d)).on('end', () => {
        const body = b ? JSON.parse(b) : null;
        seen.push(`${req.method} ${req.url} ${b}`);
        if (refuse && `${req.method} ${req.url}`.includes(refuse)) res.statusCode = 500;
        if (body?.forgotten) memory = { ...memory, forget: [] };
        if (body?.filed) memory = { ...memory, file: [] };
        res.end(JSON.stringify(req.url === '/api/agent/may' ? { ok: true, memory } : {}));
      });
    }).listen(0, '127.0.0.1', () => r(x));
  });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.address().port}/mcp`;
  const go = (calls) => new Promise((resolve) => {
    const p = spawn('python3', ['-c', MEM, GUARD, url, ...(calls ? [JSON.stringify(calls)] : [])], { env: { PATH: process.env.PATH, TECHTEAMUP_MCP_TOKEN: 'key', PYTHONDONTWRITEBYTECODE: '1' } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', () => resolve(JSON.parse(out)));
  });
  const [chat, search] = await go();
  assert.deepEqual(chat, { action: 'modify', args: { workspace: true, scope: ['team-1', 'team-2'] } });
  assert.equal(search, null);
  const at = (x) => seen.findIndex((l) => l.includes(x));
  assert.ok(at('DELETE /honcho/v3/workspaces/w/sessions/old') >= 0 && at('DELETE') < at('POST /honcho'), 'forgotten first');
  assert.ok(at('{"id": "s-1", "scopes": ["team-1"]}') >= 0 && at('{"id": "past", "scopes": ["team-2"]}') >= 0);
  // What must be forgotten can't be: nothing is recalled at all.
  memory = { ...memory, forget: ['old'] };
  refuse = 'DELETE';
  assert.deepEqual((await go()).map((x) => x.action), ['block', 'block']);
  refuse = '/api/agent/may';
  assert.deepEqual((await go()).map((x) => x.action), ['block', 'block'], 'no answer from the app');
  refuse = '';
  memory = { on: false, forget: [] };
  assert.deepEqual(await go(), [null, null], 'no workspace access: the agent\'s memory as it set it up');
  memory = { on: false, apart: true, forget: [] };
  assert.deepEqual((await go()).map((x) => x && x.action), ['block', null], 'sharing off: nobody asks everyone\'s memory at once');
  // A memory the agent names: another workspace's, a colleague's, or its own, which holds what it said to everyone.
  const named = ['honcho_search', 'honcho_profile', 'honcho_context', 'honcho_conclude', 'honcho_chat', 'honcho_reasoning'].flatMap((n) => ['team-9', 'api:2'].map((peer) => [n, { query: 'q', peer }]));
  named.push(['honcho_search', { query: 'q', peer: 'ai' }], ['honcho_profile', { peer: 'ai' }], ['honcho_profile', { peer: 'ai', card: ['x'] }], ['honcho_chat', { query: 'q', target: 'team-9' }], ['honcho_search', { query: 'q', peers: ['user', 'team-9'] }]);
  const own = [['honcho_search', { query: 'q', peer: 'user' }], ['honcho_search', { query: 'q', peer: null }], ['honcho_profile', {}]];
  for (const m of [memory, { on: true, keep: 'team-1', read: ['team-1', 'team-2'], forget: [], file: [] }]) {
    memory = m;
    assert.deepEqual(await go(named), named.map(([n]) => (m.on && n === 'honcho_chat' ? 'modify' : 'block')), 'another memory by name (honcho_chat is held to its places instead)');
    assert.deepEqual(await go(own), own.map(() => null), "this work's own memory");
  }
  memory = { on: false, forget: [] };
  assert.deepEqual(await go(named), named.map(() => null), 'no workspace access: as the agent set it up');
});
