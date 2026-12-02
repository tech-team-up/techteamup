import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayLabel, until } from '../public/when.js';

test('dayLabel names the UK day: Today, Tomorrow, then weekday and date', () => {
  const now = Date.parse('2026-10-21T17:00:00Z'); // Wednesday, 18:00 BST
  assert.equal(dayLabel(Date.parse('2026-10-21T22:59:00Z'), now), 'Today'); // 23:59 BST
  assert.equal(dayLabel(Date.parse('2026-10-21T23:30:00Z'), now), 'Tomorrow'); // 00:30 BST on the 22nd
  assert.equal(dayLabel(Date.parse('2026-10-23T08:00:00Z'), now), 'Friday 23 Oct');
  assert.equal(dayLabel(Date.parse('2027-01-04T09:00:00Z'), now), 'Monday 4 Jan 2027');
  // The clocks go back on 25 Oct 2026 (a 25-hour day): from 00:30 BST that morning, 26 Oct is still Tomorrow.
  const early = Date.parse('2026-10-24T23:30:00Z'); // 00:30 BST, 25 Oct
  assert.equal(dayLabel(Date.parse('2026-10-25T23:30:00Z'), early), 'Today'); // 23:30 GMT, 25 Oct
  assert.equal(dayLabel(Date.parse('2026-10-26T09:00:00Z'), early), 'Tomorrow');
});

test('until says how long until a coming time', () => {
  const now = Date.parse('2026-10-21T17:00:00Z');
  assert.equal(until(now - 5000, now), 'due now');
  assert.equal(until(now + 30_000, now), 'in 1 min');
  assert.equal(until(now + 12 * 60_000, now), 'in 12 min');
  assert.equal(until(now + 120 * 60_000, now), 'in 2 h');
  assert.equal(until(now + 125 * 60_000, now), 'in 2 h 5 min');
  assert.equal(until(now + 25 * 3600_000, now), '');
});
