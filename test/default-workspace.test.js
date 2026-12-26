// The app's own words and filing fit any install: nothing it tells an assistant names a workspace the
// install doesn't have, and work nobody has placed goes to one workspace, found one way everywhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createApp } from '../src/server.js';
import { defaultBrand, getTask, importSeed, openDb, setDefaultBrand } from '../src/db.js';
import { addJob } from '../src/cronsync.js';
import { createTaskService, workspaceChatInstructions } from '../src/tasks.js';
import { getProcess, processSet } from '../src/processes.js';
import { strategyRule } from '../src/strategy.js';
import { resolveBrandName } from '../src/lookup.js';
import { fakeAgent, quiet, setup } from './helpers.js';

const plain = JSON.parse(fs.readFileSync(new URL('../seed/seed.default.json', import.meta.url), 'utf8'));
const named = (...names) => ({ brands: names.map((name, i) => ({ key: `W${i + 1}`, name })), tags: [], task_types: [] });
const INSTALLS = {
  'a new install': { seed: plain, home: 'Work' },
  'a freelancer': { seed: named('Studio', 'Riverside Dental', 'Home'), home: 'Studio' },
  'a charity': { seed: named('Fundraising', 'Volunteers', 'Trustees'), home: 'Fundraising' },
};

function install(t, seed) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const tasks = createTaskService({ db, adapter, notifier: { send: async () => {} }, baseUrl: 'https://example.test', log: quiet, watch: false });
  t.after(() => tasks.stop());
  return { db, adapter, tasks };
}
async function serve(t, ctx) {
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return (await res.json()).result;
  };
  return { base, rpc };
}
const nameOf = (db, id) => db.prepare('SELECT name FROM brands WHERE id = ?').get(id).name;
const jobHome = (db, id) => db.prepare("SELECT b.name FROM type_tags y JOIN tags g ON g.id = y.tag_id JOIN brands b ON b.id = g.brand_id WHERE y.type_id = ? AND g.kind = 'brand'").get(id).name;

for (const [who, { seed, home }] of Object.entries(INSTALLS)) {
  test(`${who}: the tools name its own workspaces and no one else's`, async (t) => {
    const ctx = install(t, seed);
    const { rpc } = await serve(t, ctx);
    const hello = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const { tools } = await rpc('tools/list');
    const told = `${hello.instructions}\n${JSON.stringify(tools.filter((x) => x.name !== 'action_request'))}`;
    assert.doesNotMatch(told, /\bSystems\b|not for a business|\b(a|every|this|that|the) business\b/);
    if (!seed.brands.some((b) => b.name === 'Personal')) assert.doesNotMatch(told, /\bPersonal\b/);
    const create = tools.find((x) => x.name === 'task_create');
    assert.match(create.description, new RegExp(`or ${home} when it fits none`));
    assert.match(hello.instructions, new RegExp(`or ${home} when it fits none`));
    // The parameter keeps its name, so an assistant with an older tool list still works.
    assert.ok(create.inputSchema.properties.brand && create.inputSchema.required.includes('brand'));
    for (const b of seed.brands) assert.ok(create.inputSchema.properties.brand.description.includes(b.name), b.name);
  });

  test(`${who}: everything nobody has placed goes to one workspace`, async (t) => {
    const { db, tasks } = install(t, seed);
    assert.equal(defaultBrand(db).name, home);
    assert.equal(jobHome(db, addJob(db, { id: 'job1', name: 'Nightly check', enabled: true })), home);
    assert.equal(nameOf(db, (await tasks.ensureChat(null)).brand_id), home);
    processSet(db, { name: 'Payments', steps: [{ title: 'Check' }] });
    assert.equal(nameOf(db, (await tasks.ensureProcessChat(getProcess(db, 'payments'))).brand_id), home);
    const asked = await tasks.fileAsk({ text: 'Find out when the hall is free', start: false });
    assert.equal(nameOf(db, getTask(db, asked).brand_id), home);
  });
}

