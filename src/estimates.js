// How far through a Working task is, and when it should be back with the owner.
//
// A spell is one stretch of Working: from the moment a task starts (or comes back to Working after a
// question, a review or a wait) until it leaves Working again. Triggers on the tasks row open and close
// spells, so every path that changes a status (task_update, an answer, an approval, a hold) is covered
// without each one having to remember. A turn the owner starts on a Working task that had gone quiet
// (its last turn ended and nothing is running) starts a fresh spell too (restartIfIdle).
//
// Two sources of an estimate, both logged in estimates so they can be compared with what happened:
// - agent: the agent's own, given with task_update (estimate_minutes, steps_done, steps_total). Once
//   enough of its spells have ended, the time shown is corrected by how its estimates have turned out
//   (the median of actual over estimated time left, over its most recent spells).
// - history: what similar spells took. A routine run is compared with that routine's own latest runs,
//   from when their work began (not the time they waited in line for a slot);
//   anything else with past spells of the same kind (new work or a reply) and, when there are enough,
//   the same type of work, counted in work time (turns and helpers going, active_ms), so a spell parked
//   between scheduled checks doesn't count its idle hours. Only spells that have already had as much
//   work as this one count, so the estimate moves on as time passes rather than going stale.
// A third, steps, is logged but not shown: the step rate (time so far per step done, times the steps
// left) whenever the agent gives steps, so it can be checked against the agent's own figure.

// The limit on the agent's own estimate (task_update estimate_minutes), one home for the check and
// every text that tells an agent about it (the tool description, the run rule, the estimate nudge).
import { names } from './names.js';

export const ESTIMATE_MAX_MINUTES = 7 * 24 * 60;

// What estimate_minutes is for and what to do in the two cases agents get wrong: work already back
// with the owner (they sent 0) and work coming back more than a week away (they sent ~17 days).
export const estimateLimitRule = (owner) => `estimate_minutes is minutes above 0 and at most ${ESTIMATE_MAX_MINUTES} (one week), and only for work still Working. When the work is back with ${owner} (Needs you or review) or nothing is left, leave estimate_minutes out: never send 0. When it waits on someone outside (a person, a vendor, their dated event), that is Waiting (waiting_on, check_at, give_up_at) without estimate_minutes, not a long Working estimate. When our own scheduled job carries it to a date more than a week off, it stays Working: give ${ESTIMATE_MAX_MINUTES} and lower it as the date nears.`;

// The refusal for an estimate outside the limit, naming the right alternative for the case.
export function estimateRefusal(minutes, owner) {
  const m = Number(minutes);
  const start = 'Nothing in this update was applied:';
  const end = 'Send it again changed, not the same text.';
  if (!Number.isFinite(m)) return `${start} estimate_minutes must be minutes above 0 and at most ${ESTIMATE_MAX_MINUTES} (one week), not ${JSON.stringify(minutes)}. ${end}`;
  if (m <= 0) return `${start} estimate_minutes is ${m}, but it must be above 0 and at most ${ESTIMATE_MAX_MINUTES} minutes (one week). It is only for work still Working: when the work is back with ${owner} (Needs you or review) or nothing is left, leave estimate_minutes out of the update rather than sending 0. ${end}`;
  return `${start} estimate_minutes is ${m}, over the limit of ${ESTIMATE_MAX_MINUTES} minutes (one week). Work waiting on someone outside (a person, a vendor, their dated event) is Waiting: status "waiting" with waiting_on, check_at and give_up_at, and no estimate_minutes. Work our own scheduled job carries to a date more than a week off stays Working: give ${ESTIMATE_MAX_MINUTES} and lower it as the date nears. ${end}`;
}
export const estimateOk = (minutes) => { const m = Number(minutes); return m > 0 && m <= ESTIMATE_MAX_MINUTES; };

export const ESTIMATES_SCHEMA = `
CREATE TABLE IF NOT EXISTS spells (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  type_id INTEGER,
  work TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  end_status TEXT,
  backfill INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER
);
CREATE INDEX IF NOT EXISTS spells_task ON spells(task_id, ended_at);
CREATE INDEX IF NOT EXISTS spells_kind_end ON spells(kind, ended_at);
CREATE INDEX IF NOT EXISTS spells_end ON spells(ended_at);
CREATE TABLE IF NOT EXISTS estimates (
  id INTEGER PRIMARY KEY,
  spell_id INTEGER NOT NULL REFERENCES spells(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  made_at INTEGER NOT NULL,
  end_at INTEGER,
  steps_done INTEGER,
  steps_total INTEGER,
  samples INTEGER
);
CREATE INDEX IF NOT EXISTS estimates_spell ON estimates(spell_id, source, id);
`;

