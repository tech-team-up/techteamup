// A release restart must not be logged as a fault by an open page.
// While the old process shuts down, the proxy answers new requests 502 but still
// reaches the old process on kept-alive connections, so the page's /healthz check after the 502
// used to read "ok, up for hours" and report it. The server now says it is stopping from the
// first moment of shutdown, and the page treats that as a restart; a 502 while the server is
// up and settled is still reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { markStopping, resetStopping } from '../src/bridge.js';
import { quiet, setup } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function serve(t, extra = {}) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', version: 'test1', log: quiet, ...extra });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    resetStopping();
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('/healthz says the server is stopping from the moment shutdown begins, and asks the proxy to close', async (t) => {
  const base = await serve(t);
  const before = await fetch(`${base}/healthz`);
  assert.equal(before.status, 200);
  assert.equal((await before.json()).ok, true);
  markStopping(); // first thing the SIGTERM handler does
  const during = await fetch(`${base}/healthz`);
  assert.equal(during.status, 503);
  assert.equal(during.headers.get('connection'), 'close');
  const h = await during.json();
  assert.equal(h.ok, false);
  assert.equal(h.stopping, true);
  assert.equal(typeof h.up, 'number');
});

// The real path: a request already in progress when shutdown begins. Node keeps its connection
// open afterwards, and the proxy sent the page's /healthz down it to the old process.
test('an answer in progress when shutdown begins closes its connection, so the old process takes no more requests', async (t) => {
  let release;
  const held = new Promise((r) => (release = r));
  const base = await serve(t, { usage: { get: () => held } });
  const { port } = new URL(base);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const get = (p) =>
    new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: p, agent }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, socket: res.socket }));
      }).on('error', reject);
    });
  const first = await get('/healthz');
  assert.equal(first.connection, 'keep-alive');
  const busy = get('/api/usage');
  await new Promise((r) => setTimeout(r, 50));
  markStopping();
  release(null);
  const answered = await busy;
  assert.equal(answered.status, 200);
  assert.equal(answered.connection, 'close');
});

// Runs public/errors.js as the browser does, with a fetch that answers the page's request 502
// and /healthz as given; returns the error reports the page sent.
async function pageSees(healthz) {
  const posted = [];
  const store = {};
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (u === '/api/errors') {
      posted.push(...JSON.parse(init.body));
      return { ok: true, status: 200 };
    }
    if (u === '/healthz') return { ok: healthz.status < 400, status: healthz.status, json: async () => healthz.body };
    return { ok: false, status: 502 };
  };
  const window = {
    fetch: fakeFetch,
    addEventListener() {},
    innerWidth: 1535,
    innerHeight: 1594,
  };
  const sandbox = {
    window,
    document: { documentElement: { dataset: { build: 'test' } }, visibilityState: 'visible', addEventListener() {} },
    location: { origin: 'https://app.test', pathname: '/', search: '?tab=working' },
    navigator: { onLine: true },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    addEventListener() {},
    innerWidth: 1535,
    innerHeight: 1594,
    setTimeout: (fn) => setTimeout(fn, 0), // the 1.5s wait, without waiting
    clearTimeout,
    setInterval: () => 0, // the reporter's sleep tick: the page never sleeps here
    Date,
    JSON,
    Object,
    String,
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'public', 'errors.js'), 'utf8'), sandbox);
  await window.fetch('/live-list');
  await new Promise((r) => setTimeout(r, 20));
  return posted;
}

test('a 502 while the old process is stopping is a restart, not an error', async () => {
  const sent = await pageSees({ status: 503, body: { ok: false, stopping: true, up: 86400 } });
  assert.deepEqual(sent, []);
});

test('a 502 while the server is up and settled is still reported', async () => {
  const sent = await pageSees({ status: 200, body: { ok: true, up: 86400 } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'fetch');
  assert.equal(sent[0].message, 'GET /live-list answered 502');
});

test('a 502 just after a release (new process under a minute old) is a restart', async () => {
  const sent = await pageSees({ status: 200, body: { ok: true, up: 5 } });
  assert.deepEqual(sent, []);
});
