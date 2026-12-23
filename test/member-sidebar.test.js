import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth, setOwner, addPerson } from '../src/auth.js';
import { savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// A member sees the workspaces in the sidebar as filters on the task list: a workspace's own page is for admins,
// so a link to it would only ever show them the refusal. The refusal page says what it is.

const PW = 'correct horse battery staple';

test('for a member the sidebar workspaces filter the list, and the admin-only workspace page says Not for you', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const sam = await addPerson(ctx.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  savePerson(ctx.db, sam, { access: { workspace: ctx.db.prepare('SELECT id FROM brands').all().map((b) => String(b.id)) } });
  const brand = ctx.db.prepare('SELECT key FROM brands ORDER BY id LIMIT 1').get().key;
  await ctx.tasks.create({ brand, tags: ['SEO'], title: 'Something to list', brief: 'x', start: false, notify: false });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-test', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const page = async (path, cookie) => {
    const r = await fetch(`${base}${path}`, { headers: { Cookie: cookie } });
    return { status: r.status, text: await r.text() };
  };

  const owner = await signIn('owner@example.test');
  const ownerHome = (await page('/', owner)).text;
  assert.match(ownerHome, /<a href="\/w\/group" class="nav-item tag-item ws-item">/);
  assert.match(ownerHome, /<a href="\/w\/[a-z0-9-]+" class="nav-item tag-item ws-item">/);

  const member = await signIn('sam@example.test');
  const home = (await page('/', member)).text;
  assert.doesNotMatch(home, /href="\/w\//, 'no link to a page the member may not open');
  assert.match(home, /<a href="\/\?tags=[a-z0-9-]+" class="nav-item tag-item">/, 'the workspace filters the list instead');

  // Types of work are the account's own: a member's pages don't list them, so there is no Filter either.
  assert.match(ownerHome, /class="filter-link"/);
  assert.doesNotMatch(home, /class="filter-link"|class="chip more"/);
  assert.match((await page('/tags', owner)).text, />SEO</);
  assert.doesNotMatch((await page('/tags', member)).text, />SEO</);

  // Someone who sees no workspace has nothing to pick, so the phone gets no row at all.
  savePerson(ctx.db, sam, { access: { workspace: [] } });
  assert.doesNotMatch((await page('/', member)).text, /class="chips"/);
  savePerson(ctx.db, sam, { access: { workspace: ctx.db.prepare('SELECT id FROM brands').all().map((b) => String(b.id)) } });

  const refused = await page('/w/group', member);
  assert.equal(refused.status, 403);
  assert.match(refused.text, /<h1 class="headline">Not for you<\/h1>/);
  assert.doesNotMatch(refused.text, />Not found</);
  assert.match(refused.text, /Only an admin can open this\./);

  // A task page: the member gets no Pause, Delay or Priority (POSTs they would be refused); the owner does.
  const ref = ctx.db.prepare('SELECT ref FROM tasks ORDER BY id DESC LIMIT 1').get().ref;
  ctx.db.prepare("UPDATE tasks SET status = 'working' WHERE ref = ?").run(ref);
  const asOwner = (await page(`/t/${ref}`, owner)).text;
  assert.match(asOwner, /class="pause"/);
  assert.match(asOwner, /class="slotctl prio"/);
  const asMember = await page(`/t/${ref}`, member);
  assert.equal(asMember.status, 200);
  assert.doesNotMatch(asMember.text, /class="pause"|class="slotctl prio"|\/run-now"/);
  const pause = await fetch(`${base}/t/${ref}/pause`, { method: 'POST', redirect: 'manual', headers: { Cookie: member, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'pause=on' });
  assert.equal(pause.status, 403, 'the server refuses it, so the page must not offer it');

  const missing = await page('/t/NOPE-404', member);
  assert.equal(missing.status, 404);
  assert.match(missing.text, /<h1 class="headline">Not found<\/h1>/);
});
