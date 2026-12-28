// The Claude Code adapter (src/agents/claude-code/) against a stand-in of the Claude Agent SDK:
// the contract, what each run is given (its rules, the workspace's tools with the run's own key,
// the working folder, what it may do), its events, Send now, Stop, the stored conversation read
// back as chat messages, and a task run end to end through the app's task service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, AGENT_CONNECTIONS, createAgent, limitedByRules } from '../src/agents/index.js';
import { CLAUDE_CODE_CONNECTION, createClaudeCodeAgent, defaultFolder } from '../src/agents/claude-code/index.js';
import { agentEnv, claudeSessionId, toChat, toContent } from '../src/agents/claude-code/client.js';
import { defineAgent } from '../src/agents/contract.js';
import { importSeed, openDb, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { seed, quiet, settling, until, tick, WAIT } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cc-'));

// A stand-in for the SDK: query() reads the run's input, answers with the events Claude Code
// streams, and stores the conversation the way getSessionMessages gives it back. turn(ctx) decides
// what each turn does: { say, tools: [[name, input, result]], wait } (wait: a promise held after the
// first tool, for Send now and Stop).
function fakeSdk(turn = () => ({ say: 'Done.' })) {
  const sessions = new Map(); // uuid -> { title, entries, created }
  const calls = [];
  let n = 0;
  const at = () => new Date(Date.now() + n++).toISOString();
  const sdk = {
    sessions,
    calls,
    query({ prompt, options }) {
      const call = { prompt, options, interrupted: false };
      calls.push(call);
      const uuid = options.resume || options.sessionId;
      if (typeof prompt === 'string') {
        // a one-off (labels, the connection test)
        return (async function* () {
          const t = turn({ oneOff: true, prompt, options });
          if (t.fail) {
            yield { type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] }, parent_tool_use_id: null };
            yield { type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' };
            return;
          }
          yield { type: 'result', subtype: 'success', is_error: false, result: t.say ?? 'OK' };
        })();
      }
      if (options.resume && !sessions.has(uuid)) throw new Error(`No conversation found with session ID: ${uuid}`);
      if (options.sessionId && sessions.has(uuid)) throw new Error(`Session ID ${uuid} is already in use`);
      if (!sessions.has(uuid)) sessions.set(uuid, { title: options.title || '', entries: [], created: Date.now() });
      const s = sessions.get(uuid);
      const it = prompt[Symbol.asyncIterator]();
      const add = (e) => s.entries.push({ ...e, uuid: e.uuid || crypto.randomUUID(), session_id: uuid, parent_tool_use_id: null, timestamp: at() });
      const gen = (async function* () {
        yield { type: 'system', subtype: 'init', session_id: uuid };
        for (;;) {
          const next = await it.next();
          if (next.done) return;
          const um = next.value;
          add({ type: 'user', uuid: um.uuid, message: um.message });
          const t = turn({ input: um.message.content, options, call, uuid });
          const consumed = [um.uuid];
          let i = 0;
          for (const [name, input, result] of t.tools || []) {
            const id = `toolu_${i++}`;
            const rid = `msg_${crypto.randomUUID()}`;
            yield { type: 'stream_event', event: { type: 'message_start', message: { id: rid } }, parent_tool_use_id: null };
            add({ type: 'assistant', message: { id: rid, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
            yield { type: 'assistant', message: { id: rid, content: [{ type: 'tool_use', id, name, input }] }, parent_tool_use_id: null, user_message_uuids: consumed };
            if (t.wait && i === 1) await t.wait;
            if (call.interrupted) return;
            add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result ?? 'ok' }] } });
            yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result ?? 'ok' }] }, parent_tool_use_id: null };
            // Words sent with Send now are read after the step.
            for (;;) {
              const more = await Promise.race([it.next(), new Promise((r) => setImmediate(() => r(null)))]);
              if (!more || more.done) break;
              add({ type: 'user', uuid: more.value.uuid, message: more.value.message });
              consumed.push(more.value.uuid);
            }
          }
          const rid = `msg_${crypto.randomUUID()}`;
          yield { type: 'stream_event', event: { type: 'message_start', message: { id: rid } }, parent_tool_use_id: null };
          for (const part of String(t.say ?? '').match(/.{1,5}/gs) || []) yield { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: part } }, parent_tool_use_id: null };
          add({ type: 'assistant', message: { id: rid, role: 'assistant', content: [{ type: 'text', text: t.say }] } });
          yield { type: 'assistant', message: { id: rid, content: [{ type: 'text', text: t.say }] }, parent_tool_use_id: null, user_message_uuids: consumed };
          yield { type: 'result', subtype: t.error ? 'error_during_execution' : 'success', is_error: !!t.error, result: t.say, errors: t.error ? [t.error] : undefined, user_message_uuids: consumed, queued_turn_count: 0 };
        }
      })();
      gen.interrupt = async () => {
        call.interrupted = true;
      };
      return gen;
    },
    async getSessionMessages(uuid) {
      return structuredClone(sessions.get(uuid)?.entries || []);
    },
    async getSessionInfo(uuid) {
      const s = sessions.get(uuid);
      return s ? { sessionId: uuid, summary: s.title, customTitle: s.title, createdAt: s.created, lastModified: Date.now() } : undefined;
    },
    async renameSession(uuid, title) {
      if (!sessions.has(uuid)) throw new Error('Session not found');
      sessions.get(uuid).title = title;
    },
    async deleteSession(uuid) {
      if (!sessions.delete(uuid)) throw new Error('Session not found');
    },
  };
  return sdk;
}

