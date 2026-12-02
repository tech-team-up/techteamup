import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as bridge from '../src/bridge.js';
import { sshProcsReader, sshTurnsReader } from '../src/procs.js';
import { sshUsageReader } from '../src/usage.js';

// Every bridge read started its own ssh login, with nothing
// shared and nothing capping how many ran at once. Polling many workers together put more than 10
// logins mid-handshake on the agent's host, past sshd's MaxStartups, and it dropped them
// ("Connection reset by ... port 22"). Reads must share one connection per host and key and never
// run more than a handful of ssh processes at once.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ssh-'));
const servers = [];

// A fake ssh: answers JSON after `holdMs`, counts how many run at once, records each call's
// arguments. With `master`, the first call given a ControlPath creates that socket (what a real
// ControlMaster=auto ssh does) before answering.
function fakeSsh({ holdMs = 20, master = false } = {}) {
  const calls = [];
  let active = 0;
  let peak = 0;
  const spawnImpl = (cmd, args) => {
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.stderr = new PassThrough();
    p.stdin = null;
    p.kill = () => {};
    const call = { cmd, args: args.map(String), at: Date.now() };
    calls.push(call);
    active++;
    peak = Math.max(peak, active);
    const cpArg = call.args.find((a) => a.startsWith('ControlPath='));
    const cp = cpArg?.slice('ControlPath='.length);
    const open = async () => {
      if (master && cp && !fs.existsSync(cp)) {
        const s = net.createServer();
        servers.push(s);
        await new Promise((r) => s.listen(cp, r));
      }
    };
    setTimeout(async () => {
      await open();
      active--;
      p.stdout.end(JSON.stringify({ now: 1, procs: {}, sessions: {} }));
      setImmediate(() => p.emit('close', 0, null));
    }, holdMs);
    return p;
  };
  return { spawnImpl, calls, peak: () => peak };
}

beforeEach(async () => {
  bridge.resetSsh?.();
  bridge.setControlDir?.(undefined);
  process.env.TTU_SSH_CONTROL_DIR = fs.mkdtempSync(path.join(dir, 'c'));
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

test('a burst of reads never runs more than a handful of ssh processes at once', async () => {
  const f = fakeSsh({ holdMs: 30 });
  const read = sshProcsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl });
  // 24 process workers polled together, each asking for its own pid.
  const answers = await Promise.all(Array.from({ length: 24 }, (_, i) => read([String(1000 + i)])));
  assert.equal(answers.length, 24);
  assert.ok(answers.every((a) => a && typeof a.procs === 'object'));
  assert.equal(f.calls.length, 24);
  assert.ok(f.peak() <= 6, `at most 6 ssh at once to one host, saw ${f.peak()}`);
});

test('every bridge shares one connection per host and key, never across keys', async () => {
  const f = fakeSsh();
  await Promise.all([
    sshProcsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl })(['1']),
    sshProcsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl })(['2']),
    sshTurnsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl })(['abc123']),
    sshUsageReader({ host: 'alex@agent', key: '/keys/usage', spawnImpl: f.spawnImpl })().catch(() => {}),
  ]);
  const pathOf = (c) => c.args.find((a) => a.startsWith('ControlPath='));
  for (const c of f.calls) {
    assert.ok(c.args.includes('ControlMaster=auto'), `shared connection asked for: ${c.args.join(' ')}`);
    assert.ok(pathOf(c), 'has a control socket');
    assert.ok(c.args.some((a) => a.startsWith('ControlPersist=')), 'the connection outlives one call');
    // options come before the host, the forced command's words after it
    assert.ok(c.args.indexOf('ControlMaster=auto') < c.args.indexOf('alex@agent'));
  }
  const procs = f.calls.filter((c) => c.args.includes('/keys/procs')).map(pathOf);
  const usage = f.calls.filter((c) => c.args.includes('/keys/usage')).map(pathOf);
  assert.equal(new Set(procs).size, 1, 'one socket for the procs key');
  assert.equal(new Set(usage).size, 1);
  assert.notEqual(procs[0], usage[0], 'a different key never rides another key\'s connection');
  const sock = procs[0].slice('ControlPath='.length);
  assert.ok(sock.startsWith(process.env.TTU_SSH_CONTROL_DIR), 'socket lives in the private directory');
  assert.ok(sock.length < 100, 'socket path fits the unix limit');
  assert.equal(fs.statSync(process.env.TTU_SSH_CONTROL_DIR).mode & 0o777, 0o700);
});

test('with no shared connection yet, the first call logs in alone and the rest ride on it', async () => {
  const f = fakeSsh({ holdMs: 40, master: true });
  const read = sshProcsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl });
  await Promise.all(Array.from({ length: 10 }, (_, i) => read([String(i + 1)])));
  assert.equal(f.calls.length, 10);
  const first = f.calls[0].at;
  // nothing else started until the first call (the one making the connection) had finished
  assert.ok(f.calls.slice(1).every((c) => c.at >= first + 35), 'later calls waited for the shared connection');
});

test('identical reads already in flight get one answer, not one login each', async () => {
  const f = fakeSsh({ holdMs: 30 });
  const read = sshProcsReader({ host: 'alex@agent', key: '/keys/procs', spawnImpl: f.spawnImpl });
  const all = await Promise.all(Array.from({ length: 8 }, () => read(['4242'])));
  assert.equal(all.length, 8);
  assert.equal(f.calls.length, 1);
});
