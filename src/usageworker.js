// Worker thread for the Usage report (usagereport.js): its own read-only connection to the app's database.
// Every job comes with the install's settings (install.js), applied before it is worked out.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { tokenReport } from './tokens.js';
import { applyInstall } from './install.js';
import { nameThread } from './memprotect.js';

nameThread('ttu-usage');
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort.on('message', ({ id, opts, install }) => {
  try {
    applyInstall(install);
    parentPort.postMessage({ id, ok: true, value: tokenReport(db, { ...opts, setup: false }) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
});
