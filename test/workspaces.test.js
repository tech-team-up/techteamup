// The "Brands" list is called Workspaces, and each workspace shows its own icon on its
// own colour (set with tag_set), instead of identical grey letter chips.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tagSet } from '../src/db.js';
import { createApp } from '../src/server.js';
import { refreshLooks, workspaceIcon } from '../src/workspaces.js';
import { quiet, seed, setup } from './helpers.js';

async function serve(t, ctx = setup()) {
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

test('the sidebar heading reads Workspaces, each with its icon and colour', async (t) => {
  const { base, db, tasks } = await serve(t);
  for (const brand of ['SC', 'HC', 'LL']) await tasks.create({ brand, tags: ['SEO'], title: 'A task', brief: 'b', start: false });
  tagSet(db, { name: 'SC', icon: 'presentation', colour: 'pink' });
  tagSet(db, { name: 'HC', icon: 'utensils', colour: '#15803D' });
  tagSet(db, { name: 'LL', icon: '', colour: '' });
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /<div class="side-h mi-h">Workspaces<button[^>]*data-add="workspace"/);
  assert.doesNotMatch(html, />Brands</);
  assert.match(html, /<span class="ws-icon" style="--ws:#db2777" aria-hidden="true"><svg[^>]*><path d="M2 3h20"\/>/);
  assert.match(html, /style="--ws:#15803d"/);
  // A workspace with no icon yet shows its key letters on a colour of its own, never the grey chip.
  assert.match(html, /<span class="ws-icon ws-letters" style="--ws:#[0-9a-f]{6}" aria-hidden="true">LL<\/span>/);
  assert.doesNotMatch(html, /class="mono"/);
});

test('tag_set checks icons and colours and saves nothing on a bad one', (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  assert.throws(() => tagSet(db, { name: 'SC', icon: 'unicorn', rename_to: 'Renamed' }), /Unknown icon "unicorn".*utensils.*Nothing was saved/);
  assert.equal(db.prepare("SELECT name FROM brands WHERE key = 'SC'").get().name, 'Sample Co');
  assert.throws(() => tagSet(db, { name: 'SC', colour: 'beige' }), /Unknown colour "beige"/);
  assert.throws(() => tagSet(db, { name: 'SEO', icon: 'cpu' }), /Only workspaces/);
  const r = tagSet(db, { name: 'SC', icon: 'Rocket', colour: 'blue' });
  assert.equal(r.icon, 'rocket');
  assert.equal(r.colour, 'blue');
  refreshLooks(db);
  assert.match(workspaceIcon('SC'), /--ws:#2563eb/);
  tagSet(db, { name: 'SC', icon: '' });
  refreshLooks(db);
  assert.match(workspaceIcon('SC'), /ws-letters[^>]*>SC</);
});

test('the example workspaces each come with a different icon and colour, as the seed file gives them', (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const looks = seed.brands.map((b) => [b.icon, b.colour]);
  assert.equal(new Set(looks.map((l) => l[0])).size, looks.length);
  assert.equal(new Set(looks.map((l) => l[1])).size, looks.length);
  for (const b of seed.brands) assert.deepEqual({ ...db.prepare('SELECT icon, colour FROM brands WHERE key = ?').get(b.key) }, { icon: b.icon, colour: b.colour });
});
