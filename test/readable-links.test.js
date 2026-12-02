// Readable links: routines, runs, groups of runs and errors open at
// /<things>/<code>/<words>; the old addresses keep working and redirect there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { createErrorLog } from '../src/errors.js';
import { runInstructions } from '../src/tasks.js';
import { CODE_ALPHABET, errorHref, isLinkCode, newCode, routineHref, runGroupHref, runGroupKey, runHref, runWords, slugify } from '../src/links.js';
import { quiet, setup } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const errors = createErrorLog({ db: ctx.db, build: 'test' });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, errors, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const go = async (p) => {
    const r = await fetch(base + p, { redirect: 'manual' });
    return { status: r.status, loc: r.headers.get('location'), body: await r.text() };
  };
  return { ...ctx, errors, base, go };
}

const NOW = Date.now() / 1000;

test('codes: 6 characters from 30 letters and digits with no look-alikes; read in any case', () => {
  assert.equal(CODE_ALPHABET.length, 30);
  assert.doesNotMatch(CODE_ALPHABET, /[01ilou]/);
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const c = newCode();
    assert.ok(isLinkCode(c), c);
    seen.add(c);
  }
  assert.ok(seen.size > 1990, 'random, not a counter');
  assert.ok(isLinkCode('K7M2QX'));
  for (const bad of ['k7m2q', 'k7m2qxx', 'k7m2q0', 'k7m2ql', 'abc-de', '', null, '123']) assert.equal(isLinkCode(bad), false, String(bad));
});

test('words: lower-case ASCII from the name, task refs dropped, cut at a word break', () => {
  assert.equal(slugify('AppSumo deal watch (SYS-49)'), 'appsumo-deal-watch');
  assert.equal(slugify("Priya's notes watcher"), 'priyas-notes-watcher');
  assert.equal(slugify('Quora + Reddit daily (all brands, mentions)'), 'quora-reddit-daily-all-brands-mentions');
  assert.equal(slugify('Café & Crème'), 'cafe-and-creme');
  const long = slugify('Robot Alex artwork jobs for the Harbour Coffee order pages and every other long thing we do');
  assert.ok(long.length <= 60 && !long.endsWith('-'), long);
  assert.ok('robot-alex-artwork-jobs-for-the-harbour-coffee-order-pages-and-every'.startsWith(long));
});

test('path builders: routine, its chat, error, run, groups of runs; no code yet = the old address', () => {
  const tt = { id: 457, link_code: 'k7m2qx', name: 'AppSumo deal watch (SYS-49)' };
  assert.equal(routineHref(tt), '/routines/k7m2qx/appsumo-deal-watch');
  assert.equal(routineHref(tt, { chat: true }), '/routines/k7m2qx/appsumo-deal-watch/chat');
  assert.equal(routineHref({ id: 3, link_code: 'h4pw9d', name: 'Chat' }), '/routines/h4pw9d/chat-routine', 'a routine called Chat is not its own chat page');
  assert.equal(routineHref({ id: 457, link_code: null, name: 'x' }), '/type/457');
  assert.equal(errorHref({ id: 342, link_code: 'b2c3d4', message: 'task_update: No task ZHT-2.' }), '/errors/b2c3d4/task-update-no-task');
  assert.equal(errorHref({ id: 342, link_code: null, message: 'x' }), '/errors/342');
  const run = { session_id: 'local-abc', link_code: 'h4pw9d', name: 'Inbox action and tidy (hourly 8am-6pm)', started_at: Date.UTC(2026, 10, 20, 18, 0) / 1000 };
  assert.equal(runWords(run), 'inbox-action-and-tidy-hourly-8am-6pm-20-nov');
  assert.equal(runHref(run), '/runs/h4pw9d/inbox-action-and-tidy-hourly-8am-6pm-20-nov');
  assert.equal(runWords({ name: 'Sample Co - reply drafts for Jordan (SC-140) · Nov 20 18:45', started_at: run.started_at }), 'sample-co-reply-drafts-for-jordan-20-nov');
  assert.equal(runHref({ session_id: 'local-abc', link_code: null }), '/run/local-abc');
  assert.equal(runGroupHref('none:main:step_labels'), '/runs/main-step-labels');
  assert.equal(runGroupHref('ask'), '/runs/ask');
  assert.equal(runGroupKey('main-step-labels'), 'none:main:step_labels');
  assert.equal(runGroupKey('none:main:step_labels'), 'none:main:step_labels');
  assert.equal(runGroupKey('ask'), 'ask');
  assert.equal(runGroupKey('k7m2qx'), null);
  assert.equal(runGroupKey('../x'), null);
});

