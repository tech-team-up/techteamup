import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createAuth, setOwner, safeNext } from '../src/auth.js';
import { openDb } from '../src/db.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';

async function serve(t, ctx = setup(), { delayMs = 5 } = {}) {
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...ctx, base, origin: base };
}

const login = (base, email, password, extra = {}) =>
  fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, ...extra }, body: new URLSearchParams({ email, password, next: '/t/SC-1' }) });

test('logged out: pages go to the login page, APIs get 401, MCP still works with its token', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'Owner@Example.test', PW);
  const { base } = await serve(t, ctx);
  const page = await fetch(`${base}/t/SC-1`, { redirect: 'manual', headers: { Accept: 'text/html' } });
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login?next=%2Ft%2FSC-1');
  assert.equal((await fetch(`${base}/live-list?path=/`)).status, 401);
  assert.equal((await fetch(`${base}/t/SC-1/partial`)).status, 401);
  assert.equal((await fetch(`${base}/api/version`)).status, 200);
  assert.equal((await fetch(`${base}/manifest.webmanifest`)).status, 200);
  assert.equal((await fetch(`${base}/login`)).status, 200);
  const mcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(mcp.status, 200);
});

test('sign in, use the app, survive a restart, sign out; CSRF and open redirects refused', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const { base } = await serve(t, ctx);
  assert.equal((await login(base, 'owner@example.test', PW, { Origin: 'https://evil.test' })).status, 403);
  const r = await login(base, 'OWNER@example.test', PW);
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/t/SC-1');
  const set = r.headers.get('set-cookie');
  assert.match(set, /ttu_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000/);
  const cookie = set.split(';')[0];
  assert.equal((await fetch(`${base}/`, { headers: { cookie } })).status, 200);
  // A state change from another site is refused even with the cookie.
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'T', brief: 'b', start: false });
  const csrf = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json', Origin: 'https://evil.test' }, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(csrf.status, 403);
  const ok = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json', Accept: 'application/json', Origin: base }, body: JSON.stringify({ text: 'hi' }) });
  assert.equal(ok.status, 200);
  // Restart: a new app on the same database still knows the session.
  const again = await serve(t, ctx);
  assert.equal((await fetch(`${again.base}/`, { headers: { cookie } })).status, 200);
  await fetch(`${again.base}/logout`, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: again.base } });
  assert.equal((await fetch(`${again.base}/`, { redirect: 'manual', headers: { cookie, Accept: 'text/html' } })).status, 303);
  assert.equal(safeNext('//evil.test/x'), '/');
  assert.equal(safeNext('https://evil.test'), '/');
  assert.equal(safeNext('/t/SC-1'), '/t/SC-1');
});

test('failed logins are slowed down and then locked for a while', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const { base } = await serve(t, ctx, { delayMs: 120 });
  const t0 = Date.now();
  assert.equal((await login(base, 'owner@example.test', 'wrong')).status, 401);
  assert.ok(Date.now() - t0 >= 110, 'a failed attempt takes time');
  for (let i = 0; i < 4; i++) await login(base, 'owner@example.test', 'wrong');
  const locked = await login(base, 'owner@example.test', PW);
  assert.equal(locked.status, 429);
  assert.match(await locked.text(), /Too many attempts/);
});

test('set-owner reads the password from stdin only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-owner-'));
  const DB_PATH = path.join(dir, 'x.db');
  const out = execFileSync('node', ['scripts/set-owner.js', '--email', 'owner@example.test'], { input: `${PW}\n`, env: { ...process.env, DB_PATH } }).toString();
  assert.match(out, /Owner set: owner@example.test/);
  assert.doesNotMatch(out, /horse/);
  const db = openDb(DB_PATH);
  assert.match(db.prepare('SELECT pass_hash FROM users').get().pass_hash, /^\$argon2id\$/);
  db.close();
  assert.throws(() => execFileSync('node', ['scripts/set-owner.js', '--email', 'owner@example.test'], { input: 'short', env: { ...process.env, DB_PATH }, stdio: 'pipe' }), /at least 12/);
});

