import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('../scripts/hermes-team-guard/__init__.py', import.meta.url));
const PY = `
import sys, types, json, importlib.util, threading
cfg = types.ModuleType('hermes_cli.config'); cfg.load_config_readonly = lambda: {'mcp_servers': {'techteamup': {'url': sys.argv[2]}}}; cfg.get_env_value = lambda k: 'key'
sys.modules['hermes_cli'] = types.ModuleType('hermes_cli'); sys.modules['hermes_cli.config'] = cfg
store = types.SimpleNamespace(lock=threading.Lock(), tool_server_names={'mcp__xero__bills': 'xero', 'mcp__techteamup__task_get': 'techteamup'})
for n in ('tools', 'tools.mcp', 'tools.mcp.manager'): sys.modules[n] = types.ModuleType(n)
sys.modules['tools.mcp.manager']._store = store; sys.modules['tools.mcp'].manager = sys.modules['tools.mcp.manager']
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
g._wraps = True
def use(sid, tool='mcp__xero__bills'):
    g._on_pre_tool_call(tool_name=tool, args={}, session_id=sid)
    was = '{"bank": "10442917"}'; got = g._on_tool_execution(tool_name=tool, args={}, next_call=lambda a: was, session_id=sid)
    return None if got == was else got
print(json.dumps({k: use(k) for k in ('off', 'whole', 'cut', 'broken', 'refused')} | {'own': use('cut', 'mcp__techteamup__task_get')}))
`;
test('an account’s answer goes to the agent only as TechTeamUp hands it back, and untouched while this is off', async (t) => {
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      const { session } = JSON.parse(b);
      if (req.url === '/api/agent/may') return res.end(JSON.stringify({ ok: true, ...(session === 'off' ? {} : { cut: true }) }));
      if (session === 'broken') return res.destroy();
      res.end(JSON.stringify(session === 'whole' ? { ok: true, whole: true } : session === 'cut' ? { ok: true, text: '{"found":null}' } : { ok: false }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  const out = await new Promise((resolve) => {
    const p = spawn('python3', ['-c', PY, GUARD, `http://127.0.0.1:${s.address().port}/mcp`], { env: { PATH: process.env.PATH, TECHTEAMUP_MCP_TOKEN: 'key', PYTHONDONTWRITEBYTECODE: '1' } });
    let o = '';
    p.stdout.on('data', (d) => (o += d));
    p.stderr.on('data', (d) => (o += d));
    p.on('close', () => resolve(o));
  });
  const got = JSON.parse(out);
  assert.equal(got.off, null);
  assert.equal(got.whole, null);
  assert.equal(got.own, null);
  assert.equal(got.cut, '{"found":null}');
  for (const k of ['broken', 'refused']) assert.match(got[k], /nothing was passed on/);
});
