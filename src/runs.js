import { Worker } from 'node:worker_threads';
import { syncRunTasks } from './runtasks.js';
// Every run on every agent, tied to what it belongs to, with what it used.
//
// The owner sees each task's, routine's and run's usage, and every automatic run in the Inbox
// (Runs and limits), so nothing spends in the background unseen. The facts come from the Hermes
// host's read-only runs bridge (bridges/ttu_runs_serve.py, forced command over ssh, key
// RUNS_SSH_KEY): every session on every agent on the host (the bridge says which) with its parent,
// root, scheduled job and usage per provider/account, priced at API list prices so Claude and
// Codex use can be compared (a weight, not a bill: the owner pays by subscription).
//
// Hermes keeps each session's usage as a running total. This sync remembers the totals it has
// seen (run_usage) and files what grew since under the UK day it grew (usage_days), so "today"
// and "7 days" are real figures, not a long chat's lifetime. On the first sync, sessions that
// started in the last 14 days are filed under the day they started; older ones are a baseline
// and count from then on.
//
// What a run belongs to, first match up its chain (the run, its parent, its root):
//   the session of a task (or project chat) -> that task
//   a helper / hermes -z session attached to a task as a worker -> that task
//   a scheduled job's run (any agent) -> that routine
//   an Ask box session -> the task it filed, or the Ask box
//   anything else -> where it came from (Telegram chats, one-off runs, ...), so it still shows.
import { spawn } from './spawner.js'; // never from the app itself
import { describeEnd, endError, isHostDown, isStopped, noteRestart, runSsh } from './bridge.js';
import { addTags, brandTag, defaultBrand, getMeta, setMeta } from './db.js';
import { fileType } from './projects.js';
import { setupTokenUse } from './tokens.js';
import { names } from './names.js';
import { isSelfAgent, selfAgent } from './self.js';
import { zoned } from './clock.js';
import { claudeAccountId } from './accounts.js';
import { installSnapshot } from './install.js';
import { folderRef, otherKeys } from './refs.js';

