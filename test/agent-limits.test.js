import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { setStrategy, STRATEGY_MAX } from '../src/strategy.js';
import { GOAL_TEXT } from '../src/goals.js';
import { DONE_EXCEPT_MAX, WAITING_ON_MAX } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { addPerson, setOwner } from '../src/auth.js';
import { issueRunKey, nameRuns } from '../src/runscope.js';
import * as T from '../src/teams.js';
import * as estimatesMod from '../src/estimates.js';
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

// 257: done_except of 260-330 characters was refused with the bare rule, so agents only learnt the
// limit from the refusal. The refusal gives the length, the cut and where the rest goes, and the
// parameter description states the limit from the constant.
test('done_except over the limit: the refusal names the length and how much to cut', async (t) => {
  const c = await serve(t);
  await c.tasks.create({ brand: 'SC', title: 'Refund', brief: 'b', start: false });
  const step = 'z'.repeat(DONE_EXCEPT_MAX + 60);
  assert.throws(() => c.tasks.update('SC-1', { status: 'waiting', summary: 's', ...WAIT({ done_except: step }) }), (e) => {
    assert.match(e.message, /Nothing in this update was applied:/);
    assert.match(e.message, new RegExp(`done_except is ${step.length} characters; the limit is ${DONE_EXCEPT_MAX}: cut at least 60`));
    assert.match(e.message, /goes in summary/);
    assert.match(e.message, /Send it again changed, not the same text\./);
    return true;
  });
  assert.equal(getTask(c.db, 'SC-1').status, 'working');
  const ok = c.tasks.update('SC-1', { status: 'waiting', summary: 's', ...WAIT({ done_except: 'z'.repeat(DONE_EXCEPT_MAX) }) });
  assert.equal(ok.status, 'waiting');
  const list = await rpc(c.base, 'tools/list', {});
  const upd = list.tools.find((x) => x.name === 'task_update');
  assert.match(upd.inputSchema.properties.done_except.description, new RegExp(`${DONE_EXCEPT_MAX} characters at most`));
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
  const workers = createWorkers({ db, adapter, log: quiet, procs: procHost(), procUnit: units, unitWaitsMs: [] });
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
  // The order of the start and the attach doesn't matter, so neither says it does.
  for (const text of [w.description, w.inputSchema.properties.id.description]) assert.doesNotMatch(text, /later step|same step/);
});

