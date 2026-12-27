import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOutage, LONG_OUTAGE_MS } from './agents/shared.js';

// How an ssh bridge call ended, read the same way by every bridge on the agent's host (procs,
// runs, token ledger, usage, step labels, file names), and by the programs run on this machine
// whose failure would otherwise be logged or remembered (AI accounts, thumbnails).
//
// A release restarts the app with `systemctl --user restart techteamup`: systemd sends SIGTERM to
// the whole service, the ssh children of any bridge call still in flight included. ssh killed
// before its session is up ends with no exit code (signal SIGTERM); once the session is up ssh
// catches the signal and exits 255 with nothing on stderr. Those calls died with the app's own
// restart, not because the host failed, yet each was logged as a host error
// (ten false rows on one release day). So a failed call made while the app is
// stopping comes back with `stopped` set, and the callers don't log it.
//
// The child can see the signal before the app's own SIGTERM handler has run, so an ending that
// looks like a stop (a stop signal, or exit 255 with no reason) waits a moment for that handler
// before it is judged. A real failure is still an error: ssh's exit 255 says why on stderr (the
// host itself out of reach is one outage for every bridge, below), and any other ending while the app
// keeps running is logged.

let stopping = false;
export const appStopping = () => stopping;
// Called first thing by the app's SIGTERM/SIGINT handler (src/server.js).
export function markStopping() {
  stopping = true;
}
export function resetStopping() {
  stopping = false; // tests only
}

// Time given to the app's SIGTERM handler when a child sees the signal first. The handler is
// already queued when the child dies (both come from the same signal), so this is generous.
export const STOP_GRACE_MS = 1000;

const STOP_SIGNALS = new Set(['SIGTERM', 'SIGINT', 'SIGHUP']);

// The last line ssh (or the bridge) wrote to stderr: the reason a call failed, kept short.
export const reasonOf = (stderr) =>
  String(stderr || '')
    .trim()
    .split('\n')
    .pop()
    .trim()
    .slice(0, 160);

// Could this ending be the service being stopped? Never our own timeout kill. The stop also ends the
// helper that starts the app's programs (spawner.js), which cuts off whatever it was running.
export const maybeStopped = ({ code, signal, stderr, timedOut, error }) => !timedOut && (!!error?.helperGone || STOP_SIGNALS.has(signal) || (code === 255 && !reasonOf(stderr)));

// "exit 255 (ssh: connect to host x port 22: Connection timed out)", "ended by SIGTERM",
// "no answer within 20s".
export function describeEnd({ code, signal, stderr, timedOut, timeoutSec, error }) {
  if (error) return error.message;
  const how = timedOut ? `no answer within ${timeoutSec}s` : code != null ? `exit ${code}` : `ended by ${signal || 'a signal'}`;
  const why = reasonOf(stderr);
  return why ? `${how} (${why})` : how;
}

// The Error for a failed call, `stopped` set when the app is stopping. Resolves (never rejects).
export async function endError(message, end, { graceMs = STOP_GRACE_MS, make = (m) => new Error(m) } = {}) {
  const cut = await cutByStop(end, { graceMs });
  const e = make(message);
  if (cut) e.stopped = true;
  if (end.hostDown) e.hostDown = true;
  return e;
}

// Whether a program that ended badly was cut off by the app's own stop (for callers with no Error to make).
export async function cutByStop(end, { graceMs = STOP_GRACE_MS } = {}) {
  if (!stopping && maybeStopped(end)) await new Promise((r) => setTimeout(r, graceMs));
  return stopping;
}

// For callers: a failure that is only the app stopping is not logged.
export const isStopped = (e) => !!e?.stopped;

// The agent's host out of reach is one state, kept here for every bridge, because every bridge call
// ends here. ssh words one outage several ways (reset by, closed by, timed out, no route to host), so
// readers that each compared the last message logged one restart hundreds of times, in a dozen
// entries. Now the host's outage is reported once (createOutage, as for the agent's API) and its end
// is one log line; a reader sees isHostDown(e), keeps what it last read and says nothing.
//
// What stays the reader's own to report: a bridge that answers with an error or something that isn't
// JSON, a key the host refuses, no answer in time from a host that is otherwise there, and one bridge
// that can't connect while the others get through (told once, by isHostDown being false once).
export const isHostDown = (e) => !!e?.hostDown;

// ssh's own words for a connection it couldn't make or keep. Anything else with exit 255 is not known
// to be the host (a script there can end with 255 too).
const LOST = /^(?:ssh: connect to host |ssh: Could not resolve hostname |kex_exchange_identification: |banner exchange: |client_loop: |Timeout, server |Read from remote host |Connection (?:reset|closed|refused|timed out)\b|Connection to \S+ (?:port \d+ )?(?:timed out|closed by remote host)|Shared connection to \S+ closed)/;
export const lostConnection = (end) => !end.error && !end.timedOut && end.code === 255 && LOST.test(reasonOf(end.stderr));

