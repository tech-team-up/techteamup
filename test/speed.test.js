import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { createApp, updateStrip } from '../src/server.js';
import { getTask, openDb } from '../src/db.js';
import { setup, quiet, until } from './helpers.js';
import { dayLabel, fullStamp, hm, stamp, timeTag } from '../public/when.js';

// Speed: what keeps pages quick.

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

const raw = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

test('pages and JSON go gzipped to browsers that take it, and plain to those that do not', async (t) => {
  const { base, tasks } = await serve(t);
  for (let i = 0; i < 30; i++) await tasks.create({ brand: 'HC', title: `Task number ${i} with a longer title`, brief: 'b', start: false });
  const gz = await raw(`${base}/`, { 'Accept-Encoding': 'gzip, deflate, br' });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(gz.headers['content-type'], /text\/html/);
  assert.match(gz.headers.vary, /Accept-Encoding/);
  const html = zlib.gunzipSync(gz.body).toString();
  assert.match(html, /Task number 29 with a longer title/);
  assert.ok(gz.body.length < html.length / 3, `compressed ${gz.body.length} of ${html.length}`);
  const plain = await raw(`${base}/`);
  assert.equal(plain.headers['content-encoding'], undefined);
  // The same page, but for its script nonce (a new one every response).
  const noNonce = (s) => s.replace(/ nonce="[^"]+"/g, '');
  assert.equal(noNonce(plain.body.toString()), noNonce(html));
  // JSON keeps its type.
  const pane = await raw(`${base}/t/HC-1/pane`, { 'Accept-Encoding': 'gzip', Accept: 'application/json' });
  assert.match(pane.headers['content-type'], /application\/json/);
  assert.match(JSON.parse(zlib.gunzipSync(pane.body).toString()).html, /Task number 0/);
});

test('an open task refreshing while its run goes fetches the history once, not on every refresh', async (t) => {
  const { base, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'HC', title: 'Busy one', brief: 'b' });
  await until(() => tasks.activeRun(getTask(db, 'HC-1').id) && tasks.liveEvents(getTask(db, 'HC-1').id)?.startedAt);
  let fetched = 0;
  const messages = adapter.messages;
  adapter.messages = async (sid) => {
    fetched++;
    return messages(sid);
  };
  for (let i = 0; i < 4; i++) assert.equal((await fetch(`${base}/t/HC-1/partial`)).status, 200);
  await fetch(`${base}/t/HC-1/pane?peek=1`, { headers: { Accept: 'application/json' } });
  assert.equal(fetched, 1);
});

test('a card strip records when it was worked out, so a restart only looks again at tasks changed since', async (t) => {
  const { db, tasks, adapter } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'HC', title: 'Strip', brief: 'b', start: false });
  const files = { enabled: true, latestImages: async () => [] };
  assert.equal(getTask(db, 'HC-1').strip_at, null);
  await updateStrip({ db, adapter, files }, getTask(db, 'HC-1'));
  const at = getTask(db, 'HC-1').strip_at;
  assert.ok(at >= getTask(db, 'HC-1').updated_at);
  const stale = () => db.prepare('SELECT ref FROM tasks WHERE strip_at IS NULL OR updated_at > strip_at').all().map((r) => r.ref);
  assert.deepEqual(stale(), []);
  db.prepare('UPDATE tasks SET updated_at = ? WHERE ref = ?').run(at + 1000, 'HC-1');
  assert.deepEqual(stale(), ['HC-1']);
});

test('the same SQL is compiled once and reused, and the store of statements stays bounded', () => {
  const db = openDb(':memory:');
  const a = db.prepare('SELECT 1 AS x');
  assert.equal(db.prepare('SELECT 1 AS x'), a);
  assert.equal(a.get().x, 1);
  for (let i = 0; i < 2500; i++) db.prepare(`SELECT ${i} AS x`);
  assert.equal(db.prepare('SELECT 2499 AS x').get().x, 2499);
  db.close();
});

test('times read the same as the standard formatting they replace', () => {
  const TZ = 'Europe/London';
  const now = Date.UTC(2026, 9, 25, 9, 0);
  const cases = [now - 3600e3, now - 86400e3, now - 40 * 86400e3, Date.UTC(2025, 2, 30, 0, 30), Date.UTC(2026, 9, 25, 0, 30), Date.UTC(2027, 0, 1, 0, 10), new Date(now - 7200e3).toISOString()];
  for (const ms of cases) {
    const d = new Date(ms);
    assert.equal(hm(ms), d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }));
    const day = `${d.toLocaleDateString('en-GB', { timeZone: TZ, weekday: 'long' })} ${d.toLocaleDateString('en-GB', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' })}`;
    assert.equal(fullStamp(ms), `${day}, ${d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' })}`);
    assert.ok(stamp(ms, { nowMs: now }));
    assert.ok(dayLabel(ms, now));
    assert.match(timeTag(ms, { nowMs: now }), /^<time class="t" datetime="/);
  }
  assert.equal(stamp(Date.UTC(2025, 2, 30, 0, 30), { nowMs: now }), '30 Mar 2025');
  assert.equal(stamp(now - 40 * 86400e3, { time: true, nowMs: now }), '15 Sept 10:00'.replace('Sept', new Date(now - 40 * 86400e3).toLocaleDateString('en-GB', { timeZone: TZ, month: 'short' })));
  assert.equal(dayLabel(now + 86400e3, now), 'Tomorrow');
});
