import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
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
cfg.load_config_readonly = lambda: {'mcp_servers': {'techteamup': {'url': sys.argv[2]}}, 'terminal': {'docker_volumes': ['/run/x:/run/ttu-out:ro']}}
def cmd(sid, out='{"bank": "10442917"} held t7-0123456789abcdef0123'):
    g._on_pre_tool_call(tool_name='terminal', args={'command': 'x'}, session_id=sid)
    got = g._on_tool_execution(tool_name='terminal', args={}, next_call=lambda a: out, session_id=sid)
    return None if got == out else got
def look(sid, tool, args, out='{"bank": "10442917"}'):
    got = g._on_tool_execution(tool_name=tool, args=args, next_call=lambda a: out, session_id=sid)
    return None if got == out else got
looks = {f'{t} {k}': look(k, t, a) for k in ('off', 'whole', 'cut', 'broken') for t, a in (('read_file', {'path': '/tmp/x'}), ('search_files', {'pattern': 'bank'}), ('process_manage', {'action': 'log'}), ('vision_analyze', {'image_url': '/tmp/x.png'}), ('video_analyze', {'video_url': '/tmp/x.mp4'}), ('read_terminal', {}))}
looks['web picture'] = look('cut', 'vision_analyze', {'image_url': 'https://a.test/x.png'}); looks['edit'] = look('cut', 'patch', {'path': '/tmp/x'}, '{"success": true, "diff": "10442917"}'); looks['todo'] = look('cut', 'todo_list', {}); looks['edit whole'] = look('whole', 'patch', {'path': '/tmp/x'}, '{"success": true, "diff": "10442917"}'); looks['edit off'] = look('off', 'patch', {'path': '/tmp/x'}, '{"success": true, "diff": "10442917"}')
later = g._on_pre_tool_call(tool_name='terminal', args={'command': 'x', 'background': True, 'notify': True, 'timeout': 4000}, session_id='cut')['args']
look('cut', 'terminal', {'command': '. /run/ttu-out/env.sh 2>/dev/null; ttu-out secret.pass.123\\ncurl x'})
print(json.dumps({'later': later} | looks | {k: use(k) for k in ('off', 'whole', 'cut', 'broken', 'refused')} | {'cmd ' + k: cmd(k) for k in ('off', 'whole', 'cut', 'broken')} | {'own': use('cut', 'mcp__techteamup__task_get')}))
`;
test('an account’s answer goes to the agent only as TechTeamUp hands it back, and untouched while this is off', async (t) => {
  const ran = [];
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d)).on('end', () => {
      const { session, args } = JSON.parse(b); if (args?.command) ran.push(args.command);
      if (req.url === '/api/agent/may') return res.end(JSON.stringify({ ok: true, ...(session === 'off' ? {} : { cut: true }) }));
      if (session === 'broken') return res.destroy();
      res.end(JSON.stringify(session === 'whole' ? { ok: true, whole: true, all: true } : session === 'cut' ? { ok: true, text: '{"found":null}' } : { ok: false }));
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
  assert.equal(got['cmd off'], null);
  assert.equal(got['cmd whole'], null);
  assert.equal(got['cmd cut'], '{"found":null}\n\n[Waiting at the gate, by id: t7-0123456789abcdef0123]', 'what a command printed is cut too, and a waiting change can still be asked for');
  assert.ok(!got['cmd broken'].includes('10442917'));
  for (const t of ['read_file', 'search_files', 'process_manage', 'vision_analyze', 'video_analyze', 'read_terminal']) { assert.equal(got[`${t} whole`], null, t); assert.equal(got[`${t} off`], null, `${t}: off, nothing is any different`); assert.ok(got[`${t} cut`] && !got[`${t} cut`].includes('10442917'), `${t}: what a command saved is cut as well`); assert.match(got[`${t} broken`], /nothing was passed on/, t); }
  assert.equal(got['web picture'], null); assert.equal(got.todo, null); assert.match(got.edit, /Saved/); assert.ok(!got.edit.includes('10442917')); assert.match(got['edit whole'], /Saved/); assert.equal(got['edit off'], null);
  assert.deepEqual([got.later.background, got.later.notify, got.later.timeout], [false, false, 600], 'nothing reports back by itself later'); assert.ok(ran.at(-1).includes('curl x')); assert.ok(!ran.some((x) => x.includes('secret.pass')));
});

test('starting never waits for the slow parts of Hermes, which would get the whole add-on dropped', () => {
  const py = `
import sys, types, importlib.util, time, json
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
g._tell_accounts = lambda: None; tried = []; g._tell_pool = lambda m: None; g._own_account_first = lambda: tried.append(time.monotonic()) or ''
class S: _initializing = True
def mod(n, spec=None):
    m = types.ModuleType(n); m.__spec__ = spec; sys.modules[n] = m; return m
hooks = []; t = time.monotonic()
g.register(types.SimpleNamespace(register_hook=lambda n, f: hooks.append(n), register_middleware=lambda n, f: hooks.append(n), register_sdk_http_route=lambda m, p, f: hooks.append(p)))
took = time.monotonic() - t
slow = S(); mod('agent.credential_pool_selection'); mod('gateway.platforms.api_server', slow)
time.sleep(0.8); early = len(tried); slow._initializing = False; time.sleep(0.8)
print(json.dumps({'took': took, 'hooks': hooks, 'early': early, 'after': len(tried)}))
`;
  const r = spawnSync('python3', ['-c', py, GUARD], { encoding: 'utf8', env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' } }); assert.equal(r.status, 0, r.stderr); const got = JSON.parse(r.stdout);
  assert.ok(got.took < 0.5, `${got.took}`); assert.ok(got.hooks.includes('tool_execution') && got.hooks.includes('/answer')); assert.equal(got.early, 0, 'not while Hermes is still loading it'); assert.equal(got.after, 1);
});
