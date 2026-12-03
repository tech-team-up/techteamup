// The small process that starts the app's child processes (spawner.js). It holds almost no memory,
// so starting a process here costs about a millisecond and never stops the app's own thread.
import { spawn } from 'node:child_process';

const kids = new Map();
const send = (m) => {
  if (process.connected) process.send(m);
};

process.on('message', (m) => {
  if (!m || typeof m !== 'object') return;
  const k = kids.get(m.id);
  if (m.t === 'spawn') return start(m);
  if (!k) return;
  if (m.t === 'in') k.stdin?.write(Buffer.from(m.data));
  else if (m.t === 'inend') k.stdin?.end();
  else if (m.t === 'kill') {
    try {
      k.kill(m.sig || 'SIGTERM');
    } catch {
      // already gone
    }
  } else if (m.t === 'pause') k[m.s]?.pause();
  else if (m.t === 'resume') k[m.s]?.resume();
});

function start({ id, cmd, args, opts }) {
  let p;
  try {
    p = spawn(cmd, args, opts);
  } catch (e) {
    return send({ t: 'error', id, message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, sync: true });
  }
  kids.set(id, p);
  p.on('spawn', () => send({ t: 'spawned', id, pid: p.pid }));
  for (const s of ['stdout', 'stderr']) p[s]?.on('data', (d) => send({ t: 'data', id, s, data: d }));
  p.stdin?.on('error', () => {}); // the program closed its input early: like a direct spawn, not a fault of ours
  p.on('error', (e) => send({ t: 'error', id, message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path }));
  p.on('exit', (code, signal) => send({ t: 'exit', id, code, signal }));
  p.on('close', (code, signal) => {
    kids.delete(id);
    send({ t: 'close', id, code, signal });
  });
}

// The app went away (restart, crash): nothing started for it may outlive it.
process.on('disconnect', () => {
  for (const p of kids.values()) {
    try {
      p.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  process.exit(0);
});
