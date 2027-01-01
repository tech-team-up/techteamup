// The OpenClaw adapter (src/agents/openclaw/) against a stand-in of the OpenClaw Gateway's WebSocket
// protocol: the handshake with its signed device proof, sessions, runs and their events, stopping,
// steering, the conversation read back, the MCP server added through config.patch, and a task run
// end to end through the app with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { CAPABILITIES, REQUIRED, createAgent, describeAgent, AGENT_CONNECTIONS, limitedByRules } from '../src/agents/index.js';
import { OPENCLAW_CONNECTION } from '../src/agents/openclaw/index.js';
import { deviceIdentity, runSession, toChatMessages, toolName } from '../src/agents/openclaw/client.js';
import { isSessionGone, isUnreachable } from '../src/agents/shared.js';
import { importSeed, openDb, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { joinInstruction } from '../src/firstrun.js';
import { seed, quiet, settling, until, tick, WAIT } from './helpers.js';

const TOKEN = 'gateway-token-for-tests';

// A stand-in OpenClaw Gateway. Each `new WebSocket(url)` is one connection to it. It checks the
// device proof the way the Gateway does (v3 payload, Ed25519, device id = sha256 of the key).
function fakeGateway({ token = TOKEN, down = false } = {}) {
  const g = { sessions: new Map(), runs: new Map(), calls: [], config: { mcp: { servers: {} } }, hash: 'h1', bootId: 'boot-1', sockets: new Set(), slowMs: 30, connects: 0 };
  const verify = (p, nonce, ts) => {
    const d = p.device;
    const raw = Buffer.from(d.publicKey, 'base64url');
    if (crypto.createHash('sha256').update(raw).digest('hex') !== d.id) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]), format: 'der', type: 'spki' });
    const payload = ['v3', d.id, p.client.id, p.client.mode, p.role, p.scopes.join(','), String(ts), p.auth.token, nonce, p.client.platform, ''].join('|');
    return d.nonce === nonce && d.signedAt === ts && crypto.verify(null, Buffer.from(payload), key, Buffer.from(d.signature, 'base64url'));
  };
  const key = (k) => (String(k).startsWith('agent:') ? k : `agent:main:${k}`);
  class WS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      g.sockets.add(this);
      setTimeout(() => {
        if (down) {
          this.onerror?.({ message: 'connect ECONNREFUSED' });
          this.onclose?.({ code: 1006 });
          return;
        }
        this.readyState = 1;
        this.nonce = crypto.randomUUID();
        this.ts = Date.now();
        this.push({ type: 'event', event: 'connect.challenge', payload: { nonce: this.nonce, ts: this.ts } });
      }, 1);
    }
    push(f) {
      if (this.readyState === 1) setTimeout(() => this.onmessage?.({ data: JSON.stringify(f) }), 0);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      g.sockets.delete(this);
      setTimeout(() => this.onclose?.({ code: 1000 }), 0);
    }
    send(raw) {
      const f = JSON.parse(raw);
      const ok = (payload) => this.push({ type: 'res', id: f.id, ok: true, payload });
      const no = (code, message) => this.push({ type: 'res', id: f.id, ok: false, error: { code, message } });
      if (f.method === 'connect') {
        if (f.params.auth?.token !== token) return no('UNAUTHORIZED', 'gateway token mismatch');
        if (!verify(f.params, this.nonce, this.ts)) return no('INVALID_REQUEST', 'device signature invalid');
        g.connects++;
        this.authed = true;
        return ok({ type: 'hello-ok', protocol: 4, server: { version: '2026.12.1', bootId: g.bootId, connId: crypto.randomUUID() }, features: { methods: [], events: [] }, snapshot: {}, auth: { role: 'operator', scopes: f.params.scopes }, policy: {} });
      }
      if (!this.authed) return no('UNAUTHORIZED', 'connect first');
      g.calls.push({ method: f.method, params: f.params });
      const p = f.params || {};
      switch (f.method) {
        case 'health':
          return ok({ ok: true, defaultAgentId: 'main', agents: [{ agentId: 'main' }] });
        case 'sessions.create': {
          const k = key(p.key);
          if (!g.sessions.has(k)) g.sessions.set(k, { key: k, sessionId: crypto.randomUUID(), label: null, createdAt: Date.now(), updatedAt: Date.now(), rows: p.fork ? structuredClone(g.sessions.get(key(p.parentSessionKey))?.rows || []) : [], active: null });
          return ok({ ok: true, key: k, sessionId: g.sessions.get(k).sessionId });
        }
        case 'sessions.patch': {
          const s = g.sessions.get(key(p.key));
          if (!s) return no('INVALID_REQUEST', `session not found: ${p.key}`);
          if ([...g.sessions.values()].some((x) => x !== s && x.label === p.label)) return no('INVALID_REQUEST', `label already in use: ${p.label}`);
          s.label = p.label;
          return ok({ ok: true, key: s.key });
        }
        case 'sessions.describe': {
          const s = g.sessions.get(key(p.key));
          if (!s) return no('NOT_FOUND', `session not found: ${p.key}`);
          return ok({ session: { key: s.key, label: s.label, createdAt: s.createdAt, updatedAt: s.updatedAt, hasActiveRun: !!s.active, ...(g.listIds ? { activeRunIds: s.active ? [s.active] : [] } : {}) } });
        }
        case 'sessions.delete':
          return ok({ ok: true, deleted: g.sessions.delete(key(p.key)) });
        case 'agent': {
          const k = key(p.sessionKey);
          if (!g.sessions.has(k)) g.sessions.set(k, { key: k, sessionId: crypto.randomUUID(), label: null, createdAt: Date.now(), updatedAt: Date.now(), rows: [], active: null });
          const s = g.sessions.get(k);
          if (g.runs.has(p.idempotencyKey)) return ok({ runId: p.idempotencyKey, status: 'in_flight' });
          const run = { id: p.idempotencyKey, session: s, params: p, status: 'running', seq: 0 };
          g.runs.set(run.id, run);
          s.active = run.id;
          s.rows.push({ role: 'user', content: p.message, timestamp: Date.now() });
          ok({ runId: run.id, sessionKey: k, status: 'accepted', acceptedAt: Date.now() });
          // The agent method answers a second time when the run is done; the client ignores it.
          setTimeout(() => this.push({ type: 'res', id: f.id, ok: true, payload: { runId: run.id, status: 'ok' } }), g.slowMs * 6);
          g.play(run);
          return undefined;
        }
        case 'agent.wait': {
          const r = g.runs.get(p.runId);
          if (!r) return ok({ runId: p.runId, status: 'timeout' });
          if (r.status === 'running') {
            // Waits up to timeoutMs for the ending, as the Gateway does.
            const until = Date.now() + (p.timeoutMs || 0);
            const poll = () => (r.status !== 'running' || Date.now() >= until ? this.send(raw) : setTimeout(poll, 5));
            if (p.timeoutMs) {
              g.calls.pop();
              return void setTimeout(poll, 5);
            }
            return ok({ runId: r.id, status: 'timeout' });
          }
          if (r.status === 'ok') return ok({ runId: r.id, status: 'ok', terminalReply: { text: r.reply } });
          return ok({ runId: r.id, status: 'error', stopReason: r.status === 'aborted' ? 'rpc' : undefined, error: r.status === 'aborted' ? undefined : 'model failed' });
        }
        case 'chat.abort': {
          const r = g.runs.get(p.runId);
          if (!r || r.status !== 'running') return ok({ ok: true, aborted: false, runIds: [] });
          r.status = 'aborted';
          r.session.active = null;
          g.emit(r, 'lifecycle', { phase: 'end', aborted: true });
          return ok({ ok: true, aborted: true, runIds: [r.id] });
        }
        case 'chat.send': {
          const s = g.sessions.get(key(p.sessionKey));
          if (p.queueMode === 'steer' && s?.active) {
            g.runs.get(s.active).steered = p.message;
            s.rows.push({ role: 'user', content: p.message, timestamp: Date.now() });
            return ok({ runId: p.idempotencyKey, status: 'started' });
          }
          return no('INVALID_REQUEST', 'not expected in tests: a steer to an idle session starts a turn');
        }
        case 'chat.history': {
          const s = g.sessions.get(key(p.sessionKey));
          if (!s) return no('NOT_FOUND', `session not found: ${p.sessionKey}`);
          // Pages from the newest back, the way the Gateway pages.
          const end = p.cursor ? Number(p.cursor) : s.rows.length;
          const start = Math.max(0, end - (p.limit || 100));
          return ok({ sessionKey: p.sessionKey, messages: s.rows.slice(start, end), hasMore: start > 0, ...(start > 0 ? { olderCursor: String(start) } : {}) });
        }
        case 'config.get':
          return ok({ config: structuredClone(g.config), hash: g.hash });
        case 'config.patch': {
          if (p.baseHash !== g.hash) return no('INVALID_REQUEST', 'config changed since it was read');
          const patch = JSON.parse(p.raw);
          Object.assign(g.config.mcp.servers, patch.mcp.servers);
          g.hash = `h${Number(g.hash.slice(1)) + 1}`;
          return ok({ ok: true, changedPaths: Object.keys(patch.mcp.servers).map((n) => `mcp.servers.${n}`) });
        }
        default:
          return no('INVALID_REQUEST', `unknown method ${f.method}`);
      }
    }
  }
  g.emit = (run, stream, data) => {
    run.seq++;
    for (const s of g.sockets) s.push({ type: 'event', event: 'agent', payload: { runId: run.id, stream, data, sessionKey: run.session.key, seq: run.seq, ts: Date.now() } });
  };
  // A run: a tool call, its result, the reply streamed, the end. A run whose message says "slow"
  // waits on its tool until stopped or a while has passed.
  g.play = async (run) => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(g.slowMs);
    const call = { id: `toolu_${run.id.length}${run.seq}`, name: 'mcp__openclaw__exec', args: { command: 'echo hi' } };
    g.emit(run, 'tool', { phase: 'start', name: call.name, toolCallId: call.id, args: call.args });
    const until = Date.now() + (/slow/.test(run.params.message) ? 400 : g.slowMs);
    while (Date.now() < until && run.status === 'running') await wait(10);
    if (run.status !== 'running') return;
    g.emit(run, 'tool', { phase: 'result', name: call.name, toolCallId: call.id, isError: false, result: { content: [{ type: 'text', text: 'hi' }] } });
    run.session.rows.push({ role: 'assistant', content: [{ type: 'toolcall', id: call.id, name: call.name, arguments: call.args }, { type: 'tool_result', tool_use_id: call.id, name: call.name, content: [{ type: 'text', text: 'hi' }] }], timestamp: Date.now() });
    if (/fail/.test(run.params.message)) {
      run.status = 'error';
      run.session.active = null;
      return g.emit(run, 'lifecycle', { phase: 'error', error: 'model failed' });
    }
    run.reply = `Done${run.steered ? ` (and noted: ${run.steered})` : ''}.`;
    g.emit(run, 'assistant', { delta: 'Do' });
    g.emit(run, 'assistant', { delta: run.reply.slice(2) });
    run.session.rows.push({ role: 'assistant', content: [{ type: 'text', text: run.reply }], timestamp: Date.now() });
    run.status = 'ok';
    run.session.active = null;
    g.emit(run, 'lifecycle', { phase: 'end', aborted: false, terminalReply: { text: run.reply } });
  };
  g.WebSocket = WS;
  g.sent = (method) => g.calls.filter((c) => c.method === method).map((c) => c.params);
  return g;
}