// Attached along with `systemd-run --user --unit=lane-1 --collect ...`, whose start failed: the refusal blamed another user or another name instead of a unit that isn't running.
test('worker_attach: a unit that is not running is refused with the likely cause and what to do first', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  const make = (units) => createWorkers({ db, adapter, log: quiet, procs: procHost(), procUnit: unitHost(units), unitWaitsMs: [] });
  const refused = async (workers, id) => {
    let msg = '';
    await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id, title: 'x' }), (e) => { msg = e.message; return true; });
    return msg;
  };
  const gone = await refused(make({}), 'lane-1.service');
  const ended = await refused(make({ 'lane-1.service': { unit: 'lane-1.service', found: true, active: 'failed', pid: 0 } }), 'lane-1.service');
  const bare = await refused(make({}), 'lane-1');
  assert.match(ended, /it is failed/);
  for (const m of [gone, ended, bare]) {
    assert.match(m, /hasn't started yet, or it has already ended/);
    assert.match(m, /--collect is removed as soon as it ends/);
    assert.match(m, /output of the command that starts it/);
    assert.ok(m.includes('journalctl --user -u lane-1.service'), m);
    assert.doesNotMatch(m, /later step|same step/);
    assert.doesNotMatch(m, /not the same id/); // the same id is right once the unit runs
  }
  // The likely cause comes before the rare ones: another name, another user, another host.
  assert.ok(gone.indexOf("hasn't started yet") < gone.indexOf('another user'), gone);
  assert.ok(gone.indexOf('another user') < gone.indexOf('another host'), gone);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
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

// 479: estimate_minutes 0 (sent to mean "back with the owner now") and 24700 (a job due in 17 days)
// were refused with a bare limit the description never stated. The description, the run rule and the
// estimate nudge state the limit from the shared constant, and each refusal names the alternative.
test('estimate_minutes: the limit is stated from the constant and each refusal names the alternative', async (t) => {
  const c = await serve(t);
  const MAX = estimatesMod.ESTIMATE_MAX_MINUTES;
  assert.equal(MAX, 10080);
  await c.tasks.create({ brand: 'SC', title: 'Estimate', brief: 'b', start: false });
  const list = await rpc(c.base, 'tools/list', {});
  const upd = list.tools.find((x) => x.name === 'task_update');
  const desc = upd.inputSchema.properties.estimate_minutes.description;
  assert.match(desc, new RegExp(`above 0 and at most ${MAX} \\(one week\\)`));
  assert.match(desc, /leave estimate_minutes out: never send 0/);
  assert.match(desc, /someone outside.*Waiting \(waiting_on, check_at, give_up_at\)/);
  assert.match(desc, /our own scheduled job.*stays Working: give 10080/);
  const before = getTask(c.db, 'SC-1').summary;
  const zero = await callTool(c.base, 'task_update', { ref: 'SC-1', status: 'needs_you', needs: 'Pick one', options: ['A', 'B'], estimate_minutes: 0 });
  assert.equal(zero.isError, true);
  assert.match(zero.data, /^Nothing in this update was applied: estimate_minutes is 0/);
  assert.match(zero.data, /leave estimate_minutes out of the update rather than sending 0/);
  assert.match(zero.data, /Send it again changed, not the same text\.$/);
  const long = await callTool(c.base, 'task_update', { ref: 'SC-1', summary: 'changed', estimate_minutes: 24700, steps_done: 1, steps_total: 4 });
  assert.equal(long.isError, true);
  assert.match(long.data, new RegExp(`estimate_minutes is 24700, over the limit of ${MAX} minutes`));
  assert.match(long.data, /is Waiting: status "waiting" with waiting_on, check_at and give_up_at/);
  assert.match(long.data, /our own scheduled job carries to a date more than a week off stays Working: give 10080/);
  assert.equal(getTask(c.db, 'SC-1').summary, before, 'nothing applied');
  assert.equal(getTask(c.db, 'SC-1').status, 'working');
  // The same limit reaches the estimates module's own check and the run rule.
  assert.throws(() => c.tasks.estimates.record(getTask(c.db, 'SC-1'), { minutes: MAX + 1 }), /over the limit of 10080 minutes/);
  const { runInstructions } = await import('../src/tasks.js');
  const rules = runInstructions(getTask(c.db, 'SC-1'), 'https://app.test');
  assert.match(rules, new RegExp(`above 0 and at most ${MAX} \\(one week\\)`));
  assert.match(rules, /never send 0/);
  const ok = await callTool(c.base, 'task_update', { ref: 'SC-1', estimate_minutes: MAX });
  assert.equal(ok.isError, false, ok.data);
});

// The goal and scorecard tools refused long texts (a scorecard source of 344 characters, three
// numbers in one pass) without ever saying the limit. Every text GOAL_TEXT limits states it in
// its own parameter description, read from the constant, and each tool says its texts are one short
// plain line; the refusal names the length and how much to cut.
test('goal_set and scorecard_set state every text limit from GOAL_TEXT', async (t) => {
  const c = await serve(t);
  const list = await rpc(c.base, 'tools/list', {});
  const limited = { goal_set: ['title', 'measure', 'unit', 'baseline_source', 'source', 'basis'], scorecard_set: ['name', 'unit', 'source'] };
  for (const [name, keys] of Object.entries(limited)) {
    const tool = list.tools.find((x) => x.name === name);
    assert.match(tool.description, /one short plain line/, `${name} description`);
    for (const k of keys) {
      const d = tool.inputSchema.properties[k]?.description || '';
      assert.match(d, new RegExp(`${GOAL_TEXT[k].max.toLocaleString('en-GB')} characters at most`), `${name}.${k}: "${d}"`);
    }
  }
});

test('a scorecard source over the limit: the refusal names the length and the cut', async (t) => {
  const c = await serve(t);
  const r = await callTool(c.base, 'scorecard_set', { brand: 'SC', name: 'Enquiries a week', source: 's'.repeat(GOAL_TEXT.source.max + 44) });
  assert.equal(r.isError, true);
  assert.match(r.data, new RegExp(`source is ${GOAL_TEXT.source.max + 44} characters; the limit is ${GOAL_TEXT.source.max}: cut at least 44 characters`));
  assert.match(r.data, /Nothing was saved/);
  assert.match(r.data, /not the same text/);
});

test('with a browser for each person, a run puts workers only on its own task', async (t) => {
  const { base, db, tasks } = await serve(t);
  await setOwner(db, 'omar@example.test', 'correct horse battery staple');
  const priya = Number(await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: 'correct horse battery staple' }));
  const own = (await tasks.create({ brand: 'SC', title: 'His', brief: 'b', start: false, owner: '1' })).ref;
  const hers = (await tasks.create({ brand: 'SC', title: 'Hers', brief: 'b', start: false, owner: String(priya) })).ref;
  T.switchOn(db, 1);
  T.setPeople(db, getTask(db, own).brand_id, [priya], 1);
  nameRuns(true);
  t.after(() => nameRuns(false));
  const run = issueRunKey(db, 1, { taskId: getTask(db, own).id }).token;
  // Its title is read by the turn that follows, which would be hers.
  assert.match((await callTool(base, 'worker_attach', { ref: hers, kind: 'process', id: String(process.pid), title: 'Open the mailbox', run })).data, /goes on the task this turn is for/);
  assert.match((await callTool(base, 'worker_update', { ref: hers, n: 1, status: 'finished', run })).data, /goes on the task this turn is for/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
  const r = await callTool(base, 'worker_attach', { ref: own, kind: 'process', id: String(process.pid), title: 'Look', run });
  assert.equal(r.isError, false, r.data);
});
