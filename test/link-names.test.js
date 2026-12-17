/* global document */
// A Google Doc, Sheet, Slides, Form or Drive link shows its file's own name on its chip
// (fetched from Drive through the agent host's read-only bridge), so several files in one message
// can be told apart before opening them. Words written for a link (its link text, or a label just
// before it) stand in while the name isn't known or can't be read; one nobody can read says so on
// hover; several that would still read the same are numbered. Long names are cut short with the
// whole name on hover and on a phone's long press.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { classifyUrl, extractFiles, fileSpans, labelBefore } from '../src/files.js';
import { createLinkNames, NAME_TTL_MS, UNREADABLE_TTL_MS } from '../src/linknames.js';
import { linkChip, numberSame, richText } from '../src/views.js';
import { createFiles } from '../src/files.js';
import { createApp } from '../src/server.js';
import { getTask, openDb } from '../src/db.js';
import { quiet, setup, threadMs } from './helpers.js';

const DOC_A = '1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DOC_B = '1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const SHEET = '1CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const SECRET = '1DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
const doc = (id) => `https://docs.google.com/document/d/${id}/edit`;
const sheet = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit#gid=0`;

const wait = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('a Google link carries its file id, and the words written for it', () => {
  assert.deepEqual(
    extractFiles(`Spec Doc: ${doc(DOC_A)}\n- **Branding guide** - https://drive.google.com/drive/folders/${DOC_B}\nDoc: ${doc(SHEET)}\nThe sheet is here ${sheet(SHEET)}\n[Reviews](${sheet(DOC_B)})`).map((f) => [f.kind, f.fileId, f.title, f.given]),
    [
      ['gdoc', DOC_A, 'Spec Doc', true],
      ['gdrive', DOC_B, 'Branding guide', true],
      ['gdoc', SHEET, 'Google Doc', false],
      ['gsheet', SHEET, 'Google Sheet', false],
      ['gsheet', DOC_B, 'Reviews', true],
    ],
  );
  assert.equal(classifyUrl(`https://drive.google.com/open?id=${DOC_A}`).fileId, DOC_A);
  assert.equal(classifyUrl(`https://drive.google.com/drive/u/0/folders/${DOC_A}`).fileId, DOC_A);
  assert.equal(classifyUrl(`https://docs.google.com/document/u/1/d/${DOC_A}/edit`).fileId, DOC_A);
  assert.equal(classifyUrl('https://docs.google.com/document/d/e/2PACX-1vabcdefghijkl/pub').fileId, null, 'a published copy has no Drive id');
  assert.equal(classifyUrl('https://example.com/files/q3%20report.pdf').title, 'q3 report.pdf');
  // Words that don't name a file aren't taken as its name.
  for (const line of ['Doc: ', 'Here - ', 'We updated it, see: ', 'The spec is here ', 'Open the link: ']) assert.equal(labelBefore(line, line.length), '', line);
  assert.equal(labelBefore('1. Finance briefing for H&C Trading: ', 36), 'Finance briefing for H&C Trading');
  // The chip span covers the link only, not the label before it.
  const s = `Spec Doc: ${doc(DOC_A)}`;
  assert.equal(s.slice(fileSpans(s)[0].start), doc(DOC_A));
});

function names({ drive, youtube = null, t0 = 1_000_000 } = {}) {
  const db = openDb(':memory:');
  let clock = t0;
  const changed = [];
  const ln = createLinkNames({ db, drive, youtube, now: () => clock, onChange: (ids) => changed.push(ids), log: quiet });
  return { db, ln, changed, tick: (ms) => (clock += ms) };
}

