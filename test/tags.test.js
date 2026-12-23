import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { findTag, getTask, listTasks, openDb, tagList, tagSet } from '../src/db.js';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

test('a tags-only update moves nothing: no reorder, no status change, no alert', async (t) => {
  const { db, tasks, sent } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'T', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one' });
  db.prepare("UPDATE tasks SET updated_at = 1000 WHERE ref = 'SC-1'").run();
  const r = tasks.update('SC-1', { add_tags: ['Web design', 'Acme'], remove_tags: ['SEO'] });
  assert.deepEqual(r.tags, ['Sample Co', 'Web design']);
  assert.equal(r.project, 'Acme'); // a client name moves the task into that project
  assert.equal(r.status, 'needs_you');
  assert.equal(getTask(db, 'SC-1').updated_at, 1000);
  assert.equal(sent.length, 1);
  assert.equal(findTag(db, 'SEO').kind, 'work'); // seeded work tags stay even when unused
  assert.throws(() => tasks.update('SC-1', { remove_tags: ['Sample Co'] }), /home brand/);
  // A second brand is fine and can come off again; the home brand stays first.
  tasks.update('SC-1', { add_tags: ['HC'] });
  assert.deepEqual(getTask(db, 'SC-1').tags.map((x) => x.name), ['Sample Co', 'Harbour Coffee', 'Web design']);
  tasks.update('SC-1', { remove_tags: 'HC, Acme' });
  assert.deepEqual(getTask(db, 'SC-1').tags.map((x) => x.name), ['Sample Co', 'Web design']);
  assert.equal(getTask(db, 'SC-1').project.name, 'Other'); // taking its project off: the brand's Other
  assert.equal(findTag(db, 'Acme'), null); // never a tag
});

test('filters match tasks that carry every tag', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'a', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'c', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', tags: ['SEO'], title: 'e', brief: 'b', start: false });
  const refs = (tags) => listTasks(db, { tags }).map((x) => x.ref).sort();
  assert.deepEqual(refs(['sample-co']), ['SC-1', 'SC-2']);
  assert.deepEqual(refs(['SEO']), ['HC-1', 'SC-1']);
  assert.deepEqual(refs(['Sample Co', 'seo']), ['SC-1']);
  assert.deepEqual(refs(['Sample Co', 'nope']), []);
});

test('tag_set makes, renames, re-kinds and merges tags; home brands are protected', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  assert.throws(() => tagSet(db, { name: 'Hiring' }), /kind is needed/);
  assert.equal(tagSet(db, { name: 'Hiring', kind: 'work' }).created, true);
  tagSet(db, { name: 'Webdesign', kind: 'work' });
  await tasks.create({ brand: 'SC', tags: ['Web Design', 'Webdesign'], title: 'a', brief: 'b', start: false });
  assert.deepEqual(getTask(db, 'SC-1').tags.map((x) => x.name), ['Sample Co', 'Web design', 'Webdesign']);
  const m = tagSet(db, { name: 'Webdesign', merge_into: 'Web design' });
  assert.equal(m.merged, 'Webdesign');
  assert.deepEqual(getTask(db, 'SC-1').tags.map((x) => x.name), ['Sample Co', 'Web design']);
  assert.throws(() => tagSet(db, { name: 'Sample Co', merge_into: 'Personal' }), /home brand/);
  assert.throws(() => tagSet(db, { name: 'Web design', rename_to: 'SEO' }), /merge_into/);
  tagSet(db, { name: 'Sample Co', rename_to: 'Sample Company' });
  assert.equal(db.prepare("SELECT name FROM brands WHERE key = 'SC'").get().name, 'Sample Company');
  assert.equal(getTask(db, 'SC-1').brand_name, 'Sample Company');
  // A new brand gets its own ref key.
  const nb = tagSet(db, { name: 'New Venture', kind: 'brand' });
  assert.equal(nb.key, 'NV');
  const r = await tasks.create({ brand: 'New Venture', title: 'x', brief: 'y', start: false });
  assert.equal(r.ref, 'NV-1');
  tagSet(db, { name: 'Press', kind: 'work' });
  assert.equal(findTag(db, 'press').kind, 'work');
  const kinds = tagList(db).map((x) => x.kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => ['brand', 'work', 'ref'].indexOf(a) - ['brand', 'work', 'ref'].indexOf(b)));
});

