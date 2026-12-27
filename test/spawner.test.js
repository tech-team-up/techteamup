import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as directSpawn } from 'node:child_process';
import { spawn, execFile, startSpawner, spawnerStats } from '../src/spawner.js';

// The app froze 1-1.5 s around the top of the hour. A CPU profile of the live process
// showed ~2 process starts a second (ssh bridges, thumbnails), each holding the app's only
// thread ~60 ms: starting a process copies the starter's whole memory map, and the app is >1 GB.
// Processes are now started by a small helper process (spawner.js).

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    const out = [];
    let err = '';
    const events = [];
    p.on('spawn', () => events.push('spawn'));
    p.on('exit', () => events.push('exit'));
    p.on('error', (e) => events.push(`error:${e.code}`));
    p.stdout?.on('data', (d) => out.push(Buffer.from(d)));
    p.stderr?.on('data', (d) => (err += d));
    p.on('close', (code, signal) => resolve({ p, code, signal, out: Buffer.concat(out), err, events }));
  });

test('a process started through the helper behaves like a direct one', async () => {
  const a = await run('sh', ['-c', 'echo hello; echo oops >&2; exit 3']);
  assert.equal(a.out.toString(), 'hello\n');
  assert.equal(a.err, 'oops\n');
  assert.equal(a.code, 3);
  assert.deepEqual(a.events, ['spawn', 'exit']);
  assert.ok(a.p.pid > 0 && a.p.pid !== process.pid);
  assert.ok(spawnerStats.viaHelper > 0, 'went through the helper');

  // Input written to stdin reaches the program.
  const p = spawn('cat', [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let got = '';
  p.stdout.on('data', (d) => (got += d));
  p.stdin.end('in and out');
  await new Promise((r) => p.on('close', r));
  assert.equal(got, 'in and out');

  // A missing program: 'error' (ENOENT) then 'close' (-2), as child_process gives.
  const missing = await run('no-such-program-xyz', []);
  assert.deepEqual(missing.events, ['error:ENOENT']);
  assert.equal(missing.code, -2);

  // kill() ends it with the signal.
  const k = spawn('sleep', ['30'], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((r) => k.on('spawn', r));
  k.kill('SIGKILL');
  const [code, signal] = await new Promise((r) => k.on('close', (...a) => r(a)));
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
});

test('large output reaches a slow file sink whole, and all of it is read before close', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawner-'));
  const dest = path.join(dir, 'big.bin');
  const size = 24 * 1024 * 1024;
  const p = spawn('head', ['-c', String(size), '/dev/urandom'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const sink = fs.createWriteStream(dest, { highWaterMark: 16 * 1024 });
  p.stdout.pipe(sink);
  await new Promise((r) => p.on('close', r));
  await new Promise((r) => (sink.writableFinished ? r() : sink.on('finish', r)));
  assert.equal(fs.statSync(dest).size, size);
  fs.rmSync(dir, { recursive: true, force: true });

  // Collected on 'data', totalled on 'close' (the ssh bridge's way): nothing is missing.
  const many = await run('sh', ['-c', 'i=0; while [ $i -lt 20000 ]; do echo line$i; i=$((i+1)); done']);
  assert.equal(many.out.toString().split('\n').length - 1, 20000);
});

test('execFile gives (err, stdout, stderr) and times out', async () => {
  const ok = await new Promise((r) => execFile('sh', ['-c', 'echo yes'], {}, (e, out) => r({ e, out })));
  assert.equal(ok.e, null);
  assert.equal(ok.out, 'yes\n');
  const slow = await new Promise((r) => execFile('sleep', ['30'], { timeout: 200 }, (e) => r(e)));
  assert.ok(slow);
  assert.equal(slow.signal, 'SIGTERM');
});

test("starting a process doesn't hold the app's thread longer as the app grows", () => {
  startSpawner();
  // Make this process as large as a busy app (the live one was 1.3 GB).
  const keep = [];
  while (process.memoryUsage().rss < 700e6) {
    const b = Buffer.alloc(32 * 1024 * 1024);
    b.fill(1);
    keep.push(b);
  }
  const syncCost = (fn) => {
    const r = [];
    for (let i = 0; i < 9; i++) {
      const a = performance.now();
      const p = fn();
      r.push(performance.now() - a);
      p.on('error', () => {});
    }
    return r.sort((a, b) => a - b)[4];
  };
  const direct = syncCost(() => directSpawn('true', [], { stdio: 'ignore' }));
  const helper = syncCost(() => spawn('true', [], { stdio: ['ignore', 'pipe', 'pipe'] }));
  keep.length = 0;
  assert.ok(helper < 3, `a start through the helper held the thread ${helper.toFixed(1)} ms`);
  assert.ok(helper * 4 < direct, `helper ${helper.toFixed(2)} ms vs direct ${direct.toFixed(2)} ms`);
});

// Every module of the app that starts processes while it runs goes through spawner.js. Only the
// helper itself and calls made once at start-up (or once per build pair) may use child_process.
test('no app module starts processes straight from the app', () => {
  const allowed = new Map([
    ['spawner.js', 'starts the helper, and the direct fallback'],
    ['spawnerchild.js', 'the helper itself'],
    ['walsync.js', 'the process that keeps the database safe on disk, once at start-up'],
    ['server.js', 'git rev-parse once at start-up'],
    ['db.js', 'chattr once when the database is opened'],
    ['cachedreads.js', 'compiles the read cache extension once at start-up'],
    ['errors.js', 'git merge-base, once per build pair, only when a fixed error comes back'],
  ]);
  const src = new URL('../src/', import.meta.url).pathname;
  const files = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js'));
  const bad = files.filter((f) => !allowed.has(path.basename(f)) && /from ['"]node:child_process['"]|require\(['"](node:)?child_process['"]\)/.test(fs.readFileSync(path.join(src, f), 'utf8')));
  assert.deepEqual(bad, [], 'these start processes from the app itself: use ./spawner.js');
});
