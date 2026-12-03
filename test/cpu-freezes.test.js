// The app froze for 1-2 s at a time on its only thread, doing CPU work (SYS-1363): a live profile
// found the same few things filling those stretches.
// 1. Every task page view, live refresh, run end and worker change re-parsed the task's whole
//    transcript and every helper's transcript to find its newest images (updateStrip -> taskFiles),
//    6-7% of the thread on a normal afternoon; with the helpers' reads already held, one task's
//    whole set ran as one unbroken stretch, and refreshes piled up several at once.
// 2. Dates were formatted by building a new Intl formatter per call (toLocale*String with options,
//    new Intl.DateTimeFormat): the process map built thousands per page, two thirds of /overview
//    and /processes (0.5-0.9 s each).
// 3. Pages were gzipped with zlib.gzipSync on the request thread.
//    A voice call's reply polls did the same to the task it was on.
// 4. Each list render looked up every open task one by one (a running turn? a running worker? parked?).
// Each is pinned here by what it does, never by timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createApp, taskFiles, updateStrip } from '../src/server.js';
import { transcriptWork } from '../src/timeline.js';
import { conversation, repliesSince } from '../src/voice.js';
import { scheduleWords, ukOffset } from '../src/processes.js';
import { appClock, setClock } from '../src/clock.js';
import { localeDate, localeNumber, localeString, localeTime } from '../src/clock.js';
import { quiet, setup } from './helpers.js';