test('names are fetched in one batch, kept, and the tasks that showed them refresh', async () => {
  const asked = [];
  const drive = async (ids) => {
    asked.push(ids);
    return { [DOC_A]: { name: 'Hero copy v2', mime: 'application/vnd.google-apps.document' }, [DOC_B]: { name: 'Price list', mime: 'x' }, [SECRET]: { error: 'no_access' } };
  };
  const w = names({ drive });
  const a = { type: 'link', kind: 'gdoc', fileId: DOC_A };
  const b = { type: 'link', kind: 'gdoc', fileId: DOC_B };
  const c = { type: 'link', kind: 'gdoc', fileId: SECRET };
  assert.equal(w.ln.peek(a, 7), null, 'not known yet');
  assert.equal(w.ln.peek(b, 7), null);
  assert.equal(w.ln.peek(c, 8), null);
  await wait(() => w.changed.length);
  assert.deepEqual(asked, [[DOC_A, DOC_B, SECRET]], 'one batch for all three');
  assert.deepEqual(w.changed[0].sort(), [7, 8]);
  assert.deepEqual(w.ln.peek(a), { name: 'Hero copy v2', mime: 'application/vnd.google-apps.document', status: 'ok' });
  assert.deepEqual(w.ln.peek(c), { name: null, mime: '', status: 'no_access' });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(asked.length, 1, 'known names are not asked again');
  // An unreadable file is asked about again after an hour (it may have been shared since), a name after a day.
  w.tick(UNREADABLE_TTL_MS + 1);
  w.ln.peek(a);
  w.ln.peek(c);
  await wait(() => asked.length === 2);
  assert.deepEqual(asked[1], [SECRET]);
  w.tick(NAME_TTL_MS);
  w.ln.peek(a);
  await wait(() => asked.length === 3);
  assert.deepEqual(asked[2], [DOC_A]);
});

test('a failed check keeps the name already known; ensure() waits for new names, at most its limit', async () => {
  let fail = false;
  let slow = false;
  const drive = async (ids) => {
    if (slow) await new Promise((r) => setTimeout(r, 400));
    if (fail) throw new Error('host down');
    return Object.fromEntries(ids.map((id) => [id, { name: `Name of ${id.slice(0, 3)}` }]));
  };
  const w = names({ drive });
  const a = { type: 'link', kind: 'gdoc', fileId: DOC_A };
  await w.ln.ensure([a], 2000);
  assert.deepEqual(w.ln.peek(a), { name: 'Name of 1AA', mime: '', status: 'ok' }, 'ensure waited for it');
  fail = true;
  w.tick(NAME_TTL_MS + 1);
  w.ln.peek(a);
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(w.ln.peek(a), { name: 'Name of 1AA', mime: '', status: 'ok' }, 'still the known name');
  fail = false;
  slow = true;
  const t = Date.now();
  await w.ln.ensure([{ type: 'link', kind: 'gdoc', fileId: DOC_B }], 100);
  assert.ok(Date.now() - t < 350, 'ensure gave up at its limit');
  assert.equal(w.ln.peek({ type: 'link', kind: 'gdoc', fileId: DOC_B }), null);
  // No reader (no key configured): nothing is asked and nothing breaks.
  const none = names({ drive: null });
  assert.equal(none.ln.peek(a), null);
  await none.ln.ensure([a], 50);
});

test('chips show the name; numbered when several read the same; unreadable says so on hover', () => {
  const named = linkChip({ type: 'link', kind: 'gsheet', url: sheet(SHEET), title: 'Spring Show 2026 Catering Applications Worksheet', named: true });
  assert.match(named, /<span class="fchip-n">Spring Show 2026 Catering Applications Worksheet<\/span>/);
  assert.match(named, /title="Spring Show 2026 Catering Applications Worksheet · Google Sheet" data-full="Spring Show 2026 Catering Applications Worksheet · Google Sheet"/);
  assert.match(named, /<span class="fchip-t g-gsheet ic"><svg/, 'keeps its type icon');
  const locked = linkChip({ type: 'link', kind: 'gdoc', url: doc(SECRET), title: 'Google Doc', unreadable: true });
  assert.match(locked, /class="fchip k-gdoc unread"/);
  assert.match(locked, /title="Google Doc: its name can&#39;t be read with our Google logins \(not shared with them\)\. Opens in Google Docs\."|title="Google Doc: its name can't be read/);
  const list = numberSame([
    { url: doc(DOC_A), title: 'Google Doc' },
    { id: 'up1', title: 'x' },
    { url: doc(DOC_B), title: 'Google Doc' },
    { url: doc(DOC_A), title: 'Google Doc' },
    { url: sheet(SHEET), title: 'Google Sheet' },
    null,
  ]);
  assert.deepEqual(list.map((d) => d?.title), ['Google Doc 1', 'x', 'Google Doc 2', 'Google Doc 1', 'Google Sheet', undefined]);
  const html = richText(`Draft ${doc(DOC_A)} and final ${doc(DOC_B)}.`, (f) => f);
  assert.match(html, /fchip-n">Google Doc 1<.*fchip-n">Google Doc 2</);
});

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

function world(t, drive) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ln-')), fetcher: null, log: quiet });
  const linkNames = createLinkNames({ db: ctx.db, drive, onChange: (ids) => ids.forEach((id) => ctx.tasks.changed(id)), log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, linkNames, mcpToken: 'secret', log: quiet });
  return { ...ctx, files, app };
}

