import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createLabeller } from '../src/labeller.js';

// A run of n finished calls, the way the Hermes API returns them.
function run(n) {
  const msgs = [{ role: 'user', content: 'Build the range' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: `c${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command: `echo ${i}` }) } }]) });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: `ok ${i}` });
  }
  return msgs;
}

const callsIn = (prompt) => (prompt.match(/^\[\d+\] /gm) || []).length;

// Stands in for the label model as it behaved on the long Ultima run: past `limit` calls it
// summarises the run as plain sentences with no call ranges; otherwise one range per call.
function model(limit) {
  const sizes = [];
  const complete = async (system, prompt) => {
    const n = callsIn(prompt);
    sizes.push(n);
    if (n > limit) return '{"steps":["Read the task and the working folder","Built the product drafts"]}';
    return JSON.stringify({ steps: Array.from({ length: n }, (_, i) => ({ from: i, to: i, label: `Did step ${i}` })) });
  };
  return { sizes, complete };
}

async function labelRun({ calls, limit }) {
  const db = openDb(':memory:');
  const errors = [];
  const log = { log() {}, error: (m) => errors.push(m) };
  const m = model(limit);
  const adapter = { messages: async () => run(calls), complete: m.complete };
  const done = [];
  const labeller = createLabeller({ db, adapter, log, onLabelled: (sid) => done.push(sid) });
  labeller.request('sess_long', 'Task "Ultima range"', {});
  for (let i = 0; i < 200 && labeller.isQueued('sess_long'); i++) await new Promise((r) => setTimeout(r, 5));
  return { stored: labeller.stored('sess_long'), errors, sizes: m.sizes, done };
}

test('a long run gets its steps labelled even though the model drops call ranges on big batches', async () => {
  const { stored, errors, done } = await labelRun({ calls: 150, limit: 80 });
  assert.equal(stored.length, 150);
  assert.equal(stored[0].first_call_id, 'c0');
  assert.equal(stored.at(-1).last_call_id, 'c149');
  assert.deepEqual(errors, []);
  assert.deepEqual(done, ['sess_long']);
});

test('an unusable reply is retried with fewer calls and logged with what the model said', async () => {
  const { stored, errors, sizes } = await labelRun({ calls: 30, limit: 10 });
  assert.equal(stored.length, 30);
  assert.deepEqual(sizes.slice(0, 3), [30, 15, 7]);
  assert.match(errors[0], /no usable labels in reply to 30 calls, retrying with fewer: \{"steps":\["Read the task/);
});

test('when even a small batch fails, the error carries a short excerpt of the reply', async () => {
  const { stored, errors } = await labelRun({ calls: 12, limit: 0 });
  assert.equal(stored.length, 0);
  assert.match(errors.at(-1), /^labelling sess_long failed: no usable labels in reply to 5 calls: \{"steps":\["Read the task and the working folder","Built the product drafts"\]\}$/);
});
