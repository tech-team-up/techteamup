/* global document, window */
// Files are easy to reach and easy to get back from.
// - A file a message names shows in that message: a chip where the words name it (a small picture
//   for an image, the type for anything else), and its preview under the words.
// - The files a question or a review names show with its answers, on the task page and the card.
// - Files open in the app's viewer over the page (PDFs too, as their pages), with a labelled Back
//   button; the phone's Back, Esc, a tap around the file and a swipe down all close it and leave
//   the task as it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { fileSpans } from '../src/files.js';
import { richText } from '../src/views.js';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup } from './helpers.js';

async function listen(t, app) {
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

const png = (bg = '#06748a') => sharp({ create: { width: 400, height: 300, channels: 3, background: bg } }).png().toBuffer();
const pdf = () => {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pdf-')), 'two.pdf');
  execFileSync('gs', ['-q', '-sDEVICE=pdfwrite', '-o', out, '-c', '/Helvetica findfont 40 scalefont setfont 100 400 moveto (Page one) show showpage 100 400 moveto (Page two) show showpage']);
  return fs.readFileSync(out);
};
const upload = async (base, name, type, body) => (await fetch(`${base}/t/SC-1/upload?name=${name}`, { method: 'PUT', headers: { 'Content-Type': type }, body })).json();
const bubble = (html, marker) => {
  const at = html.indexOf(marker);
  assert.ok(at >= 0, `no "${marker}" in the page`);
  const start = html.lastIndexOf('<li', at);
  return html.slice(start, html.indexOf('</li>', at));
};

function world(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-fv-')), fetcher: null, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  return { ...ctx, files, app };
}

test('fileSpans finds each file named in text, with its backticks or MEDIA: taken too', () => {
  const s = 'Here `/srv/a/shot one.png`\nMEDIA:/srv/b/clip.mp4\nSee [the spec](/files/abcdefabcdef12) and /files/zzzzzzzzzzzz9 and /etc/x.conf.';
  const spans = fileSpans(s);
  assert.deepEqual(spans.map((sp) => s.slice(sp.start, sp.end)), ['MEDIA:/srv/b/clip.mp4', '[the spec](/files/abcdefabcdef12)', '/files/zzzzzzzzzzzz9']);
  const one = fileSpans('Saved to `/srv/a/report.pdf`.');
  assert.equal('Saved to `/srv/a/report.pdf`.'.slice(one[0].start, one[0].end), '`/srv/a/report.pdf`');
});

test('richText shows a chip where the words name a file it can show, and the words where it can not', () => {
  const resolve = (ref) => (ref.path === '/srv/a/report.pdf' ? { id: 'pdf000000001', kind: 'pdf', name: 'report.pdf' } : ref.path === '/srv/a/look.png' ? { id: 'img000000001', kind: 'image', name: 'look.png' } : ref.path === '/srv/a/data.xlsx' ? { id: 'doc000000001', kind: 'doc', name: 'data.xlsx' } : null);
  const html = richText('The report is `/srv/a/report.pdf`, the look /srv/a/look.png, the data /srv/a/data.xlsx and **gone** /srv/a/old.png', resolve);
  assert.match(html, /<a class="fchip k-pdf" href="\/files\/pdf000000001" data-viewer data-kind="pdf" data-name="report.pdf"[^>]*><span class="fchip-t">PDF<\/span><span class="fchip-n">report.pdf<\/span><\/a>/);
  assert.match(html, /<a class="fchip k-image" href="\/files\/img000000001" data-viewer data-kind="image"[^>]*><img src="\/files\/img000000001\/thumb"/);
  assert.match(html, /<a class="fchip k-doc" href="\/files\/doc000000001\?download=1" download[^>]*><span class="fchip-t">XLSX<\/span>/);
  assert.doesNotMatch(html, /`|\/srv\/a\/report/, 'no stray backticks or path beside the chip');
  assert.match(html, /<strong>gone<\/strong> \/srv\/a\/old\.png$/, 'a file that cannot be shown stays as the words');
  assert.equal(richText('plain /srv/a/look.png'), 'plain /srv/a/look.png', 'no resolver: unchanged');
});

test('a reply shows the files it names in itself, even when a step showed them first', async (t) => {
  const w = world(t);
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Banner', brief: 'Make the banner.', start: false });
  const task = getTask(w.db, 'SC-1');
  const pic = await upload(base, 'banner.png', 'image/png', await png());
  const doc = await upload(base, 'sizes.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'x');
  w.files.claim([pic.id, doc.id], task.id);
  const now = Date.now() / 1000;
  w.adapter.messagesBySession[task.session_id] = [
    { role: 'user', content: 'Task "Banner": Make the banner.', timestamp: now - 60 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{"command":"render"}' } }], timestamp: now - 50 },
    { role: 'tool', tool_call_id: 'c1', content: `wrote /files/${pic.id}`, timestamp: now - 40 },
    { role: 'assistant', content: `Done. The banner is /files/${pic.id} and the sizes are in /files/${doc.id}.`, timestamp: now - 30 },
  ];
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  const reply = bubble(html, 'Done. The banner is');
  assert.match(reply, new RegExp(`class="fchip k-image" href="/files/${pic.id}"`), 'a chip where the words name the picture');
  assert.match(reply, new RegExp(`class="ftile" href="/files/${pic.id}" data-viewer`), 'and its picture in the reply itself');
  assert.match(reply, new RegExp(`class="fchip k-doc" href="/files/${doc.id}\\?download=1"`));
  assert.doesNotMatch(reply, new RegExp(`class="fcard" href="/files/${doc.id}`), 'a download chipped in the words is not repeated under them');
  assert.equal(html.split(`class="ftile" href="/files/${pic.id}"`).length - 1, 1, 'the picture is not shown again in the work above');

  // A Google Doc link in a message is a chip too, and not repeated as a card under it.
  w.adapter.messagesBySession[task.session_id].push({ role: 'assistant', content: 'The copy is in https://docs.google.com/document/d/abc123/edit for you.', timestamp: now - 10 });
  const again = await (await fetch(`${base}/t/SC-1`)).text();
  const withDoc = bubble(again, 'The copy is in');
  assert.match(withDoc, /The copy is in <a class="fchip k-gdoc" href="https:\/\/docs\.google\.com\/document\/d\/abc123\/edit" target="_blank" rel="noopener"[^>]*><span class="fchip-t g-gdoc ic"><svg[^>]*>.*?<\/svg><\/span><span class="fchip-n">Google Doc<\/span><\/a> for you\./);
  assert.doesNotMatch(withDoc, /class="fcard"/);
});

test('the files a question or a review names show with its answers, on the page and the card', async (t) => {
  const w = world(t);
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Pick a hero', brief: 'Two hero options.', start: false });
  const task = getTask(w.db, 'SC-1');
  const a = await upload(base, 'hero-a.png', 'image/png', await png('#d33'));
  const b = await upload(base, 'hero-b.png', 'image/png', await png('#3d3'));
  const spec = await upload(base, 'brief.pdf', 'application/pdf', pdf());
  w.files.claim([a.id, b.id, spec.id], task.id);
  await w.tasks.update('SC-1', { status: 'needs_you', needs: 'Which hero?', options: ['A', 'B'], context: `A: /files/${a.id}\nB: /files/${b.id}\nBrief: /files/${spec.id}\nCopy is in https://docs.google.com/document/d/abc123/edit` });
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  const top = html.slice(html.indexOf('class="decide-box'), html.indexOf('</header>', html.indexOf('class="decide-box')));
  const files = top.indexOf('class="files decide-files"');
  assert.ok(files > 0, 'files in the decision panel');
  assert.ok(files < top.indexOf('<form class="answer'), 'above the answers');
  for (const id of [a.id, b.id]) assert.match(top, new RegExp(`class="ftile" href="/files/${id}" data-viewer`));
  assert.match(top, new RegExp(`<div class="drow">.*<a class="fchip k-pdf" href="/files/${spec.id}" data-viewer data-kind="pdf"`), 'the PDF as a chip');
  assert.match(top, /<a class="fchip k-gdoc" href="https:\/\/docs\.google\.com\/document\/d\/abc123\/edit" target="_blank"[^>]*><span class="fchip-t g-gdoc ic"><svg[^>]*>.*?<\/svg><\/span><span class="fchip-n">Google Doc<\/span>/, 'a Google Doc as a chip');
  assert.match(top, new RegExp(`class="fcap" title="hero-a.png">hero-a</span>`), 'pictures named when there are several');
  assert.match(top, new RegExp(`<div class="ctx-body">A: <a class="fchip k-image" href="/files/${a.id}"`), 'the context names them as chips too');

  const inbox = await (await fetch(`${base}/`)).text();
  const card = inbox.slice(inbox.indexOf('<div class="card-act">'), inbox.indexOf('</article>', inbox.indexOf('<div class="card-act">')));
  assert.match(card, /class="files decide-files on-card"/);
  assert.match(card, new RegExp(`/files/${a.id}/thumb`));
  assert.ok(card.indexOf('decide-files') < card.indexOf('<form class="answer'));

  await w.tasks.update('SC-1', { status: 'review', summary: 'Hero live', result: `Live hero: /files/${b.id}`, purpose: 'A new hero' });
  const rv = await (await fetch(`${base}/t/SC-1`)).text();
  const rtop = rv.slice(rv.indexOf('class="decide-box k-review'), rv.indexOf('</header>', rv.indexOf('class="decide-box k-review')));
  assert.match(rtop, new RegExp(`class="files decide-files"><div class="drow"><a class="ftile" href="/files/${b.id}"[^>]*><img[^>]*></a></div>`), 'one picture, not named again');
  assert.ok(rtop.indexOf('decide-files') < rtop.indexOf('class="answer approve"'));
});

test("a picture sent with a message shows once, without Hermes' note of its own copy", async () => {
  const { ownerFiles, stripAttachmentLines } = await import('../src/files.js');
  const msg = 'Paste it here?\n\n[Image attached at: /home/max/.hermes/cache/images/api_81.jpg]\n\n[Attached files]\n- pasted.png (image/png, 4 KB): https://app.test/files/abcdefabcdef12 (GET with your TechTeamUp MCP Bearer token)';
  assert.equal(stripAttachmentLines(msg), 'Paste it here?');
  assert.deepEqual(ownerFiles(msg, { appBase: 'https://app.test' }), [{ type: 'upload', id: 'abcdefabcdef12' }]);
  // From another chat (no upload): Hermes' copy is the picture, shown; its note still isn't words.
  assert.deepEqual(ownerFiles('Look\n\n[Image attached at: /srv/x/tg.jpg]'), [{ type: 'path', path: '/srv/x/tg.jpg' }]);
  assert.equal(stripAttachmentLines('Look\n\n[Image attached at: /srv/x/tg.jpg]'), 'Look');
});

test('a PDF opens as its pages', async (t) => {
  const w = world(t);
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Doc', brief: 'x', start: false });
  const f = await upload(base, 'two.pdf', 'application/pdf', pdf());
  assert.deepEqual(await (await fetch(`${base}/files/${f.id}/pages`)).json(), { pages: 2, shown: 2 });
  const p2 = await fetch(`${base}/files/${f.id}/page/2`);
  assert.equal(p2.status, 200);
  assert.equal(p2.headers.get('content-type'), 'image/webp');
  const meta = await sharp(Buffer.from(await p2.arrayBuffer())).metadata();
  assert.ok(meta.height >= 1000, 'sharp enough to read');
  assert.equal((await fetch(`${base}/files/${f.id}/page/3`)).status, 404);
  assert.equal((await fetch(`${base}/files/${f.id}/page/0`)).status, 404);
  const img = await upload(base, 'x.png', 'image/png', await png());
  assert.equal((await fetch(`${base}/files/${img.id}/pages`)).status, 404, 'only PDFs have pages');
});

for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 412, height: 915 }]]) {
  test(`getting back from a file, every way (${label})`, { timeout: 90000 }, async (t) => {
    const w = world(t);
    const base = await listen(t, w.app);
    await w.tasks.create({ brand: 'SC', title: 'Pick a hero', brief: 'Two hero options.', start: false });
    const task = getTask(w.db, 'SC-1');
    const a = await upload(base, 'hero-a.png', 'image/png', await png('#d33'));
    const b = await upload(base, 'hero-b.png', 'image/png', await png('#3d3'));
    const spec = await upload(base, 'brief.pdf', 'application/pdf', pdf());
    w.files.claim([a.id, b.id, spec.id], task.id);
    const now = Date.now() / 1000;
    w.adapter.messagesBySession[task.session_id] = [
      { role: 'user', content: 'Task "Pick a hero": Two hero options.', timestamp: now - 60 },
      { role: 'assistant', content: `Both are ready: /files/${a.id} and /files/${b.id}. The brief is /files/${spec.id}.`, timestamp: now - 30 },
    ];
    await w.tasks.update('SC-1', { status: 'needs_you', needs: 'Which hero?', options: ['A', 'B'], context: `A: /files/${a.id}\nB: /files/${b.id}` });

    const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport, ...(label === 'phone' ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${base}/`);
    await page.goto(`${base}/t/SC-1`);
    await page.evaluate(() => (window.__same = 1)); // gone if the page reloads
    const viewer = page.locator('.viewer');
    const stillHere = async (how) => {
      await viewer.waitFor({ state: 'detached' });
      assert.equal(new URL(page.url()).pathname, '/t/SC-1', `${how}: still on the task`);
      assert.equal(await page.evaluate(() => window.__same), 1, `${how}: the task was not reloaded`);
      assert.ok(await page.locator('[data-part="thread"]').isVisible(), `${how}: the chat is there`);
    };
    // On a phone the decision card opens as a drawer over the task: fold it to use the chat, open it for the card's files.
    const fold = async () => {
      if (await page.locator('.drawer-foot > .drawer-close').isVisible()) await page.locator('.drawer-foot > .drawer-close').click();
    };
    const unfold = async () => {
      if (await page.locator('.task-top .drawer-bar').isVisible()) await page.locator('.task-top .drawer-bar').click();
    };
    await fold();

    // 1. From the chat: the chip in the reply; Back button.
    await page.locator(`[data-part="thread"] .fchip[data-fid="${a.id}"]`).click();
    await viewer.waitFor();
    assert.equal(await page.locator('.v-back').innerText(), 'Back to task');
    assert.equal(await page.locator('.v-name').innerText(), 'hero-a.png');
    assert.match(await page.locator('.v-count').innerText(), /^1 of 3 files$/, 'the task\'s three files, each once');
    await page.waitForFunction((id) => document.querySelector(`.v-stage img[src="/files/${id}"]`)?.naturalWidth > 0, a.id);
    await page.locator('.v-back').click();
    await stillHere('Back button');

    // 2. The phone's / browser's Back.
    await unfold();
    await page.locator(`.decide-files [data-fid="${b.id}"]`).click();
    await viewer.waitFor();
    await page.goBack();
    await viewer.waitFor({ state: 'detached' });
    await fold();
    await stillHere('browser Back');

    // 3. Esc (desktop) or a swipe down (phone).
    await page.locator(`[data-part="thread"] .ftile[data-fid="${a.id}"]`).click();
    await viewer.waitFor();
    if (label === 'phone') {
      const box = await page.locator('.v-stage img').boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 160 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else await page.keyboard.press('Escape');
    await stillHere(label === 'phone' ? 'swipe down' : 'Esc');

    // 4. A PDF opens as its pages, in the app, not a new tab.
    const pages = browser.contexts()[0].pages().length;
    await page.locator(`[data-part="thread"] .fchip[data-fid="${spec.id}"]`).click();
    await viewer.waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('.v-page')].filter((i) => i.naturalWidth > 0).length === 2);
    assert.equal(await page.locator('.v-count').innerText(), '3 of 3 files · 2 pages');
    assert.ok(await page.locator('.v-prev').isHidden() && await page.locator('.v-next').isHidden(), 'no arrows over a PDF');
    assert.equal(browser.contexts()[0].pages().length, pages, 'no new tab');
    await page.locator('.v-back').click();
    await stillHere('Back from a PDF');

    // 5. After closing, Back leaves the task as it always did (no extra steps left behind).
    await page.goBack();
    await page.waitForURL(`${base}/`);
    assert.deepEqual(errors, []);
  });
}
