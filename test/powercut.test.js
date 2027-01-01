// The helper the database-in-memory tests judge by (test/powercut.js) always ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { powerCut } from './powercut.js';

const helper = new URL('./powercut.js', import.meta.url).href;
const hasStrace = (() => {
  try {
    execFileSync('strace', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const folder = () => fs.mkdtempSync(path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), 'ttu-powercut-'));

// The first read of the WAL, or copy of it by the kernel, is held for a moment, and the WAL is emptied in it.
test('a WAL emptied while it is being copied does not hold the copy up', { skip: !hasStrace && 'strace not installed' }, async () => {
  const dir = folder();
  try {
    const db = path.join(dir, 'app.db');
    const code = `import { powerCut } from ${JSON.stringify(helper)}; console.log('ready'); powerCut(process.argv[1], process.argv[2]); console.log('done');`;
    fs.writeFileSync(db, Buffer.alloc(4096, 1));
    fs.writeFileSync(`${db}-wal`, Buffer.alloc(4_000_000, 2));
    const held = ['read', 'copy_file_range'].flatMap((call) => ['-e', `inject=${call}:delay_enter=1500000:when=1`]);
    const child = spawn('strace', ['-f', '-qq', '-o', path.join(dir, 'trace'), '-P', `${db}-wal`, '-e', 'trace=read,copy_file_range', ...held, process.execPath, '--input-type=module', '-e', code, db, path.join(dir, 'cut.db')], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    const late = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 30_000);
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const closed = new Promise((r) => child.once('close', r));
    while (!out.includes('ready') && child.exitCode === null && child.signalCode === null) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 500));
    fs.writeFileSync(`${db}-wal`, '');
    await closed;
    clearTimeout(late);
    assert.match(out, /done/, 'the copy never ended');
    assert.match(fs.readFileSync(path.join(dir, 'trace'), 'utf8'), /DELAYED/);
    assert.equal(fs.statSync(path.join(dir, 'cut.db-wal')).size, 0, 'the last moment is the one copied');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('files that never hold still end it with a reason', async () => {
  const dir = folder();
  const db = path.join(dir, 'app.db');
  fs.writeFileSync(db, Buffer.alloc(40 * 2 ** 20));
  const child = spawn(process.execPath, ['-e', `const fs = require('fs'); for (let i = 0; ; i++) { fs.writeFileSync(process.argv[1], String(i)); if (!i) console.log('going'); }`, `${db}-wal`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => child.stdout.once('data', r));
    assert.throws(() => powerCut(db, path.join(dir, 'cut.db'), { ms: 300 }), /written to all through 0\.3 s/);
  } finally {
    const gone = new Promise((r) => child.once('close', r));
    child.kill('SIGKILL');
    await gone;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A copy of a file that gets shorter never ends in Node, so no test copies a database that way.
test('no test copies a database file with fs.copyFile', () => {
  const r = spawnSync('grep', ['-lE', 'copyFile(Sync)?\\(.*(durable|live|\\.db|-wal)', ...fs.readdirSync(import.meta.dirname).filter((f) => f.endsWith('.js') && f !== 'powercut.test.js')], { cwd: import.meta.dirname, encoding: 'utf8' });
  assert.equal(r.stdout, '', 'use powerCut (test/powercut.js)');
});
