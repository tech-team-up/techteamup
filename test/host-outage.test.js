// The agent's host out of reach over ssh is one outage, whichever bridge asked and however ssh words
// it: one entry for the lot, one line when the host is back, and nothing for a restart the host told
// us about. A bridge with a fault of its own still says so itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import * as bridge from '../src/bridge.js';
import { sshProcsReader, sshTurnsReader } from '../src/procs.js';
import { createRunSync, sshRunsReader } from '../src/runs.js';
import { createTokenUse, sshLedgerReader } from '../src/tokens.js';
import { createUsage, sshUsageReader } from '../src/usage.js';
import { sshLabelComplete } from '../src/agents/hermes/labels.js';
import { createLabeller } from '../src/labeller.js';
import { createLinkNames, sshDriveNames } from '../src/linknames.js';
import { createWorkers } from '../src/workers.js';
import { captureConsole, createErrorLog, ERRORS_SCHEMA } from '../src/errors.js';
import { getTask } from '../src/db.js';
import { hostUseHtml } from '../src/views.js';
import { setup } from './helpers.js';

const MIN = 60_000;
const HOST = 'agent@agent-host';
const RESET = 'Connection reset by 100.64.0.1 port 22';
const CLOSED = 'Connection closed by 100.64.0.1 port 22';
const WORDINGS = [RESET, CLOSED, 'ssh: connect to host 100.64.0.1 port 22: Connection timed out', 'ssh: connect to host 100.64.0.1 port 22: No route to host', 'kex_exchange_identification: read: Connection reset by peer', 'ssh: connect to host 100.64.0.1 port 22: Connection refused'];

// A clock the test moves, the real error log behind the console the app writes to, and an ssh that
// answers each bridge by its key, or fails.
function rig(t) {
  let at = Date.UTC(2026, 11, 27);
  t.mock.method(Date, 'now', () => at);
  const db = new Database(':memory:');
  db.exec(ERRORS_SCHEMA);
  const errors = createErrorLog({ db, build: 'b1', now: () => at, isOlderBuild: () => false });
  const lines = [];
  const con = { log: (m) => lines.push(String(m)), error() {} };
  captureConsole(errors, con);
  bridge.resetSsh();
  bridge.resetHosts?.({ log: con });
  t.after(() => bridge.resetHosts?.());
  const w = { down: () => null, calls: 0, health: { load5: 1 } };
  const spawnImpl = (cmd, args) => {
    const key = args[args.indexOf('-i') + 1];
    const host = args.find((a) => /^agent@/.test(a));
    const p = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: Object.assign(new EventEmitter(), { end() {} }), kill() {} });
    const why = w.down(key, host, w.calls++);
    const said = { '/procs': args.includes('sessions') ? { sessions: {} } : { procs: { 4242: { alive: true } } }, '/runs': args.includes('health') ? w.health : args.includes('jobs') ? { agents: {} } : { now: at / 1000, sessions: [], agents: {}, outcomes: [], prices: {} }, '/usage': {}, '/ledger': { calls: [], max_id: 0 }, '/label': { content: '[]' }, '/files': {} }[key];
    setImmediate(() => {
      if (why) p.stderr.emit('data', Buffer.from(`${why.text ?? why}\n`));
      else p.stdout.emit('data', Buffer.from(JSON.stringify(said)));
      p.emit('close', why ? why.code ?? 255 : 0, null);
    });
    return p;
  };
  const opts = (key, host = HOST) => ({ host, key, spawnImpl });
  return { w, con, lines, opts, pass: (ms) => (at += ms), groups: () => errors.groups(), said: () => errors.groups().map((g) => g.message) };
}

// Every reader that asks the host by itself, wired as the server wires them.
async function readers(r, t) {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const log = r.con;
  const workers = createWorkers({ db, adapter, procs: sshProcsReader(r.opts('/procs')), turns: sshTurnsReader(r.opts('/procs')), stateTtlMs: 0, log });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'process', id: '4242', title: 'Build' });
  const id = getTask(db, 'SYS-1').id;
  const runs = createRunSync({ db, read: sshRunsReader(r.opts('/runs')), log });
  const tokens = createTokenUse({ db, read: sshLedgerReader(r.opts('/ledger')), log });
  const usage = createUsage({ read: sshUsageReader(r.opts('/usage')), ttlMs: 0, log });
  return async () => {
    await workers.refresh(id);
    await runs.syncAll();
    await runs.syncHealth();
    await tokens.syncOnce();
    await usage.get();
  };
}
const outage = async (r, ask, ms, step = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; r.pass(step)) await ask();
};

