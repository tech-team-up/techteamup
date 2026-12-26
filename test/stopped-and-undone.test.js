import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createLater } from '../src/later.js';
import { createRepeats, setupRepeats } from '../src/repeats.js';
import { createUrgent } from '../src/urgent.js';
import { quiet, setup, tick, until } from './helpers.js';

// Stopped means stopped, and Undo takes back only its own change. The presses here land at the awkward
// moment: as the agent is being handed a turn, on a task just deleted, after somebody else has moved on.

const slowStart = (ctx, ms = 400) => {
  const real = ctx.adapter.startRun;
  ctx.adapter.startRun = async (a) => {
    await tick(ms);
    return real.call(ctx.adapter, a);
  };
  ctx.adapter.stopRun = async (id) => {
    ctx.adapter.status[id] = { status: 'cancelled' };
  };
};
const going = (ctx) => ctx.db.prepare("SELECT kind FROM task_runs WHERE status = 'running' AND kind != 'pause'").all();

async function serve(t, ctx, extra = {}) {
  const server = await new Promise((r) => {
    const s = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet, ...extra }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body = {}) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  return { base, post };
}

for (const [how, stop] of [
  ['Pause', (x, ref) => x.tasks.pause(ref, {})],
  ['Delete', (x, ref) => x.tasks.remove(ref)],
  ['Mark as done', (x, ref) => x.tasks.finish(ref)],
]) {
  test(`${how} pressed as the first turn is on its way to the agent stops that turn`, async (t) => {
    const x = setup();
    t.after(() => x.tasks.stop());
    slowStart(x);
    void x.tasks.create({ brand: 'SC', title: 'Order the banners', brief: 'Order them', notify: false });
    await tick(80);
    const { ref } = x.db.prepare('SELECT ref FROM tasks ORDER BY id DESC LIMIT 1').get();
    assert.equal(x.adapter.runs.length, 0, 'the agent has not answered yet');
    stop(x, ref);
    await until(() => x.adapter.runs.length > 0);
    await until(() => going(x).length === 0);
    await tick(600);
    assert.deepEqual(going(x), []);
    assert.equal(x.adapter.runs.filter((r) => !/STOP ALL WORK/.test(String(r.input))).length, 1, 'and no other turn starts');
  });
}

test('a start that fails after Mark as done leaves the task done', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  const real = x.adapter.startRun;
  x.adapter.startRun = async () => {
    x.adapter.startRun = real;
    await tick(300);
    throw new Error('the agent did not answer');
  };
  void x.tasks.create({ brand: 'SC', title: 'Order the banners', brief: 'Order them', notify: false }).catch(() => {});
  await tick(80);
  const { ref } = x.db.prepare('SELECT ref FROM tasks ORDER BY id DESC LIMIT 1').get();
  x.tasks.finish(ref);
  assert.equal(getTask(x.db, ref).status, 'done');
  await tick(600);
  assert.equal(getTask(x.db, ref).status, 'done', 'it does not come back asking for something');
});

test('Resume straight after such a Pause carries the work on', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  slowStart(x, 700);
  void x.tasks.create({ brand: 'SC', title: 'Order the banners', brief: 'Order them', notify: false });
  await tick(80);
  const { ref } = x.db.prepare('SELECT ref FROM tasks ORDER BY id DESC LIMIT 1').get();
  x.tasks.pause(ref, {});
  await tick(20);
  const resumed = x.tasks.resumeTask(ref);
  await until(() => x.adapter.runs.some((r) => /STOP ALL WORK/.test(String(r.input))));
  await until(() => x.db.prepare("SELECT run_id FROM task_runs WHERE kind = 'pause'").get());
  x.adapter.status[x.db.prepare("SELECT run_id FROM task_runs WHERE kind = 'pause'").get().run_id] = { status: 'completed' };
  await resumed;
  await until(() => going(x).some((r) => r.kind === 'resume'));
});

