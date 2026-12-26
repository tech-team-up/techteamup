import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routineLineRow, slotRow, taskRow } from '../src/views.js';
import { PRIORITIES } from '../src/slots.js';

// Run now on every row in line: a waiting task or routine run can be started by hand from
// the lists, not only from its own page or Runs and limits.

test('a task row in line has Run now beside its arrows; a row not in line has neither', () => {
  const t = { ref: 'SC-4', title: 'Waiting one', status: 'working', priority: 'normal', summary: 'x' };
  const html = taskRow(t, { place: { position: 2, count: 3 } });
  assert.match(html, /<div class="line-ctl"><form class="slotctl line-go" method="post" action="\/t\/SC-4\/run-now"><button class="btn-go" name="go" value="now"[^>]*aria-label="Run now"><svg[^>]*>.*?<\/svg><span class="go-t">Run now<\/span><\/button><\/form><form class="slotctl line-move"/);
  const idle = taskRow(t);
  assert.doesNotMatch(idle, /run-now|line-move/);
});

test('a routine run in line has Run now to its own route', () => {
  const html = routineLineRow({ position: 1, held: false, routine: { title: 'Nightly check', href: '/routines/x', sessionId: 'cron_ab12_2026' } });
  assert.match(html, /<div class="lrow"><a class="row is-queued routine-queued"/);
  assert.match(html, /action="\/runs\/routine\/cron_ab12_2026\/run-now"/);
});

test('Urgent is gone: three priorities, three buttons', () => {
  assert.deepEqual(PRIORITIES, ['high', 'normal', 'low']);
  const html = slotRow({ ref: 'SC-2', status: 'working', priority: 'high' });
  assert.doesNotMatch(html, /urgent|Urgent/);
  assert.equal((html.match(/name="priority"/g) || []).length, 3);
});
