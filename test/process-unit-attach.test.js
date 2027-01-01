import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createErrorLog } from '../src/errors.js';
import { createApp } from '../src/server.js';
import { createWorkers, UNIT_ID } from '../src/workers.js';
import { setup } from './helpers.js';

// Agents run long work as `systemd-run --user` units and naturally attach the unit name
// ("sc-outreach-send-20261029-092221.service", "hc1-resume-1.service") as a process worker. That
// was refused with only "takes the process's PID" (four refusals in a day).
// A unit name is now resolved to its main process through the host's process bridge;
// when it can't be, the refusal says exactly which command gives the number to send.

const UNIT = 'hc1-resume-1.service';
const COMMAND = `systemctl --user show ${UNIT} -p MainPID --value`;

// The agent's host, as the read-only process bridge answers `unit <name>`.
function unitHost(units) {
  const read = async (name) => {
    read.calls.push(name);
    if (read.down) throw new Error('process host answered exit 255');
    return units[name] || { unit: name, found: false, active: 'inactive', pid: 0 };
  };
  read.calls = [];
  return read;
}
const procHost = (state) => async (pids) => ({ now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, state[p] || { alive: false }])) });
const quiet = { log() {}, error() {} };
async function parent(tasks) {
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
}

test('a systemd unit name is a valid process id shape', () => {
  for (const id of [UNIT, 'sc-outreach-send-20261029-092221.service', 'run-r3f9a.service', 'lane@2.service']) assert.ok(UNIT_ID.test(id), id);
  for (const id of ['3050208', 'PLACEHOLDER', 'x.service; rm -rf ~', '../x.service', '.service']) assert.ok(!UNIT_ID.test(id), id);
});

test('a running unit is attached by its main process PID', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const units = unitHost({ [UNIT]: { unit: UNIT, found: true, active: 'active', pid: 3050208, started_at: Date.now() / 1000 - 30 } });
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({ 3050208: { alive: true, started_at: Date.now() / 1000 - 30, adapter: false, session_id: null } }), procUnit: units });
  const r = await workers.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'HC resume lane 1' });
  assert.equal(r.worker, 'SYS-1/1');
  assert.equal(r.pid, 3050208);
  assert.match(r.note, /PID 3050208/);
  assert.deepEqual(units.calls, [UNIT]);
  const w = db.prepare('SELECT * FROM workers').get();
  assert.equal(w.kind, 'process');
  assert.equal(w.source_id, '3050208');
  assert.equal(w.status, 'running');
  // The same unit attached again is the same worker, not a second row.
  const again = await workers.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'HC resume lane 1' });
  assert.equal(again.already, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 1);
});

test('a plain PID still attaches without asking about units', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const units = unitHost({});
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit: units });
  const r = await workers.attachTool('SYS-1', { kind: 'process', id: '3050208', title: 'x' });
  assert.equal(r.worker, 'SYS-1/1');
  assert.deepEqual(units.calls, []);
});

test('a unit that is not running is refused with what it is, never attached', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit: unitHost({ [UNIT]: { unit: UNIT, found: true, active: 'inactive', pid: 0 } }), unitWaitsMs: [] });
  await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'x' }), (e) => /has no running main process/.test(e.message) && /inactive/.test(e.message));
  const missing = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit: unitHost({}), unitWaitsMs: [] });
  await assert.rejects(missing.attachTool('SYS-1', { kind: 'process', id: 'other.service', title: 'x' }), (e) => e.message.includes('systemctl --user show other.service -p MainPID --value'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
});

test('with no bridge, or the host down, the refusal names the exact command to run', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const bare = createWorkers({ db, adapter, log: quiet, procs: null });
  await assert.rejects(bare.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'x' }), (e) => e.message.includes(COMMAND) && /resend|attach again/i.test(e.message));
  assert.throws(() => bare.attach('SYS-1', { kind: 'process', id: UNIT, title: 'x' }), (e) => e.message.includes(COMMAND));
  const down = unitHost({});
  down.down = true;
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit: down });
  await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'x' }), (e) => e.message.includes(COMMAND));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
});

test('any other non-PID id says both accepted shapes', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const workers = createWorkers({ db, adapter, log: quiet, procs: null });
  await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: 'PLACEHOLDER', title: 'x' }), (e) => /PID/.test(e.message) && /\.service/.test(e.message));
});

// A start and its attach sent together: the attach can be read before the unit is up, or the start
// can fail. The app looks for the unit a few times, then says it isn't running.
const up = (pid) => ({ unit: UNIT, found: true, active: 'active', pid, started_at: Date.now() / 1000 });
const answers = (...list) => {
  const read = async () => {
    read.calls += 1;
    return list[Math.min(read.calls, list.length) - 1];
  };
  read.calls = 0;
  return read;
};
const NONE = { unit: UNIT, found: false, active: 'inactive', pid: 0 };

test('a unit that starts just after its attach is attached', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  const starting = { unit: UNIT, found: true, active: 'activating', pid: 0 };
  for (const [id, title] of [[UNIT, 'full name'], [UNIT.replace('.service', ''), 'bare name']]) {
    const procUnit = answers(NONE, starting, up(title === 'full name' ? 4242 : 4243));
    const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit, unitWaitsMs: [1, 1, 1] });
    const r = await workers.attachTool('SYS-1', { kind: 'process', id, title });
    assert.equal(r.pid, title === 'full name' ? 4242 : 4243);
    assert.equal(procUnit.calls, 3);
  }
});

test('a unit the host knows has ended is answered at once', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await parent(tasks);
  for (const active of ['failed', 'active']) {
    const procUnit = answers({ unit: UNIT, found: true, active, pid: 0 });
    const workers = createWorkers({ db, adapter, log: quiet, procs: procHost({}), procUnit });
    await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: UNIT, title: 'x' }), /no running main process/);
    assert.equal(procUnit.calls, 1, active);
  }
});

// The tool's own call, with the error log it writes to.
async function served(t, procUnit) {
  const ctx = setup();
  const errors = createErrorLog({ db: ctx.db });
  const workers = createWorkers({ db: ctx.db, adapter: ctx.adapter, log: quiet, procs: procHost({}), procUnit, unitWaitsMs: [] });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, workers, errors, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  await parent(ctx.tasks);
  const attach = async (id) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'worker_attach', arguments: { ref: 'SYS-1', kind: 'process', id, title: 'x' } } }),
    });
    return (await res.json()).result;
  };
  return { attach, logged: () => errors.groups() };
}

test('a unit that never started, or has ended, is told to the agent and is no app error', async (t) => {
  const { attach, logged } = await served(t, unitHost({ 'done.service': { unit: 'done.service', found: true, active: 'failed', pid: 0 } }));
  for (const id of ['lane2613-readers.service', 'weekly-sweep.service', 'done.service']) {
    const r = await attach(id);
    assert.match(JSON.parse(r.content[0].text).refused, /hasn't started yet, or it has already ended/, id);
  }
  assert.deepEqual(logged().map((g) => g.message), []);
});

test('a host that could not read the unit is not taken as "not running", and is one error whatever the unit', async (t) => {
  const { attach, logged } = await served(t, async (unit) => ({ unit, found: false, active: null, pid: 0 }));
  for (const id of ['lane2613-readers.service', 'weekly-sweep.service', 'check@4.service']) {
    const r = await attach(id);
    assert.match(r.content[0].text, /couldn't be asked/);
    assert.doesNotMatch(r.content[0].text, /hasn't started/);
  }
  assert.equal(logged().length, 1);
  assert.equal(logged()[0].count, 3);
});
