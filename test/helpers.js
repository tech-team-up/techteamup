/* global document, requestAnimationFrame, window */
import fs from 'node:fs';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';

export const seed = JSON.parse(fs.readFileSync(new URL('../seed/seed.example.json', import.meta.url), 'utf8'));
export const quiet = { log() {}, error() {} };

// In-memory stand-in for the Hermes API.
export function fakeAgent() {
  const h = {
    sessions: [],
    runs: [],
    status: {},
    messagesBySession: {},
    async createSession(title, { id = null } = {}) {
      const sid = id || `api_${h.sessions.length + 1}`;
      h.sessions.push({ id: sid, title });
      return sid;
    },
    async startRun({ input, sessionId, instructions, author = null, scope = null }) {
      const id = `run_${h.runs.length + 1}`;
      h.runs.push({ id, input, sessionId, instructions, author, ...(scope ? { scope } : {}) });
      h.status[id] = { status: 'running' };
      return id;
    },
    async getRun(id) {
      return h.status[id];
    },
    streamRun(id, onEvent, signal) {
      return new Promise((resolve) => signal.addEventListener('abort', resolve));
    },
    async messages(sessionId) {
      return h.messagesBySession[sessionId] || [];
    },
    async lastMessage() {
      return null;
    },
  };
  return h;
}

// A real browser page is ready once the app's script has run to its end (public/app.js sets
// data-ready), not when the network goes quiet: on a busy host the scripts are still being compiled
// after the last download, and a click or tap in that moment did nothing.
export const pageReady = (page, timeout = 30_000) => page.waitForFunction(() => document.documentElement.dataset.ready === '1', null, { timeout });

// Ready, loaded and its layout has stopped changing: the page fully loaded, its service worker
// running (it fetches the app's files, icons and fonts as it starts), web fonts in, no transition or
// finite animation still running, then two frames drawn. On a busy host these come seconds later than
// usual, and each can make the page measure itself again (a resize event with the same size, which
// the tap guard rightly counts as everything moving). For tests that measure the page or tap it.
export async function pageSettled(page, timeout = 30_000) {
  await pageReady(page, timeout);
  await page.waitForFunction(() => document.readyState === 'complete', null, { timeout });
  await page.evaluate(() => Promise.race([navigator.serviceWorker?.ready, new Promise((r) => setTimeout(r, 10_000))]));
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getComputedTiming?.().iterations === Infinity), null, { timeout });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

// Until the page's own tap guard counts every visible decision button (or those matching sel) as
// settled: where it is, with the same answer, for its settle time. Read from the guard itself (the
// same module the page loaded), not guessed from a fixed wait after loading: on a busy host the
// page's fonts and layout finish later, the guard rightly ignored a tap that came too soon and the
// test failed at random.
// (The check itself is synchronous: a promise returned to waitForFunction counts as met at once.)
export async function untilSettled(page, sel = 'form.answer button, form.approve button, form.u-answer button') {
  // The page fully loaded first: the page's script starts the guard (before that every button reads as
  // settled), and the page's late loading on a busy host (its service worker, fonts) made it measure
  // itself again, a resize the guard counts as everything moving, just as the tap landed.
  await pageSettled(page);
  await page.evaluate(async () => {
    const app = document.querySelector('script[type="module"][src*="/app.js"]');
    window.__tapGuard = await import(new URL('tapguard.js', app.src).href);
  });
  await page.waitForFunction((q) => {
    const guard = window.__tapGuard;
    guard.scan();
    const shown = [...document.querySelectorAll(q)].filter((b) => b.offsetParent);
    return shown.length > 0 && shown.every((b) => guard.settled(b));
  }, sel, { timeout: 10000, polling: 100 });
}

// A tap on a decision button once it has settled. In view first: the click would scroll to it, and the
// guard counts a scroll the owner didn't make as the page moving.
export async function tapSettled(page, sel) {
  await page.locator(sel).scrollIntoViewIfNeeded();
  await untilSettled(page, sel);
  await page.click(sel);
}

