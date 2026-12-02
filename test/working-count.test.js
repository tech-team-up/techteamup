import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, listTasks } from '../src/db.js';
import { overview } from '../src/projects.js';
import { inboxHtml, projectChatTop } from '../src/views.js';

// Every task is a task, however it was made (routine, Ask box, by hand, by a helper). The
// Working count showed 8 while its list showed 10: the routine runs waiting in the line were listed
// but never counted. Every count must cover the same set as the list it heads.

function seed(db) {
  db.prepare("INSERT OR IGNORE INTO brands (id, key, name) VALUES (1, 'SYS', 'Systems')").run();
  const add = (id, status, extra = {}) =>
    db.prepare('INSERT INTO tasks (id, ref, brand_id, task_type_id, run_key, title, status, priority, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, \'normal\', 0, 0)').run(id, `SYS-${id}`, extra.typeId ?? null, extra.runKey ?? null, `Task ${id}`, status);
  db.prepare("INSERT INTO task_types (id, name, cron_job_id, enabled) VALUES (7, 'Inbox tidy', 'job7', 1)").run();
  add(1, 'working'); // made by hand
  add(2, 'working', { typeId: 7, runKey: 'job7:1' }); // a routine run already going: a task row
  add(3, 'working');
  add(4, 'done'); // the owner wrote to it; it waits in line as Done
}

const routineWaiter = (position, typeId = 7, title = 'Inbox tidy') => ({ position, priority: 'normal', routine: { typeId, title, href: `/type/${typeId}`, sessionId: `cron_${typeId}_${position}` } });

function workingTab(db, line) {
  const places = new Map(line.filter((w) => !w.routine).map((w) => [w.taskId, w]));
  const placeOf = (t) => places.get(t.id) || null;
  const ids = line.filter((w) => !w.routine).map((w) => w.taskId);
  const lineTasks = ids.length ? listTasks(db, { ids, limit: ids.length }) : [];
  const working = listTasks(db, { status: 'working' });
  const html = inboxHtml({ groups: { working, needs_you: [], waiting: [], done: listTasks(db, { status: 'done' }), review: [] }, counts: { working: working.length }, tab: 'working', optionsOf: () => [], nowOf: () => null, placeOf, lineTasks, lineRoutines: line.filter((w) => w.routine) });
  const count = Number(html.match(/id="tab-working"[^>]*>.*?<span class="tab-n">(\d+)<\/span>/)[1]);
  const panel = html.slice(html.indexOf('data-panel="working"'), html.indexOf('data-panel="waiting"'));
  const rows = (panel.match(/<a class="row[ "]/g) || []).length;
  return { count, rows };
}

test('the Working count is the number of rows the Working list shows, routine runs included', () => {
  const db = openDb(':memory:');
  seed(db);
  const line = [{ taskId: 3, position: 1, priority: 'normal' }, routineWaiter(2), { taskId: 4, position: 3, priority: 'normal' }, routineWaiter(4)];
  const tab = workingTab(db, line);
  assert.equal(tab.rows, 6, 'three Working tasks (one a routine run), the Done task in line and two routine runs in line');
  assert.equal(tab.count, tab.rows, 'the count matches the list');

  // Only routine runs waiting, nothing else: still counted.
  const db2 = openDb(':memory:');
  db2.prepare("INSERT OR IGNORE INTO brands (id, key, name) VALUES (1, 'SYS', 'Systems')").run();
  const onlyRoutines = workingTab(db2, [routineWaiter(1), routineWaiter(2)]);
  assert.equal(onlyRoutines.rows, 2);
  assert.equal(onlyRoutines.count, 2);
});

test('a project counts the routine runs and tasks waiting in its line as open tasks, on the Overview and its page', () => {
  const db = openDb(':memory:');
  seed(db);
  db.prepare("INSERT INTO projects (id, brand_id, name, slug, status, created_at, updated_at) VALUES (5, 1, 'TechTeamUp', 'techteamup', 'active', 0, 0)").run();
  for (const id of [1, 2, 4]) db.prepare('INSERT INTO task_projects (task_id, project_id) VALUES (?, 5)').run(id);
  db.prepare('INSERT INTO type_projects (type_id, project_id) VALUES (7, 5)').run();
  const line = [routineWaiter(1), { taskId: 4, position: 2, priority: 'normal' }, routineWaiter(3, 99, 'Another project')];

  const before = overview(db).byId.get(5).open;
  assert.equal(before, 2, 'two open task rows');
  assert.equal(overview(db, { line }).byId.get(5).open, 4, 'plus its routine run and its Done task waiting in line');

  const places = new Map([[4, line[1]]]);
  const open = listTasks(db, { project: 'techteamup' }).filter((t) => t.status !== 'done');
  const html = projectChatTop({ p: { name: 'TechTeamUp', slug: 'techteamup', brand_name: 'Systems', coming: [], ...overview(db, { line }).byId.get(5) }, open, routines: [{ id: 7, name: 'Inbox tidy' }], placeOf: (t) => places.get(t.id) || null, lineRoutines: line.filter((w) => w.routine), lineTasks: listTasks(db, { ids: [4] }) });
  assert.match(html, /4 open tasks/);
  assert.match(html, /In line \(2\)/);
});