test('an install from before the choice keeps the workspace it used, wherever that is in the list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-home-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const older = (file, seed) => {
    const a = openDb(file);
    importSeed(a, seed);
    a.close();
    const raw = new Database(file);
    raw.exec('ALTER TABLE brands DROP COLUMN is_default');
    raw.close();
    return openDb(file);
  };
  const brands = [{ key: 'SC', name: 'Sample Co' }, { key: 'ME', name: 'Personal' }, { key: 'SYS', name: 'Systems' }, { key: 'HC', name: 'Harbour Coffee' }];
  const db = older(path.join(dir, 'a.db'), { brands });
  assert.equal(defaultBrand(db).name, 'Systems');
  // Marked once: renaming it, or another workspace taking the name, changes nothing.
  db.prepare("UPDATE brands SET key = 'OPS', name = 'Back office' WHERE key = 'SYS'").run();
  db.close();
  const again = openDb(path.join(dir, 'a.db'));
  assert.equal(defaultBrand(again).name, 'Back office');
  again.close();
  const none = older(path.join(dir, 'b.db'), { brands: brands.slice(0, 2) });
  assert.equal(defaultBrand(none).name, 'Sample Co');
  none.close();
});

test('an admin chooses it in settings; an archived one is passed over', async (t) => {
  const ctx = install(t, INSTALLS['a freelancer'].seed);
  const { db } = ctx;
  const { base } = await serve(t, ctx);
  const post = (workspace) => fetch(`${base}/admin/general/default-workspace`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ workspace }) });
  const page = async () => (await fetch(`${base}/admin/general`)).text();
  assert.ok((await page()).includes('<option value="">The first in the sidebar (Studio)</option>'));
  const home = db.prepare("SELECT id FROM brands WHERE name = 'Home'").get().id;
  assert.equal((await post(String(home))).status, 303);
  assert.equal(defaultBrand(db).name, 'Home');
  assert.ok((await page()).includes(`<option value="${home}" selected>Home</option>`));
  db.prepare('UPDATE brands SET archived_at = 1 WHERE id = ?').run(home);
  assert.equal(defaultBrand(db).name, 'Studio');
  assert.equal((await post(String(home))).status, 400);
  db.prepare('UPDATE brands SET archived_at = NULL WHERE id = ?').run(home);
  assert.equal(defaultBrand(db).name, 'Home');
  assert.equal((await post('')).status, 303);
  assert.equal(defaultBrand(db).name, 'Studio');
  // One workspace: nothing to choose.
  db.prepare("UPDATE brands SET archived_at = 1 WHERE name != 'Studio'").run();
  assert.ok(!(await page()).includes('Work without a workspace'));
  assert.throws(() => setDefaultBrand(db, 999), /has gone/);
});

test('chats and the strategy rule speak of workspaces, and both old and new words mean the whole group', (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const w = { slug: 'home', name: 'Home' };
  const said = [
    strategyRule('Sam', 'https://example.test'),
    workspaceChatInstructions({ ref: 'WCHAT-1' }, 'https://example.test', { workspace: w }),
    workspaceChatInstructions({ ref: 'CHAT-0' }, 'https://example.test', { workspace: { slug: 'group', name: 'Group', group: true } }),
  ].join('\n');
  assert.doesNotMatch(said, /\bbusiness(es)?\b/);
  for (const word of ['group', 'every workspace', 'all workspaces', 'every business', 'all brands']) assert.ok(resolveBrandName(db, word)?.group, word);
});

test('no code looks for a workspace by a name or key of its own', () => {
  const dir = new URL('../src/', import.meta.url);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js') && x !== 'db.js')) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8');
    assert.doesNotMatch(src, /(key|name) (=|LIKE) '(SYS|ME|Systems|Personal|Work)'|\.key === '(SYS|ME)'|FROM brands ORDER BY sort( DESC)?(, id( DESC)?)? LIMIT 1/i, f);
  }
});
