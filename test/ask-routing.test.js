import { test } from 'node:test';
import assert from 'node:assert/strict';
import { intakeInstructions, createAsk } from '../src/ask.js';
import { setup, quiet, until } from './helpers.js';

test('intake is tasks only: a new task or the existing one, discussions included, with or without files', () => {
  for (const files of [false, true]) {
    const prompt = intakeInstructions('https://app.test', { files });
    assert.match(prompt, /discussion, conversation, brainstorming or planning/);
    assert.match(prompt, /even when no implementation is requested/);
    assert.match(prompt, /do not settle open decisions or start implementing/);
    assert.match(prompt, /tasks only/);
    assert.match(prompt, /Never answer it here, however quick the question/);
    assert.match(prompt, files ? /always becomes a new task/ : /An existing task: [\s\S]*task_message[\s\S]*reopens it if it was finished/);
    assert.match(prompt, files ? /start=false/ : /start=true/);
  }
});

test('the actual intake run receives discussion routing and preserves the complete request', async (t) => {
  const c = setup();
  const ask = createAsk({ ...c, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => { ask.stop(); c.tasks.stop(); });
  const text = `Can we talk through the product direction?
Start with a discussion, not implementation.`;
  const id = ask.start(text);
  await until(() => c.adapter.runs.length === 1);
  const run = c.adapter.runs[0];
  assert.equal(run.input, text);
  // Complete the fake run even if the contract assertion fails.
  c.adapter.status[run.id] = { status: 'completed', output: 'Recorded' };
  assert.match(run.instructions, /discussion, conversation, brainstorming or planning/);
  await until(() => ask.get(id).status === 'done');
});
