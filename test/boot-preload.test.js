// Heavy libraries are loaded before the server listens. The stall watch starts in the listen
// callback, so a library first loaded later (sharp on the first thumbnail after a release) reads
// dozens of files synchronously on the main thread from a cold disk cache and is recorded as a
// background freeze of a second or more. This starts the real server on a scratch database and
// asks, at the moment it starts listening, whether sharp is already loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('sharp is loaded before the server starts listening (and so before the stall watch)', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-boot-'));
  // Runs inside the server process: when the listen callback prints its line, report whether
  // sharp is already in the module cache, then end the process.
  const hook = path.join(dir, 'hook.mjs');
  fs.writeFileSync(
    hook,
    `import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const log = console.log;
console.log = (...a) => {
  log(...a);
  if (typeof a[0] === 'string' && a[0].startsWith('techteamup ')) {
    const loaded = Object.keys(req.cache).some((k) => k.includes('/node_modules/sharp/'));
    log('SHARP_AT_LISTEN=' + loaded);
    process.exit(0);
  }
};
`,
  );
  const env = {
    ...process.env,
    DB_PATH: path.join(dir, 'data', 'techteamup.db'),
    CONFIG_DIR: path.join(dir, 'config'),
    PORT: '0',
    HOST: '127.0.0.1',
    BACKGROUND: '0',
    APP_BASE_URL: 'http://127.0.0.1:1',
  };
  for (const k of ['DB_RAM_DIR', 'TELEGRAM_BOT_TOKEN', 'NOTIFY_STATE_FILE']) delete env[k];
  fs.mkdirSync(path.dirname(env.DB_PATH), { recursive: true });
  const child = spawn(process.execPath, ['--import', hook, path.join(ROOT, 'src', 'server.js')], { env, cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
  await new Promise((resolve) => child.on('exit', resolve));
  clearTimeout(timer);
  fs.rmSync(dir, { recursive: true, force: true });
  const m = out.match(/SHARP_AT_LISTEN=(true|false)/);
  assert.ok(m, `the server never started listening:\n${out.slice(-2000)}`);
  assert.equal(m[1], 'true', 'sharp was not loaded until after the server started listening');
});
