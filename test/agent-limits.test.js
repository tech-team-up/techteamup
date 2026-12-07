import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { setStrategy, STRATEGY_MAX } from '../src/strategy.js';
import { WAITING_ON_MAX } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { setup, WAIT } from './helpers.js';

// Five refusals from the task tools kept coming back across many
// tasks. Each rule stays; the app now accepts the reasonable call,
// or the refusal names the actual value against the limit and exactly what to change, and the
// tool's own description states the limit from the exported constant.

const quiet = { log() {}, error() {} };
const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function serve(t) {
  const ctx = setup();
  const workers = createWorkers({ db: ctx.db, adapter: ctx.adapter, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, workers, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

const rpc = async (base, method, params) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return (await res.json()).result;
};
const callTool = async (base, name, args) => {
  const r = await rpc(base, 'tools/call', { name, arguments: args });
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

// 78: agents send the material shared by every question (a plan link, the background) as top-level
// context next to the questions. It is kept, on the first question, instead of refused.
test('questions with shared top-level context: accepted, the context leads the first question', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pricing paper', brief: 'b', start: false });
  const r = tasks.update('SC-1', {
    status: 'needs_you', summary: 's', needs: '2 pricing decisions', context: 'Plan PDF: https://drive.example/plan', options: [], action: '',
    questions: [{ question: 'Price A?', context: 'A costs £10', options: ['Yes', 'No'] }, { question: 'Price B?', options: ['Yes', 'No'] }],
  });
  assert.equal(r.status, 'needs_you');
  assert.equal(r.needs, 'Price A?');
  assert.match(r.context, /^Plan PDF: https:\/\/drive\.example\/plan\n\nA costs £10$/);
  assert.match(r.questions_note || '', /context.*first question/);
  assert.equal(getTask(db, 'SC-1').q_total, 2);
});

test('questions with top-level options, action or result: refused naming the field and where it goes', async (t) => {
  const { tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Pricing paper', brief: 'b', start: false });
  const ask = (extra) => () => tasks.update('SC-1', { status: 'needs_you', needs: 'x', questions: [{ question: 'a' }], ...extra });
  assert.throws(ask({ options: ['x', 'y'] }), /top-level options.*on the question they answer.*not the same/s);
  assert.throws(ask({ action: 'Send it' }), /top-level action/);
  assert.throws(ask({ result: 'done' }), /top-level result/);
});

// 208: agents shaved a few characters per attempt. The refusal says how many to cut, and
// strategy_get says how long the strategy is and how much room is left.
test('strategy over the cap: the refusal says how many characters to cut', () => {
  const { db, tasks } = setup();
  tasks.stop();
  assert.throws(() => setStrategy(db, { brand: 'SC', text: 'x'.repeat(STRATEGY_MAX + 49) }), /6,049 characters; the limit is 6,000: cut at least 49 characters/);
});

test('strategy_get returns the length and the room left under the cap', async (t) => {
  const c = await serve(t);
  setStrategy(c.db, { brand: 'SC', text: 'x'.repeat(STRATEGY_MAX - 10) });
  const one = await callTool(c.base, 'strategy_get', { brand: 'SC' });
  assert.equal(one.data.strategy.length, STRATEGY_MAX - 10);
  assert.equal(one.data.strategy.limit, STRATEGY_MAX);
  assert.equal(one.data.strategy.room_left, 10);
  const all = await callTool(c.base, 'strategy_get', {});
  assert.equal(all.data.strategies[0].room_left, 10);
  const list = await rpc(c.base, 'tools/list', {});
  const get = list.tools.find((x) => x.name === 'strategy_get');
  assert.match(get.description, /6,000 characters/);
});

// 230: agents send "now" rounded up to a tidy time (07:50 at 07:46, 12:00 at 11:56). The start of a
// wait can't be later than now, so a future one is taken as now and the result says so.
test('waiting_since a little in the future is taken as now, with a note', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SC', title: 'Supplier', brief: 'b', start: false });
  const before = Date.now();
  const r = tasks.update('SC-1', { status: 'waiting', summary: 's', ...WAIT({ waiting_since: iso(27 * 60_000) }) });
  assert.equal(r.status, 'waiting');
  const since = getTask(db, 'SC-1').waiting_since;
  assert.ok(since >= before && since <= Date.now(), 'stored as now');
  assert.match(r.waiting_since_moved || '', /in the future.*set to now/);
});

// 239: lists of parties ran to 162-191 characters. The refusal gives the length and the cut, and
// the parameter description states the limit from the constant.
test('waiting_on over the limit: the refusal names the length and how much to cut', async (t) => {
  const c = await serve(t);
  await c.tasks.create({ brand: 'SC', title: 'Supplier', brief: 'b', start: false });
  const on = 'y'.repeat(WAITING_ON_MAX + 12);
  assert.throws(() => c.tasks.update('SC-1', { status: 'waiting', summary: 's', ...WAIT({ waiting_on: on }) }), new RegExp(`waiting_on is ${on.length} characters; the limit is ${WAITING_ON_MAX}: cut at least 12`));
  const list = await rpc(c.base, 'tools/list', {});
  const upd = list.tools.find((x) => x.name === 'task_update');
  assert.match(upd.inputSchema.properties.waiting_on.description, new RegExp(`${WAITING_ON_MAX} characters at most`));
  assert.match(upd.inputSchema.properties.waiting_since.description, /future.*now/);
});

// 324: a bare unit name ("nightly-ship-r1") is resolved as <name>.service when that unit runs; a
// placeholder ("PLACEHOLDER", "TBD") is refused saying to attach once the process runs.
function unitHost(units) {
  const read = async (name) => units[name] || { unit: name, found: false, active: 'inactive', pid: 0 };
  return read;
}
const procHost = () => async (pids) => ({ now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, { alive: false }])) });

