/* global document, Image, DataTransfer, ClipboardEvent, innerWidth */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { chromium } from 'playwright-core';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createHelp } from '../src/help.js';
import { deleteOwnAccount, removePerson } from '../src/people.js';
import { operatorSocket } from '../src/operator.js';
import { createApp } from '../src/server.js';
import { pageReady, quiet, setup, until } from './helpers.js';

// A picture with a private help report (HELP_PRIVATE): only when the person adds one, seen before it goes, kept with the
// report, opened by them and by the people who run the server, and never part of a public report.
const PW = 'correct horse battery staple';
async function rig(t, { keepPrivate = true } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  for (const [who, role] of [['second', 'admin'], ['staff', 'member']]) await addPerson(db, { email: `${who}@example.test`, name: who, role, password: PW });
  const posted = [];
  const help = createHelp({ db, adapter: { complete: async () => '{}' }, version: '1', keepPrivate, log: quiet, fetchImpl: async (u, o) => (posted.push(o.body), new Response('{"url":"https://github.com/x/y/issues/1","number":1}', { status: 201 })) });
  const app = createApp({ db, tasks, adapter, help, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pic-'));
  const file = path.join(dir, 'o.sock');
  const op = operatorSocket({ file, errors: {}, help: help.private ? help : null, log: quiet });
  await until(() => fs.existsSync(file));
  t.after(() => {
    tasks.stop();
    op.close();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = async (who) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const as = async (who) => {
    const c = await cookie(who);
    return (url, body) => fetch(base + url, { method: body ? 'POST' : 'GET', headers: { cookie: c, Origin: base, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  };
  const operator = (url) => new Promise((ok, no) => {
    http.request({ socketPath: file, path: url }, async (res) => {
      const parts = [];
      for await (const p of res) parts.push(p);
      ok({ code: res.statusCode, type: res.headers['content-type'], body: Buffer.concat(parts) });
    }).on('error', no).end();
  });
  return { db, help, posted, base, cookie, as, operator };
}
const asUrl = (buf, type = 'image/jpeg') => `data:${type};base64,${buf.toString('base64')}`;
const photo = () => sharp({ create: { width: 400, height: 200, channels: 3, background: '#c33' } }).withExif({ IFD0: { Make: 'SecretCam' }, IFD3: { GPSLatitude: '51/1 30/1 0/1' } }).jpeg().toBuffer();

test('kept with the report and opened only by its sender and the people who run the server', async (t) => {
  const { db, as, operator } = await rig(t);
  const staff = await as('staff');
  const pic = await photo();
  assert.ok(pic.includes('SecretCam'));
  const r = await (await staff('/api/help', { message: 'The corner looks odd', picture: asUrl(pic) })).json();
  assert.equal(r.picture, true);
  const plain = await (await staff('/api/help', { message: 'No picture here' })).json();
  assert.equal(plain.picture, false);
  const got = await staff(`/api/help/${r.id}/picture`);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.match(got.headers.get('cache-control'), /no-store/);
  const bytes = Buffer.from(await got.arrayBuffer());
  const { width, exif } = await sharp(bytes).metadata();
  assert.deepEqual([width, exif], [400, undefined], 'drawn again, with nothing the file carried');
  for (const who of ['owner', 'second']) assert.equal((await (await as(who))(`/api/help/${r.id}/picture`)).status, 404, `${who} can't open it`);
  assert.equal((await staff(`/api/help/${plain.id}/picture`)).status, 404);
  const { reports } = JSON.parse((await operator('/help')).body);
  assert.deepEqual(reports.map((x) => x.picture), [true, false]);
  const seen = await operator(`/help/picture/${r.id}`);
  assert.equal(seen.type, 'image/jpeg');
  assert.ok(seen.body.equals(bytes));
  assert.equal((await operator(`/help/picture/${plain.id}`)).code, 404);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM files').get().n, 0, 'not among the files');
  deleteOwnAccount(db, db.prepare("SELECT id FROM users WHERE email = 'staff@example.test'").get().id);
  assert.equal((await operator(`/help/picture/${r.id}`)).code, 404, 'it goes when they delete their account');
});

test('it goes when the person is removed, and support keeps their words', async (t) => {
  const { db, help, as, operator } = await rig(t);
  const r = await (await (await as('staff'))('/api/help', { message: 'My own words', picture: asUrl(await photo()) })).json();
  removePerson(db, db.prepare("SELECT id FROM users WHERE email = 'staff@example.test'").get().id);
  assert.equal((await operator(`/help/picture/${r.id}`)).code, 404);
  assert.deepEqual([help.inbox()[0].words, help.inbox()[0].picture], ['My own words', false]);
});

test('what is not a picture is refused, and nothing is sent without it', async (t) => {
  const { help, as } = await rig(t);
  const staff = await as('staff');
  const gif = await sharp({ create: { width: 9, height: 9, channels: 3, background: '#000' } }).gif().toBuffer();
  const huge = await sharp({ create: { width: 4000, height: 3200, channels: 3, background: '#000' } }).png().toBuffer();
  for (const picture of [asUrl(gif, 'image/png'), asUrl(huge, 'image/png'), 'https://example.test/a.png', asUrl(Buffer.from('<svg onload=alert(1)>'), 'image/svg+xml'), asUrl(Buffer.from('not a picture at all')), 'data:image/png;base64,']) {
    const r = await staff('/api/help', { message: 'Look at this', picture });
    assert.equal(r.status, 422, picture.slice(0, 40));
  }
  assert.equal(help.inbox().length, 0);
});

test('one that would be refused anyway is refused before its picture is opened', async (t) => {
  const { db, help } = await rig(t);
  const me = { userId: db.prepare("SELECT id FROM users WHERE email = 'staff@example.test'").get().id };
  const other = { userId: 1 };
  const pic = asUrl(await photo());
  const bad = asUrl(Buffer.from('opened, and not a picture'));
  await assert.rejects(help.submitWith(bad, { message: '' }, me), /a little more/);
  const cid = '11111111-1111-4111-8111-111111111111';
  const same = await Promise.all([1, 2].map(() => help.submitWith(pic, { message: 'Mine alone', client_id: cid }, me)));
  const first = same[0];
  assert.equal(same[1].id, first.id, 'sent twice at once is one report');
  assert.equal((await help.submitWith(bad, { message: 'Mine alone', client_id: cid }, me)).id, first.id, 'a retry is the same report');
  const theirs = await help.submitWith(pic, { message: 'Somebody else', client_id: cid }, other);
  assert.notEqual(theirs.id, first.id);
  assert.equal(help.ticket(theirs.id, 1).words, 'Somebody else', "never another person's report");
  const many = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => help.submitWith(pic, { message: `Number ${i}` }, me)));
  assert.equal(many.filter((x) => x.status === 'fulfilled').length, 7, 'ten an hour are opened, at once or not');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM help_pictures').get().n, 9);
});

test('pictures that can\'t be read are counted too, and words alone still go', async (t) => {
  const { help } = await rig(t);
  const bad = asUrl(Buffer.from('not a picture'));
  for (let i = 0; i < 10; i++) await assert.rejects(help.submitWith(bad, { message: 'Look at this' }, { userId: 1 }), /couldn't be read/);
  await assert.rejects(help.submitWith(bad, { message: 'Look at this' }, { userId: 1 }), /a lot of pictures/);
  assert.equal(help.submit({ message: 'Words alone' }, { userId: 1 }).picture, false);
});

test('someone who leaves while it is being read leaves nothing behind', async (t) => {
  const { db, help } = await rig(t);
  for (const [who, go] of [['staff', deleteOwnAccount], ['second', removePerson]]) {
    const userId = db.prepare('SELECT id FROM users WHERE email = ?').get(`${who}@example.test`).id;
    const going = help.submitWith(asUrl(await photo()), { message: 'Sent just before leaving' }, { userId });
    go(db, userId);
    await assert.rejects(going, /Sign in again/);
  }
  assert.equal(db.prepare('SELECT (SELECT COUNT(*) FROM help_pictures) + (SELECT COUNT(*) FROM help_reports) n').get().n, 0);
});

test('a private report never goes to GitHub, even if private help is switched off before it is done', async (t) => {
  const { db, help } = await rig(t);
  const id = help.submit({ message: 'Acme will not open' }, { userId: 1 }).id;
  db.prepare("UPDATE help_reports SET status = 'typing', title = NULL WHERE id = ?").run(id);
  const out = [];
  const open = createHelp({ db, adapter: { complete: async () => '{}' }, version: '1', keepPrivate: false, log: quiet, fetchImpl: async (u) => (out.push(u), new Response('{}')) });
  open.resume();
  await until(() => open.one(id, 1).status === 'failed');
  open.retry(id, 1);
  await until(() => open.one(id, 1).status === 'failed');
  assert.deepEqual(out, []);
  assert.match(open.one(id, 1).error, /was not posted in public/);
});

test('a report for GitHub never takes one', async (t) => {
  const { db, help, posted, as } = await rig(t, { keepPrivate: false });
  const owner = await as('owner');
  assert.equal((await owner('/api/help', { message: 'The corner looks odd', picture: 'data:image/png;base64,AAAA' })).status, 422);
  const stale = await owner('/api/help', { message: 'Acme will not open', private: true });
  assert.equal(stale.status, 409);
  assert.match((await stale.json()).error, /now posted in public/);
  assert.equal(posted.length, 0, 'a page that promised private never sends in public');
  assert.equal((await owner('/api/help', { message: 'The corner looks odd', private: false })).status, 201);
  await until(() => posted.length === 1);
  assert.ok(!/picture|base64|Acme/.test(posted[0]));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM help_pictures').get().n, 0);
  assert.throws(() => help.submit({ message: 'The corner looks odd' }, { picture: Buffer.from('x') }), /in public/);
});

test('in the panel: added only when asked for, shown first, taken off again, sent as shown', { timeout: 120_000 }, async (t) => {
  const { db, help, base, cookie, operator } = await rig(t);
  const [name, value] = (await cookie('staff')).split('=');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', timeout: 30_000 });
  t.after(() => browser.close());
  const photoFile = { name: 'IMG_1.jpg', mimeType: 'image/jpeg', buffer: await photo() };
  for (const [width, height, touch] of [[1438, 1000, false], [390, 844, true]]) {
    const cx = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height }, hasTouch: touch, isMobile: touch });
    await cx.addCookies([{ name, value, url: base }]);
    const page = await cx.newPage();
    const failed = [];
    page.on('pageerror', (e) => failed.push(e.message));
    await page.goto(`${base}/`);
    await pageReady(page);
    const send = async (words) => {
      await page.fill('.help-dlg textarea', words);
      await page.click('[data-help-send]');
      await page.getByText('Thanks, support has it.').waitFor();
      return help.inbox().at(-1);
    };
    const shown = page.locator('.help-pic-on');
    await page.locator('.help-tab').click();
    assert.equal(await shown.isVisible(), false, 'nothing is added by itself');
    assert.equal((await send('Words alone')).picture, false);

    await page.click('[data-help-again]');
    await page.click('[data-pic-page]');
    await shown.waitFor({ timeout: 20_000 });
    assert.equal(await page.locator('.fbt-tab').count(), 0, 'no second tab on the edge');
    await page.click('[data-pic-remove]');
    assert.equal(await shown.isVisible(), false);
    assert.equal((await send('Taken off again')).picture, false);

    await page.click('[data-help-again]');
    await page.fill('.help-dlg textarea', 'Sent too soon');
    const before = help.inbox().length;
    const early = await page.evaluate(() => {
      document.querySelector('[data-pic-page]').click();
      const b = document.querySelector('[data-help-send]');
      const off = b.disabled;
      document.querySelector('.help-form').requestSubmit();
      return off;
    });
    assert.ok(early, 'Send is off until the picture shows');
    await shown.waitFor({ timeout: 20_000 });
    assert.equal(help.inbox().length, before, 'nothing goes before they have seen it');
    assert.ok(await page.locator('[data-help-send]').isEnabled());
    assert.ok(await page.evaluate(() => document.querySelector('.help-dlg').scrollWidth <= innerWidth));
    const seenSize = await page.evaluate(async () => {
      const i = new Image();
      i.src = document.querySelector('.help-pic-on img').src;
      await i.decode();
      return [i.naturalWidth, i.naturalHeight];
    });
    if (process.env.SHOTS_DIR) await page.screenshot({ path: path.join(process.env.SHOTS_DIR, `panel-page-${width}.png`) });
    const r = await send('With the page');
    assert.equal(r.picture, true);
    const jpeg = (await operator(`/help/picture/${r.id}`)).body;
    const m = await sharp(jpeg).metadata();
    assert.deepEqual([m.width, m.height], seenSize, 'what they saw is what was sent');
    assert.ok(Math.abs(m.width / m.height - width / height) < 0.02, 'the whole screen');
    if (process.env.SHOTS_DIR) fs.writeFileSync(path.join(process.env.SHOTS_DIR, `sent-${width}.jpg`), jpeg);

    // The server had it, but the answer was lost on the way back. A picture put on before sending again still goes.
    await page.click('[data-help-again]');
    await page.fill('.help-dlg textarea', 'The answer got lost');
    await page.route('**/api/help', async (r) => {
      await r.fetch();
      await r.abort();
    }, { times: 1 });
    await page.click('[data-help-send]');
    await page.waitForFunction(() => !document.querySelector('.help-err').hidden);
    await page.click('[data-pic-page]');
    await shown.waitFor({ timeout: 20_000 });
    assert.equal((await send('The answer got lost')).picture, true);
    // Trying an older failed one again leaves the picture on what they are writing now alone.
    await page.click('[data-help-again]');
    const old = help.submit({ message: 'An older one' }, { userId: db.prepare("SELECT id FROM users WHERE email = 'staff@example.test'").get().id }).id;
    db.prepare("UPDATE help_reports SET status = 'failed', title = NULL WHERE id = ?").run(old);
    await page.click('[data-pic-page]');
    await shown.waitFor({ timeout: 20_000 });
    const list = await cx.newPage();
    await list.goto(`${base}/feedback`);
    await pageReady(list);
    await list.click(`[data-help-retry="${old}"]`);
    await list.locator(`a[href="/feedback/${old}"]`).waitFor();
    await list.close();
    assert.ok(await shown.isVisible());
    db.prepare('DELETE FROM help_reports WHERE id = ?').run(old);
    await page.click('[data-pic-remove]');
    // Somebody else signs in here, in another tab: what this page holds never goes under their name.
    await cx.clearCookies();
    const [n2, v2] = (await cookie('second')).split('=');
    await cx.addCookies([{ name: n2, value: v2, url: base }]);
    const had = help.inbox().length;
    await page.fill('.help-dlg textarea', 'Not theirs');
    await page.click('[data-help-send]');
    await page.getByText('Someone else is signed in on this device.').waitFor();
    assert.equal(help.inbox().length, had);
    await cx.clearCookies();
    await cx.addCookies([{ name, value, url: base }]);
    await page.fill('.help-dlg textarea', '');
    assert.equal(await shown.isVisible(), false, 'the last picture is not carried into a new report');
    await page.setInputFiles('.help-pic input[type=file]', photoFile);
    await shown.waitFor();
    const own = await send('With my photo');
    assert.ok(!(await operator(`/help/picture/${own.id}`)).body.includes('SecretCam'));

    await page.click('[data-help-again]');
    await page.evaluate((b64) => {
      const d = new DataTransfer();
      d.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'x.jpg', { type: 'image/jpeg' }));
      document.querySelector('.help-dlg textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    }, photoFile.buffer.toString('base64'));
    await shown.waitFor();
    if (process.env.SHOTS_DIR) await page.screenshot({ path: path.join(process.env.SHOTS_DIR, `panel-${width}.png`) });
    // A replacement that can't be read takes the one before it off too: what shows is always what goes.
    await page.evaluate(() => {
      const d = new DataTransfer();
      d.items.add(new File(['not a picture'], 'x.png', { type: 'image/png' }));
      document.querySelector('.help-dlg textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
    });
    await page.getByText("That picture couldn't be added.").waitFor();
    assert.equal(await shown.isVisible(), false);
    assert.equal(await page.locator('.help-pic-on img').getAttribute('src'), null);
    await page.setInputFiles('.help-pic input[type=file]', { name: 'x.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') });
    await page.getByText("That picture couldn't be added.").waitFor();
    assert.equal((await send('After a bad file')).picture, false);
    await page.goto(`${base}/feedback/${own.id}`);
    await page.waitForFunction(() => document.querySelector('.fb-pic img')?.naturalWidth > 0);
    assert.deepEqual(failed, []);
    await cx.close();
    db.prepare('UPDATE help_reports SET created_at = 1').run(); // ten an hour is the limit, and each width sends several
  }
});
