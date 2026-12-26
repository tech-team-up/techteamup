// Worker thread for the routines' figures (runs.js createRoutineCost): its own read-only connection to
// the app's database, so reading pages the host has dropped from its cache never holds the app's thread.
// Every job comes with the install's settings (install.js), applied before it is worked out.
import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { routineCostFigures } from './runs.js';
import { applyInstall } from './install.js';
import { nameThread } from './memprotect.js';

nameThread('ttu-routinecost');
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
db.pragma('busy_timeout = 5000');
parentPort.on('message', ({ id, install }) => {
  try {
    applyInstall(install);
    parentPort.postMessage({ id, ok: true, value: routineCostFigures(db) });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e?.message || e) });
  }
});