const MCP = () => ({ url: 'http://127.0.0.1:3999/mcp', token: 'account-key' });
const make = (sdk, o = {}) => defineAgent(createClaudeCodeAgent({ env: {}, connection: { url: o.folder || tmp(), mode: o.mode }, mcp: MCP, sdk, spawnImpl: null, log: quiet, busyBaseMs: 5, busyTickMs: 5, stopGraceMs: 50, steerGraceMs: 50, ...o.opts }));
const collect = async (a, run, after = -1) => {
  const evs = [];
  await a.streamRun(run, (e) => evs.push(e), null, after);
  return evs;
};

test('the Claude Code adapter keeps to the contract, is listed, and offers what the SDK supports', () => {
  const a = make(fakeSdk());
  assert.equal(a.id, 'claude-code');
  assert.equal(a.name, 'Claude Code');
  assert.deepEqual([...a.capabilities].sort(), ['labels', 'remove', 'rename', 'sessionInfo', 'steer']);
  assert.equal(ADAPTERS['claude-code'], createClaudeCodeAgent);
  assert.equal(AGENT_CONNECTIONS['claude-code'], CLAUDE_CODE_CONNECTION);
  // A member run carries its own key, so its limits don't rest on the agent following its rules.
  assert.equal(CLAUDE_CODE_CONNECTION.runCredential, true);
  assert.equal(limitedByRules('claude-code'), false);
  assert.equal(CLAUDE_CODE_CONNECTION.joinsItself, true);
  assert.equal(CLAUDE_CODE_CONNECTION.local, true);
  // Nothing required (blank: the folder beside the database, this machine's sign-in), and no env
  // names, so a new install is never connected before the owner says so.
  assert.equal(CLAUDE_CODE_CONNECTION.fields.some((f) => f.required), false);
  assert.equal(CLAUDE_CODE_CONNECTION.env, undefined);
  assert.equal(CLAUDE_CODE_CONNECTION.fields.find((f) => f.name === 'key').secret, true);
  // AGENT=claude-code picks it; CLAUDE_CODE_LABEL_MODEL=off leaves step wording to the app.
  assert.equal(createAgent({ AGENT: 'claude-code' }, { sdk: fakeSdk() }).id, 'claude-code');
  assert.equal(createAgent({ AGENT: 'claude-code', CLAUDE_CODE_LABEL_MODEL: 'off' }, { sdk: fakeSdk() }).can('labels'), false);
});