// Every bridge is asked at least once a minute, so in this long the others have been heard from too:
// a shorter wait would take one bridge's fault for the host's.
export const HOST_GRACE_MS = 90_000;
// A restart starts when it was due, give or take the host's clock.
const RESTART_SLACK_MS = 60_000;
let hostLog = null; // null = the console, as it is when the line is written
const hosts = new Map();
export function resetHosts({ log = null } = {}) {
  hosts.clear(); // tests only
  hostLog = log;
}
function hostOf(host) {
  let h = hosts.get(host);
  if (!h) {
    h = { lastOk: 0, restartAt: null, lost: new Map() }; // lost: key -> { othersFrom, told }
    // A restart the host said was coming is no error unless it runs past any routine one.
    const graceMs = (since) => (h.restartAt != null && since >= h.restartAt - RESTART_SLACK_MS ? LONG_OUTAGE_MS : HOST_GRACE_MS);
    h.outage = createOutage({ name: `Host ${host}`, log: hostLog || console, graceMs, now: () => Date.now() });
    hosts.set(host, h);
  }
  return h;
}
// When the host is due to restart (ms), as it last said (the runs bridge's health); null = no restart planned.
export function noteRestart(host, at) {
  hostOf(host).restartAt = Number(at) > 0 ? Number(at) : null;
}

// Reads one ending for what it says about the host, and marks it (`hostDown`) when it is the host's.
function judgeHost(host, key, end, startedAt) {
  if (!host || stopping) return;
  const h = hostOf(host);
  const now = Date.now();
  if (!lostConnection(end)) {
    if (end.timedOut) end.hostDown = h.outage.state().down; // part of an outage already going, else its own
    else if (end.code != null && end.code !== 255) {
      h.lastOk = now;
      h.lost.delete(key);
      for (const k of h.lost.values()) k.othersFrom ??= now;
      h.outage.up();
    }
    return;
  }
  let k = h.lost.get(key);
  if (!k) h.lost.set(key, (k = { othersFrom: null, told: false }));
  end.hostDown = true;
  // Nobody has got through since this bridge lost it (or for a good while): the host is away.
  if (k.othersFrom == null || startedAt - h.lastOk > 2 * HOST_GRACE_MS) h.outage.down(new Error(`no answer over ssh: ${reasonOf(end.stderr)}`), startedAt);
  else if (!k.told && h.lastOk - k.othersFrom >= HOST_GRACE_MS) {
    k.told = true;
    end.hostDown = false;
  }
}

// One login per bridge, not one per call. Every bridge read (worker turns and progress,
// processes, usage, runs, the token ledger, files, step labels) used to start its own `ssh`, a
// fresh login each time: ~60-110 logins a minute in normal running, and when many workers were
// polled together more than 10 were mid-login at once, past sshd's default MaxStartups (10:30:100),
// so the agent's host dropped them ("Connection reset/closed by ... port 22")
// and worker rows, process pages and usage went stale. So every call goes through runSsh,
// which:
//   - shares one ssh connection per host and key (OpenSSH ControlMaster): each call is a new
//     session on it, still under that key's forced command, so the host sees one login per bridge
//     key instead of one per read. Each key has its own control socket; a socket is never shared
//     between keys, as that would run one bridge's command under another's key;
//   - lets the first call for a host and key log in alone while there is no shared connection
//     yet, so a burst (the app starting, a quiet spell ending) opens one connection, not dozens;
//   - runs at most MAX_PER_HOST ssh processes per host at once (under sshd's MaxStartups and its
//     10 sessions per connection);
//   - gives identical reads already in flight one answer instead of asking twice.
export const MAX_PER_HOST = 6;
export const CONTROL_PERSIST_SEC = 300;
const VALUE_OPTS = new Set(['-i', '-o', '-p', '-l', '-F', '-J', '-b', '-c', '-E', '-m', '-S', '-W', '-w', '-B', '-D', '-L', '-R', '-O', '-Q']);

// The key (-i) and host of an ssh argument list, and where the host sits in it.
export function targetOf(args) {
  let key = '';
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (VALUE_OPTS.has(a)) {
      if (a === '-i') key = String(args[i + 1] ?? '');
      i++;
    } else if (!a.startsWith('-')) return { key, host: a, at: i };
  }
  return { key, host: '', at: -1 };
}

let controlDir;
// A private directory for the control sockets (mode 700, ours only), under the user's runtime
// dir (cleared at boot) where there is one. None usable: calls still work, one login each.
export function controlDirOf(env = process.env) {
  if (controlDir !== undefined) return controlDir;
  const base = env.TTU_SSH_CONTROL_DIR || path.join(env.XDG_RUNTIME_DIR || path.join(os.homedir(), '.cache'), 'techteamup-ssh');
  controlDir = null;
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.chmodSync(base, 0o700);
    const st = fs.statSync(base);
    if (st.isDirectory() && (typeof process.getuid !== 'function' || st.uid === process.getuid())) controlDir = base;
  } catch {
    // left null
  }
  return controlDir;
}
export function setControlDir(dir) {
  controlDir = dir; // tests only (undefined = work it out again)
}

// One socket per host and key (a short hash: socket paths are limited to ~100 characters).
export const controlPathOf = (dir, key, host) => path.join(dir, crypto.createHash('sha256').update(`${key}\0${host}`).digest('hex').slice(0, 20));

