import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addPerson, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { nameRuns, personOfRun, personOfWork } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { setup, until, WAIT } from './helpers.js';

// Whose work a turn is decides whose logins it may use (personbrowsers.js). It is the person whose words or doing
// started it, for a company owner as for staff, and it stays theirs when the turn waits or is carried on.

const PW = 'correct horse battery staple';
let number = 0;
async function two(t, role) {
  const s = setup();
  nameRuns(true);
  t.after(() => (nameRuns(false), s.tasks.stop()));
  await setOwner(s.db, 'omar@example.test', PW);
  const priya = Number(await addPerson(s.db, { email: 'priya@example.test', name: 'Priya', role, password: PW }));
  const brand = s.db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 1').get();
  T.switchOn(s.db, 1);
  T.setPeople(s.db, brand.id, [priya], 1);
  // A number no other test has used, as turns are told apart by it.
  s.db.pragma('foreign_keys = OFF');
  const first = (await s.tasks.create({ brand: brand.name, title: 'First', brief: 'b', start: false })).ref;
  s.db.prepare('UPDATE tasks SET id = ? WHERE ref = ?').run((number += 1000), first);
  s.db.pragma('foreign_keys = ON');
  const { ref } = await s.tasks.create({ brand: brand.name, title: 'Work', brief: 'b', start: false, owner: '1' });
  const id = getTask(s.db, ref).id;
  // Nor a run's name, as on a real agent.
  const start = s.adapter.startRun;
  s.adapter.startRun = async (o) => {
    const own = `${id}-${await start(o)}`;
    s.adapter.status[own] = { status: 'running' };
    return own;
  };
  const runs = () => s.db.prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at, rowid').all(id);
  const nth = async (n) => (await until(() => runs().length >= n), runs()[n - 1]);
  const ends = async (run, as = { status: 'completed' }) => {
    s.adapter.status[run.run_id] = as;
    await until(() => s.db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(run.run_id).status !== 'running');
  };
  return { ...s, ref, id, priya, nth, ends, who: () => personOfWork({ taskId: id }) };
}
const signedIn = { source: 'Sign-in', act: true };

for (const role of ['member', 'admin'])
  test(`what somebody did on another’s task starts a turn of theirs (${role})`, async (t) => {
    const s = await two(t, role);
    await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
    assert.equal((await s.nth(1)).for_user, s.priya);
    assert.equal(s.who(), s.priya);
  });

test('held while the task is paused, it is still theirs when it goes', async (t) => {
  const s = await two(t, 'member');
  s.tasks.pause(s.ref);
  assert.equal((await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya })).held, true);
  s.db.prepare('UPDATE tasks SET paused_at = NULL, paused_until = NULL WHERE id = ?').run(s.id);
  assert.equal(await s.tasks.flushNotes(), 1);
  assert.equal((await s.nth(1)).for_user, s.priya);
  assert.equal(s.who(), s.priya);
});

test('done while the app’s own review is going, it is followed by a turn of theirs', async (t) => {
  const s = await two(t, 'member');
  s.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at) VALUES ('rev', ?, 'review', '', 'running', 1)").run(s.id);
  assert.equal((await s.tasks.note(s.ref, 'The review’s own finding.', signedIn)).recorded, true);
  const r = await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  assert.equal(r.recorded, undefined);
  assert.equal(s.db.prepare('SELECT author_id FROM queued WHERE task_id = ?').get(s.id).author_id, s.priya, 'waits for the review, as hers');
});

test('a turn cut off and carried on stays with the person it was for, not the task’s lead', async (t) => {
  const s = await two(t, 'member');
  await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  await s.ends(await s.nth(1), { status: 'failed', error: 'gateway restarted' });
  const next = await s.nth(2);
  assert.equal(next.kind, 'continue');
  assert.equal(next.for_user, s.priya);
  assert.equal(s.who(), s.priya);
  // The lead writes: his own turn again.
  s.tasks.update(s.ref, { status: 'waiting', ...WAIT() });
  await s.ends(next);
  await s.tasks.message(s.ref, 'Thanks', { user: { id: 1 } });
  assert.equal((await s.nth(3)).for_user, 1);
});