// Display names. Which agents exist is the bridges' to say; retired ones keep their
// name here so their past runs and usage still read under it, and any other agent is shown by
// its own name capitalised.
export const agentName = (a) => (a && isSelfAgent(a) ? names.assistant : a ? String(a).charAt(0).toUpperCase() + String(a).slice(1) : '');
const DAY = 86400;
const FIRST_DAYS = 14;
// Running: a routine run the scheduler records as running; any other session with no end that
// did something in the last 5 minutes (Hermes does not end one-off runs or most routine runs, so
// "no end" alone is not proof). Tasks go by the app's own record (a turn or a worker going).
export const LIVE_SEC = 5 * 60;
export const LIVE_SQL = "owner_kind != 'task' AND (state = 'running' OR (state IS NULL AND ended_at IS NULL AND COALESCE(last_active, started_at) >= ?))";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  session_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  source TEXT,
  title TEXT,
  parent_id TEXT,
  root_id TEXT,
  job_id TEXT,
  started_at REAL,
  ended_at REAL,
  last_active REAL,
  msgs INTEGER,
  owner_kind TEXT,
  owner_id INTEGER,
  owner_key TEXT,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  usage_json TEXT
);
-- An owner's runs newest first: a routine's last 10 runs are read from the top of this instead of
-- grouping and sorting all of its history. It also serves every (owner_kind, owner_id)
-- lookup the old runs_owner index did. It carries root_id, so a routine's last runs are read from
-- the index alone, not one wide table row per run (about a tenth of the pages to read cold).
DROP INDEX IF EXISTS runs_owner;
DROP INDEX IF EXISTS runs_owner_started;
CREATE INDEX IF NOT EXISTS runs_owner_newest ON runs(owner_kind, owner_id, started_at, root_id);
CREATE INDEX IF NOT EXISTS runs_okey ON runs(owner_key);
CREATE INDEX IF NOT EXISTS runs_root ON runs(root_id);
CREATE INDEX IF NOT EXISTS runs_active ON runs(last_active);
-- A task's scheduled-check runs are found by job (taskUsage, on every task page): without this each
-- lookup scanned every run.
CREATE INDEX IF NOT EXISTS runs_job ON runs(job_id, started_at);
CREATE TABLE IF NOT EXISTS run_usage (
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  account TEXT NOT NULL,
  aux TEXT NOT NULL,
  inp INTEGER NOT NULL, outp INTEGER NOT NULL, cr INTEGER NOT NULL, cw INTEGER NOT NULL,
  cost REAL NOT NULL,
  PRIMARY KEY (session_id, provider, model, account, aux)
);
CREATE TABLE IF NOT EXISTS usage_days (
  day TEXT NOT NULL,
  session_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  account TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, session_id, provider, account)
);
CREATE INDEX IF NOT EXISTS usage_days_session ON usage_days(session_id);
-- What each scheduled run did, from the scheduler's own record (the bridge's 'outcomes'):
-- kind = skipped (its quick check found nothing new, the agent never woke) | script (a plain
-- script ran) | quiet (the agent ran and had nothing to report) | reported | failed.
CREATE TABLE IF NOT EXISTS routine_outcomes (
  job_key TEXT NOT NULL,           -- the routine's cron_job_id in the app (agent:job for other agents)
  agent TEXT NOT NULL,
  at REAL NOT NULL,                -- when the run finished (epoch seconds)
  kind TEXT NOT NULL,
  status TEXT, response TEXT, trigger TEXT, error TEXT,
  prompt_chars INTEGER,
  session_id TEXT,
  PRIMARY KEY (job_key, at)
);
CREATE INDEX IF NOT EXISTS routine_outcomes_session ON routine_outcomes(session_id);
CREATE INDEX IF NOT EXISTS routine_outcomes_at ON routine_outcomes(at);
-- The routines' week of use (ROUTINE_COST_SQL.week) from two narrow indexes, not the wide rows.
CREATE INDEX IF NOT EXISTS usage_days_day_cost ON usage_days(day, session_id, cost);
CREATE INDEX IF NOT EXISTS runs_routine_session ON runs(session_id, owner_id) WHERE owner_kind = 'routine';
`;

export function setupRuns(db) {
  db.exec(SCHEMA);
  const cols = new Set(db.prepare("SELECT name FROM pragma_table_info('task_types')").all().map((c) => c.name));
  // Which agent runs a routine (the app's own when empty); other agents' jobs are '<agent>:<job id>'.
  if (!cols.has('agent')) db.exec('ALTER TABLE task_types ADD COLUMN agent TEXT');
  const rc = new Set(db.prepare("SELECT name FROM pragma_table_info('runs')").all().map((c) => c.name));
  // The scheduler's state of a routine run (running, completed, failed...) and the task a run's
  // working folder is named after (~/.hermes/tmp/<REF>/), from the bridge.
  if (!rc.has('state')) db.exec('ALTER TABLE runs ADD COLUMN state TEXT');
  if (!rc.has('ref_hint')) db.exec('ALTER TABLE runs ADD COLUMN ref_hint TEXT');
  // When its work began: a scheduled run's session starts when it is due, which can be hours before a
  // slot is free. From the bridge (began); empty until then, or when the agent doesn't say.
  if (!rc.has('began_at')) db.exec('ALTER TABLE runs ADD COLUMN began_at REAL');
  // What is running now (liveRuns, on every list render): the few runs the scheduler has running, and
  // the unended ones by when they last did something, instead of scanning every run.
  db.exec("CREATE INDEX IF NOT EXISTS runs_state_running ON runs(started_at) WHERE state = 'running'");
  db.exec('CREATE INDEX IF NOT EXISTS runs_open_active ON runs(COALESCE(last_active, started_at)) WHERE state IS NULL AND ended_at IS NULL');
  db.exec('CREATE INDEX IF NOT EXISTS run_usage_model ON run_usage(model)');
  // A woke routine run the run-task sync has looked at for a missing outcome (runtasks.js, 2b): each
  // pass reads only the runs not looked at yet, or changed since (the runs sync clears the mark), not
  // the whole week again. Runs from before the mark are past that look-back already.
  if (!rc.has('task_checked')) {
    db.exec('ALTER TABLE runs ADD COLUMN task_checked INTEGER');
    db.prepare('UPDATE runs SET task_checked = 1 WHERE job_id IS NOT NULL AND msgs > 0 AND started_at < ?').run(Date.now() / 1000 - 8 * DAY);
  }
  db.exec('DROP INDEX IF EXISTS runs_routine_woke');
  db.exec('CREATE INDEX IF NOT EXISTS runs_routine_unchecked ON runs(started_at) WHERE job_id IS NOT NULL AND msgs > 0 AND task_checked IS NULL');
  // Outcomes that name no session are matched by routine and time (the same look).
  db.exec('CREATE INDEX IF NOT EXISTS routine_outcomes_job_nosession ON routine_outcomes(job_key, at) WHERE session_id IS NULL');
  // An outcome already turned into its run task (runtasks.js): the run-task sync reads only the
  // ones not yet done, instead of every outcome since run tasks began. A new or rewritten
  // outcome is due (NULL). Outcomes from before this column were all done by the old every-minute
  // pass except possibly the last day's, which are simply done again (it changes nothing twice).
  const oc = new Set(db.prepare("SELECT name FROM pragma_table_info('routine_outcomes')").all().map((c) => c.name));
  if (!oc.has('task_synced')) {
    db.exec('ALTER TABLE routine_outcomes ADD COLUMN task_synced INTEGER');
    db.prepare('UPDATE routine_outcomes SET task_synced = 1 WHERE at < ?').run(Date.now() / 1000 - DAY);
  }
  db.exec('CREATE INDEX IF NOT EXISTS routine_outcomes_unsynced ON routine_outcomes(at) WHERE task_synced IS NULL');
}

// The UK calendar day of an epoch-seconds time, as YYYY-MM-DD.
const UK_DAY = zoned({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA');
export const ukDay = (sec) => UK_DAY.format(new Date(sec * 1000));
// The first UK day of a period ending today: 'today' or '7d'.
export function periodStart(period, nowSec = Date.now() / 1000) {
  return ukDay(nowSec - (period === '7d' ? 6 * DAY : 0));
}

// A scheduled job's id in the app: the main agent's own as Hermes gives it, other agents' as agent:id.
export const jobKey = (agent, id) => (!id ? null : isSelfAgent(agent) ? id : `${agent}:${id}`);

// What a scheduled run did, in one word (see routine_outcomes).
export function outcomeKind(o) {
  const st = String(o.status || '');
  if (o.exec_status === 'failed' || /fail|error/i.test(st)) return 'failed';
  if (o.mode === 'check') return 'skipped';
  if (o.mode === 'script') return /silent|empty/i.test(st) ? 'skipped' : 'script';
  const r = String(o.response || '').trim();
  return !r || r === '[SILENT]' || r.endsWith('[SILENT]') ? 'quiet' : 'reported';
}
export const OUTCOME_LABEL = { skipped: 'Skipped', script: 'Script ran', quiet: 'Nothing to report', reported: 'Reported', failed: 'Failed' };

export { claudeAccountId, loadAccountAliases, setAccountAliases } from './accounts.js';

export function claudeAccountName(label) {
  const a = claudeAccountId(label);
  if (!a) return 'Claude (account not recorded)';
  return `Claude - ${a}`;
}
export function accountName(provider, account) {
  const p = String(provider || '');
  const a = String(account || '').replace(/^[a-z]+:/, '');
  if (p === 'codex' || p.includes('codex') || p === 'openai') return 'Codex';
  if (p === 'anthropic') return claudeAccountName(a);
  return a || p || 'Other';
}

// Where an unlinked run came from, as one group the owner can open.
const SOURCE_GROUPS = {
  telegram: 'Telegram chats',
  discord: 'Discord chats',
  oneshot: 'One-off runs',
  cli: 'Terminal sessions',
  api_server: 'Other app sessions',
  cron: 'Scheduled runs with no routine',
  step_labels: 'Step labels (this app)',
  subagent: 'Helpers not tied to a task',
};
export const groupKey = (agent, source) => `${agent}:${source || 'other'}`;
export function groupTitle(key) {
  const [agent, source] = String(key).split(':');
  const what = SOURCE_GROUPS[source] || `${source || 'Other'} sessions`;
  return agent && !isSelfAgent(agent) ? `${agentName(agent)}: ${what.charAt(0).toLowerCase()}${what.slice(1)}` : what;
}

export function sshRunsReader({ host, key, timeoutSec = 20, spawnImpl = spawn }) {
  return async (...args) => {
    const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host, ...args.map(String)], { timeoutMs: (timeoutSec + 160) * 1000, timeoutSec: timeoutSec + 160 });
    if (end.code !== 0) throw await endError(`runs host answered ${describeEnd(end)}`, end);
    let doc;
    try {
      doc = JSON.parse(out.toString('utf8'));
    } catch {
      throw new Error('runs host answered something that is not JSON');
    }
    if (args[0] === 'health' && doc) noteRestart(host, doc.restart_at * 1000);
    return doc;
  };
}

const n = (x) => Math.max(0, Number(x) || 0);
const toks = (u) => n(u.in) + n(u.out) + n(u.cr) + n(u.cw);

// Each run's owner, from what the app knows now (tasks, workers, routines, asks).
// Each run's owner, worked out in chunks of runs (by rowid): the pass covers every recent and
// unowned run (tens of thousands), which held the server's only thread for 0.2 s warm and 0.8 s once
// the host had dropped those pages from its cache, every minute. The runs sync goes
// through them a chunk at a time and lets other requests in between (resolveOwnersSoon).
const OWNER_CHUNK = 1000;
function ownerResolver(db, { sinceSec = 0, apply = null } = {}) {
  const taskBySession = new Map(db.prepare('SELECT id, session_id FROM tasks WHERE session_id IS NOT NULL').all().map((r) => [r.session_id, r.id]));
  const worker = new Map();
  for (const w of db.prepare("SELECT task_id, kind, source_id, run_session FROM workers WHERE kind IN ('hermes_session','hermes_subagent','process')").all()) {
    if (w.kind !== 'process' && w.source_id) worker.set(w.source_id, w.task_id);
    if (w.run_session) worker.set(w.run_session, w.task_id);
  }
  for (const r of db.prepare('SELECT session_id, task_id FROM subagent_ids WHERE task_id IS NOT NULL').all()) if (!worker.has(r.session_id)) worker.set(r.session_id, r.task_id);
  const routine = new Map(db.prepare('SELECT id, cron_job_id FROM task_types WHERE cron_job_id IS NOT NULL').all().map((r) => [r.cron_job_id, r.id]));
  const refId = new Map(db.prepare('SELECT id, ref FROM tasks').all().map((r) => [r.ref, r.id]));
  const ask = new Map(db.prepare('SELECT session_id, filed_ref, ref FROM asks WHERE session_id IS NOT NULL').all().map((r) => [r.session_id, refId.get(r.filed_ref || r.ref) || null]));
  const pick = db.prepare(`SELECT r.rowid AS rid, r.session_id, r.agent, r.source, r.parent_id, r.root_id, r.job_id, r.owner_kind, r.owner_id, r.owner_key,
      COALESCE(r.ref_hint, (SELECT x.ref_hint FROM runs x WHERE x.session_id = r.root_id)) AS ref_hint
    FROM runs r WHERE r.rowid > ? AND r.rowid <= ? AND (r.owner_kind IS NULL OR COALESCE(r.last_active, r.started_at, 0) >= ? OR r.owner_kind = ?) ORDER BY r.rowid`);
  // Each chunk reads a fixed stretch of rowids (not the next N that match), so one chunk never walks
  // a long run of older owned rows looking for matches.
  const lastRowid = db.prepare('SELECT MAX(rowid) m FROM runs').get().m || 0;
  const set = apply ? null : db.prepare('UPDATE runs SET owner_kind = ?, owner_id = ?, owner_key = ? WHERE session_id = ?');
  const rootSource = db.prepare('SELECT source FROM runs WHERE session_id = ?');
  // One chunk after rowid `after`: how many it changed, and where the next starts (null = done).
  return (after) => db.transaction(() => {
    const rows = pick.all(after, after + OWNER_CHUNK, sinceSec, 'none');
    let changed = 0;
    for (const r of rows) {
      const chain = [r.session_id, r.parent_id, r.root_id].filter(Boolean);
      let kind = null;
      let id = null;
      for (const sid of chain) {
        if (!isSelfAgent(r.agent)) break;
        if (taskBySession.has(sid)) [kind, id] = ['task', taskBySession.get(sid)];
        else if (worker.has(sid)) [kind, id] = ['task', worker.get(sid)];
        if (kind) break;
      }
      // A one-off run working in a folder named after a task (~/.hermes/tmp/SYS-12) is that task's.
      if (!kind && isSelfAgent(r.agent) && r.ref_hint && refId.has(r.ref_hint) && !r.job_id) [kind, id] = ['task', refId.get(r.ref_hint)];
      if (!kind && r.job_id && routine.has(r.job_id)) [kind, id] = ['routine', routine.get(r.job_id)];
      if (!kind && isSelfAgent(r.agent)) {
        for (const sid of chain) {
          if (!ask.has(sid)) continue;
          const t = ask.get(sid);
          [kind, id] = t ? ['task', t] : ['ask', null];
          break;
        }
      }
      let key;
      if (kind === 'task') key = `task:${id}`;
      else if (kind === 'routine') key = `routine:${id}`;
      else if (kind === 'ask') key = 'ask';
      else {
        kind = 'none';
        const src = (r.root_id && r.root_id !== r.session_id && rootSource.get(r.root_id)?.source) || r.source;
        key = `none:${groupKey(r.agent, r.job_id ? 'cron' : src)}`;
      }
      if (kind === r.owner_kind && (id ?? null) === (r.owner_id ?? null) && key === r.owner_key) continue;
      if (apply) apply(kind, id ?? null, key, r.session_id);
      else set.run(kind, id ?? null, key, r.session_id);
      changed++;
    }
    return { changed, next: after + OWNER_CHUNK < lastRowid ? after + OWNER_CHUNK : null };
  })();
}

export function resolveOwners(db, opts = {}) {
  const chunk = ownerResolver(db, opts);
  let changed = 0;
  for (let at = 0; at != null; ) {
    const r = chunk(at);
    changed += r.changed;
    at = r.next;
  }
  return changed;
}

// Every run whose owner should change, worked out without writing: [[kind, id, key, session_id]].
export function ownerChanges(db, opts = {}) {
  const out = [];
  const chunk = ownerResolver(db, { ...opts, apply: (...c) => out.push(c) });
  for (let at = 0; at != null; ) at = chunk(at).next;
  return out;
}

// The owners pass reads every recent and unowned run (12,800 runs owned by nothing are looked at
// again each pass) and each one's root: on the app's thread that read 5,400 pages in one go once
// the host had dropped them from its cache, a 9.8 s freeze on a busy disk. On the app's
// own database file it is worked out in a worker on its own read-only connection, and the app's
// thread only writes the few owners that change. A database in memory (tests) works it out in place.
const ownerWorkers = new Map();
function ownerChangesInWorker(file, opts) {
  let w = ownerWorkers.get(file);
  if (!w) {
    const worker = new Worker(new URL('./ownerworker.js', import.meta.url), { workerData: { file } });
    worker.unref();
    w = { worker, seq: 0, waiting: new Map() };
    const failAll = (e) => {
      for (const p of w.waiting.values()) p.reject(e);
      w.waiting.clear();
      if (ownerWorkers.get(file) === w) ownerWorkers.delete(file);
    };
    worker.on('message', ({ id, ok, value, error }) => {
      const p = w.waiting.get(id);
      if (!p) return;
      w.waiting.delete(id);
      if (ok) p.resolve(value);
      else p.reject(new Error(error));
    });
    worker.on('error', failAll);
    worker.on('exit', (code) => failAll(new Error(`run owners worker exited (${code})`)));
    ownerWorkers.set(file, w);
  }
  return new Promise((resolve, reject) => {
    const id = ++w.seq;
    w.waiting.set(id, { resolve, reject });
    w.worker.postMessage({ id, opts, install: installSnapshot() });
  });
}
export async function closeOwnerWorkers() {
  const all = [...ownerWorkers.values()];
  ownerWorkers.clear();
  await Promise.all(all.map((w) => w.worker.terminate()));
}

// The same, letting the server answer other requests between chunks.
export async function resolveOwnersSoon(db, opts = {}) {
  if (!db.memory) {
    let changes = null;
    try {
      changes = await ownerChangesInWorker(db.name, { sinceSec: opts.sinceSec || 0 });
    } catch (e) {
      (opts.log || console).error?.(`run owners worker: ${e.message}`);
    }
    if (changes) {
      const set = db.prepare('UPDATE runs SET owner_kind = ?, owner_id = ?, owner_key = ? WHERE session_id = ?');
      for (let i = 0; i < changes.length; i += OWNER_CHUNK) {
        if (i) await new Promise((ok) => setImmediate(ok));
        db.transaction(() => {
          for (const c of changes.slice(i, i + OWNER_CHUNK)) set.run(...c);
        })();
      }
      return changes.length;
    }
  }
  const chunk = ownerResolver(db, opts);
  let changed = 0;
  for (let at = 0; at != null; ) {
    const r = chunk(at);
    changed += r.changed;
    at = r.next;
    if (at != null) await new Promise((ok) => setImmediate(ok));
  }
  return changed;
}

export function createRunSync({ db, read, log = console, onChange = () => {}, onHealth = () => {} }) {
  const upRun = db.prepare(`INSERT INTO runs (session_id, agent, source, title, parent_id, root_id, job_id, started_at, ended_at, last_active, msgs, tokens, cost, usage_json, state, ref_hint, began_at)
    VALUES (@id, @agent, @source, @title, @parent, @root, @job, @started, @ended, @active, @msgs, @tokens, @cost, @usage, @state, @ref, @began)
    ON CONFLICT(session_id) DO UPDATE SET agent = excluded.agent, source = excluded.source, title = excluded.title, parent_id = excluded.parent_id,
      root_id = excluded.root_id, job_id = excluded.job_id, started_at = excluded.started_at, ended_at = excluded.ended_at,
      last_active = excluded.last_active, msgs = excluded.msgs, tokens = excluded.tokens, cost = excluded.cost, usage_json = excluded.usage_json,
      state = excluded.state, ref_hint = excluded.ref_hint, began_at = COALESCE(excluded.began_at, runs.began_at),
      task_checked = CASE WHEN runs.ended_at IS excluded.ended_at AND runs.last_active IS excluded.last_active AND runs.state IS excluded.state
        AND runs.msgs IS excluded.msgs AND runs.job_id IS excluded.job_id AND runs.root_id IS excluded.root_id THEN runs.task_checked ELSE NULL END`);
  const getRun = db.prepare('SELECT 1 FROM runs WHERE session_id = ?');
  const getUses = db.prepare('SELECT * FROM run_usage WHERE session_id = ?');
  const delUses = db.prepare('DELETE FROM run_usage WHERE session_id = ?');
  const putUse = db.prepare(`INSERT INTO run_usage (session_id, provider, model, account, aux, inp, outp, cr, cw, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET inp = inp + excluded.inp, outp = outp + excluded.outp, cr = cr + excluded.cr, cw = cw + excluded.cw, cost = cost + excluded.cost`);
  const addDay = db.prepare(`INSERT INTO usage_days (day, session_id, provider, account, tokens, cost) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET tokens = tokens + excluded.tokens, cost = cost + excluded.cost`);
  // A routine run (any agent) also goes in cron_runs, which the routine and run pages and the
  // scheduled-check workers read: Hermes' newer local-<hash> run ids carry no job in the id.
  const knownJob = db.prepare('SELECT 1 FROM task_types WHERE cron_job_id = ?');
  const oldCron = db.prepare('SELECT ended_at, last_active, title, message_count, began_at FROM cron_runs WHERE session_id = ?');
  const upCron = db.prepare(`INSERT INTO cron_runs (session_id, cron_job_id, started_at, ended_at, last_active, title, message_count, began_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET began_at = excluded.began_at, ended_at = excluded.ended_at, last_active = excluded.last_active, title = excluded.title,
        message_count = excluded.message_count, checked = CASE WHEN cron_runs.message_count = excluded.message_count AND cron_runs.ended_at IS NOT NULL THEN cron_runs.checked ELSE 0 END`);

  // Other agents' scheduled jobs become routines too (the main agent's come from its own API, cronsync.js).
  async function syncAgentJobs(changed = new Set()) {
    const d = await read('jobs');
    const cols = ['job_name', 'schedule', 'enabled', 'last_run_at', 'last_status', 'last_error', 'next_run_at'];
    const old = db.prepare(`SELECT id, ${cols.join(', ')} FROM task_types WHERE cron_job_id = ?`);
    const upd = db.prepare(`UPDATE task_types SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE cron_job_id = ?`);
    let added = 0;
    db.transaction(() => {
      for (const [agent, a] of Object.entries(d.agents || {})) {
        if (!a.ok) continue; // a store we could not read says nothing about its jobs
        const listed = new Set();
        for (const j of a.jobs || []) {
          const key = jobKey(agent, j.id);
          listed.add(key);
          const before = old.get(key);
          if (!before) {
            const id = db.prepare('INSERT INTO task_types (name, cron_job_id, agent) VALUES (?, ?, ?)').run(j.name || j.id, key, agent).lastInsertRowid;
            const b = defaultBrand(db);
            if (b) addTags(db, 'type', id, [brandTag(db, b.id)]);
            fileType(db, id);
            added++;
          }
          const next = [j.name ?? null, j.schedule || null, j.enabled ? 1 : 0, j.last_run_at ?? null, j.last_status ?? null, j.last_error ?? null, j.enabled ? (j.next_run_at ?? null) : null];
          if (before && cols.every((c, i) => (before[c] ?? null) === next[i])) continue;
          upd.run(...next, key);
          changed.add(key);
        }
        for (const t of db.prepare("SELECT id, cron_job_id FROM task_types WHERE cron_job_id LIKE ? AND NOT (enabled = 0 AND last_status IS 'removed' AND next_run_at IS NULL)").all(`${agent}:%`)) {
          if (listed.has(t.cron_job_id)) continue;
          db.prepare("UPDATE task_types SET enabled = 0, last_status = 'removed', next_run_at = NULL WHERE id = ?").run(t.id);
          changed.add(t.cron_job_id);
        }
      }
    })();
    return { added };
  }

  // The bridge gives the name of the folder a run worked in (dir) and the app reads the ref off it. A
  // bridge from before that sent the ref itself, and read abc2-12, the folder of ABC2-12, as ABC-2. The
  // first time the names come, runs filed that way are read once more: from the earliest of them.
  function misreadSince() {
    if (getMeta(db, 'runs_by_folder')) return null;
    setMeta(db, 'runs_by_folder', '1');
    const as = otherKeys().map((k) => /^(\D+)(\d+)$/.exec(k)).filter(Boolean).map((m) => `${m[1]}-${m[2]}`);
    return as.length ? db.prepare(`SELECT MIN(COALESCE(last_active, started_at)) at FROM runs WHERE ref_hint IN (${as.map(() => '?').join(',')})`).get(...as).at : null;
  }

  // The first time the bridge says when scheduled runs began, the last week's runs are read once more:
  // a routine is timed by its latest runs, and those would count their wait in line as work.
  function beganSince(now) {
    if (getMeta(db, 'runs_began')) return null;
    setMeta(db, 'runs_began', '1');
    return now - 7 * DAY;
  }

  async function syncRuns(changed = new Set()) {
    const nowLocal = Date.now() / 1000;
    let origin = Number(getMeta(db, 'runs_origin'));
    if (!origin) {
      origin = nowLocal - FIRST_DAYS * DAY;
      setMeta(db, 'runs_origin', origin);
    }
    const cursor = Number(getMeta(db, 'runs_cursor')) || origin;
    const d = await read('runs', Math.floor(cursor - 300));
    const now = Number(d.now) || nowLocal;
    const today = ukDay(now);
    let seen = 0;
    db.transaction(() => {
      for (const s of d.sessions || []) {
        const usage = (s.usage || []).map((u) => ({ ...u, account: u.account || '', aux: u.aux || '', model: u.model || '', provider: u.provider || '' }));
        const known = !!getRun.get(s.id);
        // Where growth since the last look is filed: today; a session seen for the first time
        // that started after the origin, under the day it started; one older than that is a baseline.
        const dayFor = known ? today : (s.started || 0) >= origin ? ukDay(Math.min(now, s.started)) : null;
        let tokens = 0;
        let cost = 0;
        const byAcct = new Map();
        // Current figures per (provider, model, account, aux); identical keys are summed.
        const cur = new Map();
        for (const u of usage) {
          const k = `${u.provider}|${u.model}|${u.account}|${u.aux}`;
          const c = cur.get(k) || { provider: u.provider, model: u.model, account: u.account, aux: u.aux, in: 0, out: 0, cr: 0, cw: 0, cost: 0 };
          c.in += n(u.in);
          c.out += n(u.out);
          c.cr += n(u.cr);
          c.cw += n(u.cw);
          c.cost += Number(u.cost) || 0;
          cur.set(k, c);
        }
        for (const u of cur.values()) {
          const t = toks(u);
          tokens += t;
          cost += u.cost;
          const k = `${u.provider}|${u.account}`;
          const a = byAcct.get(k) || { provider: u.provider, account: u.account, tokens: 0, cost: 0 };
          a.tokens += t;
          a.cost += u.cost;
          byAcct.set(k, a);
        }
        // Growth is measured per (provider, model, aux), where Hermes' totals only ever grow; the
        // account split inside it can move as the ledger names more calls, so growth is shared out
        // by each account's own increase (or its share) and never counted twice.
        const prevRows = getUses.all(s.id);
        const changedUse = prevRows.length !== cur.size || prevRows.some((p) => {
          const c = cur.get(`${p.provider}|${p.model}|${p.account}|${p.aux}`);
          return !c || c.in !== p.inp || c.out !== p.outp || c.cr !== p.cr || c.cw !== p.cw || Math.abs(c.cost - p.cost) > 1e-9;
        });
        if (changedUse) {
          const prevBy = new Map(prevRows.map((p) => [`${p.provider}|${p.model}|${p.account}|${p.aux}`, { t: p.inp + p.outp + p.cr + p.cw, c: p.cost }]));
          const groups = new Map();
          for (const u of cur.values()) {
            const g = `${u.provider}|${u.model}|${u.aux}`;
            (groups.get(g) || groups.set(g, []).get(g)).push(u);
          }
          const prevGroup = new Map();
          for (const p of prevRows) {
            const g = `${p.provider}|${p.model}|${p.aux}`;
            const x = prevGroup.get(g) || { t: 0, c: 0 };
            x.t += p.inp + p.outp + p.cr + p.cw;
            x.c += p.cost;
            prevGroup.set(g, x);
          }
          const day = known ? today : dayFor;
          for (const [g, rows] of groups) {
            const before = prevGroup.get(g) || { t: 0, c: 0 };
            const dt = rows.reduce((s, u) => s + toks(u), 0) - before.t;
            const dc = rows.reduce((s, u) => s + u.cost, 0) - before.c;
            if (!day || (dt <= 0 && dc <= 1e-9)) continue;
            const inc = rows.map((u) => Math.max(0, toks(u) - (prevBy.get(`${u.provider}|${u.model}|${u.account}|${u.aux}`)?.t || 0)));
            const base = inc.some((x) => x > 0) ? inc : rows.map((u) => toks(u) || 1);
            const sum = base.reduce((s, x) => s + x, 0) || 1;
            rows.forEach((u, i) => {
              const w = base[i] / sum;
              if (w > 0) addDay.run(day, s.id, u.provider, u.account, Math.round(Math.max(0, dt) * w), Math.max(0, dc) * w);
            });
          }
          delUses.run(s.id);
          for (const u of cur.values()) putUse.run(s.id, u.provider, u.model, u.account, u.aux, u.in, u.out, u.cr, u.cw, u.cost);
        }
        upRun.run({
          id: s.id, agent: s.agent || selfAgent.id, source: s.source || '', title: s.title || '', parent: s.parent || null, root: s.root || s.id,
          job: jobKey(s.agent, s.job), started: s.started ?? null, ended: s.ended ?? null, active: s.active ?? null, msgs: s.msgs ?? null,
          tokens, cost, usage: JSON.stringify([...byAcct.values()]), state: s.state || null, ref: (s.dir ? folderRef(s.dir) : s.ref) || null, began: s.began ?? null,
        });
        // A routine run, linked by the job its admission names (or its root's).
        const jk = jobKey(s.agent, s.job);
        if (jk && (s.root || s.id) === s.id && knownJob.get(jk)) {
          const b = oldCron.get(s.id);
          // Hermes leaves most routine runs without an end: the scheduler's own state closes them.
          const ended = s.ended ?? (s.state && s.state !== 'running' ? s.active || s.started || null : null);
          const next = { ended_at: ended, last_active: s.active ?? null, title: s.title ?? null, message_count: s.msgs ?? null, began_at: s.began ?? b?.began_at ?? null };
          if (!b || !Object.keys(next).every((k) => (b[k] ?? null) === next[k])) {
            upCron.run(s.id, jk, s.started ?? now, next.ended_at, next.last_active, next.title, next.message_count, next.began_at);
            changed.add(jk);
          }
        }
        seen++;
      }
    })();
    const sessions = d.sessions || [];
    const again = [sessions.some((s) => s.dir) && misreadSince(), sessions.some((s) => s.began) && beganSince(now)].filter(Boolean);
    setMeta(db, 'runs_cursor', again.length ? Math.min(...again) : now);
    const owners = await resolveOwnersSoon(db, { sinceSec: now - 8 * DAY });
    return { seen, owners, agents: d.agents };
  }

  // Model prices for the Usage page: USD per million tokens at API list prices, from Hermes' own
  // price table on the host, for every model seen. Refreshed hourly, or at once for a new model.
  const MODEL_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
  let modelsSeen = null;
  async function syncPrices() {
    setupTokenUse(db);
    modelsSeen ??= db.prepare(`WITH RECURSIVE
      d(model) AS (SELECT MIN(model) FROM token_daily INDEXED BY token_daily_model WHERE model > ''
        UNION ALL SELECT (SELECT MIN(model) FROM token_daily INDEXED BY token_daily_model WHERE model > d.model) FROM d WHERE d.model IS NOT NULL),
      u(model) AS (SELECT MIN(model) FROM run_usage INDEXED BY run_usage_model WHERE model > ''
        UNION ALL SELECT (SELECT MIN(model) FROM run_usage INDEXED BY run_usage_model WHERE model > u.model) FROM u WHERE u.model IS NOT NULL)
      SELECT model FROM d WHERE model IS NOT NULL UNION SELECT model FROM u WHERE model IS NOT NULL`);
    // The models in use: a hop through each table's model index, one step per model, instead of
    // reading both tables every minute (0.4 s once the host dropped them from its cache).
    const seen = modelsSeen.all().map((r) => r.model).filter((m) => MODEL_NAME.test(m));
    if (!seen.length) return 0;
    const have = new Set(db.prepare('SELECT model FROM model_prices').all().map((r) => r.model));
    const due = Date.now() - Number(getMeta(db, 'prices_at') || 0) > 3600_000;
    if (!due && seen.every((m) => have.has(m))) return 0;
    const doc = await read('prices', ...seen);
    if (!doc || typeof doc.prices !== 'object') return 0;
    const put = db.prepare(`INSERT INTO model_prices (model, input, output, cache_read, cache_write, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(model) DO UPDATE SET input = excluded.input, output = excluded.output, cache_read = excluded.cache_read, cache_write = excluded.cache_write, updated_at = excluded.updated_at`);
    let n = 0;
    db.transaction(() => {
      for (const [m, pr] of Object.entries(doc.prices)) {
        if (!Array.isArray(pr) || pr.length !== 4 || !pr.every((x) => Number.isFinite(Number(x)))) continue;
        put.run(m, ...pr.map(Number), Date.now());
        n++;
      }
    })();
    setMeta(db, 'prices_at', Date.now());
    return n;
  }

  // What each scheduled run did (the scheduler's own record on the host), new ones each sync.
  const putOutcome = db.prepare(`INSERT INTO routine_outcomes (job_key, agent, at, kind, status, response, trigger, error, prompt_chars, session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_key, at) DO UPDATE SET kind = excluded.kind, status = excluded.status, response = excluded.response,
      trigger = excluded.trigger, error = excluded.error, prompt_chars = excluded.prompt_chars, session_id = COALESCE(excluded.session_id, session_id),
      task_synced = NULL`);
  // Older runs (cron_<job>_<date>) have no admission: the routine's run that was going when the outcome was written.
  const cronRunAt = db.prepare(`SELECT session_id FROM cron_runs WHERE cron_job_id = ? AND started_at <= ? AND started_at >= ? - 7200
    AND session_id NOT IN (SELECT session_id FROM routine_outcomes WHERE session_id IS NOT NULL AND job_key = ?) ORDER BY started_at DESC LIMIT 1`);
  // Hermes keeps no messages for many routine runs: their own reply fills the routine page.
  const fillFinal = db.prepare("UPDATE cron_runs SET final_text = ?, checked = 1 WHERE session_id = ? AND COALESCE(final_text, '') = ''");
  async function syncOutcomes(changed = new Set()) {
    const since = Number(getMeta(db, 'outcomes_cursor')) || Date.now() / 1000 - 14 * DAY;
    const doc = await read('outcomes', Math.floor(since - 300));
    if (!doc || !Array.isArray(doc.outcomes)) return 0;
    let top = since;
    db.transaction(() => {
      for (const o of doc.outcomes) {
        if (!o || !o.job || !Number.isFinite(Number(o.at))) continue;
        const key = jobKey(o.agent, o.job);
        const kind = outcomeKind(o);
        let sid = o.session || null;
        if (!sid && isSelfAgent(o.agent) && kind !== 'skipped') sid = cronRunAt.get(key, o.at, o.at, key)?.session_id || null;
        putOutcome.run(key, o.agent || selfAgent.id, Number(o.at), kind, o.status || '', String(o.response || '').slice(0, 1200), o.trigger || '', o.error || '', Number(o.prompt_chars) || 0, sid);
        if (sid && o.response) fillFinal.run(String(o.response).slice(0, 1000), sid);
        if (sid && kind === 'skipped') fillFinal.run('[SILENT]', sid);
        changed.add(key);
        top = Math.max(top, Number(o.at));
      }
    })();
    setMeta(db, 'outcomes_cursor', top);
    return doc.outcomes.length;
  }

  let running = false;
  let lastErr = '';
  const state = { at: null, failing: false, agentErrors: [] };
  async function syncAll() {
    if (running) return null;
    running = true;
    const changed = new Set();
    try {
      const j = await syncAgentJobs(changed);
      const r = await syncRuns(changed);
      // Prices or outcomes failing never holds up the runs: the page shows the models it could not
      // price. The app itself stopping ends the pass there, as it does on the reads above.
      const aside = (what) => (e) => {
        if (isStopped(e)) throw e;
        if (!isHostDown(e)) log.error(`${what}: ${e.message}`);
      };
      await syncPrices().catch(aside('model prices'));
      await syncOutcomes(changed).catch(aside('routine outcomes'));
      // Routine runs as tasks (runtasks.js), from what was just read.
      try {
        r.runTasks = syncRunTasks(db);
      } catch (e) {
        log.error(`run tasks: ${e.message}`);
      }
      lastErr = '';
      Object.assign(state, {
        at: Date.now(),
        failing: false,
        agentErrors: Object.entries(r.agents || {}).filter(([, a]) => !a.ok).map(([k]) => agentName(k)),
      });
      if (j.added) log.log(`runs sync: ${j.added} routines from other agents`);
      onChange([...changed], r);
      return r;
    } catch (e) {
      // The app itself stopping (a release restart) killed the read: nothing to report.
      if (isStopped(e)) return null;
      // A fault of the sync's own: say so once, not every minute. The host away is the bridge's to report.
      if (!isHostDown(e)) {
        if (e.message !== lastErr) log.error(`runs sync failed: ${e.message}`);
        lastErr = e.message;
      }
      // Only stale once the last good read is a few minutes old (one missed read is noise).
      state.failing = !state.at || Date.now() - state.at > 5 * 60_000;
      return null;
    } finally {
      running = false;
    }
  }
  // The agents' host right now: load, memory, local browsers, how the agent is saving its
  // progress, and the most agents that have run at once there without trouble (Runs and limits, its live
  // usage and suggested limits). Read on its own every minute, so a slow runs read never holds it up.
  let health = null;
  let healthErr = '';
  async function syncHealth() {
    try {
      const h = await read('health');
      if (!h || h.error) throw new Error(h?.error || 'no answer');
      health = { ...h, readAt: Date.now() };
      healthErr = '';
      onHealth(health);
      return health;
    } catch (e) {
      if (isStopped(e) || isHostDown(e)) return null;
      if (e.message !== healthErr) log.error(`host health: ${e.message}`);
      healthErr = e.message;
      return null;
    }
  }
  const timers = [];
  function start({ everyMs = 60_000 } = {}) {
    syncAll();
    syncHealth();
    timers.push(setInterval(() => syncAll(), everyMs));
    timers.push(setInterval(() => syncHealth(), everyMs));
  }
  function stop() {
    timers.splice(0).forEach(clearInterval);
  }
  return { syncAll, syncRuns, syncAgentJobs, syncPrices, syncOutcomes, syncHealth, health: () => health, start, stop, status: () => ({ ...state }) };
}

// --- Reading -----------------------------------------------------------------

// Usage per owner in a period: [{ owner_kind, owner_id, owner_key, tokens, cost, runs }].
export function usageByOwner(db, period = 'today', nowSec = Date.now() / 1000) {
  const from = periodStart(period, nowSec);
  return db.prepare(`SELECT r.owner_kind, r.owner_id, r.owner_key, SUM(d.tokens) AS tokens, SUM(d.cost) AS cost, COUNT(DISTINCT d.session_id) AS runs
    FROM usage_days d JOIN runs r ON r.session_id = d.session_id WHERE d.day >= ? GROUP BY r.owner_key HAVING SUM(d.tokens) > 0 ORDER BY cost DESC, tokens DESC`).all(from);
}

// Usage per account in a period: [{ name, tokens, cost }], biggest first.
export function usageByAccount(db, period = 'today', nowSec = Date.now() / 1000, where = '', ...args) {
  const from = periodStart(period, nowSec);
  const rows = db.prepare(`SELECT d.provider, d.account, SUM(d.tokens) AS tokens, SUM(d.cost) AS cost FROM usage_days d ${where ? 'JOIN runs r ON r.session_id = d.session_id' : ''} WHERE d.day >= ? ${where ? `AND ${where}` : ''} GROUP BY 1, 2`).all(from, ...args);
  return mergeAccounts(rows);
}

export function mergeAccounts(rows) {
  const m = new Map();
  for (const r of rows) {
    const name = accountName(r.provider, r.account);
    const a = m.get(name) || { name, tokens: 0, cost: 0 };
    a.tokens += r.tokens || 0;
    a.cost += r.cost || 0;
    m.set(name, a);
  }
  return [...m.values()].filter((a) => a.tokens > 0).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
}

// What a task has used in all: its own session, its helpers and workers, its Ask, and the runs
// of any scheduled check attached to it while attached.
export function taskUsage(db, taskId) {
  const own = db.prepare("SELECT COUNT(*) AS runs, COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(cost), 0) AS cost FROM runs WHERE owner_kind = 'task' AND owner_id = ?").get(taskId);
  const accts = db.prepare("SELECT ru.provider, ru.account, SUM(ru.inp + ru.outp + ru.cr + ru.cw) AS tokens, SUM(ru.cost) AS cost FROM run_usage ru JOIN runs r ON r.session_id = ru.session_id WHERE r.owner_kind = 'task' AND r.owner_id = ? GROUP BY 1, 2").all(taskId);
  const checks = db.prepare(`SELECT COALESCE(SUM(r.tokens), 0) AS tokens, COALESCE(SUM(r.cost), 0) AS cost, COUNT(*) AS runs FROM workers w
    JOIN runs r ON r.job_id = w.source_id AND r.started_at >= (w.started_at - 60000) / 1000.0 AND (w.ended_at IS NULL OR r.started_at <= w.ended_at / 1000.0)
    WHERE w.task_id = ? AND w.kind = 'cron_job'`).get(taskId);
  return { runs: own.runs, tokens: own.tokens + checks.tokens, cost: own.cost + checks.cost, accounts: mergeAccounts(accts), checks };
}

// Lifetime usage per task for list rows: Map(task id -> cost).
export function taskCosts(db, ids) {
  if (!ids.length) return new Map();
  const out = new Map();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    for (const r of db.prepare(`SELECT owner_id, SUM(cost) AS cost, SUM(tokens) AS tokens FROM runs WHERE owner_kind = 'task' AND owner_id IN (${part.map(() => '?').join(',')}) GROUP BY owner_id`).all(...part)) out.set(r.owner_id, r);
  }
  return out;
}

// A routine's usage over a period, and per run (lifetime of each run).
export function routineUsage(db, typeId, period = '7d', nowSec = Date.now() / 1000) {
  const from = periodStart(period, nowSec);
  const tot = db.prepare("SELECT COALESCE(SUM(d.tokens), 0) AS tokens, COALESCE(SUM(d.cost), 0) AS cost, COUNT(DISTINCT d.session_id) AS runs FROM usage_days d JOIN runs r ON r.session_id = d.session_id WHERE r.owner_kind = 'routine' AND r.owner_id = ? AND d.day >= ?").get(typeId, from);
  return { ...tot, accounts: usageByAccount(db, period, nowSec, "r.owner_kind = 'routine' AND r.owner_id = ?", typeId) };
}

// A run (root session) with everything under it: its own figures plus its helpers' and continuations'.
export function runTree(db, sid) {
  const run = db.prepare('SELECT * FROM runs WHERE session_id = ?').get(sid);
  if (!run) return null;
  const tree = db.prepare('SELECT COALESCE(SUM(tokens), 0) AS tokens, COALESCE(SUM(cost), 0) AS cost, COUNT(*) AS n FROM runs WHERE root_id = ? OR session_id = ?').get(sid, sid);
  const accts = db.prepare('SELECT ru.provider, ru.account, SUM(ru.inp + ru.outp + ru.cr + ru.cw) AS tokens, SUM(ru.cost) AS cost FROM run_usage ru JOIN runs r ON r.session_id = ru.session_id WHERE r.root_id = ? OR r.session_id = ? GROUP BY 1, 2').all(sid, sid);
  return { run, tokens: tree.tokens, cost: tree.cost, sessions: tree.n, accounts: mergeAccounts(accts) };
}

// Runs going right now (see LIVE_SQL), newest first. Tasks are not here: the app knows those itself.
export function liveRuns(db, nowSec = Date.now() / 1000) {
  // LIVE_SQL in two parts, each read through its own small index (runs_state_running, runs_open_active).
  return db.prepare(`SELECT * FROM runs WHERE owner_kind != 'task' AND state = 'running'
    UNION ALL SELECT * FROM runs WHERE owner_kind != 'task' AND state IS NULL AND ended_at IS NULL AND COALESCE(last_active, started_at) >= ?
    ORDER BY started_at DESC`).all(nowSec - LIVE_SEC);
}

// Lifetime cost per run for a list of run ids, including their helpers: Map(sid -> {tokens, cost}).
export function runCosts(db, sids) {
  const out = new Map();
  for (let i = 0; i < sids.length; i += 400) {
    const part = sids.slice(i, i + 400);
    const marks = part.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT root_id AS sid, SUM(tokens) AS tokens, SUM(cost) AS cost FROM runs WHERE root_id IN (${marks}) GROUP BY root_id`).all(...part)) out.set(r.sid, r);
  }
  return out;
}

