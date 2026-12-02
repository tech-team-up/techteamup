import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask, listTasks, needsCounts, statusCounts } from '../src/db.js';
import { createApp } from '../src/server.js';
import { dueReason } from '../src/stale.js';
import { isSnoozed, snoozeEnd, snoozeLabel } from '../src/snooze.js';
import { quiet, setup } from './helpers.js';

const uk = (ms) => new Date(ms).toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'short', timeStyle: 'short' });

test('snooze ends at 8am tomorrow UK time, in summer time, winter time and across the clock change', () => {
  // Saturday 24 Oct 2026 13:40 BST -> Sunday 25 Oct 08:00 GMT (the clocks go back that night).
  assert.equal(uk(snoozeEnd(Date.parse('2026-10-24T12:40:00Z'))), '25/10/2026, 08:00');
  assert.equal(new Date(snoozeEnd(Date.parse('2026-10-24T12:40:00Z'))).toISOString(), '2026-10-25T08:00:00.000Z');
  // Summer: 8am BST is 07:00 UTC.
  assert.equal(new Date(snoozeEnd(Date.parse('2026-07-10T15:00:00Z'))).toISOString(), '2026-07-11T07:00:00.000Z');
  // Late evening UK (23:30 BST is 22:30 UTC) is still "tomorrow".
  assert.equal(new Date(snoozeEnd(Date.parse('2026-07-10T22:30:00Z'))).toISOString(), '2026-07-11T07:00:00.000Z');
  // In the small hours tomorrow means this coming morning.
  assert.equal(new Date(snoozeEnd(Date.parse('2026-12-03T01:30:00Z'))).toISOString(), '2026-12-03T08:00:00.000Z');
  // Month and year ends roll over.
  assert.equal(new Date(snoozeEnd(Date.parse('2026-12-31T18:00:00Z'))).toISOString(), '2027-01-01T08:00:00.000Z');
  const at = Date.parse('2026-10-24T12:40:00Z');
  assert.equal(snoozeLabel(snoozeEnd(at), at), 'Snoozed until 8am tomorrow');
});

async function twoAsks(tasks) {
  await tasks.create({ brand: 'SC', project: 'Content', title: 'First', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Second', brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one', options: ['A', 'B'] });
  tasks.update('SC-2', { status: 'review', result: 'Built', purpose: 'For testing' });
}

test('a snoozed task leaves Needs you and its counts, is held (its own section, not a wait), and comes back with an alert', async (t) => {
  const { db, tasks, sent } = setup();
  t.after(() => tasks.stop());
  await twoAsks(tasks);
  assert.equal(needsCounts(db).total, 2);
  const alerts = sent.length;
  const r = tasks.snooze('SC-1');
  assert.ok(r.snoozed_until);
  tasks.snooze('SC-2');
  assert.equal(needsCounts(db).total, 0);
  assert.equal(needsCounts(db).byTag['sample-co'] || 0, 0);
  const c = statusCounts(db);
  assert.equal(c.needs_you + c.review, 0);
  assert.equal(c.waiting, 0, 'held is not Waiting');
  assert.equal(c.held, 2);
  assert.deepEqual(listTasks(db, { status: 'needs_you', snoozed: false }), []);
  assert.deepEqual(listTasks(db, { snoozed: true }).map((x) => x.ref).sort(), ['SC-1', 'SC-2']);
  // The status and question are kept; the reviewer leaves it alone while snoozed.
  const t1 = getTask(db, 'SC-1');
  assert.equal(t1.status, 'needs_you');
  assert.equal(t1.needs, 'Pick one');
  // (13h after asking it would be overdue for review, but not while snoozed.)
  const late = t1.needs_at + 13 * 3600_000;
  assert.ok(dueReason(db, { ...t1, snoozed_until: null }, { now: late }));
  if (late < t1.snoozed_until) assert.equal(dueReason(db, t1, { now: late }), null);
  assert.equal(dueReason(db, t1, { now: t1.snoozed_until - 1 }), null);
  // Nothing wakes before its time.
  assert.equal(tasks.wakeSnoozed(Date.now()), 0);
  // At 8am both come back, alert again and the unanswered clock restarts.
  const at = t1.snoozed_until + 1;
  assert.equal(tasks.wakeSnoozed(at), 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, alerts + 2);
  assert.equal(getTask(db, 'SC-1').snoozed_until, null);
  assert.equal(getTask(db, 'SC-1').needs_at, at);
  assert.equal(needsCounts(db).total, 2);
});

test('Unsnooze brings it back at once without an alert; an agent edit while snoozed stays quiet; answering or a new status ends the snooze', async (t) => {
  const { db, tasks, sent } = setup();
  t.after(() => tasks.stop());
  await twoAsks(tasks);
  tasks.snooze('SC-1');
  const before = sent.length;
  // The assistant rewords its ask while snoozed: still snoozed, nobody pinged.
  tasks.update('SC-1', { status: 'needs_you', needs: 'Pick one of these two' });
  assert.ok(isSnoozed(getTask(db, 'SC-1')));
  assert.equal(sent.length, before);
  tasks.snooze('SC-1', false);
  assert.equal(getTask(db, 'SC-1').snoozed_until, null);
  assert.equal(needsCounts(db).total, 2);
  assert.equal(sent.length, before);
  // Moving on to review ends a snooze and alerts as normal.
  tasks.snooze('SC-1');
  tasks.update('SC-1', { status: 'review', result: 'r', purpose: 'p' });
  assert.equal(getTask(db, 'SC-1').snoozed_until, null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, before + 1);
  // The owner answering a snoozed task ends it too.
  tasks.snooze('SC-2');
  await tasks.message('SC-2', 'Not done: one more thing');
  assert.equal(getTask(db, 'SC-2').snoozed_until, null);
  // Only tasks waiting on the owner can be snoozed.
  assert.throws(() => tasks.snooze('SC-2'), /not waiting on you/);
});

test('Snooze button: on the card and the task page, posts in place, and the task moves to Waiting', async (t) => {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  await twoAsks(ctx.tasks);
  let home = await (await fetch(`${base}/?tab=needs_you`)).text();
  assert.equal((home.match(/Snooze until tomorrow/g) || []).length, 2);
  const page = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(page, /action="\/t\/SC-1\/snooze"/);
  const r = await fetch(`${base}/t/SC-1/snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ snooze: 'on' }) });
  assert.equal(r.status, 200);
  home = await (await fetch(`${base}/inbox?tab=needs_you`)).text();
  const panel = (s) => home.split(`data-panel="${s}"`)[1].split('</section>')[0];
  assert.doesNotMatch(panel('needs_you'), /\/t\/SC-1"/);
  assert.match(panel('waiting'), /Snoozed until 8am (tomorrow|today): Pick one/);
  assert.match(home, /id="tab-needs_you"[^>]*>.*?<span class="tab-n">1<\/span>/s);
  const q = await (await fetch(`${base}/queue?cur=SC-1`)).json();
  assert.deepEqual(q.refs, ['SC-2']);
  assert.equal(q.snoozed, true);
  const snoozedPage = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(snoozedPage, /Snoozed until 8am/);
  assert.match(snoozedPage, /value="off">Unsnooze/);
  const off = await fetch(`${base}/t/SC-1/snooze`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ snooze: 'off' }) });
  assert.equal(off.status, 200);
  assert.equal(getTask(ctx.db, 'SC-1').snoozed_until, null);
});
