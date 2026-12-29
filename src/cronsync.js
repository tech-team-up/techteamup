import { fileType } from './projects.js';
import { addTags, brandTag, defaultBrand, getMeta, setMeta } from './db.js';
import { isSilent, transcriptFiles } from './timeline.js';
import { isUnreachable } from './agents/shared.js';

const DAY = 86400;
const FIRST_IMPORT_DAYS = 14;
// The job list is read in full at least this often, so anything newer may not have been read in yet.
export const FULL_SYNC_MS = 5 * 60_000;
// The quick check reads the job list and the newest few cron sessions.
const QUICK_SESSIONS = 10;
// A sync usually needs only the runs of the last few minutes, so it reads small pages and stops at the
// first one whose tail is older than the last sync (several rows, so one odd row never ends it early).
const RUNS_PAGE = 50;
const OLD_TAIL = 5;

// What the app keeps of each scheduled job of the agent, read again at every sync.
// job_state (scheduled, paused, completed), job_repeat_times (1 = a one-off on a cron line) and
// job_timezone (the clock its schedule keeps) are read by the process maps (processes.js). job_model is
// the model the job itself is set to, if any (strong.js).
const JOB_COLS = ['job_name', 'schedule', 'enabled', 'last_run_at', 'last_status', 'last_error', 'next_run_at', 'job_state', 'job_repeat_times', 'job_timezone', 'job_paused_reason', 'job_model'];
const jobFields = (j) => [j.name ?? null, j.schedule_display || j.schedule?.display || null, j.enabled ? 1 : 0, j.last_run_at ?? null, j.last_status ?? null, j.last_error ?? null, j.next_run_at ?? null, j.state ?? null, Number.isInteger(j.repeat?.times) ? j.repeat.times : null, j.timezone || null, j.paused_reason || null, j.model || null];
function updateJob(db, j) {
  db.prepare(`UPDATE task_types SET ${JOB_COLS.map((c) => `${c} = ?`).join(', ')} WHERE cron_job_id = ?`).run(...jobFields(j), j.id);
}

// A scheduled job becomes a routine: named after the job (or the name given), with the default
// workspace's tag (defaultBrand) and in its Other until the assistant tags and files it. The cron
// sync does this for every new job; task_type_set does it at once for a job made moments ago,
// so tagging it straight after creating it never waits for the next sync.
export function addJob(db, j, name = null) {
  const id = db.prepare('INSERT INTO task_types (name, cron_job_id) VALUES (?, ?)').run(name || j.name || j.id, j.id).lastInsertRowid;
  const b = defaultBrand(db);
  if (b) addTags(db, 'type', id, [brandTag(db, b.id)]);
  fileType(db, id);
  updateJob(db, j);
  return id;
}

// A cron session with no end that has been idle for hours is not running any more.
export function cronRunState(run, nowSec = Date.now() / 1000) {
  if (run.ended_at == null && nowSec - (run.last_active || run.started_at) < 3 * 3600) return 'running';
  if (run.checked && isSilent(run.final_text)) return 'quiet';
  return 'done';
}

// What the quick check compares between looks: anything that moves when a job is
// edited, starts, finishes or fails, and when one of its runs adds a message or ends.
export function quickSignature(jobs, sessions = []) {
  const j = jobs.map((x) => [x.id, x.name, x.enabled, x.state, x.schedule_display || x.schedule?.display, x.last_run_at, x.last_status, x.next_run_at, x.latest_execution?.id, x.latest_execution?.status]);
  const s = sessions.map((x) => [x.id, x.ended_at, x.last_active, x.message_count]);
  return JSON.stringify([j.sort((a, b) => String(a[0]).localeCompare(String(b[0]))), s]);
}

