// Real call on the LIVE TechTeamUp (SYS-1353): real Chrome, fake microphone saying a test line, the
// real voice service and assistant. Moves Overview -> task -> search -> Projects -> Back mid-call on a
// phone-sized and a desktop window and measures the call's own socket and microphone in the page.
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { chromium } from 'playwright-core';

const BASE = 'https://devserver.tail8ec71f.ts.net';
const REF = process.env.REF;
const SHOTS = path.resolve('.live-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const wav = path.join(SHOTS, 'say.wav');
execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-f', 'lavfi', '-i', 'flite=text=Hi this is just a quick test of the call bar. There is nothing to do. Just say hello.:voice=slt', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-filter_complex', '[0]atrim=0:3[a];[1]aresample=48000[s];[2]atrim=0:120[q];[a][s][q]concat=n=3:v=0:a=1', '-ac', '1', wav]);

const db = new Database(path.join(process.env.HOME, 'projects/techteamup/data/techteamup.db'));
const owner = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
const token = crypto.randomBytes(24).toString('hex');
const hash = crypto.createHash('sha256').update(token).digest('hex');
db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(hash, owner.id, Date.now(), Date.now() + 1800000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`${what}: not in time`);
}

const devices = {
  phone: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 9 Pro XL) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36' },
  desktop: { viewport: { width: 1440, height: 900 } },
};
const report = [];
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}%noloop`, '--autoplay-policy=no-user-gesture-required'] });
try {
  for (const [name, dev] of Object.entries(devices)) {
    const ctx = await browser.newContext(dev);
    await ctx.addCookies([{ name: 'ttu_session', value: token, url: BASE }]);
    await ctx.grantPermissions(['microphone'], { origin: BASE });
    await ctx.addInitScript(() => {
      if (window.top !== window) return;
      window.__calls = 0;
      window.__mic = [];
      window.__states = [];
      window.__played = 0;
      const WS = window.WebSocket;
      window.WebSocket = function (url, p) {
        const s = new WS(url, p);
        if (/\/call/.test(url)) {
          window.__calls++;
          const send = s.send.bind(s);
          s.send = (d) => {
            if (typeof d !== 'string') window.__mic.push(Date.now());
            return send(d);
          };
        }
        return s;
      };
      window.WebSocket.prototype = WS.prototype;
      Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...a) {
        window.__played++;
        return start.apply(this, a);
      };
      new MutationObserver(() => {
        const b = document.querySelector('.callbar');
        const s = b?.dataset.state;
        if (s && window.__states[window.__states.length - 1] !== s) window.__states.push(s);
      }).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['data-state'], childList: true });
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text().slice(0, 200)));
    const tap = (l) => (dev.hasTouch ? l.tap() : l.click());
    const f = page.frameLocator('iframe.call-frame');
    const bar = page.locator('.callbar');
    const shot = (n) => page.screenshot({ path: path.join(SHOTS, `${name}-${n}.png`) });
    const visible = async (sel) => {
      for (const l of await f.locator(sel).all()) if (await l.isVisible()) return l;
      return null;
    };
    // The browser's own Back: one step of the whole history, the frame's included (Playwright's goBack
    // jumps between the top page's entries only, which no real Back button does).
    const back = () => page.evaluate(() => history.back());
    const steps = [];
    try {
    const step = (s) => steps.push(`${s}@${Date.now()}`);

    await page.goto(`${BASE}/t/${REF}`);
    await tap(page.locator('.call-btn').first());
    await bar.waitFor();
    await waitFor(async () => ['listening', 'speaking', 'thinking'].includes(await bar.getAttribute('data-state')), 30000, 'connected');
    await waitFor(() => page.evaluate(() => document.documentElement.classList.contains('call-framed')), 15000, 'framed');
    const heard = await waitFor(async () => (await bar.locator('.cb-owner').count()) && bar.locator('.cb-owner').first().textContent(), 40000, 'heard');
    const answer = await waitFor(async () => (await bar.locator('.cb-assistant').count()) > 1 && bar.locator('.cb-assistant').last().textContent(), 40000, 'answered');
    await shot('1-task-call');
    const t0 = Date.now();
    step('start');

    // Overview
    let l = await visible('a[href="/overview"]');
    if (!l) {
      await back();
      await sleep(1500);
      l = await waitFor(() => visible('a[href="/overview"]'), 10000, 'Overview link');
    }
    await tap(l);
    await waitFor(async () => /\/overview/.test(page.url()), 15000, 'Overview');
    await sleep(2500);
    await shot('2-overview');
    step('overview');
    // A task, by tapping it on the Tasks list
    await tap(await waitFor(() => visible('a[href="/"], a[href^="/?"]'), 10000, 'Tasks link'));
    await waitFor(async () => new URL(page.url()).pathname === '/', 15000, 'the Tasks list');
    await sleep(2000);
    l = await waitFor(() => visible('a[data-task]:not([data-reply])'), 10000, 'a task row');
    await (dev.hasTouch ? l.tap({ position: { x: 24, y: 12 } }) : l.click({ position: { x: 24, y: 12 } }));
    await waitFor(async () => /\/t\//.test(page.url()) || (await f.locator('[data-task-root]').count()), 15000, 'a task');
    await sleep(2500);
    await shot('3-task');
    step('task');
    // Search
    if (!(await visible('[data-search]'))) {
      await back();
      await sleep(1500);
    }
    const sb = await waitFor(() => visible('[data-search]'), 10000, 'search').catch(async (e) => {
      await shot('fail-search');
      console.log('url at fail', page.url(), await page.evaluate(() => [...document.querySelector('iframe.call-frame').contentDocument.querySelectorAll('[data-search]')].map((x) => x.outerHTML.slice(0, 120) + ' ' + x.getBoundingClientRect().width)));
      throw e;
    });
    await tap(sb);
    const q = f.locator('dialog[open] input').first();
    await q.waitFor();
    await q.fill('call bar');
    const hit = f.locator('dialog[open] a.sr').first();
    await hit.waitFor({ timeout: 15000 });
    await sleep(800);
    await shot('4-search');
    await tap(hit);
    await waitFor(async () => /\/t\//.test(page.url()), 15000, 'search result');
    await sleep(2500);
    step('search');
    // Projects
    l = await visible('a[href^="/projects"]');
    if (!l) {
      await back();
      await sleep(1500);
      l = await visible('a[href^="/projects"]');
      if (!l) {
        await tap(await waitFor(() => visible('a[href="/overview"]'), 10000, 'overview link'));
        await sleep(2000);
        l = await waitFor(() => visible('a[href^="/projects"]'), 10000, 'a project link');
      }
    }
    await tap(l);
    await waitFor(async () => /\/projects/.test(page.url()), 15000, 'Projects');
    await sleep(2500);
    await shot('5-projects');
    step('projects');
    await back();
    await sleep(2500);
    step('back');
    const t1 = Date.now();
    await tap(bar.locator('.cb-text'));
    await sleep(600);
    await shot('6-transcript');
    await tap(bar.locator('.cb-text'));
    const m = await page.evaluate(() => ({ calls: window.__calls, mic: window.__mic, states: window.__states, played: window.__played }));
    const mic = m.mic.filter((x) => x >= t0 && x <= t1);
    let gap = 0;
    for (let i = 1; i < mic.length; i++) gap = Math.max(gap, mic[i] - mic[i - 1]);
    const callId = await bar.getAttribute('data-call');
    const state = await bar.getAttribute('data-state');
    await tap(bar.locator('.cb-end'));
    await waitFor(async () => !(await bar.count()), 8000, 'hung up');
    report.push({ name, callId, heard: heard.trim(), answer: answer.trim(), sockets: m.calls, states: m.states.join('>'), seconds: Math.round((t1 - t0) / 1000), micFrames: mic.length, perSecond: +(mic.length / ((t1 - t0) / 1000)).toFixed(1), longestMicGapMs: gap, played: m.played, stateBeforeHangup: state, url: page.url(), steps: steps.map((s) => s.replace(/@(\d+)/, (x, n) => `@${n - t0}ms`)).join(' '), errors });
    } catch (e) {
      await shot('fail').catch(() => {});
      console.log(`${name} failed at ${page.url()}: ${e.message}`);
      await bar.locator('.cb-end').click({ timeout: 3000 }).catch(() => {});
      await sleep(1500);
      throw e;
    }
    await ctx.close();
  }
} finally {
  await browser.close();
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
}
console.log(JSON.stringify(report, null, 1));
