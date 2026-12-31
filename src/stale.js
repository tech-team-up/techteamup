import { isHidden } from './testview.js';
import { appClock, zoned } from './clock.js';
import { jobsAhead, lastOneOff } from './repeats.js';
import { wordsOnWay } from './voicesend.js';
// One in-app review mechanism, formerly the quiet-Working stale check.
// Eligibility uses an independent review clock: touching a summary or running a watcher is
// not evidence that work remains. Never interrupt a live task turn or an owner's queued message.
const HOUR = 3600_000;
// Retained four-hour normal review interval. Earlier live history: longest inter-run pause
// 3h08m, longest run 71m. Active turns still defer; this is not a timeout on real work.
export const STALE_HOURS = 4;
export const STALE_MS = STALE_HOURS * HOUR;
// A missing summary warrants an earlier check; one hour is an explicit policy choice, not
// an inferred failure threshold. It catches the empty-summary case before the four-hour audit.
export const NO_SUMMARY_MS = HOUR;
// A task marked Working that has never had a run and has no worker is not being worked on by
// anyone (e.g. filed with start=false from another task's session). It gets its first turn after a
// short grace period, so a summary alone can't hide it until the four-hour audit.
export const NEVER_STARTED_MS = 15 * 60_000;
// Daily cadence for re-checking an unanswered question after its first 12-hour review.
export const IDLE_MS = 24 * HOUR;
// Waiting tasks: the app reviews each at its own check_at (the task's session scheduled it from the
// actual dependency). The daily independent audit of every Waiting task is the 'Waiting tasks
// review' routine, which runs in a fresh session (a task's own session re-confirmed its own earlier
// summary: in-task reviews tend to keep every Waiting task Waiting, often in under 20 seconds) and updates each task it checks. This fallback fires only if nothing has moved a
// Waiting task for two days, i.e. that routine missed a run and a day's margin has passed.
export const WAITING_FALLBACK_MS = 48 * HOUR;
// First stale-question check after half a day, then daily. Live answered decisions took <=26m,
// but that small sample does not establish a deadline: 12h is deliberately a quiet audit, never
// a reminder, and unanswered questions remain open unless live evidence changes them.
export const UNANSWERED_MS = 12 * HOUR;
// Retained 15-minute sweep: at most a quarter-hour selection delay when capacity is available.
export const CHECK_MS = 15 * 60_000;
// Reviews going at once. Hermes caps runs at once across every task (gateway.api_server.max_concurrent_runs, default 10), so two leaves
// eight for real work; the rest wait for the next sweep (or the next review ending), most overdue first.
export const MAX_REVIEWS = 2;
// 'stale': check-in runs from before the review covered every open task.
export const REVIEW_KINDS = ['review', 'stale'];
export const isReview = (kind) => REVIEW_KINDS.includes(kind);
const KINDS_SQL = REVIEW_KINDS.map((k) => `'${k}'`).join(', ');

// The task's only attached work is a scheduled job that is on (waiting for its next run), with no
// other worker running: our own job carrying the asked-for work.
// The soonest dated run of a scheduled job carrying the task (ms): ahead, or gone by within the last
// day (that run is what wakes the task), else 0.
// Only a one-off job counts: 'once at/in ...', or a cron line for set days of one month. A
// recurring routine's next run is always just ahead, so counting it would mean the task is never
// reviewed again, and a Working task carried only by a routine is the one a review should send for
// review naming the routine.
export const isDatedSchedule = (s) => /^\s*once\b/i.test(String(s || '')) || /^\s*\S+\s+\S+\s+\d+(,\d+)*\s+\d+\s+\*\s*$/.test(String(s || ''));
// What carries a task between its turns: scheduled jobs attached to it, and jobs on TechTeamUp's own
// timetable (repeats.js), alike: { next, last (ms, NaN when unknown), dated }.
const carriedJobs = (db, taskId, now) => [
  ...attachedJobs(db, taskId).map((r) => ({ next: Date.parse(r.next_run_at || ''), last: Date.parse(r.last_run_at || ''), dated: isDatedSchedule(r.schedule) })),
  ...jobsAhead(db, taskId, now).map((j) => ({ next: j.next, last: j.last, dated: j.once })),
];
const attachedJobs = (db, taskId) => db.prepare(`SELECT tt.next_run_at, tt.schedule, tt.last_run_at FROM workers w JOIN task_types tt ON tt.cron_job_id = w.source_id
    WHERE w.task_id = ? AND w.kind = 'cron_job' AND w.status = 'scheduled' AND COALESCE(tt.enabled, 1) = 1 AND COALESCE(tt.last_status, '') != 'removed'`).all(taskId);