// onChange(jobIds) is called after a sync that added or changed anything, with the
// cron job ids of the routines affected, so open pages can refresh.
export function createCronSync({ db, adapter, log = console, onChange = () => {} }) {
  // Each scheduled job is a routine. New jobs get the default workspace's tag until the
  // assistant tags them with task_type_set.
  async function syncJobs(changed = new Set()) {
    const jobs = await adapter.jobs();
    const old = db.prepare(`SELECT id, ${JOB_COLS.join(', ')} FROM task_types WHERE cron_job_id = ?`);
    let added = 0;
    db.transaction(() => {
      for (const j of jobs) {
        const before = old.get(j.id);
        if (!before) {
          addJob(db, j);
          added++;
          changed.add(j.id);
          continue;
        }
        const next = jobFields(j);
        if (JOB_COLS.every((c, i) => (before[c] ?? null) === next[i])) continue;
        updateJob(db, j);
        changed.add(j.id);
      }
      // A job the agent no longer lists has been removed: it stops counting as running. Other
      // agents' jobs (agent:id, runs.js) are not in the main agent's list and are kept current there.
      const listed = new Set(jobs.map((j) => j.id));
      for (const t of db.prepare("SELECT id, cron_job_id FROM task_types WHERE cron_job_id IS NOT NULL AND cron_job_id NOT LIKE '%:%' AND NOT (enabled = 0 AND last_status IS 'removed' AND next_run_at IS NULL)").all()) {
        if (listed.has(t.cron_job_id)) continue;
        db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL WHERE id = ?").run(t.id);
        changed.add(t.cron_job_id);
      }
    })();
    return { jobs: jobs.length, added };
  }

  // Sessions come newest-activity first; read until a page ends in runs older than the cursor.
  // Only for an agent with the jobRuns capability; without it routines show their schedule alone.
  async function syncRuns(changed = new Set()) {
    if (!adapter.jobRuns) return { seen: 0 };
    const nowSec = Date.now() / 1000;
    const cursor = Number(getMeta(db, 'cron_cursor')) || nowSec - FIRST_IMPORT_DAYS * DAY;
    const since = cursor - 600;
    const known = new Set(db.prepare('SELECT cron_job_id FROM task_types WHERE cron_job_id IS NOT NULL').all().map((r) => r.cron_job_id));
    const old = db.prepare('SELECT ended_at, last_active, title, message_count FROM cron_runs WHERE session_id = ?');
    const up = db.prepare(`INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, last_active, title, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET ended_at = excluded.ended_at, last_active = excluded.last_active, title = excluded.title,
        message_count = excluded.message_count, checked = CASE WHEN cron_runs.message_count = excluded.message_count AND cron_runs.ended_at IS NOT NULL THEN cron_runs.checked ELSE 0 END`);
    let maxActive = cursor;
    let seen = 0;
    for (let offset = 0; offset < 20000; offset += RUNS_PAGE) {
      const page = await adapter.jobRuns(RUNS_PAGE, offset);
      db.transaction(() => {
        for (const s of page.data) {
          const active = s.last_active || s.started_at;
          if (active < since) continue;
          maxActive = Math.max(maxActive, active);
          const jobId = s.job_id || null;
          if (!jobId || !known.has(jobId)) continue;
          const b = old.get(s.id);
          const next = { ended_at: s.ended_at ?? null, last_active: s.last_active ?? null, title: s.title ?? null, message_count: s.message_count ?? null };
          if (b && Object.keys(next).every((k) => (b[k] ?? null) === next[k])) continue;
          up.run(s.id, jobId, s.started_at, next.ended_at, next.last_active, next.title, next.message_count);
          changed.add(jobId);
          seen++;
        }
      })();
      // Pinned sessions are added after the page whatever their age, so they say nothing about where it ends.
      const tail = page.data.filter((s) => !s.pinned).slice(-OLD_TAIL);
      if (!page.has_more || tail.every((s) => (s.last_active || s.started_at) < since)) break;
    }
    setMeta(db, 'cron_cursor', maxActive);
    return { seen };
  }

  // A run whose final assistant message is [SILENT] produced nothing for the owner.
  async function checkFinals(limit = 1000, changed = new Set()) {
    const rows = db.prepare('SELECT session_id, cron_job_id FROM cron_runs WHERE checked = 0 AND ended_at IS NOT NULL ORDER BY started_at DESC LIMIT ?').all(limit);
    const set = db.prepare('UPDATE cron_runs SET final_text = ?, checked = 1 WHERE session_id = ?');
    let i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        try {
          const m = await adapter.lastMessage(r.session_id);
          set.run(m && m.role === 'assistant' ? String(m.content || '').slice(0, 1000) : '', r.session_id);
          changed.add(r.cron_job_id);
        } catch (e) {
          if (e.status === 404) set.run('', r.session_id);
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return rows.length;
  }

  // Files each finished run made or used (images, videos, documents), from stored history.
  async function scanFiles(limit = 150, changed = new Set()) {
    const rows = db.prepare('SELECT session_id, cron_job_id FROM cron_runs WHERE checked = 1 AND files_json IS NULL ORDER BY started_at DESC LIMIT ?').all(limit);
    const set = db.prepare('UPDATE cron_runs SET files_json = ? WHERE session_id = ?');
    let i = 0;
    const worker = async () => {
      while (i < rows.length) {
        const r = rows[i++];
        try {
          const found = transcriptFiles(await adapter.messages(r.session_id)).filter((f) => f.type !== 'upload' && !f.looked).slice(0, 24);
          set.run(JSON.stringify(found.map((f) => ({ ...f, ts: undefined }))), r.session_id);
          if (found.length) changed.add(r.cron_job_id);
        } catch (e) {
          if (e.status === 404) set.run('[]', r.session_id);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return rows.length;
  }

  let running = false;
  let again = false;
  async function syncAll() {
    // A sync asked for while one is going runs straight after it, so no change is missed.
    if (running) {
      again = true;
      return;
    }
    running = true;
    const changed = new Set();
    try {
      const j = await syncJobs(changed);
      const r = await syncRuns(changed);
      const c = await checkFinals(1000, changed);
      await scanFiles(150, changed);
      if (j.added || r.seen || changed.size) log.log(`cron sync: ${j.jobs} jobs (${j.added} new), ${r.seen} runs updated, ${c} checked, ${changed.size} routines changed`);
    } catch (e) {
      // Hermes down or restarting: the client reports the outage once.
      if (!isUnreachable(e)) log.error(`cron sync failed: ${e.message}`);
    } finally {
      running = false;
      if (changed.size) {
        try {
          onChange([...changed]);
        } catch (e) {
          log.error(`cron sync change: ${e.message}`);
        }
      }
    }
    if (again) {
      again = false;
      await syncAll();
    }
  }

  // A cheap look at the job list and the newest cron sessions; a full sync only when
  // something moved since the last look.
  let lastSig = null;
  async function quickCheck() {
    try {
      const [jobs, recent] = await Promise.all([adapter.jobs(), adapter.jobRuns ? adapter.jobRuns(QUICK_SESSIONS, 0) : null]);
      const sig = quickSignature(jobs, recent?.data || []);
      if (sig === lastSig) return false;
      const first = lastSig == null;
      lastSig = sig;
      if (first) return false;
      await syncAll();
      return true;
    } catch (e) {
      if (!isUnreachable(e)) log.error(`cron quick check failed: ${e.message}`);
      return false;
    }
  }

  // A full sync at start and every fullMs as a safety net; the quick check every quickMs.
  const timers = [];
  function start({ quickMs = 30_000, fullMs = FULL_SYNC_MS } = {}) {
    syncAll().then(() => quickCheck());
    timers.push(setInterval(() => quickCheck(), quickMs), setInterval(() => syncAll(), fullMs));
  }
  function stop() {
    timers.splice(0).forEach(clearInterval);
  }

  return { syncJobs, syncRuns, checkFinals, scanFiles, syncAll, quickCheck, start, stop };
}
