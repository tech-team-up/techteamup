import { SEND_AGAIN } from './limits.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeCall } from '../public/describe.js';
import { hideInStep } from './stepsecrets.js';
import { names } from './names.js';
import { getTask, getMeta, setMeta } from './db.js';
import { isUnreachable } from './agents/shared.js';
import { ukWhen } from './pause.js';
import { isHostDown, isStopped } from './bridge.js';
import { UNIT_ID } from './procs.js';
import { PROCESS_BY_HAND } from './toolneeds.js';
import { parseToolCalls, parseArgs, unwrapCall } from './timeline.js';
import { cronRunState } from './cronsync.js';
import { heldNote, holdWait } from './heldwait.js';
import { appClock, zoned } from './clock.js';
import { noTask } from './unknownref.js';

// Workers: anything the assistant starts to do part of a task (a Hermes subagent, a
// Claude Code session, a Codex run, another Hermes session, or a scheduled check).
// Each shows as a sub-task (REF/n). Only an index lives here; the steps are always
// read from the worker's own log.

export const KINDS = ['hermes_subagent', 'claude_code', 'codex', 'hermes_session', 'cron_job', 'process'];
// A background process on the agent's host (usually `hermes -z` under nohup), by its PID. The
// old way of attaching one (hermes_session with id pid-<n>) still arrives from running agents.
export const PROCESS_ID = /^(?:pid[-:_ ]?)?(\d+)$/i;
// A Claude Code transcript or Codex session id: a bare id, never a path (it is looked up only in
// that tool's own folder).
export const BARE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// ...or by its systemd --user unit (`systemd-run --user` lanes), resolved to the unit's main PID.
export { UNIT_ID };
const unitCommand = (u) => `systemctl --user show ${u} -p MainPID --value`;
// A process on ANOTHER host (a release, build or test run there): its PID means nothing on the
// agent's host, which is the only one the app can read. It is attached through a local follower that
// ends when the remote process ends.
export const REMOTE_FOLLOWER = 'A process running on another host (e.g. a build server) can\'t be attached by its own PID or unit: its PID means nothing on the agent\'s host. Start a local follower on the agent\'s host as a background command, `ssh <host> \'tail --pid=<remote pid> -n +1 -f <remote log>\' > ~/.hermes/tmp/<task>/<name>.log 2>&1` (make the folder first, in its own command), and attach the follower\'s PID with kind process: it shows the remote output and ends when the remote process ends.';
const unitRefusal = (u, why) =>
  // Logged without the unit's name, so the same fault with another unit is the same error.
  Object.assign(new Error(`${why} If the unit runs on the agent's host, run \`${unitCommand(u)}\` there and attach again with kind process and id = that number (the unit's main process; its page shows the unit's journal). ${REMOTE_FOLLOWER} For a remote unit, <remote pid> is \`ssh <host> ${unitCommand(u)}\`. Send it changed, not the same id.`), { logged: why });
// An id naming another host ("buildhost:release.mjs ship x", "buildhost:4242", "alex@buildhost:4242").
const REMOTE_ID = /^(?:[\w.-]+@)?[a-z][\w.-]*:/i;
// A unit name given without its suffix ("nightly-ship-r1" for `systemd-run --user --unit=nightly-ship-r1`).
const BARE_UNIT = /^[A-Za-z0-9][A-Za-z0-9@_.-]*$/;
// An attach sent along with the start of its unit can be read before the unit is up, so the unit is
// looked for again after each of these waits (5 seconds in all) before it counts as not running.
const UNIT_WAITS_MS = [500, 1000, 1500, 2000];
// Nothing with that name is running. Nearly always the start failed, or the unit ended at once and
// `--collect` cleared it away, so those come first; another name, user or host comes last. The same
// id is right once it runs.
const notRunning = (unit) =>
  `either it hasn't started yet, or it has already ended (a unit started with systemd-run --collect is removed as soon as it ends). Read the output of the command that starts it, and \`journalctl --user -u ${unit} -n 30 --no-pager\` on the agent's host. If the start failed, start it again; if its work is already done, say so in the task and attach nothing.`;
const REMOTE_SHORT = 'For a process on another host, start a local follower as a background command, `ssh <host> \'tail --pid=<remote pid> -n +1 -f <remote log>\' > ~/.hermes/tmp/<task>/<name>.log 2>&1` (make the folder first), and attach the follower\'s PID.';
const NOT_YET = 'Don\'t send this again until it runs.';
// The host looked and has no such job running: the right answer to the agent, never a fault in the app.
const nothingRunning = (message) => Object.assign(new Error(message), { answer: true });
const unitNotFound = (u) =>
  nothingRunning(`"${u}" isn't running on the agent's host: ${notRunning(u)} ${NOT_YET} If it is running, its name differs or it belongs to another user: run \`${unitCommand(u)}\` as that user and attach the number it gives. ${REMOTE_SHORT} <remote pid> of a unit there is \`ssh <host> ${unitCommand(u)}\`.`);
const unitEnded = (u, active) =>
  nothingRunning(`"${u}" has no running main process (it is ${active || 'not running'}), so there is nothing to attach: ${notRunning(u)} ${NOT_YET}`);
// An id that is neither a PID nor a running unit: agents attached before the process existed
// ("PLACEHOLDER", "TBD") or gave a background command a name of their own.
const notRunningRefusal = (sid) =>
  new Error(`"${sid}" isn't a process PID or a running systemd --user unit of the agent's host, so there is nothing to follow. If it is a unit, ${/^[\w@.-]+$/.test(sid) ? notRunning(`${sid}.service`) : notRunning('<unit>')} If it is anything else, attach it only once it is running, with its real PID: the pid the terminal tool reports for a background command, or $! after starting it. A placeholder (PLACEHOLDER, TBD) or a name you gave it yourself can't be followed. ${NOT_YET} ${REMOTE_SHORT}`);
const remoteRefusal = (sid) =>
  new Error(`"${sid}" names a process on another host. ${REMOTE_FOLLOWER} Send it changed, not the same id.`);