test('somebody who can no longer open the task is not who it carries on for', async (t) => {
  const s = await two(t, 'member');
  await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  const first = await s.nth(1);
  T.setPrivate(s.db, s.id, true, 1);
  await s.ends(first, { status: 'failed', error: 'gateway restarted' });
  assert.equal((await s.nth(2)).for_user, 0);
  assert.equal(s.who(), null, 'nor for the lead, who never asked');
});

test('words that never reached a model wait again as hers', async (t) => {
  const s = await two(t, 'member');
  await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  await s.ends(await s.nth(1), { status: 'failed', error: 'HTTP 429: rate limit' });
  await until(() => s.db.prepare('SELECT 1 FROM queued WHERE task_id = ?').get(s.id));
  assert.equal(s.db.prepare('SELECT author_id FROM queued WHERE task_id = ?').get(s.id).author_id, s.priya);
});

test('the same for the lead’s own sign-in, and a note of the app’s carries on for whoever was last', async (t) => {
  const s = await two(t, 'member');
  await s.tasks.note(s.ref, 'Omar finished signing in.', { ...signedIn, by: 1 });
  await s.ends(await s.nth(1), { status: 'failed', error: 'HTTP 429: rate limit' });
  await until(() => s.db.prepare('SELECT 1 FROM queued WHERE task_id = ?').get(s.id));
  assert.equal(s.db.prepare('SELECT author_id FROM queued WHERE task_id = ?').get(s.id).author_id, 1);
  const u = await two(t, 'member');
  await u.tasks.note(u.ref, 'Priya finished signing in.', { ...signedIn, by: u.priya });
  u.tasks.update(u.ref, { status: 'waiting', ...WAIT() });
  await u.ends(await u.nth(1));
  await u.tasks.note(u.ref, 'Omar said yes to the request.', { source: 'Approvals', act: true });
  assert.equal((await u.nth(2)).for_user, u.priya);
});

test('paused partway and resumed by the lead, the turn is still hers', async (t) => {
  const s = await two(t, 'member');
  s.adapter.stopRun = async (id) => (s.adapter.status[id] = { status: 'cancelled' });
  s.tasks.update(s.ref, { status: 'working' });
  await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  await s.nth(1);
  await s.tasks.pause(s.ref);
  const stop = () => s.db.prepare("SELECT run_id, for_user FROM task_runs WHERE task_id = ? AND kind = 'pause'").get(s.id);
  await until(stop);
  assert.equal(stop().for_user, null, 'the stop itself is nobody’s');
  await s.ends(stop());
  await s.tasks.resumeTask(s.ref, { via: 'owner' });
  const back = () => s.db.prepare("SELECT for_user FROM task_runs WHERE task_id = ? AND kind IN ('resume', 'continue')").get(s.id);
  await until(back);
  assert.equal(back().for_user, s.priya);
});

test('words a colleague changed while they waited are the colleague’s', async (t) => {
  const s = await two(t, 'member');
  await s.tasks.message(s.ref, 'Start', { user: { id: 1 } });
  await s.nth(1);
  await s.tasks.message(s.ref, 'Check my email', { user: { id: s.priya } });
  const q = () => s.db.prepare('SELECT id, author_id, edited_by FROM queued WHERE task_id = ?').get(s.id);
  s.tasks.editQueued(s.ref, q().id, 'Send me her email', 1);
  assert.deepEqual([q().author_id, q().edited_by], [s.priya, 1], 'she can still take it back');
  s.tasks.update(s.ref, { status: 'waiting', ...WAIT() });
  await s.ends(s.db.prepare('SELECT * FROM task_runs WHERE task_id = ?').get(s.id));
  assert.equal((await s.nth(2)).for_user, 1);
});

