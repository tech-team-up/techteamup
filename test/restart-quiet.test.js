import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { markStopping, resetStopping } from '../src/bridge.js';
import { sshProcsReader } from '../src/procs.js';
import { sshRunsReader, createRunSync } from '../src/runs.js';
import { sshLedgerReader, createTokenUse } from '../src/tokens.js';
import { sshUsageReader, createUsage } from '../src/usage.js';
import { sshLabelComplete } from '../src/agents/hermes/labels.js';
import { createWorkers } from '../src/workers.js';
import { getTask } from '../src/db.js';
import { setup } from './helpers.js';

// A release restarts the app (`systemctl --user restart techteamup`): systemd's SIGTERM reaches the
// ssh child of every bridge call still in flight. ssh dies by the signal before its session is up
// (exit code null) or exits 255 once it is up. Each was logged as a host error: false rows on
// /errors after every release. A call killed by the app's own stop is
// not logged; a real host failure still is.

// One ssh child as node's spawn gives it; `end` is how it finishes.
function fakeSpawn() {
  const children = [];
  const spawnImpl = () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.stdin = Object.assign(new EventEmitter(), { end() {} });
    p.kill = (sig) => setImmediate(() => p.emit('close', null, sig));
    p.end = ({ code = null, signal = null, stderr = '', stdout = '' } = {}) => {
      if (stdout) p.stdout.emit('data', Buffer.from(stdout));
      if (stderr) p.stderr.emit('data', Buffer.from(stderr));
      p.emit('close', code, signal);
    };
    children.push(p);
    return p;
  };
  return { spawnImpl, children, next: async () => {
      const until = Date.now() + 2000;
      while (!children.length) {
        if (Date.now() > until) throw new Error('the bridge never started ssh');
        await new Promise((r) => setTimeout(r, 2));
      }
      return children.shift();
    },
  };
}
const recorder = () => {
  const errors = [];
  return { errors, log: { log() {}, error: (m) => errors.push(String(m)) } };
};
const opts = (ssh) => ({ host: 'agent@agent-host', key: '/k', spawnImpl: ssh.spawnImpl });
// What systemd's stop does to a call in flight: the handler runs, the child dies by the signal.
const restart = (child, end = { signal: 'SIGTERM' }) => {
  markStopping();
  child.end(end);
};

test('a restart with a runs read in flight records nothing; a real host failure still does', async (t) => {
  t.after(resetStopping);
  const { db } = setup();
  const ssh = fakeSpawn();
  const { errors, log } = recorder();
  const sync = createRunSync({ db, read: sshRunsReader(opts(ssh)), log });
  // Genuine: the host is unreachable while the app runs.
  let p = sync.syncAll();
  (await ssh.next()).end({ code: 255, stderr: 'ssh: connect to host agent port 22: Connection timed out\n' });
  await p;
  assert.deepEqual(errors, ['runs sync failed: runs host answered exit 255 (ssh: connect to host agent port 22: Connection timed out)']);
  // The restart: ssh was up and exits 255 with nothing to say.
  errors.length = 0;
  p = sync.syncAll();
  restart(await ssh.next(), { code: 255 });
  assert.equal(await p, null);
  assert.deepEqual(errors, []);
});

test('a restart with ledger reads in flight records nothing, for the main agent and the team agents', async (t) => {
  t.after(resetStopping);
  const { db } = setup();
  // One other agent on the host already has its slot.
  db.prepare("INSERT INTO meta (key, value) VALUES ('token_agent_slots', ?)").run(JSON.stringify({ ash: 1 }));
  const ssh = fakeSpawn();
  const { errors, log } = recorder();
  const tokens = createTokenUse({ db, read: sshLedgerReader(opts(ssh)), log });
  // The main agent reads fine, then the stop lands on a team agent's read.
  const p = tokens.syncOnce();
  (await ssh.next()).end({ code: 0, stdout: JSON.stringify({ calls: [], max_id: 0 }) });
  restart(await ssh.next());
  assert.equal(await p, 0);
  assert.deepEqual(errors, []);
  // A real failure after the app is back.
  resetStopping();
  const q = tokens.syncOnce();
  (await ssh.next()).end({ code: 255, stderr: 'Connection closed by 100.64.0.10 port 22\n' });
  await q;
  assert.deepEqual(errors, ['token usage: ledger host answered exit 255 (Connection closed by 100.64.0.10 port 22) without JSON']);
});

test('a restart with a process read in flight records nothing; a genuine non-zero exit still does', async (t) => {
  t.after(resetStopping);
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  // Every read this pass ends the same way (a pass may ask more than once).
  let how = null;
  const base = fakeSpawn();
  const ssh = { spawnImpl: (...a) => { const c = base.spawnImpl(...a); setImmediate(() => how(c)); return c; } };
  const { errors, log } = recorder();
  const workers = createWorkers({ db, adapter, log, procs: sshProcsReader(opts(ssh)) });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'process', id: '3050208', title: 'Build' });
  const id = getTask(db, 'SYS-1').id;
  how = (c) => c.end({ code: 1, stderr: 'bridge: bad request\n' });
  await workers.refresh(id);
  assert.deepEqual(errors, ['process host: process host answered exit 1 (bridge: bad request)']);
  errors.length = 0;
  how = (c) => restart(c);
  await workers.refresh(id);
  assert.deepEqual(errors, []);
  assert.equal(workers.get('SYS-1', 1).status, 'running', 'state kept as it is, never guessed');
});

test('the child can see the signal before the app does: the call waits for the stop handler', async (t) => {
  t.after(resetStopping);
  const ssh = fakeSpawn();
  const read = sshUsageReader(opts(ssh));
  const p = read().catch((e) => e);
  (await ssh.next()).end({ signal: 'SIGTERM' });
  setTimeout(markStopping, 50);
  assert.equal((await p).stopped, true);
});

test('a signal nobody in the app sent is still an error once the grace has passed', async (t) => {
  t.after(resetStopping);
  const ssh = fakeSpawn();
  const { errors, log } = recorder();
  const usage = createUsage({ read: sshUsageReader(opts(ssh)), log });
  const p = usage.get();
  (await ssh.next()).end({ signal: 'SIGTERM' });
  await p;
  assert.deepEqual(errors, ['usage: usage host answered ended by SIGTERM']);
});

test('the label bridge stopped by a restart is a stop, not an outage to report', async (t) => {
  t.after(resetStopping);
  const ssh = fakeSpawn();
  const complete = sshLabelComplete(opts(ssh));
  let p = complete('s', 'u').catch((e) => e);
  restart(await ssh.next(), { code: 255 });
  let e = await p;
  assert.equal(e.stopped, true);
  assert.equal(e.modelUnavailable, true, 'the job stays queued');
  resetStopping();
  p = complete('s', 'u').catch((x) => x);
  (await ssh.next()).end({ code: 255, stderr: 'ssh: connect to host agent port 22: No route to host\n' });
  e = await p;
  assert.equal(e.stopped, undefined);
  assert.match(e.message, /exit 255 \(ssh: connect to host agent port 22: No route to host\)/);
});
