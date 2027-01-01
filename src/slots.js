// Run slots: how many tasks have work going at once, and who goes next.
//
// A task holds a slot while anything is going for it: its turn, or any of its helpers and other
// workers (a task whose turn has ended but whose helpers are still working is still using the
// agent). The owner sets the limit (Runs and limits). A task that already holds a slot never waits for
// its own next turn; a task without one waits here in a visible line when every slot is taken.
//
// Who goes next: the task's priority first (high, normal, low), then the owner's own words (a
// task they asked for, a message, a resume) before work the app starts by itself (carry-ons, worker
// results, nudges, routines' notes, tasks filed with nobody's request), then whoever has waited longest. The owner can let one through now (Run now), or move a
// task up or down the line: its place is kept as a key (tasks.line_key) that survives a
// restart of the app, and a move past a task of another priority takes on that task's priority, so
// the priority shown always matches the order.
// Model capacity is owned by Hermes, including the approved provider fallback.
// An exhausted Claude usage reading is informational, never an admission hold at any priority.
// Only a real failed-request back-off is observed here; slots and owner pauses are unchanged.
// Reviews and other background starts never wait: when no slot is free they are told busy at once
// and their own scheduler tries again later.
//
// Routine runs take part too. A scheduled job's run asks for a slot before its agent
// starts (a Hermes run-slots plugin, over /api/slots/routine) and waits in this same line as
// work the app did not get from the owner (normal priority, behind the owner's own words). Once
// let through it holds a slot until it ends. The run polls while it waits and beats while it runs:
// a wait that stops polling leaves the line, and a hold that stops beating ends, so a run that
// died never keeps a slot.
//
// A restart of the app (every release) never lets more through than the limits. Who holds a slot,
// routine runs and helpers alike, is written down as it changes (meta.slot_holds) and taken up again
// at start, so a waiting run's next poll finds those slots taken. A waiting run's place is written
// down too (routine_line, tasks.line_key), so its next poll joins at the same place. Holds kept only
// in memory looked free after a restart: each release let up to a whole routine share more through.
// When the record can't be trusted (none yet, or the app was away so long that runs went ahead
// without asking), routine runs wait, and their slots stay kept, until everything running has had
// time to beat once (SETTLE_MS).
//
// Routine runs hold at most a set number of slots at once (one line, with
// routines capped at, say, 3 of 8), so the owner's work always has the rest. A routine run past that
// number keeps its place in the line but is skipped over: the tasks behind it go first, and it goes
// as soon as another routine run ends. Run now still lets it through. The owner sets the number
// next to the limit (Runs and limits).
//
// Those slots are KEPT for routines too: the routine number is always theirs.
// Tasks can hold more than the limit (the owner's own messages go at once, a task's next turn and
// helpers never wait), and when they filled the line routines got no slot at all: no scheduled job
// started for over an hour and the hourly inbox routine sat first in line. So a routine run under
// the routine number goes whatever the tasks hold, and tasks share the rest: a task goes while the
// tasks plus the routine slots in use (all of them, when a routine is waiting) stay under the
// limit. A routine slot nobody is using or waiting for is free for tasks.
//
// Hold all work (workhold.js): while the owner's switch is on, nothing in the line goes by
// itself, routine runs included, and a background start is told busy at once. Run now (forced)
// still lets one through, and holding() answers false for whatever the owner let through himself
// (a task he resumed, wrote on or filed from the Ask box; a routine run he let through). A routine
// run already holding a slot is told to stop at its next beat, and cancels itself.
//
// Every row in the line moves the same way, however it was created: the owner moves a
// routine run up or down exactly like a task. A routine run has no task row, so its place is kept
// in routine_line (key = routine:<session>) instead of tasks.line_key, and survives a restart the
// same way (the run's next poll rejoins at that place). A run the owner moved himself keeps the
// priority the move gave it: changing the routine's priority afterwards re-places its other
// waiting runs, never that one.

export const DEFAULT_LIMIT = 6;
export const MIN_LIMIT = 1;
export const MAX_LIMIT = 25;
export const PRIORITIES = ['high', 'normal', 'low'];
export const PRIORITY_LABELS = { high: 'High', normal: 'Normal', low: 'Low' };
const RANK = { high: 0, normal: 1, low: 2 };
const LIMIT_KEY = 'run_limit';
const ROUTINE_LIMIT_KEY = 'routine_limit';
export const DEFAULT_ROUTINE_LIMIT = 3;
// A waiting routine run polls about every 20s and a running one beats every minute.
export const ROUTINE_POLL_MS = 90_000;
export const ROUTINE_LEASE_MS = 180_000;
// Holds written down for the next start, and when this process was last known to be running.
const HOLDS_KEY = 'slot_holds';
const ALIVE_KEY = 'slots_alive_at';
const ALIVE_EVERY_MS = 30_000;
// Away longer than this, runs may have started without asking (Hermes' add-on goes ahead after 2
// minutes with no answer), so the written record is not the whole picture.
export const AWAY_MS = 90_000;
// Long enough for one beat of everything running (every 30 s), even when one was refused mid-restart.
export const SETTLE_MS = 60_000;
export const routineKey = (sessionId) => `routine:${sessionId}`;
export const isRoutineKey = (id) => typeof id === 'string' && id.startsWith('routine:');

export const priorityOf = (t) => (PRIORITIES.includes(t?.priority) ? t.priority : 'normal');

export function readLimit(db) {
  const v = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(LIMIT_KEY)?.value);
  return Number.isInteger(v) && v >= MIN_LIMIT && v <= MAX_LIMIT ? v : DEFAULT_LIMIT;
}

