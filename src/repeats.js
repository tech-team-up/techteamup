// Jobs that repeat (every morning, every Monday, or once at a later time), set up in a task and done in
// that task. TechTeamUp keeps the timetable and, when one is due, starts an ordinary turn of its task:
// nothing runs on an agent's own scheduler, where no task, person or team stands behind it. So every limit
// on the task holds by itself: who reads it, its person's access, its agent, the accounts and browser its
// team may use, and the taps its approvals need.
//
// A repeating job is always its task's owner's, because every turn that can follow one (a carry-on, a
// helper's results) runs with the owner's access. It is checked on every look, again in the moment its turn
// starts, and it stops for good, with the reason on the task, as soon as its person can't start work there
// any more. Only that person can start it again.
//
// Off unless REPEATING_JOBS=on.
import { getTaskById } from './db.js';
import { isAdmin, mayUseAgent, ownerIdOf, person, visibleWorkspaces, workerOf } from './people.js';
import { appClock } from './clock.js';
import { isPaused, pauseNote, ukWhen } from './pause.js';
import { ukParts, ukToMs } from './snooze.js';
import { noteChange, startsIn, team, teamsOn } from './teams.js';
import { names } from './names.js';
import { reasonIn, whatFixes } from './whydate.js';
import { pausedByHold, workHold } from './workhold.js';

export const EVERY = ['hour', 'day', 'weekday', 'week', 'month', 'once'];
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const HOUR = 3600_000;
// A start this much after its time is late, and its turn is told so. Sooner is only the look every few seconds.
const LATE_MS = 2 * 60_000;
// A one-off that could not start has no next time of its own, so it is tried again this much later.
const RETRY_MS = 30 * 60_000;
// How a start that was refused opens in `skipped` (failed): the job is not working, so it carries nothing.
const COULD_NOT = "Couldn't start";
const bad = (message, status = 400) => Object.assign(new Error(message), { status, answer: status === 403 });

