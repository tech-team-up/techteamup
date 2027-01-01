import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createVoice } from '../src/voice.js';
import { quiet, setup } from './helpers.js';

// Who can call what. Every route the app registers is tried with each
// caller that is not meant to reach it: nobody, the agent's MCP key, a second agent's urgent key, the voice
// service's key, and the owner's own login sent from another site. A route added later is covered
// by itself, because the list comes from the app's own router, not from this file.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const URGENT = 'urgent-key-for-tests';
const VOICE = 'voice-key-for-tests';

// Paths anyone may load (the login page and what the installed app needs) and paths that check a
// key of their own instead of the login.
const OPEN = [/^\/login$/, /^\/account-deleted$/, /^\/forgot$/, /^\/reset\//, /^\/api\/version$/, /^\/healthz$/, /^\/manifest\.webmanifest$/, /^\/sw\.js$/, /^\/favicon\.ico$/];
const KEYED = {
  mcp: [/^\/mcp$/, /^\/api\/agent\/(may|cut|files(\/:id)?)$/, /^\/api\/slots\/(routine|helpers|status)/, /^\/api\/urgent/, /^\/files\//],
  urgent: [/^\/api\/urgent/],
  voice: [/^\/api\/voice\//],
};

function routesOf(app) {
  const out = [];
  for (const layer of app.router.stack) {
    if (!layer.route) continue;
    const paths = [].concat(layer.route.path);
    for (const p of paths) for (const m of Object.keys(layer.route.methods)) if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) out.push({ method: m.toUpperCase(), path: p });
  }
  return out;
}

const fill = (p, ref) => p.replace(/:ref/g, ref).replace(/:(id|sid|code|words|key|act|n|slug|build|type|kind|name|path|file|q)\b/g, (m, k) => (k === 'words' ? 'x' : k === 'code' ? 'abc234' : '1')).replace(/\*\w*/g, 'x');

async function app(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, url: 'http://127.0.0.1:9', token: VOICE, log: quiet });
  const a = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, urgentToken: URGENT, log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  voice.attach(server);
  t.after(() => {
    voice.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'owner@example.test', password: PW, next: '/' }) });
  const cookie = r.headers.get('set-cookie').split(';')[0];
  const { ref } = await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Matrix task', brief: 'x', start: false });
  return { ...ctx, base, cookie, ref, routes: routesOf(a) };
}

// 429: the voice API's limit on wrong tokens (voice.js), itself a refusal.
const refused = (s) => s === 401 || s === 403 || s === 303 || s === 429;

// Routes added later are in the list the matrix walks
// (the Processes pages), so every test below covers them too.
test('the matrix walks the Processes pages', async (t) => {
  const a = await app(t);
  const paths = new Set(a.routes.map((r) => `${r.method} ${r.path}`));
  for (const p of ['GET /processes', 'GET /processes/:slug', 'GET /processes/:slug/chat']) assert.ok(paths.has(p), `${p} not in the route list`);
});

// The share target, the as-you-type search, the test view switch and the
// workspace pages are in the list too.
test('the matrix walks the share, search, test view and workspace routes', async (t) => {
  const a = await app(t);
  const paths = new Set(a.routes.map((r) => `${r.method} ${r.path}`));
  for (const p of ['GET /share', 'POST /share', 'GET /share/tasks', 'GET /api/search', 'GET /search', 'GET /tests/view', 'GET /w/:slug', 'GET /w/:slug/chat']) assert.ok(paths.has(p), `${p} not in the route list`);
});

// The share menu's POST may carry no Origin, so it is let through on fetch metadata alone: the
// browser's own launch (none) or this site (same-origin). Another site's form post is refused even
// with the owner's login, and nothing is kept.
test('a share posted by another site is refused; the phone\'s own share launch is taken', async (t) => {
  const a = await app(t);
  const form = () => {
    const f = new FormData();
    f.set('text', 'pt1201 shared text');
    f.set('files', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
    return f;
  };
  const before = a.db.prepare('SELECT COUNT(*) AS n FROM files').get().n;
  for (const site of ['cross-site', 'same-site', '']) {
    const res = await fetch(`${a.base}/share`, { method: 'POST', redirect: 'manual', headers: { cookie: a.cookie, ...(site ? { 'Sec-Fetch-Site': site } : {}) }, body: form() });
    assert.equal(res.status, 403, `Sec-Fetch-Site ${site || '(none)'}`);
  }
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, before, 'nothing kept from a refused share');
  // Signed out, the launch goes to sign-in and keeps nothing either.
  const out = await fetch(`${a.base}/share`, { method: 'POST', redirect: 'manual', headers: { 'Sec-Fetch-Site': 'none' }, body: form() });
  assert.equal(out.status, 303);
  assert.match(out.headers.get('location') || '', /^\/login\?/);
  assert.equal(a.db.prepare('SELECT COUNT(*) AS n FROM files').get().n, before);
  // The phone's own launch, signed in: the share page opens with the words as data, not markup.
  const ok = await fetch(`${a.base}/share`, { method: 'POST', redirect: 'manual', headers: { cookie: a.cookie, 'Sec-Fetch-Site': 'none' }, body: form() });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /pt1201 shared text/);
});