test('an outage worded several ways is one entry across every reader, then one line when the host is back', async (t) => {
  const r = rig(t);
  const all = await readers(r, t);
  await all();
  assert.deepEqual(r.said(), []);
  r.pass(MIN);
  r.w.down = (key, host, n) => (n % 2 ? RESET : CLOSED);
  await outage(r, all, 5 * MIN);
  assert.equal(r.groups().length, 1, r.said().join('\n'));
  assert.equal(r.groups()[0].count, 1, 'logged once, not on every read');
  assert.match(r.said()[0], /^Host agent@agent-host unreachable for \d+s \(last error: no answer over ssh: Connection (reset|closed) by /);
  r.w.down = () => null;
  await all();
  await all();
  assert.deepEqual(r.lines.filter((l) => /reachable/.test(l)), ['Host agent@agent-host reachable again after 300s']);
  // The next one is the same entry, whatever ssh says this time.
  for (const why of WORDINGS) {
    r.pass(MIN);
    r.w.down = () => why;
    await outage(r, all, 2 * MIN);
    r.w.down = () => null;
    await all();
  }
  assert.deepEqual(r.groups().map((g) => g.count), [1 + WORDINGS.length], r.said().join('\n'));
});

test('a restart the host told us about is no error; one that never ends is', async (t) => {
  const r = rig(t);
  const all = await readers(r, t);
  r.w.health = { load5: 1, restart_at: (Date.now() + 8 * MIN) / 1000 };
  await all();
  // Long before it is due, the host out of reach is an outage like any other.
  r.w.down = () => RESET;
  await outage(r, all, 2 * MIN);
  assert.equal(r.groups().length, 1);
  r.w.down = () => null;
  await all();
  r.pass(6 * MIN);
  r.w.down = (key, host, n) => WORDINGS[n % 3];
  await outage(r, all, 14 * MIN);
  assert.equal(r.groups()[0].count, 1, 'the planned one said nothing');
  assert.equal(r.groups().length, 1);
  await outage(r, all, 3 * MIN);
  assert.equal(r.groups().length, 2);
  assert.match(r.said().join('\n'), /Host agent@agent-host still unreachable after 9\d\ds/);
  // Back, and no restart is planned any more: the next is reported after a minute again.
  r.w.down = () => null;
  r.w.health = { load5: 1 };
  await all();
  r.pass(MIN);
  r.w.down = () => CLOSED;
  await outage(r, all, 2 * MIN);
  assert.deepEqual(r.groups().map((g) => g.count).sort(), [1, 2]);
});

test('a bridge with a fault of its own still raises its own entry, straight away', async (t) => {
  const r = rig(t);
  const all = await readers(r, t);
  await all();
  r.w.down = (key) => (key === '/usage' ? { code: 1, text: 'usage: no such file' } : null);
  await all();
  assert.deepEqual(r.said(), ['usage: usage host answered exit 1 (usage: no such file)']);
  // A script on the host that itself ends with 255, and a key the host no longer takes, are its own too.
  r.w.down = (key) => (key === '/ledger' ? { text: 'Traceback: ledger is locked' } : key === '/usage' ? 'agent@agent-host: Permission denied (publickey).' : null);
  await all();
  assert.equal(r.groups().length, 3);
  assert.ok(r.said().includes('token usage: ledger host answered exit 255 (Traceback: ledger is locked) without JSON'));
});

test('one bridge that can not connect while the others get through says so itself, once', async (t) => {
  const r = rig(t);
  const all = await readers(r, t);
  await all();
  r.w.down = (key, host, n) => (key === '/usage' ? (n % 2 ? RESET : CLOSED) : null);
  await outage(r, all, 10 * MIN);
  assert.equal(r.groups().length, 1, r.said().join('\n'));
  assert.equal(r.groups()[0].count, 1);
  assert.match(r.said()[0], /^usage: usage host answered exit 255 \(Connection/);
  // The whole host going, then coming back at different moments for each bridge, blames nobody.
  r.w.down = () => null;
  await all();
  r.pass(MIN);
  r.w.down = () => RESET;
  await outage(r, all, 5 * MIN);
  r.w.down = (key) => (key === '/usage' ? RESET : null);
  await all();
  r.w.down = () => null;
  await all();
  assert.equal(r.groups().filter((g) => /^usage/.test(g.message)).length, 1);
  assert.equal(r.groups().find((g) => /^usage/.test(g.message)).count, 1);
});

test('two hosts are two outages', async (t) => {
  const r = rig(t);
  const { spawnImpl } = r.opts('/usage');
  const one = createUsage({ read: sshUsageReader({ ...r.opts('/usage'), spawnImpl }), ttlMs: 0, log: r.con });
  const two = createUsage({ read: sshUsageReader({ ...r.opts('/usage', 'agent@second-host'), spawnImpl }), ttlMs: 0, log: r.con });
  r.w.down = (key, host) => (host === 'agent@second-host' ? RESET : null);
  await outage(r, async () => (await one.get(), await two.get()), 3 * MIN);
  assert.deepEqual(r.groups().length, 1);
  assert.match(r.said()[0], /^Host agent@second-host unreachable/);
});

test('step labels and file names leave the outage to the bridge; a label model that stays away is still reported', async (t) => {
  const r = rig(t);
  const { db } = setup();
  r.w.down = (key, host, n) => WORDINGS[n % 3];
  const names = createLinkNames({ db, drive: sshDriveNames(r.opts('/files')), log: r.con });
  await Promise.race([names.ensure([{ fileId: 'abc' }], 1), new Promise((ok) => setTimeout(ok, 50))]);
  assert.ok(r.w.calls > 0, 'it asked');
  let fail = null;
  const complete = sshLabelComplete(r.opts('/label'));
  const msgs = [{ role: 'user', content: 'go' }, { role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: 'c0', function: { name: 'terminal', arguments: '{"command":"ls"}' } }]) }, { role: 'tool', tool_call_id: 'c0', content: 'ok' }];
  const labeller = createLabeller({ db, adapter: { messages: async () => msgs, complete: (...a) => (fail ? Promise.reject(fail) : complete(...a)) }, log: r.con, backoffMs: 1, retryMs: 10 * MIN });
  const until = async (ok) => {
    for (let i = 0; !ok() && i < 400; i++) await new Promise((x) => setTimeout(x, 5));
    assert.ok(ok());
  };
  const tries = async (n) => {
    const from = r.w.calls;
    await until(() => r.w.calls >= from + n);
  };
  labeller.request('s1', 'x');
  await tries(1);
  r.pass(20 * MIN);
  await tries(1);
  assert.deepEqual(r.said().filter((m) => /labels|names/.test(m)), []);
  // The host is back, the model is not: its own clock starts now.
  const own = Object.assign(new Error('label model unavailable: rate-limited'), { modelUnavailable: true });
  fail = own;
  await new Promise((x) => setTimeout(x, 100));
  assert.deepEqual(r.said().filter((m) => /labels/.test(m)), []);
  r.pass(11 * MIN);
  await until(() => r.said().some((m) => /^step labels paused for \d+s: label model unavailable: rate-limited/.test(m)));
  fail = null;
  r.w.down = () => null;
});

test('figures the host has not confirmed for a few minutes say so before they are read', () => {
  const slots = { used: 0, helpers: 0, routinesUsed: 0 };
  const now = Date.UTC(2026, 11, 27);
  const page = (ago) => hostUseHtml(slots, { load5: 1, cores: 8, mem_avail_gb: 9, readAt: now - ago * MIN }, now);
  assert.match(page(1), /Host read .*every minute/);
  assert.doesNotMatch(page(1), /last read/);
  assert.doesNotMatch(page(4), /Host read/);
  const said = page(4).indexOf("The agents' host was last read ");
  assert.ok(said > 0 && said < page(4).indexOf('load 1'));
  // The count of agents is the app's own, so it is not one of the old figures.
  assert.match(page(4), /its figures below are from then\. The count of agents running is up to date\./);
});
