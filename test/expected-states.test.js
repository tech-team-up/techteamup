// Normal states are not faults. The app's own stop kills the small process that starts its programs
// (spawner.js) and whatever that was running; an install with no AI account connected yet can't word
// steps or take an ask. Each was written to /errors on every restart and every new install, which
// buried the real faults. A command that fails while the app keeps running is still an error, and so
// is any other failure of an ask or of step labels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as directSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { createAiAccounts } from '../src/aiaccounts.js';
import { createAiReady } from '../src/aiready.js';
import { createAsk } from '../src/ask.js';
import { sshLabelComplete } from '../src/agents/hermes/labels.js';
import { markStopping, resetStopping } from '../src/bridge.js';
import { getTask, openDb } from '../src/db.js';
import { createFiles } from '../src/files.js';
import { createLabeller } from '../src/labeller.js';
import { createLinkNames, sshDriveNames } from '../src/linknames.js';
import { createErrorLog } from '../src/errors.js';
import { createApp } from '../src/server.js';
import { spawn, startSpawner } from '../src/spawner.js';
import { setup, until } from './helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NO_CREDS = "I couldn't connect to the AI model service, so this message wasn't processed. Use /login to sign in again, or /model to pick a different model.";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const recorder = () => {
  const errors = [];
  const logs = [];
  return { errors, logs, log: { log: (m) => logs.push(String(m)), error: (m) => errors.push(String(m)) } };
};
const scratch = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-expected-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
// A program that says it has started (a file) and then does not end during a test. Killing the helper
// outright leaves it running, so it gives up after a minute rather than staying for ever.
const hanging = (dir) => {
  const started = path.join(dir, 'started');
  const script = path.join(dir, 'hang.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(started)}, String(process.pid));\nsetTimeout(() => {}, 60_000);\n`);
  return { argv: [process.execPath, script], up: () => until(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8')), pid: () => Number(fs.readFileSync(started, 'utf8')) };
};

test('the real server, stopped just after it starts, records nothing about its AI accounts command', { timeout: 60000 }, async (t) => {
  const dir = scratch(t);
  const cmd = hanging(dir);
  const env = { ...process.env, DB_PATH: path.join(dir, 'data', 'techteamup.db'), CONFIG_DIR: path.join(dir, 'config'), PORT: '0', HOST: '127.0.0.1', APP_BASE_URL: 'http://127.0.0.1:1', HERMES_URL: 'http://127.0.0.1:9', AI_ACCOUNTS_COMMAND: cmd.argv.join(' ') };
  for (const k of ['DB_RAM_DIR', 'TELEGRAM_BOT_TOKEN', 'NOTIFY_STATE_FILE', 'BACKGROUND']) delete env[k];
  fs.mkdirSync(path.dirname(env.DB_PATH), { recursive: true });
  // Its own process group, so the stop reaches the server, its helper and the command, as a service stop does.
  const child = directSpawn(process.execPath, [path.join(ROOT, 'src', 'server.js')], { env, cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const ended = new Promise((r) => child.on('exit', r));
  t.after(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
  });
  const listening = Date.now() + 40000;
  while (!/^techteamup .* on /m.test(out)) {
    assert.ok(Date.now() < listening && child.exitCode == null, `the server never started listening:\n${out.slice(-2000)}`);
    await wait(20);
  }
  await cmd.up();
  process.kill(-child.pid, 'SIGTERM');
  await ended;
  assert.doesNotMatch(out, /couldn't read them/, out.slice(-1500));
  const db = new Database(env.DB_PATH, { readonly: true });
  t.after(() => db.close());
  assert.deepEqual(db.prepare("SELECT message FROM error_groups WHERE message LIKE '%AI accounts%'").all(), []);
});

test("the AI accounts read cut off by the app's own stop is not an error, whichever sees the stop first", async (t) => {
  t.after(resetStopping);
  for (const first of ['app', 'helper']) {
    resetStopping();
    const cmd = hanging(scratch(t));
    const { errors, log } = recorder();
    const ready = createAiReady({ accounts: createAiAccounts({ command: cmd.argv, log }), log });
    const read = ready.check();
    await cmd.up();
    if (first === 'app') markStopping();
    startSpawner().kill('SIGTERM');
    if (first === 'helper') setTimeout(markStopping, 50);
    await read;
    assert.deepEqual(errors, [], `the ${first} saw it first`);
  }
  // The command itself ended by the stop's signal, its helper still up to say so.
  resetStopping();
  const cmd = hanging(scratch(t));
  const { errors, log } = recorder();
  const ready = createAiReady({ accounts: createAiAccounts({ command: cmd.argv, log }), log });
  const read = ready.check();
  await cmd.up();
  process.kill(cmd.pid(), 'SIGTERM');
  setTimeout(markStopping, 50);
  await read;
  assert.deepEqual(errors, []);
});

test('an AI accounts command that fails while the app runs is still an error', async (t) => {
  t.after(resetStopping);
  const failing = async (command, during = () => {}) => {
    const { errors, log } = recorder();
    const ready = createAiReady({ accounts: createAiAccounts({ command, log }), log });
    const read = ready.check();
    await during();
    await read;
    return errors;
  };
  // It isn't there, it exits badly, its helper dies under it.
  assert.match((await failing(['/no/such/ai-accounts'])).join('|'), /^AI accounts: couldn't read them \(.*could not start \(ENOENT\)/);
  assert.match((await failing(['false'])).join('|'), /^AI accounts: couldn't read them \(.*the command failed/);
  const cmd = hanging(scratch(t));
  const lost = await failing(cmd.argv, async () => {
    await cmd.up();
    startSpawner().kill('SIGKILL');
  });
  assert.equal(lost.length, 1);
  assert.match(lost[0], /^AI accounts: couldn't read them \(.*was cut off/);
});

test('once stopped, the AI account check tries no waiting work again', async (t) => {
  let answer;
  const accounts = { configured: () => true, status: () => new Promise((r) => (answer = r)) };
  const { log } = recorder();
  const ready = createAiReady({ accounts, log, checkMs: 5, retryMs: 5 });
  t.after(() => ready.stop());
  let retried = 0;
  ready.onRetry(() => retried++);
  ready.failed(NO_CREDS);
  ready.start();
  answer({});
  await wait(1);
  answer = null;
  await until(() => answer); // the timed check is out when the stop comes
  const before = retried;
  ready.stop();
  answer({});
  await wait(20);
  assert.equal(retried, before);
});

const askWorld = (t, error) => {
  const c = setup();
  t.after(() => c.tasks.stop());
  const rec = recorder();
  const ask = createAsk({ ...c, baseUrl: 'https://app.test', log: rec.log, pollMs: 5, retryMs: 5 });
  t.after(() => ask.stop());
  const go = async () => {
    const id = ask.start('Write our returns policy');
    await until(() => c.adapter.runs.length === 1);
    c.adapter.status[c.adapter.runs[0].id] = { status: 'failed', error };
    await until(() => ask.get(id).status !== 'running');
    return ask.get(id);
  };
  return { ...c, ...rec, go };
};

test('an ask with no AI account connected is a normal line in the log, and still becomes a task', async (t) => {
  const { errors, logs, go, db } = askWorld(t, NO_CREDS);
  const got = await go();
  assert.equal(getTask(db, got.ref).request, 'Write our returns policy');
  assert.deepEqual(errors, []);
  assert.equal(logs.filter((m) => /no AI account/.test(m)).length > 0, true, logs.join('\n'));
});

test('an ask that fails for any other reason is still an error', async (t) => {
  const { errors, go } = askWorld(t, 'the model gave up');
  await go();
  assert.deepEqual(errors, ['ask failed: the model gave up']);
});

const calls = [
  { role: 'user', content: 'Build it' },
  { role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: 'c0', function: { name: 'terminal', arguments: '{}' } }]) },
  { role: 'tool', tool_call_id: 'c0', content: 'ok' },
];
const labelWorld = (t, message, noAccount) => {
  const rec = recorder();
  const state = { down: true, tries: 0 };
  const adapter = {
    messages: async () => calls,
    complete: async () => {
      state.tries++;
      if (state.down) throw Object.assign(new Error(`label model unavailable: ${message}`), { modelUnavailable: true });
      return JSON.stringify({ steps: [{ from: 0, to: 0, label: 'Built it' }] });
    },
  };
  const labeller = createLabeller({ db: openDb(':memory:'), adapter, log: rec.log, backoffMs: 5, retryMs: 20, noAccount });
  t.after(() => (state.down = false));
  return { ...rec, state, labeller };
};

test('step labels waiting for the first AI account are a normal line, and carry on once there is one', async (t) => {
  const { errors, logs, state, labeller } = labelWorld(t, NO_CREDS, () => true);
  labeller.request('sess_a', 'Task "One"', {});
  await wait(150);
  assert.ok(state.tries >= 4, `kept trying (${state.tries})`);
  assert.deepEqual(errors, []);
  assert.equal(logs.filter((m) => /no AI account is connected yet/.test(m)).length, 1, logs.join('\n'));
  state.down = false;
  await until(() => labeller.stored('sess_a').length === 1);
  assert.deepEqual(errors, []);
});

test('step labels that stay down are still an error: any other failure, or a refusal with an account connected', async (t) => {
  const other = labelWorld(t, 'the provider is down', () => true);
  const connected = labelWorld(t, NO_CREDS, () => false);
  other.labeller.request('sess_a', 'Task "One"', {});
  connected.labeller.request('sess_a', 'Task "One"', {});
  await wait(150);
  assert.equal(other.errors.length, 1);
  assert.match(other.errors[0], /^step labels paused for \d+s: label model unavailable: the provider is down/);
  assert.equal(connected.errors.length, 1);
});

test('step labels waiting for an account report the fault if they still fail once one is connected', async (t) => {
  let none = true;
  const { errors, labeller } = labelWorld(t, NO_CREDS, () => none);
  labeller.request('sess_a', 'Task "One"', {});
  await wait(80);
  assert.deepEqual(errors, []);
  none = false;
  await until(() => errors.length === 1);
});

// --- The same stop, for the other programs the helper runs ---------------------------------------

test('the helper stopping under an ssh read counts as the stop: step labels and link names', async (t) => {
  t.after(resetStopping);
  const dir = scratch(t);
  const viaHelper = (cmd) => (_c, _args, opts) => spawn(cmd.argv[0], cmd.argv.slice(1), opts);
  let cmd = hanging(dir);
  let p = sshLabelComplete({ host: 'agent@h1', key: '/k', spawnImpl: viaHelper(cmd) })('s', 'u').catch((e) => e);
  await cmd.up();
  startSpawner().kill('SIGTERM');
  setTimeout(markStopping, 50);
  let e = await p;
  assert.equal(e.stopped, true);
  assert.equal(e.modelUnavailable, true);

  // Link names: nothing logged, and the name is not remembered as one that could not be read.
  resetStopping();
  cmd = hanging(scratch(t));
  const { errors, log } = recorder();
  const db = openDb(':memory:');
  p = createLinkNames({ db, drive: sshDriveNames({ host: 'agent@h2', key: '/k', spawnImpl: viaHelper(cmd) }), log }).ensure([{ fileId: 'abc' }], 1500);
  await cmd.up();
  markStopping();
  startSpawner().kill('SIGTERM');
  await p;
  assert.deepEqual(errors, []);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM link_names WHERE key = 'drive:abc'").get().n, 0);

  // Killed while the app runs on: still an error.
  resetStopping();
  cmd = hanging(scratch(t));
  p = createLinkNames({ db, drive: sshDriveNames({ host: 'agent@h3', key: '/k', spawnImpl: viaHelper(cmd) }), log }).ensure([{ fileId: 'abc' }], 5000);
  await cmd.up();
  startSpawner().kill('SIGKILL');
  await p;
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^link names \(drive\): /);
});

test("a video's thumbnail cut off by the stop is made next time, not remembered as unreadable", async (t) => {
  t.after(resetStopping);
  const dir = scratch(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const started = path.join(dir, 'started');
  fs.writeFileSync(path.join(bin, 'ffprobe'), '#!/bin/sh\necho 4\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\necho $$ > ${started}\nexec sleep 30\n`, { mode: 0o755 });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  t.after(() => (process.env.PATH = PATH));
  startSpawner()?.kill('SIGKILL'); // the next one starts with this PATH
  await wait(50);
  const db = openDb(':memory:');
  const files = createFiles({ db, dir: path.join(dir, 'files'), log: { log() {}, error() {} } });
  const src = path.join(dir, 'clip.mp4');
  fs.writeFileSync(src, 'video');
  const id = 'f1';
  db.prepare("INSERT INTO files (id, source, path, cached, name, mime, kind, size, status, created_at) VALUES (?, 'upload', ?, ?, 'clip.mp4', 'video/mp4', 'video', 5, 'ok', ?)").run(id, src, src, Date.now());
  const marker = path.join(dir, 'files', 'thumbs', `${id}.webp.unreadable`);
  const made = files.thumb(files.row(id));
  await until(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8').trim());
  process.kill(Number(fs.readFileSync(started, 'utf8')), 'SIGTERM');
  setTimeout(markStopping, 50);
  assert.equal(await made, null);
  assert.equal(fs.existsSync(marker), false);
});

// A stop can also land while the picture is being written: half a file is there, and reading it fails.
for (const kind of ['video', 'pdf']) {
  test(`half a ${kind} picture left by the stop is neither an error nor a mark against the file`, async (t) => {
    t.after(resetStopping);
    const dir = scratch(t);
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const started = path.join(dir, 'started');
    // The last argument is where the picture goes (pdftoppm adds .png); a PNG's first bytes, then no more.
    const half = (ext) => `#!/bin/sh\nfor o; do :; done\nprintf '\\211PNG\\r\\n\\032\\n\\000\\000\\000\\rIHDR' > "$o${ext}"\necho $$ > ${started}\nexec sleep 30\n`;
    fs.writeFileSync(path.join(bin, 'ffprobe'), '#!/bin/sh\necho 4\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'pdfinfo'), '#!/bin/sh\necho "Pages: 2"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'ffmpeg'), half(''), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'pdftoppm'), half('.png'), { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    t.after(() => (process.env.PATH = PATH));
    startSpawner()?.kill('SIGKILL'); // the next one starts with this PATH
    await wait(50);
    const db = openDb(':memory:');
    const { errors, log } = recorder();
    const files = createFiles({ db, dir: path.join(dir, 'files'), log });
    const src = path.join(dir, `f.${kind}`);
    fs.writeFileSync(src, 'bytes');
    db.prepare("INSERT INTO files (id, source, path, cached, name, mime, kind, size, status, created_at) VALUES ('f1', 'upload', ?, ?, 'f', 'x/y', ?, 5, 'ok', ?)").run(src, src, kind, Date.now());
    const cut = async (job) => {
      await until(() => fs.existsSync(started) && fs.readFileSync(started, 'utf8').trim());
      process.kill(Number(fs.readFileSync(started, 'utf8')), 'SIGTERM');
      setTimeout(markStopping, 50);
      assert.equal(await job, null);
      fs.rmSync(started);
      resetStopping();
    };
    await cut(files.thumb(files.row('f1')));
    assert.equal(fs.existsSync(path.join(dir, 'files', 'thumbs', 'f1.webp.unreadable')), false);
    if (kind === 'pdf') await cut(files.pdfPage(files.row('f1'), 1));
    assert.deepEqual(errors, []);
    const left = ['thumbs', 'pages'].flatMap((d) => (fs.existsSync(path.join(dir, 'files', d)) ? fs.readdirSync(path.join(dir, 'files', d)) : []));
    assert.deepEqual(left, [], 'no half pictures left behind');
  });
}

// Every answer of 500 or more is recorded; one given because the app is stopping is not a fault.
test("an AI account action or a health check answered during the app's own stop is not recorded", async (t) => {
  t.after(resetStopping);
  const c = setup();
  t.after(() => c.tasks.stop());
  const { log } = recorder();
  const errors = createErrorLog({ db: c.db });
  const cmd = hanging(scratch(t));
  // Disconnect reads the accounts before it acts, and the page behind a failed action reads them again: none held here.
  fs.writeFileSync(cmd.argv[1], `if (process.argv.includes('status')) { console.log('{"event":"status","accounts":{}}'); process.exit(0); }\n${fs.readFileSync(cmd.argv[1], 'utf8').replace(/^(import .*)\n/, '')}`.replace(/^/, "import fs from 'node:fs';\n"));
  const started = path.join(path.dirname(cmd.argv[1]), 'started');
  const app = (command) => createApp({ ...c, errors, log, aiAccounts: createAiAccounts({ command, log }) });
  const serve = async (a) => {
    const server = await new Promise((r) => { const s = a.listen(0, '127.0.0.1', () => r(s)); });
    t.after(() => server.close());
    return `http://127.0.0.1:${server.address().port}`;
  };
  const recorded = () => c.db.prepare('SELECT message FROM error_groups ORDER BY id').all().map((r) => r.message);
  const post = (url, action, body) => fetch(`${url}/admin/ai-accounts/${action}`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const url = await serve(app(cmd.argv));
  for (const [action, body] of [['key', { provider: 'anthropic', value: 'sk-test' }], ['remove', { provider: 'anthropic', id: 'a1' }], ['connect', { provider: 'openai-codex' }], ['memory/connect', {}], ['memory/remove', {}]]) {
    resetStopping();
    fs.rmSync(started, { force: true });
    const answer = post(url, action, body);
    await cmd.up();
    markStopping();
    startSpawner().kill('SIGTERM');
    assert.equal((await answer).status, 502, action);
    assert.deepEqual(recorded(), [], action);
  }
  assert.equal((await fetch(`${url}/healthz`)).status, 503);
  assert.deepEqual(recorded(), []);
  // The same action failing while the app runs is still recorded.
  resetStopping();
  assert.equal((await post(await serve(app(['false'])), 'key', { provider: 'anthropic', value: 'sk-test' })).status, 502);
  await until(() => recorded().length);
  assert.deepEqual(recorded(), ['POST /admin/ai-accounts/key answered 502']);
});