// How long this thread has spent working (ms of its own CPU time). Tests that check the app never
// holds its thread long measure with this, not with wall-clock gaps seen from a timer: on a busy
// host (the full suite runs every file at once, beside builds and browsers) a wall-clock gap also
// counts the time the machine gave to other processes, which made those tests fail at random.
export const threadMs = () => {
  const u = process.threadCpuUsage ? process.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
};

// The longest stretch of work on this thread between two turns of a timer, in this thread's CPU
// time (see threadMs). For code that should leave the thread free while a worker does the work.
export function threadHolds(every = 2) {
  let worst = 0;
  let last = threadMs();
  const iv = setInterval(() => {
    const at = threadMs();
    worst = Math.max(worst, at - last);
    last = at;
  }, every);
  return {
    stop() {
      clearInterval(iv);
      return Math.max(worst, threadMs() - last); // a thread held to the end never got a turn at all
    },
  };
}

// The app's own slices of work for code that yields with setImmediate between slices: each slice
// runs from the turn it is given to its next yield (or stop()), timed in this thread's CPU time.
export function immediateSlices() {
  const real = globalThis.setImmediate;
  const out = [];
  let at = null;
  const close = () => {
    if (at != null) out.push(threadMs() - at);
    at = null;
  };
  globalThis.setImmediate = (fn, ...args) => {
    close();
    return real(() => {
      at = threadMs();
      fn(...args);
    });
  };
  return {
    stop() {
      close();
      globalThis.setImmediate = real;
      return out;
    },
  };
}

// task_create answers as soon as the task is saved; its session and first run start in the
// background. Tests that read the first run straight after creating wait for that here.
export function settling(tasks) {
  const create = tasks.create;
  tasks.create = async (args) => {
    const out = await create(args);
    await tasks.settled(out.ref);
    return out;
  };
  return tasks;
}

export function setup(options = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const sent = [];
  const telegram = { send: async (t) => sent.push(t) };
  const tasks = settling(createTaskService({ db, adapter, telegram, baseUrl: 'https://app.test', log: quiet, pollMs: 10, ...options }));
  return { db, adapter, sent, tasks };
}

export const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// fn may be async (a check of a page): it is awaited, so a pending promise never counts as met.
// A met condition returns at once; the default limit is for a loaded host (the full suite runs
// every file at once): 1 s let a run that starts in milliseconds alone time out there.
export async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(10);
  }
  throw new Error('condition not met in time');
}

// Awaits a promise that only a timer the app unrefs will settle (a message answered "queued" after
// quickMs while its start is held): the app's timers never hold the process open, so with nothing else
// going the test was cancelled ("Promise resolution is still pending but the event loop has already
// resolved"), and it passed only while an earlier test's timers happened to still be alive.
export async function kept(promise) {
  const alive = setInterval(() => {}, 1000);
  try {
    return await promise;
  } finally {
    clearInterval(alive);
  }
}

// A proper outside wait: who, the next check and the give-up date.
export const WAIT = (o = {}) => ({ waiting_on: "Bob at the supplier", owner_action: "nothing", our_action: "nothing", check_at: new Date(Date.now() + 3600_000).toISOString(), give_up_at: new Date(Date.now() + 7 * 86400_000).toISOString(), ...o });

// "Tap again to cancel" goes back to "Cancel" after 4 seconds. On a busy machine two taps can be
// further apart than that, so the page's own timer is held here and runs only when lapse(page) is
// called. Only timers set by the tap itself are held (the page's polls keep theirs). Call before goto.
export const holdAskAgain = (page) =>
  page.addInitScript(() => {
    const real = window.setTimeout;
    const held = [];
    window.setTimeout = (fn, ms, ...rest) => (ms === 4000 && window.event?.type === 'click' ? held.push(fn) && 0 : real(fn, ms, ...rest));
    window.lapseAskAgain = () => held.splice(0).forEach((fn) => fn());
  });
export const lapse = (page) => page.evaluate(() => window.lapseAskAgain());
