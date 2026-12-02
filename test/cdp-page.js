// A Chrome page driven over the DevTools protocol with NO DevTools session on its service workers
// Chrome hands a release over by stopping the old worker once it is idle and then
// activating the new one; if the page sends the old worker anything in that instant (a fetch, a
// message), it is started again and the hand-over waits for its idle timeout (30 s; measured 33 s).
// Playwright attaches to every service worker, and Chrome never idle-stops an inspected worker, so
// under Playwright that hand-over waits for ever. Tests about service worker updates therefore drive
// only the page, as a real phone runs it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';

export async function launchPage({ executablePath = '/usr/bin/google-chrome', viewport = { width: 1440, height: 900 }, startTimeout = 30000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cdp-'));
  const chrome = spawn(executablePath, ['--headless=new', '--no-sandbox', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', 'about:blank'], { stdio: 'ignore', detached: true });
  const exited = once(chrome, 'exit');
  const killGroup = () => {
    try {
      process.kill(-chrome.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  };
  process.once('exit', killGroup); // a test process that dies takes its Chrome with it
  // Chrome's helper processes share its process group and can still be writing to the profile
  // after the main one has gone: end them all, then remove the profile with retries.
  const close = async () => {
    killGroup();
    process.removeListener('exit', killGroup);
    await exited.catch(() => {});
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      // a leftover temp profile is not the test's concern
    }
  };
  try {
    let port = null;
    for (const end = Date.now() + startTimeout; !port; await new Promise((r) => setTimeout(r, 50))) {
      if (Date.now() > end) throw new Error('Chrome did not open its DevTools port in time');
      try {
        port = fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0] || null;
      } catch {
        // not written yet
      }
    }
    let target = null;
    for (const end = Date.now() + startTimeout; !target; await new Promise((r) => setTimeout(r, 50))) {
      if (Date.now() > end) throw new Error('Chrome opened no page in time');
      target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page') || null;
    }
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('could not connect to the page')), { once: true });
    });

    let seq = 0;
    const pending = new Map();
    const loads = [];
    const errors = [];
    ws.addEventListener('message', (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) {
        const { resolve, reject, method } = pending.get(d.id);
        pending.delete(d.id);
        return d.error ? reject(new Error(`${method}: ${d.error.message}`)) : resolve(d.result);
      }
      if (d.method === 'Page.loadEventFired') loads.splice(0).forEach((f) => f());
      // The same errors Playwright reports as page errors and console errors.
      if (d.method === 'Runtime.exceptionThrown') errors.push({ kind: 'page', text: d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text });
      if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push({ kind: 'console', text: d.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
      if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') errors.push({ kind: 'console', text: d.params.entry.text });
    });
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject, method });
        ws.send(JSON.stringify({ id, method, params }));
      });
    const loaded = (timeout = 30000) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('page did not finish loading in time')), timeout);
        loads.push(() => {
          clearTimeout(t);
          resolve();
        });
      });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });

    // fn runs in the page with arg; its (awaited) result comes back by value.
    const evaluate = async (fn, arg) => {
      const r = await send('Runtime.evaluate', { expression: `(${fn})(${arg === undefined ? '' : JSON.stringify(arg)})`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
      return r.result.value;
    };
    const waitFor = async (fn, { timeout = 15000, what = 'condition' } = {}) => {
      for (const end = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, 100))) {
        if (await evaluate(fn).catch(() => false)) return;
        if (Date.now() > end) throw new Error(`${what} not met within ${timeout} ms`);
      }
    };
    const goto = async (url) => {
      const l = loaded();
      await send('Page.navigate', { url });
      await l;
    };
    const reload = async () => {
      const l = loaded();
      await send('Page.reload');
      await l;
    };
    // A script that runs in every document this page opens from now on, before the page's own; returns its remover.
    const onEveryDocument = async (source) => {
      const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source });
      return () => send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    };
    return {
      evaluate,
      waitFor,
      goto,
      reload,
      onEveryDocument,
      errors,
      close: async () => {
        ws.close();
        await close();
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
