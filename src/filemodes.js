// The app's data on disk is readable by the app's user only: the data folder 700, the database (and
// its journal files) and every key file beside it 600. Applied at every start, so a folder made by
// hand, an older install or a restored copy is put right; anything it can't change is logged.
import fs from 'node:fs';
import path from 'node:path';

// Kept beside the database: the master key, the agents' keys, the push keys and the setup code.
export const SECRET_FILES = ['encryption.key', 'mcp.token', 'urgent.token', 'vapid.json', 'setup-code'];

export function lockDown({ dir, db = null, log = console } = {}) {
  const changed = [];
  const set = (p, mode) => {
    try {
      const st = fs.statSync(p);
      if ((st.mode & 0o777) === mode) return;
      fs.chmodSync(p, mode);
      changed.push(path.basename(p));
    } catch (e) {
      if (e.code !== 'ENOENT') log.error?.(`file mode: could not make ${p} private (${e.message})`);
    }
  };
  if (dir) set(dir, 0o700);
  const files = [...(db ? [db, `${db}-wal`, `${db}-shm`] : []), ...(dir ? SECRET_FILES.map((f) => path.join(dir, f)) : [])];
  for (const f of files) set(f, 0o600);
  if (changed.length) log.log?.(`made private (readable by this user only): ${changed.join(', ')}`);
  return changed;
}
