/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { isExternalHref, siteOf } from '../public/external-links.js';

// House rule: links to other websites open in a new tab; links to our own site stay in the same tab.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const OWN = ['apphost.tailabc123.ts.net', 'techteamup.com'];

test('external links: which hrefs are another website', () => {
  assert.equal(siteOf('apphost.tailabc123.ts.net'), 'tailabc123.ts.net');
  assert.equal(siteOf('hub.techteamup.com'), 'techteamup.com');
  assert.equal(siteOf('app.harbourcoffee.co.uk'), 'harbourcoffee.co.uk');
  for (const h of ['https://www.gov.uk/x', '//cdn.other.com/a', 'HTTPS://Example.org', 'https://other.ts.net/']) assert.equal(isExternalHref(h, OWN), true, h);
  for (const h of ['/t/SYS-1', '#top', 'mailto:a@b.com', 'https://apphost.tailabc123.ts.net/overview', 'https://app.techteamup.com/', '?tab=done']) assert.equal(isExternalHref(h, OWN), false, h);
});

test('external links: every external link on a page opens in a new tab, as it appears', { timeout: 60000 }, async (t) => {
  const page = `<!doctype html><html><body><main><a id="e" href="https://example.org/a" rel="nofollow">ext</a><a id="i" href="/overview">int</a><a id="b" href="https://hub.techteamup.com/">brand</a></main>
<script type="module">import { installExternalLinks } from '/static/external-links.js'; installExternalLinks(['techteamup.com']); window.ready = true;</script></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    const m = req.url.match(/^\/static\/([\w.-]+\.js)/);
    if (m && fs.existsSync(path.join(pub, m[1]))) { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, m[1]))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  const errors = [];
  tab.on('pageerror', (e) => errors.push(String(e.message)));
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForFunction(() => window.ready);
  const attrs = (id) => tab.evaluate((i) => { const a = document.getElementById(i); return [a.getAttribute('target'), a.getAttribute('rel')]; }, id);
  assert.deepEqual(await attrs('e'), ['_blank', 'nofollow noopener noreferrer']);
  assert.deepEqual(await attrs('i'), [null, null]);
  assert.deepEqual(await attrs('b'), [null, null]);
  // a message rendered later (live stream, morph) and a link whose address changes
  await tab.evaluate(() => {
    const p = document.createElement('p'); p.innerHTML = 'see <a id="late" href="https://example.com/x">x</a>'; document.querySelector('main').append(p);
    document.getElementById('i').setAttribute('href', 'https://gov.uk/');
  });
  await tab.waitForFunction(() => document.getElementById('late').target === '_blank' && document.getElementById('i').target === '_blank');
  assert.deepEqual(await attrs('late'), ['_blank', 'noopener noreferrer']);
  assert.deepEqual(errors, []);
});

test('external links: app.js installs it on every signed-in page', () => {
  const app = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
  assert.match(app, /import \{ installExternalLinks \} from '\.\/external-links\.js';/);
  assert.match(app, /^installExternalLinks\(\['techteamup\.com'\]\);$/m);
});
