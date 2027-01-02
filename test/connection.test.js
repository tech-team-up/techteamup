import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function harness() {
  let now = 0, id = 0;
  const timers = new Map(), listeners = {}, sources = [];
  const pill = { hidden: true, textContent: '' };
  const lost = [];
  const document = { dispatchEvent: (e) => lost.push(e.detail.url), hidden: false, querySelector: () => pill, addEventListener: (t, fn) => { listeners[t] = fn; } };
  const navigator = { onLine: true };
  class ES {
    constructor(url) { this.url = url; this.readyState = 0; this.handlers = {}; sources.push(this); }
    addEventListener(t, fn) { this.handlers[t] = fn; }
    close() { this.readyState = 2; }
    open() { this.readyState = 1; this.onopen?.(); }
    message() { this.readyState = 1; this.onmessage?.({ data: '{}' }); }
    error() { this.readyState = 2; this.onerror?.(); }
    beat() { this.handlers.heartbeat?.(); }
  }
  const timer = (fn, ms, repeat = false) => { timers.set(++id, { fn, at: now + ms, ms, repeat }); return id; };
  const context = vm.createContext({ CustomEvent: class { constructor(type, o) { this.type = type; this.detail = o.detail; } }, document, navigator, EventSource: ES, Date: { now: () => now }, window: { addEventListener: (t, fn) => { listeners[t] = fn; } }, setTimeout: timer, setInterval: (fn, ms) => timer(fn, ms, true), clearTimeout: (i) => timers.delete(i), clearInterval: (i) => timers.delete(i) });
  vm.runInContext(fs.readFileSync(new URL('../public/live.js', import.meta.url), 'utf8').replaceAll('export function', 'function') + '\nthis.liveStream = liveStream;', context);
  function tick(ms) {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [i, t] = next; now = t.at;
      if (t.repeat) t.at += t.ms; else timers.delete(i);
      t.fn();
    }
    now = end;
  }
  return { create: context.liveStream, sources, pill, lost, tick, document, navigator, event: (t, e = {}) => listeners[t](e) };
}

test('a CLOSED stream is opened again at once, and the page says nothing until 15 s', () => {
  const h = harness(); h.create('/events'); h.sources[0].open(); h.sources[0].error();
  h.tick(500); assert.equal(h.sources.length, 2);
  h.sources[1].error(); h.tick(999); assert.equal(h.sources.length, 2);
  h.tick(1); assert.equal(h.sources.length, 3);
  for (let i = 0; i < 27; i++) { if (h.sources.at(-1).readyState !== 2) h.sources.at(-1).error(); h.tick(499); }
  assert.equal(h.pill.hidden, true); assert.deepEqual(h.lost, []);
  h.tick(27); assert.equal(h.pill.hidden, false); assert.equal(h.pill.textContent, 'Reconnecting…');
  if (h.sources.at(-1).readyState === 2) h.tick(3000);
  assert.deepEqual(h.lost, ['/events'], 'one loss is logged once');
  const n = h.sources.length; h.sources.at(-1).open(); assert.equal(h.pill.hidden, true);
  h.sources[0].error(); h.tick(5000); assert.equal(h.pill.hidden, true); assert.equal(h.sources.length, n);
});
test('reopening on a connection that died asleep: 10 s of silence, then back, and nothing is said', () => {
  const h = harness(); h.create('/events'); h.sources[0].open();
  h.document.hidden = true; h.event('visibilitychange'); h.tick(3600000);
  h.document.hidden = false; h.event('visibilitychange');
  for (let i = 0; i < 20; i++) { h.tick(500); assert.equal(h.pill.hidden, true); }
  h.sources.at(-1).error(); h.tick(500); h.sources.at(-1).open(); h.tick(20000);
  assert.equal(h.pill.hidden, true); assert.deepEqual(h.lost, []);
});
test('a phone that slept without saying so gets the same wait on waking', () => {
  const h = harness(); h.create('/events'); h.sources[0].open();
  h.tick(45000); assert.equal(h.sources.length, 2); assert.equal(h.pill.hidden, true);
  h.tick(10000); assert.equal(h.pill.hidden, true); h.sources[1].open(); assert.equal(h.pill.hidden, true);
});
test('message clears the warning even without a fresh open callback', () => {
  const h = harness(); const s = h.create('/events'); let received = 0; s.onmessage = () => received++;
  h.tick(15000); assert.equal(h.pill.hidden, false);
  h.sources[0].message(); assert.equal(h.pill.hidden, true); assert.equal(received, 1);
});
test('background suspends streams; wake gets a fresh connection and grace, not an expired timeout', () => {
  const h = harness(); h.create('/events'); h.sources[0].open(); h.sources[0].error();
  h.document.hidden = true; h.event('visibilitychange'); h.tick(60000);
  assert.equal(h.pill.hidden, true); assert.equal(h.sources.length, 1);
  h.document.hidden = false; h.event('visibilitychange'); h.sources[1].open(); h.tick(4000);
  assert.equal(h.pill.hidden, true); assert.equal(h.sources.length, 2);
});
test('heartbeat detects half-open streams but healthy quiet streams stay connected', () => {
  const h = harness(); h.create('/events'); h.sources[0].open();
  for (let i = 0; i < 5; i++) { h.tick(20000); h.sources[0].beat(); }
  assert.equal(h.sources.length, 1); assert.equal(h.pill.hidden, true);
  h.tick(45000); assert.equal(h.sources.length, 2); h.tick(15000); assert.equal(h.pill.hidden, false);
  h.sources[1].open(); assert.equal(h.pill.hidden, true);
});
test('all required streams count; removing a task stream clears its warning and never reopens it', () => {
  const h = harness(); h.create('/events'); const task = h.create('/t/T-1/live');
  h.sources[0].open(); h.sources[1].open(); h.sources[1].error(); h.tick(15000);
  assert.equal(h.pill.hidden, false); task.close(); assert.equal(h.pill.hidden, true);
  const n = h.sources.length; h.tick(5000); assert.equal(h.sources.length, n);
});
test('offline shows immediately, online verifies connection, bfcache restores fresh streams', () => {
  const h = harness(); h.create('/events'); h.sources[0].open();
  h.navigator.onLine = false; h.event('offline'); assert.equal(h.pill.textContent, 'Offline'); assert.equal(h.pill.hidden, false);
  h.navigator.onLine = true; h.event('online'); h.tick(15000); assert.equal(h.pill.hidden, false);
  h.sources.at(-1).open(); assert.equal(h.pill.hidden, true);
  h.event('pagehide'); h.event('pageshow', { persisted: true });
  h.sources.at(-1).open(); assert.equal(h.pill.hidden, true);
});

test('opening the cached app offline shows Offline immediately', () => {
  const h = harness(); h.navigator.onLine = false; h.create('/events');
  assert.equal(h.pill.hidden, false); assert.equal(h.pill.textContent, 'Offline'); assert.equal(h.sources.length, 0);
});
