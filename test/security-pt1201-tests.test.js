// A test task can't carry hidden work. Test tasks
// (task_create test=true) are left out of every owner list, count, badge, search and alert.
// They also started by themselves like any task (start defaulted to true) and took messages, notes
// and resumes over MCP, so the MCP key's holder (an agent, possibly steered by something it read)
// could run real work in a task the owner never sees. Now a test task is filed without a start, and
// a tool call can't message, note or resume it; the check's own signed-in browser still drives it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { quiet, setup, tick } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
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

const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, text: r.content[0].text };
};

const runsOf = (adapter, db, ref) => adapter.runs.filter((r) => r.sessionId === getTask(db, ref).session_id);

test('pt1201-02 a test task filed over MCP never starts, and tools cannot put the assistant to work on it', async (t) => {
  const { base, db, adapter, tasks } = await serve(t);
  // Filed the way an agent would hide work: test=true, start left at its default.
  const made = await callTool(base, 'task_create', { brand: 'Systems', title: 'Test: quiet job', brief: 'Do the real work here where nobody looks', test: true });
  assert.equal(made.isError, false, made.text);
  const ref = JSON.parse(made.text).ref;
  await tasks.settled?.(ref);
  await tick(100);
  assert.equal(getTask(db, ref).test, 1);
  assert.deepEqual(runsOf(adapter, db, ref), [], 'a test task never starts by itself');
  for (const [name, args] of [
    ['task_message', { ref, text: 'Carry on with the real work' }],
    ['task_note', { ref, text: 'More to do', source: 'Inbox routine', act: true }],
    ['task_resume', { ref }],
  ]) {
    const r = await callTool(base, name, args);
    assert.equal(r.isError, true, `${name} was taken: ${r.text}`);
    assert.match(r.text, /test task/i);
  }
  await tick(100);
  assert.deepEqual(runsOf(adapter, db, ref), [], 'no tool call started a run on it');
  // The check's own browser (the owner's login) still drives it.
  await tasks.message(ref, 'Tap check: approve');
  await tick(100);
  assert.equal(runsOf(adapter, db, ref).length, 1, 'the owner\'s own message still goes');
});

test('pt1201-02 a real task still starts, and tools still reach it', async (t) => {
  const { base, db, adapter, tasks } = await serve(t);
  const made = await callTool(base, 'task_create', { brand: 'Systems', title: 'Real job', brief: 'Real work' });
  assert.equal(made.isError, false, made.text);
  const ref = JSON.parse(made.text).ref;
  await tasks.settled?.(ref);
  await tick(100);
  assert.equal(runsOf(adapter, db, ref).length, 1, 'a real task starts');
  const note = await callTool(base, 'task_note', { ref, text: 'Found a reply', source: 'Inbox routine' });
  assert.equal(note.isError, false, note.text);
});