test("a task's conversation is the Claude Code session with the task id's own uuid; other ids get a fixed uuid", () => {
  const u = '3f2b8c1e-9a7d-4e21-8b6f-0c5d4a3b2e1f';
  assert.equal(claudeSessionId(`ttu-task-${u}`), u);
  assert.equal(claudeSessionId(u.toUpperCase()), u);
  const ask = claudeSessionId('ttu-ask-42');
  assert.match(ask, UUID);
  assert.equal(claudeSessionId('ttu-ask-42'), ask);
  assert.notEqual(claudeSessionId('ttu-ask-43'), ask);
  assert.equal(defaultFolder({ DB_PATH: '/srv/app/data/techteamup.db' }), '/srv/app/data/claude-code');
});

test('before it is connected a run waits like an outage, saying where to connect it', async () => {
  const a = defineAgent(createClaudeCodeAgent({ env: {}, sdk: fakeSdk(), spawnImpl: null }));
  await assert.rejects(a.startRun({ input: 'x', sessionId: 'ttu-task-1' }), (e) => e.unreachable && e.notConnected && /Admin settings > Agents/.test(e.message));
  a.configure({ url: tmp() });
  assert.match(await a.startRun({ input: 'x', sessionId: 'ttu-task-1' }), /^cc-run-/);
});

