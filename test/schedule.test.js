import test from 'node:test';
import assert from 'node:assert/strict';
import { runsOften, scheduleWords } from '../src/schedule.js';

test('a routine says when it runs in words, never as a timer code', () => {
  const said = (s) => scheduleWords(s, '07:20');
  assert.equal(said('20 7 * * 1-5'), 'Weekdays at 07:20');
  assert.equal(said('20 7 * * *'), 'Every day at 07:20');
  assert.equal(said('3 9 * * 1'), 'Mondays at 07:20');
  assert.equal(said('4 9 * * 1,4'), 'Mondays and Thursdays at 07:20');
  assert.equal(said('15 7 3 * *'), 'On the 3rd of the month at 07:20');
  assert.equal(said('23 8 1-14 * *'), 'On the 1st to 14th of the month at 07:20');
  assert.equal(said('14 */3 * * *'), 'Every 3 hours');
  assert.equal(said('*/10 * * * *'), 'Every 10 minutes');
  assert.equal(said('*/10 7-20 * * *'), 'Every 10 minutes in part of the day');
  assert.equal(said('30 11,18 * * *'), 'Twice a day');
  assert.equal(said('45 7-14 * * 1-5'), '8 times a day, on weekdays');
  assert.equal(said('every 120m'), 'Every 2 hours');
  assert.equal(said('every 15m'), 'Every 15 minutes');
  assert.equal(said('once at 2027-01-04 11:00'), 'Once');
  assert.equal(scheduleWords('20 7 * * 1-5'), 'Weekdays'); // no next run known: no time claimed
  assert.equal(said('0 9 1 1 *'), '0 9 1 1 *'); // one it can't put in words is shown as written
  assert.equal(said(''), '');
});

test('what runs every day or oftener folds in Upcoming; a weekly, monthly or one-off run shows', () => {
  for (const s of ['20 7 * * *', '20 7 * * 1-5', '*/10 * * * *', 'every 15m']) assert.equal(runsOften(s), true, s);
  for (const s of ['3 9 * * 1', '15 7 3 * *', 'once at 2027-01-04 11:00', '']) assert.equal(runsOften(s), false, s);
});