// A database from before tags: brand > project > task.
function oldDb(file) {
  const db = new Database(file);
  db.exec(`
CREATE TABLE brands (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, name TEXT NOT NULL, next_num INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE projects (id INTEGER PRIMARY KEY, brand_id INTEGER NOT NULL REFERENCES brands(id), name TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, UNIQUE (brand_id, name));
CREATE TABLE task_types (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  cron_job_id TEXT UNIQUE
);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  task_type_id INTEGER REFERENCES task_types(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'working',
  summary TEXT NOT NULL DEFAULT '',
  needs TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE task_runs (run_id TEXT PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), kind TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', error TEXT, created_at INTEGER NOT NULL, ended_at INTEGER);
INSERT INTO brands (id, key, name, sort) VALUES (1, 'SC', 'Sample Co', 0), (2, 'SYS', 'Systems', 1);
INSERT INTO projects (id, brand_id, name) VALUES (1, 1, 'Content'), (2, 1, 'Acme client'), (3, 2, 'Unsorted'), (4, 1, 'Empty project');
INSERT INTO task_types (id, project_id, name, cron_job_id) VALUES (1, 1, 'Weekly post', 'abc'), (2, 3, 'New job', 'def');
INSERT INTO tasks (id, ref, brand_id, project_id, task_type_id, title, created_at, updated_at) VALUES (1, 'SC-1', 1, 1, 1, 'Post', 1, 5), (2, 'SC-2', 1, 2, NULL, 'Acme site', 1, 6), (3, 'SYS-1', 2, 3, NULL, 'Fix', 1, 7);
INSERT INTO task_runs (run_id, task_id, kind, created_at) VALUES ('r1', 2, 'start', 1);
`);
  db.close();
}

