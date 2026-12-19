import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { issueRunKey } from '../src/runscope.js';
import { getTask } from '../src/db.js';
import { projectOf, projectSet } from '../src/projects.js';
import { mainAgent, savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// Security pass 19 Dec 2026 (diff 05cb0c1..fbe39e1): projects have other names (project_set
// aliases), read by every lookup by name. So:
// - a member's run (Priya sees SC only) never learns a project or other name of a workspace she
//   cannot see: task_list by that name answers exactly as for a name nothing has, and the
//   "Closest names" hint lists only projects of workspaces she sees;
// - a task filed by a member under another workspace's project name or other name stays in a
//   project of its own workspace (writes keep exact names, never a hidden workspace's project);
// - aliases stay an admin's (project_set is an account tool) and markup in them is only text.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const HIDDEN = 'Kensington Rooftop Bakery';
const ALIAS = 'kensingtonsecretclient.co.uk';
const XSS = '<img src=x onerror=alert(1219)>';

async function rig(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const priya = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const ws = (key) => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
  savePerson(db, priya, { access: { workspace: [String(ws('SC'))] }, agents: [mainAgent(db).id] });
  projectSet(db, { name: HIDDEN, brand: 'HC', purpose: 'kate only' });
  projectSet(db, { name: HIDDEN, aliases: [ALIAS, 'Secret Client Ltd'] });
  projectSet(db, { name: 'Sample Shop Refit', brand: 'SC' });
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: MCP, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const mcp = async (token, name, args) => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return res.text();
  };
  return { ...ctx, base, mcp, priya, token: issueRunKey(db, priya, {}).token };
}

// What a member is told, with the name they sent taken out: the same for any name nothing they see has.
const shape = (out, name) => out.split(name).join('<NAME>');

test('a member run cannot learn a hidden workspace project or its other names through task_list', async (t) => {
  const r = await rig(t);
  const unknown = await r.mcp(r.token, 'task_list', { project: 'nothing-called-this.co.uk' });
  for (const name of [ALIAS, 'Secret Client Ltd', HIDDEN, 'Kensington Rooftop']) {
    const out = await r.mcp(r.token, 'task_list', { project: name });
    assert.doesNotMatch(shape(out, name), /Kensington|kate only/, `${name}: a hidden project was named`);
    assert.equal(shape(out, name), shape(unknown, 'nothing-called-this.co.uk'), `${name}: answered differently from a name nothing has`);
    const asTag = await r.mcp(r.token, 'task_list', { tags: [name] });
    assert.doesNotMatch(shape(asTag, name), /Kensington|kate only/, `${name} as a tag: a hidden project was named`);
  }
  // A near miss gets closest names only from what she sees.
  const near = await r.mcp(r.token, 'task_list', { project: 'Kensington Rooftop Bakeries' });
  assert.doesNotMatch(shape(near, 'Kensington Rooftop Bakeries'), /Kensington/);
  const own = await r.mcp(r.token, 'task_list', { project: 'Sample Shop Refits' });
  assert.doesNotMatch(own, /Kensington/);
  // Her own workspace's projects still resolve, by name.
  assert.doesNotMatch(await r.mcp(r.token, 'task_list', { project: 'Sample Shop Refit' }), /isError":true/);
  // An admin's call still reads the project by its other name.
  const admin = await r.mcp(MCP, 'task_list', { project: ALIAS });
  assert.doesNotMatch(admin, /isError":true/, 'the account key no longer finds a project by its other name');
});

test('a member task named with a hidden project name or other name stays in its own workspace', async (t) => {
  const r = await rig(t);
  const hc = r.db.prepare("SELECT id FROM brands WHERE key = 'HC'").get().id;
  // An admin still files across workspaces by exact name, as before.
  const made = await r.mcp(MCP, 'task_create', { brand: 'SC', title: 'admin cross-workspace', brief: 'x', project: HIDDEN, start: false, notify: false });
  const adminRef = JSON.parse(JSON.parse(made).result.content[0].text).ref;
  assert.equal(projectOf(r.db, 'task', getTask(r.db, adminRef).id).brand_id, hc);
  for (const project of [HIDDEN, ALIAS]) {
    const out = await r.mcp(r.token, 'task_create', { brand: 'SC', title: `pentest ${project}`, brief: 'x', project, start: false, notify: false });
    const ref = JSON.parse(JSON.parse(out).result.content[0].text).ref;
    assert.ok(ref, `no task made: ${out.slice(0, 300)}`);
    const p = projectOf(r.db, 'task', getTask(r.db, ref).id);
    assert.notEqual(p.brand_id, hc, `${project}: a member's task was filed into the hidden workspace's project`);
    // Moving her own task there later (task_update project, or the name among add_tags) is the same.
    await r.mcp(r.token, 'task_update', { ref, project: HIDDEN });
    await r.mcp(r.token, 'task_update', { ref, add_tags: [HIDDEN] });
    assert.notEqual(projectOf(r.db, 'task', getTask(r.db, ref).id).brand_id, hc, `${project}: a member's task was moved into the hidden workspace's project`);
  }
});

test('aliases stay an admin\'s, and markup in them is text', async (t) => {
  const r = await rig(t);
  assert.match(await r.mcp(r.token, 'project_set', { name: 'Sample Shop Refit', aliases: [ALIAS] }), /not available in this run/);
  const set = await r.mcp(MCP, 'project_set', { name: 'Sample Shop Refit', aliases: [`Shop ${XSS}`] });
  assert.doesNotMatch(set, /isError":true/);
  const page = await (await fetch(`${r.base}/projects/sample-shop-refit`, { headers: { Accept: 'text/html' } })).text();
  assert.doesNotMatch(page, /<img src=x onerror=alert\(1219\)>/);
  const s = await (await fetch(`${r.base}/api/search?q=Shop`)).text();
  assert.doesNotMatch(s, /<img src=x onerror=alert\(1219\)>/);
});
