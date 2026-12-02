// The app used to freeze while every open page refreshed its list. Every change on the 'any' hub
// made every open page fetch GET /live-list, and each fetch rendered the whole ~500 KB list again
// (about 0.2 s of the app's only thread): measured live, 174 broadcasts and 17 full renders in 90 s
// from a couple of open pages, 3.6 s of the app's 12 s of work. Most broadcasts were a run's
// step-by-step progress ('event', 405 of 456 in two minutes), which no list needs: the lists keep
// their "Now:" line current on their own 15 s refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

// Counts every statement the database runs, so a test can see how much work a request did.
function counted(db) {
  const n = { execs: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const s = prepare(sql);
    for (const m of ['all', 'get', 'run', 'iterate']) {
      const f = s[m].bind(s);
      s[m] = (...a) => {
        n.execs++;
        return f(...a);
      };
    }
    return s;
  };
  return n;
}

async function serve(t) {
  const ctx = setup();
  const n = counted(ctx.db);
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, n, base: `http://127.0.0.1:${server.address().port}` };
}

const list = async (base, q = '') => (await fetch(`${base}/live-list?path=%2F${q}`)).json();
// The statements one request ran.
async function cost(n, fn) {
  const before = n.execs;
  const out = await fn();
  return { out, execs: n.execs - before };
}

test('one change, many open pages: the list is rendered once and shared', async (t) => {
  const { base, tasks, n } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Shared list task', brief: 'b', start: false });
  await list(base);
  tasks.hub.emit('any', { type: 'task' });
  // The first page after the change renders it; that render costs many statements.
  const first = await cost(n, () => list(base));
  assert.match(first.out.list, /Shared list task/);
  assert.ok(first.execs > 5, `a render runs the list queries (${first.execs})`);
  // Four more open pages fetch the same list after the same change: none renders it again.
  for (let i = 0; i < 4; i++) {
    const again = await cost(n, () => list(base));
    assert.equal(again.out.list, first.out.list);
    assert.ok(again.execs < first.execs / 3, `page ${i + 2} rendered the list again (${again.execs} statements, the first page ${first.execs})`);
  }
  // A page showing another list (a tab of its own, the overview) still gets its own.
  const done = await cost(n, () => list(base, '&tab=done'));
  assert.ok(done.execs > 5);
  const ov = await (await fetch(`${base}/live-list?path=%2Foverview`)).json();
  assert.ok(ov.list);
  // The next change is shown at once.
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Second task', brief: 'b', start: false });
  assert.match((await list(base)).list, /Second task/);
});

test('a list the page already has is not sent again', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'Kept', brief: 'b', start: false });
  const a = await list(base);
  assert.ok(a.list && a.v, 'the list comes with its version');
  tasks.hub.emit('any', { type: 'slots' });
  // Nothing in the list changed: the page keeps what it has, the counts still come.
  const b = await list(base, `&v=${encodeURIComponent(a.v)}`);
  assert.equal(b.list, null);
  assert.equal(b.v, a.v);
  assert.equal(b.counts.total, a.counts.total);
  // Changed: the new list comes.
  await tasks.create({ brand: 'HC', project: 'Shop', title: 'New one', brief: 'b', start: false });
  const c = await list(base, `&v=${encodeURIComponent(a.v)}`);
  assert.match(c.list, /New one/);
  assert.notEqual(c.v, a.v);
});

test('whatever the owner just did shows in the next list, even with no broadcast', async (t) => {
  const { base, tasks, db } = await serve(t);
  const task = await tasks.create({ brand: 'HC', project: 'Shop', title: 'Before', brief: 'b', start: false });
  assert.match((await list(base)).list, /Before/);
  db.prepare('UPDATE tasks SET title = ? WHERE ref = ?').run('After', task.ref);
  // Any owner request that changes something (a POST) is followed by a fresh list.
  await fetch(`${base}/nothing-here`, { method: 'POST' });
  assert.match((await list(base)).list, /After/);
});

test("a run's step-by-step progress is not broadcast to every page", async (t) => {
  const { base, tasks } = await serve(t);
  const ac = new AbortController();
  t.after(() => ac.abort());
  const r = await fetch(`${base}/events`, { signal: ac.signal });
  const reader = r.body.getReader();
  const got = [];
  const dec = new TextDecoder();
  let buf = '';
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value);
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) if (l.startsWith('data: ')) got.push(JSON.parse(l.slice(6)).type);
      }
    } catch {
      // aborted
    }
  })();
  await new Promise((res) => setTimeout(res, 100));
  for (let i = 0; i < 20; i++) tasks.hub.emit('any', { taskId: 1, type: 'event' });
  tasks.hub.emit('any', { taskId: 1, type: 'task' });
  tasks.hub.emit('any', { taskId: 1, type: 'run_end' });
  await new Promise((res) => setTimeout(res, 200));
  ac.abort();
  await reading;
  assert.deepEqual(got, ['hello', 'task', 'run_end']);
});