test('every routine, error and run gets a code: backfilled, and on insert through the triggers', () => {
  const db = openDb(':memory:');
  for (const t of ['task_types', 'error_groups']) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    assert.ok(cols.includes('link_code'), t);
  }
  const id = db.prepare('INSERT INTO task_types (name) VALUES (?)').run('Daily social post').lastInsertRowid;
  const code = db.prepare('SELECT link_code FROM task_types WHERE id = ?').get(id).link_code;
  assert.ok(isLinkCode(code), code);
  db.prepare("INSERT OR IGNORE INTO task_types (name, cron_job_id) VALUES ('Job', 'j1')").run();
  db.prepare("INSERT OR IGNORE INTO task_types (name, cron_job_id) VALUES ('Job', 'j1')").run(); // ignored insert: no error
  db.prepare("INSERT INTO runs (session_id, agent, started_at) VALUES ('s1', 'main', 1)").run();
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at) VALUES ('s1', 'j1', 1)").run();
  db.prepare("INSERT INTO cron_runs (session_id, cron_job_id, started_at) VALUES ('s2', 'j1', 1)").run();
  const links = db.prepare('SELECT * FROM run_links ORDER BY session_id').all();
  assert.deepEqual(links.map((l) => l.session_id), ['s1', 's2'], 'one code per run, in both tables');
  assert.ok(links.every((l) => isLinkCode(l.link_code)));
});

test('the backfill fills existing rows when the app starts', async () => {
  const fs = await import('node:fs');
  const path = `${process.env.TMPDIR || '/tmp'}/ttu-links-${process.pid}.db`;
  try {
    const db = openDb(path);
    db.prepare("INSERT INTO runs (session_id, agent, started_at) VALUES ('old-run', 'main', 1)").run();
    db.prepare('INSERT INTO task_types (name) VALUES (?)').run('x');
    db.exec('DELETE FROM run_links; UPDATE task_types SET link_code = NULL');
    db.close();
    const db2 = openDb(path);
    assert.equal(db2.prepare('SELECT COUNT(*) n FROM task_types WHERE link_code IS NULL').get().n, 0);
    assert.ok(isLinkCode(db2.prepare("SELECT link_code FROM run_links WHERE session_id = 'old-run'").get()?.link_code));
    db2.close();
  } finally {
    for (const f of [path, `${path}-wal`, `${path}-shm`]) fs.rmSync(f, { force: true });
  }
});

test('routine pages: the code opens it in any case with any words; old /type links redirect; junk and nothing 404 alike', async (t) => {
  const { db, go } = await serve(t);
  const id = db.prepare("INSERT INTO task_types (name, cron_job_id, enabled, schedule) VALUES ('Inbox tidy (SYS-1)', 'job1', 1, 'every 1h')").run().lastInsertRowid;
  const code = db.prepare('SELECT link_code FROM task_types WHERE id = ?').get(id).link_code;
  const href = `/routines/${code}/inbox-tidy`;
  const page = await go(href);
  assert.equal(page.status, 200);
  assert.match(page.body, /Inbox tidy/);
  assert.match(page.body, new RegExp(`href="${href}/chat"`), 'its chat link is readable');
  assert.equal((await go(`/type/${id}`)).loc, href);
  assert.equal((await go(`/type/${id}?tags=sample-co`)).loc, `${href}?tags=sample-co`, 'other query kept');
  assert.equal((await go(`/type/${id}/chat`)).loc, `${href}/chat`);
  assert.equal((await go(`/routines/${code.toUpperCase()}/old-words`)).loc, href, 'capitals and stale words corrected');
  assert.equal((await go(`/routines/${code}`)).loc, href);
  assert.equal((await go(`/routines/${code}/chat`)).loc, `${href}/chat`);
  assert.equal((await go(`${href}/chat`)).status, 200);
  const nope = await go('/routines/zzzzzz/x');
  const junk = await go('/routines/not-a-code/x');
  const old = await go('/type/99999');
  assert.deepEqual([nope.status, junk.status, old.status], [404, 404, 404]);
  // The same, but for the script nonce every response has its own of.
  const noNonce = (s) => String(s).replace(/ nonce="[^"]+"/g, '');
  assert.equal(noNonce(nope.body), noNonce(junk.body), 'no such and junk answer the same');
  // Renamed: the code stays, the words follow, the old words still open it.
  db.prepare("UPDATE task_types SET name = 'Inbox sweep' WHERE id = ?").run(id);
  assert.equal((await go(href)).loc, `/routines/${code}/inbox-sweep`);
  // The live list refresh knows the new address.
  const live = JSON.parse((await go(`/live-list?path=${encodeURIComponent(`/routines/${code}/inbox-sweep`)}`)).body);
  assert.ok(live.list && live.list.includes('Inbox sweep'));
  // Lists link the readable form.
  const routines = await go('/routines');
  assert.match(routines.body, new RegExp(`href="/routines/${code}/inbox-sweep"`));
  assert.doesNotMatch(routines.body, /href="\/type\/\d+"/);
});

