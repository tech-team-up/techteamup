/* global document, window */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { classifyUrl, createFiles, localFetcher } from '../src/files.js';
import { decisionFiles, reviewCard, setFileResolver } from '../src/views.js';
import { getTask as getTaskRow } from '../src/db.js';
import { setup, quiet } from './helpers.js';

// A task's "Ready for your review" card showed a broken picture marked
// "...jpg" on a black square above Approve, and two blank white squares in its thumbnail strip.
// 1. Its result quoted a shortened address, "GET https://c.ststat.net/...jpg failed", and the card
//    took that as a picture to show.
// 2. Its strip was another task's (a billing page build) three pictures: a check during the task
//    printed the inbox's thumbnail links (/files/<id>/thumb), and the strip took every app file
//    link in a tool's output as the task's own. Two were Word's blank 100x100 spacer images.
// 3. Any outside picture that doesn't load showed the browser's broken-picture mark.
const pub = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

test('a shortened web address is words, not a picture to show', () => {
  assert.equal(classifyUrl('https://c.ststat.net/...jpg'), null);
  assert.equal(classifyUrl('https://example.com/a/…/photo.jpg'), null);
  assert.equal(classifyUrl('https://example.com/a/%E2%80%A6/photo.jpg'), null);
  assert.equal(classifyUrl('https://example.com/a/photo.jpg').kind, 'imglink', 'a whole address still shows');
  const t = { id: 1, ref: 'SYS-1', title: 'Feedback screenshots', status: 'review', summary: 'Fixed and live', result: "Before the release, opening Feedback posted 'GET https://c.ststat.net/...jpg failed: Failed to fetch'.", recent_files: '[]', updated_at: Date.now() };
  const resolve = (f) => (f.type === 'link' ? { ...f } : null);
  assert.equal(decisionFiles(t, resolve), '', 'nothing to show above the answers');
  setFileResolver(() => resolve);
  try {
    assert.doesNotMatch(reviewCard(t), /<img/, 'the review card shows no picture');
  } finally {
    setFileResolver(() => null);
  }
});

test("a card's strip never takes another task's pictures from a tool's output", async (t) => {
  const { updateStrip } = await import('../src/server.js');
  const ctx = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-562-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = createFiles({ db: ctx.db, dir, fetcher: { kind: 'test', stat: async (p) => (p.endsWith('.png') ? { size: 5, mime: 'image/png' } : { error: 'missing' }), get: async () => false }, log: quiet });
  const other = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Billing page build', brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Feedback screenshots', brief: 'b', start: false });
  const otherRow = getTaskRow(ctx.db, other.ref);
  const taskRow = getTaskRow(ctx.db, task.ref);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#07b2d0' } }).png().toBuffer();
  const upload = async (taskId, name) => {
    const { Readable } = await import('node:stream');
    return (await files.saveUpload({ name, mime: 'image/png', stream: Readable.from([png]), taskId })).id;
  };
  const theirs = [await upload(otherRow.id, 'pasted-083259.png'), await upload(otherRow.id, '~WRD0190.png'), await upload(otherRow.id, '~WRD0002.png')];
  const mine = await upload(taskRow.id, 'shot-1440.png');
  const unowned = await upload(null, 'logo.png'); // an older file, no task recorded
  theirs.push(unowned);
  // A screenshot another task's build made on the agent's host, first seen there.
  const otherShot = files.forPath('/home/max/.hermes/tmp/native-apps-build/play-trader.png', otherRow.id).id;
  const shared = await upload(otherRow.id, 'shown-on-purpose.png');
  const ts = (n) => 1_800_000_000 + n;
  const messages = [
    { role: 'assistant', content: `Here is the page:\nMEDIA:/files/${mine}`, timestamp: ts(1) },
    // The owner points at a picture from another task: theirs to share, so it shows.
    { role: 'user', content: `Same as this one: /files/${shared}`, timestamp: ts(2) },
    // A check that printed the inbox's thumbnails (every task's pictures).
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'terminal', arguments: '{"command":"list strip images"}' } }], timestamp: ts(3) },
    { role: 'tool', tool_call_id: 'c1', tool_name: 'terminal', content: JSON.stringify({ output: theirs.map((id) => `0 0 0 False strip  https://app.example/files/${id}/thumb`).join('\n') + `\n1 1 1 True strip  https://app.example/files/${mine}/thumb`, exit_code: 0 }), timestamp: ts(4) },
    // A folder listing that printed that build's files.
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } }], timestamp: ts(5) },
    { role: 'tool', tool_call_id: 'c2', tool_name: 'terminal', content: JSON.stringify({ output: '/home/max/.hermes/tmp/native-apps-build/play-trader.png\n/home/max/.hermes/tmp/native-apps-build/notes.txt', exit_code: 0 }), timestamp: ts(6) },
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, taskRow, messages);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]');
  for (const id of [...theirs, otherShot]) assert.ok(!strip.includes(id), `${files.row(id).name} from the other task is not on this card`);
  assert.deepEqual(strip.map((id) => files.row(id).name).sort(), ['shot-1440.png', 'shown-on-purpose.png']);
  ctx.tasks.stop();
});