export function nextCarriedRun(db, taskId, now = Date.now()) {
  const rows = carriedJobs(db, taskId, now);
  // Any recurring routine also carrying it: not a dated wait (see carriedDueAt).
  if (!rows.length || rows.some((r) => !r.dated)) return 0;
  const ahead = rows.map((r) => r.next).filter((x) => Number.isFinite(x) && x > now - IDLE_MS);
  return ahead.length ? Math.min(...ahead) : 0;
}

// Carried by a recurring routine (e.g. a standing approvals task its weekly routine fills):
// between runs nothing can move, and a run that changes anything wakes the task itself. So the
// independent check comes a day after the routine has run since the last check, and at least weekly
// if it never runs (a routine that is on but silently not running).
export const CARRIED_FALLBACK_MS = 7 * 24 * HOUR;
export function ranSince(db, taskId, since, now = Date.now()) {
  return carriedJobs(db, taskId, now).some((r) => !r.dated && r.last > since);
}

export function carriedBySchedule(db, taskId, now = Date.now()) {
  if (db.prepare("SELECT 1 FROM workers WHERE task_id = ? AND status = 'running' AND kind != 'cron_job'").get(taskId)) return false;
  // A send for review the app refused mid-run is finished work, not the job carrying it.
  if (db.prepare('SELECT 1 FROM workers WHERE task_id = ? AND review_held_at IS NOT NULL').get(taskId)) return false;
  if (jobsAhead(db, taskId, now).length) return true;
  return !!db.prepare(`SELECT 1 FROM workers w JOIN task_types tt ON tt.cron_job_id = w.source_id
    WHERE w.task_id = ? AND w.kind = 'cron_job' AND w.status IN ('scheduled', 'running') AND COALESCE(tt.enabled, 1) = 1 AND COALESCE(tt.last_status, '') != 'removed'`).get(taskId);
}

// Parked on our own schedule: a Working task with nothing going now (no turn, queued
// message, slot wait or running worker, and no run of its scheduled checks under way) whose only
// remaining activity is one or more of our own scheduled jobs, attached to it or on TechTeamUp's own
// timetable. Nothing can move until
// the soonest of those runs, and that run wakes the task, so it is not being worked on: the lists show
// it under Upcoming at that time, not under Working. Otherwise tasks a week old sit in the
// Working list while each only waits for a dated job (a link going live, a switch on a set day).
// Returns { next (ms), title (the soonest job's worker title), dated: [cron job ids that are dated
// one-offs] } or null; soonest on TechTeamUp's own timetable: { next, line, why (what fixes
// a one-off's date), repeat (its id), dated }. The task's own status stays Working: agents' rules are unchanged.
export function parkedOn(db, taskId, nowMs = Date.now()) {
  if (goingOn(db, taskId).length || !carriedBySchedule(db, taskId, nowMs)) return null;
  const jobs = jobsAhead(db, taskId, nowMs);
  if (jobs.some((j) => j.due)) return null; // about to start
  const open = db.prepare(`SELECT c.started_at, c.last_active FROM cron_runs c JOIN workers w ON w.kind = 'cron_job' AND w.source_id = c.cron_job_id
    WHERE w.task_id = ? AND c.ended_at IS NULL`).all(taskId);
  // A run of an attached check that is still alive (active in the last half hour) is work going on.
  if (open.some((r) => (Number(r.last_active || r.started_at) || 0) * 1000 > nowMs - 30 * 60_000)) return null;
  const rows = db.prepare(`SELECT w.source_id, w.title, tt.next_run_at, tt.schedule FROM workers w JOIN task_types tt ON tt.cron_job_id = w.source_id
    WHERE w.task_id = ? AND w.kind = 'cron_job' AND w.status = 'scheduled' AND COALESCE(tt.enabled, 1) = 1 AND COALESCE(tt.last_status, '') != 'removed'`).all(taskId)
    .map((r) => ({ ...r, next: Date.parse(r.next_run_at || '') }))
    .filter((r) => Number.isFinite(r.next));
  const dated = rows.filter((r) => isDatedSchedule(r.schedule)).map((r) => r.source_id);
  const soonest = rows.length ? rows.reduce((a, b) => (b.next < a.next ? b : a)) : null;
  if (jobs.length && !(soonest?.next < jobs[0].next)) return { next: jobs[0].next, line: jobs[0].line, ...(jobs[0].why ? { why: jobs[0].why } : {}), repeat: jobs[0].id, dated };
  return soonest && { next: soonest.next, title: soonest.title, dated };
}

