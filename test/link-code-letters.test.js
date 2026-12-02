import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE_ALPHABET, newCode } from '../src/links.js';

// Readable link codes: every letter of the alphabet as likely as any other.

test('link codes use every letter equally often', () => {
  const counts = new Map([...CODE_ALPHABET].map((c) => [c, 0]));
  const N = 60_000;
  for (let i = 0; i < N; i++) for (const c of newCode()) counts.set(c, counts.get(c) + 1);
  // With b % 30 over a byte, the first 16 letters came up 9 times in 256 and the rest 8 times.
  const share = (cs) => cs.reduce((s, c) => s + counts.get(c), 0) / cs.length / (N * 6);
  const letters = [...CODE_ALPHABET];
  const gap = share(letters.slice(0, 16)) - share(letters.slice(16));
  assert.ok(Math.abs(gap) < 0.0015, `first letters ahead by ${gap.toFixed(4)}`);
});
