import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerStrip } from '../src/views.js';

// Eight helpers going on one task would make eight identical lines under the title, pushing the
// chat off a phone screen. One or two keep their own lines; three or more fold into one line that
// opens to the list (each helper still has its own card in the thread).
const now = Date.now();
const helper = (n, extra = {}) => ({ n, kind: 'delegate', title: 'Max helper', status: 'running', started_at: now - 3 * 60_000, active_at: now, ...extra });

test('one or two helpers: a line each, no fold', () => {
  const html = workerStrip('SYS-1', [helper(1), helper(2)], now);
  assert.match(html, /^<div class="wstrip">/);
  assert.equal(html.match(/class="wline/g).length, 2);
  assert.doesNotMatch(html, /<details/);
});

test('three or more helpers: one folded line with the count, opening to every helper', () => {
  const list = Array.from({ length: 8 }, (_, i) => helper(i + 1));
  const html = workerStrip('SYS-1', list, now);
  assert.match(html, /^<details class="wstrip wgroup"><summary class="wline">/);
  assert.match(html, /<b>8 helpers<\/b><span class="wl-state">8 running<\/span>/);
  for (let n = 1; n <= 8; n++) assert.match(html, new RegExp(`href="/t/SYS-1/${n}"`));
  assert.doesNotMatch(html, /<details[^>]* open/);
});
