/* global window, document, caches */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { launchPage } from './cdp-page.js';

// After a release, a page the service worker controls must never run a module from the
// old build next to one from the new build (task.js importing callOutcome from an old cached
// describe.js stopped the whole page). One origin (a proxy) fronts the app as it was before the
// release ("old") and after it ("new"); every module the proxy serves is marked with the build
// that served it. After the release, ONE reload must run only new-build modules, with no page
// error, the new worker must take over (dropping the old build) while the page keeps talking to
// the old worker, and the page must still open offline from the cache.
//
// Chrome runs here with no DevTools session on the service worker (see cdp-page.js), and
// the page always talks to the old worker while the new one installs, so the slow hand-over path
// below is exercised on purpose instead of now and then under the full suite's load.
async function app(t, version) {
  const child = fork(new URL('./fixtures/build-app.js', import.meta.url), [], { env: { ...process.env, TEST_VERSION: version }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const [{ port }] = await once(child, 'message');
  return { port, version };
}

// From the page, while a new worker is installing: fetches and a tray 'sync' message, both of which
// go to the old (controlling) worker, as the app's own start-up requests do on a real phone.
const TALK_TO_OLD_WORKER_WHILE_INSTALLING = `(() => {
  window.__talkedWhileInstalling = 0;
  const t = setInterval(() => navigator.serviceWorker.getRegistration().then((reg) => {
    if (!reg || !reg.installing) return;
    window.__talkedWhileInstalling++;
    fetch('/push/key').catch(() => {});
    navigator.serviceWorker.controller?.postMessage({ type: 'sync', open: [], here: null });
  }), 3);
  setTimeout(() => clearInterval(t), 20000);
})();`;

test('a release never mixes old and new modules under the service worker, the new worker takes over while the page talks to the old one, and the app still opens offline', { timeout: 180000 }, async (t) => {
  const builds = { old: await app(t, 'b0ld000'), new: await app(t, 'b4ew111') };
  let live = builds.old; // null = the server can't be reached (offline)
  const proxy = http.createServer((req, res) => {
    if (!live) return req.socket.destroy();
    const { port, version } = live;
    const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${port}`, 'accept-encoding': 'identity' } }, (r) => {
      const name = new URL(req.url, 'http://x').pathname.match(/\/static\/(?:.*\/)?([\w-]+)\.m?js$/)?.[1];
      if (!name || r.statusCode !== 200) {
        res.writeHead(r.statusCode, r.headers);
        return r.pipe(res);
      }
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const body = `${Buffer.concat(chunks)}\n;(globalThis.__builds ||= {})[${JSON.stringify(name)}] = ${JSON.stringify(version)};\n`;
        const headers = { ...r.headers, 'content-length': Buffer.byteLength(body) };
        delete headers.etag;
        delete headers['last-modified'];
        res.writeHead(200, headers);
        res.end(body);
      });
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  const origin = `http://127.0.0.1:${proxy.address().port}`;

  const page = await launchPage({ viewport: { width: 1440, height: 900 } });
  t.after(() => page.close());
  const pageErrors = () => page.errors.filter((e) => e.kind === 'page' || /SyntaxError|module|import/i.test(e.text)).map((e) => e.text);

  const builtWith = () => page.evaluate(() => ({ ...(window.__builds || {}) }));
  const appRan = () => page.waitFor(() => !!(window.__builds?.app && window.__builds?.task && window.__builds?.describe), { what: 'app, task and describe modules ran' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Before the release: the service worker installs, takes the page, and has served its modules.
  await page.goto(origin);
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitFor(() => !!navigator.serviceWorker.controller, { what: 'the service worker controls the page' });
  await page.reload();
  await appRan();
  await sleep(500); // background refreshes of the cache settle
  const before = await builtWith();
  assert.ok(Object.keys(before).length >= 8, `modules seen before the release: ${Object.keys(before).join(', ')}`);
  assert.deepEqual([...new Set(Object.values(before))], ['b0ld000'], 'before the release every module is the old build');

  // The release: the same address now serves the new build. One reload, with the page talking to
  // the old worker all the while the new one installs.
  live = builds.new;
  const stopTalking = await page.onEveryDocument(TALK_TO_OLD_WORKER_WHILE_INSTALLING);
  await page.evaluate(() => (window.__builds = {}));
  await page.reload();
  await appRan();
  await sleep(300);
  const after = await builtWith();
  const stale = Object.entries(after).filter(([, v]) => v !== 'b4ew111').map(([k, v]) => `${k}=${v}`);
  assert.deepEqual(stale, [], `after one reload every module must be the new build (mixed: ${stale.join(', ')})`);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.build), 'b4ew111');
  assert.deepEqual(pageErrors(), [], 'no page error after the release');

  // The new worker takes over and keeps the new build for offline opening. Chrome hands over by
  // stopping the old worker once it is idle; when the page reached it in that instant it is started
  // again and the hand-over waits for its idle timeout (30 s in Chrome), so the limit is twice that,
  // for a loaded host. A worker that never takes over still fails.
  const CHROME_IDLE_TIMEOUT_MS = 30000;
  let keys = [];
  for (const end = Date.now() + 2 * CHROME_IDLE_TIMEOUT_MS; Date.now() < end; await sleep(200)) {
    keys = await page.evaluate(() => caches.keys());
    if (keys.includes('ttu-shell-b4ew111') && !keys.some((x) => x.startsWith('ttu-shell-') && x !== 'ttu-shell-b4ew111')) break;
  }
  const talked = await page.evaluate(() => window.__talkedWhileInstalling);
  await stopTalking();
  assert.ok(talked > 0, 'the page talked to the old worker while the new one installed');
  assert.ok(keys.includes('ttu-shell-b4ew111'), `the new build is cached for offline (caches: ${keys.join(', ')})`);
  assert.ok(!keys.some((x) => x.startsWith('ttu-shell') && x !== 'ttu-shell-b4ew111'), `older builds are dropped (caches: ${keys.join(', ')})`);
  console.log(JSON.stringify({ cachesAfterRelease: keys, talkedToOldWorkerWhileInstalling: talked }));

  // Offline: the app still opens from the cache, with the new build's modules and no error.
  live = null;
  await page.evaluate(() => (window.__builds = {}));
  await page.reload();
  await appRan();
  const offline = await builtWith();
  const offStale = Object.entries(offline).filter(([, v]) => v !== 'b4ew111').map(([k, v]) => `${k}=${v}`);
  assert.deepEqual(offStale, [], `offline the cached app is the new build (got: ${offStale.join(', ')})`);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.build), 'b4ew111');
  assert.deepEqual(pageErrors(), [], 'no page error offline');
  console.log(JSON.stringify({ proof: 'release under service worker', before: Object.keys(before).length, after, offline: Object.keys(offline).length }));
});
