import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// The optional voice services run from the app's folder as services of their own. An update changed their
// code and restarted only the app, so they carried on with the old code; and with no git on the machine it
// replaced the folder, virtualenvs and models included, so they couldn't start again at all. These run
// the install script's own code and service sections against a made-up machine.

const sh = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf8');
const between = (a, b) => {
  const from = sh.indexOf(a);
  assert.ok(from > 0 && sh.indexOf(b, from) > from, `${a} ... ${b}`);
  return sh.slice(from, sh.indexOf(b, from));
};
const linux = { skip: process.platform !== 'linux' };

function machine(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-extras-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'app');
  const bin = path.join(dir, 'bin');
  const conf = path.join(dir, 'conf');
  for (const d of [bin, conf]) fs.mkdirSync(d);
  const put = (f, text, mode) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text, mode ? { mode } : undefined);
  };
  const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');
  // Nothing of the machine the tests run on: what the script finds is what is in bin.
  const run = (body, env = {}) => {
    const file = path.join(dir, 'run.sh');
    put(file, `set -euo pipefail\nmain() {\nNAME=mine; HOME_DIR='${dir}'; APP_DIR='${app}'; CONF_DIR='${conf}'; REF=main; REPO=\${REPO:-https://github.com/a/b.git}\nsay() { echo "$*"; }; note() { echo "$*"; }; die() { echo "$*" >&2; exit 1; }\n${body}\n}\nmain\n`);
    return spawnSync('bash', [file], { env: { PATH: `${bin}:${env.PATH || '/usr/bin:/bin'}`, HOME: dir, ...env, ...(env.PATH ? { PATH: env.PATH } : {}) }, encoding: 'utf8' });
  };
  return { dir, app, bin, conf, put, read, run };
}

const updateExtra = () => `${between('update_extra() {', '\nSTART_CMD=')}\nupdate_extra voice 'Voice calls'; update_extra transcribe 'Typing up voice notes'; echo the end`;

