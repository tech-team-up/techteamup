// A freeze made of several short pages drawn one after another was recorded as "background work, no
// page request open": only a request open for the WHOLE freeze was named. The reviewer then looked for
// a slow job that didn't exist. A freeze now names every request that filled part of it, with how long
// the thread worked for it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as stall from '../src/stall.js';

function watch() {
  let t = 100_000;
  const recorded = [];
  const stalls = stall.createStallWatch({ record: (e) => recorded.push(e), now: () => t, resources: () => ({ cpu: t, majflt: 0, invol: 0, vol: 0 }), pressure: () => ({}) });
  // One request: does ms of work as soon as it is handled, and is answered only when finish() is called.
  const ask = (url, ms) => {
    const res = new EventEmitter();
    stalls.middleware({ method: 'GET', originalUrl: url }, res, () => (t += ms));
    return { finish: () => res.emit('finish') };
  };
  return { stalls, recorded, ask, pass: (ms) => (t += ms), at: () => t };
}

test('a freeze filled by several short pages names them and what each did, never background work', () => {
  const w = watch();
  // The last on-time tick was at 100,000; the next was due 250 ms later. Something short runs first.
  w.pass(350);
  const open = ['/live-list?path=%2F', '/live-list?path=%2Ft%2FA-1', '/live-list?path=%2Foverview', '/overview'].map((u, i) => w.ask(u, i === 3 ? 150 : 250));
  open.forEach((r) => r.finish()); // all answered together, once the thread is free
  w.stalls.freeze(w.at() - 100_250, w.at());
  const [e] = w.recorded;
  assert.equal(e.message, 'Server froze for 1.0 s while answering GET /live-list');
  assert.equal(e.where, 'GET /live-list');
  assert.deepEqual(e.detail.requests.map((r) => [r.page, r.requests, r.worked_ms]), [['GET /live-list', 3, 750], ['GET /overview', 1, 150]]);
});

test('background work that a page took a small part in says both', () => {
  const w = watch();
  w.pass(1000);
  w.ask('/live-list?path=%2F', 200).finish();
  w.stalls.freeze(w.at() - 100_250, w.at());
  assert.equal(w.recorded[0].message, 'Server froze for 0.9 s (background work, GET /live-list took 0.2 s of it)');
  assert.equal(w.recorded[0].where, 'background');
});

test('a request only open while another did the work comes after it; one waiting its turn is not blamed', () => {
  const w = watch();
  w.ask('/t/A-1', 0); // open the whole way (waiting on the agent's history), no work of its own
  const req = { method: 'GET', originalUrl: '/routines' };
  w.stalls.middleware(req, new EventEmitter(), () => {});
  w.stalls.waits(req); // in line behind the list below, all through the freeze
  w.pass(300);
  w.ask('/live-list?path=%2F', 1100).finish();
  w.stalls.freeze(w.at() - 100_250, w.at());
  assert.equal(w.recorded[0].message, 'Server froze for 1.1 s while answering GET /live-list');
  assert.deepEqual(w.recorded[0].detail.pages, ['GET /live-list', 'GET /t/:ref']);
  assert.ok(!JSON.stringify(w.recorded[0].detail.requests).includes('/routines'));
});

test('with nothing asked for, it is still background work', () => {
  const w = watch();
  w.ask('/live-list?path=%2F', 100).finish(); // long before
  w.pass(5000);
  w.stalls.freeze(1500, w.at());
  assert.equal(w.recorded[0].message, 'Server froze for 1.5 s (background work, no page request open)');
  assert.equal(w.recorded[0].detail.requests, undefined);
});

test('overlapping stretches are counted once', () => {
  assert.equal(stall.covered([[0, 10], [5, 20], [30, 40]], 2, 35), 23);
  assert.equal(stall.covered([], 0, 10), 0);
});