const agentFor = (g, env = {}) => createAgent({ AGENT: 'openclaw', AGENT_URL: 'ws://gateway.test:18789', AGENT_KEY: TOKEN, ...env }, { WebSocketImpl: g.WebSocket, log: quiet, busyBaseMs: 5, busyTickMs: 5 });
const collect = async (a, runId, afterSeq = -1) => {
  const evs = [];
  await a.streamRun(runId, (e) => evs.push(e), new AbortController().signal, afterSeq);
  return evs;
};

test('the OpenClaw adapter keeps to the contract and says what it offers', () => {
  const a = agentFor(fakeGateway());
  assert.equal(a.id, 'openclaw');
  assert.equal(a.name, 'OpenClaw');
  for (const m of Object.keys(REQUIRED)) assert.equal(typeof a[m], 'function', m);
  assert.deepEqual([...a.capabilities].sort(), ['fork', 'labels', 'remove', 'rename', 'restarts', 'sessionInfo', 'steer']);
  assert.ok([...a.capabilities].every((c) => c in CAPABILITIES));
  assert.match(describeAgent(a), /^agent: OpenClaw \(openclaw\); on: steer, fork, rename, remove, restarts, sessionInfo, labels; off: lostRuns, subagents, plain, jobs, jobControl, jobRuns$/);
  assert.equal(AGENT_CONNECTIONS.openclaw, OPENCLAW_CONNECTION);
  assert.equal(OPENCLAW_CONNECTION.joinsItself, true);
  assert.equal(limitedByRules('openclaw'), true, 'a member run rests on its rules: OpenClaw has no per-run MCP credential');
  assert.match(OPENCLAW_CONNECTION.docs, /connect-your-agent#openclaw$/);
  assert.deepEqual(OPENCLAW_CONNECTION.fields.map((f) => [f.name, !!f.secret]), [['url', false], ['key', true]]);
});

test('connect: the live test signs the Gateway challenge, and says plainly when the token is wrong or nothing answers', async () => {
  const g = fakeGateway();
  assert.deepEqual(await OPENCLAW_CONNECTION.test({ url: 'ws://gw.test:18789', key: TOKEN }, { WebSocketImpl: g.WebSocket }), { ok: true, message: 'OpenClaw answered (version 2026.12.1).' });
  const bad = await OPENCLAW_CONNECTION.test({ url: 'http://gw.test:18789/', key: 'nope' }, { WebSocketImpl: g.WebSocket });
  assert.deepEqual(bad, { ok: false, message: 'OpenClaw is up but did not accept that token.' });
  const down = await OPENCLAW_CONNECTION.test({ url: 'ws://gw.test:18789', key: TOKEN }, { WebSocketImpl: fakeGateway({ down: true }).WebSocket });
  assert.equal(down.ok, false);
  assert.match(down.message, /^OpenClaw did not answer: .*could not be reached/);
  // The device identity is the same for the same token (approved once), another for another token.
  assert.equal(deviceIdentity(TOKEN).id, deviceIdentity(TOKEN).id);
  assert.notEqual(deviceIdentity(TOKEN).id, deviceIdentity('other').id);
  assert.match(deviceIdentity(TOKEN).id, /^[0-9a-f]{64}$/);
});

test('sessions: the app\'s id is the session, made once; rename, info, fork and delete', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  assert.equal(await a.createSession('Check prices', { id: 'ttu-task-1' }), 'ttu-task-1');
  assert.equal(await a.createSession('Check prices', { id: 'ttu-task-1' }), 'ttu-task-1');
  assert.equal(g.sessions.size, 1);
  assert.equal(g.sessions.get('agent:main:ttu-task-1').label, 'Check prices');
  await a.createSession('Check prices', { id: 'ttu-task-2' });
  // Labels are unique in OpenClaw: the second keeps the title with its own id on the end.
  await a.renameSession('ttu-task-2', 'Check prices');
  assert.match(g.sessions.get('agent:main:ttu-task-2').label, /^Check prices \(.+\)$/);
  const info = await a.session('ttu-task-1');
  assert.equal(info.id, 'ttu-task-1');
  assert.equal(info.title, 'Check prices');
  assert.ok(info.started_at > 1e9 && info.started_at < 1e10, 'seconds');
  const runId = await a.startRun({ input: 'hello', sessionId: 'ttu-task-1', instructions: 'rules', idempotencyKey: 'i1' });
  await collect(a, runId);
  assert.equal(await a.forkSession('ttu-task-1', { id: 'ttu-task-3', title: 'Copy' }), 'ttu-task-3');
  assert.equal((await a.messages('ttu-task-3')).length, (await a.messages('ttu-task-1')).length);
  await a.deleteSession('ttu-task-3');
  await assert.rejects(a.session('ttu-task-3'), (e) => isSessionGone(e));
  await assert.rejects(a.messages('ttu-task-3'), (e) => isSessionGone(e));
});