test('worker_attach: a bare unit name is attached as <name>.service; a placeholder is refused with what to do', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  const units = unitHost({ 'nightly-ship-r1.service': { unit: 'nightly-ship-r1.service', found: true, active: 'active', pid: 4242 } });
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost(), procUnit: units });
  const r = await workers.attachTool('SYS-1', { kind: 'process', id: 'nightly-ship-r1', title: 'ship' });
  assert.equal(r.pid, 4242);
  assert.match(r.note, /nightly-ship-r1\.service/);
  for (const id of ['PLACEHOLDER', 'TBD', 'ipa-follow']) {
    await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id, title: 'x' }), (e) => /once it is running/.test(e.message) && e.message.includes(`"${id}"`) && /PID/.test(e.message));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 1);
});

test('worker_attach describes attaching only once the process runs', async (t) => {
  const c = await serve(t);
  const list = await rpc(c.base, 'tools/list', {});
  const w = list.tools.find((x) => x.name === 'worker_attach');
  assert.match(w.inputSchema.properties.id.description, /once it is running/);
});

// A question in a set with ONE option kept coming back on different tasks: agents reach for a
// single "Send it" / "Use this wording" button to ask for an approval inside a set. The
// describe says plainly one is never allowed and what to give instead, and the refusal says so too.
test('a question with one option: describe warns, refusal says 1 vs 2 to 4 and how to fix', async (t) => {
  const { base, tasks } = await serve(t);
  await tasks.create({ brand: 'SC', title: 'One option', brief: 'b', start: false });
  const list = await rpc(base, 'tools/list', {});
  const tu = list.tools.find((x) => x.name === 'task_update');
  const qopts = tu.inputSchema.properties.questions.items.properties.options.description;
  assert.match(qopts, /exactly one is never allowed/i);
  assert.match(qopts, /two answers/i);
  assert.match(qopts, /\["Send it", "Change it"\]/);
  assert.match(tu.inputSchema.properties.options.description, /exactly one is never allowed/i);
  const r = await callTool(base, 'task_update', {
    ref: 'SC-1', status: 'needs_you', summary: 's', needs: '1 decision',
    questions: [{ question: 'Send this email to Tony?', options: ['Send it'] }],
  });
  assert.equal(r.isError, true);
  assert.match(r.data, /^Nothing in this update was applied:/);
  assert.match(r.data, /question 1 has 1 option \("Send it"\)/);
  assert.match(r.data, /2 to 4/);
  assert.match(r.data, /\["Send it", "Change it"\]/);
  assert.match(r.data, /Send it again changed, not the same text\.$/);
  // Five options is refused the same clear way (the schema's own max would only say "too big").
  const five = await callTool(base, 'task_update', {
    ref: 'SC-1', status: 'needs_you', summary: 's', needs: '1 decision',
    questions: [{ question: 'Which?', options: ['a', 'b', 'c', 'd', 'e'] }],
  });
  assert.equal(five.isError, true);
  assert.match(five.data, /^Nothing in this update was applied: question 1 has 5 options/);
  // Two answers and no answers both go through.
  const ok = await callTool(base, 'task_update', {
    ref: 'SC-1', status: 'needs_you', summary: 's', needs: '2 decisions',
    questions: [{ question: 'Send this email to Tony?', options: ['Send it', 'Change it'] }, { question: 'What subject line?' }],
  });
  assert.equal(ok.isError, false);
  assert.equal(ok.data.status, 'needs_you');
});