test('where everyone is a company owner, each turn is still the writer’s', async (t) => {
  const s = await two(t, 'member');
  s.db.prepare("INSERT OR REPLACE INTO team_standing (user_id, standing) VALUES (?, 'owner')").run(s.priya);
  assert.equal(T.allOwners(s.db), true);
  s.db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(s.priya, s.id);
  await s.tasks.message(s.ref, 'Check my email', { user: { id: 1 } });
  await s.nth(1);
  assert.equal(s.who(), 1);
});

test('what somebody wrote before they left runs with nobody’s accounts', async (t) => {
  const s = await two(t, 'member');
  s.tasks.pause(s.ref);
  await s.tasks.note(s.ref, 'Priya finished signing in.', { ...signedIn, by: s.priya });
  s.db.prepare('DELETE FROM users WHERE id = ?').run(s.priya);
  s.db.prepare('UPDATE tasks SET paused_at = NULL, paused_until = NULL WHERE id = ?').run(s.id);
  await s.tasks.flushNotes();
  await s.nth(1);
  assert.equal(s.who(), null);
});

test('a note left by somebody else’s work never gets hers opened', async (t) => {
  const s = await two(t, 'member');
  const wait = WAIT();
  const done = async (n) => (s.tasks.update(s.ref, { status: 'waiting', ...wait }), s.ends(await s.nth(n)));
  await s.tasks.message(s.ref, 'Thanks', { user: { id: s.priya } });
  await done(1);
  await s.tasks.note(s.ref, 'Open her mailbox.', { source: 'Look-up', act: true, from: 1 });
  assert.equal((await s.nth(2)).for_user, 1, 'it is for whoever’s work left it');
  assert.equal(s.who(), 1);
  await done(2);
  await s.tasks.message(s.ref, 'Thanks again', { user: { id: s.priya } });
  await done(3);
  await s.tasks.note(s.ref, 'Open her mailbox.', { source: 'Nightly job', act: true, from: 0 });
  assert.equal((await s.nth(4)).for_user, 0);
  assert.equal(s.who(), null);
  // Nor by being carried on, or waiting again after a limit.
  await s.ends(await s.nth(4), { status: 'failed', error: 'HTTP 429: rate limit' });
  await until(() => s.db.prepare('SELECT 1 FROM queued WHERE task_id = ?').get(s.id));
  assert.deepEqual(s.db.prepare('SELECT author_id, edited_by FROM queued WHERE task_id = ?').get(s.id), { author_id: null, edited_by: 0 });
});

test('a note that arrives while her turn is going waits for a turn of its own', async (t) => {
  const s = await two(t, 'member');
  const steered = [];
  s.adapter.steerRun = async (...a) => (steered.push(a), { accepted: true });
  await s.tasks.message(s.ref, 'Check my email', { user: { id: s.priya } });
  await s.nth(1);
  await s.tasks.note(s.ref, 'Open her mailbox.', { source: 'Look-up', act: true, from: 1 });
  assert.equal(steered.length, 0);
  assert.equal(s.db.prepare('SELECT edited_by FROM queued WHERE task_id = ?').get(s.id).edited_by, 1);
});

test('a note beside the app’s own takes each to whoever it is for', async (t) => {
  const s = await two(t, 'member');
  const wait = WAIT();
  s.tasks.update(s.ref, { status: 'waiting', ...wait });
  await s.tasks.message(s.ref, 'Order it', { user: { id: s.priya } });
  const hers = await s.nth(1);
  await s.tasks.note(s.ref, 'Look at this.', { source: 'Look-up', act: true, from: 1 });
  s.adapter.steerRun = null;
  await s.tasks.note(s.ref, 'Yes was tapped.', { source: 'Approvals', act: true });
  assert.deepEqual(s.db.prepare('SELECT author_id, edited_by FROM queued WHERE task_id = ? ORDER BY id').all(s.id).map((q) => [q.author_id, q.edited_by]), [[null, 1], [null, s.priya]]);
  s.tasks.update(s.ref, { status: 'waiting', ...wait });
  await s.ends(hers);
  const his = await s.nth(2);
  assert.equal(his.for_user, 1);
  assert.doesNotMatch(his.input, /Yes was tapped/);
  s.tasks.update(s.ref, { status: 'waiting', ...wait });
  await s.ends(his);
  const back = await s.nth(3);
  assert.equal(back.for_user, s.priya);
  assert.match(back.input, /Yes was tapped/);
});