test('a run: the rules go as system prompt, the events map to the app\'s, and it reads back as chat messages', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  await a.createSession('T', { id: 'ttu-task-r' });
  const runId = await a.startRun({ input: 'Please check prices', sessionId: 'ttu-task-r', instructions: 'You work for TechTeamUp task T.', idempotencyKey: 'idem-1', priority: 'owner' });
  assert.equal(runId, 'ttu-task-r~idem-1');
  assert.equal(runSession(runId), 'ttu-task-r');
  const sent = g.sent('agent')[0];
  assert.equal(sent.message, 'Please check prices');
  assert.equal(sent.extraSystemPrompt, 'You work for TechTeamUp task T.', 'the rules reach the model as system instructions, not as the owner\'s words');
  assert.equal(sent.sessionKey, 'ttu-task-r');
  assert.equal(sent.idempotencyKey, runId);
  assert.equal(sent.deliver, false);
  const evs = await collect(a, runId);
  assert.deepEqual(evs.map((e) => e.event), ['tool.started', 'tool.completed', 'message.delta', 'message.delta', 'run.completed']);
  assert.equal(evs[0].tool, 'exec');
  assert.equal(evs[0].preview, 'echo hi');
  assert.ok(evs.every((e) => Number.isFinite(e.seq) && e.timestamp > 1e9 && e.timestamp < 1e10));
  assert.equal(evs.at(-1).output, 'Done.');
  assert.deepEqual(await a.getRun(runId), { status: 'completed', output: 'Done.' });
  // A stream opened again after the last event it had carries on from there.
  assert.deepEqual((await collect(a, runId, evs[2].seq)).map((e) => e.event), ['message.delta', 'run.completed']);
  const msgs = await a.messages('ttu-task-r');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(msgs[0].content, 'Please check prices');
  assert.deepEqual(msgs[1].tool_calls, [{ id: msgs[2].tool_call_id, type: 'function', function: { name: 'exec', arguments: '{"command":"echo hi"}' } }]);
  assert.equal(msgs[2].tool_name, 'exec');
  assert.equal(msgs[2].content, 'hi');
  assert.equal(msgs[3].content, 'Done.');
  assert.ok(msgs.every((m) => m.timestamp > 1e9 && m.timestamp < 1e10), 'seconds');
  // Stopping a run that has ended asks OpenClaw nothing (an abort in its last moments marks a finished reply stopped).
  await a.stopRun(runId);
  assert.equal(g.sent('chat.abort').length, 0);
  // The same idempotency key never starts a second run.
  await a.startRun({ input: 'Please check prices', sessionId: 'ttu-task-r', instructions: 'x', idempotencyKey: 'idem-1' });
  assert.equal(g.runs.size, 1);
});