test('an existing database moves from projects to tags (and its references on to projects) once, keeping every task, run and link', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-tags-'));
  const file = path.join(dir, 'old.db');
  oldDb(file);
  const db = openDb(file);
  const tagsOf = (ref) => getTask(db, ref).tags.map((x) => `${x.kind}:${x.name}`);
  assert.deepEqual(tagsOf('SC-1'), ['brand:Sample Co']);
  assert.deepEqual(tagsOf('SC-2'), ['brand:Sample Co']);
  // The old projects came back as projects: tags first (2020), then projects again (2026).
  assert.equal(getTask(db, 'SC-1').project.name, 'Content');
  assert.equal(getTask(db, 'SC-2').project.name, 'Acme client');
  assert.equal(getTask(db, 'SYS-1').project.name, 'Other');
  assert.deepEqual(tagsOf('SYS-1'), ['brand:Systems']); // "Unsorted" says nothing
  assert.equal(findTag(db, 'Empty project'), null); // an empty project makes no tag
  assert.equal(getTask(db, 'SC-2').updated_at, 6);
  assert.equal(db.prepare('SELECT task_id FROM task_runs').get().task_id, 2);
  assert.ok(db.prepare("PRAGMA table_info(projects)").all().some((c) => c.name === 'ongoing')); // the new table, not the old one
  assert.ok(!db.prepare('PRAGMA table_info(tasks)').all().some((c) => c.name === 'project_id'));
  assert.ok(!db.prepare('PRAGMA table_info(task_types)').all().some((c) => c.name === 'project_id'));
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'tasks_status'").get());
  const links = db.prepare('SELECT l.project_id, group_concat(tg.name) AS n FROM project_link_tags l JOIN tags tg ON tg.id = l.tag_id GROUP BY l.project_id ORDER BY l.project_id').all().map((r) => [r.project_id, r.n.split(',').sort().join('+')]);
  assert.deepEqual(links, [[1, 'Sample Co'], [2, 'Sample Co'], [3, 'Systems'], [4, 'Sample Co']]);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.close();
  // Opening again changes nothing.
  const again = openDb(file);
  assert.equal(again.prepare('SELECT COUNT(*) n FROM task_tags').get().n, 3); // the brand tags; the references became projects
  assert.equal(again.prepare('SELECT COUNT(*) n FROM task_projects').get().n, 3);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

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

test('pages filter by tags from the URL; links keep the filter', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Sample SEO task', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', tags: ['Content'], title: 'Sample content task', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', tags: ['SEO'], title: 'Other SEO task', brief: 'b', start: false });
  const html = await (await fetch(`${base}/?tags=sample-co,seo`)).text();
  assert.match(html, /Sample SEO task/);
  assert.doesNotMatch(html, /Sample content task|Other SEO task/);
  assert.match(html, /href="\/t\/SC-1\?tags=sample-co,seo"/); // opening a task keeps the filter
  assert.match(html, /class="chip k-work on"[^>]*>.*SEO/); // the chip is on, with its x
  assert.match(html, /href="\/\?tags=sample-co" class="chip k-work on"/); // tapping it takes it off
  assert.match(html, /<div class="filters">/);
  assert.doesNotMatch(html, /<span class="tag k-work">SEO<\/span>/); // the filter's own tags aren't repeated on rows
  // Lists show only the workspace tile (named on hover), never a row of text tags; a list
  // filtered to a workspace doesn't repeat it.
  const plain = await (await fetch(`${base}/?tags=seo`)).text();
  assert.match(plain, /<span class="ws-marks" title="Sample Co"><span class="ws-icon ws-xs" style="--ws:#[0-9a-f]{6}"/);
  assert.match(plain, /<span class="ws-marks" title="Harbour Coffee">/);
  assert.doesNotMatch(plain, /class="tag k-/);
  const unfiltered = await (await fetch(`${base}/`)).text();
  assert.match(unfiltered, /<span class="ws-marks" title="Sample Co">/);
  assert.doesNotMatch(unfiltered, /class="tag k-work"/);
  const filteredWs = await (await fetch(`${base}/?tags=sample-co`)).text();
  assert.doesNotMatch(filteredWs, /class="ws-marks" title="Sample Co"/);
  const task = await (await fetch(`${base}/t/SC-1?tags=sample-co,seo`)).text();
  assert.match(task, /class="back" href="\/\?tags=sample-co,seo"/);
  // On the task page the workspace pill looks like the workspace in the sidebar: its icon tile
  // and its colour.
  assert.match(task, /<nav class="crumb task-tags"[^>]*><span class="tags"><a class="tag k-brand" style="--ws:#[0-9a-f]{6}" href="\/\?tags=sample-co"><span class="ws-icon ws-xs[^"]*" style="--ws:#[0-9a-f]{6}"[^>]*>.*?<\/span><span>Sample Co<\/span><\/a><a class="tag k-work" href="\/\?tags=seo">SEO<\/a>/);
  const live = await (await fetch(`${base}/live-list?path=${encodeURIComponent('/t/SC-1?tags=seo')}`)).json();
  assert.match(live.list, /Other SEO task/);
  assert.doesNotMatch(live.list, /Sample content task/);
  assert.equal(live.counts.total, 0);
  // Matched words are marked: read the text without the marks.
  const search = (await (await fetch(`${base}/search?q=task&tags=hc`)).text()).replace(/<\/?mark>/g, "");
  assert.match(search, /Other SEO task/);
  assert.doesNotMatch(search, /Sample SEO task/);
  assert.match(search, /name="tags" value="harbour-coffee"/);
  const routines = await (await fetch(`${base}/routines?tags=content`)).text();
  assert.match(routines, /Journalist requests/);
  assert.doesNotMatch(routines, /Nightly health check/);
  const all = await (await fetch(`${base}/tags?tags=seo&from=/routines`)).text();
  assert.match(all, /href="\/routines\?tags=seo,sample-co"/);
  const none = await (await fetch(`${base}/?tags=personal`)).text();
  assert.match(none, /No tasks with these tags/);
  assert.match(none, /href="\/static\/v\/dev\/app\.css"/); // from the build's folder, so a new release is fetched at once
});

test('the menu lists workspaces only, on a computer and a phone; tags are filtered from the lists', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Sample SEO task', brief: 'b', start: false });
  const get = async (p) => (await fetch(`${base}${p}`)).text();
  const cut = (html, from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));
  const side = (html) => cut(html, '<aside class="side">', '</aside>');
  const row = (html) => cut(html, '<nav class="chips"', '</nav>');
  for (const p of ['/', '/routines', '/processes', '/?tags=seo']) {
    const s = side(await get(p));
    assert.match(s, />Sample Co</, `${p}: the workspaces stay`);
    assert.equal(s.split('class="side-h"').length - 1, 1, `${p}: one heading, Workspaces, and no empty one`);
    assert.doesNotMatch(s, />(SEO|Content|Work|References|More)</, `${p}: no tags, their headings or More`);
  }
  assert.doesNotMatch(row(await get('/')), /k-work|>More</, 'nor in the phone row');
  // While a tag filters, the phone row shows it, so it can be taken off there.
  assert.match(row(await get('/?tags=seo')), /href="\/" class="chip k-work on" aria-label="Remove the SEO filter"/);
  // Filter opens every tag, for the list it was opened from.
  assert.match(await get('/'), /class="filter-link" href="\/tags\?from=%2F"/);
  assert.match(await get('/?tags=seo'), /class="filter-link" href="\/tags\?tags=seo&from=%2F"/);
  assert.match(await get('/routines'), /class="filter-link" href="\/tags\?from=%2Froutines"/);
  assert.match(await get('/tags?from=/'), /href="\/\?tags=seo" class="chip k-work"/);
  assert.match(await get('/tags?from=/processes'), /href="\/processes\?tags=seo" class="chip k-work"/);
  assert.doesNotMatch(await get('/tags?from=//evil.example'), /evil/);
});

test('compact pills: home brand, then work and references, then other brands', async () => {
  const { tagPills } = await import('../src/views.js');
  const t = (name, kind) => ({ name, kind, slug: name.toLowerCase() });
  const tags = [t('Home', 'brand'), t('Other', 'brand'), t('Third', 'brand'), t('Client', 'ref'), t('SEO', 'work')];
  assert.match(tagPills(tags, { max: 3 }), />Home<.*>SEO<.*>Client<.*>\+2</);
  assert.match(tagPills(tags.slice(1), { max: 2, skip: 'other' }), />SEO<.*>Client<.*>\+1</);
  assert.match(tagPills(tags), />Home<.*>Other<.*>Third<.*>Client<.*>SEO</); // full lists keep their order
});
