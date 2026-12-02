import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { fingerprint, topFrame } from '../src/errors.js';
import { quiet, setup } from './helpers.js';

// Every script and stylesheet the app renders carries the build (app-product-principles
// section 14), done once: pages load them from /static/v/<build>/, so every relative import a
// module makes resolves inside that same build and an old cached copy can never be picked up by
// a newer page. No module may version itself by hand.
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const jsFiles = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? jsFiles(path.join(dir, d.name)) : /\.m?js$/.test(d.name) && d.name !== 'sw.js' ? [path.join(dir, d.name)] : []));

async function serve(t, version) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', version, log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('every import in the app scripts is relative with no hand-made version tag', () => {
  const bad = [];
  for (const file of jsFiles(PUBLIC)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/^\s*import\s[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm)) {
      const spec = m[1] || m[2] || m[3];
      if (!spec.startsWith('./') && !spec.startsWith('../')) bad.push(`${path.relative(PUBLIC, file)}: ${spec} (not relative)`);
      else if (/[?#]/.test(spec)) bad.push(`${path.relative(PUBLIC, file)}: ${spec} (hand-made version tag)`);
    }
  }
  assert.deepEqual(bad, []);
});

test('the page loads every script and stylesheet from the build folder, and the build folder serves them', async (t) => {
  const base = await serve(t, 'abc1234');
  const html = await (await fetch(`${base}/`)).text();
  const own = [...html.matchAll(/<(?:script|link)\b[^>]*?(?:src|href)="(\/static\/[^"]+\.(?:m?js|css)[^"]*)"/g)].map((m) => m[1]);
  assert.ok(own.length >= 2, `scripts/stylesheets found: ${own.join(', ')}`);
  for (const url of own) assert.match(url, /^\/static\/v\/abc1234\/[^?]+$/, `${url} carries the build in its path`);
  assert.match(html, /<script type="module" src="\/static\/v\/abc1234\/app\.js"><\/script>/);
  for (const name of ['app.js', 'task.js', 'describe.js', 'feedback/feedback-tab.js', 'app.css']) {
    const r = await fetch(`${base}/static/v/abc1234/${name}`);
    assert.equal(r.status, 200, name);
    assert.equal(await r.text(), fs.readFileSync(path.join(PUBLIC, name), 'utf8'), `${name} is the current file`);
    assert.match(r.headers.get('cache-control'), /immutable/, `${name} for this build never changes`);
  }
  // A page still open from an earlier build gets the current file, but it isn't cached as that build's.
  const old = await fetch(`${base}/static/v/0ld0000/describe.js`);
  assert.equal(old.status, 200);
  assert.doesNotMatch(old.headers.get('cache-control') || '', /immutable/);
  assert.equal((await fetch(`${base}/static/v/abc1234/%2e%2e/%2e%2e/src/server.js`)).status, 404, 'nothing outside public/ is served');
});

test('the service worker is stamped with the build and pre-caches every app script from that build', async (t) => {
  const base = await serve(t, 'abc1234');
  const r = await fetch(`${base}/sw.js`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('cache-control'), /no-cache/);
  const sw = await r.text();
  assert.match(sw, /const BUILD = "abc1234";/);
  const files = JSON.parse(sw.match(/const FILES = (\[.*?\]);/)[1]);
  for (const file of jsFiles(PUBLIC).map((f) => path.relative(PUBLIC, f).split(path.sep).join('/'))) assert.ok(files.includes(file), `${file} is pre-cached`);
  assert.ok(files.includes('app.css'));
  // A different build gives a different worker script, so the browser installs it at once.
  const other = await (await fetch(`${await serve(t, 'def5678')}/sw.js`)).text();
  assert.notEqual(other, sw);
});

test('an error keeps its group across releases although script paths now carry the build', () => {
  const a = 'TypeError: x\n    at refresh (https://h/static/v/abc1234/task.js:10:5)';
  const b = 'TypeError: x\n    at refresh (https://h/static/v/def5678/task.js:10:5)';
  assert.equal(topFrame(a), 'refresh public/task.js');
  assert.equal(topFrame('boom@https://h/static/v/abc1234/feedback/feedback-tab.js:12:3'), 'boom public/feedback/feedback-tab.js');
  assert.equal(topFrame('TypeError: x\n    at refresh (https://h/static/task.js?v=9:10:5)'), 'refresh public/task.js');
  const fp = (stack) => fingerprint({ source: 'browser', kind: 'js', message: 'x', stack });
  assert.equal(fp(a), fp(b));
  assert.equal(fp(a), fp('TypeError: x\n    at refresh (https://h/static/task.js?v=1:10:5)'), 'groups from before the change carry on');
});
