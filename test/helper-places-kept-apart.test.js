import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createSlots, writeLimit, writeRoutineLimit, writeHelperLimit } from '../src/slots.js';
import { quiet } from './helpers.js';

// Each agent's helpers are kept apart: an added agent's key (the run line is every agent's) never
// releases or takes over a helper place another agent holds by naming its session id or grant, so the
// main agent's helpers always count against the limit.

function line() {
  const db = openDb(':memory:');
  writeLimit(db, 4);
  writeRoutineLimit(db, 1);
  writeHelperLimit(db, 2);
  const slots = createSlots({ db, holders: () => [], log: quiet, now: () => 1_000_000 });
  return { slots };
}

test('another agent cannot release a helper place the main agent holds', () => {
  const { slots } = line();
  const g = slots.helperAsk({ parent: 'main-sess-1', source: 'main', n: 1 });
  assert.equal(g.granted, true);
  slots.helperStart({ parent: 'main-sess-1', child: 'main-child-1', source: 'main' });
  assert.equal(slots.helpersHeld(), 1);
  assert.equal(slots.helperEnd({ child: 'main-child-1', source: 'agent:7' }), false);
  assert.equal(slots.helpersHeld(), 1, 'still held');
  const g2 = slots.helperAsk({ parent: 'main-sess-1', source: 'main', n: 1 });
  assert.equal(slots.helperEnd({ grant: g2.grant, source: 'agent:7' }), false, 'nor its grant');
  // the agent that holds it still can
  assert.equal(slots.helperEnd({ grant: g2.grant, source: 'main' }), true);
  assert.equal(slots.helperEnd({ child: 'main-child-1', source: 'main' }), true);
  assert.equal(slots.helpersHeld(), 0);
});

test('another agent cannot take over a helper place the main agent holds, then drop it with its own beat', () => {
  const { slots } = line();
  slots.helperAsk({ parent: 'main-sess-1', source: 'main', n: 1 });
  slots.helperStart({ parent: 'main-sess-1', child: 'main-child-1', source: 'main' });
  slots.helperBeat({ source: 'main', live: ['main-child-1'] });
  slots.helperStart({ parent: null, child: 'main-child-1', source: 'agent:7' });
  slots.helperBeat({ source: 'agent:7', live: [] });
  assert.equal(slots.helpersHeld(), 1, 'the main agent\'s helper keeps its place');
});
