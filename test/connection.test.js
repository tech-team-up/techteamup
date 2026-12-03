import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function harness() {
  let now = 0, id = 0;
  const timers = new Map(), listeners = {}, sources = [];
  const pill = { hidden: true, textContent: '' };
  const document = { hidden: false, querySelector: () => pill, addEventListener: (t, fn) => { listeners[t] = fn; } };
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
  const context = vm.createContext({ document, navigator, EventSource: ES, Date: { now: () => now }, window: { addEventListener: (t, fn) => { listeners[t] = fn; } }, setTimeout: timer, setInterval: (fn, ms) => timer(fn, ms, true), clearTimeout: (i) => timers.delete(i), clearInterval: (i) => timers.delete(i) });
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
  return { create: context.liveStream, sources, pill, tick, document, navigator, event: (t, e = {}) => listeners[t](e) };
}

test('HTTP failure recreates a CLOSED stream; opening clears the pill immediately', () => {
  const h = harness(); h.create('/events'); h.sources[0].open(); h.sources[0].error();
  h.tick(2999); assert.equal(h.pill.hidden, true);
  h.tick(1); assert.equal(h.pill.hidden, false); assert.equal(h.sources.length, 2);
  h.sources[1].open(); assert.equal(h.pill.hidden, true);
  h.sources[0].error(); h.tick(5000); assert.equal(h.pill.hidden, true); assert.equal(h.sources.length, 2);
});
test('message clears the warning even without a fresh open callback', () => {
  const h = harness(); const s = h.create('/events'); let received = 0; s.onmessage = () => received++;
  h.tick(3000); assert.equal(h.pill.hidden, false);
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
  h.tick(45000); assert.equal(h.sources.length, 2); assert.equal(h.pill.hidden, false);
  h.sources[1].open(); assert.equal(h.pill.hidden, true);
});
test('all required streams count; removing a task stream clears its warning and never reopens it', () => {
  const h = harness(); h.create('/events'); const task = h.create('/t/T-1/live');
  h.sources[0].open(); h.sources[1].open(); h.sources[1].error(); h.tick(3000);
  assert.equal(h.pill.hidden, false); task.close(); assert.equal(h.pill.hidden, true);
  const n = h.sources.length; h.tick(5000); assert.equal(h.sources.length, n);
});
test('offline shows immediately, online verifies connection, bfcache restores fresh streams', () => {
  const h = harness(); h.create('/events'); h.sources[0].open();
  h.navigator.onLine = false; h.event('offline'); assert.equal(h.pill.textContent, 'Offline'); assert.equal(h.pill.hidden, false);
  h.navigator.onLine = true; h.event('online'); h.tick(3000); assert.equal(h.pill.hidden, false);
  h.sources.at(-1).open(); assert.equal(h.pill.hidden, true);
  h.event('pagehide'); h.event('pageshow', { persisted: true });
  h.sources.at(-1).open(); assert.equal(h.pill.hidden, true);
});

test('opening the cached app offline shows Offline immediately', () => {
  const h = harness(); h.navigator.onLine = false; h.create('/events');
  assert.equal(h.pill.hidden, false); assert.equal(h.pill.textContent, 'Offline'); assert.equal(h.sources.length, 0);
});
