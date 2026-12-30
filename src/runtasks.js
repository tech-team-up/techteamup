// Routine runs as tasks: every run of a routine that woke the agent (or ran its script,
// or failed) is a task of its own, so it shows in Tasks like any other work: Working while it
// runs, Done when it ends, with what it reported. It opens as a task (its steps, what it used, and a
// message box: a message from the owner carries the run on in its own session, forked from the
// run's). Quick checks that found nothing new woke nobody: they are counted on the routine page,
// not made into tasks.
//
// A run task is an ordinary row in tasks with run_key set (one per run: s:<session> or, for a
// script run with no session, o:<job>:<at>). Its ref is RUN-<n>, so runs never use up a brand's
// task numbers. Until the owner writes in it, the app keeps it current from the scheduler's record;
// after that it is the owner's task like any other.

import { defaultBrand, getMeta, setMeta } from './db.js';
import { otherProject } from './projects.js';
import { isSelfAgent, selfAgent } from './self.js';
import { appClock, zoned } from './clock.js';
import { refPattern } from './refs.js';

const DAY = 86400;
// How far back runs become tasks on the first sync (the scheduler's outcome record covers about this).
export const RUN_TASK_DAYS = 7;
// A run still going this long with no messages has woken the agent (a quick check takes seconds).
const WOKE_AFTER_SEC = 90;
// A run the scheduler shows as ended but whose outcome never came: closed after this.
const NO_OUTCOME_SEC = 15 * 60;

