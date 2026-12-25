import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/db.js';
import { setup, WAIT } from './helpers.js';

// Waiting is for an outside party, so a wait on our own work is refused. Whose work it is depends on
// who the line names first, not on words such as "our ... check" anywhere in it: "Acme ... to
// approve our application and send the invite" was once refused as our own work.

const OUTSIDE = [
  'Acme affiliate team to approve our application and send the invite',
  'Supplier to confirm our sample order and send the invoice',
  'Jordan to check our price list and send it on',
  'Apple to finish the review of our second build',
  'Client to test our build',
  'Anthropic support to answer our Claude billing question',
  "Apple's review of our second build",
  'Apple (our second build)',
  'Google: review of our own build',
  'Approval of our build by Apple',
  'Our app build, in review with Apple',
  'Our sample test results from Acme Labs',
  'Our supplier to check the proof',
  'Our test supplier to reply',
  'OpenAI to raise our usage limit',
  "Acme's next run of our banners",
  'My Protein to confirm our test',
  'Claude Dupont to reply',
  'Meta App Review',
];
const OURS = [
  'our daily send routine',
  'the paper test to 24 Nov',
  "Claude main's weekly limit reset",
  'our own scheduled check',
  'the next run',
  'Next run',
  'our nightly job to finish',
  'our test run finishing',
  'our 09:00 check',
  'our own check on Monday',
  'our daily routine, by Friday',
  'our daily check with Codex',
  "our build's next run",
  "the sweep's next run",
  'the result of our paper test',
  "Monday's run of our outreach routine",
  'waiting for our next run',
  'Codex to finish the draft',
  'Claude Code session',
  'usage limit reset',
];

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Supplier wait', brief: 'b', start: false });
  return f;
}

test('a wait that names someone outside first goes through, whatever of ours they are to act on', async (t) => {
  const { db, tasks } = await fixture(t);
  const refused = [];
  for (const on of OUTSIDE) {
    tasks.update('SC-1', { status: 'working', summary: 's' });
    try {
      tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: on }) });
    } catch (e) {
      refused.push(e.message.slice(0, 160));
      continue;
    }
    assert.equal(getTask(db, 'SC-1').waiting_on, on);
  }
  assert.deepEqual(refused, []);
});

test('a wait on our own routine, run, test or usage limit is refused, however the line goes on', async (t) => {
  const { db, tasks } = await fixture(t);
  for (const on of OURS) assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: on }) }), /is our own work, not an outside party/, on);
  assert.equal(getTask(db, 'SC-1').status, 'working', 'nothing landed');
});

test('the refusal says what to change when someone outside really is the one to act', async (t) => {
  const { tasks } = await fixture(t);
  assert.throws(() => tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: 'our test order check' }) }), /put them first and then what they are to do, e\.g\. "Acme Supplies to approve our test order"/);
  tasks.update('SC-1', { status: 'waiting', ...WAIT({ waiting_on: 'Acme Supplies to approve our test order' }) });
});
