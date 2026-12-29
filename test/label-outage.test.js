import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createLabeller } from '../src/labeller.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createOutage } from '../src/agents/shared.js';

// When the label model is rate-limited, Hermes still answers the label call with a 200:
// the "reply" is its own failure line and no model tokens were used. The
// labeller once read that as a model reply it couldn't parse, halved the batch (14 -> 7 -> 5),
// logged an error for every try and then a failure for each session. A provider failure or a
// timeout is an outage, not bad output: labelling pauses once for the whole queue, quietly.

const RATE_LIMITED = '⚠️ Provider authentication failed: Anthropic credentials are rate-limited for claude-sonnet-5-5; other Claude models remain available (see `hermes auth list`).';

function run(n) {
  const msgs = [{ role: 'user', content: 'Build the range' }];
  for (let i = 0; i < n; i++) {
    msgs.push({ role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: `c${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command: `echo ${i}` }) } }]) });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: `ok ${i}` });
  }
  return msgs;
}

const callsIn = (prompt) => (prompt.match(/^\[\d+\] /gm) || []).length;
const goodReply = (n) => JSON.stringify({ steps: Array.from({ length: n }, (_, i) => ({ from: i, to: i, label: `Did step ${i}` })) });

// The Hermes API as it answers when the label model is rate-limited: chat completions say "rate-limited" with zero usage
// while `down` is true, then real replies; sessions' messages come back normally.
function fakeHermesApi({ calls }) {
  const state = { down: true, completions: [] };
  const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  state.fetch = async (url, opts) => {
    // The label call: Hermes' session chat (the app's own words), the same answers as chat completions.
    if (/\/api\/sessions\/[^/]+\/chat$/.test(url)) {
      const n = callsIn(JSON.parse(opts.body).message);
      state.completions.push(n);
      if (state.down) return json({ status: 'completed', message: { role: 'assistant', content: RATE_LIMITED }, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
      return json({ status: 'completed', message: { role: 'assistant', content: goodReply(n) }, usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 } });
    }
    if (url.endsWith('/v1/chat/completions')) {
      const body = JSON.parse(opts.body);
      const n = callsIn(body.messages[1].content);
      state.completions.push(n);
      if (state.down) {
        return json({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: RATE_LIMITED }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
      }
      return json({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: goodReply(n) }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 120, total_tokens: 1020 } });
    }
    if (opts?.method === 'DELETE') return json({});
    if (url.includes('/messages')) return json({ data: run(calls) });
    return json({});
  };
  return state;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const collect = () => {
  const errors = [];
  const logs = [];
  return { errors, logs, log: { log: (m) => logs.push(m), error: (m) => errors.push(m) } };
};

test('a rate-limited label model pauses labelling quietly instead of shrinking the batch', async () => {
  const api = fakeHermesApi({ calls: 14 });
  const { errors, logs, log } = collect();
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetch, log });
  const db = openDb(':memory:');
  const done = [];
  const labeller = createLabeller({ db, adapter, log, backoffMs: 30, onLabelled: (sid) => done.push(sid) });

  assert.equal(labeller.request('sess_a', 'Task "One"', {}), true);
  labeller.request('sess_b', 'Task "Two"', {});
  await wait(10);
  // One call for the whole queue, at the full batch size: no halving, no second session tried.
  assert.deepEqual(api.completions, [14]);
  assert.deepEqual(errors, [], 'a short outage logs no error');
  assert.equal(logs.filter((m) => /paused/.test(m)).length, 1, 'one line when it starts');
  // While paused, a page asking for labels is told none are coming yet (it stops polling),
  // and the session is kept for when the model is back.
  assert.equal(labeller.request('sess_c', 'Task "Three"', {}), false);
  assert.equal(labeller.request('sess_a', 'Task "One"', {}), false);

  await wait(45); // the second try, still rate-limited: one more call, still quiet
  assert.deepEqual(api.completions, [14, 14]);
  assert.deepEqual(errors, []);

  api.down = false;
  for (let i = 0; i < 100 && done.length < 3; i++) await wait(10);
  assert.deepEqual(done.sort(), ['sess_a', 'sess_b', 'sess_c']);
  for (const sid of ['sess_a', 'sess_b', 'sess_c']) assert.equal(labeller.stored(sid).length, 14);
  assert.deepEqual(errors, []);
  assert.equal(logs.filter((m) => /resumed/.test(m)).length, 1, 'one line when it recovers');
  assert.equal(labeller.paused(), false);
});

test('an outage that outlasts the grace period is logged as one error, however many tries', async () => {
  const api = fakeHermesApi({ calls: 6 });
  const { errors, logs, log } = collect();
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl: api.fetch, log });
  const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: 10, retryMs: 40 });
  labeller.request('sess_a', 'Task "One"', {});
  await wait(200);
  assert.ok(api.completions.length >= 4, `kept trying (${api.completions.length} tries)`);
  assert.ok(api.completions.every((n) => n === 6), 'never shrank the batch');
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^step labels paused for \d+s: .*rate-limited for claude-sonnet-5-5/);
  api.down = false;
  for (let i = 0; i < 50 && labeller.stored('sess_a').length < 6; i++) await wait(10);
  assert.equal(labeller.stored('sess_a').length, 6);
  assert.equal(errors.length, 1);
  assert.equal(logs.filter((m) => /resumed/.test(m)).length, 1);
});

test('a label call that times out or finds Hermes at capacity pauses the queue the same way, without a failure per session', async () => {
  for (const failure of [
    () => Object.assign(new Error('Hermes POST /v1/chat/completions failed: The operation was aborted due to timeout'), { name: 'TimeoutError', unreachable: true }),
    // Hermes at its cap of concurrent runs, as it answers a live probe.
    () => Object.assign(new Error('Hermes POST /v1/chat/completions -> 429: {"error": {"message": "Too many concurrent runs (max 10)", "type": "rate_limit_error"}}'), { status: 429 }),
  ]) {
    const { errors, logs, log } = collect();
    let tries = 0;
    const adapter = {
      messages: async () => run(3),
      complete: async (system, prompt) => {
        tries++;
        if (tries <= 2) throw failure();
        return goodReply(callsIn(prompt));
      },
    };
    const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: 15 });
    labeller.request('sess_a', 'Task "One"', {});
    labeller.request('sess_b', 'Task "Two"', {});
    for (let i = 0; i < 100 && labeller.stored('sess_b').length < 3; i++) await wait(10);
    assert.equal(labeller.stored('sess_a').length, 3);
    assert.equal(labeller.stored('sess_b').length, 3);
    assert.deepEqual(errors, []);
    assert.equal(logs.filter((m) => /paused/.test(m)).length, 1);
  }
});

test('the Hermes client reports a provider failure reply as an error, not as the model\'s words', async () => {
  // Hermes' session chat answers (the label call), as it words a reply, a failed turn and a session.
  const reply = (choice, usage) => async (url, opts) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(opts?.method === 'DELETE' ? {} : url.endsWith('/api/sessions') ? { session: { id: JSON.parse(opts.body).id } } : choice.finish_reason === 'error' ? { status: 'failed', error: 'API call failed after 3 retries', message: { role: 'assistant', content: choice.message.content }, usage } : { status: 'completed', message: { role: 'assistant', content: choice.message.content }, usage }),
  });
  const quietLog = { log() {}, error() {} };
  const failing = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: reply({ message: { content: RATE_LIMITED }, finish_reason: 'stop' }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }) });
  await assert.rejects(failing.complete('s', 'u'), (e) => e.modelUnavailable === true && /rate-limited for claude-sonnet-5-5/.test(e.message));
  const errored = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: reply({ message: { content: 'Sorry, something went wrong.' }, finish_reason: 'error' }, { total_tokens: 40 }) });
  await assert.rejects(errored.complete('s', 'u'), (e) => e.modelUnavailable === true && /API call failed after 3 retries/.test(e.message));
  const fine = createHermes({ url: 'http://h', key: 'k', log: quietLog, fetchImpl: reply({ message: { content: '{"steps":[]}' }, finish_reason: 'stop' }, { total_tokens: 80 }) });
  assert.equal(await fine.complete('s', 'u'), '{"steps":[]}');
});

// The agent's own outage has its entry already (createOutage), so the labels add none, however long it
// lasts. What they can't get while the agent answers everything else has no other entry, so it gets this one.
const DRAINING = () => Object.assign(new Error('label model unavailable: Error: Gateway draining: not_ready'), { modelUnavailable: true });
const until = async (ok, ms = 5000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await wait(5);
  assert.ok(ok());
};

test('an outage of the agent that begins with the gateway draining is one error, its own, and none from the labels', async () => {
  const { errors, logs, log } = collect();
  let down = false;
  let reads = 0;
  const fetchImpl = async () => {
    reads++;
    return down ? { ok: false, status: 502, text: async () => '' } : { ok: true, status: 200, text: async () => JSON.stringify({ data: run(3) }) };
  };
  const labelComplete = async (system, prompt) => {
    if (logs.some((m) => /reachable again/.test(m))) return goodReply(callsIn(prompt));
    down = true;
    throw DRAINING();
  };
  const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl, log, labelComplete, outageGraceMs: 0 });
  const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: 10, retryMs: 40 });
  labeller.request('sess_a', 'Task "One"', {});
  await wait(250); // six times retryMs
  assert.ok(reads >= 4, `kept trying (${reads} reads)`);
  assert.equal(errors.length, 1, errors.join('\n'));
  assert.match(errors[0], /^Hermes unreachable for /);
  down = false;
  await until(() => labeller.stored('sess_a').length === 3);
  assert.equal(errors.length, 1);
  assert.equal(logs.filter((m) => /^step labels resumed/.test(m)).length, 1);
});

test('the gateway that words the labels being down is no second error when the session itself can still be read elsewhere', async () => {
  const { errors, log } = collect();
  const outage = createOutage({ name: 'Hermes', log, graceMs: 0 });
  let tries = 0;
  const adapter = { outage, messages: async () => run(3), complete: async () => { tries++; throw DRAINING(); } };
  outage.down(new Error('Hermes GET /api/jobs -> 502: '));
  const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: 10, retryMs: 40 });
  labeller.request('sess_a', 'Task "One"', {});
  await until(() => tries >= 5);
  assert.deepEqual(errors.filter((m) => /step labels/.test(m)), []);
  // The agent is back and the label model still refuses: that is the labels' own fault to report, once.
  outage.up();
  await until(() => errors.some((m) => /^step labels paused for/.test(m)));
  await wait(150);
  assert.equal(errors.filter((m) => /step labels/.test(m)).length, 1);
});

test('time spent on the agent\'s outage never counts towards the labels\' own error', async (t) => {
  const MIN = 60_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 11, 29, 2) });
  const { errors, log } = collect();
  const outage = createOutage({ name: 'Hermes', log });
  const refusing = () => Object.assign(new Error('label model unavailable: rate-limited'), { modelUnavailable: true });
  const adapter = { outage, messages: async () => run(3), complete: async () => { throw refusing(); } };
  const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: MIN, retryMs: 15 * MIN });
  const pass = async (minutes) => {
    for (let i = 0; i < minutes; i++) {
      t.mock.timers.tick(MIN);
      if (outage.state().down) outage.down(new Error('Hermes GET /api/jobs -> 502: '));
      for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
    }
  };
  const said = () => errors.filter((m) => /step labels/.test(m)).length;
  labeller.request('sess_a', 'Task "One"', {});
  await pass(3); // refused for 3 minutes, then the agent goes away for 40
  outage.down(new Error('Hermes GET /api/jobs -> 502: '));
  await pass(40);
  assert.equal(said(), 0);
  outage.up();
  await pass(10);
  assert.equal(said(), 0, 'back 10 minutes: under 15 of its own');
  await pass(40);
  assert.equal(said(), 1);
});

test('a label call that keeps failing while the rest of the agent answers still gets its one error', async () => {
  for (const fail of [
    () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); },
    () => ({ ok: false, status: 502, text: async () => 'bad gateway' }),
  ]) {
    const { errors, log } = collect();
    let tries = 0;
    const api = fakeHermesApi({ calls: 3 });
    const fetchImpl = async (url, opts) => {
      if (!/\/chat$/.test(url)) return api.fetch(url, opts);
      tries++;
      return fail();
    };
    const adapter = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl, log });
    const labeller = createLabeller({ db: openDb(':memory:'), adapter, log, backoffMs: 10, retryMs: 40 });
    labeller.request('sess_a', 'Task "One"', {});
    await until(() => errors.length > 0);
    const at = tries;
    await until(() => tries >= at + 2);
    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^step labels paused for \d+s: /);
  }
});