test('an update restarts each voice service that is switched on, and sets it up again when its parts changed', linux, (t) => {
  const m = machine(t);
  const log = path.join(m.dir, 'log');
  // The services: voice is on and runs from here; transcribe is on too, but from another checkout.
  m.put(path.join(m.bin, 'systemctl'), `#!/bin/bash
echo "$*" >> '${log}'
case "$*" in
  *"is-enabled --quiet mine-voice.service") exit \${VOICE_OFF:-0} ;;
  *"show -p WorkingDirectory --value mine-voice.service") echo '${m.app}/voice' ;;
  *"show -p WorkingDirectory --value mine-transcribe.service") echo /elsewhere/transcribe ;;
esac
`, 0o755);
  for (const k of ['voice', 'transcribe']) {
    m.put(path.join(m.app, k, 'setup.sh'), `echo "setup ${k} gpu=\${VOICE_GPU:-ask} stt=\${VOICE_STT_MODEL:-} args=$*" >> '${log}'\necho 'Token: secret'\n[ -z "\${FAIL:-}" ]\n`);
    m.put(path.join(m.app, k, 'requirements.txt'), 'one==1\n');
    m.put(path.join(m.app, k, '.venv/bin/python'), '', 0o755);
  }
  m.put(path.join(m.conf, 'voice.env'), 'VOICE_TOKEN=x\nVOICE_STT_MODEL="medium.en"\n');
  const update = (env) => {
    fs.rmSync(log, { force: true });
    const r = m.run(updateExtra(), env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /the end\n$/, 'the update goes on whatever a service does');
    assert.doesNotMatch(r.stdout, /secret/);
    const lines = m.read(log).split('\n');
    return { out: r.stdout, setup: lines.filter((l) => l.startsWith('setup')), restarted: lines.filter((l) => l.includes(' restart ')) };
  };
  const RESTART = ['--user restart mine-voice.service'];

  let r = update();
  assert.deepEqual(r.setup, ['setup voice gpu=0 stt=medium.en args='], 'never noted: set up once, with its own model and build');
  assert.deepEqual(r.restarted, RESTART, "and not the one that runs from somebody's own checkout");
  r = update();
  assert.deepEqual([r.setup, r.restarted], [[], RESTART], 'nothing to install: only the new code');

  m.put(path.join(m.app, 'voice/requirements.txt'), 'one==2\n');
  m.put(path.join(m.app, 'voice/.venv/lib/python3.12/site-packages/onnxruntime_gpu-1.0.dist-info/x'), '');
  r = update({ FAIL: '1' });
  assert.deepEqual([r.setup.length, r.restarted], [1, []], "a set-up that failed: the service isn't restarted on half of it");
  assert.match(r.out, /Voice calls couldn't be updated.*TTU_NAME=mine .*voice\/setup\.sh --service/);
  r = update();
  assert.deepEqual([r.setup, r.restarted], [['setup voice gpu=1 stt=medium.en args='], RESTART], 'and it is tried again next time');

  r = update({ VOICE_OFF: '1' });
  assert.deepEqual([r.setup, r.restarted], [[], []], 'one that is switched off stays off');
});

test('an update puts the WhatsApp reader on the new code, and installs its packages again when they changed', linux, (t) => {
  const m = machine(t);
  const log = path.join(m.dir, 'log');
  const dir = path.join(m.app, 'whatsapp');
  m.put(path.join(m.bin, 'systemctl'), `#!/bin/bash
echo "$*" >> '${log}'
case "$*" in
  *"is-enabled --quiet mine-whatsapp.service") exit \${READER_OFF:-0} ;;
  *"show -p WorkingDirectory --value mine-whatsapp.service") echo '${dir}' ;;
  *is-enabled*) exit 1 ;;
esac
`, 0o755);
  m.put(path.join(m.bin, 'node'), '#!/bin/sh\necho "${NODE_IS:-v26.0.0}"\n', 0o755);
  m.put(path.join(dir, 'setup.sh'), `echo "setup args=$*" >> '${log}'\n[ -z "\${FAIL:-}" ]\n`);
  m.put(path.join(dir, 'package-lock.json'), '{"v":1}');
  m.put(path.join(dir, 'node_modules/a'), '');
  const update = (env) => {
    fs.rmSync(log, { force: true });
    const r = m.run(`NODE=node\n${updateExtra()}\nupdate_extra whatsapp 'WhatsApp reading'; echo over`, env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /over\n$/);
    const lines = m.read(log).split('\n');
    return [lines.filter((l) => l.startsWith('setup')).length, lines.filter((l) => l.includes(' restart ')).length];
  };
  assert.deepEqual(update(), [1, 1], 'never noted: installed once');
  assert.deepEqual(update(), [0, 1], 'only the new code');
  m.put(path.join(dir, 'package-lock.json'), '{"v":2}');
  assert.deepEqual(update({ FAIL: '1' }), [1, 0], 'packages that did not install: not restarted on half of them');
  assert.deepEqual(update(), [1, 1], 'tried again next time');
  assert.deepEqual(update({ NODE_IS: 'v28.0.0' }), [1, 1], 'a new Node.js needs its packages built for it');
  assert.deepEqual(update({ READER_OFF: '1' }), [0, 0], 'off stays off');
  assert.match(sh, /update_extra whatsapp "WhatsApp reading"; fi/);
});

test('the WhatsApp reader sets itself up for an install under another name, and keeps its packages when new ones fail', linux, (t) => {
  const m = machine(t);
  const root = path.join(m.dir, 'code');
  const dir = path.join(root, 'whatsapp');
  for (const f of ['whatsapp/setup.sh', 'whatsapp/package.json', 'whatsapp/package-lock.json', 'deploy/techteamup-whatsapp.service']) m.put(path.join(root, f), fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  m.put(path.join(m.bin, 'npm'), '#!/bin/sh\n[ -z "$FAIL" ] || exit 1\nmkdir node_modules; echo new > node_modules/a\n', 0o755);
  m.put(path.join(m.bin, 'systemctl'), `#!/bin/sh\necho "$*" >> '${m.dir}/log'\n`, 0o755);
  m.put(path.join(dir, 'node_modules/a'), 'old');
  m.put(path.join(m.dir, '.config/mine/app.env'), 'PORT=3200\n');
  const go = (env) => spawnSync('bash', [path.join(dir, 'setup.sh'), '--service'], { env: { PATH: `${m.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: m.dir, TTU_NAME: 'mine', ...env }, encoding: 'utf8' });
  assert.notEqual(go({ FAIL: '1' }).status, 0);
  assert.equal(m.read(path.join(dir, 'node_modules/a')), 'old', 'the ones in use stay');
  assert.equal(fs.existsSync(path.join(dir, '.new')), false);
  for (let i = 0; i < 2; i += 1) {
    const r = go();
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(m.read(path.join(dir, 'node_modules/a')), 'new\n');
  const app = m.read(path.join(m.dir, '.config/mine/app.env'));
  const own = m.read(path.join(m.dir, '.config/mine/whatsapp.env'));
  const key = own.match(/^WHATSAPP_READER_KEY=([0-9a-f]{64})$/m)[1];
  assert.equal(app.match(/^WHATSAPP_READER_KEY=.*$/gm).join(), `WHATSAPP_READER_KEY=${key}`);
  assert.match(app, /^PORT=3200$/m);
  assert.match(own, new RegExp(`^WHATSAPP_READER_DIR=${m.dir}/.local/share/mine-whatsapp$`, 'm'));
  const unit = m.read(path.join(m.dir, '.config/systemd/user/mine-whatsapp.service'));
  assert.match(unit, new RegExp(`^WorkingDirectory=${dir}$`, 'm'));
  assert.match(unit, new RegExp(`^EnvironmentFile=${m.dir}/.config/mine/whatsapp.env$`, 'm'));
  assert.match(m.read(path.join(m.dir, 'log')), /restart mine-whatsapp\.service/);
  assert.equal(fs.existsSync(path.join(m.dir, '.config/techteamup')), false);
});

// An install called mine whose reader was set up by the first release, which called it techteamup-whatsapp.
function firstReader(t) {
  const m = machine(t);
  const dir = path.join(m.app, 'whatsapp');
  for (const f of ['whatsapp/setup.sh', 'whatsapp/package.json', 'whatsapp/package-lock.json', 'deploy/techteamup-whatsapp.service']) m.put(path.join(m.app, f), fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
  const at = (f) => path.join(m.dir, f);
  m.put(path.join(m.bin, 'npm'), '#!/bin/sh\nmkdir node_modules\n', 0o755);
  m.put(path.join(m.bin, 'systemctl'), `#!/bin/sh
echo "$*" >> '${at('log')}'
U='${at('.config/systemd/user/techteamup-whatsapp.service')}'
case "$*" in
  *"is-active"*) grep -q "restart mine-whatsapp" '${at('log')}' ;;
  *"is-enabled"*mine-whatsapp*) [ -z "$NEWOFF" ] ;;
  *"is-enabled"*) [ -z "$OFF" ] ;;
  *"show -p DropInPaths --value mine-whatsapp"*) echo "$NEWDROP" ;;
  *"show -p DropInPaths"*) echo "$DROP" ;;
  *"show -p WorkingDirectory --value techteamup-whatsapp"*) sed -n 's/^WorkingDirectory=//p' "$U" 2>/dev/null ;;
  *"show -p FragmentPath"*) [ ! -f "$U" ] || echo "$U" ;;
  *"show -p EnvironmentFiles"*) [ ! -f "$U" ] || echo "$(sed -n 's/^EnvironmentFile=//p' "$U") (ignore_errors=no)" ;;
  *"disable --now techteamup-whatsapp"*) [ -z "$CUT" ] || exit 1 ;;
