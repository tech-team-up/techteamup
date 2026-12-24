// Getting started: the few things that show a new person how work gets done here, above their tasks until each is
// done or they hide it. A step is ticked from what they have really done, never by reading or pressing a tick.
import { getMeta, setMeta } from './db.js';
import { accountOwnerId } from './people.js';

// Someone who has finished this many tasks knows the app, and never sees the list.
export const KNOWS_IT = 25;
const hiddenKey = (uid) => `first_steps_hidden:${Number(uid)}`;
export const hideFirstSteps = (db, uid) => setMeta(db, hiddenKey(uid), new Date().toISOString());

export function setupFirstSteps(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_owner_status ON tasks(owner_id, status);
    CREATE INDEX IF NOT EXISTS asks_user ON asks(user_id);
    CREATE INDEX IF NOT EXISTS files_uploader ON files(uploaded_by);`);
}

// needsCode: they approve things here and have no second sign-in step yet (null: they don't approve).
export function firstSteps(db, uid, { needsCode = null, repeatsOn = false } = {}) {
  if (uid == null || getMeta(db, hiddenKey(uid))) return null;
  const n = (sql) => db.prepare(sql).get(uid).n;
  // A task with no lead of its own is the account owner's.
  const mine = n("SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks WHERE owner_id = ? AND status = 'done' LIMIT 25)");
  const finished = mine + (accountOwnerId(db) === Number(uid) ? db.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM tasks WHERE owner_id IS NULL AND status = 'done' LIMIT 25)").get().n : 0);
  if (finished >= KNOWS_IT) return null;
  const steps = [
    { key: 'ask', done: n("SELECT COUNT(*) AS n FROM (SELECT 1 FROM asks WHERE user_id = ? LIMIT 1)") > 0 },
    { key: 'file', done: n("SELECT COUNT(*) AS n FROM (SELECT 1 FROM files WHERE uploaded_by = ? AND task_id IS NOT NULL LIMIT 1)") > 0 },
    { key: 'approve', done: finished > 0 },
    ...(needsCode == null ? [] : [{ key: 'code', done: !needsCode }]),
    ...(repeatsOn ? [{ key: 'repeat', done: n('SELECT COUNT(*) AS n FROM (SELECT 1 FROM repeats WHERE user_id = ? LIMIT 1)') > 0 }] : []),
  ];
  return steps.every((s) => s.done) ? null : steps;
}