test('run pages: /runs/<code>/<words>; old /run/<session id> redirects; groups read as words', async (t) => {
  const { db, go } = await serve(t);
  db.prepare("INSERT INTO task_types (name, cron_job_id) VALUES ('Daily social post', 'job7')").run();
  const sid = 'local-' + 'a'.repeat(64);
  db.prepare('INSERT INTO cron_runs (session_id, cron_job_id, started_at, title) VALUES (?, ?, ?, ?)').run(sid, 'job7', NOW - 60, '');
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, owner_kind, owner_key) VALUES (?, 'main', 'cron', '', ?, ?, 'routine', 'routine:1')").run(sid, sid, NOW - 60);
  const code = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?').get(sid).link_code;
  const old = await go(`/run/${sid}`);
  assert.equal(old.status, 302);
  assert.match(old.loc, new RegExp(`^/runs/${code}/daily-social-post-\\d{1,2}-[a-z]{3}$`));
  const page = await go(old.loc);
  assert.equal(page.status, 200);
  assert.match(page.body, /Daily social post/);
  assert.equal((await go(`/runs/${code.toUpperCase()}/whatever`)).loc, old.loc);
  assert.equal((await go(`/runs/${code}`)).loc, old.loc);
  const a = await go('/runs/zzzzzz/x');
  const b = await go('/run/no-such-run-here');
  assert.deepEqual([a.status, b.status], [404, 404]);
  // A group of runs tied to no task.
  const g = 'local-' + 'b'.repeat(64);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, owner_kind, owner_key) VALUES (?, 'main', 'api_server', 'Step wording', ?, ?, 'none', 'none:main:step_labels')").run(g, g, NOW - 30);
  assert.equal((await go('/runs/none%3Amain%3Astep_labels')).loc, '/runs/main-step-labels');
  const group = await go('/runs/main-step-labels');
  assert.equal(group.status, 200);
  const gcode = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?').get(g).link_code;
  assert.match(group.body, new RegExp(`href="/runs/${gcode}/step-wording-\\d{1,2}-[a-z]{3}"`), 'its runs link the readable form');
  // Untitled runs are named after what they belong to: the group, the routine.
  const u = 'local-' + 'e'.repeat(64);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, owner_kind, owner_key) VALUES (?, 'main', 'step_labels', '', ?, ?, 'none', 'none:main:step_labels')").run(u, u, NOW - 20);
  assert.match((await go(`/run/${u}`)).loc, /^\/runs\/[2-9a-hjkmnp-tv-z]{6}\/step-labels-\d{1,2}-[a-z]{3}$/);
  const rid = db.prepare("SELECT id FROM task_types WHERE cron_job_id = 'job7'").get().id;
  const v = 'local-' + 'f'.repeat(64);
  db.prepare("INSERT INTO runs (session_id, agent, source, title, root_id, started_at, owner_kind, owner_id, owner_key) VALUES (?, 'main', 'cron', '', ?, ?, 'routine', ?, ?)").run(v, v, NOW - 20, rid, `routine:${rid}`);
  assert.match((await go(`/run/${v}`)).loc, /\/daily-social-post-\d{1,2}-[a-z]{3}$/);
  assert.equal((await go('/runs/ask')).status, 200);
  assert.equal((await go('/runs/main-nothing-here')).status, 404);
  // The Runs tab links the group's readable address.
  const tab = await go('/?tab=runs');
  assert.doesNotMatch(tab.body, /\/runs\/none%3A/);
});

test('error pages: /errors/<code>/<words>; old /errors/<id> redirects', async (t) => {
  const { db, errors, go } = await serve(t);
  errors.record({ source: 'server', kind: 'route', message: 'task_update: No task ZHT-2.' });
  const g = db.prepare('SELECT id, link_code FROM error_groups').get();
  assert.ok(isLinkCode(g.link_code));
  const href = `/errors/${g.link_code}/task-update-no-task`;
  assert.equal((await go(`/errors/${g.id}`)).loc, href);
  assert.equal((await go(`/errors/${g.link_code.toUpperCase()}/old`)).loc, href);
  const page = await go(href);
  assert.equal(page.status, 200);
  assert.match(page.body, /No task ZHT-2/);
  assert.match((await go('/errors')).body, new RegExp(`href="${href}"`));
  assert.equal((await go('/errors/zzzzzz/x')).status, 404);
  assert.equal((await go('/errors/99999')).status, 404);
});

test("a task row and a routine chat's instructions use the routine's readable address", async (t) => {
  const { db, tasks, go } = await serve(t);
  const id = db.prepare("INSERT INTO task_types (name, cron_job_id) VALUES ('Weekly report', 'job9')").run().lastInsertRowid;
  const code = db.prepare('SELECT link_code FROM task_types WHERE id = ?').get(id).link_code;
  const { ref } = await tasks.create({ title: 'One run', brand: 'SC', task_type: 'Weekly report' });
  db.prepare('UPDATE tasks SET task_type_id = ? WHERE ref = ?').run(id, ref);
  const page = await go(`/t/${ref}`);
  assert.match(page.body, new RegExp(`class="type-link" href="/routines/${code}/weekly-report"`));
  const chatText = runInstructions({ id: 1, ref: 'RCHAT-1', title: 'Chat', status: 'chat', task_type_id: id, type_name: 'Weekly report', type_code: code, tags_json: '[]' }, 'https://app.test', { routine: { id, name: 'Weekly report', link_code: code } });
  const text = Array.isArray(chatText) ? chatText.join('\n') : String(chatText);
  assert.match(text, new RegExp(`https://app.test/routines/${code}/weekly-report/chat`));
  assert.doesNotMatch(text, /\/type\/\d/);
});