// A process that started this long after the worker was attached can't be the one attached
// (the agent gets the PID after starting it; the margin covers the two hosts' clocks).
const PROCESS_CLOCK_MS = 60_000;
const IDLE_MS = 30 * 60_000; // no activity at all for this long: treat as over
const SETTLE_MS = 2 * 60_000; // a finished turn followed by this much quiet: finished
export const WORKER_TITLE_MAX = 200;
// How long a worker may be expected to take: a week.
export const EXPECTED_MAX_MINUTES = 7 * 24 * 60;
const RESULT_MAX = 20_000;
// When a helper's work comes back, the task gets a turn to act on it. Only endings this recent
// count, so an app restart or release never wakes a backlog of old tasks.
export const RESUME_WINDOW_MS = 2 * 3600_000;
// A background helper's results land in its parent session seconds after it ends; until then
// its ending alone doesn't wake the task (the results would arrive just after the turn started).
export const DELIVERY_GRACE_MS = 3 * 60_000;
// Tasks woken per pass: Hermes runs at most 10 runs at once across every task.
export const MAX_RESUMES = 2;
// Bump when the way a worker's state or times are read changes: at the next start every worker
// is read once more from its own record and settled again.
export const TIMES_VERSION = 1;
// A running worker with no sign of activity for this long reads as quiet, and its task gets a turn
// to look at it. Hermes' own stall limit for a helper busy in one tool call is 20 minutes
// (tools/async_delegation.py _STALE_IN_TOOL_SECONDS); its heartbeat comes at most a minute apart
// while a turn runs, long tool calls included, so 20 quiet minutes is well past normal.
export const QUIET_MS = 20 * 60_000;
// A worker the app has not read for this long (its poll failing, the agent's host not answering)
// is not judged at all: "no activity" would only mean the app stopped looking (one finished
// Claude Code worker whose transcript had been deleted could make every pass
// fail, so every helper read "no activity since it started" and nothing ending was noticed).
export const READ_STALE_MS = 5 * 60_000;
// A look that changed nothing gets one more, this long after the first, then no more: the worker
// line stays amber and the task's own status says what is happening.
export const ESCALATE_MS = 40 * 60_000;
// Past its expected time by this much before that alone is worth a turn (an estimate a few
// minutes out is not a fault; 23 of the Nov 2026 turns were 'under a minute over').
export const overrunSlack = (w) => Math.max(10 * 60_000, Math.round(0.25 * Math.max(0, (w.expected_end || 0) - (w.started_at || w.expected_end || 0))));
// The last time a pass read every worker through to the end; a wake window reaches back to it,
// so whatever ended while passes were failing (or the app was down) still wakes its task.
export const PASS_OK_KEY = 'worker_pass_ok_at';
const BACKLOG_MAX_MS = 24 * 3600_000;
export function resumeSince(db, now = Date.now()) {
  const ok = Number(getMeta(db, PASS_OK_KEY) || 0);
  const normal = now - RESUME_WINDOW_MS;
  return ok > 0 && ok - 10 * 60_000 < normal ? Math.max(ok - 10 * 60_000, now - BACKLOG_MAX_MS) : normal;
}
// A turn whose last heartbeat is older than the gateway's own start (with this much slack for the
// two clocks) was cut off by that restart: every Hermes turn runs inside the gateway.
const RESTART_SLACK_MS = 5_000;
// How a worker cut off by a Hermes restart is noted (and shown: "Cut off" instead of "Failed").
export const CUT_OFF = 'Cut off';
// A one-shot scheduled check whose time passed while its task was paused: it never ran and
// never will unless rescheduled. Its worker ends with this note, shown on its card and to the assistant.
export const MISSED = 'Missed:';
export const isMissed = (w) => w?.kind === 'cron_job' && w.status === 'finished' && String(w.note || '').startsWith(MISSED);
// A scheduled check whose job was taken off the schedule, or paused, with a run still to come. It ended, but
// it did not finish: the card and the assistant are told so, in this note.
const REMOVED = 'Removed:';
const PAUSED = 'Paused:';
const noteIs = (w, start) => w?.kind === 'cron_job' && w.status === 'finished' && String(w.note || '').startsWith(start);
export const isRemoved = (w) => noteIs(w, REMOVED);
export const isPausedCheck = (w) => noteIs(w, PAUSED);
const APP_NOTE = new RegExp(`^(?:${MISSED}|${REMOVED}|${PAUSED})`);
export const unrunWords = (w) => (isRemoved(w) ? (/never ran/.test(w.note) ? 'was removed without running' : 'was removed from the schedule') : isPausedCheck(w) ? 'was paused' : null);
// The note for a job that has ended, or null when it ended by doing its work.
function unrunNote(db, jobId) {
  const job = db.prepare('SELECT schedule, job_repeat_times, enabled, last_status, last_run_at, job_state, job_unrun_at FROM task_types WHERE cron_job_id = ?').get(jobId);
  if (!job) return null;
  if (job.last_status !== 'removed') return job.enabled === 0 && job.job_state === 'paused' ? `${PAUSED} the job is switched off, so it doesn't run until it is resumed` : null;
  const due = Date.parse(job.job_unrun_at || '');
  if (!due) return null;
  const ran = !!job.last_run_at || !!db.prepare('SELECT 1 FROM cron_runs WHERE cron_job_id = ? LIMIT 1').get(jobId);
  if (!ran) return `${REMOVED} taken off the schedule before its run on ${ukWhen(due)}, so it never ran`;
  // A job given a number of runs leaves the list by itself after the last of them, its next time already worked out.
  return job.job_repeat_times && !/^once/i.test(job.schedule || '') ? null : `${REMOVED} taken off the schedule before its run on ${ukWhen(due)}`;
}
// Hermes refuses to resume a one-shot job whose time has passed: "Cannot resume: one-shot time
// <ISO> is in the past (grace window: 120s) and will never fire." That is an expected state after a
// pause, not a fault. Returns { due } (ms, or null when the time can't be read), else null.
export function missedOneShot(e) {
  const m = String(e?.message || '').match(/one-shot time (\S+?) is in the past\b.*never fire/i);
  if (!m) return null;
  const due = Date.parse(m[1]);
  return { due: Number.isFinite(due) ? due : null };
}
export const isCutOff = (w) => w?.status === 'failed' && String(w.note || '').startsWith(CUT_OFF);
const TURN_FRESH_MS = 15_000;
const UK_HM = zoned({ hour: '2-digit', minute: '2-digit' }, 'en-GB');
const ukHm = (ms) => UK_HM.format(new Date(ms));
// A worker's run lengths and gaps in words: "40 min", "3 h 5 min".
export function span(ms) {
  const m = Math.round((ms || 0) / 60000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

// Whether a Hermes turn is going, from the host's session record (procs bridge `sessions`):
// 'live' (a turn is running: Hermes keeps a 'doing' label while it runs and beats at least every
// minute), 'cut' (the label is still set but its last beat is from before the gateway now running
// started: a restart killed it), 'idle' (no turn running: the label is cleared when a turn ends),
// 'ended' (Hermes closed the session); null when the host doesn't know the session.
export function turnState(e, gatewayStartMs = null) {
  if (!e || !e.found) return null;
  const at = Math.max(toMs(e.beat_at) || 0, toMs(e.last_msg_at) || 0, toMs(e.started_at) || 0) || null;
  if (e.ended_at) return { state: 'ended', at: toMs(e.ended_at) || at };
  if (!String(e.doing || '').trim()) return { state: 'idle', at };
  if (gatewayStartMs && at && at < gatewayStartMs - RESTART_SLACK_MS) return { state: 'cut', at, restart: gatewayStartMs };
  return { state: 'live', at, doing: String(e.doing) };
}

// Several turns (a process's hermes -z runs) as one: live if any is live, cut if none is live and
// one was cut off, else the latest.
export function combineTurns(list) {
  const known = list.filter(Boolean);
  if (!known.length) return null;
  const newest = (xs) => xs.reduce((a, b) => ((b.at || 0) > (a.at || 0) ? b : a));
  const live = known.filter((t) => t.state === 'live');
  if (live.length) return newest(live);
  const cut = known.filter((t) => t.state === 'cut');
  if (cut.length) return newest(cut);
  return newest(known);
}

// Something a running worker needs looked at: quiet (no activity for QUIET_MS) or past the time it
// was expected to end. null while it is going normally, or isn't running.
//
// Quiet means no real work: a process's activity is its output, the CPU its process tree
// uses and its child processes changing, and for a follower of a job on another host that job's
// own tree (the bridge reads them). Not raised: a worker the app hasn't read lately (no claim
// either way), a delegate_task helper (Hermes' own stall monitor ends one idle 7.5 minutes or stuck
// 20 minutes in one tool call and hands back what it did), a Hermes session between turns, a job
// queued on a lock (waiting its turn), and one still inside the time its agent said it would take.
export function attentionOf(w, now = Date.now()) {
  if (!w || w.status !== 'running' || w.kind === 'cron_job') return null;
  if (w.read_at && now - w.read_at > READ_STALE_MS) return null;
  if (w.expected_end && now > w.expected_end + overrunSlack(w)) return { kind: 'overrun', since: w.expected_end };
  if (w.kind === 'hermes_subagent') return null;
  if (w.kind === 'hermes_session' && !w.doing) return null;
  if (w.waiting) return null;
  if (w.expected_end && now <= w.expected_end) return null;
  if (w.active_at && now - w.active_at >= QUIET_MS) return { kind: 'quiet', since: w.active_at };
  return null;
}

// When it will likely be done: from its own progress once it has some (time per item so far),
// else the time it was expected to take when attached. null when neither is known.
export function expectedEnd(w, now = Date.now()) {
  const done = Number(w.done || 0);
  const total = Number(w.total || 0);
  if (total && done > 0 && done < total && w.started_at && now > w.started_at) return Math.round(w.started_at + ((now - w.started_at) * total) / done);
  return w.expected_end || null;
}

// A running worker's state as short parts, each { text, warn }: how long it has run, when it was
// last active (or how long it has been quiet), how far along it is, and when it should end.
export function progressParts(w, now = Date.now()) {
  const parts = [{ text: `Running ${span(now - (w.started_at || now))}` }];
  const a = attentionOf(w, now);
  if (a?.kind === 'quiet') parts.push({ text: `no activity for ${span(now - w.active_at)}`, warn: true });
  else if (w.waiting === 'lock') parts.push({ text: 'queued behind another job' });
  else if (w.active_at) parts.push({ text: now - w.active_at < 90_000 ? 'active just now' : `active ${span(now - w.active_at)} ago` });
  const total = Number(w.total || 0);
  const done = Number(w.done || 0);
  // More done than declared: the count was too low, so it can't say how far along it is.
  if (total) parts.push({ text: done > total ? `${done} done (${total} expected)` : `${done} of ${total} done` });
  else if (w.done) parts.push({ text: `${w.done} done` });
  if (w.expected_end && now > w.expected_end) parts.push({ text: `expected by ${ukHm(w.expected_end)}, ${span(now - w.expected_end)} over`, warn: true });
  else {
    const end = expectedEnd(w, now);
    if (end && end > now) parts.push({ text: `expected by ${ukHm(end)}` });
  }
  return parts;
}

// One plain line per worker for the assistant (status reviews and worker turns): what it is, its
// state and the evidence behind it, so a review reads live state rather than a summary.
export function workerLine(ref, w, now = Date.now()) {
  const head = `${ref}/${w.n} "${w.title}" (${whoLabel(w.kind)})`;
  if (w.kind === 'cron_job') return `${head}: ${isMissed(w) || unrunWords(w) ? w.note : w.status}`;
  if (w.status !== 'running') return `${head}: ${isCutOff(w) ? 'cut off' : w.status}${w.ended_at ? ` at ${ukHm(w.ended_at)} ${appClock.label}` : ''}${w.note ? ` (${String(w.note).replace(/\s+/g, ' ').slice(0, 200)})` : ''}`;
  const bits = progressParts(w, now).map((p) => p.text);
  if (w.doing) bits.push(`Hermes says: ${w.doing}`);
  if (w.last_item) bits.push(`latest progress line: ${itemText(w.last_item)}`);
  if (w.now_line) bits.push(`last step: ${String(w.now_line).slice(0, 160)}`);
  return `${head}: ${bits.join('; ')}`;
}

const listOf = (s) => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
// The Hermes sessions a worker's turns run in: a helper's or session's own, a process's hermes -z runs.
export const sessionsOf = (w) =>
  w.kind === 'hermes_subagent' || w.kind === 'hermes_session' ? [w.source_id] : w.kind === 'process' ? [...new Set([w.run_session, ...listOf(w.run_sessions)].filter(Boolean))] : [];
// A progress file a worker declares: an absolute or ~/ path, no spaces (it is passed to the host as a
// word), and only plain file-name characters, so it can't change the host's command.
export const PROGRESS_PATH = /^(?:\/|~\/)[A-Za-z0-9._@+~/=,:%-]+$/;
// A progress line as words: a JSON line's values in order ("Cybo · Live · Submitted edit"), else as written.
export function itemText(s) {
  const raw = hideInStep(String(s || '').trim());
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') {
      const vals = Object.values(v).filter((x) => ['string', 'number'].includes(typeof x) && String(x).trim());
      if (vals.length) return vals.join(' · ').slice(0, 200);
    }
  } catch {
    // not JSON: as written
  }
  return raw.slice(0, 200);
}
// Workers polled on each pass: running ones, any whose final state isn't recorded yet, and
// scheduled checks (read from the app's own database, and a job turned back on runs again).
const POLLED = "(status = 'running' OR kind = 'cron_job' OR settled_at IS NULL)";
// A scheduled check's state, from the app's own copy of the job list and its runs (the cron sync
// keeps both current): 'running' while one of its runs is going, 'scheduled' while the job is on
// and only waiting for its next run (a date days away, or a recurring routine between runs),
// 'ended' once it is paused or removed, null when the sync hasn't seen the job (yet). Only a run in
// progress is work going on now: a scheduled one never holds a task back from review.
export function cronJobState(db, jobId, nowMs = Date.now(), waiting = false) {
  const job = db.prepare('SELECT enabled, last_status, next_run_at FROM task_types WHERE cron_job_id = ?').get(jobId);
  const run = db.prepare('SELECT * FROM cron_runs WHERE cron_job_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1').get(jobId);
  if (waiting) return { state: 'scheduled', next_run_at: job?.next_run_at || null };
  if (run && cronRunState(run, nowMs / 1000) === 'running') return { state: 'running', run, next_run_at: job?.next_run_at || null };
  if (!job) return { state: null, next_run_at: null };
  if (job.enabled === 0 || job.last_status === 'removed') return { state: 'ended', next_run_at: null };
  return { state: 'scheduled', next_run_at: job.next_run_at || null };
}

// delegate_task's own ids: one helper (sa-<index>-<hex>) or one whole call (deleg_<hex>).
// How long the worker pass waits for a task it wakes to get its run started. A wake that has to wait
// longer (Hermes at its limit of concurrent runs) goes on waiting by itself: the pass never waits
// behind it (one wake queued for a run slot could freeze the pass for over
// 40 minutes, so finished helpers showed Running, new helpers were never found and no other task
// was woken for its results).
export const WAKE_WAIT_MS = 2000;
const QUEUED = Symbol('queued');

export const DELEGATE_ID = /^(sa-\d+-[0-9a-f]{4,}|deleg_[0-9a-f]{4,})$/i;

