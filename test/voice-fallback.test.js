import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createVoice } from '../src/voice.js';
import { getTask } from '../src/db.js';
import { TOKEN_SCHEMA } from '../src/tokens.js';
import { quiet, setup } from './helpers.js';

test('voice fallback usage retains model buckets; only models reached with an API key are charged, each at its own price', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  ctx.db.exec(TOKEN_SCHEMA);
  const voice = createVoice({ ...ctx, token: 'test-voice', url: 'http://127.0.0.1:9', log: quiet });
  t.after(() => voice.stop());
  const app = createApp({ ...ctx, voice, log: quiet });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await ctx.tasks.create({ brand: 'SC', project: 'Voice', title: 'TEST mixed voice usage', brief: 'test', start: false });
  const task = getTask(ctx.db, 'SC-1');
  const id = voice.start(task.id);
  for (const [model, rate] of [['claude-test', 2], ['codex-test', 10]]) {
    ctx.db.prepare('INSERT INTO model_prices (model, input, output, cache_read, cache_write, updated_at) VALUES (?, ?, ?, ?, ?, 0)').run(model, rate, rate, rate, rate);
  }
  const models = { 'claude-test': { input: 100, output: 20, cache_read: 10, cache_write: 0, api: true }, 'codex-test': { input: 200, output: 30, cache_read: 40, cache_write: 0 } };
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/voice/calls/${id}/usage`, { method: 'POST', headers: { authorization: 'Bearer test-voice', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'codex-test', turns: 2, input: 300, output: 50, cache_read: 50, cache_write: 0, models }) });
  assert.equal(response.status, 200);
  const row = ctx.db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
  assert.deepEqual(JSON.parse(row.usage).models, models);
  // Claude through an API key is paid per token; the Codex fallback went through a login: no charge.
  const u = voice.usageOf(row);
  assert.equal(u.voice.cost, 130 * 2 / 1e6);
  assert.equal(u.voice.on_plan, false);
  // A call whose models were all reached with a login costs nothing for the model.
  const login = { ...row, usage: JSON.stringify({ model: 'claude-test', turns: 1, input: 100, output: 20, cache_read: 10, cache_write: 0, models: { 'claude-test': { input: 100, output: 20, cache_read: 10, cache_write: 0 } } }) };
  assert.equal(voice.usageOf(login).voice.cost, 0);
  assert.equal(voice.usageOf(login).voice.on_plan, true);
});