// The ends that count when estimates are compared with what happened: the work came back to the
// owner or went to wait on someone. A pause, or a quiet task the owner picked up again, says nothing
// about how long the work takes.
export const REAL_ENDS = ['needs_you', 'review', 'waiting', 'done'];
const REAL_ENDS_SQL = REAL_ENDS.map((s) => `'${s}'`).join(', ');
const NOW_SQL = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
const WORK_SQL = "COALESCE((SELECT group_concat(g.name, ',') FROM task_tags x JOIN tags g ON g.id = x.tag_id WHERE x.task_id = NEW.id AND g.kind = 'work'), '')";
const AT = (side = 'NEW') => `COALESCE(${side}.updated_at, OLD.updated_at, ${NOW_SQL})`;

// Made afresh on every start, so a changed trigger replaces the one an older build left.
const TRIGGERS = `
DROP TRIGGER IF EXISTS tasks_spell_status;
DROP TRIGGER IF EXISTS tasks_spell_new;
DROP TRIGGER IF EXISTS tasks_spell_pause;
CREATE TRIGGER tasks_spell_status AFTER UPDATE OF status ON tasks WHEN (OLD.status = 'working') != (NEW.status = 'working')
BEGIN
  UPDATE spells SET ended_at = ${AT()}, end_status = NEW.status, work = ${WORK_SQL} WHERE task_id = NEW.id AND ended_at IS NULL;
  INSERT INTO spells (task_id, kind, type_id, started_at)
    SELECT NEW.id, 'reply', NEW.task_type_id, ${AT()} WHERE NEW.status = 'working' AND COALESCE(NEW.paused_at, 0) = 0;
END;
CREATE TRIGGER tasks_spell_new AFTER INSERT ON tasks WHEN NEW.status = 'working'
BEGIN
  INSERT INTO spells (task_id, kind, type_id, started_at)
    VALUES (NEW.id, CASE WHEN NEW.ref LIKE 'RUN-%' THEN 'routine' ELSE 'new' END, NEW.task_type_id, COALESCE(NEW.created_at, NEW.updated_at, ${NOW_SQL}));
END;
CREATE TRIGGER tasks_spell_pause AFTER UPDATE OF paused_at ON tasks WHEN NEW.status = 'working' AND (COALESCE(OLD.paused_at, 0) > 0) != (COALESCE(NEW.paused_at, 0) > 0)
BEGIN
  UPDATE spells SET ended_at = ${NOW_SQL}, end_status = 'paused', work = ${WORK_SQL} WHERE task_id = NEW.id AND ended_at IS NULL;
  INSERT INTO spells (task_id, kind, type_id, started_at)
    SELECT NEW.id, 'reply', NEW.task_type_id, ${NOW_SQL} WHERE COALESCE(NEW.paused_at, 0) = 0;
END;
`;

const OWNER_KINDS = new Set(['start', 'message', 'resume']);

// Spells from before the log, rebuilt once from the turns, the cards and what each page showed, so
// the history estimate has something to go on from the first day. Each starts at a turn the owner
// started (a new task, a message, a resume) and ends at the first time the task was next shown as
// anything but Working. Open Working tasks get an open spell from their last such turn.
function backfill(db) {
  const tasks = db.prepare("SELECT id, ref, status, created_at, updated_at, task_type_id, paused_at FROM tasks WHERE status != 'chat' AND COALESCE(test, 0) = 0").all();
  const runs = new Map();
  for (const r of db.prepare('SELECT task_id, kind, created_at FROM task_runs ORDER BY created_at').all()) {
    if (!OWNER_KINDS.has(r.kind)) continue;
    if (!runs.has(r.task_id)) runs.set(r.task_id, []);
    runs.get(r.task_id).push(r);
  }
  const leaves = new Map();
  const leave = (id, at, status) => {
    if (!leaves.has(id)) leaves.set(id, []);
    leaves.get(id).push({ at, status });
  };
  for (const d of db.prepare('SELECT task_id, asked_at FROM decisions').all()) leave(d.task_id, d.asked_at, 'needs_you');
  for (const s of db.prepare(`SELECT task_id, shown_at, status FROM shown_log WHERE status IN (${REAL_ENDS_SQL})`).all()) leave(s.task_id, s.shown_at, s.status);
  for (const l of leaves.values()) l.sort((a, b) => a.at - b.at);
  const work = new Map();
  for (const w of db.prepare("SELECT x.task_id, g.name FROM task_tags x JOIN tags g ON g.id = x.tag_id WHERE g.kind = 'work'").all()) {
    work.set(w.task_id, work.has(w.task_id) ? `${work.get(w.task_id)},${w.name}` : w.name);
  }
  const add = db.prepare('INSERT INTO spells (task_id, kind, type_id, work, started_at, ended_at, end_status, backfill) VALUES (?, ?, ?, ?, ?, ?, ?, 1)');
  for (const t of tasks) {
    // A routine run is compared with its routine's own runs: only one going now needs a spell.
    if (/^RUN-/i.test(t.ref)) {
      if (t.status === 'working' && !(t.paused_at > 0)) add.run(t.id, 'routine', t.task_type_id, '', t.created_at, null, null);
      continue;
    }
    let until = 0;
    let last = null;
    for (const r of runs.get(t.id) || []) {
      if (r.created_at < until) continue;
      const end = (leaves.get(t.id) || []).find((x) => x.at > r.created_at + 1000);
      if (!end) {
        last = r;
        break;
      }
      add.run(t.id, r.kind === 'start' ? 'new' : 'reply', t.task_type_id, work.get(t.id) || '', r.created_at, end.at, end.status);
      until = end.at;
    }
    if (t.status === 'working' && !(t.paused_at > 0)) {
      add.run(t.id, last?.kind === 'start' ? 'new' : 'reply', t.task_type_id, work.get(t.id) || '', last?.created_at || t.updated_at || t.created_at, null, null);
    }
  }
}

