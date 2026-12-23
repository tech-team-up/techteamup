// Child processes are started by a small helper process, never by the app itself.
//
// Starting a process copies the starting process's memory map, all of it, on its one thread: from the
// app (well over a gigabyte with its caches) each start held the thread ~40-80 ms, and with the ssh
// bridges, thumbnails and voice tidying starting about two a second, starts that landed together
// added up to the second-long freezes at the top of the hour. The helper holds
// a few tens of megabytes, so a start there costs about a millisecond on its own thread, and the app
// only passes messages.
//
// spawn() takes the same (cmd, args, { stdio, cwd, env }) as child_process.spawn and returns a
// stand-in with what callers use: stdout/stderr streams, stdin, pid, kill(), and the 'spawn', 'error',
// 'exit' and 'close' events in that order. execFile() is the callback form. If the helper can't be
// started at all, the direct child_process call is used, so nothing stops working.
import { fork, spawn as directSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';

const CHILD = new URL('./spawnerchild.js', import.meta.url);
const HIGH_WATER = 1024 * 1024; // what is held for a slow reader before the program is asked to wait

let helper = null;
let nextId = 1;
const live = new Map();
export const spawnerStats = { helperStarts: 0, direct: 0, viaHelper: 0 }; // tests and diagnostics

// Start the helper now: at start-up the app is still small, so even this one start is cheap.
export function startSpawner() {
  if (helper) return helper;
  try {
    helper = fork(CHILD, [], {
      // Not the app's own flags: an inspector or a large heap limit belongs to the app, not the helper.
      execArgv: ['--max-old-space-size=64'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
  } catch {
    helper = null;
    return null;
  }
  spawnerStats.helperStarts++;
  const h = helper;
  h.on('message', onMessage);
  const gone = () => {
    if (helper === h) helper = null;
    // Whatever it was running is ended with it (spawnerchild.js kills them on disconnect).
    // helperGone: the program was cut off, not refused a start (bridge.js: the app's own stop, or a fault).
    for (const c of live.values()) if (c._via === h) c._fail(Object.assign(new Error('the process helper stopped'), { helperGone: true }));
  };
  h.on('exit', gone);
  h.on('error', gone);
  idle(h);
  return h;
}

// Nothing in flight: the helper must not keep a script or test alive by itself.
function idle(h) {
  if ([...live.values()].some((c) => c._via === h)) return;
  h.unref();
  h.channel?.unref?.();
}
function busy(h) {
  h.ref();
  h.channel?.ref?.();
}

function onMessage(m) {
  const c = live.get(m?.id);
  if (c) c._on(m);
}

class HelperChild extends EventEmitter {
  constructor(h, id, stdio) {
    super();
    this._via = h;
    this._id = id;
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this._ended = false;
    const out = (s) => {
      if (stdio[s === 'stdout' ? 1 : 2] !== 'pipe') return null;
      let paused = false;
      const r = new Readable({
        highWaterMark: HIGH_WATER,
        read: () => {
          if (paused) {
            paused = false;
            this._send({ t: 'resume', s });
          }
        },
      });
      r._pause = () => {
        if (!paused) {
          paused = true;
          this._send({ t: 'pause', s });
        }
      };
      return r;
    };
    this.stdout = out('stdout');
    this.stderr = out('stderr');
    this.stdin =
      stdio[0] === 'pipe'
        ? new Writable({
            write: (chunk, enc, cb) => {
              this._send({ t: 'in', data: Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc) });
              cb();
            },
            final: (cb) => {
              this._send({ t: 'inend' });
              cb();
            },
          })
        : null;
  }
  _send(m) {
    try {
      if (this._via.connected) this._via.send({ ...m, id: this._id });
    } catch {
      // the helper is going: _fail reports it
    }
  }
  kill(sig = 'SIGTERM') {
    if (this._ended) return false;
    this.killed = true;
    this._send({ t: 'kill', sig });
    return true;
  }
  _on(m) {
    if (m.t === 'spawned') {
      this.pid = m.pid;
      this.emit('spawn');
    } else if (m.t === 'data') {
      const r = this[m.s];
      if (r && !r.destroyed && !r.push(Buffer.from(m.data.buffer, m.data.byteOffset, m.data.byteLength))) r._pause();
    } else if (m.t === 'error') {
      const e = Object.assign(new Error(m.message), { code: m.code, errno: m.errno, syscall: m.syscall, path: m.path });
      this.emit('error', e);
      // A program that could not start: a direct spawn follows the error with 'close' (-2 for a
      // missing program), which the helper passes on. Only a start that threw outright has none.
      if (m.sync) this._finish(null, null, true);
    } else if (m.t === 'exit') {
      this.exitCode = m.code;
      this.signalCode = m.signal;
      this.emit('exit', m.code, m.signal);
    } else if (m.t === 'close') this._finish(m.code, m.signal, true);
  }
  // 'close' comes once everything the program wrote has been read, as with a direct spawn: a reader
  // that collects on 'data' and reads the total on 'close' gets all of it.
  _finish(code, signal, close) {
    if (this._ended) return;
    this._ended = true;
    live.delete(this._id);
    idle(this._via);
    const streams = [this.stdout, this.stderr].filter(Boolean);
    let left = streams.length;
    const done = () => {
      if (--left > 0) return;
      if (close) this.emit('close', code, signal);
    };
    if (!streams.length) return close && queueMicrotask(() => this.emit('close', code, signal));
    for (const r of streams) {
      r.once('end', done);
      r.once('close', () => (r.readableEnded ? null : done()));
      r.push(null);
      // Output nobody reads is let go, so it can't hold 'close' back.
      if (r.readableFlowing === null) r.resume();
    }
  }
  _fail(err) {
    if (this._ended) return;
    this.emit('error', err);
    this._finish(null, 'SIGKILL', true);
  }
}

const stdioOf = (s) => {
  const a = Array.isArray(s) ? s : [s ?? 'pipe', s ?? 'pipe', s ?? 'pipe'];
  return [0, 1, 2].map((i) => a[i] ?? 'pipe');
};

export function spawn(cmd, args = [], opts = {}) {
  if (!Array.isArray(args)) [args, opts] = [[], args || {}];
  const stdio = stdioOf(opts.stdio);
  // Only plain pipes and 'ignore' go through the helper; anything else (an fd, 'inherit', ipc) is
  // the caller's own wiring and is started directly.
  const plain = stdio.every((s) => s === 'pipe' || s === 'ignore') && !opts.detached;
  const h = plain ? startSpawner() : null;
  if (!h || !h.connected) {
    spawnerStats.direct++;
    return directSpawn(cmd, args, opts);
  }
  spawnerStats.viaHelper++;
  const id = nextId++;
  const c = new HelperChild(h, id, stdio);
  live.set(id, c);
  busy(h);
  const send = { cwd: opts.cwd, env: opts.env, stdio, windowsHide: true };
  c._send({ t: 'spawn', cmd: String(cmd), args: args.map(String), opts: JSON.parse(JSON.stringify(send)) });
  return c;
}

// child_process.execFile's callback form, for the few callers that use it: (err, stdout, stderr).
export function execFile(cmd, args = [], opts = {}, cb = () => {}) {
  if (typeof args === 'function') [args, opts, cb] = [[], {}, args];
  else if (typeof opts === 'function') [opts, cb] = [{}, opts];
  const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  let failed = null;
  p.stdout.on('data', (d) => (out += d));
  p.stderr.on('data', (d) => (err += d));
  const timer = opts.timeout > 0 ? setTimeout(() => p.kill(opts.killSignal || 'SIGTERM'), opts.timeout) : null;
  let called = false;
  const end = (e) => {
    if (called) return;
    called = true;
    if (timer) clearTimeout(timer);
    cb(e, out, err);
  };
  p.on('error', (e) => {
    failed = e;
    end(e);
  });
  p.on('close', (code, signal) => {
    if (failed) return;
    end(code === 0 ? null : Object.assign(new Error(`Command failed: ${cmd} ${args.join(' ')}\n${err}`), { code, signal, killed: p.killed }));
  });
  return p;
}