test('a deleted task starts no work: an urgent answer, a scheduled message and a new one are all refused', async (t) => {
  const x = setup();
  const urgent = createUrgent({ db: x.db, log: quiet, handoverMs: 5, deliver: (task, text) => x.tasks.message(task.ref, text, { via: 'Urgent request', now: true }) });
  t.after(() => urgent.stop());
  const { base, post } = await serve(t, x, { urgent });
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Book the van', brief: 'b', start: false });
  const u = urgent.raise({ ref, question: 'Tap yes on your phone', options: ['Done', 'No'] });
  const later = createLater({ db: x.db, tasks: x.tasks, log: quiet });
  const held = later.add({ kind: 'message', ref, text: 'Ask about Friday', at: Date.now() + 60_000 });
  assert.match(await (await fetch(`${base}/urgent`)).text(), /Tap yes on your phone/);
  await post('/manage', { m: `task:${ref}`, do: 'delete' });
  assert.doesNotMatch(await (await fetch(`${base}/urgent`)).text(), /Tap yes on your phone/);
  // From a notification still on the phone.
  const late = await post(`/u/${u.id}/answer`, { answer: 'Done' });
  assert.equal(late.status, 409);
  assert.match(late.error, /its task was deleted/);
  const sent = await later.sendNow(held.id);
  assert.equal(sent.status, 'failed');
  assert.match(sent.error, /That task was deleted/);
  await assert.rejects(x.tasks.message(ref, 'One more thing'), /deleted/);
  await tick(60);
  assert.equal(x.adapter.runs.length, 0);
  assert.ok(getTask(x.db, ref).deleted_at);
});

test('Undo is refused once somebody has changed the same thing again', async (t) => {
  const x = setup();
  const { post } = await serve(t, x);
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false });
  const act = (o) => post('/manage', { m: `task:${ref}`, ...o });
  const first = await act({ do: 'rename', value: 'Banners for May' });
  await act({ do: 'rename', value: 'Banners for June' });
  const undo = await post('/manage/undo', { id: first.undo });
  assert.equal(undo.status, 409);
  assert.match(undo.error, /changed again since/);
  assert.equal(getTask(x.db, ref).title, 'Banners for June');
  // Its own latest change still undoes.
  const last = await act({ do: 'rename', value: 'Banners for July' });
  assert.equal((await post('/manage/undo', { id: last.undo })).text, 'Undone');
  assert.equal(getTask(x.db, ref).title, 'Banners for June');
  // Marked as done, then opened again with new words and finished: undoing the first would bring back the old card.
  x.tasks.update(ref, { status: 'needs_you', needs: 'Old question?', options: ['A', 'B'] });
  const done = await act({ do: 'done' });
  await post(`/t/${ref}/message`, { text: 'Do it this way instead' });
  await tick(30);
  x.tasks.update(ref, { status: 'review', summary: 'Done that way', result: 'New', purpose: 'p' });
  assert.equal((await post('/manage/undo', { id: done.undo })).status, 409);
  assert.equal(getTask(x.db, ref).status, 'review');
  // Marked as done and undone straight away works as before.
  const again = await act({ do: 'done' });
  assert.equal((await post('/manage/undo', { id: again.undo })).text, 'Undone');
  assert.equal(getTask(x.db, ref).status, 'review');
});

test('Run now pressed again while the job is running does not run it a second time', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  setupRepeats(x.db);
  const rep = createRepeats({ db: x.db, tasks: x.tasks, log: quiet });
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Morning figures', brief: 'b', start: false });
  const task = () => getTask(x.db, ref);
  const { id } = rep.add(task(), null, { what: 'Send the figures', every: 'day', time: '08:00' });
  rep.runNow(task(), null, id);
  await until(() => x.adapter.runs.length === 1);
  await tick(30);
  rep.runNow(task(), null, id);
  await tick(30);
  x.tasks.update(ref, { status: 'review', summary: 'Sent', result: 'Sent', purpose: 'p' });
  x.adapter.status.run_1 = { status: 'completed' };
  await until(() => !x.tasks.activeRun(task().id));
  await tick(40);
  await rep.tick();
  await tick(60);
  assert.equal(x.adapter.runs.filter((r) => /Repeating job/.test(String(r.input))).length, 1);
  // Once it has finished, Run now runs it again.
  rep.runNow(task(), null, id);
  await until(() => x.adapter.runs.filter((r) => /Repeating job/.test(String(r.input))).length === 2);
});

test('a snooze that ends on a paused task alerts nobody', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false });
  x.tasks.update(ref, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'], notify: false });
  x.db.prepare('UPDATE tasks SET notify = 1').run();
  x.tasks.pause(ref, {});
  x.tasks.snooze(ref);
  const before = x.sent.length;
  x.tasks.wakeSnoozed(Date.now() + 3 * 86400_000);
  await tick(20);
  assert.equal(x.sent.length, before);
});
