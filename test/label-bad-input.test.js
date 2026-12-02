import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { sshLabelComplete } from '../src/agents/hermes/labels.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { createLabeller, isOutage, labelPrompt } from '../src/labeller.js';
import { openDb } from '../src/db.js';

// A step whose tool output held a NUL byte (binary output) went to the label bridge,
// which hands the prompt to Hermes as a command-line argument. Python refuses a NUL in argv
// ("ValueError: embedded null byte") before Hermes starts, the bridge exited 1 with no answer,
// and the labeller read that as a model outage: every step label paused for 15 minutes,
// and the same item failed again after the pause. One bad item is not an outage.

// A stand-in for the host's bridge: argv can't carry NUL or an unpaired surrogate (the bridge
// as it was died on them with exit 1 and no JSON); `refuses` makes it answer the way the fixed
// bridge does for a request it can't run.
function fakeBridge({ down = false, refuses = () => false } = {}) {
  const seen = [];
  const spawnImpl = () => {
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.stderr = new PassThrough();
    p.stdin = new PassThrough();
    let input = '';
    p.stdin.on('data', (d) => (input += d));
    p.stdin.on('finish', () => {
      const req = JSON.parse(input);
      seen.push(req.user);
      setImmediate(() => {
        let code = 0;
        if (down) p.stdout.end(JSON.stringify({ content: '', failed: true, error: 'rate-limited' }));
        else if (refuses(req.user)) {
          code = 2;
          p.stdout.end(JSON.stringify({ content: '', failed: true, bad_request: true, error: 'request too large for a label job' }));
        } else if (req.user.includes('\u0000') || req.user.toWellFormed() !== req.user) {
          code = 1;
          p.stderr.end('ValueError: embedded null byte\n');
          p.stdout.end();
        } else {
          const n = (req.user.match(/^\[\d+\] /gm) || []).length;
          p.stdout.end(JSON.stringify({ content: JSON.stringify({ steps: Array.from({ length: n }, (_, i) => ({ from: i, to: i, label: `Did step ${i}` })) }), failed: false }));
        }
        if (!p.stderr.writableEnded) p.stderr.end();
        setImmediate(() => p.emit('close', code));
      });
    });
    p.kill = () => {};
    return p;
  };
  return { spawnImpl, seen };
}

function run(outputs) {
  const msgs = [{ role: 'user', content: 'Check the server' }];
  outputs.forEach((out, i) => {
    msgs.push({ role: 'assistant', content: '', tool_calls: JSON.stringify([{ id: `c${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command: `cat file${i}` }) } }]) });
    msgs.push({ role: 'tool', tool_call_id: `c${i}`, content: out });
  });
  return msgs;
}

function setup(bridge) {
  const errors = [];
  const logs = [];
  const log = { log: (m) => logs.push(m), error: (m) => errors.push(m) };
  const db = openDb(':memory:');
  const adapter = createHermes({ url: 'http://h', key: 'k', fetchImpl: async () => { throw new Error('API must not be called'); }, labelComplete: sshLabelComplete({ host: 'h', key: '/k', spawnImpl: bridge.spawnImpl }) });
  const done = [];
  const labeller = createLabeller({ db, adapter, log, backoffMs: 60_000, onLabelled: (s) => done.push(s) });
  return { labeller, errors, logs, done };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) return false;
    await wait(5);
  }
  return true;
}

test('the label prompt never carries a NUL, other control characters or an unpaired surrogate', () => {
  const prompt = labelPrompt([
    { id: 'c0', tool: 'terminal', args: { command: 'cat a.bin' }, result: 'PK\u0003\u0004\u0000\u0000binary\u0000junk\u001b[0m', note: 'read\u0000it' },
    { id: 'c1', tool: 'terminal', args: { command: 'x\u0000y' }, result: 'half an emoji \uD83D' + ' then a real one 😀' },
  ], 'Task\u0000title');
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(prompt, /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
  assert.equal(prompt.toWellFormed(), prompt);
  assert.match(prompt, /binary/);
  assert.match(prompt, /😀/);
  assert.match(prompt, /\n\[1\] /); // the prompt's own line breaks stay
});

test('a step with a NUL byte in its output is labelled, and labels never pause', async () => {
  const bridge = fakeBridge();
  const { labeller, errors, logs, done } = setup(bridge);
  labeller.request('s-nul', 'Task', {}, async () => run(['ok', 'PK\u0003\u0004\u0000\u0000binary\u0000', 'ok']));
  labeller.request('s-next', 'Task', {}, async () => run(['ok']));
  assert.ok(await until(() => done.length === 2), `both sessions labelled; logs: ${logs.join(' | ')}; errors: ${errors.join(' | ')}`);
  assert.deepEqual(labeller.stored('s-nul').map((r) => r.label), ['Did step 0', 'Did step 1', 'Did step 2']);
  assert.equal(labeller.paused(), false);
  assert.equal(logs.filter((l) => /paused/.test(l)).length, 0);
  assert.deepEqual(errors, []);
  assert.ok(bridge.seen.every((u) => !u.includes('\u0000')));
});

test('a request the bridge refuses fails only that item: no outage, the next item is labelled', async () => {
  const { spawnImpl } = fakeBridge({ refuses: (u) => u.includes('HUGE') });
  const complete = sshLabelComplete({ host: 'h', key: '/k', spawnImpl });
  await assert.rejects(complete('S', 'HUGE'), (e) => !isOutage(e) && e.badRequest === true && /too large/.test(e.message));

  const bridge = fakeBridge({ refuses: (u) => u.includes('HUGE') });
  const { labeller, errors, logs, done } = setup(bridge);
  labeller.request('s-bad', 'Task', {}, async () => run(['HUGE']));
  labeller.request('s-next', 'Task', {}, async () => run(['ok', 'ok']));
  assert.ok(await until(() => done.includes('s-next')), `next session labelled; logs: ${logs.join(' | ')}`);
  assert.equal(labeller.paused(), false);
  assert.equal(logs.filter((l) => /paused/.test(l)).length, 0);
  assert.equal(labeller.stored('s-bad').length, 0);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /labelling s-bad failed: .*too large/);
  // Not tried again straight away (the usual wait after a real failure).
  assert.equal(labeller.request('s-bad', 'Task', {}, async () => run(['HUGE'])), false);
});

test('a real model outage still pauses the whole queue (as before)', async () => {
  const bridge = fakeBridge({ down: true });
  const { labeller, logs, done } = setup(bridge);
  labeller.request('s1', 'Task', {}, async () => run(['ok']));
  labeller.request('s2', 'Task', {}, async () => run(['ok']));
  assert.ok(await until(() => labeller.paused()));
  await wait(30);
  assert.equal(bridge.seen.length, 1); // the queue waits; s2 is not tried during the outage
  assert.equal(done.length, 0);
  assert.equal(logs.filter((l) => /^step labels paused: label model unavailable: rate-limited/.test(l)).length, 1);
});