// Hermes leaves a background helper's results in the session that started it, as a message for the
// next turn; on the API the client (this app) has to start that turn. Failure early-warnings while
// siblings still run are not results.
export const isDelivery = (m) => {
  if (!m || m.role !== 'user') return false;
  const c = String(m.content || '');
  if (/^\s*\[ASYNC DELEGATION TASK FAILED/i.test(c)) return false;
  return m.display_kind === 'async_delegation_complete' || /^\s*\[ASYNC DELEGATION (BATCH )?COMPLETE\b/i.test(c);
};

// Hermes' early warning that one helper of a batch stopped (failed, or ran out of steps) while its
// siblings still run. Not the results: the batch's own results message still comes when the last
// one ends. The task gets a turn for it straight away, so the stopped part is picked up again now
// instead of when the slowest sibling finishes (two rebuild lanes could run out of steps
// half an hour apart and their task hear nothing while the third lane ran on).
export const isEarlyWarning = (m) => !!m && m.role === 'user' && /^\s*\[ASYNC DELEGATION TASK FAILED/i.test(String(m.content || ''));

export function whoLabel(kind) {
  return {
    hermes_subagent: `${names.assistant} helper`,
    claude_code: 'Claude Code',
    codex: 'Codex',
    hermes_session: `${names.assistant} run`,
    cron_job: 'Scheduled check',
    process: 'Background run',
  }[kind] || 'Worker';
}

const toMs = (t) => (typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : Date.parse(t) || null);
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('') : '');
const cap = (s) => (s.length > RESULT_MAX ? `${s.slice(0, RESULT_MAX)}\n… (${s.length - RESULT_MAX} more characters in the log)` : s);

// ---- Log readers: each returns Hermes-style messages for the timeline --------

// Reads a JSONL file incrementally (only new bytes since the last read). Async: a
// read waiting on a busy disk must never hold the server. One read at a time per file, so two
// passes never parse the same bytes twice.
// A transcript is read a bounded piece per pass (the next pass carries on from there), and no
// further than FILE_MAX in all: an attached file can never make the app hold its whole size at once.
export const READ_PASS_MAX = 8 * 1024 * 1024;
export const READ_FILE_MAX = 512 * 1024 * 1024;
function jsonlReader(parseLine) {
  const cache = new Map();
  const inFlight = new Map();
  return (file) => {
    const run = (inFlight.get(file) || Promise.resolve()).then(() => readMore(file));
    const tail = run.then(() => {}, () => {});
    inFlight.set(file, tail);
    tail.then(() => {
      if (inFlight.get(file) === tail) inFlight.delete(file);
    });
    return run;
  };
  async function readMore(file) {
    const st = await fs.promises.stat(file);
    let c = cache.get(file);
    if (!c || st.size < c.offset) c = { offset: 0, rest: '', state: { msgs: [], meta: {} } };
    const upTo = Math.min(st.size, READ_FILE_MAX);
    if (upTo > c.offset) {
      const fh = await fs.promises.open(file, 'r');
      let got = 0;
      const buf = Buffer.alloc(Math.min(upTo - c.offset, READ_PASS_MAX));
      try {
        while (got < buf.length) {
          const { bytesRead } = await fh.read(buf, got, buf.length - got, c.offset + got);
          if (!bytesRead) break;
          got += bytesRead;
        }
      } finally {
        await fh.close();
      }
      const lines = (c.rest + buf.subarray(0, got).toString('utf8')).split('\n');
      c.rest = lines.pop();
      if (c.rest.length > READ_PASS_MAX) c.rest = ''; // one line longer than a whole pass: dropped
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const d = JSON.parse(l);
          const t = toMs(d.timestamp);
          if (t) {
            c.state.meta.firstTs ??= t;
            c.state.meta.lastTs = Math.max(c.state.meta.lastTs || 0, t);
          }
          parseLine(d, c.state);
        } catch {
          // skip a bad line
        }
      }
      c.offset += got;
      cache.set(file, c);
    }
    return { msgs: c.state.msgs, meta: c.state.meta, mtime: st.mtimeMs };
  }
}

// What was actually asked: messages relayed from another session keep only their text,
// and harness reminders are dropped.
export function cleanClaudeUser(text) {
  let t = String(text || '');
  const relayed = t.match(/<cross-session-message[^>]*>([\s\S]*?)<\/cross-session-message>/);
  if (relayed) t = relayed[1];
  t = t
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/^Another Claude session sent a message:\s*/i, '')
    .replace(/\n+This came from another Claude session[\s\S]*$/, '')
    .trim();
  return t;
}

// Claude Code transcript: one content block per line; text before a tool call is its step line.
export function parseClaudeLine(d, state) {
  const ts = toMs(d.timestamp);
  const m = d.message;
  if (!m) return;
  if (d.type === 'user') {
    if (typeof m.content === 'string') {
      const content = cleanClaudeUser(m.content);
      if (content) state.msgs.push({ role: 'user', content, meta: !!d.isMeta, timestamp: ts / 1000 });
      return;
    }
    for (const b of m.content || []) {
      if (b.type === 'tool_result') state.msgs.push({ role: 'tool', tool_call_id: b.tool_use_id, content: cap(text(b.content)), timestamp: ts / 1000 });
      else if (b.type === 'text' && !d.isMeta) state.msgs.push({ role: 'user', content: b.text, timestamp: ts / 1000 });
    }
    return;
  }
  if (d.type !== 'assistant') return;
  state.meta.lastStop = m.stop_reason || state.meta.lastStop;
  if (m.model) state.meta.model = m.model;
  for (const b of m.content || []) {
    if (b.type === 'text' && b.text.trim()) {
      state.msgs.push({ role: 'assistant', content: b.text, mid: m.id, timestamp: ts / 1000 });
    } else if (b.type === 'tool_use') {
      const prev = state.msgs[state.msgs.length - 1];
      const call = { id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } };
      // Text and tool calls from the same reply belong together (the text says what the call is for).
      if (prev && prev.role === 'assistant' && prev.mid === m.id) (prev.tool_calls ||= []).push(call);
      else state.msgs.push({ role: 'assistant', content: '', mid: m.id, tool_calls: [call], timestamp: ts / 1000 });
    }
  }
}

// Codex CLI session log (rollout-*.jsonl).
export function parseCodexLine(d, state) {
  const ts = toMs(d.timestamp) / 1000;
  const p = d.payload || {};
  if (d.type === 'event_msg') {
    if (p.type === 'task_complete') state.meta.done = true;
    if (p.type === 'error' || p.type === 'stream_error') state.meta.failed = true;
    return;
  }
  if (d.type !== 'response_item') return;
  if (p.type === 'message') {
    const body = text((p.content || []).map((c) => c.text || ''));
    if (!body.trim() || p.role === 'developer' || p.role === 'system') return;
    state.msgs.push({ role: p.role === 'user' ? 'user' : 'assistant', content: body, timestamp: ts });
  } else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    state.msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: p.call_id, function: { name: p.name, arguments: p.arguments ?? JSON.stringify(p.input ?? {}) } }], timestamp: ts });
  } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
    const out = typeof p.output === 'string' ? p.output : p.output?.content ?? JSON.stringify(p.output);
    state.msgs.push({ role: 'tool', tool_call_id: p.call_id, content: cap(String(out)), timestamp: ts });
  }
}

// The latest thing a worker is doing, in plain words.
export function nowLine(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m.role !== 'assistant') continue;
    const calls = parseToolCalls(m.tool_calls);
    const said = String(m.content || '').trim().split('\n').find((l) => l.trim());
    if (said && (calls.length || i < msgs.length - 1)) return hideInStep(said).slice(0, 140);
    if (calls.length) {
      const fn = calls[calls.length - 1].function || {};
      const u = unwrapCall(fn.name, parseArgs(fn.arguments));
      return hideInStep(describeCall(u.rawTool, u.inner));
    }
  }
  return null;
}

// When a worker really started and stopped, from its own record: a Hermes session's
// started_at/ended_at (its end capped at the last message plus the settle time, for a session
// closed long after its last word), a transcript's first and last entry. Never from when it was
// attached or marked finished: a helper attached after the fact would otherwise read as running
// until the moment it was filed. null where the record doesn't say.
export function runSpan(kind, src) {
  const msgs = src?.msgs || [];
  const meta = src?.meta || {};
  const msgTs = msgs.map((m) => toMs(m.timestamp)).filter(Boolean);
  const firstMsg = msgTs.length ? Math.min(...msgTs) : null;
  const lastMsg = msgTs.length ? Math.max(...msgTs) : null;
  if (kind === 'hermes_subagent' || kind === 'hermes_session') {
    const start = toMs(meta.started_at) || firstMsg;
    const closed = toMs(meta.ended_at);
    const end = closed && lastMsg ? Math.min(closed, lastMsg + SETTLE_MS) : closed || lastMsg || toMs(meta.last_active);
    return { start: start ? Math.round(start) : null, end: end ? Math.round(end) : null };
  }
  // A background process: it started when the process did. It ended when its Hermes run closed
  // (a hermes -z run, read from its session), else when the process was first seen gone.
  if (kind === 'process') {
    const start = meta.proc_start || toMs(meta.started_at) || firstMsg;
    const closed = toMs(meta.ended_at);
    const runEnd = closed && lastMsg ? Math.min(closed, lastMsg + SETTLE_MS) : closed;
    const end = meta.gone_at ? runEnd || meta.gone_at : null;
    return { start: start ? Math.round(start) : null, end: end ? Math.round(end) : null };
  }
  if (kind === 'claude_code' || kind === 'codex') {
    const start = meta.firstTs || firstMsg;
    const end = meta.lastTs || lastMsg;
    return { start: start ? Math.round(start) : null, end: end ? Math.round(end) : null };
  }
  return { start: null, end: null };
}

const MISSING_RETRY_MS = 10 * 60_000;

// Transcript lookups never touch the disk synchronously: a recursive readdirSync over
// ~/.claude/projects (2.6k folders) froze the whole server for seconds whenever the disk was busy.
const exists = (p) => fs.promises.access(p).then(() => true, () => false);
const listDir = (dir) => fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
const LOOKUP_LANES = 8;

// Claude Code keeps a session's transcript at <projects>/<folder named after its cwd>/<id>.jsonl.
// One listing of the projects folder, then a direct look for that one file in each folder (no
// listing of every folder), a few at a time. Folders that held earlier finds are looked in first.
export async function findClaudeTranscript(dir, id, { hints = [], lanes = LOOKUP_LANES } = {}) {
  const want = `${id}.jsonl`;
  if (await exists(path.join(dir, want))) return path.join(dir, want);
  const listed = (await listDir(dir)).filter((e) => e.isDirectory()).map((e) => e.name);
  const first = hints.filter((h) => listed.includes(h));
  const folders = [...first, ...listed.filter((n) => !first.includes(n))];
  let next = 0;
  let found = null;
  const lane = async () => {
    while (!found && next < folders.length) {
      const p = path.join(dir, folders[next++], want);
      if (await exists(p)) found ??= p;
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, folders.length) }, lane));
  return found;
}

// Codex files sessions under <sessions>/YYYY/MM/DD/rollout-...-<id>.jsonl: walk the date folders
// newest first, so a recent session is found after reading a few folders.
export async function findCodexTranscript(dir, id, depth = 4) {
  if (depth < 0) return null;
  const entries = (await listDir(dir)).sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const hit = entries.find((e) => e.isFile() && e.name.includes(id) && e.name.endsWith('.jsonl'));
  if (hit) return path.join(dir, hit.name);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = await findCodexTranscript(path.join(dir, e.name), id, depth - 1);
    if (f) return f;
  }
  return null;
}

