// Background processes the assistant started for a task (a `hermes -z` run under nohup, a script
// under a systemd unit, any long command) run on the agent's host, not here. A forced command there
// (ttu_proc_serve.py, its own key; maintained in bridges/) answers two questions:
//   procs <pid>...           whether each is still running, when it started, and for a hermes -z
//                            run the Hermes session it is writing (polled for every running one);
//   show <pid> <started_at>  what one run's page shows: its command and the script's own
//                            description, the last lines of its output (secrets masked), what it
//                            is running now and the Hermes runs it started. The host remembers
//                            these while the process lives, so a finished run still shows them.
// The key can do nothing but ask; no environment or secrets folder is ever read.
import { spawn } from './spawner.js'; // never from the app itself (SYS-1346)
import { describeEnd, endError, runSsh } from './bridge.js';

export const MAX_PIDS = 50;
// A systemd --user unit as agents name it (`systemd-run --user --unit=x` runs as x.service).
export const UNIT_ID = /^[A-Za-z0-9][A-Za-z0-9@_.:-]*\.service$/;

async function ask(host, key, args, timeoutSec, spawnImpl) {
  const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host, ...args], { timeoutMs: (timeoutSec + 20) * 1000, timeoutSec: timeoutSec + 20 });
  if (end.code !== 0) throw await endError(`process host answered ${describeEnd(end)}`, end);
  try {
    return JSON.parse(out.toString('utf8'));
  } catch {
    throw new Error('process host answered something that is not JSON');
  }
}

export function sshProcsReader({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (pids) => {
    const list = [...new Set(pids.map(String).filter((p) => /^\d+$/.test(p)))].slice(0, MAX_PIDS);
    if (!list.length) return { procs: {} };
    const d = await ask(host, key, ['procs', ...list], timeoutSec, spawnImpl);
    return { now: d.now, procs: d.procs && typeof d.procs === 'object' ? d.procs : {} };
  };
}

// A unit's main process (agents attach `<name>.service`; the worker is its main process by PID):
//   unit <name>.service      { found, active, pid (0 when none runs), started_at }
export function sshUnitReader({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (unit) => {
    if (!UNIT_ID.test(String(unit)) || String(unit).includes('..')) return { unit, found: false, pid: 0 };
    return ask(host, key, ['unit', String(unit)], timeoutSec, spawnImpl);
  };
}

// One run's page detail; startedSec is the process's own start (to tell it from a later process
// given the same PID).
export function sshProcShow({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (pid, startedSec) => {
    if (!/^\d+$/.test(String(pid)) || !(startedSec > 0)) return { found: false };
    return ask(host, key, ['show', String(pid), String(Math.round(startedSec * 100) / 100)], timeoutSec, spawnImpl);
  };
}

// Whether Hermes turns are really going: every turn runs inside the gateway, a hermes -z
// run whose launcher has gone and a delegate_task helper included.
//   sessions <id>...   { gateway_started_at, sessions: { <id>: { found, beat_at, doing, ended_at, .. } } }
export const SESSION_WORD = /^[A-Za-z0-9][A-Za-z0-9_.-]{2,120}$/;
export function sshTurnsReader({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (ids) => {
    const list = [...new Set(ids.map(String).filter((s) => SESSION_WORD.test(s)))].slice(0, MAX_PIDS);
    if (!list.length) return { sessions: {} };
    return ask(host, key, ['sessions', ...list], timeoutSec, spawnImpl);
  };
}

// Progress files workers declare (one line per item done):
//   progress <path>...  { files: { <path>: { found, lines, mtime, last } } }
export function sshProgressReader({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (paths) => {
    const list = [...new Set(paths.map(String).filter((p) => /^(?:\/|~\/)\S+$/.test(p) && !p.split('/').includes('..')))].slice(0, 20);
    if (!list.length) return { files: {} };
    return ask(host, key, ['progress', ...list], timeoutSec, spawnImpl);
  };
}
