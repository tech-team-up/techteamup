// When a scheduled job counts as removed. The agent's job list is one file, and for a few minutes it can be
// short: being rewritten, put back from a copy, or emptied by mistake. Every job missing from such a list
// used to be marked removed at once, which ended its check and told its task the check had finished, for
// dozens of tasks together. So a job is removed only once it has stayed missing, and many going at once
// need far longer: nobody waits on a removed job, while a task told its check is over acts on it.
export const GONE_READS = 3; // reads in a row without it, and
export const GONE_MS = 2 * 60_000; // this long since the first of them
export const MANY_GONE_MS = 60 * 60_000; // many at once: long enough for a list to be put back
const MANY = 10; // this many missing together,
const SHARE = 5; // or a fifth of the jobs (never a single one), is a broken list until it has lasted

// A one-off: a 'once' job, or a job given a single run (a dated check on a cron line).
export const isOnce = (tt) => /^once/i.test(String(tt?.schedule || '')) || tt?.job_repeat_times === 1;

export function migrateJobGone(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(task_types)').all().map((c) => c.name));
  // When the job was first missing from the list, while that is being waited out (ms).
  if (!cols.has('job_missing_since')) db.exec('ALTER TABLE task_types ADD COLUMN job_missing_since INTEGER');
  // The run a removed job still had ahead of it.
  if (!cols.has('job_unrun_at')) db.exec('ALTER TABLE task_types ADD COLUMN job_unrun_at TEXT');
}

export function createJobGone({ db, log = console, now = Date.now }) {
  const reads = new Map(); // job id -> reads in a row without it
  const broken = new Set(); // agents whose list is short of many jobs now
  const soon = new Set(); // agents with a job or a few to be settled within minutes
  const back = db.prepare('UPDATE task_types SET job_missing_since = NULL, job_unrun_at = NULL WHERE id = ?');
  const first = db.prepare('UPDATE task_types SET job_missing_since = ? WHERE id = ?');
  const gone = db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL, job_missing_since = NULL, job_unrun_at = ? WHERE id = ?");
  const ranOnce = db.prepare('SELECT 1 FROM cron_runs WHERE cron_job_id = ? AND ended_at IS NOT NULL LIMIT 1');
  const rowsOf = (agent) => {
    const cols = 'SELECT id, cron_job_id, schedule, job_repeat_times, next_run_at, last_status, job_missing_since, job_unrun_at FROM task_types WHERE';
    return agent ? db.prepare(`${cols} cron_job_id LIKE ?`).all(`${agent}:%`) : db.prepare(`${cols} cron_job_id IS NOT NULL AND cron_job_id NOT LIKE '%:%'`).all();
  };

  // One full read of an agent's list ('' = the main agent), once its rows are up to date: listed holds the ids on it.
  function read(listed, changed, agent = '') {
    const at = now();
    const known = [];
    for (const t of rowsOf(agent)) {
      if (listed.has(t.cron_job_id)) {
        reads.delete(t.cron_job_id);
        if (t.job_missing_since != null || t.job_unrun_at != null) back.run(t.id);
        known.push(t);
      } else if (t.last_status !== 'removed') known.push(t);
    }
    const missing = known.filter((t) => !listed.has(t.cron_job_id));
    const many = missing.length > 1 && (missing.length >= MANY || missing.length * SHARE >= known.length);
    if (many && !broken.has(agent)) {
      broken.add(agent);
      log.error(`scheduled jobs: ${missing.length} of ${known.length} are missing from the ${agent ? `${agent} ` : ''}agent's job list at once. They are kept as they were, because a list like that is usually broken, and count as removed only if they are still missing in an hour.`);
    } else if (!many && broken.delete(agent)) log.log(`scheduled jobs: the ${agent ? `${agent} ` : ''}agent's job list is whole again`);
    soon.delete(agent);
    for (const t of missing) {
      const n = (reads.get(t.cron_job_id) || 0) + 1;
      const since = t.job_missing_since ?? at;
      const next = Date.parse(t.next_run_at || '');
      const ahead = next > at;
      // A one-off that has had its run leaves the list by itself: its task hears at once.
      const over = !many && isOnce(t) && !ahead && !!ranOnce.get(t.cron_job_id);
      if (over || (n >= GONE_READS && at - since >= (many ? MANY_GONE_MS : GONE_MS))) {
        gone.run(ahead ? t.next_run_at : null, t.id);
        reads.delete(t.cron_job_id);
        changed.add(t.cron_job_id);
      } else {
        reads.set(t.cron_job_id, n);
        if (!many) soon.add(agent);
        if (t.job_missing_since == null) first.run(since, t.id);
      }
    }
  }
  // Worth another read soon. A broken list isn't: the ordinary full reads wait that out.
  return { read, waiting: () => soon.size > 0 };
}
