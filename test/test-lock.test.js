// One test run per machine at a time (scripts/test-lock.sh). Ten pull-request tasks each running the
// whole suite at once on one host (hundreds of headless browsers) filled its swap and its disk
// journal, and the live app on the same disk froze for seconds on every write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MOST, testFiles, wholeSuiteUnqueued } from '../scripts/test-files.js';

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

test('npm test caps the test files run at once on a big machine, and never raises the count on a small one', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.test.includes('--test-concurrency=$(node scripts/test-files.js) '));
  assert.equal(testFiles(56, ''), MOST);
  // Node's own default is one per thread less one: anything smaller than the cap keeps it
  for (const threads of [2, 4, 8, MOST]) assert.equal(testFiles(threads, ''), threads - 1);
  assert.equal(testFiles(1, ''), 1);
});

test('TTU_TEST_FILES sets the count either way, and a value that is not a count is ignored out loud', () => {
  assert.equal(testFiles(56, '4'), 4);
  assert.equal(testFiles(4, '40'), 40);
  const run = (value) => spawnSync(process.execPath, ['scripts/test-files.js'], { cwd: root, env: { ...process.env, TTU_TEST_FILES: value }, encoding: 'utf8' });
  assert.equal(run('6').stdout, '6\n');
  for (const bad of ['0', '-2', '2.5', 'lots']) {
    const r = run(bad);
    assert.equal(r.stdout, `${testFiles(os.availableParallelism(), '')}\n`);
    assert.match(r.stderr, /TTU_TEST_FILES is .* ignored/);
  }
});

test('a test command that names no file, or every file, is a whole run outside the queue', () => {
  const run = (...args) => wholeSuiteUnqueued(['node', '--test', '--import', './test/setup.js', ...args]);
  assert.equal(run(), true);
  assert.equal(run('test/*.test.js'), true);
  assert.equal(run('test/'), true);
  assert.equal(run(...Array(MOST + 1).fill('test/a.test.js')), true);
  assert.equal(run('test/a.test.js'), false);
  assert.equal(run('test/a*.test.js'), false);
  assert.equal(run('--test-concurrency=24', 'test/*.test.js'), false, 'npm test itself');
  assert.equal(wholeSuiteUnqueued(['node', 'test/a.test.js']), false, 'one file run on its own');
});

test('a whole run outside the queue stops before any test runs', { skip: !fs.existsSync('/proc/self/cmdline') && 'no /proc on this machine' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-barerun-'));
  try {
    fs.mkdirSync(path.join(dir, 'test'));
    fs.writeFileSync(path.join(dir, 'test/a.test.js'), "import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('a', () => fs.writeFileSync('ran', ''));\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // else Node takes these for parts of this run
    const run = (...files) => spawnSync(process.execPath, ['--test', '--import', path.join(root, 'test/setup.js'), ...files], { cwd: dir, env, encoding: 'utf8' });
    const bare = run();
    assert.equal(bare.status, 1, bare.stdout);
    assert.match(bare.stdout + bare.stderr, /outside the queue. Use `npm test`/);
    assert.ok(!fs.existsSync(path.join(dir, 'ran')), 'no test ran');
    const named = run('test/a.test.js');
    assert.equal(named.status, 0, named.stdout + named.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'ran')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('test runs started while one is going wait their turn, say so, and run one after the other', { skip: !hasFlock && 'no flock on this machine' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-testlock-'));
  // Polls until cond() holds; a run that never gets there fails the test rather than hanging it.
  const until = async (cond, what) => {
    for (const end = Date.now() + 20_000; !cond(); ) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const log = () => (fs.existsSync(path.join(dir, 'log')) ? fs.readFileSync(path.join(dir, 'log'), 'utf8') : '');
  try {
    const env = ownLock(dir);
    const err = {};
    const run = (name, script) =>
      new Promise((resolve, reject) => {
        const p = spawn(wrapper, ['sh', '-c', script], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] });
        err[name] = '';
        p.stderr.on('data', (d) => (err[name] += d));
        p.on('error', reject);
        p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${name} exit ${code}: ${err[name]}`))));
      });
    const step = (name) => `echo "${name} start" >> log; sleep 0.2; echo "${name} end" >> log`;
    // The first run holds the lock until the test lets it go, so the two started after it are sure to
    // find the lock taken however fast or slow the machine is (no race on who checks in first).
    const a = run('a', `echo "a start" >> log; while [ ! -e go ]; do sleep 0.02; done; echo "a end" >> log`);
    await until(() => log().includes('a start'), 'the first run to start');
    const rest = [run('b', step('b')), run('c', step('c'))];
    await until(() => /Waiting for another test run/.test(err.b) && /Waiting for another test run/.test(err.c), 'both later runs to say they are waiting');
    assert.equal(log(), 'a start\n', 'neither later run started while the first was going');
    fs.writeFileSync(path.join(dir, 'go'), '');
    await Promise.all([a, ...rest]);
    const rows = log().trim().split('\n').map((l) => l.split(' '));
    assert.equal(rows.length, 6);
    // each run's start is followed directly by its own end: none started while another was going
    for (let i = 0; i < 6; i += 2) assert.deepEqual([rows[i][1], rows[i + 1][1], rows[i + 1][0]], ['start', 'end', rows[i][0]]);
    assert.deepEqual(rows.map((r) => r[0]).filter((_, i) => i % 2 === 0).slice(0, 1), ['a']);
    assert.equal(new Set(rows.map((r) => r[0])).size, 3);
    // a run that had to queue said so, so a run sitting still is not mistaken for a hang; one that
    // got the lock straight away said nothing
    assert.doesNotMatch(err.a, /Waiting for another test run/);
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
    // one word with the random part glued on, so it can never read as a task's folder (refsIn)
    assert.match(path.basename(runTmp), /^ttu-testrun[A-Za-z0-9]{6}$/);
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