export function writeLimit(db, n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < MIN_LIMIT || v > MAX_LIMIT) throw new Error(`The limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT}.`);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(LIMIT_KEY, String(v));
  return v;
}

// How many slots routine runs may hold at once. Never more than the limit itself.
export function readRoutineLimit(db) {
  const v = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(ROUTINE_LIMIT_KEY)?.value);
  const n = Number.isInteger(v) && v >= MIN_LIMIT && v <= MAX_LIMIT ? v : DEFAULT_ROUTINE_LIMIT;
  return Math.min(n, readLimit(db));
}

export function writeRoutineLimit(db, n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < MIN_LIMIT || v > MAX_LIMIT) throw new Error(`The routine limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT}.`);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(ROUTINE_LIMIT_KEY, String(v));
  return v;
}

// Helper agents: how many may run at once in all, and how many for one task. The owner
// sets both on Runs and limits. A helper asks for its place before it starts: the agent's run-slots
// plugin asks /api/slots/helpers from delegate_task's pre-tool hook, so a helper that has to wait
// never holds up other tasks' helper starts (Hermes builds every helper under one lock). Helpers
// wait only on other helpers, never on the task line: the task asking already holds its own slot,
// so making it wait for tasks could leave every running task waiting on helpers that can never
// start. Running helpers still count against the run limit for tasks that have not started yet.
// The helper number defaults to the run limit (no limit of its own until the owner sets one); the
// per-task number defaults to 3, the number of helpers Hermes runs at once for one delegate call
// (delegation.max_concurrent_children), which the plugin keeps equal to it.
const HELPER_LIMIT_KEY = 'helper_limit';
const HELPERS_PER_TASK_KEY = 'helpers_per_task';
export const DEFAULT_HELPERS_PER_TASK = 3;
export const MAX_HELPERS_PER_TASK = 10;
// A place given to a delegate_task call is kept this long for its helpers to start (Hermes builds
// them within seconds; a call that never starts them gives the place back by itself).
export const HELPER_GRANT_MS = 120_000;
// The agent beats every 30 s with the helpers it has running: none for this long and its helpers
// are taken as ended (the agent stopped or restarted).
export const HELPER_LEASE_MS = 180_000;
// A helper that started but never showed in the agent's running list (queued behind its own
// delegate call's other helpers): its place goes after this long.
export const HELPER_UNSEEN_MS = 15 * 60_000;

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
export function readHelperLimit(db) {
  const v = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(HELPER_LIMIT_KEY)?.value);
  const limit = readLimit(db);
  return Math.min(intIn(v, MIN_LIMIT, MAX_LIMIT) ? v : limit, limit);
}
export function writeHelperLimit(db, n) {
  const v = Number(n);
  if (!intIn(v, MIN_LIMIT, MAX_LIMIT)) throw new Error(`The helper limit must be a whole number from ${MIN_LIMIT} to ${MAX_LIMIT}.`);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(HELPER_LIMIT_KEY, String(v));
  return v;
}
export function readHelpersPerTask(db) {
  const v = Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(HELPERS_PER_TASK_KEY)?.value);
  return Math.min(intIn(v, 1, MAX_HELPERS_PER_TASK) ? v : DEFAULT_HELPERS_PER_TASK, readHelperLimit(db));
}
export function writeHelpersPerTask(db, n) {
  const v = Number(n);
  if (!intIn(v, 1, MAX_HELPERS_PER_TASK)) throw new Error(`Helpers per task must be a whole number from 1 to ${MAX_HELPERS_PER_TASK}.`);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(HELPERS_PER_TASK_KEY, String(v));
  return v;
}

// The Claude allowance shown on Runs and limits, from the usage host's reading (usage.js); it is a
// reading only and never holds a task start. Low: no Claude account is free, or only one is left and it has under a fifth
// of its tightest window remaining (the week; Claude has no 5-hour session,
// so usage.js never passes one). null reading: not low (unknown is not low).
export const LOW_LEFT = 20;
export function allowance(u) {
  const accounts = (u?.accounts || []).filter((a) => a.claude);
  if (!accounts.length) return null;
  const free = accounts.filter((a) => !a.state);
  const left = (a) => Math.min(...[a.session?.remaining, a.week?.remaining].filter((x) => Number.isFinite(x)), 100);
  const next = free.find((a) => a.next) || free[0] || null;
  const low = !free.length || (free.length === 1 && left(free[0]) < LOW_LEFT);
  return { total: accounts.length, free: free.length, left: next ? left(next) : 0, pool: u?.pool ? Math.round(u.pool.remaining) : null, low, out: !free.length };
}

const busyError = (why) => Object.assign(new Error(`No free run slot (${why}).`), { status: 429, busy: true, slot: true });
const abortError = (signal) => signal?.reason instanceof Error ? signal.reason : Object.assign(new Error('The wait for a run slot was stopped.'), { name: 'AbortError' });

