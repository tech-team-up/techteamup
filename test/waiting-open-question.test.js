import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { openQuestionRule, runInstructions } from '../src/tasks.js';
import { createWorkers } from '../src/workers.js';
import { setup, WAIT } from './helpers.js';

// Agents can send Waiting while the task's own
// question is still open, because they believe it has been settled elsewhere (moved to another
// task, answered there, or the owner did the step outside the app). The rule stays: a question the
// owner hasn't answered keeps the task on Needs you. What was missing was the rule before the call,
// and one way to say a question is no longer live: question_settled on the Waiting update, which
// withdraws it and logs how it was settled on the task.

const quiet = { log() {}, error() {} };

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
  return { isError: !!r.isError, text: r.content[0].text };
};

async function asked(t, questions) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Supplier refund', brief: 'b', start: false });
  if (questions) f.tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Two decisions', questions });
  else f.tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Do the phone step at Google', options: ['Done', "Can't"] });
  return f;
}
const wait = (o = {}) => ({ status: 'waiting', summary: 'Waiting on Google support', ...WAIT({ waiting_on: 'Google support' }), ...o });
const openDecisions = (db) => db.prepare('SELECT COUNT(*) n FROM decisions WHERE outcome IS NULL').get().n;

test('the open-question rule is said before the call: run instructions, status and question_settled descriptions', async (t) => {
  const c = await serve(t);
  const rule = openQuestionRule();
  assert.match(rule, /question_settled/);
  assert.match(rule, /keep it Needs you and send only summary/);
  assert.ok(runInstructions({ ref: 'SC-1', title: 't', brand: 'SC', tags: [] }, 'https://x').includes(rule), 'run instructions carry the rule');
  const list = await rpc(c.base, 'tools/list', {});
  const upd = list.tools.find((x) => x.name === 'task_update');
  assert.ok(upd.inputSchema.properties.status.description.includes(rule), 'status description carries the rule');
  assert.match(upd.inputSchema.properties.question_settled.description, /how and where/);
});

test('a live question still refuses Waiting, and the refusal names question_settled for a settled one; nothing lands', async (t) => {
  const { db, tasks } = await asked(t);
  assert.throws(() => tasks.update('SC-1', wait()), (e) => /hasn't answered "Do the phone step at Google" yet/.test(e.message) && e.message.includes(openQuestionRule()) && /Nothing in this update was applied/.test(e.message));
  const task = getTask(db, 'SC-1');
  assert.equal(task.status, 'needs_you');
  assert.equal(task.summary, 's', 'summary not applied');
  assert.equal(openDecisions(db), 1);
});

test('question_settled withdraws a stale single question, logs how it was settled, and the task goes to Waiting', async (t) => {
  const { db, tasks } = await asked(t);
  const r = tasks.update('SC-1', wait({ question_settled: 'Owner did the phone step outside the app on 17 Nov' }));
  assert.equal(r.status, 'waiting');
  const task = getTask(db, 'SC-1');
  assert.equal(task.needs, '');
  assert.equal(openDecisions(db), 0);
  const d = db.prepare('SELECT outcome, reply, via FROM decisions ORDER BY id DESC LIMIT 1').get();
  assert.deepEqual(d, { outcome: 'superseded', reply: 'Owner did the phone step outside the app on 17 Nov', via: 'settled' });
  const log = db.prepare('SELECT what, reason, by FROM waiting_log WHERE task_id = ?').all(task.id);
  assert.ok(log.some((l) => l.what === 'Open question withdrawn: "Do the phone step at Google"' && l.reason === 'Owner did the phone step outside the app on 17 Nov' && l.by === 'assistant'), JSON.stringify(log));
  assert.match(r.question_withdrawn || '', /withdrawn/);
});

test('question_settled withdraws open questions too', async (t) => {
  const { db, tasks } = await asked(t, [{ question: 'A?', options: ['Yes', 'No'] }, { question: 'B?', options: ['Yes', 'No'] }]);
  assert.throws(() => tasks.update('SC-1', wait()), /has questions open on it.*question_settled/s);
  tasks.update('SC-1', wait({ question_settled: 'Both moved to SC-2, asked there' }));
  assert.equal(getTask(db, 'SC-1').status, 'waiting');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM question_sets WHERE status = 'open'").get().n, 0);
  assert.ok(db.prepare('SELECT what FROM waiting_log').all().some((l) => /^Open questions withdrawn: "Two decisions"/.test(l.what) || /^Open question withdrawn/.test(l.what)));
});

test('a Waiting update refused for another reason withdraws nothing', async (t) => {
  const { db, tasks } = await asked(t);
  assert.throws(() => tasks.update('SC-1', wait({ give_up_at: undefined, question_settled: 'Moved to SC-2' })), /give_up_at is missing/);
  assert.equal(getTask(db, 'SC-1').status, 'needs_you');
  assert.equal(getTask(db, 'SC-1').needs, 'Do the phone step at Google');
  assert.equal(openDecisions(db), 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM waiting_log').get().n, 0);
});

test('question_settled is one short line, and is ignored when no question is open', async (t) => {
  const { db, tasks } = await asked(t);
  assert.throws(() => tasks.update('SC-1', wait({ question_settled: 'x'.repeat(201) })), /question_settled is 201 characters; the limit is 200/);
  assert.throws(() => tasks.update('SC-1', wait({ question_settled: '  ' })), /hasn't answered/);
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: 'SC', title: 'Other', brief: 'b', start: false });
  const r = f.tasks.update('SC-1', wait({ question_settled: 'n/a' }));
  assert.equal(r.status, 'waiting');
  assert.equal(r.question_withdrawn, undefined);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM waiting_log WHERE what LIKE '%withdrawn%'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM waiting_log').get().n, 0, 'the refused calls logged nothing');
});

test('over MCP, a settled question goes to Waiting in one call', async (t) => {
  const c = await serve(t);
  await c.tasks.create({ brand: 'SC', title: 'Supplier refund', brief: 'b', start: false });
  c.tasks.update('SC-1', { status: 'needs_you', summary: 's', needs: 'Approve the refund email', action: 'Send the email' });
  const refused = await callTool(c.base, 'task_update', { ref: 'SC-1', ...wait() });
  assert.ok(refused.isError);
  assert.match(refused.text, /question_settled/);
  const ok = await callTool(c.base, 'task_update', { ref: 'SC-1', ...wait({ question_settled: 'Owner sent it himself from Gmail' }) });
  assert.ok(!ok.isError, ok.text);
  assert.equal(getTask(c.db, 'SC-1').status, 'waiting');
});