test('every route: no login and no key is refused, except the public ones', async (t) => {
  const a = await app(t);
  assert.ok(a.routes.length > 90, `only ${a.routes.length} routes found`);
  const bad = [];
  for (const r of a.routes) {
    if (OPEN.some((x) => x.test(r.path))) continue;
    const res = await fetch(a.base + fill(r.path, a.ref), { method: r.method, redirect: 'manual', headers: { Origin: a.base, 'Content-Type': 'application/json' }, body: r.method === 'GET' || r.method === 'HEAD' ? undefined : '{}' });
    if (!refused(res.status)) bad.push(`${r.method} ${r.path} -> ${res.status}`);
    if (res.status === 303 && !/^\/login\?/.test(res.headers.get('location') || '')) bad.push(`${r.method} ${r.path} -> 303 ${res.headers.get('location')}`);
  }
  assert.deepEqual(bad, []);
});

test('every route: each key reaches only its own routes, never the owner\'s', async (t) => {
  const a = await app(t);
  const bad = [];
  for (const [name, key] of [['mcp', MCP], ['urgent', URGENT], ['voice', VOICE]]) {
    for (const r of a.routes) {
      if (OPEN.some((x) => x.test(r.path)) || KEYED[name].some((x) => x.test(r.path))) continue;
      const res = await fetch(a.base + fill(r.path, a.ref), { method: r.method, redirect: 'manual', headers: { Authorization: `Bearer ${key}`, Origin: a.base, 'Content-Type': 'application/json' }, body: r.method === 'GET' ? undefined : '{}' });
      if (!refused(res.status)) bad.push(`${name}: ${r.method} ${r.path} -> ${res.status}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('every route: the owner\'s login sent from another site or another port changes nothing', async (t) => {
  const a = await app(t);
  const bad = [];
  const other = a.base.replace(/:(\d+)$/, (m, p) => `:${Number(p) + 1}`);
  for (const r of a.routes) {
    if (r.method === 'GET' || OPEN.some((x) => x.test(r.path)) || Object.values(KEYED).flat().some((x) => x.test(r.path))) continue;
    for (const origin of [null, 'https://evil.example', other]) {
      const res = await fetch(a.base + fill(r.path, a.ref), { method: r.method, redirect: 'manual', headers: { cookie: a.cookie, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: '{}' });
      if (res.status !== 403) bad.push(`${r.method} ${r.path} from ${origin || 'no origin'} -> ${res.status}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the voice API takes only the voice key: not the owner\'s login, the MCP key or the urgent key', async (t) => {
  const a = await app(t);
  const bad = [];
  for (const r of a.routes.filter((x) => /^\/api\/voice\//.test(x.path))) {
    for (const [name, h] of [['login', { cookie: a.cookie, Origin: a.base }], ['mcp', { Authorization: `Bearer ${MCP}` }], ['urgent', { Authorization: `Bearer ${URGENT}` }], ['wrong length', { Authorization: `Bearer ${VOICE}x` }]]) {
      const res = await fetch(a.base + fill(r.path, a.ref), { method: r.method, headers: { ...h, 'Content-Type': 'application/json' }, body: r.method === 'GET' ? undefined : '{"text":"x","kind":"approve"}' });
      if (res.status !== 401 && res.status !== 429) bad.push(`${name}: ${r.method} ${r.path} -> ${res.status}`);
    }
  }
  assert.deepEqual(bad, []);
  // And the voice key is not a key anywhere else.
  for (const p of ['/mcp', '/api/urgent', '/api/slots/routine', '/api/slots/helpers']) {
    const res = await fetch(a.base + p, { method: 'POST', headers: { Authorization: `Bearer ${VOICE}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    assert.equal(res.status, 401, p);
  }
  const f = await fetch(`${a.base}/files/1`, { headers: { Authorization: `Bearer ${VOICE}` }, redirect: 'manual' });
  assert.ok(refused(f.status), `/files with the voice key -> ${f.status}`);
});
