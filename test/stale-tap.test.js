import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { createApp } from '../src/server.js';
import { tapAnswers } from '../src/tasks.js';
import { quiet, setup, tick } from './helpers.js';

// A tap on a card's button counts only while that answer is still on the card. A button
// still on an old screen, or moved under a finger as the card changed, is refused with 409 and
// nothing reaches the assistant (never "Go ahead: <old action>").

async function needsCard(ctx, fields) {
  const tk = await ctx.tasks.create({ brand: 'SC', title: 'Proof for Taylor', brief: 'b', start: false });
  ctx.tasks.update(tk.ref, { status: 'needs_you', needs: 'OK the email to Taylor', summary: 's', ...fields });
  return tk.ref;
}
const delivered = (ctx) => ctx.adapter.runs.map((r) => r.input).join('\n') + ctx.db.prepare('SELECT group_concat(text, char(10)) t FROM queued').get().t;

test('the buttons a card gives: action (with a wider approval) or its options', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const a = await needsCard(ctx, { action: 'Send Taylor the email', context: 'c', grant: 'task' });
  assert.deepEqual(tapAnswers(getTask(ctx.db, a)), ['Go ahead: Send Taylor the email', 'Go ahead for all of this task: Send Taylor the email', "I'll do it myself: Send Taylor the email"]);
  const o = await needsCard(ctx, { options: ['Ask her for originals', 'Print as supplied'] });
  assert.deepEqual(tapAnswers(getTask(ctx.db, o)), ['Ask her for originals', 'Print as supplied']);
});

test('a tap on the action now on the card goes through', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const ref = await needsCard(ctx, { action: 'Send Taylor the email', context: 'c' });
  const r = await ctx.tasks.message(ref, 'Go ahead: Send Taylor the email', { tap: true });
  assert.equal(r.ref, ref);
  await tick(80);
  assert.match(delivered(ctx), /Go ahead: Send Taylor the email/);
});

test('a tap on an action the card no longer has is refused and nothing is delivered', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const ref = await needsCard(ctx, { action: 'Send Taylor the email', context: 'c' });
  // The card is replaced while the old button is still on the phone's screen.
  ctx.tasks.update(ref, { status: 'needs_you', needs: 'Pick how to handle the low-res images', options: ['Ask her for originals', 'Upscale backgrounds, v2', 'Print as supplied'] });
  await assert.rejects(ctx.tasks.message(ref, 'Go ahead: Send Taylor the email', { tap: true }), (e) => e.status === 409 && /changed/.test(e.message));
  await tick(80);
  assert.doesNotMatch(delivered(ctx), /Send Taylor/);
  const task = getTask(ctx.db, ref);
  assert.equal(task.status, 'needs_you', 'the new card stays up');
  assert.equal(task.needs, 'Pick how to handle the low-res images');
  assert.equal(ctx.db.prepare("SELECT COUNT(*) n FROM decisions WHERE answer LIKE '%Taylor%'").get().n, 0, 'no answer is recorded for it');
});

test('a tap after the card was taken down (task working) is refused too', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const ref = await needsCard(ctx, { action: 'Send Taylor the email', context: 'c' });
  ctx.tasks.update(ref, { status: 'working', summary: 'Rechecking the proof' });
  await assert.rejects(ctx.tasks.message(ref, 'Go ahead: Send Taylor the email', { tap: true }), (e) => e.status === 409);
  await assert.rejects(ctx.tasks.message(ref, "I'll do it myself: Send Taylor the email", { tap: true }), (e) => e.status === 409);
  assert.doesNotMatch(delivered(ctx), /Taylor/);
});

test('an option tap for the old card is refused once the action changed; the same words typed still go', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const ref = await needsCard(ctx, { options: ['Approve', 'Hold'] });
  ctx.tasks.update(ref, { status: 'needs_you', needs: 'Send it?', context: 'c', action: 'Send the email' });
  await assert.rejects(ctx.tasks.message(ref, 'Approve', { tap: true }), (e) => e.status === 409);
  // Typed in the message box (not a button): the owner's own words always go.
  await ctx.tasks.message(ref, 'Approve');
  await tick(80);
  assert.match(delivered(ctx), /Approve/);
});

test('over HTTP: the page posting tap=1 for a stale action gets 409 with a plain reason; a current one 200', async (t) => {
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
  const ref = await needsCard(ctx, { action: 'Send Taylor the email', context: 'c' });
  ctx.tasks.update(ref, { status: 'needs_you', needs: 'Pick one', options: ['Ask her for originals', 'Print as supplied'] });
  const post = (body) => fetch(`${base}/t/${ref}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
  const stale = await post({ text: 'Go ahead: Send Taylor the email', tap: 1, receipt: 'stale-tap-0001' });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /nothing was sent/);
  // Form posts without the page's script (no JSON) say the same.
  const form = await fetch(`${base}/t/${ref}/message`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'tap=1&text=Go+ahead%3A+Send+Taylor+the+email' });
  assert.equal(form.status, 409);
  const ok = await post({ text: 'Ask her for originals', tap: 1, receipt: 'fresh-tap-0001' });
  assert.equal(ok.status, 200);
  await tick(80);
  assert.doesNotMatch(delivered(ctx), /Send Taylor/);
  assert.match(delivered(ctx), /Ask her for originals/);
});
