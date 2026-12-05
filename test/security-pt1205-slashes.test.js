import { test } from 'node:test';
import assert from 'node:assert/strict';
import { madeHere, normPath } from '../src/timeline.js';
import { trimSlashes } from '../src/slashes.js';

// Security pass 5 Dec 2026: the code-scanning fix (6805649) replaced /\/+$/ in connection addresses
// with a loop, because that pattern takes seconds on a long run of slashes followed by something else.
// The same pattern stayed in timeline.js normPath, which reads paths out of the agent's own tool calls
// (text the app didn't write) on every task page render, and in the agent clients' addresses.

const LONG = `${'/'.repeat(100_000)}x`;
const quick = (fn) => {
  const t = Date.now();
  fn();
  return Date.now() - t;
};

test('paths from tool calls are normalised in linear time, whatever they hold', () => {
  assert.ok(quick(() => normPath(LONG)) < 200, 'normPath held the thread on a long run of slashes');
  assert.ok(quick(() => madeHere({ paths: new Set(), dirs: new Set(['~/x']) }, LONG)) < 200);
  // Same answers as before for ordinary paths.
  assert.equal(normPath('/home/sam/work/'), '~/work');
  assert.equal(normPath('/root//'), '~');
  assert.equal(normPath('/tmp/a///'), '/tmp/a');
  assert.equal(normPath('/'), '');
  assert.equal(normPath(''), '');
});

test('trimSlashes drops only the slashes an address ends in, in linear time', () => {
  assert.equal(trimSlashes('http://127.0.0.1:4096///'), 'http://127.0.0.1:4096');
  assert.equal(trimSlashes(' https://x.example/a/ '), 'https://x.example/a');
  assert.equal(trimSlashes(null), '');
  assert.ok(quick(() => trimSlashes(LONG)) < 200);
});