const LONG = 'Harbour Coffee - Paid guest posts and link insertions, November round - shortlist with prices and contacts';
const DRIVE = {
  [DOC_A]: { name: 'Prolific North article - final', mime: 'application/vnd.google-apps.document' },
  [DOC_B]: { name: LONG, mime: 'application/vnd.google-apps.document' },
  [SHEET]: { name: 'Outreach tracker', mime: 'application/vnd.google-apps.spreadsheet' },
  [SECRET]: { error: 'no_access' },
  '1PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP': { name: 'Debrief.pdf', mime: 'application/pdf' },
  '1FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF': { name: 'Event photos', mime: 'application/vnd.google-apps.folder' },
};

test('the task page shows each linked file by its own name on first load, in messages and the decision panel', async (t) => {
  const w = world(t, async (ids) => Object.fromEntries(ids.map((id) => [id, DRIVE[id]])));
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Guest posts', brief: 'New round.', start: false });
  const task = getTask(w.db, 'SC-1');
  const now = Date.now() / 1000;
  w.adapter.messagesBySession[task.session_id] = [
    { role: 'user', content: 'Task "Guest posts": New round.', timestamp: now - 60 },
    { role: 'assistant', content: `Article: ${doc(DOC_A)}\nShortlist: ${doc(DOC_B)}\n${sheet(SHEET)}\n${doc(SECRET)}\nhttps://drive.google.com/file/d/1PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP/view and https://drive.google.com/drive/folders/1FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF`, timestamp: now - 30 },
  ];
  await w.tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the shortlist', options: ['Approve', 'Change'], context: `Shortlist: ${doc(DOC_B)}\nTracker: ${sheet(SHEET)}` });
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  const msg = html.slice(html.indexOf('Prolific North') - 2000, html.indexOf('Prolific North') + 4000);
  for (const name of ['Prolific North article - final', LONG, 'Outreach tracker']) assert.ok(html.includes(`<span class="fchip-n">${name}</span>`), name);
  assert.match(html, /class="fchip k-pdflink" href="https:\/\/drive\.google\.com\/file\/d\/1P+\/view"[^>]*><span class="fchip-t g-pdflink">PDF<\/span><span class="fchip-n">Debrief\.pdf<\/span>/, 'a PDF kept in Drive shows as a PDF');
  assert.match(html, /class="fchip k-gdrive"[^>]*><span class="fchip-t g-gdrive ic"><svg[^>]*>.*?<\/svg><\/span><span class="fchip-n">Event photos<\/span>/, 'a folder keeps the Drive icon');
  assert.match(msg, /class="fchip k-gdoc unread"[^>]*><span class="fchip-t g-gdoc ic">.*?<span class="fchip-n">Google Doc<\/span>/, 'the unreadable one: its type, marked');
  const top = html.slice(html.indexOf('class="decide-box'), html.indexOf('</header>', html.indexOf('class="decide-box')));
  assert.ok(top.includes('<span class="fchip-n">Outreach tracker</span>'), 'decision panel too');
  // The inbox card.
  const inbox = await (await fetch(`${base}/`)).text();
  assert.ok(inbox.includes('<span class="fchip-n">Outreach tracker</span>'));
});