test('an outside picture is never loaded by the page: it shows as its link, never a broken picture', { timeout: 120000 }, async (t) => {
  const pic = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#07b2d0' } }).png().toBuffer();
  const hits = [];
  const other = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url.startsWith('/good.png')) { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(pic); }
    res.writeHead(404); res.end();
  }).listen(0);
  await once(other, 'listening');
  t.after(() => { other.closeAllConnections(); other.close(); });
  const site = `http://localhost:${other.address().port}`;
  const task = { id: 1, ref: 'SYS-1', title: 'Pictures', status: 'review', summary: 'Done', result: `Before: ${site}/gone.jpg\nAfter: ${site}/good.png`, recent_files: '[]', updated_at: Date.now() };
  const resolve = (f) => (f.type === 'link' ? { ...f } : null);
  setFileResolver(() => resolve);
  let card;
  try {
    card = reviewCard(task);
  } finally {
    setFileResolver(() => null);
  }
  const css = fs.readFileSync(path.join(pub, 'app.css'), 'utf8');
  // A picture grid in the thread: two that load, two the other site doesn't give.
  const { filesHtml } = await import('../src/views.js');
  const grid = filesHtml(['good.png', 'gone-a.jpg', 'good.png?2', 'gone-b.png'].map((n) => ({ type: 'link', url: `${site}/${n}` })), (f) => classifyUrl(f.url));
  // The script loads after the page, as on the inbox: a picture that failed before it ran is caught too.
  const page = `<!doctype html><html><head><style>${css}</style></head><body><main style="padding:12px">${card}<div id="thread" style="width:360px">${grid}</div></main>
  <script>setTimeout(() => { const s = document.createElement('script'); s.type = 'module'; s.textContent = "import { installOutsidePictures } from '/static/pictures.js'; installOutsidePictures(document); window.ready = true;"; document.body.append(s); }, 400);</script></body></html>`;
  const srv = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url === '/static/pictures.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(fs.readFileSync(path.join(pub, 'pictures.js'))); }
    res.writeHead(404); res.end();
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
  t.after(() => browser.close());
  const tab = await browser.newPage({ viewport: { width: 412, height: 800 } });
  await tab.goto(`http://127.0.0.1:${srv.address().port}/`);
  await tab.waitForFunction(() => window.ready === true);
  await tab.waitForFunction(() => [...document.querySelectorAll('img')].every((i) => i.complete));
  const seen = await tab.evaluate(() => ({
    broken: [...document.querySelectorAll('img')].filter((i) => i.naturalWidth === 0).map((i) => i.getAttribute('src')),
    shown: [...document.querySelectorAll('main > .card .ftile img')].map((i) => i.getAttribute('src').replace(/^.*\//, '')),
    chips: [...document.querySelectorAll('main > .card .fchip')].map((a) => `${a.querySelector('.fchip-n').textContent} -> ${a.getAttribute('href').replace(/^.*\//, '')} ${a.target}`),
    grid: document.querySelectorAll('#thread .fgrid').length,
    links: [...document.querySelectorAll('#thread a[href]')].map((a) => ({ href: a.getAttribute('href').replace(/^.*\//, ''), target: a.target, h: Math.round(a.getBoundingClientRect().height), w: Math.round(a.getBoundingClientRect().width) })),
  }));
  assert.deepEqual(seen.broken, [], 'no broken picture anywhere');
  assert.deepEqual(seen.shown, [], 'no outside picture is drawn on the card');
  assert.deepEqual(seen.chips, ['gone.jpg -> gone.jpg _blank', 'good.png -> good.png _blank'], 'each is its link, opening in a new tab');
  assert.equal(seen.grid, 0, 'no picture grid of outside pictures');
  assert.deepEqual(seen.links.map((l) => `${l.href} ${l.target}`), ['good.png _blank', 'gone-a.jpg _blank', 'good.png?2 _blank', 'gone-b.png _blank'], 'the thread lists them as links');
  for (const l of seen.links) assert.ok(l.h < 80 && l.w < 400, `a link is not a picture square (${l.w}x${l.h})`);
  assert.deepEqual(hits, [], 'the other site never heard from the page');
});

test("a step whose tool printed another task's picture links does not show those pictures", async () => {
  const { threadHtml } = await import('../src/views.js');
  const { buildTimeline } = await import('../src/timeline.js');
  const rows = {
    mine00000001: { id: 'mine00000001', kind: 'image', name: 'shot-1440.png', other: false },
    them00000001: { id: 'them00000001', kind: 'image', name: '~WRD0190.jpg', other: true },
    them00000002: { id: 'them00000002', kind: 'image', name: 'shared.png', other: true },
  };
  const resolve = (f) => (f.type === 'upload' ? rows[f.id] || null : null);
  const messages = [
    { role: 'user', content: 'Task "Pictures": check the inbox', timestamp: 1_800_000_000 },
    { role: 'assistant', content: 'Listing the inbox thumbnails', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'terminal', arguments: '{"command":"list"}' } }], timestamp: 1_800_000_001 },
    { role: 'tool', tool_call_id: 'c1', tool_name: 'terminal', content: JSON.stringify({ output: 'https://app.example/files/them00000001/thumb\nhttps://app.example/files/mine00000001/thumb', exit_code: 0 }), timestamp: 1_800_000_002 },
    { role: 'user', content: 'Same as /files/them00000002', timestamp: 1_800_000_003 },
  ];
  const html = threadHtml(buildTimeline(messages, { brief: true }), { resolve, openWork: true });
  assert.match(html, /<img src="\/files\/mine00000001\/thumb"/, "the task's own picture still shows under the step");
  assert.doesNotMatch(html, /<img src="\/files\/them00000001\/thumb"/, "another task's picture a tool printed is not shown");
  assert.match(html, /<img src="\/files\/them00000002\/thumb"/, 'one the owner names still shows');
});

test('a thumbnail is never served half-written: requests at the same moment share one, and it appears only whole', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-562t-'));
  // ~52 MB per run: never leave it in /tmp (left behind, copies pile up: 139 of them came to 7.1 GB).
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'big.png');
  // Big enough that making its thumbnail takes a while.
  const noise = Buffer.alloc(3000 * 3000 * 3);
  for (let i = 0; i < noise.length; i += 1) noise[i] = (i * 2654435761) >>> 24;
  await sharp(noise, { raw: { width: 3000, height: 3000, channels: 3 } }).png({ compressionLevel: 0 }).toFile(src);
  const ctx = setup();
  const files = createFiles({ db: ctx.db, dir: path.join(root, 'store'), fetcher: localFetcher({ roots: [root] }), log: quiet });
  const f = await files.check(files.forPath(src, null));
  const final = path.join(root, 'store', 'thumbs', `${f.id}.webp`);
  // Watch for the file the page would be sent, and read it every time it is there.
  const seen = [];
  let watching = true;
  const watch = (async () => {
    while (watching) {
      if (fs.existsSync(final)) {
        const buf = fs.readFileSync(final);
        seen.push(await sharp(buf).metadata().then((m) => `${m.format} ${m.width}`).catch((e) => `broken: ${e.message}`));
      }
      await new Promise((r) => setImmediate(r));
    }
  })();
  const [a, b] = await Promise.all([files.thumb(f), files.thumb(f)]);
  watching = false;
  await watch;
  assert.equal(a, final);
  assert.equal(b, final);
  assert.deepEqual([...new Set(seen)].filter((s) => s.startsWith('broken')), [], 'the thumbnail is never there half-written');
  assert.equal((await sharp(final).metadata()).width, 640);
  assert.deepEqual(fs.readdirSync(path.join(root, 'store', 'thumbs')).filter((n) => n !== `${f.id}.webp`), [], 'nothing left behind');
  ctx.tasks.stop();
});

