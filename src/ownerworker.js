// Worker thread for the runs' owners (runs.js resolveOwnersSoon): its own read-only connection to the
// app's database works out which owners change, so reading runs the host has dropped from its cache
// never holds the app's thread; the app writes only the changes.
// Every job comes with the install's settings (install.js), applied before it is worked out.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { ownerChanges } from './runs.js';
import { applyInstall } from './install.js';
import { nameThread } from './memprotect.js';

nameThread('ttu-owners');
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort.on('message', ({ id, opts, install }) => {
  try {
    applyInstall(install);
    parentPort.postMessage({ id, ok: true, value: ownerChanges(db, opts) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
});
