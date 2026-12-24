import test from 'node:test';
import assert from 'node:assert/strict';
import { createHermes } from '../src/agents/hermes/client.js';
import { APP_AUTHOR } from '../src/agents/shared.js';
import { openDb } from '../src/db.js';
import { createLabeller, MAX_CALLS } from '../src/labeller.js';

// Step labels quote every task's work: they go to Hermes as the app's own words, so its memory never
// files them under a person or pools everyone's words under one shared "user".

const quietLog = { log() {}, error() {} };

// Sessions as Hermes keeps them: one session per title at a time (a second is refused with 400
// invalid_title), and a removal that takes a moment, so the next request can overtake it.
// failDeletes: how many removals are lost before one works. reply: what the label model answers.
function fakeHermes({ sessionChat = true, deleteMs = 30, failDeletes = 0, reply = () => '{"steps":[]}' } = {}) {
  const seen = [];
  const sessions = new Map(); // id -> title
  const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetchImpl = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    seen.push({ method, path, body, headers: opts.headers || {} });
    if (method === 'POST' && path === '/api/sessions') {
      const holder = body.title && [...sessions].find(([, title]) => title === body.title);
      if (holder) return json(400, { error: { message: `Title '${body.title}' is already in use by session ${holder[0]}`, code: 'invalid_title' } });
      sessions.set(body.id, body.title || null);
      return json(201, { session: { id: body.id } });
    }
    if (method === 'POST' && /^\/api\/sessions\/[^/]+\/chat$/.test(path)) {
      if (!sessionChat) return json(404, { error: 'Not Found' });
      return json(200, { object: 'hermes.session.chat.completion', status: 'completed', message: { role: 'assistant', content: reply(body.message) }, usage: { total_tokens: 50 } });
    }
    if (method === 'POST' && path === '/v1/chat/completions') return json(200, { choices: [{ message: { content: '{"steps":[]}' }, finish_reason: 'stop' }], usage: { total_tokens: 50 } });
    if (method === 'DELETE') {
      await new Promise((r) => setTimeout(r, deleteMs));
      if (failDeletes-- > 0) return json(503, { error: 'restarting' });
      const id = path.split('/')[3];
      return sessions.delete(id) ? json(200, { deleted: true }) : json(404, { error: 'not found' });
    }
    return json(404, { error: 'not found' });
  };
  return { fetchImpl, seen, sessions };
}

const until = async (done) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), 'in time');
};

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

test('label requests straight after one another all go through, each session with a name of its own', async () => {
  const api = fakeHermes();
  const hermes = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: api.fetchImpl });
  for (let i = 0; i < 3; i++) assert.equal(await hermes.complete('S', 'U'), '{"steps":[]}');
  const titles = api.seen.filter((c) => c.method === 'POST' && c.path === '/api/sessions').map((c) => c.body.title);
  // Named, or Hermes spends a model call of its own on naming the session.
  assert.ok(titles.every(Boolean), 'every session has a name');
  assert.equal(new Set(titles).size, 3);
  await until(() => api.sessions.size === 0);
});

test('a label session whose removal was lost blocks nothing and is removed after the next request', async () => {
  const api = fakeHermes({ deleteMs: 0, failDeletes: 1 });
  const hermes = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: api.fetchImpl });
  await hermes.complete('S', 'U');
  await until(() => api.seen.some((c) => c.method === 'DELETE'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(api.sessions.size, 1, 'left over');
  assert.equal(await hermes.complete('S', 'U'), '{"steps":[]}');
  await until(() => api.sessions.size === 0);
  // Gone is gone: later requests remove only their own.
  const before = api.seen.filter((c) => c.method === 'DELETE').length;
  await hermes.complete('S', 'U');
  await until(() => api.sessions.size === 0);
  assert.equal(api.seen.filter((c) => c.method === 'DELETE').length, before + 1);
});

test('a long turn gets every step worded, with no error logged', async () => {
  const api = fakeHermes({ reply: (message) => JSON.stringify({ steps: [...message.matchAll(/^\[(\d+)\]/gm)].map((m) => ({ from: Number(m[1]), to: Number(m[1]), label: `Read page ${m[1]}` })) }) });
  const errors = [];
  const log = { log() {}, error: (m) => errors.push(m) };
  const hermes = createHermes({ url: 'http://h', key: 'k', log, fetchImpl: api.fetchImpl });
  const count = MAX_CALLS * 2 + 10;
  const messages = [{ role: 'user', content: 'Go', timestamp: 1 }];
  for (let i = 0; i < count; i++) {
    messages.push({ role: 'assistant', content: '', timestamp: i + 2, tool_calls: [{ id: `c${i}`, function: { name: 'web_extract', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: 'ok', timestamp: i + 2 });
  }
  const db = openDb(':memory:');
  const labeller = createLabeller({ db, adapter: { complete: hermes.complete, messages: async () => messages }, log });
  labeller.request('s1', 'Compare the pages');
  await until(() => !labeller.isQueued('s1'));
  assert.deepEqual(errors, []);
  assert.equal(labeller.stored('s1').length, count);
});
