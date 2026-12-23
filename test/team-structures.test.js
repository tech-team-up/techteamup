import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { setStrategy } from '../src/strategy.js';
import { projectSet } from '../src/projects.js';
import { bindRunKey, issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';
const STRUCT = JSON.parse(fs.readFileSync(new URL('./fixtures/team-structures.json', import.meta.url)));
const PW = 'correct horse battery staple'; const MCP = 'account-key';
const report = []; 
const c0 = (s, tm) => s.teams[tm].new_tasks === 'private';
async function build(t, s) {
  const ctx = setup(); const { db, tasks } = ctx;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-')); const files = createFiles({ db, dir, log: quiet });
  await setOwner(db, 'root@example.test', PW); T.switchOn(db, 1);
  const team = {}; const who = {}; let n = 900;
  for (const k of Object.keys(s.teams)) {
    n += 1; const id = Number(db.prepare('INSERT INTO brands (key, name, next_num, sort) VALUES (?, ?, 1, ?)').run(`Q${n}`, `zname-${k}-tm`, n).lastInsertRowid);
    db.prepare("INSERT INTO tags (name, slug, kind, brand_id, created_at) VALUES (?, ?, 'brand', ?, 1)").run(`zname-${k}-tm`, `zname-${k}-tm`, id); team[k] = id;
    T.saveTeam(db, id, {});
  }
  for (const [k, { parent, ...set }] of Object.entries(s.teams)) T.saveTeam(db, team[k], { ...set, parent_id: parent ? team[parent] : null });
  for (const [a, b] of s.shares || []) T.setShares(db, team[a], [...T.sharesOf(db, team[a]), team[b]]);
  for (const [k, p] of Object.entries(s.people)) {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: p.owner || p.admin ? 'admin' : 'member', password: PW }));
    if (p.owner) T.setStanding(db, who[k], 'owner'); if (p.outsider) T.setStanding(db, who[k], 'outside');
    for (const x of p.in) T.setPeople(db, team[x], [...T.peopleIn(db, team[x]), who[k]]);
  }
  const secrets = []; // {token, kind, team, person, ref}
  const plant = async (kind, tm, person) => {
    const token = `zz${kind}-${tm}${person ? `-${person}` : ''}-${Math.random().toString(36).slice(2, 8)}`;
    const r = await tasks.create({ brand: `zname-${tm}-tm`, title: `Task ${token}`, brief: `Brief ${token}`, start: false, ...(person ? { owner: String(who[person]) } : {}) });
    tasks.update(r.ref, { summary: `Summary ${token}`, notify: false });
    const task = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(r.ref);
    // a team whose tasks start private: the app must have made it so by itself, then its person shares it
    if (!person && c0(s, tm)) { assert.ok(T.isPrivate(db, task.id), 'starts private'); T.setPrivate(db, task.id, false); }
    if (person) T.setPrivate(db, task.id, true);
    // Everywhere a task's words can be kept: an answered card, a note, a message, and finished work.
    db.prepare("INSERT INTO decisions (task_id, asked_at, needs, context, outcome, answer, answered_at, ended_status) VALUES (?, 1, ?, ?, 'answered', ?, ?, 'needs_you')").run(task.id, `Needs ${token}`, `Context ${token}`, `Answer ${token}`, Date.now());
    if (secrets.length % 2) db.prepare("UPDATE tasks SET status = 'done', done_at = ?, result = ? WHERE id = ?").run(Date.now(), `Result ${token}`, task.id);
    secrets.push({ token, kind, team: tm, person, ref: r.ref, id: task.id }); return task;
  };
  for (const k of Object.keys(s.teams)) {
    await plant('shared', k, null);
    setStrategy(db, { brand: `zname-${k}-tm`, text: `Direction zzstrategy-${k}-tok` }); secrets.push({ token: `zzstrategy-${k}-tok`, kind: 'strategy', team: k });
    projectSet(db, { name: `zzproject-${k}-tok`, brand: `zname-${k}-tm`, purpose: 'p' }); secrets.push({ token: `zzproject-${k}-tok`, kind: 'project', team: k });
    secrets.push({ token: `zname-${k}-tm`, kind: 'name', team: k });
  }
  for (const [k, p] of Object.entries(s.people)) if (p.in.length) await plant('private', p.in[0], k);
  const auth = createAuth({ db, log: quiet, delayMs: 1 });
  const a = createApp({ db, tasks, adapter: ctx.adapter, auth, files, mcpToken: MCP, urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => { const x = a.listen(0, '127.0.0.1', () => r(x)); });
  t.after(() => { tasks.stop(); server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (k) => { const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${k}@example.test`, password: PW, next: '/' }) }); return r.headers.get('set-cookie').split(';')[0]; };
  const routes = []; for (const l of a.router.stack) if (l.route?.methods.get) for (const p of [].concat(l.route.path)) if (typeof p === 'string') routes.push(p);
  const mcp = async (name, args, key = MCP) => { const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }); return JSON.stringify(await r.json()); };
  return { ...ctx, s, team, who, secrets, base, login, routes, mcp, files };
}
// The hand-written table decides, never the code under test.
function allowed(c, person, x) {
  const p = c.s.people[person]; const own = !!p.owner; const set = c.s.teams[x.team] || {};
  if (x.kind === 'private') { if (x.person === person) return true; return own && set.owner_view === 'all'; }
  if (own) return true;
  return c.s.expect[person].includes(x.team);
}
for (const s of STRUCT) test(`rules: ${s.name}`, async (t) => {
  const c = await build(t, s); let checks = 0;
  for (const person of Object.keys(s.people)) for (const x of c.secrets.filter((q) => q.id)) { checks += 1; assert.equal(T.personSees(c.db, c.who[person], x.id), allowed(c, person, x), `${person} -> ${x.token}`); }
  // A run on any task reaches nothing that someone else reading that task could not open themselves.
  let runs = 0;
  for (const person of Object.keys(s.people)) for (const f of c.secrets.filter((q) => q.id)) if (allowed(c, person, f)) for (const x of c.secrets.filter((q) => q.id)) {
    if (!T.runSees(c.db, c.who[person], f.id, x.id)) continue; runs += 1;
    for (const other of Object.keys(s.people)) if (!s.people[other].owner && allowed(c, other, f)) assert.ok(allowed(c, other, x), `${person}'s run on ${f.token} read ${x.token}, which ${other} may not`);
  }
  report.push(`RULES ${s.name}: ${checks} who-sees checks, ${runs} run reads, 0 wrong`);
});
for (const s of STRUCT) test(`agent key: ${s.name}`, async (t) => {
  const c = await build(t, s); let calls = 0; const leaks = [];
  for (const [name, args] of [['task_list', {}], ['projects_list', {}], ['strategy_get', {}], ['tags_list', {}], ...c.secrets.filter((x) => x.ref).map((x) => ['task_get', { ref: x.ref }])]) { calls += 1; const out = await c.mcp(name, args); for (const x of c.secrets) if (out.includes(x.token) && !Object.keys(s.people).every((o) => allowed(c, o, x))) leaks.push(`no run key: ${name} gave ${x.token}`); }
  for (const person of Object.keys(s.people)) for (const f of c.secrets.filter((q) => q.id && allowed(c, person, q))) {
    const k = issueRunKey(c.db, c.who[person], { taskId: f.id }); bindRunKey(k.token, `r${Math.random()}`);
    const may = (x) => x.id ? T.runSees(c.db, c.who[person], f.id, x.id) : null;
    const tries = [['task_list', { limit: 200 }], ['projects_list', {}], ['strategy_get', { brand: `zname-${Object.keys(s.teams).at(-1)}-tm` }], ['tags_list', {}], ...c.secrets.filter((x) => x.ref).map((x) => ['task_get', { ref: x.ref }]), ...c.secrets.filter((x) => x.ref).map((x) => ['task_note', { ref: x.ref, text: 'probe', source: 'probe' }])];
    for (const [name, args] of tries) { calls += 1; const out = await c.mcp(name, { ...args, run: k.token });
      for (const x of c.secrets) if (out.includes(x.token) && !(args.ref && x.token && out.includes('No task'))) { const ok = allowed(c, person, x) && (!x.id || may(x)) && (T.ownersOnly(c.db, c.who[person], f.id) ||  Object.keys(s.people).every((o) => (s.people[o].owner && o !== person) || !allowed(c, o, f) || allowed(c, o, x))); if (!ok) leaks.push(`${person} on ${f.kind}/${f.team}: ${name} gave ${x.token}`); } }
  }
  report.push(`AGENT ${s.name}: ${calls} calls, ${leaks.length} leaks`); for (const l of [...new Set(leaks.map((x) => x.replace(/-[a-z0-9]{6}$/, '')))].slice(0, 12)) report.push(`   ${l}`);
  assert.equal(leaks.length, 0, 'the agent reached something it may not');
});
for (const s of STRUCT) test(`screens: ${s.name}`, async (t) => {
  const c = await build(t, s); const found = new Map(); let gets = 0;
  // one file on each planted task
  for (const x of c.secrets.filter((q) => q.id)) {
    const person = x.person || Object.keys(s.people).find((k) => s.people[k].owner); const cookie = await c.login(person);
    const r = await fetch(`${c.base}/t/${x.ref}/upload?name=${x.token}.txt`, { method: 'PUT', headers: { Cookie: cookie, Origin: c.base, 'Content-Type': 'text/plain', 'X-File-Name': `${x.token}.txt` }, body: `file ${x.token}` });
    const j = await r.json().catch(() => ({})); x.file = j.id || j.file?.id || j.files?.[0]?.id; x.fileStatus = r.status; if (x.file) c.db.prepare('UPDATE files SET task_id = ? WHERE id = ?').run(x.id, x.file);
  }
  for (const person of Object.keys(s.people)) {
    const cookie = await c.login(person); const urls = new Set();
    for (const p of c.routes) {
      if (/logout|events|tests\/view|\/live$/.test(p)) continue;
      if (p.includes(':ref')) for (const x of c.secrets.filter((q) => q.ref)) urls.add(p.replace(':ref', x.ref).replace(/:\w+(\(.*?\))?/g, '1'));
      else if (/files\/:/.test(p)) for (const x of c.secrets.filter((q) => q.file)) urls.add(p.replace(/:\w+(\(.*?\))?/, x.file).replace(/:\w+(\(.*?\))?/g, '1'));
      else if (/:\w+/.test(p)) for (const k of [...Object.keys(s.teams).flatMap((q) => [`zname-${q}-tm`, `zzproject-${q}-tok`]), '1', '2']) urls.add(p.replace(/:\w+(\(.*?\))?/g, k));
      else urls.add(p);
    }
    for (const q of ['zz', 'Task', 'zzshared', 'zzprivate', 'zzproject', 'Brief']) { urls.add(`/search?q=${q}`); urls.add(`/api/search?q=${q}`); }
    for (const tab of ['needs', 'review', 'working', 'waiting', 'done', 'all']) { urls.add(`/?tab=${tab}`); urls.add(`/api/tab?tab=${tab}`); }
    for (const u of urls) {
      const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 4000); let body = '';
      try { const r = await fetch(c.base + u, { headers: { Cookie: cookie, Accept: 'text/html,application/json' }, redirect: 'manual', signal: ac.signal }); body = await r.text(); } catch { /* a stream */ } clearTimeout(tm); gets += 1;
      for (const x of c.secrets) if (body.includes(x.token) && !decodeURIComponent(u).includes(x.token) && !allowed(c, person, x)) { const role = s.people[person].owner ? 'owner' : s.people[person].admin ? 'admin' : s.people[person].outsider ? 'outsider' : 'staff'; const k = `${role} | ${x.kind} | ${c.routes.find((p) => new RegExp(`^${p.replace(/:\w+(\(.*?\))?/g, '[^/]+')}$`).test(u.split('?')[0])) || u.split('?')[0]}`; found.set(k, (found.get(k) || 0) + 1); }
    }
  }
  report.push(`SCREENS ${s.name}: ${gets} pages, files uploaded ${c.secrets.filter((x) => x.file).length}/${c.secrets.filter((x) => x.id).length} (${[...new Set(c.secrets.filter((x) => x.id).map((x) => x.fileStatus))]}), ${found.size} kinds of leak`); for (const [k, v] of found) report.push(`   ${k} (${v})`);
  // Whoever runs the settings sees team names on the settings screens, nothing else.
  assert.deepEqual([...found.keys()].filter((k) => !/^admin \| name \| \/admin\//.test(k)), []);
});
test.after(() => fs.writeFileSync(process.env.TEAMS_REPORT || path.join(os.tmpdir(), 'teams-report.txt'), report.join('\n')));