test("a card's strip leaves out a picture with nothing in it (Word's white spacer images)", async (t) => {
  const { updateStrip } = await import('../src/server.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-562b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ffffff' } }).jpeg().toFile(path.join(root, '~WRD0002.jpg'));
  await sharp({ create: { width: 60, height: 60, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toFile(path.join(root, 'clear.png'));
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#07b2d0' } }).composite([{ input: await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).png().toBuffer(), left: 30, top: 30 }]).png().toFile(path.join(root, 'page.png'));
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#d9ef83' } }).png().toFile(path.join(root, 'swatch.png'));
  const ctx = setup();
  const files = createFiles({ db: ctx.db, dir: path.join(root, 'store'), fetcher: localFetcher({ roots: [root] }), log: quiet });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Billing', brief: 'b', start: false });
  const messages = [{ role: 'assistant', content: ['page.png', 'swatch.png', '~WRD0002.jpg', 'clear.png'].map((n) => `MEDIA:${root}/${n}`).join('\n'), timestamp: 1_800_000_001 }];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, getTaskRow(ctx.db, task.ref), messages);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').map((id) => files.row(id).name);
  assert.deepEqual(strip.sort(), ['page.png', 'swatch.png'], 'the blank ones are left out; a plain colour that is not white still shows');
  ctx.tasks.stop();
});