export function setupEstimates(db, { getMeta, setMeta }) {
  db.exec(ESTIMATES_SCHEMA);
  // Work time of each ended spell, filled in once it has ended (createEstimates fillActive).
  if (!db.prepare('PRAGMA table_info(spells)').all().some((c) => c.name === 'active_ms')) db.exec('ALTER TABLE spells ADD COLUMN active_ms INTEGER');
  db.exec(TRIGGERS);
  if (getMeta(db, 'spells_seeded')) return;
  db.transaction(() => {
    backfill(db);
    setMeta(db, 'spells_seeded', '1');
  })();
}

// --- Figures ------------------------------------------------------------------------------------

const MIN = 60_000;
const sorted = (a) => [...a].sort((x, y) => x - y);
const at = (s, p) => s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * p)))];
export const median = (a) => (a.length ? at(sorted(a), 0.5) : null);

// Given how long similar work took (ms) and how long this has run, the likely end: among the ones
// that ran at least this long, the middle one. Too few of those: it has run longer than most.
export const ENOUGH = 6;
export const TAIL = 0.25;
// How many logged spells of a kind before the ones rebuilt from before the log stop counting.
export const LOGGED_ENOUGH = 40;
// Only the newest count, because how long work takes moves with the briefs, the models and how busy the
// host is: of the past spells of a kind the last HIST_RECENT, of a routine's own runs the last
// ROUTINE_RECENT (with so few, ROUTINE_LONGER of them having run this long is enough to go on).
export const HIST_RECENT = 200;
export const ROUTINE_RECENT = 10;
export const ROUTINE_LONGER = 3;
export function fromHistory(durations, elapsed, enough = ENOUGH) {
  const longer = sorted(durations.filter((d) => d > elapsed));
  if (!durations.length) return null;
  // Past three quarters of similar work, what is left is the long tail (work left waiting for days),
  // whose middle is no honest finish time: it says how unusual the wait is instead.
  if (longer.length < enough || longer.length < durations.length * TAIL) return { beyond: true, n: durations.length, share: 1 - longer.length / durations.length };
  return { total: at(longer, 0.5), low: at(longer, 0.25), high: at(longer, 0.75), n: longer.length };
}

