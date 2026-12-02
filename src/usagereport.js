// The Usage page's report, off the server's thread. It reads weeks of model calls: seconds
// of SQLite work, and on the one thread that serves every page, live stream and heartbeat, each
// Usage page load froze them all for that long. It runs in a worker on its own read-only connection
// (SQLite lets readers work alongside the app's writes). A database in memory (tests) can't be
// opened twice, so there it runs in place.
import { Worker } from 'node:worker_threads';
import { tokenReport } from './tokens.js';
import { installSnapshot } from './install.js';

export function createUsageReporter({ db, log = console, now = () => Date.now() }) {
  const file = db.memory ? null : db.name;
  const inPlace = (opts) => tokenReport(db, { nowMs: now(), ...opts });
  if (!file) return Object.assign(async (opts) => inPlace(opts), { close: async () => {} });
  let worker = null;
  let seq = 0;
  const waiting = new Map();
  const failAll = (e) => {
    for (const w of waiting.values()) w.reject(e);
    waiting.clear();
    worker = null;
  };
  const start = () => {
    worker = new Worker(new URL('./usageworker.js', import.meta.url), { workerData: { file } });
    worker.unref();
    worker.on('message', ({ id, ok, value, error }) => {
      const w = waiting.get(id);
      if (!w) return;
      waiting.delete(id);
      if (ok) w.resolve(value);
      else w.reject(new Error(error));
    });
    worker.on('error', (e) => failAll(e));
    const self = worker;
    worker.on('exit', (code) => {
      if (worker === self) failAll(new Error(`usage report worker exited (${code})`));
    });
  };
  const report = (opts = {}) => new Promise((resolve, reject) => {
    if (!worker) start();
    const id = ++seq;
    waiting.set(id, {
      resolve,
      // The page still loads if the worker can't: logged (so it shows in the app's errors), then in place.
      reject: (e) => {
        log.error?.(`usage report worker: ${e.message}`);
        try {
          resolve(inPlace(opts));
        } catch (err) {
          reject(err);
        }
      },
    });
    worker.postMessage({ id, opts: { nowMs: now(), ...opts }, install: installSnapshot() });
  });
  report.close = async () => {
    const w = worker;
    worker = null;
    if (w) await w.terminate();
  };
  return report;
}
