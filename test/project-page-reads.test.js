// A project page froze the app for a second: its header read every task of the project in full
// (task row, tags, counts, run costs, question sets, grants), one at a time, then kept only the open
// ones, the five newest Done and those in the run line. A project of about 900 tasks, nearly all Done,
// took a second; the biggest held 3,400. The page now picks the
// tasks it shows from the indexes and reads only those. This pins it by the number of full task reads,
// never by timing, and checks the header still lists the same tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { createApp } from '../src/server.js';
import { fakeAgent, quiet, seed, tick } from './helpers.js';

// Counts full task rows read (getTaskById / getTask / the lists' TASK_SELECT), row by row.
function countTaskRows(db) {
  const seen = new WeakSet();
  const counter = { n: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!seen.has(st) && /AS used_cost/.test(sql)) {
      seen.add(st);
      const get = st.get.bind(st);
      const all = st.all.bind(st);
      st.get = (...a) => {
        const r = get(...a);
        if (r) counter.n++;
        return r;
      };
      st.all = (...a) => {
        const r = all(...a);
        counter.n += r.length;
        return r;
      };
    }
    return st;
  };
  return counter;
}

const DONE = 60;

test('a project page reads only the tasks its header shows, however many Done tasks the project holds', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const tasks = createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000, slotsOn: true });
  t.after(() => tasks.stop());
  const base0 = Date.parse('2026-12-01T09:00:00Z');
  const made = [];
  for (let i = 0; i < DONE + 3; i++) made.push(getTask(db, (await tasks.create({ brand: 'SYS', project: 'Platform', title: `Proj task ${String(i).padStart(2, '0')}`, brief: 'b', start: false })).ref));
  // Done ones, each a minute newer than the last; the last three stay open.
  const status = db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?');
  made.forEach((m, i) => status.run(i < DONE ? 'done' : ['needs_you', 'waiting', 'working'][i - DONE], base0 + i * 60_000, m.id));
  db.prepare("UPDATE tasks SET needs = 'Pick one' WHERE id = ?").run(made[DONE].id);
  // An old Done task waiting in the run line (the owner wrote to it under Hold all work).
  const inLine = made[3];
  await tasks.holdOn({ note: 'test' });
  const ctrl = new AbortController();
  tasks.slots.acquire({ id: inLine.id, ref: inLine.ref, priority: 'normal' }, { signal: ctrl.signal }).catch(() => {});
  t.after(() => ctrl.abort());
  await tick(5);
  assert.ok(tasks.slots.queue().some((w) => w.taskId === inLine.id), 'the old task is in the line');

  const app = createApp({ db, tasks, adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}/projects/platform`;
  assert.equal((await fetch(url)).status, 200); // the chat is made on first open
  const rows = countTaskRows(db);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const page = await res.text();
  // 3 open + 5 Done + 1 in line, plus the chat itself and the page's own few: far under the 63 held.
  assert.ok(rows.n <= 20, `${rows.n} full task rows read for a page showing 9 of ${DONE + 3} tasks`);

  const head = page.slice(page.indexOf('data-live-list'), page.indexOf('data-task-root'));
  const shown = (title) => head.includes(`>${title}<`) || head.includes(`${title}</`);
  // Every open task, the five newest Done, the one in line; no other Done task.
  for (const m of made.slice(DONE)) assert.ok(shown(m.title), `open task ${m.title} missing`);
  for (const m of made.slice(DONE - 5, DONE)) assert.ok(shown(m.title), `newest Done ${m.title} missing`);
  assert.ok(shown(inLine.title), 'the task in line is missing');
  assert.match(head, /In line <span class="sec-n">1<\/span>/);
  for (const m of made.slice(0, DONE - 5)) if (m.id !== inLine.id) assert.ok(!shown(m.title), `older Done ${m.title} shown`);
});

test('the header picks the same tasks the full read did, on a small project and a big one', async (t) => {
  const { projectTaskIds } = await import('../src/db.js');
  const db = openDb(':memory:');
  importSeed(db, seed);
  const tasks = createTaskService({ db, adapter: fakeAgent(), telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 60_000 });
  t.after(() => tasks.stop());
  let pid;
  // What the page kept when it read every task: open ones, the 5 newest Done, the ones in line.
  const expected = (lineIds) => {
    const all = db.prepare('SELECT t.id, t.status, t.updated_at FROM task_projects tp JOIN tasks t ON t.id = tp.task_id WHERE tp.project_id = ? ORDER BY tp.task_id').all(pid);
    const keep = new Set(all.filter((x) => ['needs_you', 'review', 'working', 'waiting'].includes(x.status)).map((x) => x.id));
    all.filter((x) => x.status === 'done').sort((a, b) => b.updated_at - a.updated_at).slice(0, 5).forEach((x) => keep.add(x.id));
    all.filter((x) => lineIds.includes(x.id)).forEach((x) => keep.add(x.id));
    return [...keep].sort((a, b) => a - b);
  };
  const add = async (n, st, at) => {
    for (let i = 0; i < n; i++) {
      const m = getTask(db, (await tasks.create({ brand: 'SYS', project: 'Platform', title: `T ${st} ${i}`, brief: 'b', start: false })).ref);
      db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(st, at + i * 1000, m.id);
    }
  };
  await add(3, 'done', 1_000);
  pid = db.prepare('SELECT project_id FROM task_projects ORDER BY task_id DESC LIMIT 1').get().project_id;
  await add(2, 'waiting', 9_000);
  // A task of another project is never picked.
  const other = getTask(db, (await tasks.create({ brand: 'SYS', title: 'Elsewhere', brief: 'b', start: false })).ref);
  db.prepare("UPDATE tasks SET status = 'done', updated_at = 99999999 WHERE id = ?").run(other.id);
  assert.deepEqual(projectTaskIds(db, pid, { lineIds: [other.id] }), expected([]));
  // Big project (more than the small-project limit): walked from the Done list instead.
  await add(1005, 'done', 50_000);
  await add(1, 'chat', 2_000_000);
  const firstDone = db.prepare("SELECT t.id FROM task_projects tp JOIN tasks t ON t.id = tp.task_id WHERE tp.project_id = ? AND t.status = 'done' ORDER BY t.id LIMIT 1").get(pid).id;
  const ids = projectTaskIds(db, pid, { lineIds: [firstDone, other.id] });
  assert.deepEqual(ids, expected([firstDone]));
  assert.equal(ids.length, 2 + 5 + 1);
});