// holders(): ids of tasks holding a slot now (a running turn or a running worker), from the app's
// own records. usage(): the latest usage reading or null. onChange(taskId): a task's place in line
// changed (its page and the lists refresh).
export function createSlots({ db, holders, helpers = () => 0, helperTasks = () => [], usage = () => null, cooling = () => false, holding = () => false, onChange = () => {}, now = Date.now, tickMs = 5000, log = console }) {
  const waiters = [];
  // Let through but not yet recorded as running (the start request is on its way to Hermes).
  const reserved = new Map(); // taskId -> count
  let seq = 0;
  let timer = null;
  // While Hold all work is being switched off (keepLine): nobody in the line moves.
  let kept = false;

  // Routine runs: key -> { sessionId, jobId, typeId, title, href, since, beat } while
  // holding a slot, and key -> { meta, ctrl, polled, wait } while waiting in line.
  const routineHolds = new Map();
  const routineWaits = new Map();
  // Until then what is running is not all known (after a long time away): see start().
  let settleUntil = 0;
  const settling = () => now() < settleUntil;

  const limit = () => readLimit(db);
  const routineLimit = () => readRoutineLimit(db);
  // Usage gauges do not decide whether a configured provider fallback can answer.
  const noClaude = (taskId) => {
    try { return !!cooling(taskId); } catch { return false; }
  };
  // The hold is for tasks only (the owner asked about tasks): routine runs (meta) keep their own rules.
  const holdsTask = (meta, taskId) => !meta && noClaude(taskId);
  // Hold all work: this task, or routine run (meta), may not start by itself now.
  const allHeld = (taskId, meta) => {
    try { return !!holding(taskId, meta); } catch { return false; }
  };
  const heldAll = (w) => !w.forced && allHeld(w.taskId, w.meta);
  // Held for a reason of its own rather than Hold all work (its agent is paused): that reason.
  const heldWhy = (taskId, meta) => {
    try {
      const h = holding(taskId, meta);
      return typeof h === 'string' ? h : null;
    } catch {
      return null;
    }
  };
  try {
    db.prepare('DELETE FROM routine_line WHERE at < ?').run(now() - 86_400_000);
  } catch {
    // an older database without the table: nothing kept
  }

  function inUse() {
    const ids = new Set(holders());
    for (const id of reserved.keys()) ids.add(id);
    for (const id of routineHolds.keys()) ids.add(id);
    return ids;
  }
  const routinesIn = (used) => [...used].filter(isRoutineKey).length;
  // Every helper agent a task is running takes a slot too: a task counted once however many helpers
  // it ran, so a handful of busy tasks could run far more agents than the limit and overload the
  // agent host. The limit is agents at once, not tasks at once.
  // Helpers the agent has told us about (started or given a place) and helpers attached to tasks as
  // workers are mostly the same helpers seen two ways, so the higher of the two counts.
  const workerHelpers = () => { try { return Math.max(0, Number(helpers()) || 0); } catch { return 0; } };
  const helpersNow = () => Math.max(workerHelpers(), helpersHeld());
  const tasksIn = (used) => used.size - routinesIn(used) + helpersNow();
  // Routine slots tasks may not take now: the routine runs going, or the whole routine
  // number while a routine run is waiting for one.
  const keptForRoutines = (used) =>
    settling() ? Math.max(routineLimit(), routinesIn(used)) : Math.min(routineLimit(), routinesIn(used) + waiters.filter((w) => w.meta && !used.has(w.taskId) && !blockedByUsage(w)).length);
  // Whether there is a slot for this wait: routines in their kept share, tasks in the rest.
  const room = (w, used) => (w.meta ? !settling() && routinesIn(used) < routineLimit() : tasksIn(used) + keptForRoutines(used) < limit());
  // A routine run waiting while routines already hold their share of slots.
  const capped = (w, used) => !!w.meta && !w.forced && !used.has(w.taskId) && routinesIn(used) >= routineLimit();

  // A wait's key orders it within its priority: the owner's own words before the app's work, then
  // by when it joined; a task the owner moved keeps the key the move gave it (moveInLine).
  const OWNER_AHEAD = 1e13;
  const keyFor = (task, owner) => (Number.isFinite(task?.line_key) ? task.line_key : now() + (owner ? 0 : OWNER_AHEAD));
  const rank = (w) => [RANK[w.priority] ?? RANK.normal, w.key, w.seq];
  const before = (a, b) => {
    const x = rank(a);
    const y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return 0;
  };
  const blockedByUsage = (w) => !w.forced && (holdsTask(w.meta, w.taskId) || allHeld(w.taskId, w.meta));

  // on: the task joined the line. Off: it left; going (let through) or a pause also forgets its
  // place (the next time it waits it joins by priority and time again).
  function setWaiting(taskId, on, { forget = false, key = null, priority = 'normal' } = {}) {
    if (isRoutineKey(taskId)) {
      // A routine run has no task row: its kept place goes once it goes or leaves the line (a
      // routine run that leaves never comes back to it; the app stopping does not come here). Its
      // place is written as it joins, like a task's, so its first poll after a restart rejoins there.
      try {
        if (!on) db.prepare('DELETE FROM routine_line WHERE key = ?').run(taskId);
        else if (Number.isFinite(key)) db.prepare('INSERT OR IGNORE INTO routine_line (key, line_key, priority, moved, at) VALUES (?, ?, ?, 0, ?)').run(taskId, key, priority, now());
      } catch (e) {
        log.error?.(`routine line place: ${e.message}`);
      }
      return;
    }
    try {
      if (forget) db.prepare('UPDATE tasks SET slot_wait_since = NULL, line_key = NULL WHERE id = ?').run(taskId);
      // Its place is kept as it joins, so an app restart rejoins every wait at the same
      // place instead of re-numbering the line by start-up order.
      else if (on && Number.isFinite(key)) db.prepare('UPDATE tasks SET slot_wait_since = ?, line_key = COALESCE(line_key, ?) WHERE id = ?').run(now(), key, taskId);
      else db.prepare('UPDATE tasks SET slot_wait_since = ? WHERE id = ?').run(on ? now() : null, taskId);
    } catch (e) {
      log.error?.(`slot wait mark: ${e.message}`);
    }
  }

  // The line moved: every task in it is told, once, however many joins and departures came together.
  // Telling them at each one was the square of the line: 45 tasks carrying on at once announced over
  // a thousand changes, and every open page checks its sign-in again for each.
  const toTell = new Set();
  let telling = null;
  function tellLine() {
    if (kept) return; // told once, when it moves again (keepLine)
    for (const w of waiters) toTell.add(w.taskId);
    if (telling || !toTell.size) return;
    telling = setImmediate(() => {
      telling = null;
      const ids = [...toTell];
      toTell.clear();
      for (const id of ids) onChange(id);
    });
  }

  // Let waiting tasks through while slots are free, best first. Whether there is room comes before
  // whether the task is held: this runs at every start and end of a turn, and with the slots taken no
  // waiting task has to be read at all.
  function pump() {
    if (!waiters.length) return;
    waiters.sort(before);
    const used = inUse();
    let free = { task: room({ meta: null }, used), routine: room({ meta: {} }, used) };
    let moved = false;
    for (const w of [...waiters]) {
      if (kept && !w.forced) continue;
      const mine = used.has(w.taskId);
      if (w.forced || ((mine || (w.meta ? free.routine : free.task)) && !holdsTask(w.meta, w.taskId) && !heldAll(w))) {
        if (!mine) used.add(w.taskId);
        admit(w);
        free = { task: room({ meta: null }, used), routine: room({ meta: {} }, used) };
        moved = true;
      }
    }
    if (moved) tellLine();
  }

  // Hold all work is being switched off: the tasks it stopped join the line one by one, and until the
  // last has joined (on = false) nobody in it moves and nobody new goes past it, so the slots go in the
  // line's own order and not to whoever asked first. Run now and the owner's own words still go.
  function keepLine(on) {
    if (kept === !!on) return;
    kept = !!on;
    if (kept) return;
    pump();
    tellLine();
  }

  function admit(w) {
    waiters.splice(waiters.indexOf(w), 1);
    if (!waiters.some((x) => x.taskId === w.taskId)) setWaiting(w.taskId, false, { forget: true });
    w.signal?.removeEventListener?.('abort', w.onAbort);
    reserved.set(w.taskId, (reserved.get(w.taskId) || 0) + 1);
    onChange(w.taskId);
    w.resolve(release(w.taskId));
  }

  // Called once the run is recorded as running (or the start failed): the reservation ends.
  function release(taskId) {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (reserved.get(taskId) || 0) - 1;
      if (n > 0) reserved.set(taskId, n);
      else reserved.delete(taskId);
      pump();
    };
  }

  // Wait for a slot for task. owner: the owner's own words. background: never wait (busy at once).
  // Resolves with release(), to call once the run is recorded or failed to start.
  // force: the owner's own message on the task: it goes now, ahead of the line and past the
  // limit, like Run now, so a quick question is never answered behind long runs.
  function acquire(task, { owner = false, background = false, force = false, signal = null, onWait = null, meta = null } = {}) {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    // The owner pressed Run now on this task: kept on the task, so its next wait (a turn
    // cut by a Hermes restart and carried on, the app restarting) goes through at once too.
    // Like the button itself (runNow), a kept Run now also goes past the holds; other forced starts
    // (the owner's message, a restart carry-on) still wait out a hold.
    const keptRunNow = !meta && Number.isFinite(task?.run_now_at);
    if (keptRunNow) force = true;
    const used = inUse();
    const held = allHeld(task.id, meta);
    // Claude rate-limit back-off (ratelimit.js): nothing starts, not even the task's own next turn or the owner's message.
    const mine = !holdsTask(meta, task.id) && !held && (used.has(task.id) || force);
    const priority = priorityOf(task);
    const key = keyFor(task, owner);
    // Routines and tasks each go in their own share of the slots, so only a wait of the
    // same kind can be ahead; one held back by the rate-limit back-off is not ahead of anyone.
    // Asked only when there is a slot to take, and the wait's hold last: it reads that task.
    const overRoutines = capped({ taskId: task.id, meta, forced: force }, used);
    const fits = !kept && room({ taskId: task.id, meta }, used);
    const someoneAhead = !mine && fits && waiters.some((w) => w.taskId !== task.id && !!w.meta === !!meta && before(w, { priority, key, seq: Infinity }) < 0 && !blockedByUsage(w));
    if (mine || (fits && !someoneAhead && !holdsTask(meta, task.id) && !held)) {
      if (Number.isFinite(task?.line_key) && !waiters.some((w) => w.taskId === task.id)) setWaiting(task.id, false, { forget: true });
      reserved.set(task.id, (reserved.get(task.id) || 0) + 1);
      return Promise.resolve(release(task.id));
    }
    if (background) return Promise.reject(busyError(held ? heldWhy(task.id, meta) || 'all work is on hold' : holdsTask(meta, task.id) ? 'Claude rate-limit back-off' : overRoutines ? `routines hold ${routinesIn(used)} of ${routineLimit()}` : !fits ? `${used.size} of ${limit()} in use, ${keptForRoutines(used)} kept for routines` : 'others are waiting'));
    return new Promise((resolve, reject) => {
      const w = { taskId: task.id, ref: task.ref, priority, owner, key, seq: seq++, since: now(), forced: keptRunNow, signal, resolve, reject, meta };
      w.onAbort = () => {
        const i = waiters.indexOf(w);
        if (i < 0) return;
        waiters.splice(i, 1);
        // A pause forgets the place; the owner's message going instead, or the app stopping, keeps it.
        if (!waiters.some((x) => x.taskId === w.taskId)) setWaiting(w.taskId, false, { forget: !!signal?.reason?.paused });
        onChange(w.taskId);
        tellLine();
        reject(abortError(signal));
      };
      signal?.addEventListener?.('abort', w.onAbort, { once: true });
      waiters.push(w);
      waiters.sort(before);
      setWaiting(task.id, true, { key, priority });
      onChange(task.id);
      tellLine();
      try {
        onWait?.();
      } catch {
        // the caller's notice is best effort
      }
    });
  }

  // The line as shown: one entry per task (its best-placed wait), in order. Each wait's hold is
  // asked once (holding() reads the task) and the routine number once for the whole line: the line
  // is built for every page and list, so per-entry reads add up.
  const lineNow = () => {
    const used = inUse();
    return { used, cap: routineLimit(), routinesUsed: routinesIn(used) };
  };
  // One task's entry in the line, at its place (position counts tasks, not waits).
  function entryOf(w, position, { used, cap, routinesUsed }) {
    const claudeOut = !w.forced && holdsTask(w.meta, w.taskId);
    let hold = false;
    if (!w.forced) {
      try {
        hold = holding(w.taskId, w.meta);
      } catch {
        hold = false;
      }
    }
    // capped(w, used), with the routine number read once for the line.
    const isCapped = !!w.meta && !w.forced && !used.has(w.taskId) && routinesUsed >= cap;
    return { taskId: w.taskId, ref: w.ref, priority: w.priority, owner: w.owner, key: w.key, since: w.since, held: claudeOut || !!hold, claudeOut, allHeld: !!hold, heldBy: typeof hold === 'string' ? hold : null, routineCap: isCapped ? cap : 0, position, routine: w.meta || null };
  }
  function queue() {
    waiters.sort(before);
    const now = lineNow();
    const seen = new Set();
    const out = [];
    for (const w of waiters) {
      if (seen.has(w.taskId)) continue;
      seen.add(w.taskId);
      out.push(entryOf(w, out.length + 1, now));
    }
    for (const q of out) q.count = out.length;
    return out;
  }

  // One task's place in the line: the entry queue() gives it, asking only its own hold. Lists ask
  // this for every row (the Inbox's Now line, task_list), so building the whole line here asked every
  // wait's hold once per row: 50 working rows x 17 waits = 850 task reads, a 1 s freeze per Inbox
  // refresh.
  function placeOf(taskId) {
    waiters.sort(before);
    const seen = new Set();
    let found = null;
    for (const w of waiters) {
      if (seen.has(w.taskId)) continue;
      seen.add(w.taskId);
      if (!found && w.taskId === taskId) found = { w, position: seen.size };
    }
    if (!found) return null;
    const place = entryOf(found.w, found.position, lineNow());
    place.count = seen.size;
    return place;
  }

  // Which of these tasks wait in the line but are held there, as their entries in queue() say, asking
  // only their own holds. A card that steps aside for newer work asks this (db.js atWork), several times a
  // page: building the line for it read every waiting task each time.
  function heldAmong(taskIds) {
    const asked = new Set(taskIds);
    const held = new Set();
    waiters.sort(before);
    for (const w of waiters) {
      if (!asked.size) break;
      if (!asked.delete(w.taskId)) continue;
      if (!w.forced && (holdsTask(w.meta, w.taskId) || allHeld(w.taskId, w.meta))) held.add(w.taskId);
    }
    return held;
  }

  // Whether a run of this routine is waiting in line. The workers' poll asks it for every scheduled
  // check it follows (hundreds), so it looks at the waits alone and never builds the line.
  const routineWaiting = (jobId) => waiters.some((w) => w.meta?.jobId === jobId);

  // The owner moved a waiting task one place up or down the line. It swaps with its
  // neighbour; past a task of another priority it takes on that priority (the line is ordered by
  // priority first, so the priority shown matches the order). Then the whole line is numbered in its
  // new order and every place is kept (line_key), so the arranged order holds through a restart and
  // no two places tie (turns that rejoin together after a restart share a millisecond).
  // Returns the task's new place, or null when it is not waiting or already at that end.
  function moveInLine(taskId, dir) {
    const line = queue();
    const i = line.findIndex((q) => q.taskId === taskId);
    if (i < 0 || (dir !== 'up' && dir !== 'down')) return null;
    const j = dir === 'up' ? i - 1 : i + 1;
    const y = line[j];
    if (!y) return null;
    const order = line.map((q) => q.taskId);
    [order[i], order[j]] = [order[j], order[i]];
    const base = Math.floor(Math.min(...line.map((q) => q.key).filter(Number.isFinite), now()));
    const keys = new Map(order.map((id, k) => [id, base + k]));
    const prio = new Map();
    for (const w of waiters) {
      if (!keys.has(w.taskId)) continue;
      w.key = keys.get(w.taskId);
      if (w.taskId === taskId) w.priority = y.priority;
      prio.set(w.taskId, w.priority);
    }
    try {
      const setKey = db.prepare('UPDATE tasks SET line_key = ? WHERE id = ?');
      // A routine run keeps its place here; moved marks the run the owner moved himself.
      const setRoutine = db.prepare(`INSERT INTO routine_line (key, line_key, priority, moved, at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET line_key = excluded.line_key, priority = excluded.priority, moved = MAX(moved, excluded.moved), at = excluded.at`);
      db.transaction(() => {
        for (const [id, key] of keys) {
          if (isRoutineKey(id)) setRoutine.run(id, key, prio.get(id) || 'normal', id === taskId ? 1 : 0, now());
          else setKey.run(key, id);
        }
        if (!isRoutineKey(taskId)) db.prepare('UPDATE tasks SET priority = ? WHERE id = ?').run(y.priority, taskId);
      })();
    } catch (e) {
      log.error?.(`line move: ${e.message}`);
    }
    pump();
    for (const id of keys.keys()) onChange(id);
    return placeOf(taskId) || { taskId, position: 0, priority: y.priority };
  }

  // Keep a slot for a task whose turn just ended (a turn a Hermes restart cut off), so a
  // waiting task does not take it before the task's own carry-on asks. Returns release().
  function keep(taskId) {
    reserved.set(taskId, (reserved.get(taskId) || 0) + 1);
    return release(taskId);
  }

  // The owner let this task through now, whatever the limit.
  function runNow(taskId) {
    const ws = waiters.filter((w) => w.taskId === taskId);
    if (!ws.length) return false;
    for (const w of ws) w.forced = true;
    pump();
    return true;
  }

  // A task's priority changed: its waits move in the line.
  function reprioritise(taskId, priority) {
    for (const w of waiters) if (w.taskId === taskId) w.priority = priority;
    pump();
    tellLine();
  }

  function status() {
    expireRoutines();
    expireHelpers();
    const u = allowance(usage());
    const used = inUse();
    const routinesUsed = routinesIn(used);
    return {
      limit: limit(),
      used: used.size + helpersNow(),
      tasksUsed: used.size - routinesUsed,
      helpers: helpersNow(),
      helperLimit: readHelperLimit(db),
      helpersPerTask: readHelpersPerTask(db),
      helpersTopTask: busiestTask(),
      routineLimit: routineLimit(),
      routinesUsed,
      waiting: queue(),
      allowance: u,
      routines: [...routineHolds.values()],
    };
  }

  // --- Helper places ---
  // child session -> { taskId, parent, source, since, beat, seen } for each helper started;
  // grant id -> { taskId, parent, source, n, at } for places given to a delegate call whose helpers
  // have not started yet.
  const helperHolds = new Map();
  const helperGrants = new Map();
  let grantSeq = 0;

  // --- Holds written down ---
  // Every hold but its last beat, written when it changes, so the next start takes them all up.
  let written = null;
  function saveHolds() {
    const bare = (map) => [...map].map(([k, h]) => [k, { ...h, beat: undefined }]);
    const text = JSON.stringify({ routines: bare(routineHolds), helpers: bare(helperHolds), grants: [...helperGrants], grantSeq });
    if (text === written) return;
    try {
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(HOLDS_KEY, text);
      written = text;
    } catch (e) {
      log.error?.(`slots: holds not written down: ${e.message}`);
    }
  }
  const metaValue = (key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  // How long the app was away; null = it never wrote it down (a new install, or the first start with it).
  function awayFor() {
    const at = Number(metaValue(ALIVE_KEY));
    return at > 0 ? Math.max(0, now() - at) : null;
  }
  let aliveAt = 0;
  function markAlive() {
    if (now() - aliveAt < ALIVE_EVERY_MS) return;
    aliveAt = now();
    db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(ALIVE_KEY, String(aliveAt));
  }
  // What the last process left. Each gets its usual time to beat; after a long time away most have
  // ended, so they get only the time everything has to report in.
  function takeUpHolds() {
    try {
      const was = JSON.parse(metaValue(HOLDS_KEY) || 'null');
      if (!was) return;
      const long = (awayFor() ?? 0) > AWAY_MS;
      const beat = (lease) => (long ? now() - lease + SETTLE_MS : now());
      for (const [k, h] of was.routines || []) routineHolds.set(k, { ...h, beat: beat(ROUTINE_LEASE_MS) });
      for (const [k, h] of was.helpers || []) helperHolds.set(k, { ...h, beat: beat(HELPER_LEASE_MS) });
      for (const [k, g] of was.grants || []) helperGrants.set(k, g);
      grantSeq = Number(was.grantSeq) || 0;
      if (routineHolds.size || helperHolds.size) log.log?.(`slots: taken up from before the restart: ${plural(routineHolds.size, 'routine run', 'routine runs')}, ${plural(helperHolds.size, 'helper', 'helpers')}`);
    } catch (e) {
      log.error?.(`slots: holds from before the restart not read: ${e.message}`);
    }
  }
  takeUpHolds();
  function helpersHeld(taskId) {
    let n = 0;
    for (const h of helperHolds.values()) if (taskId === undefined || h.taskId === taskId) n++;
    for (const g of helperGrants.values()) if (taskId === undefined || g.taskId === taskId) n += g.n;
    return n;
  }
  function expireHelpers() {
    const t = now();
    let freed = false;
    for (const [id, g] of helperGrants) {
      if (t - g.at > HELPER_GRANT_MS) {
        helperGrants.delete(id);
        freed = true;
      }
    }
    for (const [sid, h] of helperHolds) {
      if (t - h.beat > HELPER_LEASE_MS) {
        helperHolds.delete(sid);
        log.log?.(`slots: helper ${sid} was not reported for ${Math.round((t - h.beat) / 1000)} s; its place is free`);
        freed = true;
      }
    }
    if (freed) {
      saveHolds();
      pump();
    }
    return freed;
  }
  // Places for n helpers of a delegate call made in parent (the agent session), for taskId (null:
  // not a task's, e.g. a chat or a routine run, which counts in the total only). All or nothing:
  // the call starts every helper it was given.
  function helperAsk({ parent = null, taskId = null, source = 'main', n = 1 } = {}) {
    expireHelpers();
    const want = Math.max(1, Math.floor(Number(n) || 1));
    const total = readHelperLimit(db);
    const perTask = readHelpersPerTask(db);
    // After a long time away the agent has not said yet which helpers it runs: the ones attached to
    // tasks as workers count meanwhile.
    const used = settling() ? helpersNow() : helpersHeld();
    const taskUsed = taskId == null ? 0 : Math.max(helpersHeld(taskId), settling() ? Number(attachedHelpers().find((w) => w.taskId === taskId)?.n) || 0 : 0);
    const answer = { used, limit: total, perTask, taskUsed, free: Math.max(0, total - used), taskFree: taskId == null ? null : Math.max(0, perTask - taskUsed) };
    let why = null;
    if (taskId != null && allHeld(taskId, null)) why = heldWhy(taskId, null) || 'all work is on hold';
    else if (used + want > total) why = `${plural(want, 'helper', 'helpers')} asked for with ${used} of ${total} already running`;
    else if (taskId != null && taskUsed + want > perTask) why = `${plural(want, 'helper', 'helpers')} asked for with this task already running ${taskUsed} of its ${perTask}`;
    if (why) return { ...answer, granted: false, why };
    const id = `g${++grantSeq}`;
    helperGrants.set(id, { taskId, parent, source, n: want, at: now() });
    saveHolds();
    pump();
    return { ...answer, granted: true, grant: id, used: used + want, taskUsed: taskUsed + want };
  }
  // A helper started: it takes one place given to its parent's delegate call (or, with none, one of
  // its own: a helper Hermes started without asking, e.g. one an agent resumed, still counts).
  function helperStart({ parent = null, child, source = 'main', taskId = null } = {}) {
    if (!child) return null;
    let task = taskId;
    for (const [id, g] of helperGrants) {
      if (g.source !== source || g.parent !== parent) continue;
      task = g.taskId;
      if (--g.n <= 0) helperGrants.delete(id);
      break;
    }
    const t = now();
    const had = helperHolds.get(child);
    // another agent's helper keeps its place under that agent
    if (had && had.source !== source) return null;
    helperHolds.set(child, { taskId: had?.taskId ?? task ?? null, parent, source, since: had?.since ?? t, beat: t, seen: had?.seen ?? false });
    saveHolds();
    return { taskId: helperHolds.get(child).taskId };
  }
  // The agent's list of helpers it has running now. A helper it listed before and no longer lists
  // has ended; one it has never listed keeps its place for HELPER_UNSEEN_MS (still queued). A listed
  // helper the app does not know (the app restarted while it ran) takes its place back, under the
  // task its parent session belongs to (parents: child -> parent, taskOf: parent -> task id).
  function helperBeat({ source = 'main', live = [], parents = {}, taskOf = () => null } = {}) {
    const t = now();
    const on = new Set(live.map(String));
    let freed = false;
    for (const sid of on) {
      if (helperHolds.has(sid)) continue;
      const parent = parents[sid] ? String(parents[sid]) : null;
      let taskId;
      try {
        taskId = parent ? taskOf(parent) ?? null : null;
      } catch {
        taskId = null;
      }
      helperHolds.set(sid, { taskId, parent, source, since: t, beat: t, seen: true });
    }
    for (const [sid, h] of helperHolds) {
      if (h.source !== source) continue;
      if (on.has(sid)) Object.assign(h, { beat: t, seen: true });
      else if (h.seen || t - h.since > HELPER_UNSEEN_MS) {
        helperHolds.delete(sid);
        freed = true;
      } else h.beat = t;
    }
    saveHolds();
    if (freed) pump();
    return { helpers: helpersHeld() };
  }
  // source: the agent asking (server.js helperSource). Each agent's helpers are kept apart, so one
  // agent's key never releases another's place. null = the app itself.
  function helperEnd({ child = null, grant = null, source = null } = {}) {
    const mine = (h) => !!h && (source == null || h.source === source);
    const had = (child && mine(helperHolds.get(child)) && helperHolds.delete(child)) || (grant && mine(helperGrants.get(grant)) && helperGrants.delete(grant));
    if (had) {
      saveHolds();
      pump();
    }
    return !!had;
  }
  // Helpers attached to tasks as workers, by task.
  function attachedHelpers() {
    try {
      return helperTasks() || [];
    } catch {
      return [];
    }
  }
  // The most helpers any one task has running or on their way now (the per-task line on Runs and limits).
  // Like the total, the higher of the helpers the agent reported and those attached to the task as
  // workers, task by task (an agent without the add-on reports none).
  function busiestTask() {
    const by = new Map();
    for (const h of helperHolds.values()) if (h.taskId != null) by.set(h.taskId, (by.get(h.taskId) || 0) + 1);
    for (const g of helperGrants.values()) if (g.taskId != null) by.set(g.taskId, (by.get(g.taskId) || 0) + g.n);
    let top = 0;
    for (const n of by.values()) top = Math.max(top, n);
    for (const w of attachedHelpers()) top = Math.max(top, Number(w.n) || 0);
    return top;
  }
  // The helpers going now, for Runs and limits: one entry per helper the agent told us about.
  const helperList = () => [...helperHolds.entries()].map(([sid, h]) => ({ sessionId: sid, taskId: h.taskId, since: h.since }));

  // --- Routine runs ---
  // meta: { sessionId, jobId, typeId, title, href }. Returns { key, admitted, wait }: wait settles
  // true once the run holds a slot (false if it left the line first).
  function routineAsk(meta) {
    expireRoutines();
    const key = routineKey(meta.sessionId);
    const held = routineHolds.get(key);
    if (held) {
      held.beat = now();
      return { key, admitted: true, wait: Promise.resolve(true) };
    }
    let w = routineWaits.get(key);
    if (!w) {
      const ctrl = new AbortController();
      w = { meta, ctrl, polled: now() };
      routineWaits.set(key, w);
      // Its kept place, when the line was arranged while it waited and the app restarted
      // since: the same place, and the moved priority when the owner moved this run himself.
      const kept = keptPlace(key);
      const priority = kept?.moved ? priorityOf(kept) : priorityOf(meta);
      w.wait = acquire({ id: key, ref: null, priority, line_key: kept?.line_key ?? null }, { owner: false, signal: ctrl.signal, meta }).then(
        (release) => {
          if (routineWaits.get(key) === w) routineWaits.delete(key);
          routineHolds.set(key, { ...meta, since: now(), beat: now() });
          saveHolds();
          release(); // the reservation becomes the hold
          onChange(key);
          return true;
        },
        () => {
          if (routineWaits.get(key) === w) routineWaits.delete(key);
          return false;
        },
      );
    }
    w.polled = now();
    return { key, admitted: false, wait: w.wait };
  }

  // A running routine run says it is still going. One the app does not know (it restarted while
  // the run went on) takes its slot back: it is running whatever the line says. So does one still in
  // the line here: only a running run beats, so it went ahead without an answer.
  // stop: all work is on hold and the owner did not let this run through, so the run cancels itself
  // (the agent's run-slots plugin); its release then frees the slot as usual.
  function routineBeat(meta) {
    const key = routineKey(meta.sessionId);
    const held = routineHolds.get(key);
    if (held) held.beat = now();
    else if (routineWaits.has(key)) {
      routineWaits.get(key).polled = now();
      runNow(key);
    } else {
      routineHolds.set(key, { ...meta, since: now(), beat: now() });
      saveHolds();
      onChange(key);
    }
    return { admitted: true, ...(routineHolds.has(key) && allHeld(key, routineHolds.get(key)) ? { stop: true } : {}) };
  }

  // The run ended (or gave up waiting): its slot, or its place in line, goes.
  function routineEnd(sessionId) {
    const key = routineKey(sessionId);
    const had = routineHolds.delete(key);
    const w = routineWaits.get(key);
    if (w) w.ctrl.abort(Object.assign(new Error('The routine run left the line.'), { name: 'AbortError' }));
    if (had) {
      saveHolds();
      onChange(key);
      pump();
    }
    return had || !!w;
  }

  const routineHeld = (key) => routineHolds.has(key);

  // The owner changed a routine's priority: its runs waiting in line move, except a run he moved
  // up or down himself: his move holds for that run.
  function routineReprioritise(typeId, priority) {
    const keys = new Set(waiters.filter((w) => w.meta && w.meta.typeId === typeId && !keptPlace(w.taskId)?.moved).map((w) => w.taskId));
    for (const w of waiters) if (keys.has(w.taskId)) w.meta = { ...w.meta, priority };
    try {
      const setPrio = db.prepare('UPDATE routine_line SET priority = ? WHERE key = ?');
      for (const k of keys) setPrio.run(priority, k);
    } catch (e) {
      log.error?.(`routine line priority: ${e.message}`);
    }
    for (const k of keys) reprioritise(k, priority);
    return keys.size;
  }

  // A routine run's kept place in the line, or null.
  function keptPlace(key) {
    try {
      return db.prepare('SELECT line_key, priority, moved FROM routine_line WHERE key = ?').get(key) || null;
    } catch {
      return null;
    }
  }

  // Waits that stopped polling leave the line; holds that stopped beating end.
  function expireRoutines() {
    const t = now();
    let freed = false;
    for (const w of routineWaits.values()) {
      if (t - w.polled > ROUTINE_POLL_MS) w.ctrl.abort(Object.assign(new Error('The routine run stopped asking.'), { name: 'AbortError' }));
    }
    for (const [key, h] of routineHolds) {
      if (t - h.beat <= ROUTINE_LEASE_MS) continue;
      routineHolds.delete(key);
      log.log?.(`slots: routine run ${h.sessionId} stopped beating; its slot is free`);
      onChange(key);
      freed = true;
    }
    if (freed) {
      saveHolds();
      pump();
    }
  }

  return {
    acquire,
    pump,
    keepLine,
    queue,
    placeOf,
    heldAmong,
    keep,
    runNow,
    reprioritise,
    moveInLine,
    status,
    helperAsk,
    helperStart,
    helperBeat,
    helperEnd,
    helperList,
    helpersHeld,
    expireHelpers,
    routineAsk,
    routineBeat,
    routineEnd,
    routineHeld,
    routineWaiting,
    routineReprioritise,
    expireRoutines,
    limit,
    routineLimit,
    // Whether Claude can take a turn now (false: no account free, or rate-limited).
    claudeOut: noClaude,
    // Workers end without telling us, and the usage reading changes: look again every few seconds.
    start() {
      if (timer) return;
      // Is what the last process wrote down the whole picture (above, a restart of the app)? With
      // nothing written, only an install no turn has run on yet has nothing going.
      const away = awayFor();
      if (away === null ? db.prepare('SELECT 1 FROM task_runs LIMIT 1').get() : away > AWAY_MS) settleUntil = now() + SETTLE_MS;
      markAlive();
      timer = setInterval(() => {
        try {
          markAlive();
          expireRoutines();
          expireHelpers();
          pump();
        } catch (e) {
          log.error?.(`slots: ${e.message}`);
        }
      }, tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
        aliveAt = 0;
        try {
          markAlive();
        } catch {
          // the database is already closed: the last mark stands
        }
      }
      clearImmediate(telling);
      telling = null;
      toTell.clear();
      for (const w of waiters.splice(0)) w.reject(Object.assign(new Error('The app is stopping.'), { name: 'AbortError' }));
    },
  };
}