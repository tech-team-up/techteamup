import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beforeRun } from '../src/server.js';

// The real timings of three chained runs (a set of decisions): the app recorded run 3
// starting at 176.177s; Hermes stored its input 0.07s later and run 2's last reply 0.24s before.
const S = 1793035000;
const msgs = [
  { role: 'user', content: 'Question 1 of 4 ...', timestamp: S + 72.6 },
  { role: 'assistant', content: 'Recorded: Acme Supplies ...', timestamp: S + 100.099 },
  { role: 'user', content: 'Question 2 of 4 ... Question 3 of 4 ...', timestamp: S + 103.886 },
  { role: 'tool', content: '{"output": "..."}', timestamp: S + 167.649 },
  { role: 'assistant', content: "I've recorded all four answers ...", timestamp: S + 175.936 },
  { role: 'user', content: 'Answers to: 4 quick decisions ...', timestamp: S + 176.251 },
  { role: 'assistant', content: 'All four answers were already acted on', timestamp: S + 241.687 },
];
const startedAt = (S + 176.177) * 1000;

test('history before a run: cut at that run’s own input, so a run that ended a moment earlier stays', () => {
  const out = beforeRun(msgs, startedAt);
  assert.equal(out.length, 5);
  assert.equal(out.at(-1).content, "I've recorded all four answers ...");
  assert.ok(!out.some((m) => m.content.startsWith('Answers to:')));
});

test('history before a run: its input not stored yet, the start time is the cut', () => {
  const out = beforeRun(msgs.slice(0, 5), startedAt);
  assert.equal(out.length, 5);
  // Steps already stored for the run (after its start) are left to the live stream.
  const withStep = [...msgs.slice(0, 5), { role: 'assistant', content: 'early step', timestamp: S + 176.5 }];
  assert.equal(beforeRun(withStep, startedAt).length, 5);
});

test('history before a run: an earlier run’s input long before the start is never the cut', () => {
  const out = beforeRun(msgs.slice(0, 3), startedAt);
  assert.equal(out.length, 3);
});