export function setupRepeats(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS repeats (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER,
    what TEXT NOT NULL,
    rule TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'on' CHECK (status IN ('on', 'stopped', 'done')),
    why TEXT NOT NULL DEFAULT '',
    next_at INTEGER,
    due_at INTEGER,
    last_due INTEGER, -- when the start last handed over was due, so one that is lost is still due then
    sent_at INTEGER,
    last_at INTEGER,
    skipped TEXT NOT NULL DEFAULT '',
    held TEXT NOT NULL DEFAULT '',
    fixed_by TEXT NOT NULL DEFAULT '', -- a one-off: what outside fixes its date (whydate.js)
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS repeats_task ON repeats(task_id, status);
  -- Tasks a turn started by the timetable made: nobody has asked for anything on them until a person writes there.
  CREATE TABLE IF NOT EXISTS repeat_tasks (task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE);
  CREATE INDEX IF NOT EXISTS repeats_user ON repeats(user_id);`);
  const has = new Set(db.prepare('PRAGMA table_info(repeats)').all().map((c) => c.name));
  for (const c of ['held', 'fixed_by']) if (!has.has(c)) db.exec(`ALTER TABLE repeats ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  if (!has.has('last_due')) db.exec('ALTER TABLE repeats ADD COLUMN last_due INTEGER; UPDATE repeats SET last_due = sent_at');
}

// --- When ------------------------------------------------------------------------------------------
// A one-off set for a time that has gone: what came of it, the time now, and what to do instead.
function passed(at, nowMs, none = 'Nothing was booked', instead = 'Give a later time.') {
  const p = ukParts(nowMs);
  return Object.assign(bad(`${none}: ${ukWhen(at, nowMs)} has passed, and it is now ${pad(p.hour)}:${pad(p.minute)} (${appClock.label} time). ${instead}`), { answer: true });
}
const pad = (n) => String(n).padStart(2, '0');
// A checked rule from what an agent or a form gave: { every, n, days, day, time, on }.
export function ruleOf({ every, hours, days, day, time, date } = {}, nowMs = Date.now()) {
  if (!EVERY.includes(every)) throw bad(`Say how often: ${EVERY.join(', ')}.`);
  if (every === 'hour') {
    const n = hours == null || hours === '' ? 1 : Number(hours);
    if (!Number.isInteger(n) || n < 1 || n > 24) throw bad('Every how many hours: a whole number from 1 to 24.');
    return { every, n };
  }
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(time ?? '').trim());
  if (!m) throw bad('Give the time as HH:MM, e.g. 08:00.');
  const r = { every, time: `${pad(m[1])}:${m[2]}` };
  if (every === 'week') {
    const list = [].concat(days ?? []).flatMap((d) => String(d).split(',')).map((d) => d.trim().toLowerCase().slice(0, 3)).filter(Boolean);
    if (!list.length || list.some((d) => !DAYS.includes(d))) throw bad(`Say which days: ${DAYS.join(', ')}.`);
    r.days = DAYS.filter((d) => list.includes(d));
  }
  if (every === 'month') {
    r.day = Number(day);
    if (!Number.isInteger(r.day) || r.day < 1 || r.day > 31) throw bad('Say which day of the month, 1 to 31.');
  }
  if (every === 'once') {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? '').trim());
    const at = d && ukToMs(+d[1], +d[2], +d[3], +m[1], +m[2]);
    const p = d && ukParts(at);
    if (!d || p.month !== +d[2] || p.day !== +d[3]) throw bad('Give the date as YYYY-MM-DD.');
    if (at <= nowMs) throw passed(at, nowMs);
    r.date = d[0];
  }
  return r;
}
// The first time a rule falls after a moment, on the install's clock (so 08:00 stays 08:00 when the clocks
// change). A month too short for its day uses its last day.
export function nextAfter(rule, afterMs) {
  if (rule.every === 'hour') return Math.floor(afterMs / HOUR) * HOUR + rule.n * HOUR;
  const [h, min] = rule.time.split(':').map(Number);
  if (rule.every === 'once') {
    const [y, m, d] = rule.date.split('-').map(Number);
    const at = ukToMs(y, m, d, h, min);
    return at > afterMs ? at : null;
  }
  const p = ukParts(afterMs);
  if (rule.every === 'month') {
    for (let i = 0; i < 3; i++) {
      const last = new Date(Date.UTC(p.year, p.month + i, 0));
      const at = ukToMs(last.getUTCFullYear(), last.getUTCMonth() + 1, Math.min(rule.day, last.getUTCDate()), h, min);
      if (at > afterMs) return at;
    }
  }
  const on = rule.every === 'week' ? rule.days : rule.every === 'weekday' ? DAYS.slice(0, 5) : DAYS;
  for (let i = 0; i < 9; i++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    if (!on.includes(DAYS[(d.getUTCDay() + 6) % 7])) continue;
    const at = ukToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), h, min);
    if (at > afterMs) return at;
  }
  return null;
}
const nth = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;
const and = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l.at(-1)}` : l[0]);
export function ruleWords(r) {
  if (r.every === 'hour') return r.n === 1 ? 'Every hour' : `Every ${r.n} hours`;
  if (r.every === 'day') return `Every day at ${r.time}`;
  if (r.every === 'weekday') return `Every weekday at ${r.time}`;
  if (r.every === 'week') return `Every ${and(r.days.map((d) => DAY_NAMES[DAYS.indexOf(d)]))} at ${r.time}`;
  if (r.every === 'month') return `Every month on the ${nth(r.day)} at ${r.time}`;
  return `Once, ${ukWhen(ukToMs(...r.date.split('-').map(Number), ...r.time.split(':').map(Number)))}`;
}

// --- Whose, and whether it may still run -----------------------------------------------------------
const isTask = (t) => t && t.status !== 'chat' && !/^RUN-/i.test(t.ref || '');
// Why this person can't have a job repeat on a task, or null. lost: they no longer have the access they set
// it up with, so whatever it has going stops too.
export function repeatBlock(db, task, userId) {
  if (!task) return { why: 'its task is gone', lost: true };
  if (!isTask(task)) return { why: 'jobs repeat in a task, not in a chat', lost: false };
  if (userId != null) {
    const p = person(db, userId);
    if (!p || db.prepare('SELECT deleted_at FROM users WHERE id = ?').get(userId)?.deleted_at) return { why: 'the person who set it up no longer has a login', lost: true };
    if (ownerIdOf(db, task) !== p.id) return { why: `the task isn't ${p.label}'s any more`, lost: false };
    if (teamsOn(db)) {
      if (!startsIn(db, p.id).some((x) => x.brand_id === task.brand_id)) return { why: `${p.label} is no longer in ${team(db, task.brand_id)?.name || 'its workspace'}`, lost: true };
    } else if (!isAdmin(p) && !visibleWorkspaces(db, p)?.has(task.brand_id)) return { why: `${p.label} no longer has access to its workspace`, lost: true };
    const w = workerOf(db, task);
    if (w.type === 'agent' && !mayUseAgent(db, p, w.id)) return { why: `${p.label} can't use ${w.name} any more`, lost: true };
  } else if (task.owner_id != null) return { why: 'the task belongs to someone else now', lost: false };
  if (workerOf(db, task).type === 'person') return { why: 'a person works the task now', lost: false };
  return null;
}