test('set-owner on a script install sets the owner in the database the install runs on, not a new one in app/data', () => {
  // The install script keeps the code in <data home>/<name>/app and names the database in
  // <config home>/<name>/app.env (DB_PATH). Without DB_PATH given, set-owner must use that database.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-script-install-'));
  const home = path.join(root, 'share', 'ttu-test');
  const app = path.join(home, 'app');
  fs.mkdirSync(path.join(app, 'scripts'), { recursive: true });
  const repo = path.resolve(import.meta.dirname, '..');
  fs.copyFileSync(path.join(repo, 'scripts', 'set-owner.js'), path.join(app, 'scripts', 'set-owner.js'));
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(app, 'package.json'));
  fs.symlinkSync(path.join(repo, 'src'), path.join(app, 'src'));
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(app, 'node_modules'));
  const dbFile = path.join(home, 'data', 'techteamup.db');
  openDb(dbFile).close(); // the running install's database
  const conf = path.join(root, 'config');
  fs.mkdirSync(path.join(conf, 'ttu-test'), { recursive: true });
  fs.writeFileSync(path.join(conf, 'ttu-test', 'app.env'), `# Made by the TechTeamUp install script.\nPORT=3999\nDB_PATH=${dbFile}\nBACKUP_DIR=${home}/backups\n`);
  const env = { ...process.env, XDG_CONFIG_HOME: conf };
  delete env.DB_PATH;
  const out = execFileSync(process.execPath, [path.join(app, 'scripts', 'set-owner.js'), '--email', 'owner@example.test'], { input: `${PW}\n`, env, cwd: app }).toString();
  assert.match(out, /Owner set: owner@example.test/);
  assert.equal(fs.existsSync(path.join(app, 'data', 'techteamup.db')), false, 'no stray database made in app/data');
  const db = openDb(dbFile);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM users').get().n, 1, 'the owner is in the install\'s own database');
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('no other site may frame a page (only the app itself, for the frame it shows pages in during a call) and nothing is sniffed; a login post that is not a form answers 400, not a server error (security, 17 Nov 2026)', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const { base } = await serve(t, ctx);
  for (const p of ['/login', '/t/SC-1', '/api/version']) {
    const r = await fetch(`${base}${p}`, { redirect: 'manual' });
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', p);
    assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'self'(;|$)/, p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', p);
  }
  const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' });
  assert.equal(r.status, 400);
  const ok = await login(base, 'owner@example.test', PW);
  assert.equal(ok.status, 303);
});

test('sessions last 30 days, sliding; older 90-day sessions are capped to 30 days from now, never ended early (security, 18 Nov 2026)', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const DAY = 86400_000;
  let clock = Date.now();
  const now = () => clock;
  // A device signed in under the old 90-day rule, used yesterday: 89 days left.
  const crypto = await import('node:crypto');
  const oldToken = 'old-device-token';
  const uid = ctx.db.prepare('SELECT id FROM users').get().id;
  ctx.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(crypto.createHash('sha256').update(oldToken).digest('hex'), uid, clock - DAY, clock + 89 * DAY);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 5, now });
  // Capped on start, but the device is still signed in.
  const row = ctx.db.prepare('SELECT expires_at FROM sessions').get();
  assert.equal(row.expires_at, clock + 30 * DAY);
  const req = (token) => ({ headers: { cookie: `ttu_session=${token}` } });
  const res = () => ({ h: null, setHeader(k, v) { this.h = v; } });
  assert.ok(auth.session(req(oldToken), res()), 'an old session is not signed out by the change');
  // A new login gets a 30-day cookie.
  const r = res();
  assert.equal((await auth.login({ ip: '1.1.1.1' }, r, 'owner@example.test', PW)).ok, true);
  assert.match(r.h, /Max-Age=2592000(;|$)/);
  const newToken = r.h.split(';')[0].split('=')[1];
  // Used within the month: the expiry slides on.
  clock += 20 * DAY;
  const r2 = res();
  assert.ok(auth.session(req(newToken), r2));
  assert.match(r2.h, /Max-Age=2592000/);
  // Unused for 31 days: signed out.
  clock += 31 * DAY;
  assert.equal(auth.session(req(newToken), res()), null);
  assert.equal(auth.session(req(oldToken), res()), null);
});
