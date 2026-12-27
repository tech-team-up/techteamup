import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

// The help kept saying 22 after the script and package.json had moved to 24.
test('the oldest Node.js accepted is the same in package.json, the install script and its help', () => {
  const sh = read('scripts/install.sh');
  const min = sh.match(/^NODE_MIN=(\d+)/m)[1];
  assert.equal(JSON.parse(read('package.json')).engines.node, `>=${min}`);
  assert.equal(sh.match(/missing or older than (\d+)/)[1], min);
  assert.ok(Number(sh.match(/^NODE_MAJOR=(\d+)/m)[1]) >= Number(min), 'the copy it downloads is one it accepts');
});

// Every setting is optional, but `npm start` in a new checkout stopped with "app.env: not found".
test('npm start and the example service run without a settings file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-start-'));
  try {
    const start = JSON.parse(read('package.json')).scripts.start;
    const cmd = start.replace('src/server.js', '-e "console.log(1)"');
    assert.notEqual(cmd, start);
    const r = spawnSync('sh', ['-c', cmd], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '1');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.match(read('deploy/techteamup.service'), /^EnvironmentFile=-/m);
});