// Whether nobody is behind what a task's turn is doing now: the timetable started it, or a turn it started
// made the task. A turn like that sets up no repeating job and hands the task to nobody, as the turns after
// it would then go on, or act with someone else's access, without a person ever asking.
export function unattended(db, taskId) {
  const last = db.prepare("SELECT kind FROM task_runs WHERE task_id = ? AND kind IN ('start', 'message', 'repeat') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(taskId)?.kind;
  return last === 'repeat' || (last !== 'message' && !!db.prepare('SELECT 1 FROM repeat_tasks WHERE task_id = ?').get(taskId));
}
export const madeUnattended = (db, taskId) => db.prepare('INSERT OR IGNORE INTO repeat_tasks (task_id) VALUES (?)').run(taskId);

// The turn's opening words. HEAD finds the job again from a turn's input, so the check just before a start
// needs nothing else carried along (a turn started again after a restart is checked too).
const HEAD = /^\[TechTeamUp\] Repeating job (\d+) \(/;
export const jobOfInput = (input) => Number(HEAD.exec(typeof input === 'string' ? input : '')?.[1]) || null;

// The installs whose timetable is on: with it off, a job left in the table starts nothing and carries nothing.
const timetables = new WeakSet();
// The jobs carrying a task's unfinished work: on, with their next run ahead. One stopped or done has none,
// and one overdue, held up or refused its last start can't be counted on (just due still counts: the next
// look starts it).
export function jobsAhead(db, taskId, nowMs = Date.now()) {
  if (!timetables.has(db)) return [];
  return db.prepare("SELECT * FROM repeats WHERE task_id = ? AND status = 'on' AND COALESCE(due_at, next_at) > ? ORDER BY COALESCE(due_at, next_at), id").all(taskId, nowMs - LATE_MS).filter((r) => !r.skipped.startsWith(COULD_NOT)).map((r) => {
    const rule = JSON.parse(r.rule);
    return { id: r.id, next: r.due_at ?? r.next_at, due: r.due_at != null, last: r.last_at || 0, once: rule.every === 'once', line: `${ruleWords(rule)}: ${r.what}`, why: r.fixed_by };
  });
}
// When a one-off last ran on the task: it carried the work until then.
export const lastOneOff = (db, taskId) => db.prepare("SELECT MAX(last_at) AS at FROM repeats WHERE task_id = ? AND status = 'done'").get(taskId).at || 0;
// The tasks with any job on, for the lists: the rest skip the lookups.
export const taskIdsWithJobs = (db) => (timetables.has(db) ? db.prepare("SELECT DISTINCT task_id FROM repeats WHERE status = 'on'").all().map((r) => r.task_id) : []);

export function createRepeats({ db, tasks, on = true, log = console, everyMs = 15_000, now = () => Date.now() }) {
  timetables[on ? 'add' : 'delete'](db);
  const row = (id) => db.prepare('SELECT * FROM repeats WHERE id = ?').get(Number(id));
  const rule = (r) => JSON.parse(r.rule);
  const label = (id) => person(db, id)?.label || '';
  const changed = (r) => tasks.changed(r.task_id);
  const set = (id, o) => db.prepare(`UPDATE repeats SET ${Object.keys(o).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...o, id });

  const view = (r) => ({
    id: r.id, what: r.what, rule: rule(r), when: ruleWords(rule(r)), status: r.status, why: r.why, skipped: r.skipped, fixed_by: r.fixed_by,
    next: r.status === 'on' ? r.next_at : null, next_words: r.status === 'on' && r.next_at ? ukWhen(r.next_at, now()) : '',
    due: r.status === 'on' && r.due_at != null, due_words: r.status === 'on' && r.due_at != null ? ukWhen(r.due_at, now()) : '', held: r.status === 'on' && r.due_at != null ? r.held : '', last_words: r.last_at ? ukWhen(r.last_at, now()) : '', user_id: r.user_id, who: label(r.user_id),
  });
  const forTask = (taskId) => (on ? db.prepare("SELECT * FROM repeats WHERE task_id = ? AND status != 'done' ORDER BY id").all(taskId).map(view) : []);

  // --- Setting up and changing -------------------------------------------------------------------
  const words = (what) => {
    const s = String(what ?? '').trim();
    if (!s) throw bad('Say what to do each time.');
    return s;
  };
  // agent: an agent asked, so a date well ahead says what fixes it. A person's own change in the app doesn't.
  const dateOf = (r) => (r.every === 'once' ? nextAfter(r, 0) : null);
  function add(task, userId, { what: given, fixed_by, ...when }, { agent = false } = {}) {
    const { text: what, reason } = agent ? reasonIn(given) : { text: given };
    const block = repeatBlock(db, task, userId);
    if (block) throw bad(`It can't repeat here: ${block.why}.`, 403);
    const text = words(what);
    const r = ruleOf(when, 0);
    const json = JSON.stringify(r);
    // Asked for twice (each turn reads the whole conversation again): there is still one of it.
    const same = db.prepare("SELECT * FROM repeats WHERE task_id = ? AND status = 'on' AND rule = ? AND what = ?").get(task.id, json, text);
    if (same) return view(same);
    if (nextAfter(r, now()) == null) throw passed(dateOf(r), now(), 'Nothing was booked', 'Give a later time. If the work is to be done now, do it now and book nothing.');
    const why = agent && r.every === 'once' ? whatFixes(fixed_by || reason, dateOf(r), { nowMs: now(), none: 'Nothing was booked', field: 'what' }) : '';
    const id = db.prepare('INSERT INTO repeats (task_id, user_id, what, rule, next_at, fixed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(task.id, userId ?? null, text, json, nextAfter(r, now()), why, now()).lastInsertRowid;
    log.log?.(`repeating job ${id} on ${task.ref}: ${ruleWords(r)}`);
    changed(row(id));
    return view(row(id));
  }
  const mine = (task, id) => {
    const r = row(id);
    if (!r || r.task_id !== task.id || r.status === 'done') throw bad('That repeating job has gone.', 404);
    return r;
  };
  function edit(task, userId, id, { what: given, fixed_by, ...when }, { agent = false } = {}) {
    const r = mine(task, id);
    const { text: what, reason } = agent ? reasonIn(given) : { text: given };
    const block = repeatBlock(db, task, userId);
    if (block) throw bad(`It can't be changed: ${block.why}.`, 403);
    // Only a new date, or only a new time: the rest of when stays as it was.
    const was = rule(r);
    if (when.every == null && Object.values(when).some((v) => v != null && v !== '')) when = { every: was.every, hours: was.n, days: was.days, day: was.day, time: was.time, date: was.date, ...when };
    const next = when.every == null ? was : ruleOf(when, 0);
    // The form, and many an agent, sends when along with new words. The same when again moves nothing: a run
    // that is due stays due, and it doesn't matter that its time has gone.
    const moved = JSON.stringify(next) !== r.rule;
    if (moved && nextAfter(next, now()) == null) {
      throw passed(dateOf(next), now(), 'Nothing was changed', agent
        ? "Give a later time. To change only the words, send id and what, with no date or time. If you are doing the work now, stop the job (id and stop true), so it doesn't run as well."
        : `Pick a later time. To change only the words, put the date and time back as they were.${r.status === 'on' ? " If it's being done now, press Stop." : ''}`);
    }
    // A new date needs its own reason; one that stays keeps the reason it has.
    const said = fixed_by || reason;
    let why = moved ? '' : r.fixed_by;
    if (next.every === 'once' && agent && (said || moved)) why = whatFixes(said, dateOf(next), { nowMs: now(), none: 'Nothing was changed', field: 'what' }) || why;
    else if (next.every === 'once' && moved) why = `${label(userId) || names.owner} set this date`.replace(/^the /, 'The ');
    set(r.id, { what: what == null ? r.what : words(what), rule: JSON.stringify(next), fixed_by: why, ...(moved ? { next_at: nextAfter(next, now()), due_at: null, last_due: null, held: '' } : {}) });
    changed(r);
    return view(row(r.id));
  }
  function stop(task, id, why) {
    const r = mine(task, id);
    set(r.id, { status: 'stopped', why, due_at: null, next_at: null, held: '' });
    changed(r);
    return view(row(r.id));
  }
  function start(task, userId, id) {
    const r = mine(task, id);
    const block = repeatBlock(db, task, userId);
    if (block) throw bad(`It can't start again: ${block.why}.`, 403);
    const at = nextAfter(rule(r), now());
    if (at == null) throw bad('Its time has passed. Change the date first.');
    set(r.id, { status: 'on', why: '', skipped: '', held: '', user_id: userId ?? null, next_at: at, due_at: null, sent_at: null });
    changed(r);
    return view(row(r.id));
  }
  function runNow(task, userId, id) {
    const r = mine(task, id);
    const block = repeatBlock(db, task, userId);
    if (block) throw bad(`It can't run: ${block.why}.`, 403);
    if (r.status !== 'on') throw bad('Start it again first.');
    // Pressed again while its run is going (the first answer was slow, or two screens): that is the run.
    const going = tasks.activeRun(task.id);
    const running = going?.kind === 'repeat' && jobOfInput(db.prepare('SELECT input FROM task_runs WHERE run_id = ?').get(going.run_id)?.input) === r.id;
    // Pressed by its person while all work is on hold: that lets the task through, as Run now in the line does. One
    // somebody paused stays paused, and a run of this job the hold cut off carries on instead of a second one.
    const t = getTaskById(db, task.id);
    const byHold = pausedByHold(t);
    const { active, run } = byHold ? pauseNote(t) : {};
    const cut = active && run === 'repeat' && jobOfInput(db.prepare("SELECT input FROM task_runs WHERE task_id = ? AND kind = 'repeat' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(task.id)?.input) === r.id;
    if (r.due_at == null && r.sent_at == null && !running && !cut) set(r.id, { due_at: now() });
    if (workHold(db)) {
      if (byHold) void tasks.resumeTask(task.ref).catch((e) => log.error(`run now ${task.ref}: ${e.message}`));
      else if (!isPaused(t)) tasks.runNow(task.ref);
    }
    void tick();
    return view(row(r.id));
  }

  // --- Running -----------------------------------------------------------------------------------
  // A question its owner hasn't answered never holds the job up: the turn works beside it and leaves it alone.
  const late = (r) => (now() - r.due_at >= LATE_MS ? ` Late: it was due ${ukWhen(r.due_at, now())} and was held up by ${r.held || 'TechTeamUp not running'}. Check it is still worth doing now, and say in the summary that it ran late.` : '');
  const after = (t) => (t.status === 'needs_you'
    ? `The task has a question ${label(ownerIdOf(db, t)) || 'its owner'} hasn't answered ("${t.needs}"), and it stays open exactly as it is: don't act on it or on any answer to it you expect, and leave out whatever depends on it. When this run is done, put what it found or did in the summary (task_update with ref and summary only) and in your reply. If this run needs a decision too, put the card up again with the open question and yours together.`
    : `When this run is done, send ${t.ref} for review with what this run found or did (notify false when there is nothing worth telling anyone), unless other work on the task is still to finish: then leave its status and put it in the summary. If all that is left is a step for somebody outside, it is Waiting on them, not Working or for review: read its status with task_get before you say what it is.`);
  const inputOf = (r, t) => `[TechTeamUp] Repeating job ${r.id} (${ruleWords(rule(r))}).${late(r)} ${label(r.user_id) || 'The task\'s owner'} set this up earlier and TechTeamUp has started it now; nobody has just written, so it is not a yes to anything and answers no question. Do it afresh with today's information, ${OPENS}${r.what}${CLOSES} don't set it up again. ${after(t)}${rule(r).every === 'once' ? '' : ' It runs again by itself, also once the task is approved.'}`;

  // Asked by the task service in the moment before a turn starts, after any wait in line.
  function stopsStart(input) {
    const id = jobOfInput(input);
    if (!id) return null;
    const r = row(id);
    if (!on || !r || r.status === 'stopped') return 'it has been stopped';
    return repeatBlock(db, getTaskById(db, r.task_id), r.user_id)?.why || null;
  }
  // Its turn may have waited in line since it was handed over: it does what the job says now.
  const [OPENS, CLOSES] = ['whatever the last run found:\n\n', '\n\nIt is already on the timetable:'];
  function asNow(input) {
    const r = row(jobOfInput(input));
    const [from, to] = [input.indexOf(OPENS), input.lastIndexOf(CLOSES)];
    return r && from > 0 && to > from ? input.slice(0, from) + OPENS + r.what + input.slice(to) : input;
  }
  // A turn of one that never reached the model (no AI account): it is due again.
  function again(input) {
    const id = jobOfInput(input);
    const r = id && row(id);
    if (r && r.status !== 'stopped') set(id, { due_at: r.last_due ?? now(), status: 'on' });
    return !!id;
  }
  // Its turn was refused, so trying again at once can't help: it says so on the task, and goes again at its
  // next time (a one-off a little later). It never just disappears.
  function failed(input, why) {
    const r = row(jobOfInput(input));
    if (!r || r.status === 'stopped') return;
    const t = getTaskById(db, r.task_id);
    const line = `${COULD_NOT} ${ukWhen(now(), now())}: ${why}`;
    log.error?.(`repeating job ${r.id} on ${t?.ref} didn't start: ${why}`);
    if (t && !r.skipped) tasks.tellOwner(t, `A repeating job couldn't start: ${why}`);
    set(r.id, { status: 'on', due_at: null, sent_at: null, held: '', skipped: line, next_at: r.next_at ?? now() + RETRY_MS });
    changed(r);
  }
  const isDue = (taskId) => !!db.prepare("SELECT 1 FROM repeats WHERE task_id = ? AND status = 'on' AND due_at IS NOT NULL").get(taskId);

  // Its person lost the access they set it up with. The job stops for good, and if one of its turns is what
  // the task is doing now, that stops too: whoever has the task now never carries it on without knowing.
  function lose(r, block) {
    const t = getTaskById(db, r.task_id);
    set(r.id, { status: 'stopped', why: block.why, due_at: null, next_at: null, sent_at: null, held: '' });
    log.log?.(`repeating job ${r.id} on ${t?.ref} stopped: ${block.why}`);
    if (!t) return;
    const last = db.prepare("SELECT kind FROM task_runs WHERE task_id = ? AND kind IN ('start', 'message', 'repeat') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(t.id);
    if (block.lost && t.status === 'working' && !isPaused(t) && (r.sent_at != null || last?.kind === 'repeat')) tasks.pause(t.ref, { note: `Its repeating job stopped: ${block.why}`, via: 'TechTeamUp' });
    tasks.tellOwner(t, `A repeating job stopped: ${block.why}`);
    if (teamsOn(db)) noteChange(db, null, `Repeating job on ${t.ref} stopped: ${block.why}`);
    changed(r);
  }

  const going = new Set(); // task ids whose turn is being started by this process
  // Handed to the task service: it has it (sent_at, on the clock task_runs keeps) until a turn is on record. A turn that gave way to the
  // person's own message, or was lost before it started, leaves neither, so it is due again.
  function settle(r) {
    if (r.sent_at == null || going.has(r.task_id)) return;
    const ran = db.prepare("SELECT MAX(created_at) AS at FROM task_runs WHERE task_id = ? AND kind IN ('repeat', 'continue') AND created_at >= ?").get(r.task_id, r.sent_at).at;
    if (ran) {
      set(r.id, { sent_at: null, last_at: ran, skipped: '', held: '', ...(r.next_at == null && r.due_at == null ? { status: 'done' } : {}) });
      return changed(r);
    }
    const t = getTaskById(db, r.task_id);
    if (/"kind":"repeat"/.test(t?.turn_pending || '')) return; // start-up is starting it again
    // Still due when it was, not when that start was lost. (Moved since: only its new time counts.)
    set(r.id, { sent_at: null, due_at: r.last_due ?? r.due_at });
    changed(r);
  }
  // Helpers its own last run started: a job never starts on top of itself. Other work's helpers don't hold it.
  const ownHelpers = (r) => db.prepare("SELECT created_at FROM workers WHERE task_id = ? AND kind != 'cron_job' AND status = 'running'").all(r.task_id)
    .some((w) => jobOfInput(db.prepare("SELECT input FROM task_runs WHERE task_id = ? AND kind IN ('start', 'message', 'repeat') AND created_at <= ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(r.task_id, w.created_at)?.input) === r.id);
  // What holds a due job up now, in words for the task page, the agent and the log; '' when it can.
  function heldBy(r, t, away) {
    if (away) return 'the task being put away';
    if (isPaused(t) && !pausedByHold(t)) return 'the pause on the task';
    if (isPaused(t) || tasks.onHold(t.id)) return 'the hold on all work'; // not when its owner let this task through
    if (t.ai_wait) return 'having no AI account to work with';
    if (t.sorting || t.start_pending || t.turn_pending || tasks.activeRun(t.id) || going.has(t.id)) return 'another turn of the task';
    if (tasks.queuedFor(t.id).length) return 'a message on the task, which goes first';
    if (ownHelpers(r)) return 'its own last run';
    return '';
  }

  function look(r) {
    const t = getTaskById(db, r.task_id);
    const block = repeatBlock(db, t, r.user_id);
    if (block) return void lose(r, block);
    settle(r);
    r = row(r.id);
    if (r.status !== 'on') return;
    const at = now();
    if (r.next_at != null && r.next_at <= at) {
      set(r.id, { due_at: r.due_at ?? r.next_at, next_at: nextAfter(rule(r), at) });
      r = row(r.id);
    }
    if (r.due_at == null || r.sent_at != null) return;
    // Put away or paused by a person: this time is missed, and the timetable goes on. (A one-off waits.)
    const away = t.deleted_at || db.prepare('SELECT archived_at FROM brands WHERE id = ?').get(t.brand_id)?.archived_at;
    const held = heldBy(r, t, away);
    if ((away || (isPaused(t) && !pausedByHold(t))) && r.next_at != null) {
      set(r.id, { due_at: null, held: '', skipped: `Missed ${ukWhen(r.due_at, at)}: the task was ${away ? 'put away' : 'paused'}` });
      return changed(r);
    }
    // It goes as soon as that is over: once, however many times came round. Until then the task says why.
    if (held) {
      if (held === r.held) return;
      set(r.id, { held });
      log.log?.(`repeating job ${r.id} on ${t.ref} is due (${ukWhen(r.due_at, at)}) and is held up by ${held}`);
      return changed(r);
    }
    going.add(t.id);
    const due = r.due_at;
    // The key is each start's own: the agent would answer one used again with the run that was lost.
    tasks
      .startRepeat(t, inputOf(r, t), `repeat-${r.id}-${due}-${at}`, () => set(r.id, { due_at: null, last_due: due, sent_at: Date.now() }))
      .catch((e) => log.error(`repeating job ${r.id} on ${t.ref}: ${e.message}`))
      .finally(() => {
        going.delete(t.id);
        const after = row(r.id);
        if (after && db.open) settle(after);
      });
  }
  // Whether a job on the timetable carries the task on from here, asked as one of its turns ends: its next
  // run is ahead, or it came due during that turn and starts now that nothing holds it up.
  const carries = (taskId) => jobsAhead(db, taskId, now()).length > 0
    || db.prepare("SELECT * FROM repeats WHERE task_id = ? AND status = 'on' AND due_at IS NOT NULL").all(taskId).some((r) => going.has(taskId) || !heldBy(r, getTaskById(db, taskId), false));
  let ticking = false;
  async function tick() {
    if (!on || ticking || !db.open) return;
    ticking = true;
    try {
      for (const r of db.prepare("SELECT * FROM repeats WHERE status = 'on' ORDER BY COALESCE(due_at, next_at), id").all()) {
        try {
          look(r);
        } catch (e) {
          log.error(`repeating job ${r.id}: ${e.message}`);
        }
      }
    } finally {
      ticking = false;
    }
  }

  if (on) tasks.repeatsBy({ stopsStart, asNow, again, failed, isDue, carries });
  let timer = null;
  return {
    on, add, edit, stop, start, runNow, tick, forTask, stopsStart,
    // Every one on or stopped, for the Routines page: the next to run first.
    listed: () => (on ? db.prepare("SELECT * FROM repeats WHERE status != 'done' ORDER BY status = 'on' DESC, COALESCE(due_at, next_at), id").all().map((r) => ({ ...view(r), task_id: r.task_id })) : []),
    // The next run of each one on, for the Upcoming tab.
    upcoming: () => (on ? db.prepare("SELECT * FROM repeats WHERE status = 'on' AND COALESCE(due_at, next_at) IS NOT NULL").all().map((r) => ({ ...view(r), task_id: r.task_id, next: r.due_at ?? r.next_at })) : []),
    startTimer() {
      if (!on) return;
      timer = setInterval(() => void tick(), everyMs);
      timer.unref?.();
      setTimeout(() => void tick(), 2000).unref?.();
    },
    stopTimer() {
      clearInterval(timer);
    },
  };
}