test('a failed run says why; a run read by an app that did not start it (a restart) still reads its status', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  const runId = await a.startRun({ input: 'this will fail', sessionId: 'ttu-task-f', instructions: 'r', idempotencyKey: 'f1' });
  const evs = await collect(a, runId);
  assert.deepEqual(evs.at(-1).event, 'run.failed');
  assert.match(evs.at(-1).error, /model failed/);
  const fresh = agentFor(g);
  assert.deepEqual(await fresh.getRun(runId), { status: 'failed', error: 'model failed' });
  const ok = await a.startRun({ input: 'fine', sessionId: 'ttu-task-f', instructions: 'r', idempotencyKey: 'f2' });
  await collect(a, ok);
  assert.equal((await agentFor(g).getRun(ok)).status, 'completed');
  // Its stream ends at once with the ending, for a page opened after the run.
  assert.deepEqual((await collect(agentFor(g), ok)).map((e) => e.event), ['run.completed']);
  // A run OpenClaw has no record of, in a conversation with nothing going: lost.
  assert.deepEqual(await agentFor(g).getRun('ttu-task-f~never-started'), { status: 'unknown' });
});

test('Stop ends a going run as cancelled; Send now reaches the going run and is refused once it has ended', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  const slow = await a.startRun({ input: 'slow job', sessionId: 'ttu-task-s', instructions: 'r', idempotencyKey: 's1' });
  const streaming = collect(a, slow);
  await until(() => g.runs.get(slow).seq >= 1);
  assert.equal((await a.getRun(slow)).status, 'running');
  await a.steerRun(slow, 'my favourite colour is teal');
  assert.equal(g.sent('chat.send')[0].queueMode, 'steer');
  assert.equal(g.sent('chat.send')[0].sessionKey, 'ttu-task-s');
  const evs = await streaming;
  assert.equal(evs.at(-1).output, 'Done (and noted: my favourite colour is teal).');
  // The owner's words show where the agent read them.
  assert.deepEqual((await a.messages('ttu-task-s')).filter((m) => m.role === 'user').map((m) => m.content), ['slow job', 'my favourite colour is teal']);
  await assert.rejects(a.steerRun(slow, 'too late'), (e) => e.status === 409);
  assert.equal(g.sent('chat.send').length, 1, 'a steer to an ended run is never sent (it would start a turn of its own)');
  // Stop.
  g.listIds = true;
  const slow2 = await a.startRun({ input: 'slow again', sessionId: 'ttu-task-s', instructions: 'r', idempotencyKey: 's2' });
  const s2 = collect(a, slow2);
  await until(() => g.runs.get(slow2).seq >= 1);
  await a.stopRun(slow2);
  assert.deepEqual(g.sent('chat.abort')[0], { sessionKey: 'ttu-task-s', runId: slow2, userInitiated: true });
  assert.equal((await s2).at(-1).event, 'run.cancelled');
  assert.deepEqual(await a.getRun(slow2), { status: 'cancelled' });
  assert.equal((await agentFor(g).getRun(slow2)).status, 'cancelled');
});