// The newest thing that happened on the task, in ms (attached scheduled-check runs included).
export function lastActivity(db, taskId) {
  return db.prepare(`SELECT MAX(COALESCE(x, 0)) AS t FROM (
      SELECT updated_at AS x FROM tasks WHERE id = @id
      UNION ALL SELECT MAX(COALESCE(ended_at, created_at)) FROM task_runs WHERE task_id = @id
      UNION ALL SELECT MAX(COALESCE(ended_at, started_at)) FROM workers WHERE task_id = @id
      UNION ALL SELECT MAX(created_at) FROM queued WHERE task_id = @id
      UNION ALL SELECT MAX(COALESCE(c.last_active, c.started_at)) * 1000 FROM cron_runs c
        JOIN workers w ON w.kind = 'cron_job' AND w.source_id = c.cron_job_id WHERE w.task_id = @id)`).get({ id: taskId }).t || 0;
}

// When the task itself last moved: a status/summary update or a run in its own session.
export function lastMoved(db, taskId) {
  return db.prepare(`SELECT MAX(COALESCE(x, 0)) AS t FROM (
      SELECT updated_at AS x FROM tasks WHERE id = @id
      UNION ALL SELECT MAX(COALESCE(ended_at, created_at)) FROM task_runs WHERE task_id = @id)`).get({ id: taskId }).t || 0;
}

// The task's newest reviews, back to the last one that counts as a check: { counted (its row, or null),
// unfinished (the newer ones a restart cut or that failed, newest first) }. One of those checked nothing,
// so no clock runs from it, unless the turn that carried it on (tasks.js nextAfterRun) finished. One
// stopped on purpose is over, and counts.
function reviewsOf(db, taskId) {
  // One at a time: the newest nearly always counts.
  const nth = db.prepare(`SELECT rowid AS n, status, error, created_at, ended_at, outcome FROM task_runs INDEXED BY task_runs_kind WHERE task_id = ? AND kind IN (${KINDS_SQL}) ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?`);
  const unfinished = [];
  while (unfinished.length < 50) {
    const r = nth.get(taskId, unfinished.length);
    if (!r) break;
    if (!['failed', 'interrupted'].includes(r.status) || carriedToEnd(db, taskId, r)) return { counted: r, unfinished };
    unfinished.push(r);
  }
  return { counted: null, unfinished };
}

// Whether the carry-on that followed the review straight on finished (through any that were cut too).
function carriedToEnd(db, taskId, review) {
  const after = db.prepare('SELECT kind, status FROM task_runs WHERE task_id = @id AND (created_at > @at OR (created_at = @at AND rowid > @n)) ORDER BY created_at, rowid LIMIT 20').all({ id: taskId, at: review.created_at, n: review.n });
  for (const r of after) {
    if (r.kind !== 'continue') return false;
    if (r.status === 'completed') return true;
  }
  return false;
}

// The last review that counts as a check, with the status it left (null: never reviewed).
export function lastReview(db, taskId) {
  const { counted: r } = reviewsOf(db, taskId);
  return r && { created_at: r.created_at, ended_at: r.ended_at, outcome: r.outcome };
}