esac
`, 0o755);
  m.put(path.join(m.bin, 'curl'), `#!/bin/sh\n[ -z "$DEAD" ] && grep -q "Bearer $(sed -n 's/^WHATSAPP_READER_KEY=//p' '${at('.config/mine/whatsapp.env')}')"\n`, 0o755);
  const oldKey = 'a'.repeat(64);
  const f = {
    unit: at('.config/systemd/user/techteamup-whatsapp.service'),
    oldEnv: at('.config/techteamup/whatsapp.env'),
    oldApp: at('.config/techteamup/app.env'),
    oldData: at('.local/share/techteamup-whatsapp'),
    newUnit: at('.config/systemd/user/mine-whatsapp.service'),
    env: at('.config/mine/whatsapp.env'),
    app: at('.config/mine/app.env'),
    data: at('.local/share/mine-whatsapp'),
  };
  m.put(f.unit, `[Service]\nWorkingDirectory=${dir}\nEnvironmentFile=${f.oldEnv}\n`);
  m.put(f.oldEnv, `WHATSAPP_READER_KEY=${oldKey}\nWHATSAPP_READER_PORT=3155\n`);
  m.put(f.oldApp, `\nWHATSAPP_READER_URL=http://127.0.0.1:3155\nWHATSAPP_READER_KEY=${oldKey}\n`);
  m.put(path.join(f.oldData, 'person-1/words'), 'kept');
  m.put(f.app, `PORT=3200\nWHATSAPP_READER_URL=http://127.0.0.1:3155\nWHATSAPP_READER_KEY=${oldKey}\n`);
  const env = { PATH: `${m.bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: m.dir, TTU_NAME: 'mine', WAIT: '0' };
  const go = (more) => spawnSync('bash', [path.join(dir, 'setup.sh'), '--service'], { env: { ...env, ...more }, encoding: 'utf8' });
  const keyIn = (file) => (m.read(file).match(/^WHATSAPP_READER_KEY=.*$/gm) || []).map((l) => l.split('=')[1]).join();
  const moved = () => {
    assert.equal(m.read(path.join(f.data, 'person-1/words')), 'kept');
    assert.equal(keyIn(f.env), oldKey);
    assert.equal(keyIn(f.app), oldKey);
    assert.match(m.read(f.app), /^PORT=3200$/m);
    assert.match(m.read(f.app), /^WHATSAPP_READER_URL=http:\/\/127\.0\.0\.1:3155$/m);
    assert.equal(m.read(f.env).match(/^WHATSAPP_READER_DIR=.*$/gm).join(), `WHATSAPP_READER_DIR=${f.data}`);
    assert.match(m.read(f.newUnit), new RegExp(`^EnvironmentFile=${f.env}$`, 'm'));
    for (const gone of [f.unit, f.oldEnv, f.oldData, path.dirname(f.oldApp)]) assert.equal(fs.existsSync(gone), false, gone);
  };
  return { m, f, go, keyIn, moved, oldKey, dir, env };
}

test('a reader the first release set up for an install under another name moves to that name with everything it had', linux, (t) => {
  const r = firstReader(t);
  assert.notEqual(r.go({ CUT: '1' }).status, 0);
  assert.equal(r.m.read(path.join(r.f.oldData, 'person-1/words')), 'kept', 'one that could not be stopped is left alone');
  assert.equal(r.go({ DEAD: '1' }).status, 1, 'the new one does not answer');
  assert.ok(fs.existsSync(r.f.unit) && fs.existsSync(r.f.oldEnv), 'so the next run can still finish it');
  for (let i = 0; i < 2; i += 1) {
    const out = r.go();
    assert.equal(out.status, 0, out.stderr);
    r.moved();
  }
  const log = r.m.read(path.join(r.m.dir, 'log'));
  assert.ok(log.indexOf('disable --now techteamup-whatsapp') < log.indexOf('restart mine-whatsapp'), 'the old one stops first');
});

test('the move is right when the key was never copied, when a second reader was started, and when it was cut short', linux, (t) => {
  const never = firstReader(t);
  never.m.put(never.f.app, 'PORT=3200\n');
  assert.equal(never.go().status, 0);
  never.moved();

  const second = firstReader(t);
  second.m.put(second.f.env, `WHATSAPP_READER_KEY=${'b'.repeat(64)}\nWHATSAPP_READER_PORT=3147\nWHATSAPP_READER_DIR=${second.f.data}\n`);
  second.m.put(path.join(second.f.data, 'empty'), '');
  assert.equal(second.go().status, 0);
  second.moved();
  assert.equal(fs.readdirSync(path.dirname(second.f.data)).filter((n) => n.startsWith('mine-whatsapp.before-')).length, 1);

  const cut = firstReader(t);
  fs.renameSync(cut.f.oldData, cut.f.data);
  assert.equal(cut.go().status, 0);
  cut.moved();

  // Cut short at each step that changes something, then run again.
  for (let n = 1; ; n += 1) {
    const c = firstReader(t);
    c.m.put(c.f.app, 'PORT=3200\n');
    const real = c.m.read(path.join(c.dir, 'setup.sh'));
    const lines = real.split('\n');
    const steps = lines.map((l, i) => [l, i]).filter(([l, i]) => i > lines.findIndex((x) => x.startsWith('if [ -n "$old" ]')) && /^ *(mv|rm|systemctl|sed -e|printf|spent|.*>> ?"\$conf)|; mv "\$mine"/.test(l));
    if (n > steps.length) { assert.ok(n > 9, 'steps were found'); break; }
    const at = steps[n - 1][1];
    c.m.put(path.join(c.dir, 'setup.sh'), [...lines.slice(0, at), 'kill -9 $$', ...lines.slice(at)].join('\n'));
    c.go();
    c.m.put(path.join(c.dir, 'setup.sh'), real);
    assert.equal(c.go().status, 0, steps[n - 1][0]);
    c.moved();
  }

  const url = firstReader(t);
  url.m.put(url.f.app, `PORT=3200\nWHATSAPP_READER_URL=http://127.0.0.1:3147\nWHATSAPP_READER_KEY=${url.oldKey}\n`);
  assert.equal(url.go().status, 0);
  url.moved();
});