test('the workspace\'s MCP server is added to OpenClaw through its config, with the key as its header', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  assert.deepEqual(await a.joinWorkspace({ url: 'http://127.0.0.1:3140/mcp', name: 'techteamup', token: 'mcp-key-1' }), { replaced: false });
  assert.deepEqual(g.config.mcp.servers.techteamup, { url: 'http://127.0.0.1:3140/mcp', transport: 'streamable-http', enabled: true, headers: { Authorization: 'Bearer mcp-key-1' } });
  assert.equal(g.sent('config.patch')[0].baseHash, 'h1');
  // A new key replaces it.
  assert.deepEqual(await a.joinWorkspace({ url: 'http://127.0.0.1:3140/mcp', name: 'techteamup', token: 'mcp-key-2' }), { replaced: true });
  assert.equal(g.config.mcp.servers.techteamup.headers.Authorization, 'Bearer mcp-key-2');
  // The fallback instruction for doing it by hand is one command, with no token in it.
  const text = joinInstruction({ baseUrl: 'http://127.0.0.1:3140', token: 'secret-key', joinHelp: OPENCLAW_CONNECTION.joinHelp });
  assert.match(text, /openclaw mcp set techteamup '\{"url":"http:\/\/127\.0\.0\.1:3140\/mcp","transport":"streamable-http","headers":\{"Authorization":"Bearer <the token>"\}\}'/);
  assert.doesNotMatch(OPENCLAW_CONNECTION.joinHelp({ url: 'u', name: 'n', tokenVar: 'T' }).join('\n'), /secret-key|Hermes/);
});