// The review the next one makes up for: the newest, when it was cut off or failed (null: it wasn't).
export const unfinishedReview = (db, taskId) => reviewsOf(db, taskId).unfinished[0] || null;

// When a review may try again after ones in a row that did not finish: a quarter of an hour after the
// first, twice as long after each more, never longer than the normal four hours. 0: nothing to wait for.
function reviewAgainAt(db, taskId) {
  const { unfinished } = reviewsOf(db, taskId);
  return unfinished.length ? (unfinished[0].ended_at || unfinished[0].created_at) + Math.min(STALE_MS, CHECK_MS * 2 ** (unfinished.length - 1)) : 0;
}

// What is still going on for the task, in plain words (empty: nothing).
export function goingOn(db, taskId) {
  const going = [];
  if (db.prepare("SELECT 1 FROM task_runs WHERE task_id = ? AND status = 'running'").get(taskId)) going.push('a run');
  if (db.prepare('SELECT 1 FROM queued WHERE task_id = ?').get(taskId)) going.push('a queued message');
  if (wordsOnWay(db, taskId)) going.push('a voice note being typed up');
  if (db.prepare('SELECT 1 FROM tasks WHERE id = ? AND slot_wait_since IS NOT NULL').get(taskId)) going.push('a turn waiting for a free run slot');
  const w = db.prepare("SELECT COUNT(*) n FROM workers WHERE task_id = ? AND status = 'running'").get(taskId).n;
  if (w) going.push(`${w} worker${w === 1 ? '' : 's'}`);
  return going;
}

