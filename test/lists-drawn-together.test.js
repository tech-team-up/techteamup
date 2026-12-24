// The app froze for a second when a routine run was filed as a task: the change made every open page
// ask for its list, the requests came in together, and each page's list (0.2-0.3 s on live data, 0.8 s
// with a workspace filter) was drawn from scratch one straight after another. Twelve pages held the
// thread for over two seconds, though the pages differed only in the tab open and the task selected.
// Now what the inbox shows is read and drawn once per change for all of them, a list under a filter no
// longer reads every task that ever had the tag, and pages asked for together are drawn one per pass of
// the event loop. This pins it by counting reads and passes, never by timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup } from './helpers.js';

const DONE = 40;

// The app over a small set of tasks, counting the full task rows it reads.
async function serve(t) {
  const ctx = setup();
  const { db, tasks } = ctx;
  const refs = [];
  for (let i = 0; i < DONE + 5; i++) refs.push((await tasks.create({ brand: 'HC', project: 'Shop', title: `Job ${i}`, brief: 'b', start: false })).ref);
  const set = db.prepare('UPDATE tasks SET status = ?, needs = ?, updated_at = ? WHERE ref = ?');
  const at = Date.now() - 3 * 86_400_000;
  refs.forEach((ref, i) => set.run(i < DONE ? 'done' : ['needs_you', 'review', 'waiting', 'working', 'working'][i - DONE], i === DONE ? 'Pick one' : '', at + i * 1000, ref));
  const read = { rows: 0 };
  const counted = new WeakSet(); // the app keeps its statements: count each once
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (/AS used_cost/.test(sql) && !counted.has(st)) {
      counted.add(st);
      const all = st.all.bind(st);
      st.all = (...a) => {
        const r = all(...a);
        read.rows += r.length;
        return r;
      };
    }
    return st;
  };
  const app = createApp({ db, tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const port = server.address().port;
  const list = async (path, tab = 'needs_you') => (await (await fetch(`http://127.0.0.1:${port}/live-list?path=${encodeURIComponent(path)}&tab=${tab}`)).json()).list;
  const changed = () => tasks.hub.emit('any', { type: 'task' });
  return { ...ctx, refs, read, port, list, changed };
}

test('one change: pages on different tabs and tasks share one reading of the inbox', async (t) => {
  const { refs, read, list, changed } = await serve(t);
  changed();
  await list('/');
  assert.ok(read.rows >= DONE + 5, `the first page reads the tasks it lists (${read.rows})`);
  read.rows = 0;
  await list('/', 'done');
  await list('/', 'runs');
  for (const ref of [refs[0], refs[DONE], refs[DONE + 1], refs[DONE + 4]]) await list(`/t/${ref}`, 'working');
  assert.equal(read.rows, 0, `six more pages after the same change read ${read.rows} task rows again`);
  changed();
  await list(`/t/${refs[0]}`);
  assert.ok(read.rows > 0, 'the next change is read');
});

test('a shared list is the list the page would have drawn for itself, with its own task selected', async (t) => {
  const { refs, list, changed } = await serve(t);
  const plain = (html) => html.replace(/<time[^>]*>[^<]*<\/time>/g, '<time>');
  for (const [path, tab] of [['/', 'done'], ['/', 'waiting'], ...[0, DONE, DONE + 1, DONE + 2, DONE + 3].map((i) => [`/t/${refs[i]}`, 'needs_you'])]) {
    changed();
    const own = plain(await list(path, tab)); // nothing kept: drawn for this page alone
    changed();
    await list(`/t/${refs[DONE + 4]}`, 'working'); // another page's list first
    const shared = plain(await list(path, tab));
    assert.equal(shared, own, `${path} on ${tab}`);
    assert.equal((shared.match(/class="(row|card)[^"]* sel\b/g) || []).length, path === '/' ? 0 : 1, `${path}: one task selected`);
  }
});

test('a list under a tag filter reads each task it shows once, not every task with the tag again', async (t) => {
  const { read, list, changed, db } = await serve(t);
  const slug = db.prepare("SELECT tg.slug FROM tags tg JOIN brands b ON b.id = tg.brand_id WHERE b.key = 'HC'").get().slug;
  changed();
  read.rows = 0;
  assert.match(await list(`/?tags=${slug}`), /Job 1/);
  // The two Working ones are looked at once more, to choose the tab the list opens on.
  assert.ok(read.rows <= DONE + 7, `${read.rows} task rows read for ${DONE + 5} tasks`);
});

test('pages asked for together are each drawn on their own pass of the event loop', async (t) => {
  const { db, port, changed } = await serve(t);
  const slugs = db.prepare("SELECT slug FROM tags WHERE kind = 'brand' ORDER BY id LIMIT 4").all().map((r) => r.slug);
  assert.ok(slugs.length >= 3, 'several workspaces, so several different lists');
  const socks = await Promise.all(slugs.map(() => new Promise((r, no) => {
    const s = net.connect(port, '127.0.0.1', () => r(s)).on('error', no);
  })));
  const ask = (s, path) => s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
  const answered = (s) => new Promise((r) => s.once('data', r));
  await Promise.all(socks.map((s) => (ask(s, '/healthz'), answered(s)))); // every connection taken by the app
  await new Promise((r) => setTimeout(r, 50));
  changed();
  // Which pass of the loop each list's own reading of its workspace ran in.
  let pass = 0;
  let spin = true;
  const turn = () => spin && setImmediate(() => (pass++, turn()));
  turn();
  const passes = [];
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (/COUNT\(\*\) AS n FROM tasks t WHERE t\.status IN \('needs_you', 'review'\)/.test(sql)) passes.push(pass);
    return prepare(sql);
  };
  const all = Promise.all(socks.map(answered));
  socks.forEach((s, i) => ask(s, `/live-list?path=${encodeURIComponent(`/w/${slugs[i]}`)}`));
  // All of them are waiting by the time the thread is free again, as after any stretch of work.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  await all;
  spin = false;
  db.prepare = prepare;
  socks.forEach((s) => s.destroy());
  assert.ok(new Set(passes).size >= slugs.length, `${slugs.length} lists were drawn in ${new Set(passes).size} passes of the loop`);
});

test("reading an open task again tells the other pages only when it takes the task's new mark off", async (t) => {
  const { db, tasks, refs } = await serve(t);
  const task = getTask(db, refs[DONE + 4]);
  const seen = [];
  tasks.hub.on('any', (m) => m.type === 'seen' && seen.push(m.taskId));
  for (let i = 0; i < 5; i++) tasks.markSeen(task.id);
  assert.deepEqual(seen, [task.id]);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 60_000, task.id);
  tasks.markSeen(task.id);
  assert.equal(seen.length, 2, 'news on the task: told again');
});
