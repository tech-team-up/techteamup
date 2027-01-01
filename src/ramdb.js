// The live database in memory (DB_RAM_DIR), with a durable copy on disk kept by a process beside the app.
//
// Why: every write the app makes goes through its one thread, and a write to a file on a disk
// filesystem can wait in the kernel for that filesystem's journal. On ext4 each write to the WAL
// starts a journal transaction: the change time moves (and with it the inode's change counter, which
// is always journalled, so the lazytime mount option can't help) and a WAL cut back after a checkpoint
// grows again. On a shared host the journal is shared with everything else on the disk (other apps'
// test runs, builds, backups), so a one-row commit sat 1-9 s in pwrite64 waiting on it
// (wait_transaction_locked, __jbd2_log_wait_for_space, __wait_on_buffer), freezing every page. Measured on
// the same busy disk: 1,492 journal transactions started by the app's thread in 50 s of small commits
// on ext4, none on tmpfs (memory has no journal), worst commit 171 ms against 1.5 ms side by side.
//
// So with DB_RAM_DIR set (a tmpfs folder such as /dev/shm/<name>), the database the app opens lives
// there, DB_PATH becomes a link to it (so tools and backups that open DB_PATH open the live copy),
// and the process walsync.js starts (walsyncworker.js) copies every committed WAL frame into `durable/`
// beside DB_PATH within a moment and syncs it. The durable copy is an ordinary SQLite database plus a
// byte-for-byte copy of the live WAL, so after a power cut SQLite's own recovery reads it.
//
// prepareRamDb runs once as the app starts, before the database is opened:
// - first start in memory: DB_PATH is a plain file; it is checkpointed and moved into durable/;
// - no live copy (the host restarted, memory is gone): the live copy is made from durable/;
// - DB_PATH is pointed at the live copy.
// leaveRamDb undoes it when DB_RAM_DIR is no longer set: DB_PATH becomes a plain file again.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const durablePathOf = (dbPath) => path.join(path.dirname(dbPath), 'durable', path.basename(dbPath));

const lstat = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};

export function fsyncPath(p) {
  const fd = fs.openSync(p, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Folds a database's WAL into it and removes the WAL (the last connection closing does that).
export function settle(file) {
  if (!fs.existsSync(file)) return;
  const d = new Database(file, { fileMustExist: true });
  try {
    d.pragma('busy_timeout = 10000');
    const r = d.pragma('wal_checkpoint(TRUNCATE)')[0];
    if (r?.busy) throw new Error(`${file} is in use by another program`);
  } finally {
    d.close();
  }
}

// What the durable copy is known to hold (walsyncworker.js): all of the live database file while that is this
// very file, unwritten since. In memory beside it, so it goes when the live copy does. frames: how many
// the durable WAL then held. Null when it says nothing of these two.
const copiedOf = (live) => `${live}-copied`;
const fileId = (p) => {
  const st = fs.statSync(p, { bigint: true });
  return `${st.ino} ${st.size} ${st.mtimeNs}`;
};
const inodeOf = (p) => String(fs.statSync(p, { bigint: true }).ino);

export function noteCopied(live, durable, { frames = 0 } = {}) {
  fs.writeFileSync(`${copiedOf(live)}.tmp`, JSON.stringify({ live: fileId(live), durable: inodeOf(durable), frames }), { mode: 0o600 });
  fs.renameSync(`${copiedOf(live)}.tmp`, copiedOf(live));
}
export function readCopied(live, durable) {
  try {
    const c = JSON.parse(fs.readFileSync(copiedOf(live), 'utf8'));
    return c.live === fileId(live) && c.durable === inodeOf(durable) ? c : null;
  } catch {
    return null;
  }
}
export const dropCopied = (live) => fs.rmSync(copiedOf(live), { force: true });

function removeLive(live) {
  for (const s of ['', '-wal', '-shm', '-copied']) fs.rmSync(live + s, { force: true });
}

function copyIn(from, live) {
  removeLive(live);
  fs.copyFileSync(from, `${live}.tmp`);
  fs.renameSync(`${live}.tmp`, live);
  noteCopied(live, from);
}

export function prepareRamDb({ dbPath, ramDir, log = console }) {
  const live = path.join(path.resolve(ramDir), path.basename(dbPath));
  const durable = durablePathOf(dbPath);
  fs.mkdirSync(path.dirname(live), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(live), 0o700);
  fs.mkdirSync(path.dirname(durable), { recursive: true, mode: 0o700 });
  const st = lstat(dbPath);
  if (st && !st.isSymbolicLink()) {
    // First start in memory: the database becomes the durable copy, and the live copy is made from it
    // (any live copy already there is from an earlier spell in memory and out of date).
    if (fs.existsSync(durable)) throw new Error(`both ${dbPath} and ${durable} exist: move one of them aside`);
    settle(dbPath);
    fs.renameSync(dbPath, durable);
    fsyncPath(path.dirname(durable));
    fsyncPath(path.dirname(dbPath));
    copyIn(durable, live);
    log.log?.(`database: moved into memory at ${live}; durable copy kept at ${durable}`);
  } else if (!fs.existsSync(live) && fs.existsSync(durable)) {
    // The live copy is gone (the host restarted): made again from the durable copy.
    settle(durable);
    copyIn(durable, live);
    log.log?.(`database: restored into memory at ${live} from ${durable}`);
  }
  const cur = lstat(dbPath);
  if (!cur || !cur.isSymbolicLink() || fs.readlinkSync(dbPath) !== live) {
    if (cur) fs.unlinkSync(dbPath);
    fs.symlinkSync(live, dbPath);
  }
  return { live, durable };
}

export function leaveRamDb({ dbPath, log = console }) {
  const st = lstat(dbPath);
  if (!st?.isSymbolicLink()) return false;
  const live = path.resolve(path.dirname(dbPath), fs.readlinkSync(dbPath));
  const durable = durablePathOf(dbPath);
  const from = fs.existsSync(live) ? live : fs.existsSync(durable) ? durable : null;
  if (from) {
    settle(from);
    fs.copyFileSync(from, `${dbPath}.tmp`);
    fsyncPath(`${dbPath}.tmp`);
  }
  fs.unlinkSync(dbPath);
  if (from) fs.renameSync(`${dbPath}.tmp`, dbPath);
  fsyncPath(path.dirname(dbPath));
  // Out of date from now on: set aside so a later move into memory starts clean.
  if (fs.existsSync(durable)) {
    for (const s of ['-wal', '-shm']) fs.rmSync(durable + s, { force: true });
    fs.renameSync(durable, `${durable}.left-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}`);
  }
  removeLive(live);
  fs.rmSync(`${live}-copying`, { force: true }); // walsyncworker.js
  log.log?.(`database: back on disk at ${dbPath} (no DB_RAM_DIR)`);
  return true;
}
