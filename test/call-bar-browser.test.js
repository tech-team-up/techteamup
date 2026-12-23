/* global window, document, AudioBufferSourceNode, innerHeight, history */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createApp } from '../src/server.js';
import { createVoice } from '../src/voice.js';
import { setCalls } from '../src/views.js';
import { quiet, setup } from './helpers.js';

const CHROME = '/usr/bin/google-chrome';

// The call is a small bar that stays while the owner uses the app. Before, the call was a
// full-screen dialog: nothing else could be used while talking, and any move to another page (Overview,
// Projects, search, a task on a phone) loaded a new page and cut the call. Now the pages show in a
// frame under the bar. Through real taps on an Android-sized phone and on a computer, against a
// stand-in voice service that counts every microphone frame and every call socket: Overview -> a task ->
// search -> Projects -> Back, mid-call, with one socket throughout, no gap in the microphone and the
// voice still playing; the address bar and title follow; the strip never covers the message box (with
// the keyboard up too); a tap opens and folds what's been said; a drag moves the bar, and the next call
// starts where it was left; Back steps through the pages opened during the call and stops at the page it
// started on instead of leaving it. SHOTS_DIR=... saves screenshots of each step.
// (The microphone measure starts once it is sending: Chrome's fake microphone takes a moment to start.)

// A stand-in voice service: a WebSocket server written out by hand (the app has no WebSocket library).
function standIn() {
  const st = { sockets: 0, open: 0, frames: [], texts: [], hangups: 0 };
  const accept = (key) => crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  const frame = (op, payload) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : Buffer.from([0x80 | op, 126, n >> 8, n & 255]);
    return Buffer.concat([head, payload]);
  };
  const server = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    let up = false;
    let timer = null;
    const send = (o) => !s.destroyed && s.write(frame(1, Buffer.from(JSON.stringify(o))));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 4);
        const key = /Sec-WebSocket-Key: (.*)/i.exec(head)[1].trim();
        const call = Number(/[?&]call=(\d+)/.exec(head)[1]);
        s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(key)}\r\n\r\n`);
        up = true;
        st.sockets++;
        st.open++;
        send({ type: 'call', id: call });
        send({ type: 'state', state: 'listening' });
        send({ type: 'line', who: 'assistant', text: 'Hello, what can I help with?' });
        send({ type: 'cost', text: '$0.002 so far' });
        // The voice, a tenth of a second every half second, and the state going with it.
        let k = 0;
        timer = setInterval(() => {
          if (s.destroyed) return;
          const pcm = Buffer.alloc(4800);
          for (let i = 0; i < 2400; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(i / 8)), i * 2);
          s.write(frame(2, pcm));
          if (++k % 4 === 0) send({ type: 'state', state: k % 8 ? 'speaking' : 'listening' });
        }, 500);
      }
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 15;
        let len = buf[1] & 127;
        let at = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          at = 10;
        }
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4);
        const data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        buf = buf.subarray(at + 4 + len);
        if (op === 2) st.frames.push(Date.now());
        else if (op === 1) {
          st.texts.push(data.toString());
          if (/hangup/.test(data.toString())) st.hangups++;
        } else if (op === 8) s.end();
      }
    });
    const gone = () => {
      clearInterval(timer);
      if (up) st.open--;
      up = false;
    };
    s.on('close', gone);
    s.on('error', gone);
  });
  return { server, st };
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not in time`);
}

