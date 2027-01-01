import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { runKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import * as U from '../src/teamuse.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function start(t) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  T.setSharing(db, false, 1);
  for (const x of T.allTeams(db)) if (x.name !== 'Company-wide') T.saveTeam(db, x.brand_id, { entry: 'closed' }, 1);
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const who = {};
  for (const [k, n] of [['fin', 'Finance'], ['ops', 'Operations']]) {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
    T.setPeople(db, team[n], [who[k]], 1);
  }
  const task = async (brand, by, isPrivate = false) => {
    const { ref } = await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(who[by]), isPrivate });
    db.prepare('UPDATE tasks SET session_id = ? WHERE ref = ?').run(`s-${ref}`, ref);
    return { ref, sid: `s-${ref}` };
  };
  const app = createApp({ db, tasks, adapter, auth: createAuth({ db, log: quiet, bearer: 'account', runBearer: (k) => runKey(k) }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const post = async (path, body, key = 'account') => (await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify(body) })).json();
  const say = async (name, args, key) => post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, key);
  const call = async (name, args) => JSON.parse((await say(name, args)).result.content[0].text);
  const review = (sid) => post('/api/agent/may', { session: sid, review: true });
  return { db, team, task, post, say, call, review };
}
const skill = { name: 'Chase invoices', about: 'When one is late', body: 'Quokka steps' };

test('looking back over a finished turn saves a skill in that closed workspace and nowhere else', async (t) => {
  const { db, team, task, call, review, say } = await start(t);
  const [fin, ops] = [await task('Finance', 'fin'), await task('Operations', 'ops')];
  const { ok, run } = await review(fin.sid);
  assert.ok(ok && run);
  assert.equal((await call('team_skill_save', { run, ...skill })).saved, 'new');
  assert.deepEqual(U.skillsOf(db, team.Finance).map((s) => [s.name, s.from_ref]), [['Chase invoices', fin.ref]]);
  assert.equal(U.skillsOf(db, team.Operations).length + U.skillsOf(db, team['Company-wide']).length, 0);
  const other = (await review(ops.sid)).run;
  assert.ok(!JSON.stringify([await call('team_skill_list', { run: other }), await call('team_skill_get', { run: other, name: skill.name })]).includes('Quokka'));
  assert.deepEqual(await call('team_skill_list', { run: other }), []);
  // The key opens nothing else, however it is shown.
  for (const [name, args] of [['task_get', { ref: fin.ref }], ['task_list', {}], ['task_note', { ref: fin.ref, text: 'x', source: 'x' }], ['task_update', { ref: fin.ref, summary: 'x' }]]) assert.match(JSON.stringify(await say(name, { ...args, run })), /ended or is not known/, name);
  assert.equal(runKey(run), null);
  assert.match(JSON.stringify(await say('team_skill_list', {}, run)), /Unauthorized/, 'not a key to come in with');
});

test('a review changes a skill only after reading it as it is now', async (t) => {
  const { db, team, task, call, review } = await start(t);
  const fin = await task('Finance', 'fin');
  const first = (await review(fin.sid)).run;
  await call('team_skill_save', { run: first, ...skill });
  const { run } = await review(fin.sid);
  const change = { run, ...skill, body: 'Better steps' };
  assert.match((await call('team_skill_save', change)).refused, /team_skill_get/);
  await call('team_skill_get', { run, name: skill.name });
  db.prepare('UPDATE team_skills SET updated_at = updated_at + 1').run(); // somebody else changed it meanwhile
  assert.match((await call('team_skill_save', change)).refused, /team_skill_get/);
  await call('team_skill_get', { run, name: skill.name });
  assert.equal((await call('team_skill_save', change)).saved, 'changed');
  assert.equal((await call('team_skill_save', { ...change, body: 'Its own words, put better' })).saved, 'changed', 'what it has just written it has read');
  assert.equal(U.skillsOf(db, team.Finance)[0].body, 'Its own words, put better');
});

test('no review where nothing could be saved, and no key where the assistant keeps its own skills', async (t) => {
  const { db, team, task, review, post, call } = await start(t);
  const [fin, own] = [await task('Finance', 'fin'), await task('Finance', 'fin', true)];
  assert.deepEqual(await review(own.sid), { ok: false }, 'private work');
  assert.deepEqual(await review('unknown'), { ok: false });
  assert.equal((await post('/api/agent/may', { session: fin.sid, review: true }, 'wrong')).ok, false);
  const { run } = await review(fin.sid);
  db.prepare('INSERT INTO private_tasks (task_id) SELECT id FROM tasks WHERE ref = ?').run(fin.ref); // made private while it was looked back on
  assert.ok((await call('team_skill_save', { run, ...skill })).refused);
  T.setSharing(db, true, 1);
  T.saveTeam(db, team.Operations, { entry: 'open' }, 1);
  assert.deepEqual(await review((await task('Operations', 'ops')).sid), { ok: true }, 'open to everyone it works for');
});