const UK = zoned({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, 'en-GB');
const ukTime = (ms) => UK.format(new Date(ms)).replace(',', '');

// Why the task is due a review now (null: it isn't). why is one plain clause with no refs, shown
// on the timeline; at = when it became due (most overdue goes first).
export function dueReason(db, task, { now = Date.now() } = {}) {
  const due = reasonNow(db, task, now);
  // A passed give-up date never waits: it is the owner's by then, whatever became of our own reviews.
  return due && due.code !== 'give_up' && now < reviewAgainAt(db, task.id) ? null : due;
}

function reasonNow(db, task, now) {
  if (!task || task.status === 'done' || task.status === 'chat') return null;
  // A test task is hidden from the owner: nobody ever approves or answers it, so it would be due for
  // ever, and it does no work of its own (tasks.js startRun).
  if (isHidden(task)) return null;
  // Still being filed from the Ask box: its intake has it (ask.js), so there is no work to review yet.
  if (task.sorting) return null;
  // Worked by a person: reviews are agent turns, and a person's task has none.
  if (String(task.worker || '').startsWith('user:')) return null;
  // A routine run's task the owner has not written in: the scheduler's record keeps it current (runtasks.js).
  if (task.run_key && !db.prepare('SELECT 1 FROM task_runs WHERE task_id = ? LIMIT 1').get(task.id)) return null;
  // Paused or delayed by the owner: nothing reviews it until it carries on (a delay ending resumes it).
  if (Number(task.paused_at || 0) > 0) return null;
  if (db.prepare("SELECT 1 FROM task_runs WHERE task_id = ? AND status = 'running'").get(task.id)) return null;
  if (db.prepare('SELECT 1 FROM queued WHERE task_id = ?').get(task.id) || wordsOnWay(db, task.id)) return null;
  // A turn waiting in line for a run slot is work going on, not a stalled task.
  if (task.slot_wait_since) return null;
  const reviewed = lastReview(db, task.id)?.created_at || 0;
  if (task.review_requested_at && reviewed < task.review_requested_at && task.status !== 'needs_you' && task.status !== 'review') {
    return { code: 'requested', at: task.review_requested_at, last: task.updated_at, why: 'a one-off review of the open tasks was requested' };
  }
  const baseline = reviewed || task.created_at;
  // A recent edit or a busy watcher is not proof the task still needs doing.
  // Working on our own scheduled job: the job attached to the task carries the work between
  // its runs (it shows as Scheduled), so the independent check is daily rather than every four hours.
  const carried = task.status === 'working' && carriedBySchedule(db, task.id, now);
  const every = carried ? IDLE_MS : STALE_MS;
  // Carried by a job dated ahead (a review that can find nothing new wastes a
  // turn): nothing can move before that run, and the run wakes the task itself, so the independent
  // check is a day after it. A job that never runs leaves its date behind and the daily clock applies.
  const nextRun = carried ? nextCarriedRun(db, task.id, now) : 0;
  const recurring = carried && !nextRun && carriedJobs(db, task.id, now).some((r) => !r.dated);
  // A one-off of its own that has run carried the task until then, so the four hours count from that run.
  const dueAt = recurring
    ? baseline + (ranSince(db, task.id, baseline, now) ? IDLE_MS : CARRIED_FALLBACK_MS)
    : Math.max((carried ? baseline : Math.max(baseline, lastOneOff(db, task.id))) + every, nextRun ? nextRun + IDLE_MS : 0);
  // Filed for later: a job still to come will start it, so having no turn or no summary yet is right.
  const booked = carried && (jobsAhead(db, task.id, now).length > 0 || carriedJobs(db, task.id, now).some((r) => r.next > now));
  if (task.status === 'working' && now >= dueAt) {
    return { code: 'working_review', at: dueAt, last: baseline, why: carried ? 'its Working status, carried by its scheduled job, had not been independently checked for a day' : 'its Working status had not been independently checked for four hours' };
  }
  if (task.status === 'working' && !booked && now - task.created_at >= NEVER_STARTED_MS
    && !db.prepare('SELECT 1 FROM task_runs WHERE task_id = ?').get(task.id)
    && !db.prepare("SELECT 1 FROM workers WHERE task_id = ? AND status = 'running'").get(task.id)) {
    return { code: 'never_started', at: task.created_at + NEVER_STARTED_MS, last: task.updated_at, why: 'it was marked Working but nothing had ever started on it' };
  }
  if (task.status === 'working') {
    if (booked) return null;
    const workers = db.prepare("SELECT COUNT(*) n FROM workers WHERE task_id = ? AND status = 'running'").get(task.id).n;
    if (!workers) {
      const last = lastActivity(db, task.id);
      if (!String(task.summary || '').trim() && now - last >= NO_SUMMARY_MS) {
        return { code: 'no_summary', at: last + NO_SUMMARY_MS, last, why: 'it was marked Working with no summary and nothing had happened on it for over an hour' };
      }
    }
    return null;
  }
  if (task.status === 'waiting') {
    const moved = lastMoved(db, task.id);
    const check = task.check_at || 0;
    // The give-up date goes before the next check: the wait is now the owner's to decide.
    const giveUp = task.give_up_at || 0;
    if (giveUp && giveUp <= now && reviewed < giveUp) {
      return { code: 'give_up', at: giveUp, last: moved, why: `its give-up date (${ukTime(giveUp)} ${appClock.label}) passed while it was still waiting on ${task.waiting_on || 'someone outside'}` };
    }
    if (check && check <= now && reviewed < check) {
      return { code: 'check_at', at: check, last: moved, why: `its check time (${ukTime(check)} ${appClock.label}) had passed` };
    }
    const since = Math.max(moved, baseline, check && check <= now ? check : 0);
    if (now - since >= WAITING_FALLBACK_MS) {
      return { code: 'waiting', at: since + WAITING_FALLBACK_MS, last: moved, why: 'nothing had checked its Waiting status for two days' };
    }
    return null;
  }
  // Ready for review is the owner's to act on, like a question: the same quiet cadence, never more often.
  if (task.status === 'needs_you' || task.status === 'review') {
    if (Number(task.snoozed_until || 0) > now) return null; // the owner snoozed it
    const asked = task.needs_at || task.updated_at;
    const due = Math.max(asked + UNANSWERED_MS, reviewed ? reviewed + IDLE_MS : 0);
    if (now >= due) {
      return task.status === 'review'
        ? { code: 'unreviewed', at: due, last: asked, why: 'it had been ready for review for over 12 hours' }
        : { code: 'unanswered', at: due, last: asked, why: 'its question had had no answer for over 12 hours' };
    }
  }
  return null;
}

// Open tasks due a review, most overdue first.
export function findDue(db, { now = Date.now() } = {}) {
  const out = [];
  for (const t of db.prepare("SELECT * FROM tasks WHERE status != 'done'").all()) {
    const r = dueReason(db, t, { now });
    if (r) out.push({ id: t.id, ref: t.ref, title: t.title, status: t.status, ...r });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function createReview({ db, tasks, log = console, everyMs = CHECK_MS, maxReviews = MAX_REVIEWS }) {
  let timer = null;
  let first = null;
  let soonTimer = null;
  let busy = false;

  async function sweep() {
    if (busy) return [];
    busy = true;
    try {
      // Hold all work: no review starts and no give-up date comes to the owner while it is
      // on, except on a task they let through; the sweep after it ends picks up the rest.
      const dueNow = () => findDue(db).filter((d) => !tasks.onHold?.(d.id));
      const going = db.prepare(`SELECT COUNT(*) n FROM task_runs INDEXED BY task_runs_running WHERE kind IN (${KINDS_SQL}) AND status = 'running'`).get().n;
      const retry = Number(db.prepare("SELECT value FROM meta WHERE key = 'review_retry_at'").get()?.value || 0);
      // Only a passed give-up date, or a first turn, goes ahead while reviews are held back for busy slots.
      if (Date.now() < retry && !dueNow().some((d) => d.code === 'give_up' || d.code === 'never_started')) return [];
      const slots = Math.max(0, maxReviews - going);
      const started = [];
      const due = dueNow();
      // Work filed but never started: its first turn is a normal start that waits in the line,
      // so it needs no free slot and is not one of the reviews going at once. It goes every sweep, ahead
      // of the reviews: behind one that was turned away for busy slots it never got a turn.
      for (const d of due.filter((x) => x.code === 'never_started')) {
        try {
          const r = await tasks.review(d.ref);
          if (r && r !== 'busy') started.push(d);
        } catch (e) {
          log.error(`first turn ${d.ref}: ${e.message}`);
        }
      }
      const firsts = started.length;
      // A passed give-up date never waits on our own capacity: its review goes first, and
      // when no review can start (two going, or every run slot busy) the app puts it to the owner
      // itself, saying the fresh check could not run.
      for (const d of due.filter((x) => x.code === 'give_up')) {
        let r = null;
        try {
          r = started.length - firsts < slots && Date.now() >= retry ? await tasks.review(d.ref) : 'busy';
        } catch (e) {
          log.error(`review ${d.ref}: ${e.message}`);
          r = 'busy';
        }
        if (r && r !== 'busy') started.push(d);
        else if (r === 'busy') await tasks.giveUp?.(d.ref, { reviewed: false });
      }
      for (const d of due.filter((x) => x.code !== 'give_up' && x.code !== 'never_started')) {
        if (Date.now() < retry || started.length - firsts >= slots) break;
        try {
          const r = await tasks.review(d.ref);
          if (r === 'busy') {
            db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES ('review_retry_at',?)").run(String(Date.now() + everyMs));
            break;
          } // Hermes at its limit: the rest wait for the next sweep
          if (r) started.push(d);
        } catch (e) {
          log.error(`review ${d.ref}: ${e.message}`);
        }
      }
      if (started.length) log.log(`review: ${started.map((d) => `${d.ref} (${d.code})`).join(', ')}`);
      return started;
    } finally {
      busy = false;
    }
  }

  const run = () => sweep().catch((e) => log.error(`review: ${e.message}`));
  return {
    sweep,
    // A run ended: a review slot may be free, so the backlog keeps moving without waiting 15 minutes.
    soon(delayMs = 10_000) {
      if (!timer || soonTimer) return;
      soonTimer = setTimeout(() => {
        soonTimer = null;
        run();
      }, delayMs);
    },
    // The first look waits a minute so runs and workers are re-read after a restart.
    start(delayMs = 60_000) {
      first = setTimeout(run, delayMs);
      timer = setInterval(run, everyMs);
    },
    stop() {
      clearTimeout(first);
      clearTimeout(soonTimer);
      clearInterval(timer);
      timer = null;
    },
  };
}
