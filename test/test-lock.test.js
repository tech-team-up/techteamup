// One test run per machine at a time (scripts/test-lock.sh). Ten pull-request tasks each running the
// whole suite at once on one host (hundreds of headless browsers) filled its swap and its disk
// journal, and the live app on the same disk froze for seconds on every write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const wrapper = path.join(root, 'scripts/test-lock.sh');
const hasFlock = spawnSync('sh', ['-c', 'command -v flock']).status === 0;

// Runs below use their own lock file: this suite itself holds the real one.
const ownLock = (dir) => {
  const env = { ...process.env, TTU_TEST_LOCK: path.join(dir, 'lock') };
  delete env.TTU_TEST_LOCK_HELD;
  return env;
};

test('npm test goes through the machine-wide test lock', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /^scripts\/test-lock\.sh node --test /);
});

test('three test runs started together run one after the other', { skip: !hasFlock && 'no flock on this machine' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  try {
    const env = ownLock(dir);
    const run = (name) =>
      new Promise((resolve, reject) => {
        const script = `echo "${name} start" >> log; sleep 0.5; echo "${name} end" >> log`;
        const p = spawn(wrapper, ['sh', '-c', script], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        p.stderr.on('data', (d) => (err += d));
        p.on('error', reject);
        p.on('exit', (code) => (code === 0 ? resolve(err) : reject(new Error(`${name} exit ${code}: ${err}`))));
      });
    const errs = await Promise.all([run('a'), run('b'), run('c')]);
    const rows = fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => l.split(' '));
    assert.equal(rows.length, 6);
    // each run's start is followed directly by its own end: none started while another was going
    for (let i = 0; i < 6; i += 2) assert.deepEqual([rows[i][1], rows[i + 1][1], rows[i + 1][0]], ['start', 'end', rows[i][0]]);
    assert.equal(new Set(rows.map((r) => r[0])).size, 3);
    // a run that had to queue said so, so a run sitting still is not mistaken for a hang (a run that
    // checks in the instant between two others queues without the message)
    assert.ok(errs.some((e) => /Waiting for another test run/.test(e)), errs.join('|'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run inside a locked run (npm test from npm run check) does not wait on itself', { skip: !hasFlock && 'no flock on this machine' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  try {
    const r = spawnSync(wrapper, [wrapper, 'echo', 'inner ran'], { env: ownLock(dir), encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /inner ran/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the run keeps the exit code of what it ran', { skip: !hasFlock && 'no flock on this machine' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  try {
    const r = spawnSync(wrapper, ['sh', '-c', 'exit 3'], { env: ownLock(dir), encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('each run gets its own scratch folder as TMPDIR, removed when the run ends', { skip: !hasFlock && 'no flock on this machine' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  try {
    const env = { ...ownLock(dir), TMPDIR: dir };
    // what the tests leave behind (a mkdtemp folder never removed) goes with the run's folder
    const r = spawnSync(wrapper, ['sh', '-c', 'mkdir "$TMPDIR/left-behind" && echo "$TMPDIR"'], { env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 0, r.stderr);
    const runTmp = r.stdout.trim();
    assert.equal(path.dirname(runTmp), dir);
    assert.match(path.basename(runTmp), /^ttu-testrun\./);
    assert.equal(fs.existsSync(runTmp), false, 'the run folder is removed');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('ttu-testrun')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run stopped with TERM ends at once and still removes its scratch folder', { skip: !hasFlock && 'no flock on this machine' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  try {
    const env = { ...ownLock(dir), TMPDIR: dir };
    const p = spawn(wrapper, ['sh', '-c', 'echo "$TMPDIR" > where; exec sleep 30'], { cwd: dir, env, stdio: 'ignore' });
    const where = path.join(dir, 'where');
    for (let i = 0; i < 100 && !(fs.existsSync(where) && fs.readFileSync(where, 'utf8').trim()); i++) await new Promise((r) => setTimeout(r, 50));
    const runTmp = fs.readFileSync(where, 'utf8').trim();
    assert.ok(fs.existsSync(runTmp));
    const started = Date.now();
    const code = await new Promise((resolve) => {
      p.on('exit', (c, sig) => resolve(c ?? sig));
      p.kill('SIGTERM');
    });
    assert.ok(Date.now() - started < 5000, 'ended without waiting for the command');
    assert.notEqual(code, 0);
    assert.equal(fs.existsSync(runTmp), false, 'the run folder is removed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
