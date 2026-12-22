import test from 'node:test';
import assert from 'node:assert/strict';
import { createHermes } from '../src/agents/hermes/client.js';
import { APP_AUTHOR } from '../src/agents/shared.js';

// Step labels quote every task's work: they go to Hermes as the app's own words, so its memory never
// files them under a person or pools everyone's words under one shared "user".

const quietLog = { log() {}, error() {} };

function fakeHermes({ sessionChat = true } = {}) {
  const seen = [];
  const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    seen.push({ method, path, body, headers: opts.headers || {} });
    if (method === 'POST' && path === '/api/sessions') return json(200, { session: { id: body.id } });
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/chat$/.test(path)) {
      if (!sessionChat) return json(404, { error: 'Not Found' });
      return json(200, { object: 'hermes.session.chat.completion', status: 'completed', message: { role: 'assistant', content: '{"steps":[]}' }, usage: { total_tokens: 50 } });
    }
    if (method === 'POST' && path === '/v1/chat/completions') return json(200, { choices: [{ message: { content: '{"steps":[]}' }, finish_reason: 'stop' }], usage: { total_tokens: 50 } });
    if (method === 'DELETE') return json(200, {});
    return json(404, { error: 'not found' });
  };
  return { fetchImpl, seen };
}

test('a step label goes through session chat as the app\'s own words, and its session is removed after', async () => {
  const api = fakeHermes();
  const hermes = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: api.fetchImpl });
  assert.equal(await hermes.complete('Word the steps.', 'Task "Plan the stand": Priya said ...'), '{"steps":[]}');
  const chat = api.seen.find((c) => c.path.endsWith('/chat'));
  assert.ok(chat, 'session chat used');
  assert.deepEqual(chat.body.author, APP_AUTHOR);
  assert.equal(chat.body.system_message, 'Word the steps.');
  assert.equal(chat.body.message, 'Task "Plan the stand": Priya said ...');
  assert.equal(chat.body.model, 'claude-sonnet-5-6');
  assert.equal(chat.body.provider, 'anthropic');
  const sid = chat.path.split('/')[3];
  assert.match(sid, /^ttu-label-/);
  assert.equal(api.seen.filter((c) => c.path === '/v1/chat/completions').length, 0, 'no unattributed turn');
  for (let i = 0; i < 20 && !api.seen.some((c) => c.method === 'DELETE'); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(api.seen.some((c) => c.method === 'DELETE' && c.path === `/api/sessions/${sid}`), 'label session deleted');
});

test('a Hermes without session chat gets the chat completions call as before', async () => {
  const api = fakeHermes({ sessionChat: false });
  const hermes = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: api.fetchImpl });
  assert.equal(await hermes.complete('S', 'U'), '{"steps":[]}');
  const old = api.seen.find((c) => c.path === '/v1/chat/completions');
  assert.ok(old, 'fell back');
  assert.match(old.headers['X-Hermes-Session-Id'], /^ttu-label-/);
});
