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