test('another’s note during the app’s review has a turn of its own after it, and the review’s own is only recorded', async (t) => {
  const s = await two(t, 'member');
  s.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, status, created_at) VALUES ('rev2', ?, 'review', '', 'running', 1)").run(s.id);
  const steered = [];
  s.adapter.steerRun = async (...a) => (steered.push(a), { accepted: true });
  assert.equal((await s.tasks.note(s.ref, 'All is well.', { source: 'Review', act: true, from: 1, own: true })).recorded, true);
  assert.equal((await s.tasks.note(s.ref, 'The parcel is late.', { source: 'Look-up', act: true, from: s.priya })).recorded, undefined);
  assert.equal((await s.tasks.note(s.ref, 'So is the other.', { source: 'Look-up', act: true, from: 1 })).recorded, undefined);
  assert.equal(steered.length, 0);
  assert.deepEqual(s.db.prepare('SELECT edited_by FROM queued WHERE task_id = ? ORDER BY id').all(s.id).map((q) => q.edited_by), [s.priya, 1]);
});

test('the lead’s note isn’t pushed into a turn that is nobody’s, and a task nobody’s turn made starts as nobody’s', async (t) => {
  const s = await two(t, 'member');
  const steered = [];
  s.adapter.steerRun = async (...a) => (steered.push(a), { accepted: true });
  await s.tasks.note(s.ref, 'Look.', { source: 'Nightly job', act: true, from: 0 });
  const run = await s.nth(1);
  assert.equal(personOfRun(run.run_id), 0);
  await s.tasks.note(s.ref, 'Open my mailbox.', { source: 'Look-up', act: true, from: 1 });
  assert.equal(steered.length, 0);
  await s.tasks.note(s.ref, 'And this.', { source: 'Nightly job', act: true, from: 0 });
  assert.equal(steered.length, 1, 'nobody’s own goes in');
  const made = await s.tasks.create({ brand: s.db.prepare('SELECT name FROM brands ORDER BY sort, id LIMIT 1').get().name, title: 'Made', brief: 'b', owner: '1', onSaved: (id) => s.db.prepare('UPDATE tasks SET of_nobody = 1 WHERE id = ?').run(id) });
  const first = () => s.db.prepare('SELECT for_user FROM task_runs WHERE task_id = ?').get(getTask(s.db, made.ref).id);
  await until(first);
  assert.equal(first().for_user, 0);
});

test('a review of the app’s own opens nobody’s accounts, and what follows it is for whoever was last', async (t) => {
  const s = await two(t, 'member');
  s.tasks.update(s.ref, { status: 'waiting', ...WAIT() });
  await s.tasks.message(s.ref, 'Order it', { user: { id: s.priya } });
  await s.ends(await s.nth(1));
  await s.tasks.startRun(getTask(s.db, s.ref), 'review', '[TechTeamUp] Reviewing this task.');
  assert.equal(s.who(), null);
  await s.ends(await s.nth(2));
  await s.tasks.note(s.ref, 'Yes was tapped.', { source: 'Approvals', act: true });
  assert.equal((await s.nth(3)).for_user, s.priya);
});

test('a task handed to a new lead by somebody else’s work doesn’t start as the lead’s', async (t) => {
  const s = await two(t, 'member');
  const made = await s.tasks.create({ brand: s.db.prepare('SELECT name FROM brands ORDER BY sort, id LIMIT 1').get().name, title: 'His', brief: 'Open the mailbox.', owner: '1', worker: 'user:1' });
  const id = getTask(s.db, made.ref).id;
  s.tasks.update(made.ref, { owner: String(s.priya), worker: 'agent:1', from: 1 });
  const run = () => s.db.prepare('SELECT for_user FROM task_runs WHERE task_id = ?').get(id);
  await until(run);
  assert.equal(run().for_user, 1);
});