test('long names are cut short on a phone, and a long press shows the whole name without opening it', async (t) => {
  const w = world(t, async (ids) => Object.fromEntries(ids.map((id) => [id, DRIVE[id]])));
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Guest posts', brief: 'New round.', start: false });
  const task = getTask(w.db, 'SC-1');
  const now = Date.now() / 1000;
  w.adapter.messagesBySession[task.session_id] = [
    { role: 'user', content: 'Task "Guest posts": New round.', timestamp: now - 60 },
    { role: 'assistant', content: `Article: ${doc(DOC_A)}\nShortlist: ${doc(DOC_B)}`, timestamp: now - 30 },
  ];
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${base}/t/SC-1`);
  const chip = page.locator('.fchip', { hasText: 'Harbour Coffee - Paid' }).first();
  await chip.waitFor();
  const box = await chip.boundingBox();
  assert.ok(box.x + box.width <= 412, 'inside the screen');
  assert.ok(await chip.evaluate((el) => { const n = el.querySelector('.fchip-n'); return n.scrollWidth > n.clientWidth; }), 'cut short');
  // Long press: touchstart, hold, touchend; the click that follows must not open the link.
  let opened = false;
  ctx.on('page', () => (opened = true));
  const cdp = await ctx.newCDPSession(page);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(650);
  const tip = await page.locator('.fchip-tip').textContent();
  assert.equal(tip, `${LONG} · Google Doc`);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(300);
  assert.equal(opened, false, 'the long press did not open the file');
  const tb = await page.locator('.fchip-tip').boundingBox();
  assert.ok(tb.x >= 0 && tb.x + tb.width <= 412, 'tip inside the screen');
  // A short name keeps the phone's own long press (no tip).
  await page.evaluate(() => document.querySelector('.fchip-tip')?.remove());
  const short = await page.locator('.fchip', { hasText: 'Prolific North' }).first().boundingBox();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: short.x + 10, y: short.y + 5 }] });
  await page.waitForTimeout(650);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.equal(await page.locator('.fchip-tip').count(), 0);
  assert.deepEqual(errors, []);
});

test('a big task stays quick: a long text with many links, and a long transcript, are read in moments', async (t) => {
  // The first release read everything before each link to find its label, and was given a whole
  // transcript as one line: a big task froze the app. Each link now reads only the words just
  // before it.
  const line = `${'word '.repeat(200_000)}`;
  const links = Array.from({ length: 300 }, (_, i) => `Doc ${i}: ${doc(`1${String(i).padStart(43, 'Q')}`)}`).join(' ');
  const text = line + links + '\n' + Array.from({ length: 300 }, (_, i) => `- Sheet ${i} - ${sheet(`1${String(i).padStart(43, 'R')}`)}`).join('\n');
  let start = Date.now();
  const found = extractFiles(text);
  fileSpans(text);
  assert.equal(found.length, 600);
  assert.equal(found[0].title, 'Google Doc', 'running words before a link are not its name');
  assert.equal(found[1].title, 'Doc 1', 'the end of the link before is not part of the next name');
  assert.equal(found[599].title, 'Sheet 299');
  assert.ok(Date.now() - start < 1500, `extracting took ${Date.now() - start}ms`);
  // A task page whose transcript is long and full of links.
  const w = world(t, async (ids) => Object.fromEntries(ids.map((id) => [id, { name: `File ${id.slice(-4)}` }])));
  const base = await listen(t, w.app);
  await w.tasks.create({ brand: 'SC', title: 'Big one', brief: 'Lots.', start: false });
  const task = getTask(w.db, 'SC-1');
  const now = Date.now() / 1000;
  w.adapter.messagesBySession[task.session_id] = [{ role: 'user', content: 'Task "Big one": Lots.', timestamp: now - 9000 }];
  for (let i = 0; i < 400; i++) {
    w.adapter.messagesBySession[task.session_id].push(
      { role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'terminal', arguments: '{"command":"x"}' } }], timestamp: now - 8000 + i * 10 },
      { role: 'tool', tool_call_id: `c${i}`, content: `${'output '.repeat(2000)} ${doc(`1${String(i).padStart(43, 'S')}`)}`, timestamp: now - 7999 + i * 10 },
      { role: 'assistant', content: `Step ${i} notes: ${doc(`1${String(i).padStart(43, 'T')}`)}`, timestamp: now - 7998 + i * 10 },
    );
  }
  start = Date.now();
  const r = await fetch(`${base}/t/SC-1`);
  assert.equal(r.status, 200);
  await r.text();
  assert.ok(Date.now() - start < 8000, `page took ${Date.now() - start}ms`);
});

test('one name lookup at a time, however many tasks ask at once', async () => {
  let active = 0;
  let peak = 0;
  const calls = [];
  const drive = async (ids) => {
    active++;
    peak = Math.max(peak, active);
    calls.push(ids.length);
    await new Promise((r) => setTimeout(r, 80));
    active--;
    return Object.fromEntries(ids.map((id) => [id, { name: `N ${id.slice(-3)}` }]));
  };
  const w = names({ drive });
  const ids = Array.from({ length: 200 }, (_, i) => `1${String(i).padStart(43, 'W')}`);
  for (let i = 0; i < 200; i++) {
    w.ln.peek({ type: 'link', kind: 'gdoc', fileId: ids[i] }, i);
    if (i % 20 === 0) await new Promise((r) => setTimeout(r, 160));
  }
  await wait(() => ids.every((id) => w.ln.peek({ type: 'link', kind: 'gdoc', fileId: id })?.status === 'ok'), 8000);
  assert.equal(peak, 1, 'never two lookups at once');
  assert.ok(calls.length <= 12, `${calls.length} calls`);
});

test('a database from the first release (no type column) is brought up to date', () => {
  const db = openDb(':memory:');
  db.exec("CREATE TABLE link_names (key TEXT PRIMARY KEY, name TEXT, status TEXT NOT NULL, checked_at INTEGER NOT NULL); INSERT INTO link_names VALUES ('drive:1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'Old', 'ok', 1)");
  const ln = createLinkNames({ db, drive: null, now: () => 2, log: quiet });
  assert.deepEqual(ln.peek({ type: 'link', kind: 'gdoc', fileId: DOC_A }), { name: 'Old', mime: '', status: 'ok' });
});

test('a name kept before types were stored is checked again for its type', async () => {
  const db = openDb(':memory:');
  db.exec("CREATE TABLE link_names (key TEXT PRIMARY KEY, name TEXT, status TEXT NOT NULL, checked_at INTEGER NOT NULL); INSERT INTO link_names VALUES ('drive:1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'Old.pdf', 'ok', 1000)");
  const asked = [];
  const ln = createLinkNames({ db, drive: async (ids) => (asked.push(ids), { [ids[0]]: { name: 'Old.pdf', mime: 'application/pdf' } }), now: () => 2000, log: quiet });
  ln.peek({ type: 'link', kind: 'gdrive', fileId: DOC_A });
  await wait(() => ln.peek({ type: 'link', kind: 'gdrive', fileId: DOC_A })?.mime === 'application/pdf');
  ln.peek({ type: 'link', kind: 'gdrive', fileId: DOC_A });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(asked.length, 1, 'once');
});

test('very long single lines full of links stay quick (each link reads only the words just before it)', () => {
  // Before the fix it took 5.4 s for 24,000 links on six 350k-character lines: finding each link's line
  // start read back across the whole line.
  const lines = Array.from({ length: 6 }, (_, l) => Array.from({ length: 4000 }, (_, i) => `x ${doc(`1${String(l * 4000 + i).padStart(43, 'L')}`)}`).join(' '));
  const text = lines.join('\n') + `\nSpec Doc: ${doc(DOC_A)}`;
  // Timed in this thread's own CPU time (threadMs in helpers.js): wall-clock time on a busy host also
  // counts the time the machine gave to other processes.
  const start = threadMs();
  const found = extractFiles(text);
  fileSpans(text);
  const ms = Math.round(threadMs() - start);
  assert.equal(found.length, 24001);
  assert.equal(found[24000].title, 'Spec Doc', 'labels still found');
  assert.ok(ms < 1000, `took ${ms}ms`);
});
