import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { readQuiet } from '../src/quiet.js';
import { quiet, setup } from './helpers.js';

// The phone quiet hours setting is the owner's alone. Nobody
// signed out, no agent key and no other site using the owner's login can read or change it, and a
// refused change leaves the saved setting exactly as it was. Values shown back are escaped.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

async function app(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'owner@example.test', password: PW, next: '/' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  return { ...ctx, base, cookie };
}

const form = (o) => new URLSearchParams(Object.entries(o).flatMap(([k, v]) => [].concat(v).map((x) => [k, String(x)])));
const ON = { on: '1', days: ['1', '2', '3', '4', '5', '6', '7'], start: '00:00', end: '00:01', summary: '0' };

test('quiet hours: only the owner, from the app itself, can change them', async (t) => {
  const { db, base, cookie } = await app(t);
  const before = JSON.stringify(readQuiet(db));
  const post = (headers) => fetch(`${base}/settings`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: form(ON) });
  assert.equal((await post({})).status, 401, 'signed out');
  assert.equal((await post({ Authorization: `Bearer ${MCP}` })).status, 401, 'agent key');
  assert.equal((await post({ Cookie: cookie, Origin: 'https://evil.example' })).status, 403, 'owner login from another site');
  assert.equal((await post({ Cookie: cookie })).status, 403, 'owner login with no Origin or Referer');
  assert.equal(JSON.stringify(readQuiet(db)), before, 'refused changes leave the setting as it was');
  const get = await fetch(`${base}/settings`, { redirect: 'manual', headers: { Authorization: `Bearer ${MCP}`, Accept: 'application/json' } });
  assert.equal(get.status, 401, 'agent key cannot read the settings page');
  const ok = await post({ Cookie: cookie, Origin: base });
  assert.equal(ok.status, 303, 'the owner can save');
  assert.equal(readQuiet(db).on, true);
});

test('quiet hours: a refused value is shown back escaped', async (t) => {
  const { base, cookie } = await app(t);
  const r = await fetch(`${base}/settings`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: base }, body: form({ on: '1', days: '1', start: '"><script>alert(1)</script>', end: '18:00' }) });
  assert.equal(r.status, 400);
  const html = await r.text();
  assert.ok(!html.includes('<script>alert(1)</script>'), 'no markup from the request');
  assert.ok(html.includes('&lt;script&gt;'), 'shown as text');
});
