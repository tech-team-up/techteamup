// What a power cut at this moment would leave of a database kept in memory (src/walsyncworker.js): its copy on
// disk and that copy's WAL, as both were at one moment, put at `to` and `to`-wal for SQLite's own recovery to read.
//
// Read and written, never fs.copyFile: the WAL is cut back to nothing each time it starts again, and Node's
// copy of a file that gets shorter part way never ends (libuv asks for the rest for ever and is told 0 bytes). It
// holds the thread, so no test limit can fire: one in three runs of the suite hung until it was cancelled.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export function powerCut(durable, to, { ms = 30_000 } = {}) {
  const at = () => [durable, `${durable}-wal`].map((f) => fs.statSync(f, { bigint: true, throwIfNoEntry: false })).map((x) => x && `${x.ino} ${x.size} ${x.mtimeNs}`).join();
  const end = Date.now() + ms;
  // One moment: again if either was written meanwhile.
  for (let was = null; was !== at(); ) {
    if (Date.now() > end) assert.fail(`${durable} and its WAL were written to all through ${ms / 1000} s, so there was no one moment to copy (${was}, then ${at()})`);
    was = at();
    fs.rmSync(`${to}-wal`, { force: true });
    try {
      fs.writeFileSync(`${to}-wal`, fs.readFileSync(`${durable}-wal`));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // no WAL just now
    }
    fs.writeFileSync(to, fs.readFileSync(durable));
  }
}