test('not connected, down, or settings changed: errors read as an outage, and configure() reconnects', async () => {
  const none = createAgent({ AGENT: 'openclaw' }, { log: quiet });
  await assert.rejects(none.createSession('x', { id: 'a' }), (e) => isUnreachable(e) && e.notConnected);
  const down = agentFor(fakeGateway({ down: true }));
  await assert.rejects(down.createSession('x', { id: 'a' }), (e) => isUnreachable(e));
  const g = fakeGateway();
  const a = createAgent({ AGENT: 'openclaw' }, { WebSocketImpl: g.WebSocket, log: quiet });
  a.configure({ url: 'ws://gw.test:18789', key: TOKEN });
  assert.equal(await a.createSession('x', { id: 'a' }), 'a');
  assert.equal(await a.instanceId(), 'boot-1');
  assert.equal(g.connects, 1);
  a.configure({ url: 'ws://gw.test:18789', key: TOKEN });
  await a.createSession('x', { id: 'a' });
  assert.equal(g.connects, 1, 'the same settings keep the connection');
  // The Gateway closing the connection (a restart): the next call connects again.
  for (const s of [...g.sockets]) s.close();
  await tick(10);
  g.bootId = 'boot-2';
  assert.equal(await a.instanceId(), 'boot-2');
  assert.equal(g.connects, 2);
});