export function createWorkers({ db, adapter, cronWaiting = () => false, procs = null, procShow = null, procUnit = null, turns = null, progressFiles = null, stateTtlMs = TURN_FRESH_MS, onChange = () => {}, onSettle = null, wakeWaitMs = WAKE_WAIT_MS, unitWaitsMs = UNIT_WAITS_MS, log = console, claudeDir = path.join(os.homedir(), '.claude', 'projects'), codexDir = path.join(os.homedir(), '.codex', 'sessions') }) {
  const readClaude = jsonlReader(parseClaudeLine);
  const readCodex = jsonlReader(parseCodexLine);
  const files = new Map();

  // Hermes turns and declared progress files, read from the agent's host (procs bridge `sessions`
  // and `progress`), one call per pass for every worker being read; kept a few seconds so the
  // passes and pages that follow don't ask again. Unreachable: nothing is known (null), so a
  // worker's state stays what it was rather than being guessed.
  const turnCache = new Map(); // session id -> { at, entry }
  const progressCache = new Map(); // path -> { at, entry }
  let gatewayStart = null;
  let bridgeDown = '';
  const quietLog = (what, e) => {
    if (isStopped(e) || isHostDown(e)) return; // the host away is reported once, by the bridge
    const msg = `${what}: ${String(e?.message || e).slice(0, 200)}`;
    if (msg !== bridgeDown) log.error(msg);
    bridgeDown = msg;
  };
  async function loadCached(cache, keys, read, onAnswer) {
    const need = [...new Set(keys)].filter((k) => !((cache.get(k)?.at || 0) > Date.now() - stateTtlMs));
    for (let i = 0; read && i < need.length; i += 20) {
      const chunk = need.slice(i, i + 20);
      try {
        const r = await read(chunk);
        const got = onAnswer(r) || {};
        for (const k of chunk) cache.set(k, { at: Date.now(), entry: got[k] || { found: false } });
        bridgeDown = '';
      } catch (e) {
        quietLog('worker state host', e);
        break;
      }
    }
    if (cache.size > 1000) for (const k of [...cache.keys()].slice(0, cache.size - 800)) cache.delete(k);
    return new Map(keys.map((k) => [k, cache.get(k)?.entry || null]));
  }
  const loadTurns = (sids) =>
    loadCached(turnCache, sids, turns, (r) => {
      if (r?.gateway_started_at) gatewayStart = Math.round(r.gateway_started_at * 1000);
      return r?.sessions;
    });
  const loadProgress = (paths) => loadCached(progressCache, paths, progressFiles, (r) => r?.files);
  // The worker's Hermes turn(s) as one state (turnState), or null when there are none or unknown.
  async function turnOf(w) {
    const sids = sessionsOf(w);
    if (!sids.length || !turns) return null;
    const got = await loadTurns(sids);
    return combineTurns(sids.map((s) => turnState(got.get(s), gatewayStart)));
  }
  async function progressOf(w) {
    if (!w.progress_path || !progressFiles) return null;
    return (await loadProgress([w.progress_path])).get(w.progress_path);
  }
  // One reading of turns and progress for every worker about to be refreshed.
  async function preloadState(rows) {
    const live = rows.filter((w) => w.kind !== 'cron_job');
    await Promise.all([
      turns ? loadTurns(live.flatMap(sessionsOf)) : null,
      progressFiles ? loadProgress(live.map((w) => w.progress_path).filter(Boolean)) : null,
    ]);
  }

  // Background processes are read from the agent's host through its read-only bridge (procs:
  // pids -> { procs: { <pid>: { alive, started_at, adapter, session_id } } }), one call per pass
  // for every process being polled. Unreachable, or no bridge at all: their state is kept as it
  // is (never guessed).
  let hostDown = '';
  async function readProcs(pids) {
    if (!procs || !pids.length) return null;
    try {
      const r = await procs(pids);
      hostDown = '';
      return r?.procs || {};
    } catch (e) {
      if (isStopped(e) || isHostDown(e)) return null; // the app's own restart, or the host away (reported by the bridge)
      const msg = String(e?.message || e).slice(0, 200);
      if (msg !== hostDown) log.error(`process host: ${msg}`);
      hostDown = msg;
      return null;
    }
  }
  // One reading for every process worker in the rows about to be refreshed (pid -> entry, null
  // where the host can't say).
  async function prefetch(rows) {
    await preloadState(rows);
    const pids = [...new Set(rows.filter((w) => w.kind === 'process').map((w) => w.source_id))];
    if (!pids.length) return null;
    const r = await readProcs(pids);
    return new Map(pids.map((p) => [p, r ? r[p] || { alive: false } : null]));
  }
  async function procOf(w, known) {
    if (known?.has(w.source_id)) return known.get(w.source_id);
    const r = await readProcs([w.source_id]);
    return r ? r[w.source_id] || { alive: false } : null;
  }
  // Still the process that was attached: alive, the same start time as when first seen, and not
  // started after the attach (a PID the host has since given to something else).
  const sameProcess = (w, p) =>
    !!p?.alive && (!p.started_at || p.started_at * 1000 <= (w.created_at || w.started_at) + PROCESS_CLOCK_MS) && (w.proc_start == null || !p.started_at || Math.abs(p.started_at * 1000 - w.proc_start) < 2000);

  // A background process's page detail from its host (procs.js sshProcShow): what it is, its
  // output, what it runs now and the Hermes runs it started. Kept a few seconds so the page and its
  // refresh don't ask twice. null with no bridge, or before the process's start is known.
  const shown = new Map();
  async function show(w) {
    if (!procShow || w.kind !== 'process') return null;
    const start = w.proc_start || w.started_at;
    if (!start) return null;
    const hit = shown.get(w.id);
    if (hit && Date.now() - hit.at < 4000) return hit.value;
    const value = await procShow(w.source_id, start / 1000);
    shown.set(w.id, { at: Date.now(), value });
    if (shown.size > 200) shown.delete(shown.keys().next().value);
    return value;
  }

  // A transcript not found is looked for again only after a while: each look walks every
  // Claude Code project folder (2.6k), so a pruned transcript searched on every 20 s pass held the
  // server ~0.3 s each time. A session that picks up again writes a new file within that wait.
  // Lookups are async and one at a time per worker, so overlapping passes share one.
  const missing = new Map();
  const looking = new Map();
  const claudeHints = [];
  async function resolveFile(w) {
    if (files.has(w.id)) {
      const known = files.get(w.id);
      if (known && (await exists(known))) return known;
      files.delete(w.id); // deleted since (Claude Code prunes old transcripts): look again
    }
    if ((missing.get(w.id) || 0) > Date.now()) return null;
    if (looking.has(w.id)) return looking.get(w.id);
    const lookup = lookFor(w).finally(() => looking.delete(w.id));
    looking.set(w.id, lookup);
    return lookup;
  }
  // Only a transcript whose real path (links followed) is in the kind's own folder is ever read.
  const inside = async (f, dir) => {
    try {
      const [real, root] = await Promise.all([fs.promises.realpath(f), fs.promises.realpath(dir)]);
      return real.startsWith(root + path.sep) && real.endsWith('.jsonl') ? real : null;
    } catch {
      return null;
    }
  };
  async function lookFor(w) {
    const id = w.source_id;
    const dir = w.kind === 'claude_code' ? claudeDir : codexDir;
    let f = null;
    // A row attached by path before ids were required: only inside the folder.
    if (id.includes('/')) f = await inside(id, dir);
    else if (!BARE_ID.test(id)) f = null;
    else if (w.kind === 'claude_code') f = await findClaudeTranscript(claudeDir, id, { hints: claudeHints });
    else if (w.kind === 'codex') f = await findCodexTranscript(codexDir, id);
    if (f && !id.includes('/')) f = await inside(f, dir);
    if (f) {
      files.set(w.id, f);
      missing.delete(w.id);
      const folder = path.basename(path.dirname(f));
      if (w.kind === 'claude_code' && path.dirname(path.dirname(f)) === claudeDir && !claudeHints.includes(folder)) {
        claudeHints.unshift(folder);
        claudeHints.length = Math.min(claudeHints.length, 20);
      }
    } else missing.set(w.id, Date.now() + MISSING_RETRY_MS);
    return f;
  }

  // A scheduled check carries its job's next run, for 'Scheduled · Next run ...'.
  const WITH_NEXT = "SELECT w.*, tt.next_run_at AS next_run_at FROM workers w LEFT JOIN task_types tt ON w.kind = 'cron_job' AND tt.cron_job_id = w.source_id";
  const get = (ref, n) => {
    const task = getTask(db, ref);
    return task ? db.prepare(`${WITH_NEXT} WHERE w.task_id = ? AND w.n = ?`).get(task.id, Number(n)) || null : null;
  };
  const list = (taskId) => db.prepare(`${WITH_NEXT} WHERE w.task_id = ? ORDER BY w.n`).all(taskId);

  // A helper's delegate_task ids, learnt from its events.
  function remember(taskId, ev, child) {
    const said = String(ev.subagent_id || '');
    if (!child || !DELEGATE_ID.test(said) || child === said) return;
    db.prepare('INSERT OR REPLACE INTO subagent_ids (subagent_id, session_id, delegation_id, task_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(said, child, ev.delegation_id || null, taskId, Date.now());
  }

  // An attach by delegate_task's own id (sa-… for one helper, deleg_… for the whole call) is an attach
  // of the real helper session(s) behind it. Those ids never become sessions, so attaching them as they
  // are made a second row that could never show the helper's progress or its end.
  function attachDelegated(task, { kind, id, title, brief }) {
    const rows = db.prepare('SELECT session_id FROM subagent_ids WHERE subagent_id = ? OR delegation_id = ? ORDER BY created_at').all(id, id);
    if (rows.length) {
      const out = rows.map((r) => attach(task.ref, { kind, id: r.session_id, title, brief }));
      const note = `${id} is delegate_task's own id; it was matched to the helper's session${rows.length === 1 ? ` ${rows[0].session_id}` : 's'} (one sub-task each, no duplicates). Helpers started in this task's own session show up by themselves, so there's no need to attach them.`;
      if (out.length === 1) return { ...out[0], session: rows[0].session_id, note };
      return { workers: out.map((o) => o.worker), already: out.every((o) => o.already), note };
    }
    const hint = `${id} is delegate_task's own id, not a session id. Helpers you start with delegate_task in this task's own session are attached automatically and the task gets a turn when their results come back, so there is nothing to attach.`;
    discover().catch(() => {});
    const recent = db.prepare("SELECT n FROM workers WHERE task_id = ? AND kind = 'hermes_subagent' AND started_at > ? ORDER BY n").all(task.id, Date.now() - RESUME_WINDOW_MS);
    if (recent.length) return { already: true, workers: recent.map((r) => `${task.ref}/${r.n}`), note: hint };
    throw new Error(`${hint} For helpers started from another session (e.g. a chat), pass the helper's own session id: its parent_session_id is the session that called delegate_task.`);
  }

  // What a worker declares about its own progress when attached (or updated): a file it adds one
  // line to per item done, how many items there are, how long it should take. Checked here so a
  // bad value is refused with the reason instead of being ignored.
  function declared({ progress, total, expected_minutes } = {}, startedAt = Date.now()) {
    const out = {};
    if (progress != null && String(progress).trim()) {
      const p = String(progress).trim();
      if (!PROGRESS_PATH.test(p) || p.split('/').includes('..')) throw new Error(`progress must be the full path of a file on the agent's host (starting with / or ~/, no spaces), e.g. ~/.hermes/tmp/job/progress.jsonl, not "${p}".`);
      out.progress_path = p;
    }
    if (total != null && total !== '') {
      const n = Number(total);
      if (!Number.isInteger(n) || n < 1) throw new Error('total must be a whole number of items, 1 or more.');
      out.total = n;
    }
    if (expected_minutes != null && expected_minutes !== '') {
      const m = Number(expected_minutes);
      if (!(m > 0) || m > EXPECTED_MAX_MINUTES) throw new Error(`Nothing was saved: expected_minutes is ${JSON.stringify(expected_minutes)}; it must be above 0 and at most ${EXPECTED_MAX_MINUTES.toLocaleString('en-GB')} minutes (a week). Leave it out for work that runs longer. ${SEND_AGAIN}`);
      out.expected_end = Math.round(startedAt + m * 60_000);
    }
    return out;
  }
  function saveDeclared(id, d) {
    const keys = Object.keys(d);
    if (!keys.length) return;
    db.prepare(`UPDATE workers SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, alerted = NULL WHERE id = @id`).run({ ...d, id });
  }

  function attach(ref, { kind, id, title, brief = '', progress, total, expected_minutes }) {
    const task = getTask(db, ref);
    if (!task) throw noTask(ref);
    if (!KINDS.includes(kind)) throw new Error(`kind must be one of: ${KINDS.join(', ')}.`);
    let sid = String(id || '').trim();
    if (!sid) throw new Error('id is required: the session id, transcript uuid or path, cron job id, or a process PID.');
    // A background process: by its PID. Agents that predate the process kind attach it as a Hermes
    // session with id pid-<n>; that was never a session (it was polled as one and 404'd), so it is
    // the same process worker.
    let legacy = '';
    if (kind === 'process' || ((kind === 'hermes_session' || kind === 'hermes_subagent') && /^pid[-:_ ]?\d+$/i.test(sid))) {
      const m = sid.match(PROCESS_ID);
      if (!m && kind === 'process' && REMOTE_ID.test(sid)) throw remoteRefusal(sid);
      if (!m && kind === 'process' && UNIT_ID.test(sid)) throw unitRefusal(sid, `"${sid}" is a systemd unit, and the agent's host can't be asked for its main process here.`);
      if (!m) throw notRunningRefusal(sid);
      if (kind !== 'process') legacy = `${sid} is a background process, so it is attached as kind process with id ${m[1]} (its running and finished state is read from the process itself). Next time attach it as kind process, id = the PID.`;
      kind = 'process';
      sid = m[1];
    }
    if ((kind === 'claude_code' || kind === 'codex') && !BARE_ID.test(sid)) {
      // A transcript path in the tool's own folder names its id; anything else is refused.
      const name = path.basename(sid).replace(/\.jsonl$/, '');
      const id = kind === 'codex' ? name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1] : name;
      const dir = kind === 'claude_code' ? claudeDir : codexDir;
      const resolved = path.resolve(sid);
      if (!sid.includes('..') && sid.endsWith('.jsonl') && resolved.startsWith(path.resolve(dir) + path.sep) && id && BARE_ID.test(id)) sid = id;
      else throw new Error(`id for ${kind} is the ${kind === 'codex' ? 'session id' : 'transcript uuid'} on its own (e.g. 0f8e7d6c-5b4a-4321-9abc-def012345678), not a path: it is looked up in ${kind === 'codex' ? "Codex's" : "Claude Code's"} own sessions folder. Not attached.`);
    }
    if ((kind === 'hermes_subagent' || kind === 'hermes_session') && DELEGATE_ID.test(sid)) return attachDelegated(task, { kind: 'hermes_subagent', id: sid, title, brief });
    const existing = db.prepare('SELECT * FROM workers WHERE task_id = ? AND kind = ? AND source_id = ?').get(task.id, kind, sid);
    const decl = declared({ progress, total, expected_minutes }, existing?.started_at || Date.now());
    if (existing) {
      // Attached again with the brief it was missing: the brief is filled in (never replaced).
      if (!existing.brief && String(brief || '').trim()) db.prepare('UPDATE workers SET brief = ? WHERE id = ?').run(String(brief), existing.id);
      // ...and what it declares about its progress is taken (the latest word wins).
      saveDeclared(existing.id, decl);
      if (Object.keys(decl).length) onChange(task.id);
      return { worker: `${task.ref}/${existing.n}`, n: existing.n, already: true, ...(legacy ? { note: legacy } : {}) };
    }
    const n = db.prepare('SELECT COALESCE(MAX(n), 0) + 1 AS n FROM workers WHERE task_id = ?').get(task.id).n;
    const t = String(title || '').replace(/\s+/g, ' ').trim() || whoLabel(kind);
    // A scheduled check starts out scheduled unless one of its runs is going right now.
    const status = kind === 'cron_job' && cronJobState(db, sid, Date.now(), cronWaiting(sid)).state !== 'running' ? 'scheduled' : 'running';
    const wid = db.prepare('INSERT INTO workers (task_id, n, kind, source_id, title, brief, status, started_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(task.id, n, kind, sid, t.slice(0, WORKER_TITLE_MAX), String(brief || ''), status, Date.now(), Date.now()).lastInsertRowid;
    saveDeclared(wid, decl);
    // A task with its own worker running is Working, never Waiting: the wait is kept.
    const held = status === 'running' && kind !== 'cron_job' ? holdWait(db, task, `worker ${task.ref}/${n} ("${t.slice(0, WORKER_TITLE_MAX)}") started`) : null;
    onChange(task.id);
    refresh(task.id).catch(() => {});
    // Nobody will tell the app this one has ended.
    const byHand = kind === 'process' && !procs ? PROCESS_BY_HAND : '';
    const notes = [legacy, byHand, held ? heldNote(task.ref, held, `${task.ref}/${n}`) : ''].filter(Boolean).join(' ');
    return { worker: `${task.ref}/${n}`, n, ...(held ? { task_status: 'working' } : {}), ...(notes ? { note: notes } : {}) };
  }

  // A unit as the host has it, looked for again while it may still be starting.
  async function unitNow(unit) {
    let u = await procUnit(unit);
    for (const ms of unitWaitsMs) {
      if (Number(u?.pid) > 0 || !['inactive', 'activating'].includes(u?.active)) break;
      await new Promise((r) => setTimeout(r, ms));
      u = await procUnit(unit);
    }
    return u;
  }

  // worker_attach as the tool calls it: a process given as its systemd --user unit
  // ("ae1-resume-1.service", as `systemd-run --user` lanes are named) is attached by the unit's main
  // process, read from the host's process bridge. When that can't be read, the refusal names the
  // command that gives the PID.
  async function attachTool(ref, args = {}) {
    const sid = String(args.id || '').trim();
    // A `sleep` inside a shell script (a send timer's wait between sends) ends within seconds and the
    // task would read the work as finished: the script itself is attached.
    if (args.kind === 'process' && procs && PROCESS_ID.test(sid) && getTask(db, ref)) {
      const pid = sid.match(PROCESS_ID)[1];
      const p = await procs([pid]).then((r) => r?.procs?.[pid]).catch(() => null);
      if (p?.alive && p.parent?.pid) {
        const r = attach(ref, { ...args, id: String(p.parent.pid) });
        return { ...r, pid: Number(p.parent.pid), note: `PID ${pid} is a sleep inside the script ${String(p.parent.command || '').slice(0, 120)}, so the script itself (PID ${p.parent.pid}) is attached: it shows Running until the script ends.` };
      }
    }
    // A bare name: attached as <name>.service when that unit runs; otherwise it names nothing running.
    if (args.kind === 'process' && procUnit && !PROCESS_ID.test(sid) && !REMOTE_ID.test(sid) && !UNIT_ID.test(sid) && BARE_UNIT.test(sid) && !sid.includes('..') && getTask(db, ref)) {
      const unit = `${sid}.service`;
      const u = await unitNow(unit).catch(() => null);
      if (!(u?.found && Number(u.pid) > 0)) throw notRunningRefusal(sid);
      const pid = String(Math.trunc(Number(u.pid)));
      const r = attach(ref, { ...args, id: pid });
      return { ...r, pid: Number(pid), note: `"${sid}" is the systemd unit ${unit}, attached by its main process, PID ${pid}: it shows Running while that process runs. Next time give the unit's full name (${unit}).` };
    }
    if (args.kind !== 'process' || REMOTE_ID.test(sid) || !UNIT_ID.test(sid) || !procUnit) return attach(ref, args);
    if (!getTask(db, ref)) throw noTask(ref);
    let u;
    try {
      u = await unitNow(sid);
      // No state at all: the host's own look-up failed (a unit it doesn't know reads inactive).
      if (!u?.found && !u?.active) throw new Error('its service manager did not answer');
    } catch (e) {
      throw unitRefusal(sid, `The agent's host couldn't be asked about "${sid}" just now (${String(e?.message || e).slice(0, 120)}).`);
    }
    if (!u?.found) throw unitNotFound(sid);
    if (!(Number(u.pid) > 0)) throw unitEnded(sid, u.active);
    const pid = String(Math.trunc(Number(u.pid)));
    const r = attach(ref, { ...args, id: pid });
    return { ...r, pid: Number(pid), note: `${sid} is attached by its main process, PID ${pid}: it shows Running while that process runs, and its page shows the unit's journal.` };
  }

  function update(ref, n, { status, note, progress, total, expected_minutes } = {}) {
    const w = get(ref, n);
    if (!w) throw new Error(`No worker ${ref}/${n}.`);
    saveDeclared(w.id, declared({ progress, total, expected_minutes }, w.started_at || Date.now()));
    const map = { running: 'running', finished: 'finished', done: 'finished', failed: 'failed' };
    const s = status ? map[String(status).toLowerCase()] : w.status;
    if (!s) throw new Error('status must be running, finished or failed.');
    db.prepare('UPDATE workers SET status = ?, note = ?, ended_at = ?, manual = ?, settled_at = NULL WHERE id = ?')
      .run(s, note ?? w.note, s === 'running' ? null : w.ended_at || Date.now(), status ? 1 : w.manual, w.id);
    if (s === 'running' && w.kind !== 'cron_job') holdWait(db, getTask(db, ref), `worker ${ref}/${w.n} ("${w.title}") set running`);
    onChange(w.task_id);
    if (w.kind !== 'cron_job') {
      refreshOne(db.prepare('SELECT * FROM workers WHERE id = ?').get(w.id))
        .then((changed) => changed && onChange(w.task_id))
        .catch((e) => isUnreachable(e) || log.error(`worker ${w.id}: ${e.message}`));
    }
    return { worker: `${ref}/${w.n}`, status: s };
  }

  // The worker's own log as Hermes-style messages, plus what it tells us about its state.
  async function source(w, known = null) {
    const src = await rawSource(w, known);
    const [turn, prog] = await Promise.all([turnOf({ ...w, run_sessions: src.meta.run_sessions || w.run_sessions }), progressOf(w)]);
    src.meta.turn = turn;
    src.meta.progress = prog;
    return src;
  }
  async function rawSource(w, known) {
    if (w.kind === 'hermes_subagent' || w.kind === 'hermes_session') {
      const [msgs, meta] = await Promise.all([adapter.messages(w.source_id), adapter.session?.(w.source_id).catch(() => null)]);
      // Hermes gives no last_active for API sessions: their last message says when they last did anything
      // (without it an attached Hermes session never read as finished).
      const lastMsg = msgs.length ? toMs(msgs[msgs.length - 1].timestamp) : null;
      return { msgs, meta: meta || {}, mtime: meta?.last_active ? meta.last_active * 1000 : lastMsg };
    }
    if (w.kind === 'claude_code' || w.kind === 'codex') {
      const f = await resolveFile(w);
      if (!f) return { msgs: [], meta: { missing: true }, mtime: null };
      return w.kind === 'claude_code' ? readClaude(f) : readCodex(f);
    }
    if (w.kind === 'process') return processSource(w, known);
    return { msgs: [], meta: {}, mtime: null };
  }

  // A background process: alive or not from its host; a hermes -z run's steps from its own Hermes
  // session (the host names it while the run is going; kept once known).
  async function processSource(w, known) {
    const p = await procOf(w, known);
    const alive = p ? sameProcess(w, p) : null; // null = the host can't say right now
    const runSession = w.run_session || (alive && p.session_id) || null;
    let msgs = [];
    let meta = {};
    if (runSession) {
      const quietly = (e) => {
        if (e.status === 404) return null; // a run's session can lag its process by a few seconds
        throw e;
      };
      const [m, s] = await Promise.all([adapter.messages(runSession).catch(quietly), adapter.session ? adapter.session(runSession).catch(quietly) : null]);
      msgs = m || [];
      meta = s || {};
    }
    const lastMsg = msgs.length ? toMs(msgs[msgs.length - 1].timestamp) : null;
    // The hermes -z runs it has started so far, kept: one that outlives its launcher (a dropped
    // connection ends the client, not the turn inside the gateway) is still followed.
    const runs = [...new Set([...listOf(w.run_sessions), ...(alive && Array.isArray(p.runs) ? p.runs : []), ...(runSession ? [runSession] : [])])].slice(0, 40);
    return {
      msgs,
      meta: {
        ...meta,
        process: p,
        alive,
        run_session: runSession,
        run_sessions: JSON.stringify(runs),
        output_at: alive && p.active_at ? Math.round(p.active_at * 1000) : null,
        waiting: alive ? p.waiting || null : null,
        proc_start: w.proc_start || (alive && p.started_at ? Math.round(p.started_at * 1000) : null),
        gone_at: alive === false ? Date.now() : null,
      },
      mtime: lastMsg,
    };
  }

  function detectStatus(w, src) {
    if (w.manual) return w.status;
    // A Hermes session that isn't there (yet): unchanged while it may still be starting, then it never ran.
    if (src.meta.pending) return w.status;
    // A helper's session gone (it was found by discovery, so it ran): over. An id an agent attached that
    // Hermes never had: it never ran.
    if (src.meta.missing) return w.kind === 'hermes_subagent' ? 'finished' : 'failed';
    const turn = src.meta.turn;
    if (w.kind === 'process') {
      if (src.meta.alive == null) return w.status; // the host can't say: keep what we know
      if (src.meta.alive) return 'running';
      // Its launcher has gone, but a Hermes run it started is still going inside the gateway
      // (lanes can run for hours after their supervisor exits): running until
      // that run ends. One cut off by a Hermes restart ended with it.
      if (turn?.state === 'live') return 'running';
      if (turn?.state === 'cut') return 'failed';
      return /error|fail/i.test(src.meta.end_reason || '') ? 'failed' : 'finished';
    }
    const idle = src.mtime != null && Date.now() - src.mtime > IDLE_MS;
    const settled = src.mtime != null && Date.now() - src.mtime > SETTLE_MS;
    if (w.kind === 'codex') return src.meta.failed ? 'failed' : src.meta.done ? 'finished' : idle ? 'finished' : 'running';
    if (w.kind === 'claude_code') return idle || (settled && src.meta.lastStop === 'end_turn') ? 'finished' : 'running';
    if (w.kind === 'hermes_subagent' || w.kind === 'hermes_session') {
      if (src.meta.ended_at) return /error|fail/i.test(src.meta.end_reason || '') ? 'failed' : 'finished';
      // Hermes' own record of the turn decides when it has one: a restart that killed it (such
      // helpers otherwise read as Finished half an hour later), or a turn still going however
      // long it has been since its last message (one long tool call).
      if (turn?.state === 'cut') return 'failed';
      if (turn?.state === 'live') return 'running';
      const last = src.msgs[src.msgs.length - 1];
      const answered = last && last.role === 'assistant' && !parseToolCalls(last.tool_calls).length && String(last.content || '').trim();
      return idle || (answered && src.mtime && Date.now() - src.mtime > 120_000) ? 'finished' : 'running';
    }
    if (w.kind === 'cron_job') return w.status;
    return w.status;
  }

  // Whether a worker's end is its last word, so it needn't be read again: a Claude Code or Codex
  // session that picks up again is caught by its file growing (tick), one ended by hand stays
  // ended, and a Hermes session is final once Hermes closed it or it has been quiet past the idle
  // limit (before that, an attached Hermes session can still get another turn).
  function isFinal(w, s, src) {
    if (s === 'running') return false;
    // A run cut off by a restart is read again until it settles by the idle rule, in case Hermes
    // picks the turn up again (it would beat again, and show Running).
    if (src.meta.turn?.state === 'cut') return Date.now() - (src.meta.turn.at || 0) > IDLE_MS;
    if (w.manual || w.kind === 'claude_code' || w.kind === 'codex' || w.kind === 'process') return true;
    if (src.meta.missing) return true;
    if (w.kind === 'hermes_subagent' || w.kind === 'hermes_session') return !!src.meta.ended_at || (src.mtime != null && Date.now() - src.mtime > IDLE_MS);
    return false;
  }

  // The live state a worker's line shows, saved with it: when it was last active (Hermes'
  // heartbeat, its output, its progress file or its log, whichever is latest), what Hermes says it
  // is doing, the Hermes runs a process started, and its progress. A run a restart cut off is
  // noted as such. Returns whether anything shown changed (at most once a minute for the time).
  function saveLive(w, s, src) {
    const turn = src.meta.turn;
    const prog = src.meta.progress;
    const active = Math.max(turn?.at || 0, src.meta.output_at || 0, prog?.found && prog.mtime ? Math.round(prog.mtime * 1000) : 0, src.mtime ? Math.round(src.mtime) : 0) || null;
    const next = {
      active_at: active && active > (w.active_at || 0) ? active : w.active_at || active,
      doing: s === 'running' && turn?.state === 'live' ? String(turn.doing || '').slice(0, 160) : null,
      done: prog?.found ? prog.lines : w.done ?? null,
      last_item: prog?.found ? String(prog.last || '').slice(0, 240) || null : w.last_item ?? null,
      run_sessions: w.kind === 'process' && src.meta.run_sessions ? src.meta.run_sessions : w.run_sessions ?? null,
      waiting: s === 'running' && w.kind === 'process' ? src.meta.waiting || null : null,
    };
    // Read through to the live state (for a process, the host could say whether it runs): the
    // app can vouch for what it shows. The list rows read the attention saved here.
    const readAt = w.kind === 'process' && src.meta.alive == null ? w.read_at || null : Date.now();
    const att = attentionOf({ ...w, ...next, status: s, read_at: readAt }, Date.now());
    next.attention = att ? att.kind : null;
    let note = w.note;
    if (s === 'failed' && turn?.state === 'cut' && !String(w.note || '').startsWith(CUT_OFF)) {
      note = `${CUT_OFF} by a Hermes restart at ${ukHm(turn.restart)} ${appClock.label}; its last activity was at ${ukHm(turn.at)}.`;
    } else if (s === 'running' && String(w.note || '').startsWith(CUT_OFF)) note = null; // it picked up again
    const minute = (t) => (t ? Math.floor(t / 60_000) : null);
    const shown = (x) => [x.status, x.doing, x.done, x.last_item, x.note, x.waiting, x.attention, minute(x.active_at)].join('|');
    const before = shown(w);
    const keys = Object.keys(next).filter((k) => next[k] !== w[k]);
    const sets = [...keys.map((k) => `${k} = @${k}`), ...(note !== w.note ? ['note = @note'] : []), 'read_at = @read_at'];
    db.prepare(`UPDATE workers SET ${sets.join(', ')} WHERE id = @id`).run({ ...next, note, read_at: readAt, id: w.id });
    // Time moves on its own: a running worker's line ("Running 2 h", "active 3 min ago") is redrawn each minute.
    const after = shown({ ...w, ...next, status: s, note });
    return before !== after || (s === 'running' && minute(Date.now()) !== minute(w.drawn_at || 0) && markDrawn(w));
  }
  function markDrawn(w) {
    db.prepare('UPDATE workers SET drawn_at = ? WHERE id = ?').run(Date.now(), w.id);
    return true;
  }

  async function refreshOne(w, known = null) {
    let changed = false;
    if (w.kind === 'cron_job') {
      const { state } = cronJobState(db, w.source_id, Date.now(), cronWaiting(w.source_id));
      // A job the cron sync hasn't seen yet (made moments ago; the sync runs every few minutes) is not
      // a removed job: removed ones keep their row, marked disabled. Unknown for longer than the idle
      // limit means the id never was a job.
      const unknownYet = !state && Date.now() - (w.created_at || w.started_at) < IDLE_MS;
      // Running only while a run is going; between runs it is scheduled, which is not an ending (a
      // recurring routine finishing one run wakes nobody). Paused or removed is the check's end.
      // Ended by hand stays ended; a hand-set 'running' still follows the job, which the app can see.
      const pinned = w.manual && w.status !== 'running';
      const s = pinned || unknownYet ? w.status : state === 'running' || state === 'scheduled' ? state : 'finished';
      if (s !== w.status) {
        // A missed one-shot that was rescheduled is watching again: the missed note no longer applies.
        // The same for a removed or paused one that is back.
        const note = s === 'finished' ? unrunNote(db, w.source_id) || w.note : APP_NOTE.test(w.note || '') ? null : w.note;
        db.prepare('UPDATE workers SET status = ?, ended_at = ?, note = ? WHERE id = ?').run(s, s === 'finished' ? Date.now() : null, note ?? null, w.id);
        changed = true;
      }
      return changed;
    }
    const src = await source(w, known).catch((e) => {
      // A Hermes session it doesn't have: a helper's can lag a moment at start, so it stays as it is
      // (nothing logged) up to the idle limit after it was attached; after that it never existed.
      // Either way the poll is quiet: no error per poll, and no end time made up for it.
      if (e.status === 404 && (w.kind === 'hermes_subagent' || w.kind === 'hermes_session')) {
        const since = Math.min(w.created_at || w.started_at, w.started_at);
        return { msgs: [], meta: Date.now() - since > IDLE_MS ? { missing: true } : { pending: true }, mtime: null };
      }
      throw e;
    });
    const s = detectStatus(w, src);
    const now = s === 'running' ? nowLine(src.msgs) : null;
    const span = runSpan(w.kind, src);
    const started = span.start || w.started_at;
    const ended = s === 'running' ? null : src.meta.missing ? w.ended_at || started : Math.max(started, span.end || w.ended_at || (src.mtime ? Math.round(src.mtime) : Date.now()));
    if (s !== w.status || now !== w.now_line || started !== w.started_at || ended !== w.ended_at || (src.meta.model && src.meta.model !== w.model)) {
      db.prepare('UPDATE workers SET status = ?, now_line = ?, started_at = ?, ended_at = ?, model = COALESCE(?, model) WHERE id = ?').run(s, now, started, ended, src.meta.model || null, w.id);
      changed = true;
    }
    if (src.meta.missing && !w.note) {
      const note = w.kind === 'hermes_subagent' ? `Hermes no longer has this helper's session ${w.source_id}.` : `Hermes has no session ${w.source_id}: it never ran under that id (check the id it was attached with).`;
      db.prepare('UPDATE workers SET note = ? WHERE id = ?').run(note, w.id);
    }
    // A process's start (to tell it from a later one given the same PID) and its run's session.
    if (w.kind === 'process' && ((src.meta.proc_start && w.proc_start == null) || (src.meta.run_session && !w.run_session))) {
      db.prepare('UPDATE workers SET proc_start = COALESCE(proc_start, ?), run_session = COALESCE(run_session, ?) WHERE id = ?').run(src.meta.proc_start || null, src.meta.run_session || null, w.id);
      changed = true;
    }
    changed = saveLive(w, s, src) || changed;
    const settled = isFinal(w, s, src) ? w.settled_at || Date.now() : null;
    if (settled !== w.settled_at) db.prepare('UPDATE workers SET settled_at = ? WHERE id = ?').run(settled, w.id);
    return changed;
  }

  // Hermes unreachable stops the pass (thrown on): the client reports the outage once, instead of
  // every remaining worker failing on its own.
  async function refresh(taskId) {
    let changed = false;
    try {
      const rows = db.prepare(`SELECT * FROM workers WHERE task_id = ? AND ${POLLED}`).all(taskId);
      const known = await prefetch(rows);
      for (const w of rows) {
        try {
          changed = (await refreshOne(w, known)) || changed;
        } catch (e) {
          if (isUnreachable(e)) throw e;
          log.error(`worker ${w.id}: ${e.message}`);
        }
      }
    } finally {
      if (changed) onChange(taskId);
    }
  }

  // Hermes subagents of a task's own session are attached on their own.
  async function discover() {
    const recent = db.prepare('SELECT id, ref, session_id FROM tasks WHERE session_id IS NOT NULL AND updated_at > ?').all(Date.now() - 2 * 86400_000);
    if (!recent.length || !adapter.children) return;
    const bySession = new Map(recent.map((t) => [t.session_id, t]));
    for (const s of await adapter.children()) {
      const t = bySession.get(s.parent_session_id);
      if (t) attach(t.ref, { kind: 'hermes_subagent', id: s.id, title: String(s.title || s.preview || '').replace(/^Subagent:\s*/, '') });
    }
  }

  function fromEvent(taskId, ev) {
    const child = ev.child_session_id || ev.session_id;
    const t = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(taskId);
    if (!child || !t) return;
    remember(taskId, ev, child);
    // A start event can name the helper before its session exists, by an id that never becomes
    // a session; attaching that left a duplicate worker reading as running for ever. Attach only
    // a session Hermes has; otherwise discovery attaches the real one within a tick.
    if (ev.event === 'subagent.start') {
      Promise.resolve(adapter.session ? adapter.session(child) : true)
        .then((s) => s && attach(t.ref, { kind: 'hermes_subagent', id: child, title: ev.goal || ev.title || ev.summary || '' }))
        .catch((e) => {
          if (e.status !== 404 && !isUnreachable(e)) log.error(`worker start ${t.ref}: ${e.message}`);
        });
    }
    if (ev.event === 'subagent.complete') {
      const w = db.prepare("SELECT * FROM workers WHERE task_id = ? AND source_id = ? AND kind = 'hermes_subagent'").get(taskId, child);
      if (w && w.status === 'running') {
        const failed = /fail|error|timeout/i.test(String(ev.status || ''));
        db.prepare('UPDATE workers SET status = ?, ended_at = ?, note = COALESCE(note, ?) WHERE id = ?').run(failed ? 'failed' : 'finished', Date.now(), ev.summary || null, w.id);
        onChange(taskId);
      }
    }
  }

  // What came back for a task with nothing running on it, so it gets a turn to act on it (onSettle):
  // results Hermes left in the task's session since its last run started (a background helper's
  // delegate_task results), else workers that ended since its last run ended with none still running.
  // Returns null when there is nothing to act on yet.
  async function pending(task, { now = Date.now() } = {}) {
    const runs = db.prepare("SELECT MAX(created_at) AS started, MAX(COALESCE(ended_at, 0)) AS ended, COALESCE(SUM(status = 'running'), 0) AS active FROM task_runs WHERE task_id = ?").get(task.id);
    if (runs.active) return null;
    const since = resumeSince(db, now);
    // Paused or delayed: nothing wakes it. Resumed since: only what came after counts.
    const t = db.prepare('SELECT paused_at, resumed_at FROM tasks WHERE id = ?').get(task.id) || {};
    if (Number(t.paused_at || 0) > 0) return null;
    const held = Number(t.resumed_at || 0);
    const ws = list(task.id);
    const running = ws.filter((w) => w.status === 'running');
    const helpers = ws.filter((w) => w.kind === 'hermes_subagent' && (w.status === 'running' || (w.ended_at || 0) > since));
    if (task.session_id && helpers.length && adapter.recentMessages) {
      const recent = await adapter.recentMessages(task.session_id, 20);
      const delivered = recent
        .filter(isDelivery)
        .map((m) => ({ at: toMs(m.timestamp), text: String(m.content || '') }))
        .filter((d) => d.at >= Math.max(runs.started || 0, since, held))
        .sort((a, b) => a.at - b.at);
      if (delivered.length) return { kind: 'results', delivered, running, ended: [] };
      const early = recent
        .filter(isEarlyWarning)
        .map((m) => ({ at: toMs(m.timestamp), text: String(m.content || '') }))
        .filter((d) => d.at >= Math.max(runs.started || 0, since, held))
        .sort((a, b) => a.at - b.at);
      if (early.length) return { kind: 'early', delivered: early, running, ended: [] };
    }
    if (running.length) return null;
    // A send for review refused while a scheduled check was mid-run: once that run has
    // ended the task gets a turn to send it again. Only a task still Working needs it.
    const reviewHeld = task.status === 'working' ? ws.filter((w) => w.kind === 'cron_job' && w.review_held_at && w.status !== 'running') : [];
    if (reviewHeld.length) return { kind: 'review_held', held: reviewHeld, delivered: [], running: [], ended: [] };
    // A recurring scheduled check stays Scheduled between runs, so its runs never end it and never
    // wake the task (a task that attached two routines to see their next run would hear nothing
    // after they ran, for as long as they stayed scheduled). Its first run that ends after it was
    // attached wakes a Working task once; later runs report through the routine's own notes.
    if (task.status === 'working') {
      const ran = [];
      for (const w of ws.filter((x) => x.kind === 'cron_job' && x.status === 'scheduled' && !x.first_run_at)) {
        const r = db.prepare('SELECT MAX(ended_at) AS e FROM cron_runs WHERE cron_job_id = ? AND started_at >= ? AND ended_at IS NOT NULL').get(w.source_id, (w.created_at || w.started_at) / 1000);
        const job = db.prepare('SELECT next_run_at, job_missing_since FROM task_types WHERE cron_job_id = ?').get(w.source_id);
        const next = Date.parse(job?.next_run_at || '') || 0;
        // Off the list, not yet known to be removed (jobgone.js): its ending, if it is one, wakes the task.
        if (r?.e && next > r.e * 1000 && !job.job_missing_since) ran.push({ ...w, ran_at: Math.round(r.e * 1000) });
      }
      if (ran.length) {
        for (const w of ran) db.prepare('UPDATE workers SET first_run_at = ? WHERE id = ?').run(w.ran_at, w.id);
        return { kind: 'checked', held: ran, delivered: [], running: [], ended: [] };
      }
    }
    const after = Math.max(runs.ended || 0, since, held);
    // A scheduled check ending wakes a task in review only for a run that started after it went for
    // review: one that started before is the run the review already covers (it was sent
    // from that run, or held and applied when it ended), so its ending, or the one-off job then
    // finishing, wakes nobody. A later run (a dated follow-up) still does.
    const reviewedAt = task.status === 'review' ? Number(db.prepare('SELECT needs_at FROM tasks WHERE id = ?').get(task.id)?.needs_at || 0) : 0;
    const covered = (w) => w.kind === 'cron_job' && reviewedAt > 0
      && (db.prepare('SELECT MAX(started_at) AS s FROM cron_runs WHERE cron_job_id = ?').get(w.source_id)?.s || 0) * 1000 < reviewedAt;
    const ended = ws.filter((w) => w.status !== 'running' && (w.ended_at || 0) > after && !covered(w));
    if (!ended.length) return null;
    // A helper's results are on their way: wait for them rather than waking the task twice.
    if (ended.some((w) => w.kind === 'hermes_subagent' && now - w.ended_at <= DELIVERY_GRACE_MS)) return null;
    return { kind: 'worker', delivered: [], running: [], ended };
  }

  // Wakes a task (onSettle) without holding up the pass: true when its run started, or is queued
  // for a slot and starts by itself; false when nothing started, or a wake for it is already waiting.
  const waking = new Map();
  async function wake(taskId, info, what) {
    if (waking.has(taskId)) return false;
    const going = Promise.resolve().then(() => onSettle(taskId, info)).finally(() => waking.delete(taskId));
    waking.set(taskId, going);
    let timer;
    const later = new Promise((resolve) => {
      timer = setTimeout(() => resolve(QUEUED), wakeWaitMs);
    });
    try {
      const r = await Promise.race([going, later]);
      if (r !== QUEUED) return r;
      going.catch((e) => {
        if (!isStopped(e)) log.error(`${what}: ${e.message}`);
      });
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  // One agent, or one copy of it, that can't be reached holds up only its own tasks: they are left out
  // of the rest of the pass, and the pass ends by throwing (done), so the outage is reported once and
  // the pass doesn't count as a full one.
  function outOfReach() {
    const down = new Map();
    const at = (sessionId) => adapter.placeOf?.(sessionId ?? '') ?? '';
    return {
      has: (sessionId) => down.has(at(sessionId)),
      add: (sessionId, e) => down.set(at(sessionId), e),
      done() {
        for (const e of down.values()) throw e;
      },
    };
  }

  async function settle(down = outOfReach()) {
    if (!onSettle) return down.done() ?? 0;
    const since = resumeSince(db);
    const found = db.prepare(`SELECT DISTINCT t.id, t.ref, t.session_id, t.status FROM tasks t INDEXED BY tasks_open_refs CROSS JOIN workers w ON w.task_id = t.id
      WHERE t.status != 'done' AND (t.session_id IS NOT NULL OR w.review_held_args IS NOT NULL) AND (w.status = 'running' OR w.ended_at > ? OR w.review_held_at IS NOT NULL)`).all(since);
    let woken = 0;
    for (const t of found) {
      if (woken >= MAX_RESUMES) break;
      if (down.has(t.session_id)) continue;
      try {
        const p = await pending(t);
        if (p && (await wake(t.id, p, `worker settle ${t.ref}`))) woken++;
      } catch (e) {
        if (isUnreachable(e)) down.add(t.session_id, e);
        else log.error(`worker settle ${t.ref}: ${e.message}`);
      }
    }
    woken += await attend(MAX_RESUMES - woken, Date.now(), down);
    down.done();
    return woken;
  }

  // A worker that needs looking at gives its task one turn for it, without waiting for the other
  // workers to end: one gone quiet for QUIET_MS, one past the time it was expected to end, and one a
  // Hermes restart cut off while others still run (when none run, the usual ending turn covers it).
  // Each is raised once (alerted holds what was raised), so a quiet worker that wakes up and goes
  // quiet again is raised again, and extending its expected time (worker_update) re-arms it.
  async function attend(room, now = Date.now(), pass = null) {
    const down = pass || outOfReach();
    if (!onSettle || room <= 0) return 0;
    const since = resumeSince(db, now);
    const rows = db.prepare(`SELECT w.*, t.ref, t.session_id AS task_session FROM tasks t INDEXED BY tasks_open_refs CROSS JOIN workers w ON w.task_id = t.id
      WHERE t.status != 'done' AND t.session_id IS NOT NULL AND w.kind != 'cron_job' AND (w.status = 'running' OR (w.status = 'failed' AND w.ended_at > ?))`).all(since);
    const byTask = new Map();
    for (const w of rows) {
      const a = attentionOf(w, now);
      let key = a ? `${a.kind}:${a.since}` : isCutOff(w) ? `cut:${w.ended_at}` : null;
      if (!key) continue;
      // Already looked at for this spell: once more if nothing has changed ESCALATE_MS later, then never.
      if (w.alerted === key) {
        if (!a || !(w.alerted_at && now - w.alerted_at >= ESCALATE_MS)) continue;
        key = `${key}:again`;
        w.again = true;
      } else if (w.alerted === `${key}:again`) continue;
      if (!a && !rows.some((o) => o.task_id === w.task_id && o.status === 'running')) continue; // the ending turn covers it
      if (!byTask.has(w.task_id)) byTask.set(w.task_id, []);
      byTask.get(w.task_id).push({ w, key });
    }
    let woken = 0;
    for (const [taskId, list] of byTask) {
      if (woken >= room) break;
      const at = list[0].w.task_session;
      if (down.has(at)) continue;
      try {
        const t = db.prepare('SELECT paused_at FROM tasks WHERE id = ?').get(taskId) || {};
        if (Number(t.paused_at || 0) > 0) continue;
        if (await wake(taskId, { kind: 'attention', attention: list.map((x) => x.w), running: list.filter((x) => x.w.status === 'running').map((x) => x.w), ended: [], delivered: [] }, `worker attention ${list[0]?.w.ref}`)) {
          woken++;
          const mark = db.prepare('UPDATE workers SET alerted = ?, alerted_at = ? WHERE id = ?');
          for (const x of list) mark.run(x.key, now, x.w.id);
        }
      } catch (e) {
        if (isUnreachable(e)) down.add(at, e);
        else log.error(`worker attention ${list[0]?.w.ref}: ${e.message}`);
      }
    }
    if (!pass) down.done();
    return woken;
  }

  // At start-up, every helper whose final state isn't recorded yet is read again from its own record
  // (rows stored by an older build, or finished by hand with a Now line left on them, are corrected
  // too); when the way times are read changes (TIMES_VERSION), every helper is. Settled helpers are
  // not read again otherwise.
  async function retime() {
    if (getMeta(db, 'worker_times_version') !== String(TIMES_VERSION)) {
      db.prepare('UPDATE workers SET settled_at = NULL').run();
      setMeta(db, 'worker_times_version', TIMES_VERSION);
    }
    const touched = new Set();
    const rows = db.prepare("SELECT * FROM workers WHERE kind != 'cron_job' AND settled_at IS NULL").all();
    const known = await prefetch(rows);
    for (const w of rows) {
      try {
        if (await refreshOne(w, known)) touched.add(w.task_id);
      } catch (e) {
        // Hermes down: the rest stay unsettled, so the regular pass reads them once it is back.
        if (isUnreachable(e)) break;
        log.error(`worker ${w.id}: ${e.message}`);
      }
    }
    touched.forEach((id) => onChange(id));
    return touched.size;
  }

  // Background processes on their own clock: one host reading for every running one, and a
  // process found gone is settled straight away. The regular pass reads Hermes for every worker
  // (slow when Hermes is busy: minutes, not seconds), so a process's end must not wait behind it.
  // Running ones are left to the regular pass, which keeps their steps current.
  let procBusy = false;
  async function checkProcesses() {
    if (procBusy || !procs) return 0;
    procBusy = true;
    const touched = new Set();
    try {
      const rows = db.prepare("SELECT * FROM workers WHERE kind = 'process' AND status = 'running' AND manual = 0").all();
      const known = await prefetch(rows);
      for (const w of rows) {
        const p = known?.get(w.source_id);
        if (!p || sameProcess(w, p)) continue; // still running, or the host can't say right now
        try {
          if (await refreshOne(w, known)) touched.add(w.task_id);
        } catch (e) {
          if (!isUnreachable(e)) log.error(`worker ${w.id}: ${e.message}`);
        }
      }
    } finally {
      procBusy = false;
      touched.forEach((id) => onChange(id));
    }
    return touched.size;
  }

  let timer = null;
  let procTimer = null;
  let busy = false;
  // A Claude Code or Codex session that picks up again goes back to running. Its transcript may
  // have been deleted since (Claude Code prunes old ones): then it stays as it ended.
  async function reopen() {
    for (const w of db.prepare("SELECT * FROM workers WHERE status = 'finished' AND manual = 0 AND kind IN ('claude_code', 'codex')").all()) {
      try {
        const f = await resolveFile(w);
        if (!f) continue;
        const st = await fs.promises.stat(f).catch(() => null);
        if (st && st.mtimeMs > (w.ended_at || 0) + 1000 && (runSpan(w.kind, await source(w).catch(() => null)).end || 0) > (w.ended_at || 0) + 1000) {
          db.prepare("UPDATE workers SET status = 'running', ended_at = NULL, settled_at = NULL WHERE id = ?").run(w.id);
          onChange(w.task_id);
        }
      } catch (e) {
        log.error(`worker ${w.id}: ${e.message}`);
      }
    }
  }

  // Each part of a pass runs on its own: one failing (a worker whose record can't be read) never
  // stops the others. Hermes unreachable stops the pass (thrown on), reported once; when only one agent
  // or copy is, the tasks elsewhere are still done (outOfReach).
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const part = async (what, fn) => {
        try {
          await fn();
          return true;
        } catch (e) {
          if (isUnreachable(e)) throw e;
          log.error(`${what}: ${e.message}`);
          return false;
        }
      };
      const ok = [await part('worker discovery', discover), await part('worker reopen', reopen)];
      // The tasks with a worker to poll (POLLED), from three small indexes: as one OR it read every worker.
      const polled = db.prepare("SELECT task_id FROM workers WHERE status = 'running' UNION SELECT task_id FROM workers WHERE kind = 'cron_job' UNION SELECT task_id FROM workers WHERE settled_at IS NULL").all();
      // One task at a time with the thread given back in between: a scheduled check's refresh does
      // no I/O, so hundreds of them ran as one unbroken stretch.
      const down = outOfReach();
      const sessionOf = db.prepare('SELECT session_id FROM tasks WHERE id = ?');
      for (const r of polled) {
        const sid = sessionOf.get(r.task_id)?.session_id;
        if (down.has(sid)) continue;
        try {
          ok.push(await part(`worker refresh ${r.task_id}`, () => refresh(r.task_id)));
        } catch (e) {
          down.add(sid, e);
        }
        await new Promise((res) => setImmediate(res));
      }
      ok.push(await part('worker settle', () => settle(down)));
      if (ok.every(Boolean)) setMeta(db, PASS_OK_KEY, Date.now());
    } catch (e) {
      // Hermes down or restarting: this pass stops here and the client reports the outage once.
      if (!isUnreachable(e)) log.error(`worker poll: ${e.message}`);
    } finally {
      busy = false;
    }
  }

  return {
    seesProcesses: !!procs,
    attach, attachTool,
    update,
    get,
    show,
    list,
    source,
    refresh,
    fromEvent,
    discover,
    pending,
    settle,
    waking: () => [...waking.keys()],
    attend,
    tick,
    retime,
    checkProcesses,
    running: (taskId) => db.prepare("SELECT * FROM workers WHERE task_id = ? AND status = 'running' ORDER BY n").all(taskId),
    start(ms = 20_000) {
      timer = setInterval(tick, ms);
      procTimer = setInterval(() => checkProcesses().catch((e) => log.error(`process check: ${e.message}`)), ms);
      retime()
        .catch((e) => log.error(`worker retime: ${e.message}`))
        .finally(() => tick());
    },
    stop: () => {
      clearInterval(timer);
      clearInterval(procTimer);
    },
  };
}

// The runs of a scheduled check attached to a task, for its task page: the
// newest `shown` since it was attached, oldest first, and whether there are earlier ones (they are on
// the check's own page). cron_runs.started_at is in seconds and the attach time in ms: comparing
// started_at * 1000 with it left cron_runs_job matching the job alone, so each refresh of the task
// page read every run the job ever had, outputs included (9,262 for the busiest), and linked and
// rendered all 8,210 since it was attached.
export const CHECK_RUNS_SHOWN = 500;
export function checkRuns(db, w, shown = CHECK_RUNS_SHOWN) {
  const rows = db
    .prepare('SELECT session_id, started_at, checked, final_text FROM cron_runs WHERE cron_job_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?')
    .all(w.source_id, w.started_at / 1000, shown + 1);
  const earlier = rows.length > shown;
  return { runs: rows.slice(0, shown).reverse(), earlier };
}
