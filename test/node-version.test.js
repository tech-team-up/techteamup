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

// The copy the script downloads was kept for good once it was new enough, so it never got Node's security
// releases. This runs the script's own Node.js section against a made-up nodejs.org.
test('the install script keeps its own copy of Node.js up to date, and leaves a new enough system one alone', { skip: process.platform !== 'linux' }, () => {
  const sh = read('scripts/install.sh');
  const section = sh.slice(sh.indexOf('# --- Node.js ---'), sh.indexOf('NODE_BIN="$(dirname'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-node-'));
  const script = path.join(dir, 'run.sh');
  const site = path.join(dir, 'site');
  const bin = path.join(dir, 'bin');
  const own = path.join(dir, 'own');
  const run = (line) => assert.equal(spawnSync('sh', ['-c', line]).status, 0, line);
  // A stand-in node: answers -v, and node_ok's question about its major version.
  const fake = (to, version) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, `#!/bin/sh\n[ "$1" = -v ] && echo v${version} && exit\n[ ${version.split('.')[0]} -ge ${sh.match(/^NODE_MIN=(\d+)/m)[1]} ]\n`, { mode: 0o755 });
  };
  const release = (version) => {
    fs.rmSync(site, { recursive: true, force: true });
    const arch = { x64: 'x64', arm64: 'arm64' }[process.arch];
    const name = `node-v${version}-linux-${arch}`;
    fake(path.join(site, name, 'bin/node'), version);
    run(`cd '${site}' && tar -czf ${name}.tar.gz ${name} && sha256sum ${name}.tar.gz > SHASUMS256.txt`);
  };
  const install = () => {
    const r = spawnSync('bash', [script], { env: { PATH: `${bin}:/usr/bin:/bin`, NODE_DIR: own }, encoding: 'utf8' });
    return { ...r, node: r.stdout.trim().split('\n').at(-1) };
  };
  try {
    fs.mkdirSync(bin);
    // curl -fsSL [--connect-timeout n] <url> -o <file>: the file of that name from the made-up site.
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\nfor a; do case "$a" in https://*) u="$a";; esac; done\ncp "${site}/\${u##*/}" "\${!#}"\n`, { mode: 0o755 });
    fs.writeFileSync(script, `set -euo pipefail\nmain() {\n${sh.match(/^NODE_MAJOR=.*\nNODE_MIN=.*$/m)[0]}\nsay() { echo "$*"; }; note() { echo "$*"; }; die() { echo "$*" >&2; exit 1; }\n${section}\n"$NODE" -v\n}\nmain\n`);

    fake(path.join(bin, 'node'), '22.1.0');
    release('26.1.0');
    assert.equal(install().node, 'v26.1.0', 'a system one that is too old: it downloads its own');
    assert.doesNotMatch(install().stdout, /Downloading/, 'the newest already: nothing to download');
    release('26.2.0');
    assert.equal(install().node, 'v26.2.0', 'a newer release: its own copy moves to it');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('own')), ['own']);
    fs.rmSync(site, { recursive: true });
    const away = install();
    assert.equal(away.status, 0, away.stderr);
    assert.equal(away.node, 'v26.2.0', 'nodejs.org out of reach: the copy stays');

    release('26.3.0');
    fs.appendFileSync(path.join(site, fs.readdirSync(site).find((f) => f.endsWith('.tar.gz'))), 'x');
    const bad = install();
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /did not match its checksum/);

    fs.rmSync(own, { recursive: true });
    fake(path.join(bin, 'node'), '24.0.0');
    const system = install();
    assert.equal(system.node, 'v24.0.0', 'a system one that is new enough is used');
    assert.doesNotMatch(system.stdout, /Downloading/);
    fake(path.join(bin, 'node'), '22.1.0');
    fs.rmSync(site, { recursive: true });
    const none = install();
    assert.equal(none.status, 1);
    assert.match(none.stderr, /couldn't download Node\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