// The guard as Hermes calls it, against a stand-in app.
const GUARD = fileURLToPath(new URL('../scripts/hermes-team-guard/__init__.py', import.meta.url));
const PY = `
import sys, types, json, importlib.util
url, how = sys.argv[2], json.loads(sys.argv[3])
SAVE = 'mcp__techteamup__team_skill_save'
conf = {'mcp_servers': {'techteamup': {'url': url}}, 'skills': {'creation_nudge_interval': 3}, 'auxiliary': {'background_review': {'extra_tools': [SAVE] if how.get('set', True) else []}}}
cfg = types.ModuleType('hermes_cli.config'); cfg.load_config_readonly = lambda: conf; cfg.get_env_value = lambda k: 'key'
sys.modules['hermes_cli'] = types.ModuleType('hermes_cli'); sys.modules['hermes_cli.config'] = cfg
prov = types.ModuleType('tools.skill_provenance'); looking = [False]; prov.is_background_review = lambda: looking[0]
sys.modules['tools'] = types.ModuleType('tools'); sys.modules['tools.skill_provenance'] = prov
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
hooks = {}; g._tell_accounts = lambda: None
g.register(types.SimpleNamespace(register_hook=lambda n, f: hooks.__setitem__(n, f)))
call = lambda tool, n='', sid='s', **a: hooks['pre_tool_call'](tool_name=tool, args=a, session_id=sid, api_request_id=n)
out = {}
if 'saved' in how:
    out['turn'] = call(SAVE, 'r0', run='turn key')
    for i in range(how['saved']): call('read_file', f'r{i + 1}'); call('read_file', f'r{i + 1}')
out['review'] = hooks['pre_background_review'](session_id='s', review_memory=False, model='m')
looking[0] = True
out['save'] = call(SAVE, run='an old key'); out['list'] = call('mcp__techteamup__team_skill_list'); out['elsewhere'] = call(SAVE, sid='other')
import logging
said = []; h = logging.Handler(); h.emit = lambda r: said.append(r.getMessage()); g.log.addHandler(h); g.log.setLevel(20)
hooks['transform_tool_result'](tool_name=SAVE, session_id='s', result=json.dumps({'result': json.dumps({'name': 'Quokka', 'saved': 'new'}, indent=2)}))
hooks['transform_tool_result'](tool_name=SAVE, session_id='s', result='{"refused": "Quokka"}')
out['said'] = said
looking[0] = False
out['next turn'] = call(SAVE, run='its own key')
print(json.dumps(out))
`;
test('the Hermes guard: a review is given its key, or is never started', async (t) => {
  let answer = { ok: true, run: 'lesson' };
  const asked = [];
  const s = await new Promise((r) => {
    const x = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d)).on('end', () => {
        asked.push(JSON.parse(b));
        res.end(typeof answer === 'string' ? answer : JSON.stringify(answer));
      });
    }).listen(0, '127.0.0.1', () => r(x));
  });
  t.after(() => s.close());
  const go = (how = {}, url = `http://127.0.0.1:${s.address().port}/mcp`) => new Promise((resolve) => {
    const p = spawn('python3', ['-c', PY, GUARD, url, JSON.stringify(how)], { env: { PATH: process.env.PATH, TECHTEAMUP_MCP_TOKEN: 'key', PYTHONDONTWRITEBYTECODE: '1' } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', () => resolve(JSON.parse(out)));
  });
  const skip = { action: 'skip_skills' };
  const given = { action: 'modify', args: { run: 'lesson' } };
  let r = await go();
  assert.deepEqual([r.review, r.save, r.list, r.elsewhere.action, r['next turn']], [null, given, given, 'block', null]);
  assert.deepEqual(asked, [{ session: 's', review: true }]);
  assert.deepEqual(r.said, ['Look back over s: a workspace skill was saved', 'Look back over s: TechTeamUp did not save the skill'], 'states only, never what the skill says');
  // As Hermes counts its own skill tool: just saved in the turn, so nothing to look back for yet.
  asked.length = 0;
  r = await go({ saved: 2 });
  assert.deepEqual([r.turn, r.review, r.save.action, asked.length], [null, skip, 'block', 0]);
  assert.equal((await go({ saved: 3 })).review, null, 'long enough ago');
  assert.deepEqual((await go({ set: false })).review, skip, 'its settings do not let it save there');
  answer = { ok: true };
  r = await go({ set: false });
  assert.deepEqual([r.review, r.save.action], [null, 'block'], 'it learns in its own skills');
  for (const odd of [{ ok: false }, '', '[]', { ok: 'yes', run: 'x' }]) {
    answer = odd;
    assert.deepEqual((await go()).review, skip, JSON.stringify(odd));
  }
  assert.deepEqual((await go({}, 'http://127.0.0.1:1/mcp')).review, skip, 'no answer');
});