// The sound the microphone lost between two moments (ms), from when each frame arrived. Every frame
// is 20 ms of sound, so frame i was recorded i x 20 ms after the first and arrives that long after it
// plus its lag on the way. A frame held up on its way (a busy host: the page's thread or the test's
// own server late for a moment) makes the lag jump, then the frames behind it come in a burst and the
// lag drops back. Sound that was never sent (the call cut, the microphone stopped or muted on a page
// change) leaves every later frame that much further behind for good. So what was lost is how much the
// least lag of the frames after the moves has risen over the least lag of the frames before them.
// (The longest wait between two arrivals measured the host as well: 311 ms with a build beside the
// suite, although no sound was lost.)
const FRAME_MS = 20;
const lostSound = (frames, from, to, window = 1000) => {
  const least = (a, b) => {
    const lags = [];
    frames.forEach((at, i) => at >= a && at <= b && lags.push(at - i * FRAME_MS));
    assert.ok(lags.length, `frames arrived between ${a} and ${b}`);
    return Math.min(...lags);
  };
  return least(to, to + window) - least(from, from + window);
};

const devices = {
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36' },
  desktop: { viewport: { width: 1440, height: 900 } },
};

for (const [name, device] of Object.entries(devices)) {
  test(`a call on a ${name} is a small bar that stays while moving round the app: one socket, no gap in the microphone`, { timeout: 240000, skip: !fs.existsSync(CHROME) && 'no Chrome' }, async (t) => {
    const shots = process.env.SHOTS_DIR || '';
    const shot = async (page, n) => shots && page.screenshot({ path: path.join(shots, `callbar-${name}-${n}.png`) });
    const { server: svc, st } = standIn();
    await new Promise((r) => svc.listen(0, '127.0.0.1', r));
    t.after(() => svc.close());
    const ctx = setup();
    t.after(() => ctx.tasks.stop());
    const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, url: `http://127.0.0.1:${svc.address().port}`, token: 'vtok', log: quiet });
    t.after(() => voice.stop());
    setCalls(true);
    t.after(() => setCalls(false));
    const app = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
    const server = await new Promise((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    voice.attach(server);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Van hire for the trade show', brief: 'Book a van for the show', start: false });
    await ctx.tasks.create({ brand: 'SC', project: 'Website', title: 'New banner for the website', brief: 'Banner', start: false });
    await ctx.tasks.update('SC-1', { status: 'needs_you', needs: 'Approve the van booking', options: ['Book it', 'Hold'] });

    const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
    t.after(() => browser.close());
    const bctx = await browser.newContext(device);
    await bctx.grantPermissions(['microphone'], { origin: base });
    await bctx.addInitScript(() => {
      if (window.top !== window) return;
      window.__played = 0;
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...a) {
        window.__played++;
        return start.apply(this, a);
      };
    });
    const page = await bctx.newPage();
    // CALL_SLOW=4: the CPU four times slower, like a phone building each page.
    if (process.env.CALL_SLOW) await (await bctx.newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CALL_SLOW) });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && !/favicon/.test(m.text()) && errors.push(m.text()));
    // The browser's own Back: one step of the whole history, the frame's included. (Playwright's goBack
    // jumps between the top page's own entries, which no real Back button does.)
    const back = () => page.evaluate(() => history.back());
    const tap = (loc) => (device.hasTouch ? loc.tap() : loc.click());
    const frameEl = page.locator('iframe.call-frame');
    const inFrame = page.frameLocator('iframe.call-frame');
    const frameAt = async () => (await frameEl.elementHandle()).contentFrame();
    const bar = page.locator('.callbar');
    // Overview from wherever the frame is: on a phone the top bar's area menu holds it, so open that first.
    const toOverview = async () => {
      const menu = inFrame.locator('header.top .area-menu > summary:visible');
      if (await menu.count()) await tap(menu.first());
      await tap(inFrame.locator('a[href="/overview"]:visible').first());
    };

    // 1. Overview, and the Call about all the work.
    await page.goto(`${base}/overview`);
    const call = page.locator(name === 'phone' ? 'header.top [data-call]' : '.nav-call:visible').first();
    await tap(call);
    await bar.waitFor();
    await waitFor(async () => (await bar.getAttribute('data-state')) === 'listening', 20000, 'the call connects');
    await waitFor(() => page.evaluate(() => document.documentElement.classList.contains('call-framed')), 10000, 'the pages show in the frame');
    assert.equal(await page.locator('dialog[open]').count(), 0, 'no dialog over the page');
    assert.equal(await bar.getAttribute('data-dock'), name === 'phone' ? 'bottom' : 'top', 'a strip along the bottom on a phone, the top on a computer');
    assert.match(await bar.locator('.cb-task').textContent(), /All your work/);
    await waitFor(() => st.frames.length > 10, 10000, 'the microphone is sending');
    const t0 = Date.now();
    await page.waitForTimeout(1500);
    await shot(page, '1-overview');

    // The strip takes its own room: the page under it ends where it starts.
    const geo = await page.evaluate(() => {
      const b = document.querySelector('.callbar').getBoundingClientRect();
      const f = document.querySelector('iframe.call-frame').getBoundingClientRect();
      return { barTop: b.top, barBottom: b.bottom, frameTop: f.top, frameBottom: f.bottom, h: innerHeight };
    });
    if (name === 'phone') {
      assert.ok(Math.abs(geo.frameBottom - geo.barTop) < 1, `the page ends at the strip (${JSON.stringify(geo)})`);
      assert.ok(Math.abs(geo.barBottom - geo.h) < 1, 'the strip sits on the bottom edge');
    } else {
      assert.ok(Math.abs(geo.frameTop - geo.barBottom) < 1, `the page starts under the strip (${JSON.stringify(geo)})`);
    }

    // 2. A task, by tapping it on the page.
    const taskLink = async (ref) => {
      for (const l of await inFrame.locator(`a[href^="/t/${ref}"]`).all()) if (await l.isVisible()) return l;
      return null;
    };
    let link = await taskLink('SC-1');
    if (!link) {
      await tap(inFrame.locator('a[href="/"]:visible').first());
      await waitFor(async () => (await frameAt()).url().endsWith('/'), 10000, 'the task list');
      link = await waitFor(() => taskLink('SC-1'), 10000, 'the van task on the list');
    }
    await tap(link);
    await waitFor(async () => /\/t\/SC-1/.test(page.url()), 10000, 'the address bar follows the task');
    const composer = inFrame.locator('.composer textarea, .task-top form.qreply textarea').first();
    await composer.waitFor();
    await page.waitForTimeout(800);
    assert.match(await page.title(), /Van hire/, 'the tab title follows');
    await shot(page, '2-task');
    if (name === 'phone') {
      // The message box is above the strip, not under it: and so with the keyboard up (the screen shorter).
      const box = await composer.boundingBox();
      const strip = await bar.boundingBox();
      assert.ok(box.y + box.height <= strip.y + 0.5, `message box ${JSON.stringify(box)} clear of the strip ${JSON.stringify(strip)}`);
      await tap(composer);
      await page.setViewportSize({ width: 412, height: 520 });
      await page.waitForTimeout(600);
      const box2 = await composer.boundingBox();
      const strip2 = await bar.boundingBox();
      assert.ok(Math.abs(strip2.y + strip2.height - 520) < 1, 'the strip sits on top of the keyboard');
      assert.ok(box2.y + box2.height <= strip2.y + 0.5 && box2.y > 0, `with the keyboard up the box is still clear (${JSON.stringify(box2)})`);
      await shot(page, '3-keyboard');
      await page.setViewportSize(device.viewport);
      await page.waitForTimeout(400);
    }

    // A tap on the bar opens what's been said; another folds it away.
    await tap(bar.locator('.cb-text'));
    await bar.locator('.cb-panel').waitFor();
    assert.match(await bar.locator('.cb-lines').textContent(), /what can I help with/);
    assert.match(await bar.locator('.cb-cost').textContent(), /\$0\.002 so far/);
    await shot(page, '4-transcript');
    await tap(bar.locator('.cb-text'));
    await waitFor(async () => !(await bar.locator('.cb-panel').isVisible()), 3000, 'it folds away');

    // 3. Search: the search box, a result.
    // On a phone a task fills the screen: search is on the list pages, so back to the list first.
    if (!(await inFrame.locator('[data-search]:visible').count())) {
      await back();
      await waitFor(async () => !/\/t\/SC-1/.test(page.url()), 10000, 'back to the list');
    }
    await tap(inFrame.locator('[data-search]:visible').first());
    const q = inFrame.locator('dialog[open] input[type="search"], dialog[open] input').first();
    await q.waitFor();
    await q.fill('banner');
    const hit = inFrame.locator('dialog[open] a.sr[href*="SC-2"]').first();
    await hit.waitFor({ timeout: 10000 });
    await shot(page, '5-search');
    await tap(hit);
    await waitFor(async () => /\/t\/SC-2/.test(page.url()), 10000, 'the search result opens');
    await inFrame.locator('[data-task-root]').first().waitFor();

    // 4. Projects.
    const proj = async () => {
      for (const l of await inFrame.locator('a[href^="/projects"]').all()) if (await l.isVisible()) return l;
      return null;
    };
    // On a task, its project's label opens the list with the way to it at the top.
    const label = inFrame.locator('.task-tags [data-step="move"]:visible');
    if (!(await proj()) && (await label.count())) {
      await tap(label.first());
      await inFrame.locator('.mi-m a[href^="/projects"]').waitFor({ timeout: 10000 });
    }
    let pl = await proj();
    if (!pl) {
      await toOverview();
      await waitFor(async () => /\/overview/.test(page.url()), 10000, 'Overview');
      pl = await waitFor(proj, 10000, 'a link to Projects');
    }
    await tap(pl);
    await waitFor(async () => /\/projects/.test(page.url()), 10000, 'Projects');
    await page.waitForTimeout(1500);
    await shot(page, '6-projects');

    // 5. Back goes back through the pages, the call stays.
    await back();
    await waitFor(async () => !/\/projects/.test(page.url()), 10000, 'Back');
    await page.waitForTimeout(1000);
    const t1 = Date.now();
    // The frames after the moves, to see whether any sound was lost on the way.
    await waitFor(() => st.frames.filter((x) => x >= t1 + 1000).length > 0, 10000, 'frames after the moves');

    assert.equal(await page.evaluate(() => document.querySelector('iframe.call-frame').contentDocument.documentElement.hasAttribute('data-call-live')), true, 'the page in the frame knows a call is on');
    // Through it all: one call socket, never reconnecting, the microphone never silent for more than
    // a moment, and the voice still playing.
    assert.equal(st.sockets, 1, 'one call socket from start to end');
    assert.equal(st.open, 1, 'and it is still open');
    assert.equal(await bar.getAttribute('data-state') !== 'reconnecting', true);
    // Under 300 ms of sound lost over the whole walk round the app (a cut call loses a second or
    // more). Sent at fewer than 50 frames a second shows here too: the lag would keep growing.
    const lost = lostSound(st.frames, t0, t1);
    assert.ok(lost < 300, `the microphone kept sending (${lost} ms of sound lost over ${Math.round((t1 - t0) / 1000)} s)`);
    const played = await page.evaluate(() => window.__played);
    assert.ok(played >= ((t1 - t0) / 500) * 0.7, `the voice kept playing (${played} pieces)`);

    // 6. Dragged to a corner: a box there, and the next call starts there.
    const b = await bar.locator('.cb-avatar').boundingBox();
    const vp = page.viewportSize();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(vp.width * 0.6, vp.height * 0.6, { steps: 6 });
    await page.mouse.move(vp.width - 40, vp.height - 40, { steps: 6 });
    await page.mouse.up();
    assert.equal(await bar.getAttribute('data-dock'), 'br');
    assert.equal(await page.evaluate(() => localStorage.getItem('callDock')), 'br');
    await page.waitForTimeout(300);
    const box = await bar.boundingBox();
    assert.ok(box.x + box.width <= vp.width && box.y + box.height <= vp.height && box.width < vp.width, 'a box inside the corner');
    const fb = await frameEl.boundingBox();
    assert.ok(fb.height > vp.height - 2, 'a box floats: the page has the whole screen, and the box can be dragged clear');
    await shot(page, '7-corner');

    // 7. Hang up: the bar goes, the page stays, the service was told.
    await tap(bar.locator('.cb-end'));
    await waitFor(async () => !(await bar.count()), 5000, 'the bar goes');
    assert.equal(st.hangups, 1, 'hanging up is said to the voice service');
    const after = await frameEl.boundingBox();
    assert.ok(after.height > vp.height - 2, 'the page has the whole screen again');
    assert.ok(/\/t\/SC-2|\/$|overview|search/.test(page.url()));
    await shot(page, '8-after');

    // A Call from a page in the frame rings from the bar above it, in the corner it was left in.
    await page.goto(`${base}/t/SC-1`);
    await tap(page.locator('.call-btn').first());
    await bar.waitFor();
    assert.equal(await bar.getAttribute('data-dock'), 'br', 'the next call starts where the last was left');
    await waitFor(async () => (await bar.getAttribute('data-state')) === 'listening', 20000, 'the task call connects');
    await waitFor(() => page.evaluate(() => document.documentElement.classList.contains('call-framed')), 10000, 'framed');
    assert.match(await bar.locator('.cb-task').textContent(), /Van hire/);
    // Back from the page the call started on stops there (it would leave the call): the bar says so,
    // the call carries on. Pages opened since are stepped back through as usual.
    const sockets = st.sockets;
    const startUrl = page.url();
    await back();
    await waitFor(async () => /Hang up to go back further/.test(await bar.locator('.cb-state').textContent()), 5000, 'the bar says Back stops here');
    await back();
    await page.waitForTimeout(1200);
    assert.equal(page.url(), startUrl, 'still on the page the call started on');
    assert.equal(st.sockets, sockets, 'on the same socket');
    assert.equal(st.open, 1);
    await tap(inFrame.locator('a[href="/overview"]:visible, a.back:visible').first());
    await waitFor(async () => page.url() !== startUrl, 10000, 'a page opened in the frame');
    const second = page.url();
    await page.waitForTimeout(800);
    if (!/\/overview/.test(second)) {
      await toOverview();
      await waitFor(async () => /\/overview/.test(page.url()), 10000, 'Overview');
      await page.waitForTimeout(800);
      await back();
      await waitFor(async () => page.url() === second, 10000, `Back from Overview to ${second} (at ${page.url()})`);
    }
    await back();
    await waitFor(async () => page.url() === startUrl, 10000, `Back to the page the call started on (at ${page.url()})`);
    await back();
    await page.waitForTimeout(1200);
    assert.equal(page.url(), startUrl, 'and no further');
    assert.equal(st.sockets, sockets, 'the same socket throughout');
    await waitFor(async () => /Hang up to go back further/.test(await bar.locator('.cb-state').textContent()), 5000, 'said again');
    await tap(bar.locator('.cb-end'));
    await waitFor(async () => !(await bar.count()), 5000, 'the bar goes');
    // Another Call, tapped inside the frame this time: still rings from the page above.
    await tap(inFrame.locator('[data-call]:visible').first());
    await bar.waitFor();
    await waitFor(async () => (await bar.getAttribute('data-state')) === 'listening', 20000, 'the call from the frame connects');
    assert.equal(await page.locator('iframe.call-frame').count(), 1, 'one frame, never one inside another');
    assert.equal(await inFrame.locator('.callbar').count(), 0, 'the bar lives above the frame');
    await tap(bar.locator('.cb-end'));
    await waitFor(async () => !(await bar.count()), 5000, 'the bar goes');
    assert.equal(st.sockets, 3);
    assert.deepEqual(errors, []);
  });
}