test("each run gets its rules as system instructions, the workspace's tools with its key, its folder, and none of the app's secrets", async () => {
  const sdk = fakeSdk();
  const folder = tmp();
  const a = make(sdk, { folder });
  const sid = await a.createSession('Check prices', { id: 'ttu-task-3f2b8c1e-9a7d-4e21-8b6f-0c5d4a3b2e1f' });
  const prev = process.env.ENCRYPTION_KEY;
  process.env.ENCRYPTION_KEY = 'app-master-key';
  let run;
  try {
    run = await a.startRun({ input: 'Please check prices', sessionId: sid, instructions: 'RULES FOR THIS RUN' });
    await collect(a, run);
  } finally {
    if (prev === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = prev;
  }
  const o = sdk.calls[0].options;
  assert.equal(o.sessionId, '3f2b8c1e-9a7d-4e21-8b6f-0c5d4a3b2e1f');
  assert.equal(o.title, 'Check prices');
  assert.equal(o.resume, undefined);
  assert.deepEqual(o.systemPrompt, { type: 'preset', preset: 'claude_code', snapshot: false, append: 'RULES FOR THIS RUN' });
  assert.deepEqual(o.mcpServers, { techteamup: { type: 'http', url: 'http://127.0.0.1:3999/mcp', headers: { Authorization: 'Bearer account-key' } } });
  assert.deepEqual(o.allowedTools, ['mcp__techteamup', 'WebSearch', 'WebFetch']);
  assert.equal(o.cwd, folder);
  assert.equal(o.permissionMode, 'acceptEdits');
  assert.equal(o.permissionPrompts, 'none');
  assert.equal(o.env.ENCRYPTION_KEY, undefined);
  assert.equal(o.env.HOME, process.env.HOME);
  // The owner's words are the user message; the rules are not pasted into them.
  const first = sdk.sessions.get(o.sessionId).entries[0];
  assert.equal(first.message.content, 'Please check prices');
  // The next turn resumes the same session, with that run's own rules.
  const run2 = await a.startRun({ input: 'and delivery', sessionId: sid, instructions: 'NEXT RULES' });
  await collect(a, run2);
  assert.equal(sdk.calls[1].options.resume, '3f2b8c1e-9a7d-4e21-8b6f-0c5d4a3b2e1f');
  assert.equal(sdk.calls[1].options.sessionId, undefined);
  assert.equal(sdk.calls[1].options.systemPrompt.append, 'NEXT RULES');
});

test("a member run's own key is that run's bearer; full access and a sign-in token reach Claude Code", async () => {
  const sdk = fakeSdk();
  const a = make(sdk, { mode: 'full' });
  a.configure({ url: tmp(), key: 'sk-ant-oat01-subscription-token', mode: 'full' });
  const run = await a.startRun({ input: 'x', sessionId: 'ttu-task-m', instructions: 'r', scope: { token: 'run-key', person: { id: 2, name: 'Sam', role: 'member' } } });
  await collect(a, run);
  const o = sdk.calls[0].options;
  assert.equal(o.mcpServers.techteamup.headers.Authorization, 'Bearer run-key');
  assert.equal(o.permissionMode, 'bypassPermissions');
  assert.equal(o.allowDangerouslySkipPermissions, true);
  assert.equal(o.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-subscription-token');
  assert.equal(o.env.ANTHROPIC_API_KEY, undefined);
  const k = agentEnv('sk-ant-api03-key', { PATH: '/bin', MCP_TOKEN: 'app', SMTP_PASSWORD: 'p', ANTHROPIC_BASE_URL: 'https://x' });
  assert.deepEqual(k, { PATH: '/bin', ANTHROPIC_BASE_URL: 'https://x', ANTHROPIC_API_KEY: 'sk-ant-api03-key', CLAUDE_AGENT_SDK_CLIENT_APP: 'techteamup' });
});

test('run events: steps, streamed words, words between steps, the ending; numbered so a reconnect carries on', async () => {
  const sdk = fakeSdk(() => ({ tools: [['mcp__techteamup__task_update', { ref: 'T-1', status: 'review' }, '{"ok":true}'], ['Bash', { command: 'ls -la' }, 'a.txt']], say: 'All done here.' }));
  const a = make(sdk);
  const run = await a.startRun({ input: 'go', sessionId: 'ttu-task-e' });
  const evs = await collect(a, run);
  const names = evs.map((e) => e.event);
  assert.deepEqual(names.filter((x) => x !== 'message.delta'), ['tool.started', 'tool.completed', 'tool.started', 'tool.completed', 'run.completed']);
  assert.equal(evs.filter((e) => e.event === 'message.delta').map((e) => e.delta).join(''), 'All done here.');
  assert.deepEqual(evs.filter((e) => e.event === 'tool.started').map((e) => [e.tool, e.preview]), [['mcp__techteamup__task_update', '{"ref":"T-1","status":"review"}'], ['Bash', 'ls -la']]);
  assert.deepEqual(evs.map((e) => e.seq), evs.map((_, i) => i + 1));
  assert.ok(evs.every((e) => e.timestamp > 1e9 && e.timestamp < 1e10));
  assert.deepEqual(await a.getRun(run), { status: 'completed', output: 'All done here.' });
  // From after the third event: only what came later.
  assert.deepEqual((await collect(a, run, 3)).map((e) => e.seq), evs.slice(3).map((e) => e.seq));
  // A run this app no longer holds (it restarted since): unknown, and its events are gone (404).
  assert.deepEqual(await a.getRun('cc-run-nope'), { status: 'unknown' });
  await assert.rejects(a.streamRun('cc-run-nope', () => {}, null, -1), (e) => e.status === 404);
});

test('the conversation reads back as chat messages: calls with JSON arguments, results named after their call, times in seconds', async () => {
  const sdk = fakeSdk(() => ({ tools: [['Read', { file_path: '/w/prices.csv' }, 'a,b']], say: 'Prices read.' }));
  const a = make(sdk);
  const run = await a.startRun({ input: 'read prices', sessionId: 'ttu-task-msgs' });
  await collect(a, run);
  const m = await a.messages('ttu-task-msgs');
  assert.deepEqual(m.map((x) => x.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(m[0].content, 'read prices');
  assert.equal(m[1].tool_calls[0].function.name, 'Read');
  assert.deepEqual(JSON.parse(m[1].tool_calls[0].function.arguments), { file_path: '/w/prices.csv' });
  assert.equal(m[2].tool_call_id, m[1].tool_calls[0].id);
  assert.equal(m[2].tool_name, 'Read');
  assert.equal(m[2].content, 'a,b');
  assert.equal(m[3].content, 'Prices read.');
  assert.ok(m.every((x) => x.timestamp > 1e9 && x.timestamp < 1e10));
  assert.equal((await a.lastMessage('ttu-task-msgs')).content, 'Prices read.');
  // One model reply stored as several entries is one message again; meta rows are hidden.
  const t = '2026-12-03T10:00:00.000Z';
  const chat = toChat([
    { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: {} }] }, timestamp: t },
    { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'thinking', thinking: '...' }] }, timestamp: t },
    { type: 'assistant', uuid: 'a2', message: { id: 'm1', content: [{ type: 'text', text: 'Looking.' }] }, timestamp: t },
    { type: 'assistant', uuid: 'a3', message: { id: 'm1', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }] }, timestamp: t },
    { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'x' }], is_error: true }] }, timestamp: t },
    { type: 'user', uuid: 'u3', isMeta: true, message: { content: 'caveat' }, timestamp: t },
    { type: 'assistant', uuid: 'a4', parent_tool_use_id: 'c9', message: { id: 'm9', content: [{ type: 'text', text: 'helper' }] }, timestamp: t },
  ]);
  assert.deepEqual(chat, [
    { role: 'user', content: 'hi\n[image]', id: 'u1', timestamp: Date.parse(t) / 1000 },
    { role: 'assistant', content: 'Looking.', id: 'a1', timestamp: Date.parse(t) / 1000, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'c1', tool_name: 'Bash', content: 'x', is_error: true, timestamp: Date.parse(t) / 1000 },
    { role: 'user', content: 'caveat', id: 'u3', timestamp: Date.parse(t) / 1000, display_kind: 'hidden' },
  ]);
  // Pictures sent with a message go to Claude as image blocks.
  assert.deepEqual(toContent([{ type: 'text', text: 'see' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]), [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
});

test('the same idempotency key never starts two runs; a second start in a conversation waits for the first', async () => {
  let release;
  const held = new Promise((r) => (release = r));
  let turns = 0;
  const sdk = fakeSdk(() => (++turns === 1 ? { tools: [['Bash', { command: 'sleep' }]], wait: held, say: 'one' } : { say: 'two' }));
  const a = make(sdk);
  const r1 = await a.startRun({ input: 'a', sessionId: 'ttu-task-i', idempotencyKey: 'k1' });
  assert.equal(await a.startRun({ input: 'a', sessionId: 'ttu-task-i', idempotencyKey: 'k1' }), r1);
  const r2 = await a.startRun({ input: 'b', sessionId: 'ttu-task-i' });
  await tick(30);
  assert.equal(sdk.calls.length, 1, 'never two Claude Code processes in one session');
  assert.equal((await a.getRun(r2)).status, 'queued');
  release();
  await collect(a, r2);
  assert.equal((await a.getRun(r1)).status, 'completed');
  assert.deepEqual(await a.getRun(r2), { status: 'completed', output: 'two' });
});

test('Send now: words reach the going turn after its step and show in the conversation; refused once it ended', async () => {
  let release;
  const held = new Promise((r) => (release = r));
  const sdk = fakeSdk(() => ({ tools: [['Bash', { command: 'sleep 5' }, 'slept']], wait: held, say: 'Done, and Paris.' }));
  const a = make(sdk);
  const run = await a.startRun({ input: 'slow work', sessionId: 'ttu-task-s' });
  const p = collect(a, run);
  await until(() => sdk.calls.length === 1);
  await tick(20);
  assert.deepEqual(await a.steerRun(run, 'Also the capital of France'), { ok: true });
  release();
  const evs = await p;
  const end = evs.at(-1);
  assert.equal(end.event, 'run.completed');
  assert.equal(end.pending_steer, undefined);
  const m = await a.messages('ttu-task-s');
  assert.deepEqual(m.filter((x) => x.role === 'user').map((x) => x.content), ['slow work', 'Also the capital of France']);
  await assert.rejects(a.steerRun(run, 'late'), (e) => e.status === 409);
});

test('Stop interrupts a going run: cancelled, and the next turn in the conversation starts', async () => {
  const sdk = fakeSdk(() => ({ tools: [['Bash', { command: 'sleep 99' }]], wait: new Promise(() => {}), say: 'never' }));
  const a = make(sdk);
  const run = await a.startRun({ input: 'long', sessionId: 'ttu-task-x' });
  await until(() => sdk.calls.length === 1);
  await tick(20);
  await a.stopRun(run);
  assert.equal((await a.getRun(run)).status, 'cancelled');
  assert.equal((await collect(a, run)).at(-1).event, 'run.cancelled');
  await a.stopRun(run); // safe on an ended run
  await a.stopRun('cc-run-unknown');
});

test('a failed turn says why in words a person can act on', async () => {
  const sdk = fakeSdk(() => ({ say: '', error: 'Invalid API key · Please run /login' }));
  const a = make(sdk);
  const run = await a.startRun({ input: 'x', sessionId: 'ttu-task-f' });
  const evs = await collect(a, run);
  assert.equal(evs.at(-1).event, 'run.failed');
  const r = await a.getRun(run);
  assert.equal(r.status, 'failed');
  assert.match(r.error, /isn't signed in.*claude setup-token/);
});

test('more runs than CLAUDE_CODE_MAX_RUNS wait for a slot, the owner first', async () => {
  const holds = [];
  const sdk = fakeSdk(() => {
    let r;
    holds.push(new Promise((x) => (r = x)));
    holds.at(-1).release = r;
    const h = holds.at(-1);
    return { tools: [['Bash', { command: 'x' }]], wait: h, say: 'ok' };
  });
  const a = defineAgent(createClaudeCodeAgent({ env: { CLAUDE_CODE_MAX_RUNS: '1' }, connection: { url: tmp() }, mcp: MCP, sdk, spawnImpl: null, log: quiet, busyBaseMs: 5, busyMaxMs: 10, busyTickMs: 5 }));
  const r1 = await a.startRun({ input: '1', sessionId: 'ttu-task-g1' });
  let waited = false;
  const second = a.startRun({ input: '2', sessionId: 'ttu-task-g2', priority: 'owner', onWait: () => (waited = true) });
  await until(() => waited);
  await assert.rejects(a.complete('s', 'u'), (e) => e.status === 429 || e.busy);
  await until(() => holds.length === 1);
  holds[0].release();
  await collect(a, r1);
  const r2 = await second;
  await until(() => holds.length === 2);
  holds[1].release();
  assert.equal((await collect(a, r2)).at(-1).event, 'run.completed');
});

test('rename, remove and session info go through the SDK; step labels are a one-off with no tools or settings', async () => {
  const sdk = fakeSdk(({ oneOff }) => (oneOff ? { say: '["Read the prices"]' } : { say: 'hi' }));
  const a = make(sdk);
  const sid = await a.createSession('First title', { id: 'ttu-task-r' });
  // Renamed before its first run: the title it starts with.
  await a.renameSession(sid, 'T-9 Better title');
  const run = await a.startRun({ input: 'x', sessionId: sid });
  await collect(a, run);
  const uuid = claudeSessionId(sid);
  assert.equal(sdk.sessions.get(uuid).title, 'T-9 Better title');
  await a.renameSession(sid, 'T-9 Final');
  assert.equal(sdk.sessions.get(uuid).title, 'T-9 Final');
  const info = await a.session(sid);
  assert.equal(info.id, sid);
  assert.equal(info.title, 'T-9 Final');
  assert.ok(info.started_at > 1e9 && info.started_at < 1e10);
  assert.equal(await a.complete('Word the steps', '[calls]'), '["Read the prices"]');
  const o = sdk.calls.at(-1).options;
  assert.deepEqual([o.tools, o.settingSources, o.maxTurns, o.persistSession, o.model], [[], [], 1, false, 'haiku']);
  await a.deleteSession(sid);
  assert.equal(sdk.sessions.has(uuid), false);
  await a.deleteSession(sid); // already gone: fine
  await assert.rejects(a.session(sid), (e) => e.gone === true);
});

test('the connection test makes the folder and gets a real answer, or says how to sign in', async () => {
  const folder = path.join(tmp(), 'work', 'claude');
  const ok = await CLAUDE_CODE_CONNECTION.test({ url: folder }, { sdk: fakeSdk(), spawnImpl: null });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /answered, with this machine's Claude Code sign-in/);
  assert.ok(fs.statSync(folder).isDirectory());
  const no = await CLAUDE_CODE_CONNECTION.test({ url: folder, key: 'sk-ant-oat01-bad' }, { sdk: fakeSdk(() => ({ fail: true })), spawnImpl: null });
  assert.equal(no.ok, false);
  assert.match(no.message, /isn't signed in/);
  // A folder that can't be made (a file is in the way).
  const file = path.join(tmp(), 'notes.txt');
  fs.writeFileSync(file, 'x');
  const bad = await CLAUDE_CODE_CONNECTION.test({ url: path.join(file, 'work') }, { sdk: fakeSdk(), spawnImpl: null });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /can't use .*notes\.txt\/work as Claude Code's working folder/);
});

// The app's task service driving the adapter, the stand-in agent calling the workspace's tools
// (here, the task service directly) the way Claude Code calls them over MCP.
test('a task runs end to end on Claude Code: session, first run with its rules, the agent setting the task, the next turn', async (t) => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  let tasks;
  const wait = WAIT();
  const sdk = fakeSdk(({ input, options }) => {
    const ref = /T-\d+|[A-Z]+-\d+/.exec(options.systemPrompt.append || '')?.[0];
    // Every turn settles the task before it answers, as a real one does, or the app's own reminder can come next.
    if (ref) tasks.update(ref, { status: 'waiting', ...wait });
    return { tools: [['mcp__techteamup__task_update', { ref, status: 'waiting' }, '{"ok":true}']], say: `Reply to: ${typeof input === 'string' ? input : '[parts]'}` };
  });
  const adapter = make(sdk);
  tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(() => tasks.stop());
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'Team names', brief: 'Please suggest names' });
  const task = getTask(db, r.ref);
  assert.match(task.session_id, /^ttu-task-/);
  await until(() => sdk.calls.length === 1);
  const o = sdk.calls[0].options;
  assert.equal(o.sessionId, claudeSessionId(task.session_id));
  assert.match(o.systemPrompt.append, /Team names/);
  await until(() => db.prepare('SELECT status FROM task_runs WHERE task_id = ? ORDER BY rowid LIMIT 1').get(task.id)?.status === 'completed');
  const said = await adapter.messages(task.session_id);
  assert.equal(said[0].content, 'Please suggest names');
  assert.equal(said.at(-1).content, 'Reply to: Please suggest names');
  await until(() => getTask(db, r.ref).status === 'waiting');
  await tasks.message(r.ref, 'and a mascot');
  await until(() => sdk.calls.length === 2);
  assert.equal(sdk.calls[1].options.resume, claudeSessionId(task.session_id));
  await until(() => db.prepare("SELECT COUNT(*) n FROM task_runs WHERE task_id = ? AND status = 'completed'").get(task.id).n === 2);
  assert.equal((await adapter.messages(task.session_id)).at(-1).content, 'Reply to: and a mascot');
});