// The arguments with connection sharing added before the host, plus keepalives so a shared
// connection that has died is noticed in seconds rather than hanging every call on it.
export function shareArgs(args, controlPath) {
  const { host, at } = targetOf(args);
  if (!host || !controlPath || args.some((a) => String(a).startsWith('ControlMaster='))) return args;
  return [...args.slice(0, at), '-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', `ControlPersist=${CONTROL_PERSIST_SEC}`, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...args.slice(at)];
}

const slots = new Map(); // host -> { active, waiting: [] }
const opening = new Map(); // control path -> the call making the shared connection
const inFlight = new Map(); // identical read -> its promise
export const sshStats = { started: 0, peak: 0, active: 0 }; // tests and diagnostics
export function resetSsh() {
  slots.clear();
  opening.clear();
  inFlight.clear();
  Object.assign(sshStats, { started: 0, peak: 0, active: 0 });
}

async function slot(host) {
  let s = slots.get(host);
  if (!s) slots.set(host, (s = { active: 0, waiting: [] }));
  if (s.active >= MAX_PER_HOST) await new Promise((r) => s.waiting.push(r));
  s.active++;
  return () => {
    s.active--;
    s.waiting.shift()?.();
  };
}

const socketUp = (p) => {
  try {
    return fs.statSync(p).isSocket();
  } catch {
    return false;
  }
};

// Runs `ssh <args>` and collects its output and how it ended: { out (Buffer), end }. Never
// rejects; a spawn failure is an ending with `error`. `timeoutMs` kills a call that hangs. With
// `out` (a writable stream) the output is streamed there instead of collected.
// Characters that could change the remote command where a host's key has no forced command (ssh
// joins the remote words into one line for the remote shell). No bridge request needs them.
const UNSAFE_REMOTE = /[;|$`&<>\n\r'"\\\0]/;
export function runSsh(spawnImpl, args, opts = {}) {
  const { host, key, at } = targetOf(args);
  if (at >= 0 && args.slice(at + 1).some((a) => UNSAFE_REMOTE.test(String(a)))) {
    const error = new Error('a request word with shell characters was refused');
    return Promise.resolve({ out: Buffer.alloc(0), end: { code: null, signal: null, stderr: error.message, error } });
  }
  const id = opts.input == null && !opts.out ? JSON.stringify([args, opts.timeoutMs ?? null]) : null;
  if (id && inFlight.has(id)) return inFlight.get(id);
  const dir = host ? controlDirOf() : null;
  const cp = dir ? controlPathOf(dir, key, host) : null;
  const run = (async () => {
    // While there is no shared connection, the call making one goes alone; the rest wait for it.
    // The claim is made before anything is awaited, so a burst can't all slip past it together.
    let mine = null;
    for (;;) {
      if (!cp || socketUp(cp)) break;
      if (!opening.has(cp)) {
        let done;
        mine = new Promise((r) => (done = r));
        mine.done = done;
        opening.set(cp, mine);
        break;
      }
      await Promise.race([opening.get(cp), new Promise((r) => setTimeout(r, 100))]); // go once the socket is up
    }
    const release = host ? await slot(host) : () => {};
    try {
      const startedAt = Date.now();
      const r = await spawnOnce(spawnImpl, cp ? shareArgs(args, cp) : args, opts);
      judgeHost(host, key, r.end, startedAt);
      return r;
    } finally {
      if (mine) {
        if (opening.get(cp) === mine) opening.delete(cp);
        mine.done();
      }
      release();
    }
  })();
  if (id) {
    inFlight.set(id, run);
    run.finally(() => inFlight.delete(id));
  }
  return run;
}

function spawnOnce(spawnImpl, args, { timeoutMs, timeoutSec, stdio = ['ignore', 'pipe', 'pipe'], input, out: sink } = {}) {
  return new Promise((resolve) => {
    let p;
    try {
      p = spawnImpl('ssh', args, { stdio });
    } catch (error) {
      return resolve({ out: Buffer.alloc(0), end: { code: null, signal: null, stderr: error.message, error } });
    }
    sshStats.started++;
    sshStats.active++;
    sshStats.peak = Math.max(sshStats.peak, sshStats.active);
    const out = [];
    let err = '';
    let timedOut = false;
    let done = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            p.kill('SIGKILL');
          }, timeoutMs)
        : null;
    const finish = (end) => {
      if (done) return;
      done = true;
      sshStats.active--;
      if (timer) clearTimeout(timer);
      resolve({ out: Buffer.concat(out), end: { ...end, stderr: err, timedOut, timeoutSec } });
    };
    if (sink) p.stdout.pipe(sink);
    else p.stdout.on('data', (d) => out.push(Buffer.from(d)));
    p.stderr?.on('data', (d) => {
      if (err.length < 8192) err += d;
    });
    p.on('error', (error) => {
      err ||= error.message;
      finish({ code: null, signal: null, error });
    });
    p.on('close', (code, signal) => finish({ code, signal }));
    if (p.stdin) {
      p.stdin.on('error', () => {});
      p.stdin.end(input ?? '');
    }
  });
}