test("the move never takes another install's reader, or one that is already working", linux, (t) => {
  const other = firstReader(t);
  other.m.put(other.f.unit, `[Service]\nWorkingDirectory=${other.m.dir}\nEnvironmentFile=${other.f.oldEnv}\n`);
  assert.equal(other.go().status, 0);
  assert.equal(other.m.read(path.join(other.f.oldData, 'person-1/words')), 'kept');
  assert.equal(other.keyIn(other.f.oldEnv), other.oldKey);
  assert.ok(fs.existsSync(other.f.unit));

  const changed = firstReader(t);
  assert.equal(changed.go({ DROP: '/somewhere/override.conf' }).status, 1);
  const taken = firstReader(t);
  taken.m.put(taken.f.newUnit, `[Service]\nWorkingDirectory=${taken.m.dir}\n`);
  assert.equal(taken.go().status, 1);
  const aimed = firstReader(t);
  assert.equal(aimed.go({ NEWDROP: '/somewhere/override.conf' }).status, 1);
  const chosen = firstReader(t);
  chosen.m.put(chosen.f.oldEnv, `${chosen.m.read(chosen.f.oldEnv)}WHATSAPP_READER_DIR="${chosen.m.dir}/chosen"\n`);
  assert.equal(chosen.go().status, 1);
  for (const left of [changed, taken, aimed, chosen]) {
    assert.ok(fs.existsSync(left.f.unit));
    assert.equal(left.m.read(path.join(left.f.oldData, 'person-1/words')), 'kept');
  }

  // The key is in another install's settings too, whatever that install is called.
  for (const name of ['techteamup', 'yours']) {
    const shared = firstReader(t);
    shared.m.put(path.join(shared.m.dir, `.config/${name}/app.env`), `PORT=3140\nWHATSAPP_READER_KEY="${shared.oldKey}"\n`);
    const said = shared.go();
    assert.equal(said.status, 1);
    assert.match(said.stdout, /^Nothing was moved\./m);
    assert.equal(shared.m.read(path.join(shared.f.oldData, 'person-1/words')), 'kept');
    assert.equal(fs.existsSync(shared.f.newUnit), false);
    assert.doesNotMatch(shared.m.read(path.join(shared.m.dir, 'log')), /disable/);
  }

  const own = firstReader(t);
  const key = 'c'.repeat(64);
  own.m.put(own.f.env, `WHATSAPP_READER_KEY=${key}\nWHATSAPP_READER_PORT=3147\nWHATSAPP_READER_DIR=${own.f.data}\n`);
  own.m.put(own.f.app, `WHATSAPP_READER_URL=http://127.0.0.1:3147\nWHATSAPP_READER_KEY=${key}\n`);
  own.m.put(path.join(own.f.data, 'person-1/words'), 'newer');
  assert.equal(own.go({ NEWOFF: '1' }).status, 0);
  assert.doesNotMatch(own.m.read(path.join(own.m.dir, 'log')), /enable mine|restart mine/, 'switched off stays off');
  assert.equal(own.go().status, 0);
  assert.equal(own.m.read(path.join(own.f.data, 'person-1/words')), 'newer');
  const share = path.dirname(own.f.data);
  const older = fs.readdirSync(share).filter((n) => n.startsWith('mine-whatsapp.older-'));
  assert.equal(older.length, 1);
  assert.equal(own.m.read(path.join(share, older[0], 'techteamup-whatsapp/person-1/words')), 'kept');
  for (const gone of [own.f.oldData, own.f.oldEnv, own.f.oldApp, path.join(path.dirname(own.f.app), 'whatsapp.moving')]) assert.equal(fs.existsSync(gone), false, gone);
  assert.equal(own.keyIn(own.f.app), key);
  assert.equal(fs.existsSync(own.f.unit), false);
});