export function setupRunTasks(db) {
  const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('tasks')").all().map((c) => c.name));
  for (const [c, type] of [['run_key', 'TEXT'], ['run_session', 'TEXT'], ['run_agent', 'TEXT'], ['run_kind', 'TEXT'], ['run_trigger', 'TEXT'], ['run_carried_at', 'INTEGER']]) {
    if (!cols.has(c)) db.exec(`ALTER TABLE tasks ADD COLUMN ${c} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_run_key ON tasks(run_key) WHERE run_key IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS tasks_type ON tasks(task_type_id, created_at)');
  // The restart-cut check reads the recent failed run tasks only, not all of the thousands of run tasks.
  db.exec("CREATE INDEX IF NOT EXISTS tasks_failed_runs ON tasks(updated_at) WHERE run_kind = 'failed' AND run_key IS NOT NULL");
}

// A run task the owner has not written in yet: the app keeps it current, and nothing reviews it.
export const appRun = (db, t) => !!t?.run_key && !db.prepare('SELECT 1 FROM task_runs WHERE task_id = ? LIMIT 1').get(t.id);

const UK_WHEN = zoned({ weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }, 'en-GB');
export const runWhen = (sec) => UK_WHEN.format(new Date(sec * 1000)).replace(',', '');
const UK_CLOCK = zoned({ hour: '2-digit', minute: '2-digit' }, 'en-GB');

const firstLine = (s) => String(s || '').split('\n').map((x) => x.trim()).find((x) => x && x !== '[SILENT]') || '';
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
// Reference-style refs in a routine's name (old naming) read as noise in a title.
const NAME_REF = refPattern((ref) => `\\s*\\(?\\b${ref}\\b\\)?`, 'g');
export const plainName = (s) => String(s || '').replace(NAME_REF(), '').replace(/\s+/g, ' ').trim();

export const RUN_KIND_LABEL = { running: 'Running', quiet: 'Nothing to report', reported: 'Reported', failed: 'Failed', script: 'Script ran', skipped: 'Nothing new', done: 'Finished' };

// The line a run task shows, from what the run did.
export function runSummary(kind, { response = '', error = '', status = '', startedSec = null } = {}) {
  if (kind === 'running') return startedSec ? `Running since ${UK_CLOCK.format(new Date(startedSec * 1000))}` : 'Running';
  if (kind === 'failed') return clip(`Failed: ${firstLine(error) || firstLine(status) || 'the run ended with an error'}`, 300);
  if (kind === 'reported') return clip(firstLine(response) || 'Reported', 300);
  if (kind === 'quiet') return 'Nothing to report';
  if (kind === 'script') return clip(firstLine(response) || 'Its script ran', 300);
  if (kind === 'skipped') return 'Its quick check found nothing new';
  return 'Finished';
}

function nextRunRef(db) {
  const n = Number(getMeta(db, 'run_ref_next')) || 1;
  setMeta(db, 'run_ref_next', n + 1);
  return `RUN-${n}`;
}

// Turns the routines' runs into tasks and keeps the app's own run tasks current. Reads only the
// app's own records (runs, routine_outcomes, cron_runs, written by the syncs); returns how many
// tasks it made or changed.
export function syncRunTasks(db, { nowSec = Date.now() / 1000 } = {}) {
  setupRunTasks(db);
  const since = Number(getMeta(db, 'run_tasks_since')) || nowSec - RUN_TASK_DAYS * DAY;
  if (!getMeta(db, 'run_tasks_since')) setMeta(db, 'run_tasks_since', since);
  // Runs going now or ended without an outcome are looked for in the last RUN_TASK_DAYS only: one
  // older than that became its task long ago (or never will), and reading every run since run tasks
  // began grew every minute.
  const recent = Math.max(since, nowSec - RUN_TASK_DAYS * DAY);
  const routines = new Map(db.prepare("SELECT id, name, cron_job_id, agent FROM task_types WHERE cron_job_id IS NOT NULL").all().map((t) => [t.cron_job_id, t]));
  if (!routines.size) return 0;
  const byKey = db.prepare('SELECT id, status, run_kind, updated_at, seen_at FROM tasks WHERE run_key = ?');
  const brandOf = db.prepare("SELECT tg.brand_id FROM type_tags y JOIN tags tg ON tg.id = y.tag_id WHERE y.type_id = ? AND tg.kind = 'brand' ORDER BY y.pos LIMIT 1");
  const typeTags = db.prepare('SELECT tag_id FROM type_tags WHERE type_id = ? ORDER BY pos');
  const typeProject = db.prepare('SELECT project_id FROM type_projects WHERE type_id = ? LIMIT 1');
  const hasProjects = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'type_projects'").get();
  const ins = db.prepare(`INSERT INTO tasks (ref, brand_id, task_type_id, title, brief, status, summary, result, notify, created_at, updated_at, seen_at,
    run_key, run_session, run_agent, run_kind, run_trigger) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addTag = db.prepare('INSERT OR IGNORE INTO task_tags (task_id, tag_id, pos) VALUES (?, ?, ?)');
  const addProject = db.prepare('INSERT OR IGNORE INTO task_projects (task_id, project_id) VALUES (?, ?)');
  const brandTagOf = db.prepare("SELECT id FROM tags WHERE kind = 'brand' AND brand_id = ?");
  let n = 0;

  const make = (rt, { key, session, agent, kind, startedSec, endSec, response = '', error = '', status = '', trigger = '', beganSec = null }) => {
    const brandId = brandOf.get(rt.id)?.brand_id || defaultBrand(db)?.id;
    if (!brandId) return;
    const ref = nextRunRef(db);
    const name = plainName(rt.name) || rt.name;
    const title = clip(`${name} · ${runWhen(startedSec)}`, 120);
    const brief = [`One run of the routine "${rt.name}"${agent && !isSelfAgent(agent) ? ` (${agent})` : ''}, started ${runWhen(startedSec)} ${appClock.label}.`, trigger ? `What woke it: ${trigger}` : ''].filter(Boolean).join('\n');
    const done = kind !== 'running';
    const at = Math.round((done ? endSec || startedSec : startedSec) * 1000);
    // Something to read (a report or a failure) arrives unread; the rest (and the first backfill) arrive read.
    const backfill = startedSec < nowSec - 2 * 3600;
    const seen = !done || backfill || kind === 'quiet' || kind === 'skipped' ? at : 0;
    const id = ins.run(ref, brandId, rt.id, title, brief, done ? 'done' : 'working', runSummary(kind, { response, error, status, startedSec: beganSec || startedSec }), done && (kind === 'reported' || kind === 'script') ? String(response || '').trim() : kind === 'failed' ? String(error || status || '').trim() : '',
      Math.round(startedSec * 1000), at, seen, key, session, agent || selfAgent.id, kind, trigger || null).lastInsertRowid;
    const tagIds = typeTags.all(rt.id).map((r) => r.tag_id);
    const home = brandTagOf.get(brandId)?.id;
    [home, ...tagIds].filter(Boolean).forEach((tagId, i) => addTag.run(id, tagId, i));
    const p = hasProjects ? typeProject.get(rt.id)?.project_id || otherProject(db, brandId)?.id : null;
    if (p) addProject.run(id, p);
    n++;
  };
  const finish = (task, { kind, endSec, response = '', error = '', status = '', trigger = '' }) => {
    // Only the app's own run tasks: once the owner has written in one, it is theirs.
    if (!appRun(db, task) || (task.status === 'done' && task.run_kind === kind)) return;
    const at = Math.round(endSec * 1000);
    const unread = kind === 'reported' || kind === 'failed' || kind === 'script';
    db.prepare(`UPDATE tasks SET status = 'done', run_kind = ?, summary = ?, result = ?, run_trigger = COALESCE(?, run_trigger), updated_at = ?, seen_at = ? WHERE id = ?`)
      .run(kind, runSummary(kind, { response, error, status }), kind === 'reported' || kind === 'script' ? String(response || '').trim() : kind === 'failed' ? String(error || status || '').trim() : '', trigger || null, Math.max(at, task.updated_at), unread ? task.seen_at || 0 : Math.max(at, task.updated_at), task.id);
    n++;
  };

  // A run closed as finished with no outcome (it had gone quiet) that the scheduler still has running
  // and that is at work again: Working again, until its outcome arrives.
  const reopen = (task, r) => {
    if (task.status !== 'done' || task.run_kind !== 'done' || r.state !== 'running' || !(r.last_active >= nowSec - 600) || !appRun(db, task)) return;
    const at = Math.round(nowSec * 1000);
    db.prepare("UPDATE tasks SET status = 'working', run_kind = 'running', summary = ?, updated_at = ?, seen_at = ? WHERE id = ?").run(runSummary('running', { startedSec: r.began_at || r.started_at }), at, at, task.id);
    db.prepare("UPDATE spells SET kind = 'routine' WHERE task_id = ? AND ended_at IS NULL").run(task.id);
    n++;
  };

  db.transaction(() => {
    // A routine new since the last pass gets its runs since run tasks began, as it always did.
    const jobs = [...routines.keys()].sort();
    const before = JSON.parse(getMeta(db, 'run_tasks_routines') || 'null');
    if (before) {
      const had = new Set(before);
      const again = db.prepare('UPDATE routine_outcomes SET task_synced = NULL WHERE job_key = ?');
      const againRuns = db.prepare('UPDATE runs SET task_checked = NULL WHERE job_id = ?');
      for (const j of jobs) {
        if (had.has(j)) continue;
        again.run(j);
        againRuns.run(j);
      }
    }
    if (JSON.stringify(jobs) !== JSON.stringify(before)) setMeta(db, 'run_tasks_routines', JSON.stringify(jobs));
    // 1. Runs that ended, from the scheduler's own record: woke the agent, ran a script or failed.
    // Only the outcomes not yet turned into their run task (new or rewritten since): every outcome
    // since run tasks began was read every minute, 6,000 and growing, and held the server for
    // 0.2-1.2 s a minute. All due ones are marked done at the end of this pass.
    const outcomes = db.prepare("SELECT * FROM routine_outcomes INDEXED BY routine_outcomes_unsynced WHERE task_synced IS NULL AND at >= ? AND kind != 'skipped' ORDER BY at").all(since);
    // An outcome that names no session (older records, other agents): the routine's run that was
    // going when it was written, if one is on record and not already some other run's task.
    const runAt = db.prepare(`SELECT r.session_id FROM runs r WHERE r.job_id = ? AND r.root_id = r.session_id AND r.started_at <= ? AND r.started_at >= ? - 7200
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.run_key = 's:' || r.session_id) AND NOT EXISTS (SELECT 1 FROM routine_outcomes x WHERE x.session_id = r.session_id) ORDER BY r.started_at DESC LIMIT 1`);
    for (const o of outcomes) {
      const rt = routines.get(o.job_key);
      if (!rt) continue;
      const sid = o.session_id || (o.kind !== 'script' && !byKey.get(`o:${o.job_key}:${o.at}`) ? runAt.get(o.job_key, o.at, o.at)?.session_id : null) || null;
      // Written back, so the record names its run from now on (and the next sync matches it again).
      if (sid && !o.session_id) db.prepare('UPDATE routine_outcomes SET session_id = ? WHERE job_key = ? AND at = ? AND session_id IS NULL').run(sid, o.job_key, o.at);
      o.session_id = sid;
      const key = sid ? `s:${sid}` : `o:${o.job_key}:${o.at}`;
      const run = o.session_id ? db.prepare('SELECT started_at FROM runs WHERE session_id = ?').get(o.session_id) || db.prepare('SELECT started_at FROM cron_runs WHERE session_id = ?').get(o.session_id) : null;
      const startedSec = Math.min(o.at, run?.started_at || o.at);
      const have = byKey.get(key);
      const args = { kind: o.kind, endSec: o.at, response: o.response, error: o.error, status: o.status, trigger: o.trigger };
      if (have) finish({ ...have, run_key: key }, args);
      else make(rt, { key, session: o.session_id || null, agent: o.agent, startedSec, ...args });
    }
    // 2. Runs going now that have woken the agent: Working until their outcome arrives. (A run the
    // scheduler gives no state for is going while it has no end and was active in the last minutes.)
    const going = db.prepare(`SELECT r.session_id, r.agent, r.job_id, r.started_at, r.msgs, r.state, r.last_active, r.began_at FROM runs r
      WHERE r.root_id = r.session_id AND r.job_id IS NOT NULL AND r.started_at >= ?
        AND (r.state = 'running' OR (r.state IS NULL AND r.ended_at IS NULL AND COALESCE(r.last_active, r.started_at) >= ?))`).all(recent, nowSec - 600);
    for (const r of going) {
      const rt = routines.get(r.job_id);
      if (!rt) continue;
      const key = `s:${r.session_id}`;
      const have = byKey.get(key);
      if (have) {
        reopen({ ...have, run_key: key }, r);
        continue;
      }
      // Due but still waiting in line for a slot: nothing said and nothing done yet. It shows In line,
      // and becomes a task when its work begins.
      if (r.msgs === 0 && !r.last_active) continue;
      if (!(r.msgs > 0) && nowSec - r.started_at < WOKE_AFTER_SEC) continue;
      make(rt, { key, session: r.session_id, agent: r.agent, kind: 'running', startedSec: r.started_at, beganSec: r.began_at });
    }
    // 2b. Runs that woke the agent and ended a while ago with no outcome on record (the scheduler's
    // record missed them): a task all the same, from what the run itself left. Only the runs not
    // looked at yet, or changed since (the runs sync clears task_checked): every pass re-read the
    // week's runs and looked each one's outcome up, ~760 pages cold, seconds on a busy disk.
    const DUE = `r.job_id IS NOT NULL AND r.msgs > 0 AND r.task_checked IS NULL AND r.started_at >= ?
        AND (r.ended_at IS NOT NULL OR (r.state IS NOT NULL AND r.state != 'running')) AND COALESCE(r.ended_at, r.last_active, r.started_at) < ?`;
    const ended = db.prepare(`SELECT r.session_id, r.agent, r.job_id, r.started_at, COALESCE(r.ended_at, r.last_active, r.started_at) AS end_at, r.state, c.final_text FROM runs r INDEXED BY runs_routine_unchecked
      LEFT JOIN cron_runs c ON c.session_id = r.session_id
      WHERE r.root_id = r.session_id AND ${DUE}
        AND NOT EXISTS (SELECT 1 FROM routine_outcomes o WHERE o.session_id = r.session_id OR (o.session_id IS NULL AND o.job_key = r.job_id AND o.at >= r.started_at AND o.at <= COALESCE(r.ended_at, r.last_active, r.started_at) + 1800))`).all(recent, nowSec - NO_OUTCOME_SEC);
    for (const r of ended) {
      const rt = routines.get(r.job_id);
      if (!rt || byKey.get(`s:${r.session_id}`)) continue;
      const text = String(r.final_text || '').trim();
      const kind = r.state === 'failed' ? 'failed' : text && text !== '[SILENT]' ? 'reported' : 'quiet';
      make(rt, { key: `s:${r.session_id}`, session: r.session_id, agent: r.agent, kind, startedSec: r.started_at, endSec: r.end_at, response: text, error: kind === 'failed' ? 'The run failed' : '' });
    }
    // Every due run is settled now (its task made, its outcome on record, or a helper's run): looked at.
    db.prepare(`UPDATE runs SET task_checked = 1 WHERE rowid IN (SELECT r.rowid FROM runs r INDEXED BY runs_routine_unchecked WHERE ${DUE})`).run(recent, nowSec - NO_OUTCOME_SEC);
    db.prepare('UPDATE routine_outcomes SET task_synced = 1 WHERE task_synced IS NULL').run();
    // 3. The app's own Working run tasks whose run has ended with no outcome on record: closed.
    for (const t of db.prepare("SELECT t.id, t.status, t.run_kind, t.run_key, t.run_session, t.updated_at, t.seen_at FROM tasks t WHERE t.run_key IS NOT NULL AND t.status = 'working' AND t.run_kind = 'running'").all()) {
      const r = t.run_session ? db.prepare('SELECT state, ended_at, last_active, started_at, began_at FROM runs WHERE session_id = ?').get(t.run_session) : null;
      const cr = t.run_session ? db.prepare('SELECT started_at, ended_at, last_active, final_text FROM cron_runs WHERE session_id = ?').get(t.run_session) : null;
      const end = r?.ended_at || cr?.ended_at || (r && r.state !== 'running' ? r.last_active || r.started_at : null);
      const stale = !r && !cr ? true : !end && nowSec - (r?.last_active || cr?.last_active || r?.began_at || r?.started_at || cr?.started_at || 0) > 3 * 3600;
      if ((end && nowSec - end > NO_OUTCOME_SEC) || stale) {
        const failed = r?.state === 'failed';
        finish(t, { kind: failed ? 'failed' : cr?.final_text && cr.final_text !== '[SILENT]' ? 'reported' : 'done', endSec: end || nowSec, response: cr?.final_text || '', error: failed ? 'The run failed' : '' });
      }
    }
  })();
  return n;
}

// A routine's run tasks, newest first, with what each used (its run and any helpers it started).
export function routineRunTasks(db, typeId, limit = 200) {
  return db.prepare(`SELECT t.id, t.ref, t.title, t.status, t.summary, t.needs, t.run_kind, t.run_trigger, t.run_session, t.run_agent, t.created_at, t.updated_at, t.seen_at,
      (SELECT SUM(r.cost) FROM runs r WHERE r.root_id = t.run_session) AS run_cost,
      (SELECT files_json FROM cron_runs c WHERE c.session_id = t.run_session) AS files_json,
      EXISTS (SELECT 1 FROM task_runs x WHERE x.task_id = t.id) AS talked
    FROM tasks t WHERE t.task_type_id = ? AND t.run_key IS NOT NULL ORDER BY t.created_at DESC LIMIT ?`).all(typeId, limit);
}

// The routine's quick checks that found nothing new (no model use), newest first.
export function routineSkips(db, jobKey, sinceSec, limit = 300) {
  return db.prepare("SELECT at FROM routine_outcomes WHERE job_key = ? AND kind = 'skipped' AND at >= ? ORDER BY at DESC LIMIT ?").all(jobKey, sinceSec, limit).map((r) => r.at);
}

// A routine run that a Hermes restart cut off part-way (a /restart can cut a run mid-listing; filed
// as Failed, nothing would carry it on until the routine's next run, perhaps many hours later). Hermes' own notice says such a run is resumed from its session, never resent.
export const RESTART_CUT = /lost its durable fire claim|Gateway disconnected|Restart-safe cron worker exited|gateway[ _]shutdown|Gateway restarting|interrupted_by_system|interrupted_during_api_call\(|cut off when Hermes restarted|lost when Hermes restarted|cut off when the agent restarted|lost when the agent restarted|a restart of the agent cut/i;
// Only recent ones: an app restart or release never wakes a backlog of old runs.
export const CARRY_WINDOW_MS = 6 * 3600_000;

// The app's own run tasks a restart cut off that still need carrying on: this assistant's own runs
// (the only ones it can fork), failed with a restart error, untouched by the owner, not carried on
// already, and no newer run of the same routine started since (that run picks the work up itself).
export function cutRunTasks(db, nowMs = Date.now()) {
  setupRunTasks(db);
  const rows = db.prepare(`SELECT t.* FROM tasks t WHERE t.run_key IS NOT NULL AND t.run_kind = 'failed' AND t.run_session IS NOT NULL
      AND COALESCE(t.run_agent, @self) = @self AND t.run_carried_at IS NULL AND t.updated_at >= @since
      AND NOT EXISTS (SELECT 1 FROM tasks n WHERE n.task_type_id IS t.task_type_id AND n.run_key IS NOT NULL AND n.id != t.id AND n.created_at > t.created_at)`).all({ self: selfAgent.id, since: nowMs - CARRY_WINDOW_MS });
  return rows.filter((t) => appRun(db, t) && RESTART_CUT.test(`${t.result || ''} ${t.summary || ''}`));
}
