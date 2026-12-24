import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { issueRunKey } from '../src/runscope.js';
import { getTask } from '../src/db.js';
import { goalSet } from '../src/goals.js';
import { addTags, findTag, tagSet } from '../src/db.js';
import { mainAgent, savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// Security pass 15 Dec 2026 (diff e5833fc..0398f09): task estimates (task_update estimate_minutes,
// steps_done, steps_total; the estimates_report tool; Admin settings > Estimates; progress bars on
// Working rows and the task page) and the Overview's wins and goal hit/met dates. So:
// - a member's run may estimate only a task it can see, and may not read the account-wide report;
// - the Estimates page and the Overview stay an admin's;
// - out-of-range estimates are refused and store nothing;
// - task titles, goal titles and type-of-work names reach those pages only as text.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const XSS = '<img src=x onerror=alert(1215)>';

async function rig(t, { auth = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  let priya = null;
  let kate = null;
  if (auth) {
    await setOwner(db, 'owner@example.test', PW);
    priya = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
    kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
    const ws = (key) => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
    savePerson(db, priya, { access: { workspace: [String(ws('SC'))] }, agents: [mainAgent(db).id] });
    savePerson(db, kate, { access: { workspace: [String(ws('HC'))] }, agents: [mainAgent(db).id] });
  }
  const mine = await ctx.tasks.create({ brand: 'SC', title: 'Priya task', brief: 'x', start: false });
  const theirs = await ctx.tasks.create({ brand: 'HC', title: `Kate task ${XSS}`, brief: 'kate only', start: false });
  for (const ref of [mine.ref, theirs.ref]) db.prepare("UPDATE tasks SET status = 'working', updated_at = ? WHERE ref = ?").run(Date.now(), ref);
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, ...(auth ? { auth: createAuth({ db, log: quiet, delayMs: 1 }) } : {}), mcpToken: MCP, log: quiet });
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
  const mcp = async (token, name, args) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return res.text();
  };
  const estimatesOf = (ref) => db.prepare("SELECT COUNT(*) AS n FROM estimates e JOIN spells s ON s.id = e.spell_id WHERE s.task_id = ? AND e.source = 'agent'").get(getTask(db, ref).id).n;
  return { ...ctx, base, login, mcp, priya, kate, mine, theirs, estimatesOf };
}