test('an update moves that reader by itself, and restarts the app only when its settings changed', linux, (t) => {
  for (const [settings, restarts] of [[null, 0], ['PORT=3200\n', 1]]) {
    const r = firstReader(t);
    if (settings) r.m.put(r.f.app, settings);
    const update = (more) => r.m.run(`CONF_DIR='${path.dirname(r.f.app)}'; NODE=node\n${between('name_reader() {', '\nSTART_CMD=')}\nname_reader; echo over`, { PATH: r.env.PATH, WAIT: '0', ...more });
    assert.equal(update({ OFF: '1' }).status, 0);
    assert.ok(fs.existsSync(r.f.unit), 'switched off stays off');
    assert.doesNotMatch(r.m.read(path.join(r.m.dir, 'log')), /restart|enable --?[^q]|enable mine/);
    update({ CUT: '1' });
    const out = update({ OFF: '1' }); // a move cut short has switched the old one off itself
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /over\n$/);
    r.moved();
    assert.equal(r.m.read(path.join(r.m.dir, 'log')).split('\n').filter((l) => l === '--user restart mine.service').length, restarts);
  }
  assert.match(sh, /name_reader; update_extra whatsapp/);
});

test('a fresh copy of the code keeps what the voice services installed, with git and without', linux, (t) => {
  const m = machine(t);
  const code = `${between('UPDATE=0\n# A fresh copy', '\nVERSION=')}\necho "update=$UPDATE"`;
  const src = path.join(m.dir, 'src');
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: src }).status, 0, a.join(' '));
  m.put(path.join(src, 'voice/server.py'), 'new');
  m.put(path.join(src, 'transcribe/server.py'), 'new');
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'x');
  assert.equal(spawnSync('tar', ['-czf', path.join(m.dir, 'code.tgz'), '-C', m.dir, 'src']).status, 0);
  m.put(path.join(m.bin, 'curl'), `#!/bin/sh\n/bin/cat '${m.dir}/code.tgz'\n`, 0o755);
  // A machine with no git: only what the script calls.
  const none = path.join(m.dir, 'nogit');
  fs.mkdirSync(none);
  for (const c of ['bash', 'tar', 'gzip', 'rm', 'mv', 'mkdir', 'cat']) fs.symlinkSync(spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim(), path.join(none, c));
  fs.symlinkSync(path.join(m.bin, 'curl'), path.join(none, 'curl'));

  for (const [how, env] of [['no git', { PATH: none }], ['git', { REPO: `file://${src}` }]]) {
    fs.rmSync(m.app, { recursive: true, force: true });
    let r = m.run(code, env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /update=0/, `${how}: a first install`);
    fs.rmSync(path.join(m.app, '.git'), { recursive: true, force: true }); // as when it was downloaded without git
    m.put(path.join(m.app, 'voice/server.py'), 'old');
    m.put(path.join(m.app, 'voice/gone.py'), 'old');
    for (const p of ['voice/.venv/a', 'voice/.venv-pocket/a', 'voice/models/a', 'transcribe/.venv/a', 'whatsapp/node_modules/a']) m.put(path.join(m.app, p), 'kept');
    r = m.run(code, env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /update=1/, how);
    assert.equal(m.read(path.join(m.app, 'voice/server.py')), 'new', how);
    assert.equal(fs.existsSync(path.join(m.app, 'voice/gone.py')), false, 'old code goes');
    for (const p of ['voice/.venv/a', 'voice/.venv-pocket/a', 'voice/models/a', 'transcribe/.venv/a', 'whatsapp/node_modules/a']) assert.equal(m.read(path.join(m.app, p)), 'kept', `${how}: ${p}`);
    assert.equal(fs.existsSync(`${m.app}.new`), false);
  }
});
