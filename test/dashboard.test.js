// The Overview dashboard's figures are true: a run a gateway restart cut short is not a
// failed run (the Processes map's rule), yesterday's failures don't count today, and the Group's open
// count is exactly the four status tiles added up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';
import { dashboardData, failedToday, findWorkspace, workspaceIdOfChat } from '../src/dashboard.js';
import { overview } from '../src/projects.js';
import { addPerson, setOwner } from '../src/auth.js';
import { countsForMe } from '../src/db.js';
import { withViewer } from '../src/viewer.js';

const NOW = Date.parse('2026-12-01T14:00:00Z');

test('failed runs today: real failures only, today only (UK day)', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const add = (name, at, error, enabled = 1) =>
    db.prepare("INSERT INTO task_types (name, cron_job_id, schedule, enabled, last_status, last_error, last_run_at) VALUES (?, ?, 'every 1h', ?, 'error', ?, ?)").run(name, name, enabled, error, at);
  add('Socket timeout', '2026-12-01T12:04:35Z', 'GatewayClientError: Gateway did not answer its control socket within 5s');
  add('Cut by restart', '2026-12-01T12:49:42Z', 'interrupted');
  add('Dropped in line', '2026-12-01T10:15:32Z', "RuntimeError: Cron job 'x' was cancelled while waiting for a run slot");
  add('Yesterday', '2026-11-30T23:30:00Z', 'boom'); // 23:30 UTC on 30 Nov is still 30 Nov in the UK
  add('Switched off', '2026-12-01T09:00:00Z', 'boom', 0);
  assert.deepEqual(failedToday(db, NOW).map((t) => t.name), ['Socket timeout']);
});

test('the Group adds up to the tiles; workspaces and chats are found by slug and ref', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  await tasks.create({ brand: 'HC', title: 'A', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'B', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'C', brief: 'b', start: false });
  tasks.update('HC-1', { status: 'needs_you', needs: 'Decide' });
  tasks.update('SC-1', { status: 'waiting', waiting_on: 'Jordan', check_at: '2099-01-01T09:00:00Z', give_up_at: '2099-01-02T09:00:00Z', owner_action: 'nothing', our_action: 'nothing' });
  const d = dashboardData(db, { ov: overview(db), nowMs: NOW });
  const c = d.counts;
  assert.equal(d.group.open, c.needs_you + c.review + c.working + c.waiting);
  assert.equal(d.workspaces.reduce((n, w) => n + w.open, 0), d.group.open);
  assert.equal(d.group.count, d.workspaces.length);
  assert.equal(findWorkspace(db, 'group').group, true);
  const efs = d.workspaces.find((w) => w.key === 'HC');
  assert.equal(findWorkspace(db, efs.slug).id, efs.id);
  assert.equal(findWorkspace(db, 'hc').id, efs.id); // by key too
  assert.equal(findWorkspace(db, 'nope'), null);
  assert.equal(efs.needs, 1);
  assert.equal(workspaceIdOfChat({ ref: 'CHAT-0' }), 0);
  assert.equal(workspaceIdOfChat({ ref: `WCHAT-${efs.id}` }), efs.id);
  assert.equal(workspaceIdOfChat({ ref: 'CHAT-3' }), null);
});

test('with two people, "needs you" is what waits on the person looking, on the Overview, its cards and its projects', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  await setOwner(db, 'olivia@example.test', 'correct horse battery staple');
  await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: 'correct horse battery staple' });
  const make = async (title, up, o = {}) => tasks.update((await tasks.create({ brand: 'SC', title, brief: 'b', start: false, ...o })).ref, { notify: false, ...up });
  const ask = { status: 'needs_you', needs: 'Which?', options: ['A', 'B'] };
  const review = { status: 'review', summary: 's', result: 'r', purpose: 'p' };
  await make('Hers to answer', ask);
  await make('Priya to answer', ask, { owner: 'Priya' });
  await make('Priya to check', review, { owner: 'Priya' });
  withViewer({ id: 1, role: 'admin' }, () => {
    const d = dashboardData(db, { ov: overview(db) });
    const tab = countsForMe(db);
    assert.deepEqual([tab.needs_you, tab.review, tab.waiting], [1, 0, 2]);
    const card = d.workspaces.find((w) => w.slug === 'sample-co');
    for (const c of [d.counts, d.group.counts, card.counts]) assert.deepEqual([c.needs_you, c.review, c.waiting], [1, 0, 2]);
    assert.equal(card.projects.reduce((n, p) => n + p.needs, 0), 1);
    assert.equal(d.group.open, 3, 'all three are still open');
  });
});