const transcript = (n, tag = 'a') => {
  const rows = [{ id: 1, role: 'user', content: `Task "x": brief ${tag}`, timestamp: 1_790_000_000 }];
  for (let i = 0; i < n; i++) {
    rows.push({ id: rows.length + 1, role: 'assistant', content: `Making the chart ${i}`, tool_calls: [{ id: `c${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command: `python3 plot.py > /home/tom/.hermes/tmp/SYS-1/chart-${i}.png` }) } }], timestamp: 1_790_000_000 + i });
    rows.push({ id: rows.length + 1, role: 'tool', tool_call_id: `c${i}`, content: JSON.stringify({ output: `saved /home/tom/.hermes/tmp/SYS-1/chart-${i}.png`, exit_code: 0 }), timestamp: 1_790_000_000 + i });
  }
  return rows;
};
// The same history read again: a fresh copy each time, as the Hermes client hands out. The first
// row's tool-free content is read by every parse; reads are counted through a getter on each copy.
const copyCounting = (rows, counter) =>
  rows.map((r, i) => {
    if (i !== 1) return { ...r };
    const c = { ...r };
    const calls = c.tool_calls;
    delete c.tool_calls;
    Object.defineProperty(c, 'tool_calls', { enumerable: true, get: () => (counter.n++, calls) });
    return c;
  });

test('an unchanged transcript is parsed once, however often its files are asked for', () => {
  const rows = transcript(40);
  const counter = { n: 0 };
  const a = transcriptWork(copyCounting(rows, counter));
  const readsOnce = counter.n;
  assert.ok(readsOnce > 0);
  const b = transcriptWork(copyCounting(rows, counter));
  const c = transcriptWork(copyCounting(rows, counter));
  assert.equal(counter.n, readsOnce, `parsed again: ${counter.n} reads for 3 asks (${readsOnce} for one)`);
  assert.deepEqual(b.files, a.files);
  assert.deepEqual(c.files.map((f) => f.path), a.files.map((f) => f.path));
  // Callers mark entries (unlookMade): one caller's marks never reach the next.
  b.files[0].made = true;
  assert.equal(transcriptWork(copyCounting(rows, counter)).files[0].made, a.files[0].made);
  // A new row is a new transcript: parsed again and the new file found.
  const more = transcript(41);
  assert.equal(transcriptWork(more).files.length > a.files.length, true);
});

test("a voice call's polls read the task's replies without parsing its whole history each time", () => {
  const rows = transcript(40);
  const counter = { n: 0 };
  repliesSince(copyCounting(rows, counter), 0);
  const once = counter.n;
  assert.ok(once > 0);
  for (let i = 0; i < 5; i++) {
    repliesSince(copyCounting(rows, counter), Date.now());
    conversation(copyCounting(rows, counter));
  }
  assert.equal(counter.n, once, `parsed ${counter.n / once} times for 11 reads of the same history`);
  // A new reply is seen at once.
  const more = [...rows, { id: rows.length + 1, role: 'assistant', content: 'All done.', timestamp: 1_790_001_000 }];
  assert.deepEqual(repliesSince(more, 1_790_000_999_000).map((r) => r.text), ['All done.']);
});

test("a task's helpers' transcripts are read with the event loop turning between them", async () => {
  const { db, tasks } = setup();
  const { ref } = await tasks.create({ brand: 'HC', project: 'Shop', title: 'Strip check', brief: 'b', start: false });
  tasks.stop();
  const t = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
  let ticked = false;
  const seen = [];
  const workers = {
    list: () => [1, 2, 3].map((n) => ({ id: n, n, kind: 'hermes_subagent', source_id: `s${n}`, task_id: t.id })),
    source: async (w) => {
      seen.push(ticked);
      return { msgs: transcript(5, String(w.n)), meta: {} };
    },
  };
  setImmediate(() => (ticked = true));
  await taskFiles({ db, adapter: { messages: async () => [] }, workers }, { ...t, session_id: null });
  assert.equal(seen.length, 3);
  assert.equal(seen[1], true, 'the second helper was read before the event loop could turn');
});

test("a task's strip is worked out once at a time: asks while one is going fold into one more", async () => {
  const { db, tasks } = setup();
  const { ref } = await tasks.create({ brand: 'HC', project: 'Shop', title: 'Strip fold', brief: 'b', start: false });
  tasks.stop();
  db.prepare('UPDATE tasks SET session_id = ? WHERE ref = ?').run('sess-fold', ref);
  const task = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
  assert.ok(task?.id);
  let reads = 0;
  const adapter = { messages: async () => (reads++, await new Promise((r) => setTimeout(r, 5)), transcript(3)) };
  const files = { enabled: true, latestImages: async () => [] };
  await Promise.all(Array.from({ length: 6 }, () => updateStrip({ db, adapter, files, workers: null }, task)));
  assert.ok(reads <= 2, `worked out ${reads} times for 6 asks at once`);
  // A later ask, once nothing is going, works it out again.
  await updateStrip({ db, adapter, files, workers: null }, task);
  assert.ok(reads <= 3);
});

test('no module in src builds a date or number formatter per call', () => {
  const bad = [];
  for (const f of fs.readdirSync(new URL('../src/', import.meta.url))) {
    if (!f.endsWith('.js') || f === 'clock.js') continue;
    const src = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    src.split('\n').forEach((line, i) => {
      if (/new Intl\.(DateTimeFormat|NumberFormat)\(/.test(line) || /\.toLocale(Date|Time)?String\(\s*'[^']*'\s*,\s*\{/.test(line)) bad.push(`${f}:${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  assert.deepEqual(bad, [], `use formatter/localeDate/localeTime/localeString/localeNumber from clock.js:\n${bad.join('\n')}`);
});

test('schedule words reuse their formatters', () => {
  const Real = Intl.DateTimeFormat;
  let built = 0;
  Intl.DateTimeFormat = function (...a) {
    built++;
    return new Real(...a);
  };
  Intl.DateTimeFormat.prototype = Real.prototype;
  Intl.DateTimeFormat.supportedLocalesOf = Real.supportedLocalesOf;
  try {
    const now = Date.parse('2026-12-03T16:00:00Z');
    for (let i = 0; i < 300; i++) scheduleWords(['17 9 * * 1-5', '0 */2 * * *', 'every 30m', '30 8 1 * *', 'once at 2027-01-04 09:00'][i % 5], new Date(now + i * 3_600_000).toISOString(), now);
  } finally {
    Intl.DateTimeFormat = Real;
  }
  assert.ok(built <= 10, `${built} formatters built for 300 schedules`);
});

test('the cached formatters read exactly as the toLocale calls they replace', () => {
  const zone = 'Europe/London';
  const opts = [
    [{ timeZone: zone }, 'en-CA'],
    [{ timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }],
    [{ timeZone: zone, weekday: 'long' }],
    [{ timeZone: zone, year: 'numeric' }],
    [{ timeZone: zone, day: 'numeric', month: 'short', year: 'numeric' }],
    [{ timeZone: 'UTC', day: 'numeric', month: 'short' }],
  ];
  const times = [[{ timeZone: zone, hour: '2-digit', minute: '2-digit' }], [{ timeZone: zone }]];
  const strings = [[{ timeZone: zone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }], [{ timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }], [{ timeZone: zone }]];
  for (let ms = Date.parse('2026-01-01T00:30:00Z'); ms < Date.parse('2027-01-01T00:00:00Z'); ms += 7 * 86_400_000 + 3_600_000 * 5) {
    const d = new Date(ms);
    for (const [o, lang = 'en-GB'] of opts) assert.equal(localeDate(d, lang, o), d.toLocaleDateString(lang, o));
    for (const [o] of times) assert.equal(localeTime(ms, 'en-GB', o), d.toLocaleTimeString('en-GB', o));
    for (const [o] of strings) assert.equal(localeString(d, 'en-GB', o), d.toLocaleString('en-GB', o));
  }
  for (const n of [0, 1.234, 12345.678, -3]) assert.equal(localeNumber(n, 'en-GB', { maximumFractionDigits: 2 }), n.toLocaleString('en-GB', { maximumFractionDigits: 2 }));
});

test('pages are compressed off the request thread', async (t) => {
  const { db, tasks } = setup();
  for (let i = 0; i < 30; i++) await tasks.create({ brand: 'HC', project: 'Shop', title: `Gzip page task ${i} ${'words '.repeat(20)}`, brief: 'b', start: false });
  const app = createApp({ db, tasks, adapter: null, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const real = zlib.gzipSync;
  let sync = 0;
  zlib.gzipSync = (...a) => (sync++, real(...a));
  t.after(() => {
    zlib.gzipSync = real;
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const plain = await (await fetch(`${base}/`, { headers: { 'Accept-Encoding': 'identity' } })).text();
  const res = await fetch(`${base}/`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  // fetch decompresses itself: the page reads the same as the plain one apart from per-request nonces.
  const strip = (s) => s.replace(/nonce="[^"]+"/g, '').replace(/nonce-[A-Za-z0-9+/=]+/g, '');
  assert.equal(strip(await res.text()), strip(plain));
  assert.equal(sync, 0, 'gzipSync ran on the request thread');
});

test('a list render reads what is running in one go, not once per open task', async (t) => {
  const { db, tasks } = setup();
  for (let i = 0; i < 40; i++) await tasks.create({ brand: 'HC', project: 'Shop', title: `Open task ${i}`, brief: 'b', start: false });
  const app = createApp({ db, tasks, adapter: null, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const prepare = db.prepare.bind(db);
  let perTask = 0;
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!/WHERE task_id = \? AND status = 'running'/.test(sql)) return st;
    return new Proxy(st, { get: (o, k) => (['get', 'all'].includes(k) ? (...a) => (perTask++, o[k](...a)) : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) });
  };
  try {
    assert.equal((await fetch(`${base}/live-list?path=%2F&tab=runs`)).status, 200);
  } finally {
    db.prepare = prepare;
  }
  assert.ok(perTask < 10, `${perTask} per-task running lookups for 40 open tasks`);
});

test('the UK offset kept per quarter hour is right on both sides of each clock change', () => {
  const was = { zone: appClock.zone, label: appClock.label };
  setClock({ zone: 'Europe/London', label: 'UK' });
  const real = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms)).map((q) => [q.type, q.value]));
    let diff = Number(p.hour) * 60 + Number(p.minute) - (new Date(ms).getUTCHours() * 60 + new Date(ms).getUTCMinutes());
    if (diff > 720) diff -= 1440;
    if (diff < -720) diff += 1440;
    return diff;
  };
  for (const edge of ['2026-03-29T01:00:00Z', '2026-10-25T01:00:00Z', '2027-03-28T01:00:00Z']) {
    const at = Date.parse(edge);
    for (let ms = at - 3_600_000; ms <= at + 3_600_000; ms += 60_000 * 7 + 13_000) assert.equal(ukOffset(ms), real(ms), new Date(ms).toISOString());
  }
  setClock(was);
});