// The runs in a group of unlinked sessions (or the Ask box), newest first.
export function groupRuns(db, key, limit = 200) {
  return db.prepare('SELECT r.*, (SELECT SUM(tokens) FROM runs c WHERE c.root_id = r.session_id) AS tree_tokens, (SELECT SUM(cost) FROM runs c WHERE c.root_id = r.session_id) AS tree_cost FROM runs r WHERE r.owner_key = ? AND r.root_id = r.session_id ORDER BY COALESCE(r.last_active, r.started_at) DESC LIMIT ?').all(key, limit);
}

// A routine's last days at a glance: how often it ran, how often its quick check let it skip
// the agent, how often it woke and what came of it, and what it cost (usage_days).
// Hermes keeps about the latest 50 outcome files per routine (fewer runs than that is the whole record).
const HERMES_KEEPS = 45;
// Hermes keeps only a routine's latest outcome files, so before the app had been collecting for a
// week the record starts later than 7 days ago: 'since' is where it starts, and 'partial' says so.
// The cost is of the same window, so 'each time it woke' is like for like.
export function routineOutcomes(db, jobKeyValue, days = 7, nowSec = Date.now() / 1000, routineId = null) {
  const from = nowSec - days * DAY;
  const c = db.prepare(`SELECT COUNT(*) n, MIN(at) first, SUM(kind = 'skipped') skipped, SUM(kind = 'script') script, SUM(kind = 'quiet') quiet,
    SUM(kind = 'reported') reported, SUM(kind = 'failed') failed, MAX(prompt_chars) prompt_chars FROM routine_outcomes WHERE job_key = ? AND at >= ?`).get(jobKeyValue, from);
  const lastFail = db.prepare("SELECT at, error, status FROM routine_outcomes WHERE job_key = ? AND kind = 'failed' AND at >= ? ORDER BY at DESC LIMIT 1").get(jobKeyValue, from);
  const since = c.first || from;
  const partial = !!c.first && c.first > from + 6 * 3600 && c.n >= HERMES_KEEPS;
  const cost = routineId ? db.prepare("SELECT SUM(cost) c FROM runs WHERE owner_kind = 'routine' AND owner_id = ? AND started_at >= ? - 300").get(routineId, since).c || 0 : 0;
  return { ...c, n: c.n || 0, since, partial, cost, woke: (c.quiet || 0) + (c.reported || 0) + (c.failed || 0), lastFail: lastFail || null };
}
// Each routine's use in the last 7 days and the average of its last 10 runs (helpers included), for
// the Routines list and the Upcoming column. These were two statements over the whole run
// history (every routine run grouped by run and window-sorted, and every routine run joined to its
// daily use), about 0.4 s of the app's only thread on 35,000 routine runs, every 30 s, growing daily.
// Now: the week is read from the last 7 days of daily use only, a routine's last 10 runs from the top
// of its newest-first index (stopping at the 10th distinct run), and the refresh runs a few routines
// at a time between requests; the lists read the last result and never wait for it.
export const ROUTINE_COST_SQL = {
  week: `SELECT r.owner_id AS id, SUM(d.cost) AS week FROM usage_days d CROSS JOIN runs r INDEXED BY runs_routine_session ON r.session_id = d.session_id
    WHERE d.day >= ? AND r.owner_kind = 'routine' GROUP BY r.owner_id`,
  routines: 'SELECT id FROM task_types ORDER BY id',
  newest: "SELECT root_id FROM runs WHERE owner_kind = 'routine' AND owner_id = ? ORDER BY started_at DESC",
  rootCost: "SELECT SUM(cost) AS c FROM runs INDEXED BY runs_root WHERE root_id IS ? AND owner_kind = 'routine' AND owner_id = ?",
};
const LAST_RUNS = 10;
// The statements and steps of the routines' figures, on one connection (the app's own, or the
// worker's: routinecostworker.js).
function routineCostReads(db) {
  const week = db.prepare(ROUTINE_COST_SQL.week);
  const routines = db.prepare(ROUTINE_COST_SQL.routines);
  const newest = db.prepare(ROUTINE_COST_SQL.newest);
  const rootCost = db.prepare(ROUTINE_COST_SQL.rootCost);
  // The average over one routine's last 10 runs (a run = a root session and its helpers).
  const perRun = (id) => {
    const roots = [];
    const seen = new Set();
    for (const r of newest.iterate(id)) {
      if (seen.has(r.root_id)) continue;
      seen.add(r.root_id);
      roots.push(r.root_id);
      if (roots.length === LAST_RUNS) break; // ends the read: older runs are never touched
    }
    if (!roots.length) return null;
    let sum = 0;
    for (const root of roots) sum += rootCost.get(root, id).c || 0;
    return sum / roots.length;
  };
  const start = () => {
    const map = new Map();
    for (const r of week.all(periodStart('7d'))) map.set(r.id, { week: r.week, per_run: 0 });
    return { map, ids: routines.all().map((r) => r.id) };
  };
  const add = (map, id) => {
    const p = perRun(id);
    if (p != null) map.set(id, { ...(map.get(id) || { week: 0 }), per_run: p });
  };
  return { start, add };
}
// Every routine's figures in one go: Map(id -> { week, per_run }) and the outcomes by job.
export function routineCostFigures(db) {
  const { start, add } = routineCostReads(db);
  const s = start();
  for (const id of s.ids) add(s.map, id);
  return { map: s.map, outcomes: outcomesByJob(db) };
}
// On the app's own database file the figures are worked out in a worker on its own read-only
// connection: they read every routine's last runs and the week's use and outcomes, about
// 2,600 pages when the host has dropped them from its cache, and on the app's only thread that was
// a freeze of seconds on a busy disk (the first list after every restart did it all at once). The
// lists show the last figures, none until the first are in. A database in memory (tests) can't be
// opened twice: there it runs in place, a few routines at a time.
export function createRoutineCost(db, { ttlMs = 30_000, chunk = 25, now = () => Date.now(), log = console } = {}) {
  const { start, add } = routineCostReads(db);
  const file = db.memory ? null : db.name;
  let worker = null;
  let seq = 0;
  const waiting = new Map();
  const failAll = (e) => {
    for (const w of waiting.values()) w.reject(e);
    waiting.clear();
    worker = null;
  };
  const inWorker = () => new Promise((resolve, reject) => {
    if (!worker) {
      worker = new Worker(new URL('./routinecostworker.js', import.meta.url), { workerData: { file } });
      worker.unref();
      worker.on('message', ({ id, ok, value, error }) => {
        const w = waiting.get(id);
        if (!w) return;
        waiting.delete(id);
        if (ok) w.resolve(value);
        else w.reject(new Error(error));
      });
      worker.on('error', (e) => failAll(e));
      const self = worker;
      worker.on('exit', (code) => {
        if (worker === self) failAll(new Error(`routine costs worker exited (${code})`));
      });
    }
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ id, install: installSnapshot() });
  });
  const inPlace = async () => {
    await new Promise((ok) => setImmediate(ok)); // never inside the request that noticed it was stale
    const s = start();
    await new Promise((ok) => setImmediate(ok));
    const outcomes = outcomesByJob(db);
    for (let i = 0; i < s.ids.length; i += chunk) {
      await new Promise((ok) => setImmediate(ok));
      for (const id of s.ids.slice(i, i + chunk)) add(s.map, id);
    }
    return { map: s.map, outcomes };
  };
  const rc = {
    map: null,
    outcomes: null,
    at: 0,
    refreshing: null,
    // Everything at once, in place (tests).
    refreshNow() {
      const f = routineCostFigures(db);
      [rc.map, rc.outcomes, rc.at] = [f.map, f.outcomes, now()];
      return rc.map;
    },
    // Off the request: in the worker, or in place a few routines at a time; the old figures stay in
    // use until the new ones are in.
    refreshSoon() {
      if (rc.refreshing) return rc.refreshing;
      rc.refreshing = (async () => {
        let f;
        if (file) {
          try {
            f = await inWorker();
          } catch (e) {
            log.error?.(`routine costs worker: ${e.message}`);
            f = await inPlace();
          }
        } else f = await inPlace();
        [rc.map, rc.outcomes, rc.at] = [f.map, f.outcomes, now()];
      })()
        .catch((e) => log.error?.(`routine costs: ${e.message}`))
        .finally(() => {
          rc.refreshing = null;
        });
      return rc.refreshing;
    },
    get(id) {
      if (!rc.map) {
        if (file) {
          rc.refreshSoon();
          return undefined;
        }
        rc.refreshNow();
      } else if (now() - rc.at > ttlMs) rc.refreshSoon();
      return rc.map.get(id);
    },
    async close() {
      const w = worker;
      worker = null;
      if (w) await w.terminate();
    },
  };
  return rc;
}
// Every routine's week in one read, for the Routines list: Map(job_key -> counts). Read through the
// at index, so only the last 7 days of outcomes are touched, not every one ever kept.
export function outcomesByJob(db, days = 7, nowSec = Date.now() / 1000) {
  const from = nowSec - days * DAY;
  const rows = db.prepare(`SELECT job_key, COUNT(*) n, MIN(at) first, SUM(kind IN ('quiet', 'reported', 'failed')) woke, SUM(kind = 'reported') reported, SUM(kind = 'failed') failed
    FROM routine_outcomes INDEXED BY routine_outcomes_at WHERE at >= ? GROUP BY job_key`).all(from);
  return new Map(rows.map((r) => [r.job_key, { ...r, partial: r.first > from + 6 * 3600 && r.n >= HERMES_KEEPS }]));
}
// A routine's recent runs that did something (woke the agent, ran a script, or failed), newest
// first; skipped checks are only counted.
export function routineOutcomeRows(db, jobKeyValue, limit = 200) {
  return db.prepare("SELECT * FROM routine_outcomes WHERE job_key = ? AND kind != 'skipped' ORDER BY at DESC LIMIT ?").all(jobKeyValue, limit);
}