// The correction applied to the agent's own estimates: how many times its estimated time left the
// work actually took, over its most recent spells (the first estimate in each, the one the owner sees
// first). Applied once there are enough to go on, and kept within sense. The band reaches down to
// 0.2 because the agent's estimates have run about three times long (a median of 0.3): at 0.5 the shown
// time stayed about 1.7 times too long. Only the newest BIAS_RECENT count, so once the agent corrects
// itself (it is told how its estimates ran) the factor follows within a day or so, not a month.
export const BIAS_MIN = 10;
export const BIAS_DAYS = 30;
export const BIAS_RECENT = 30;
export const BIAS_LOW = 0.2;
export const BIAS_HIGH = 4;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function createEstimates(db, { now = Date.now } = {}) {
  const openSpell = db.prepare('SELECT * FROM spells WHERE task_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1');
  const lastAgent = db.prepare("SELECT * FROM estimates WHERE spell_id = ? AND source = 'agent' AND end_at IS NOT NULL ORDER BY id DESC LIMIT 1");
  const lastSteps = db.prepare("SELECT * FROM estimates WHERE spell_id = ? AND source = 'agent' AND steps_total IS NOT NULL ORDER BY id DESC LIMIT 1");
  const histRow = db.prepare("SELECT id FROM estimates WHERE spell_id = ? AND source = 'history' LIMIT 1");
  const askedRow = db.prepare("SELECT 1 FROM estimates WHERE spell_id = ? AND source = 'asked' LIMIT 1");
  const addEstimate = db.prepare('INSERT INTO estimates (spell_id, source, made_at, end_at, steps_done, steps_total, samples) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const openNew = db.prepare('INSERT INTO spells (task_id, kind, type_id, started_at) VALUES (?, ?, ?, ?)');
  const closeAs = db.prepare('UPDATE spells SET ended_at = ?, end_status = ? WHERE id = ?');
  const endedRunSince = db.prepare("SELECT 1 FROM task_runs WHERE task_id = ? AND created_at >= ? AND status != 'running' LIMIT 1");
  const workersGoing = db.prepare("SELECT COUNT(*) AS n FROM workers WHERE task_id = ? AND status = 'running' AND kind != 'cron_job'");
  const turnGoing = db.prepare("SELECT 1 FROM task_runs INDEXED BY task_runs_running WHERE task_id = ? AND status = 'running' LIMIT 1");
  const workOf = db.prepare("SELECT g.name FROM task_tags x JOIN tags g ON g.id = x.tag_id WHERE x.task_id = ? AND g.kind = 'work'");
  const kindSamples = db.prepare(`SELECT started_at, ended_at, work, active_ms, backfill FROM spells WHERE kind = ? AND ended_at > ? AND end_status IN (${REAL_ENDS_SQL}) ORDER BY ended_at DESC LIMIT 3000`);
  const jobOf = db.prepare('SELECT cron_job_id FROM task_types WHERE id = ?');
  // Runs that woke the agent (a quick check that found nothing says nothing about how long the work
  // takes), from when the work began: a run due while every slot is taken waits in line first.
  const jobRuns = db.prepare(`SELECT COALESCE(began_at, started_at) AS began, ended_at FROM cron_runs WHERE cron_job_id = ? AND ended_at IS NOT NULL AND COALESCE(message_count, 1) > 0 ORDER BY started_at DESC LIMIT ${ROUTINE_RECENT}`);
  const runStart = db.prepare('SELECT COALESCE(began_at, started_at) AS began FROM cron_runs WHERE session_id = ?');
  const allJobRuns = db.prepare('SELECT COALESCE(began_at, started_at) AS began, ended_at FROM cron_runs WHERE ended_at IS NOT NULL AND started_at > ? AND COALESCE(message_count, 1) > 0 ORDER BY started_at DESC LIMIT 3000');
  const agentFirsts = db.prepare(`SELECT s.ended_at, e.made_at, e.end_at FROM spells s JOIN estimates e ON e.id = (SELECT MIN(id) FROM estimates WHERE spell_id = s.id AND source = 'agent' AND end_at IS NOT NULL)
    WHERE s.ended_at > ? AND s.end_status IN (${REAL_ENDS_SQL}) ORDER BY s.ended_at DESC`);
  // Spells still Working with an agent estimate: how long each has run against what it said so far.
  const agentOpen = db.prepare(`SELECT e.made_at, e.end_at FROM spells s JOIN estimates e ON e.id = (SELECT MIN(id) FROM estimates WHERE spell_id = s.id AND source = 'agent' AND end_at IS NOT NULL)
    WHERE s.ended_at IS NULL AND e.made_at > ?`);
  // Turns and non-cron workers of a task overlapping a stretch: its work time.
  const runsIn = db.prepare('SELECT created_at AS a, ended_at AS b, status FROM task_runs WHERE task_id = ? AND created_at < ? AND (ended_at IS NULL OR ended_at > ?)');
  const workersIn = db.prepare("SELECT COALESCE(started_at, created_at) AS a, ended_at AS b, status FROM workers WHERE task_id = ? AND kind != 'cron_job' AND COALESCE(started_at, created_at) < ? AND (ended_at IS NULL OR ended_at > ?)");
  const unfilled = db.prepare("SELECT id, task_id, started_at, ended_at FROM spells WHERE active_ms IS NULL AND ended_at IS NOT NULL AND kind != 'routine' LIMIT 20000");
  const setActive = db.prepare('UPDATE spells SET active_ms = ? WHERE id = ?');

  // Cached a few minutes: the history moves slowly and every list row asks.
  const cache = new Map();
  const cached = (key, ms, fn) => {
    const c = cache.get(key);
    if (c && now() - c.at < ms) return c.v;
    const v = fn();
    cache.set(key, { at: now(), v });
    return v;
  };
  const HIST_DAYS = 60;
  // How long a task had work going (a turn or a non-cron worker) between from and to, overlaps
  // counted once. A turn or worker still going counts up to `to`.
  function activeMs(taskId, from, to) {
    const spans = [];
    for (const r of [...runsIn.all(taskId, to, from), ...workersIn.all(taskId, to, from)]) {
      const b = r.b ?? (r.status === 'running' ? to : null);
      if (b == null) continue;
      const lo = Math.max(r.a, from);
      const hi = Math.min(b, to);
      if (hi > lo) spans.push([lo, hi]);
    }
    spans.sort((x, y) => x[0] - y[0]);
    let total = 0;
    let cur = null;
    for (const [a, b] of spans) {
      if (!cur || a > cur[1]) {
        if (cur) total += cur[1] - cur[0];
        cur = [a, b];
      } else cur[1] = Math.max(cur[1], b);
    }
    return cur ? total + cur[1] - cur[0] : total;
  }
  // Each ended spell's work time, worked out once (the first pass fills the whole history).
  function fillActive() {
    const rows = unfilled.all();
    if (rows.length) db.transaction(() => { for (const s of rows) setActive.run(activeMs(s.task_id, s.started_at, s.ended_at), s.id); })();
    return rows.length;
  }
  function samplesFor(kind, work) {
    const all = cached(`k:${kind}`, 10 * MIN, () => {
      fillActive();
      // A spell with no work in it (a task filed for later, answered elsewhere) says nothing either.
      const rows = kindSamples.all(kind, now() - HIST_DAYS * 86400_000).filter((s) => s.active_ms !== 0).map((s) => ({ d: s.active_ms ?? s.ended_at - s.started_at, work: s.work ? s.work.split(',') : [], rebuilt: s.backfill === 1 }));
      // Spells rebuilt from before the log ran about twice as long as the logged ones, so history
      // estimates drawn from them ran long. Once there are enough logged ones, they are left out.
      const logged = rows.filter((s) => !s.rebuilt);
      return (logged.length >= LOGGED_ENOUGH ? logged : rows).slice(0, HIST_RECENT);
    });
    const same = work.length ? all.filter((s) => s.work.some((w) => work.includes(w))) : [];
    return same.length >= 40 ? { list: same.map((s) => s.d), on: work.join(', ') } : { list: all.map((s) => s.d), on: '' };
  }
  function routineSamples(typeId) {
    const job = typeId && jobOf.get(typeId)?.cron_job_id;
    if (!job) return null;
    return cached(`r:${job}`, 5 * MIN, () => jobRuns.all(job).map((r) => (r.ended_at - r.began) * 1000).filter((d) => d >= 0));
  }
  // Every routine's finished runs in the last 60 days: what a routine with too few runs of its own is
  // compared with.
  function allRoutineSamples() {
    return cached('r:*', 10 * MIN, () => allJobRuns.all(Math.floor((now() - HIST_DAYS * 86400_000) / 1000)).map((r) => (r.ended_at - r.began) * 1000).filter((d) => d >= 0));
  }
  function bias() {
    return cached('bias', 10 * MIN, () => {
      const ratios = agentFirsts.all(now() - BIAS_DAYS * 86400_000)
        .filter((r) => r.end_at - r.made_at >= 2 * MIN && r.ended_at > r.made_at)
        .slice(0, BIAS_RECENT)
        .map((r) => (r.ended_at - r.made_at) / (r.end_at - r.made_at));
      // Finished spells alone leave out the long ones still going, so a spell still Working that has
      // already run past the median counts too: whenever it ends, its ratio will be above it.
      const mid = ratios.length ? median(ratios) : null;
      const open = mid == null ? [] : agentOpen.all(now() - BIAS_DAYS * 86400_000)
        .filter((r) => r.end_at - r.made_at >= 2 * MIN)
        .map((r) => (now() - r.made_at) / (r.end_at - r.made_at))
        .filter((x) => x > mid);
      const all = [...ratios, ...open];
      const raw = all.length ? median(all) : null;
      return { n: all.length, raw, factor: all.length >= BIAS_MIN ? clamp(raw, BIAS_LOW, BIAS_HIGH) : 1 };
    });
  }
  // One line for the agent on how its recent estimates ran, so it allows for it in the figure it
  // gives (the run rules and the estimate ask carry it). Empty until enough are checked, or when they
  // have run about right.
  function biasHint() {
    const b = bias();
    if (b.n < BIAS_MIN || b.raw == null || (b.raw >= 0.8 && b.raw <= 1.25)) return '';
    const x = (v) => (v >= 2 ? String(Math.round(v)) : String(Math.round(v * 10) / 10));
    const how = b.raw < 1
      ? `about ${x(1 / b.raw)} times too long: the work took about ${Math.round(b.raw * 100)}% of the time you gave`
      : `about ${x(b.raw)} times too short: the work took about ${x(b.raw)} times the time you gave`;
    return `Your last ${b.n} checked estimates ran ${how}, so allow for that in the figure you give.`;
  }

  // The spell a Working task is in; one is opened for a Working task that has none (it was Working
  // before spells were kept, or its spell was closed by a pause it has since come out of).
  function spellOf(task) {
    if (!task || task.status !== 'working') return null;
    const s = openSpell.get(task.id);
    if (s) return s;
    if (task.paused_at > 0) return null;
    const id = openNew.run(task.id, /^RUN-/i.test(task.ref || '') ? 'routine' : 'reply', task.task_type_id ?? null, now()).lastInsertRowid;
    return openSpell.get(task.id) || { id, task_id: task.id, kind: 'reply', started_at: now() };
  }

  // A turn the owner starts on a Working task that had gone quiet (a turn ended inside this spell,
  // no other turn is going, no helper is running) is a new stretch of waiting for them: a new spell.
  // A turn that starts while work is still going joins the spell it is in.
  function restartIfIdle(task, kind, { busy = false, at: when = now() } = {}) {
    if (!OWNER_KINDS.has(kind) || busy || task?.status !== 'working') return;
    const s = openSpell.get(task.id);
    if (!s) return void spellOf(task);
    if (!endedRunSince.get(task.id, s.started_at) || workersGoing.get(task.id).n) return;
    db.transaction(() => {
      closeAs.run(when, 'restarted', s.id);
      openNew.run(task.id, s.kind === 'routine' ? 'routine' : 'reply', s.type_id, when);
    })();
  }

  // The agent's own estimate (task_update). Only for a Working task: once it has left Working the
  // spell is over.
  function record(task, { minutes, steps_done, steps_total } = {}) {
    const has = (v) => v != null && v !== '';
    if (!has(minutes) && !has(steps_done) && !has(steps_total)) return null;
    let m = null;
    if (has(minutes)) {
      m = Number(minutes);
      if (!estimateOk(m)) throw new Error(estimateRefusal(minutes, names.owner));
    }
    let done = null;
    let total = null;
    if (has(steps_total) || has(steps_done)) {
      total = Number(steps_total);
      done = Number(steps_done ?? 0);
      if (!Number.isInteger(total) || total < 1 || total > 1000 || !Number.isInteger(done) || done < 0 || done > total) {
        throw new Error(`Nothing in this update was applied: steps_done and steps_total go together as whole numbers, steps_total 1 to 1000 and steps_done 0 to steps_total (got ${steps_done ?? 'none'} of ${steps_total ?? 'none'}). Send it again changed, not the same text.`);
      }
    }
    const s = spellOf(task);
    if (!s) return { recorded: false, why: `${task.ref} is not Working, so there is nothing to estimate.` };
    // Steps without a new time keep the last time given; a time without steps keeps the last steps.
    const prevTime = m == null ? lastAgent.get(s.id) : null;
    const prevSteps = total == null ? lastSteps.get(s.id) : null;
    addEstimate.run(s.id, 'agent', now(), m != null ? now() + Math.round(m * MIN) : prevTime?.end_at ?? null, done ?? prevSteps?.steps_done ?? null, total ?? prevSteps?.steps_total ?? null, null);
    // The step rate, logged to be measured (not shown): time so far per step done, times the steps left.
    if (done >= 1 && total > done) addEstimate.run(s.id, 'steps', now(), now() + Math.round(((now() - s.started_at) * (total - done)) / done), done, total, null);
    return { recorded: true };
  }

  // What the task's page and its row show: how far along (0-100, or null when it can't be said),
  // when it should be done, and what that rests on. Null when there is nothing to show.
  function view(task, { nowMs = now(), log = true } = {}) {
    if (!task || task.status !== 'working' || task.paused_at > 0 || task.global_held_since) return null;
    const s = openSpell.get(task.id) || (log ? spellOf(task) : null);
    if (!s) return null;
    let start = s.started_at;
    const agent = lastAgent.get(s.id);
    // Only while work is really going: a turn, a helper, a routine run, or the agent has said how
    // long it will be. A task left Working with nothing happening (a long campaign between its
    // scheduled checks) has no finish to show.
    const going = agent || s.kind === 'routine' || task.start_pending || task.turn_pending || turnGoing.get(task.id) || workersGoing.get(task.id).n;
    if (!going) return null;
    const steps = lastSteps.get(s.id);
    const stepsPct = steps ? Math.round((100 * steps.steps_done) / steps.steps_total) : null;
    const out = { start, steps: steps ? { done: steps.steps_done, total: steps.steps_total } : null, stepsPct };
    if (agent) {
      const b = bias();
      const end = agent.made_at + Math.round((agent.end_at - agent.made_at) * b.factor);
      return { ...out, end, source: 'agent', factor: b.factor, measured: b.n, madeAt: agent.made_at };
    }
    let list;
    let on = '';
    let basis = 'similar';
    if (s.kind === 'routine') {
      list = routineSamples(s.type_id);
      basis = 'routine';
      const rs = task.run_session ? runStart.get(task.run_session) : null;
      if (rs?.began) start = Math.round(rs.began * 1000);
      // A routine with too few runs of its own is compared with the runs of every routine; only with
      // too few of those as well is there nothing to go on.
      if (list && list.length < ENOUGH) {
        const own = list.length;
        list = allRoutineSamples();
        if (list.length < ENOUGH) return { ...out, start, beyond: true, share: 0, n: own, source: 'history', basis: 'new-routine', on };
        const h = fromHistory(list, nowMs - start);
        if (!h) return null;
        if (h.beyond) return { ...out, start, beyond: true, share: h.share, n: h.n, own, source: 'history', basis: 'routines', on };
        const end = start + h.total;
        if (log && !histRow.get(s.id)) addEstimate.run(s.id, 'history', nowMs, end, null, null, h.n);
        return { ...out, start, end, low: start + h.low, high: start + h.high, n: h.n, own, source: 'history', basis: 'routines', on };
      }
    }
    if (!list?.length) {
      const work = workOf.all(task.id).map((w) => w.name);
      ({ list, on } = samplesFor(s.kind === 'new' ? 'new' : 'reply', work));
      basis = 'similar';
      // Past work is counted in work time, so this one is too: the clock starts as far back as it has
      // had work going, and a stretch parked between scheduled checks only counts while worked.
      start = nowMs - activeMs(task.id, s.started_at, nowMs);
    }
    const h = fromHistory(list, nowMs - start, basis === 'routine' ? ROUTINE_LONGER : ENOUGH);
    if (!h) return null;
    if (h.beyond) return { ...out, start, beyond: true, share: h.share, n: h.n, source: 'history', basis, on };
    const end = start + h.total;
    // The first history estimate of each spell is kept, so it can be compared with what happened.
    if (log && !histRow.get(s.id)) addEstimate.run(s.id, 'history', nowMs, end, null, null, h.n);
    return { ...out, start, end, low: start + h.low, high: start + h.high, n: h.n, source: 'history', basis, on };
  }

  // A Working task whose agent has not said how long this stretch will take (and has not been asked
  // in it yet): its open spell, or null. Routine runs are measured by their routine's own runs.
  function wantsEstimate(task) {
    if (!task || task.status !== 'working' || task.paused_at > 0 || /^RUN-/i.test(task.ref || '')) return null;
    const s = openSpell.get(task.id);
    if (!s || s.kind === 'routine' || lastAgent.get(s.id) || askedRow.get(s.id)) return null;
    return s;
  }

  // Asking the agent for its estimate, once per spell (logged as source 'asked', which no figure
  // reads). Returns what similar work took, for the agent to weigh against its own plan, or null when
  // there is nothing to ask.
  function askFor(task) {
    const s = wantsEstimate(task);
    if (!s) return null;
    addEstimate.run(s.id, 'asked', now(), null, null, null, null);
    const work = workOf.all(task.id).map((w) => w.name);
    const { list, on } = samplesFor(s.kind === 'new' ? 'new' : 'reply', work);
    const d = sorted(list);
    return { kind: s.kind === 'new' ? 'new' : 'reply', ran: activeMs(task.id, s.started_at, now()), n: d.length, on, hint: biasHint(), ...(d.length ? { median: at(d, 0.5), low: at(d, 0.25), high: at(d, 0.75) } : {}) };
  }

  // Estimated against actual, for the owner (Admin > Estimates) and for agents (estimates_report).
  function report({ days = 30 } = {}) {
    const since = now() - days * 86400_000;
    const rows = db.prepare(`SELECT s.id, s.task_id, s.kind, s.work, s.started_at, s.ended_at, s.end_status, t.ref, t.title,
        e.source, e.made_at, e.end_at, e.samples
      FROM spells s JOIN tasks t ON t.id = s.task_id
      JOIN estimates e ON e.id = (SELECT MIN(id) FROM estimates x WHERE x.spell_id = s.id AND x.source = 'agent' AND x.end_at IS NOT NULL)
        OR e.id = (SELECT MIN(id) FROM estimates x WHERE x.spell_id = s.id AND x.source = 'history')
        OR e.id = (SELECT MIN(id) FROM estimates x WHERE x.spell_id = s.id AND x.source = 'steps')
      WHERE s.ended_at > ? AND s.end_status IN (${REAL_ENDS_SQL}) ORDER BY s.ended_at DESC`).all(since);
    const b = bias();
    // The correction as it stood when each agent estimate was made (from the spells finished by
    // then), not today's: today's factor applied to last week's estimates says nothing about what was
    // shown. Spells still open at the time are not known afterwards, so they are left out here.
    const firsts = agentFirsts.all(since - BIAS_DAYS * 86400_000)
      .filter((r) => r.end_at - r.made_at >= 2 * MIN && r.ended_at > r.made_at);
    const factorAt = (t) => {
      const ratios = firsts.filter((r) => r.ended_at < t && r.ended_at > t - BIAS_DAYS * 86400_000)
        .slice(0, BIAS_RECENT).map((r) => (r.ended_at - r.made_at) / (r.end_at - r.made_at));
      return ratios.length >= BIAS_MIN ? clamp(median(ratios), BIAS_LOW, BIAS_HIGH) : 1;
    };
    const pairs = rows.map((r) => {
      const est = r.end_at - r.made_at;
      const act = r.ended_at - r.made_at;
      const kind = r.source === 'history' && r.kind === 'routine' ? 'routine' : r.source;
      const shownEst = r.source === 'agent' ? est * factorAt(r.made_at) : est;
      return { ref: r.ref, title: r.title, kind, spell: r.kind, started_at: r.started_at, made_at: r.made_at, estimated_end: r.made_at + shownEst, raw_end: r.end_at, ended_at: r.ended_at, end_status: r.end_status, est_minutes: est / MIN, shown_minutes: shownEst / MIN, actual_minutes: act / MIN };
    }).filter((p) => p.est_minutes > 0 && p.actual_minutes >= 0);
    const sum = (list, key = 'est_minutes') => {
      const ok = list.filter((p) => p[key] >= 0.5);
      if (!ok.length) return { n: 0 };
      const ratio = ok.map((p) => p.actual_minutes / p[key]);
      return {
        n: ok.length,
        median_ratio: Math.round(median(ratio) * 100) / 100,
        within_25: Math.round((100 * ratio.filter((x) => x >= 0.75 && x <= 1.25).length) / ok.length),
        within_50: Math.round((100 * ratio.filter((x) => x >= 0.5 && x <= 1.5).length) / ok.length),
        median_miss_minutes: Math.round(median(ok.map((p) => Math.abs(p.actual_minutes - p[key]))) * 10) / 10,
      };
    };
    const by = (k) => pairs.filter((p) => p.kind === k);
    const benchmarks = [];
    fillActive();
    for (const kind of ['new', 'reply']) {
      const all = kindSamples.all(kind, now() - HIST_DAYS * 86400_000);
      const groups = new Map([['All', all]]);
      for (const s of all) for (const w of (s.work || '').split(',').filter(Boolean)) groups.set(w, [...(groups.get(w) || []), s]);
      for (const [name, list] of groups) {
        if (list.length < 20) continue;
        const d = sorted(list.map((s) => (s.active_ms ?? s.ended_at - s.started_at) / MIN));
        benchmarks.push({ kind, work: name, n: d.length, median_minutes: Math.round(at(d, 0.5)), p25_minutes: Math.round(at(d, 0.25)), p75_minutes: Math.round(at(d, 0.75)) });
      }
    }
    benchmarks.sort((a, b2) => (a.kind === b2.kind ? (a.work === 'All' ? -1 : b2.work === 'All' ? 1 : b2.n - a.n) : a.kind === 'new' ? -1 : 1));
    return {
      days,
      correction: { factor: Math.round(b.factor * 100) / 100, raw: b.raw == null ? null : Math.round(b.raw * 100) / 100, from: b.n, applied: b.n >= BIAS_MIN, needs: BIAS_MIN, low: BIAS_LOW, high: BIAS_HIGH, recent: BIAS_RECENT },
      agent: { raw: sum(by('agent')), shown: sum(by('agent'), 'shown_minutes') },
      history: sum(by('history')),
      routine: sum(by('routine')),
      steps: sum(by('steps')),
      recent: pairs.filter((p) => p.kind !== 'steps').slice(0, 60),
      benchmarks,
    };
  }

  return { view, record, restartIfIdle, spellOf, report, bias, biasHint, activeMs, fillActive, wantsEstimate, askFor, clearCache: () => cache.clear() };
}