test('step labels: a one-off turn with only the labelling rules, in a throwaway session deleted afterwards', async () => {
  const g = fakeGateway();
  const a = agentFor(g);
  assert.equal(await a.complete('Word these steps', '[1] exec'), 'Done.');
  const sent = g.sent('agent')[0];
  assert.equal(sent.extraSystemPrompt, 'Word these steps');
  assert.equal(sent.promptMode, 'minimal');
  await until(() => g.sent('sessions.delete').length === 1);
  assert.equal(g.sent('sessions.delete')[0].key, sent.sessionKey);
});

test('conversation shapes: Claude CLI rows and OpenClaw\'s own tool result rows read the same', () => {
  const rows = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1_000_000 },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '' }], timestamp: 1_000_500 },
    { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'toolCall', id: 'c1', name: 'web_fetch', arguments: { url: 'https://x.test' } }], timestamp: 1_001_000 },
    { role: 'toolResult', toolCallId: 'c1', toolName: 'web_fetch', content: [{ type: 'text', text: 'page' }], timestamp: 1_002_000 },
    { role: 'assistant', content: 'Found it.', timestamp: 1_003_000 },
    { role: 'user', content: 'hidden', display: false, timestamp: 1_004_000 },
  ];
  assert.deepEqual(toChatMessages(rows), [
    { role: 'user', content: 'hi', timestamp: 1000 },
    { role: 'assistant', content: 'Looking.', timestamp: 1001, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'web_fetch', arguments: '{"url":"https://x.test"}' } }] },
    { role: 'tool', tool_call_id: 'c1', tool_name: 'web_fetch', content: 'page', timestamp: 1002 },
    { role: 'assistant', content: 'Found it.', timestamp: 1003 },
  ]);
  assert.equal(toolName('mcp__openclaw__techteamup__task_update'), 'techteamup__task_update');
});

test('an OpenClaw agent runs a task end to end: session, first run with the task\'s rules, its words, the next turn', async (t) => {
  const g = fakeGateway();
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = agentFor(g);
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(() => tasks.stop());
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'Check prices', brief: 'Please check prices' });
  const task = getTask(db, r.ref);
  assert.ok(g.sessions.has(`agent:main:${task.session_id}`));
  await until(() => g.sent('agent').length === 1);
  const first = g.sent('agent')[0];
  assert.equal(first.message, 'Please check prices');
  assert.match(first.extraSystemPrompt, /Check prices/);
  assert.equal(first.sessionKey, task.session_id);
  // The run ends; its words are in the conversation; a message afterwards is the next turn.
  await until(() => db.prepare('SELECT status FROM task_runs WHERE task_id = ?').get(task.id)?.status === 'completed');
  assert.ok((await adapter.messages(task.session_id)).some((m) => m.role === 'assistant' && m.content === 'Done.'));
  tasks.update(r.ref, { status: 'waiting', ...WAIT() });
  await tasks.message(r.ref, 'and the delivery cost');
  // (The app may first have nudged the agent about the status it left: that is a turn too.)
  await until(() => g.sent('agent').some((p) => p.message === 'and the delivery cost'));
  assert.ok(g.sent('agent').every((p) => p.sessionKey === task.session_id));
});