test('a member run estimates only its own task and may not read the estimates report', async (t) => {
  const r = await rig(t);
  const { token } = issueRunKey(r.db, r.priya, {});
  const other = await r.mcp(token, 'task_update', { ref: r.theirs.ref, estimate_minutes: 30, steps_done: 1, steps_total: 4 });
  assert.match(other, /No task/);
  assert.doesNotMatch(other, /kate only|Kate task/);
  assert.equal(r.estimatesOf(r.theirs.ref), 0, 'an estimate landed on a task the member cannot see');
  assert.match(await r.mcp(token, 'estimates_report', { days: 30 }), /not available in this run/);
  const own = await r.mcp(token, 'task_update', { ref: r.mine.ref, estimate_minutes: 30 });
  assert.doesNotMatch(own, /isError":true/);
  assert.equal(r.estimatesOf(r.mine.ref), 1, 'the member could not estimate their own task');
});

test('Admin settings > Estimates and the owners\' Overview are an admin\'s', async (t) => {
  const r = await rig(t);
  const member = await r.login('priya@example.test');
  for (const p of ['/admin/estimates', '/admin/estimates?days=7', '/overview', `/live-list?path=${encodeURIComponent('/overview')}`]) {
    const res = await fetch(r.base + p, { redirect: 'manual', headers: { cookie: member, Accept: p.startsWith('/live-list') ? 'application/json' : 'text/html' } });
    const text = await res.text();
    // A member's own Overview (staffoverview.js) answers, with none of the owners' in it.
    if (p.startsWith('/admin')) assert.ok(res.status >= 300, `${p} answered ${res.status} to a member`);
    assert.doesNotMatch(text, /Kate task|Estimates<\/h2>|Wins<\/h2>|dash-wins|Process gaps|strategy/i, p);
  }
  const owner = await r.login('owner@example.test');
  assert.equal((await fetch(`${r.base}/admin/estimates`, { headers: { cookie: owner } })).status, 200);
});

test('out-of-range estimates are refused and store nothing', async (t) => {
  const r = await rig(t);
  const bad = [{ estimate_minutes: 0 }, { estimate_minutes: -5 }, { estimate_minutes: 7 * 24 * 60 + 1 }, { estimate_minutes: 1e308 }, { steps_done: 5, steps_total: 4 }, { steps_done: -1, steps_total: 4 }, { steps_done: 1, steps_total: 0 }, { steps_done: 1, steps_total: 1001 }];
  for (const a of bad) {
    const out = await r.mcp(MCP, 'task_update', { ref: r.mine.ref, ...a });
    assert.match(out, /isError":true|must be|Invalid|too_|Nothing in this update was applied/, JSON.stringify(a));
  }
  assert.equal(r.estimatesOf(r.mine.ref), 0);
});

test('task titles, goal titles and type-of-work names reach the new pages only as text', async (t) => {
  const r = await rig(t, { auth: false });
  const { db, tasks } = r;
  // A Working task with an estimate and a type of work whose name carries markup.
  tagSet(db, { name: `SEO ${XSS}`, kind: 'work' });
  addTags(db, 'task', getTask(db, r.mine.ref).id, [findTag(db, `SEO ${XSS}`)]);
  tasks.estimates.record(getTask(db, r.mine.ref), { minutes: 45, steps_done: 1, steps_total: 3 });
  const page = await (await fetch(`${r.base}/t/${r.mine.ref}`)).text();
  const list = await (await fetch(`${r.base}/?tab=working`)).text();
  for (const html of [page, list]) assert.doesNotMatch(html, /<img src=x onerror=alert\(1215\)>/);
  // A finished stretch with an estimate: its task title is listed on Admin settings > Estimates.
  tasks.estimates.record(getTask(db, r.theirs.ref), { minutes: 30 });
  db.prepare("UPDATE tasks SET status = 'review', updated_at = ? WHERE ref = ?").run(Date.now() + 60_000, r.theirs.ref);
  const est = await (await fetch(`${r.base}/admin/estimates`)).text();
  assert.match(est, /Kate task &lt;img src=x onerror=alert\(1215\)&gt;/, 'the finished estimate is not listed');
  assert.doesNotMatch(est, /<img src=x onerror=alert\(1215\)>/);
  // A goal hit and a goal met: their titles on the Overview's wins and the workspace page.
  const sc = db.prepare("SELECT b.id AS id, g.slug AS slug FROM brands b JOIN tags g ON g.brand_id = b.id AND g.kind = 'brand' WHERE b.key = 'SC'").get();
  goalSet(db, sc.id, { horizon: 'quarter', title: `Hit ${XSS}`, measure: 'orders', unit: 'orders', target: 10, current: 12 });
  goalSet(db, sc.id, { horizon: 'quarter', title: `Met ${XSS}`, measure: 'orders', unit: 'orders', target: 10, current: 3, status: 'met' });
  const ov = await (await fetch(`${r.base}/overview`)).text();
  assert.match(ov, /Hit &lt;img src=x onerror=alert\(1215\)&gt;/, 'the hit goal is not among the wins');
  assert.match(ov, /Met &lt;img src=x onerror=alert\(1215\)&gt;/, 'the met goal is not among the wins');
  assert.doesNotMatch(ov, /<img src=x onerror=alert\(1215\)>/);
  const ws = await (await fetch(`${r.base}/w/${sc.slug}`)).text();
  assert.doesNotMatch(ws, /<img src=x onerror=alert\(1215\)>/);
});

test('a type-of-work name in an estimate drawn from past work is shown as text', async (t) => {
  const r = await rig(t, { auth: false });
  const { db } = r;
  const name = `SEO ${XSS}`;
  tagSet(db, { name, kind: 'work' });
  const task = getTask(db, r.mine.ref);
  addTags(db, 'task', task.id, [findTag(db, name)]);
  // Forty-plus finished stretches of the same type of work, so the estimate names it ("similar SEO ... tasks").
  const kind = db.prepare('SELECT kind FROM spells WHERE task_id = ? AND ended_at IS NULL').get(task.id)?.kind || 'reply';
  const add = db.prepare("INSERT INTO spells (task_id, kind, work, started_at, ended_at, end_status, active_ms) VALUES (?, ?, ?, ?, ?, 'review', ?)");
  const now = Date.now();
  for (let i = 0; i < 45; i++) add.run(getTask(db, r.theirs.ref).id, kind, name, now - 86400_000 - i * 1000, now - 86400_000 + 7200_000, 7_200_000 + i * 60_000);
  db.prepare('UPDATE tasks SET start_pending = 1 WHERE id = ?').run(task.id);
  r.tasks.estimates.clearCache();
  const e = r.tasks.estimates.view(getTask(db, r.mine.ref));
  assert.ok(e && e.on && e.on.includes('<img'), 'the estimate does not name the type of work');
  const page = await (await fetch(`${r.base}/t/${r.mine.ref}`)).text();
  const list = await (await fetch(`${r.base}/?tab=working`)).text();
  assert.match(page, /similar SEO &lt;img src=x onerror=alert\(1215\)&gt;/, 'the basis line is not on the task page');
  for (const html of [page, list]) assert.doesNotMatch(html, /<img src=x onerror=alert\(1215\)>/);
});
