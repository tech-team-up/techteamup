// The Codex adapter (src/agents/codex) against a stand-in Codex app-server: a small WebSocket
// JSON-RPC server here that answers the methods the adapter uses the way codex app-server does
// (thread/start, turn/start, item and turn notifications, thread/items/list...). It checks the
// adapter keeps to the contract, that a run's rules reach Codex as developer instructions, that
// TechTeamUp's MCP server is attached to every thread with its key, and that a task runs end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { CAPABILITIES, REQUIRED, defineAgent } from '../src/agents/contract.js';
import { AGENT_CONNECTIONS, createAgent, describeAgent, limitedByRules } from '../src/agents/index.js';
import { CODEX_CONNECTION, createCodexAgent, toMessages, stepOf, parseRunId } from '../src/agents/codex/index.js';
import { olderThan, versionOf } from '../src/agents/codex/client.js';
import { joinInstruction } from '../src/firstrun.js';
import { importSeed, openDb, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { seed, quiet, settling, until, WAIT } from './helpers.js';

const TOKEN = 'stand-in-token';

// A WebSocket server with just enough of RFC 6455 for JSON text frames.
function frame(obj) {
  const p = Buffer.from(JSON.stringify(obj));
  let h;
  if (p.length < 126) h = Buffer.from([0x81, p.length]);
  else if (p.length < 65536) {
    h = Buffer.alloc(4);
    h[0] = 0x81;
    h[1] = 126;
    h.writeUInt16BE(p.length, 2);
  } else {
    h = Buffer.alloc(10);
    h[0] = 0x81;
    h[1] = 127;
    h.writeBigUInt64BE(BigInt(p.length), 2);
  }
  return Buffer.concat([h, p]);
}

// The stand-in Codex: threads with turns and items, notifications to every connection following
// a thread. version: what initialize reports.
async function standInCodex({ version = '0.173.0', signedIn = true } = {}) {
  const calls = [];
  const threads = new Map();
  const conns = new Set();
  let n = 0;
  const id = () => `0199${String(++n).padStart(4, '0')}-0000-7000-8000-${crypto.randomBytes(6).toString('hex')}`;
  const nowMs = () => Date.now();
  const notifyThread = (t, method, params) => {
    for (const c of t.followers) c.send({ jsonrpc: '2.0', method, params: { threadId: t.id, ...params } });
  };
  const addItem = (t, turn, item) => {
    const it = { ...item, startedAtMs: nowMs(), completedAtMs: item.status === 'inProgress' ? null : nowMs() };
    t.items.push({ turnId: turn.id, item: it });
    turn.items.push(it);
    return it;
  };
  const turnOf = (t, turnId) => t.turns.find((x) => x.id === turnId);
  const thread = (threadId) => {
    const t = threads.get(threadId);
    if (!t) throw { code: -32600, message: `no rollout found for thread id ${threadId}` };
    return t;
  };
  const api = {
    initialize: () => ({ userAgent: `techteamup/${version} (Ubuntu 24.4.0; x86_64) unknown (techteamup; dev)`, codexHome: '/x/.codex', platformFamily: 'unix', platformOs: 'linux' }),
    'account/read': () => (signedIn ? { account: { type: 'chatgpt', email: 'a@b.c', planType: 'pro' }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true }),
    'thread/start': (p, c) => {
      const t = { id: id(), name: null, items: [], turns: [], dev: [], followers: new Set([c]), opts: p, ephemeral: !!p.ephemeral, createdAt: Math.floor(Date.now() / 1000) };
      threads.set(t.id, t);
      return { thread: { id: t.id, status: { type: 'idle' }, turns: [] } };
    },
    'thread/resume': (p, c) => {
      const t = thread(p.threadId);
      t.followers.add(c);
      return { thread: { id: t.id, status: { type: t.turns.some((x) => x.status === 'inProgress') ? 'active' : 'idle' }, turns: [] } };
    },
    'thread/fork': (p, c) => {
      const s = thread(p.threadId);
      const t = { ...s, id: id(), followers: new Set([c]), items: s.items.slice(), turns: s.turns.slice(), dev: s.dev.slice(), forkedFrom: s.id };
      threads.set(t.id, t);
      return { thread: { id: t.id, status: { type: 'idle' } } };
    },
    'thread/name/set': (p) => {
      thread(p.threadId).name = p.name;
      return {};
    },
    'thread/delete': (p) => {
      thread(p.threadId);
      threads.delete(p.threadId);
      return {};
    },
    'thread/unsubscribe': () => ({ status: 'unsubscribed' }),
    'thread/list': (p) => ({ data: (p.includedThreadIds || []).filter((x) => threads.has(x)).map((x) => ({ id: x, name: threads.get(x).name, preview: '', createdAt: threads.get(x).createdAt, updatedAt: threads.get(x).createdAt + 5 })), nextCursor: null }),
    'thread/inject_items': (p) => {
      thread(p.threadId).dev.push(...p.items);
      return {};
    },
    'turn/start': (p) => {
      const t = thread(p.threadId);
      const turn = { id: id(), items: [], status: 'inProgress', error: null, opts: p };
      t.turns.push(turn);
      notifyThread(t, 'turn/started', { turn: { id: turn.id, items: [], status: 'inProgress' } });
      const u = addItem(t, turn, { type: 'userMessage', id: id(), clientId: null, content: p.input });
      setImmediate(() => {
        notifyThread(t, 'item/started', { turnId: turn.id, item: { ...u, completedAtMs: null }, startedAtMs: u.startedAtMs });
        notifyThread(t, 'item/completed', { turnId: turn.id, item: u, completedAtMs: u.completedAtMs });
        if (t.ephemeral) return api.finish(t.id, `labels for: ${inputText(p.input)}`);
        // A step: TechTeamUp's task_update through MCP.
        const call = { type: 'mcpToolCall', id: id(), server: 'techteamup', tool: 'task_update', status: 'inProgress', arguments: { ref: 'T-1', status: 'working' }, result: null, error: null };
        notifyThread(t, 'item/started', { turnId: turn.id, item: call, startedAtMs: nowMs() });
        const done = addItem(t, turn, { ...call, status: 'completed', result: { content: [{ type: 'text', text: '{"ok":true}' }] } });
        notifyThread(t, 'item/completed', { turnId: turn.id, item: done, completedAtMs: nowMs() });
        const msgId = id();
        notifyThread(t, 'item/agentMessage/delta', { turnId: turn.id, itemId: msgId, delta: 'On it' });
        notifyThread(t, 'item/agentMessage/delta', { turnId: turn.id, itemId: msgId, delta: '.' });
        const said = addItem(t, turn, { type: 'agentMessage', id: msgId, text: 'On it.', phase: 'commentary' });
        notifyThread(t, 'item/completed', { turnId: turn.id, item: said, completedAtMs: nowMs() });
      });
      return { turn: { id: turn.id, items: [], status: 'inProgress' } };
    },
    'turn/interrupt': (p) => {
      const t = thread(p.threadId);
      const turn = turnOf(t, p.turnId);
      if (!turn || turn.status !== 'inProgress') throw { code: -32600, message: 'no active turn' };
      api.finish(t.id, null, 'interrupted');
      return {};
    },
    'turn/steer': (p) => {
      const t = thread(p.threadId);
      const turn = turnOf(t, p.expectedTurnId);
      if (!turn || turn.status !== 'inProgress') throw { code: -32600, message: 'no active turn to steer' };
      addItem(t, turn, { type: 'userMessage', id: id(), clientId: null, content: p.input });
      return { turnId: turn.id };
    },
    'thread/items/list': (p) => {
      const t = thread(p.threadId);
      const from = Number(p.cursor || 0);
      const lim = p.limit || 50;
      const data = t.items.slice(from, from + lim);
      return { data, nextCursor: from + lim < t.items.length ? String(from + lim) : null };
    },
    'thread/turns/list': (p) => {
      const t = thread(p.threadId);
      return { data: t.turns.slice().reverse().map((x) => ({ id: x.id, items: x.items.filter((i) => i.type === 'agentMessage'), status: x.status, error: x.error })), nextCursor: null };
    },
  };
  // The turn going in a thread ends: a final reply, then turn/completed.
  api.finish = (threadId, text = 'Done: three names.', status = 'completed') => {
    const t = threads.get(threadId);
    const turn = t.turns.find((x) => x.status === 'inProgress');
    if (!turn) return;
    if (text) {
      const m = addItem(t, turn, { type: 'agentMessage', id: id(), text, phase: 'final_answer' });
      notifyThread(t, 'item/completed', { turnId: turn.id, item: m, completedAtMs: nowMs() });
    }
    turn.status = status;
    notifyThread(t, 'turn/completed', { turn: { id: turn.id, status, items: turn.items.filter((i) => i.type === 'agentMessage'), error: turn.error } });
  };
  const inputText = (input) => (input || []).map((x) => x.text || '').join('');

  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/readyz' ? 200 : 400);
    res.end();
  });
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = { send: (o) => socket.writable && socket.write(frame(o)) };
    conns.add(conn);
    socket.on('close', () => {
      conns.delete(conn);
      for (const t of threads.values()) t.followers.delete(conn);
    });
    let buf = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        const mask = buf[1] & 0x80 ? buf.subarray(off, off + 4) : null;
        if (mask) off += 4;
        if (buf.length < off + len) return;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        buf = buf.subarray(off + len);
        if (op === 8) return socket.end();
        if (op !== 1) continue;
        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.id == null) continue;
        calls.push({ method: msg.method, params: msg.params });
        try {
          const f = api[msg.method];
          if (!f) throw { code: -32600, message: `Invalid request: unknown variant \`${msg.method}\`` };
          conn.send({ jsonrpc: '2.0', id: msg.id, result: f(msg.params || {}, conn) });
        } catch (e) {
          conn.send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code || -32603, message: e.message || String(e) } });
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}`;
  return {
    url,
    calls,
    threads,
    api,
    called: (m) => calls.filter((c) => c.method === m),
    // Drop every connection, as a restarting Codex would.
    drop: () => {
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
}

const mcp = { url: () => 'http://127.0.0.1:3174/mcp', token: () => 'mcp-key' };
const make = (codex, extra = {}) => createCodexAgent({ env: { AGENT_URL: codex.url, AGENT_KEY: TOKEN }, mcp, log: quiet, busyBaseMs: 20, busyTickMs: 10, ...extra });

test('the Codex adapter keeps to the contract and offers what the app-server supports', () => {
  const a = createAgent({ AGENT: 'codex', AGENT_URL: 'ws://127.0.0.1:1', AGENT_KEY: 'k' });
  assert.equal(a.id, 'codex');
  assert.equal(a.name, 'Codex');
  for (const m of Object.keys(REQUIRED)) assert.equal(typeof a[m], 'function', m);
  assert.deepEqual([...a.capabilities].sort(), ['fork', 'labels', 'remove', 'rename', 'sessionInfo', 'steer']);
  assert.ok([...a.capabilities].every((c) => c in CAPABILITIES));
  assert.match(describeAgent(a), /^agent: Codex \(codex\); on: steer, fork, rename, remove, sessionInfo, labels; off: /);
  assert.equal(AGENT_CONNECTIONS.codex, CODEX_CONNECTION);
  // A thread's MCP servers are set when it loads, so member runs rest on the run's rules.
  assert.equal(limitedByRules('codex'), true);
  assert.equal(CODEX_CONNECTION.joinsItself, true);
  assert.deepEqual(CODEX_CONNECTION.fields.map((f) => f.name), ['url', 'key', 'sandbox']);
  a.close();
});

test('versions: older than the tested Codex is refused, the version is read from the user agent', () => {
  assert.equal(versionOf('techteamup/0.173.0 (Ubuntu 24.4.0; x86_64) unknown'), '0.173.0');
  assert.equal(olderThan('0.172.9', '0.173.0'), true);
  assert.equal(olderThan('0.173.0', '0.173.0'), false);
  assert.equal(olderThan('1.0.0', '0.173.0'), false);
});

test('a conversation is a Codex thread: one per app id, named, with the MCP server and approvals off', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  const sid = await a.createSession('Hockey names', { id: 'ttu-task-1' });
  assert.equal(sid, 'ttu-task-1');
  assert.equal(await a.createSession('Hockey names', { id: 'ttu-task-1' }), 'ttu-task-1');
  const starts = codex.called('thread/start');
  assert.equal(starts.length, 1, 'the same id never makes a second thread');
  assert.equal(starts[0].params.approvalPolicy, 'never');
  assert.equal(starts[0].params.sandbox, 'workspace-write');
  assert.deepEqual(starts[0].params.config.mcp_servers.techteamup, { url: 'http://127.0.0.1:3174/mcp', http_headers: { Authorization: 'Bearer mcp-key' }, default_tools_approval_mode: 'approve' });
  const [th] = codex.threads.values();
  assert.equal(th.name, 'Hockey names');
  await a.renameSession(sid, 'T-1 Hockey names');
  assert.equal(th.name, 'T-1 Hockey names');
  const info = await a.session(sid);
  assert.equal(info.id, sid);
  assert.equal(info.title, 'T-1 Hockey names');
  assert.ok(info.started_at > 0);
});

test('a run: rules as a developer message (once while unchanged), events in order, the conversation read back', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  const sid = await a.createSession('Names', { id: 'ttu-task-2' });
  const runId = await a.startRun({ input: 'Suggest three names', sessionId: sid, instructions: 'Rule one.', idempotencyKey: 'k1', priority: 'owner' });
  assert.equal(await a.startRun({ input: 'Suggest three names', sessionId: sid, instructions: 'Rule one.', idempotencyKey: 'k1' }), runId, 'one start key, one run');
  const th = codex.threads.get(parseRunId(runId).threadId);
  assert.equal(th.dev.length, 1);
  assert.equal(th.dev[0].role, 'developer');
  assert.match(th.dev[0].content[0].text, /rules for this turn[\s\S]*Rule one\./);
  const turnStart = codex.called('turn/start')[0].params;
  assert.equal(turnStart.approvalPolicy, 'never');
  assert.equal(turnStart.sandboxPolicy.type, 'workspaceWrite');
  assert.deepEqual(turnStart.input, [{ type: 'text', text: 'Suggest three names', text_elements: [] }]);

  const events = [];
  const ac = new AbortController();
  const streaming = a.streamRun(runId, (e) => events.push(e), ac.signal, -1);
  await until(() => events.some((e) => e.event === 'message.interim'));
  assert.equal((await a.getRun(runId)).status, 'running');
  codex.api.finish(th.id, 'Pick one: Ice Breakers, Puck Norris, Stick Together.');
  await streaming;
  const names = events.map((e) => e.event);
  assert.deepEqual(names, ['tool.started', 'tool.completed', 'message.delta', 'message.delta', 'message.interim', 'message.delta', 'run.completed']);
  assert.equal(events[0].tool, 'mcp__techteamup__task_update');
  assert.match(events[0].preview, /T-1/);
  assert.equal(events[4].already_streamed, true);
  assert.ok(events.every((e, i) => e.seq === events[0].seq + i && e.timestamp > 0));
  assert.equal(events.at(-1).output, 'Pick one: Ice Breakers, Puck Norris, Stick Together.');
  assert.deepEqual(await a.getRun(runId), { status: 'completed', output: 'Pick one: Ice Breakers, Puck Norris, Stick Together.' });
  // A reopened stream carries on after the last event had.
  const again = [];
  await a.streamRun(runId, (e) => again.push(e), new AbortController().signal, events.at(-2).seq);
  assert.deepEqual(again.map((e) => e.event), ['run.completed']);

  const msgs = await a.messages(sid);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'assistant']);
  assert.equal(msgs[0].content, 'Suggest three names');
  assert.equal(msgs[1].tool_calls[0].function.name, 'mcp__techteamup__task_update');
  assert.deepEqual(JSON.parse(msgs[1].tool_calls[0].function.arguments), { ref: 'T-1', status: 'working' });
  assert.equal(msgs[2].tool_call_id, msgs[1].tool_calls[0].id);
  assert.equal(msgs[2].tool_name, 'mcp__techteamup__task_update');
  assert.ok(msgs.every((m) => typeof m.timestamp === 'number' && m.timestamp > 1e9));

  // The same rules again add nothing; changed rules are given again.
  const r2 = await a.startRun({ input: 'next', sessionId: sid, instructions: 'Rule one.' });
  codex.api.finish(th.id);
  await until(async () => (await a.getRun(r2)).status === 'completed');
  assert.equal(th.dev.length, 1);
  const r3 = await a.startRun({ input: 'and again', sessionId: sid, instructions: 'Rule two.' });
  assert.equal(th.dev.length, 2);
  codex.api.finish(th.id);
  await until(async () => (await a.getRun(r3)).status === 'completed');
});

test('stop ends the turn as cancelled; Send now reaches the going turn and reads back as mid-turn words', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  const sid = await a.createSession('S', { id: 'ttu-task-3' });
  const r1 = await a.startRun({ input: 'slow work', sessionId: sid, instructions: 'x' });
  await a.steerRun(r1, 'also check the price');
  assert.equal(codex.called('turn/steer')[0].params.expectedTurnId, parseRunId(r1).turnId);
  const msgs = await a.messages(sid);
  const steered = msgs.filter((m) => m.role === 'user').at(-1);
  assert.match(steered.content, /^\[OUT-OF-BAND USER MESSAGE\]\nalso check the price\n\[\/OUT-OF-BAND USER MESSAGE\]$/);
  await a.stopRun(r1);
  await until(async () => (await a.getRun(r1)).status === 'cancelled');
  await a.stopRun(r1); // safe on an ended run
  await assert.rejects(a.steerRun(r1, 'too late'), (e) => e.status === 409);
});

test('fork copies a conversation under a new id; remove deletes it; a lost thread is gone', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  const sid = await a.createSession('Routine run', { id: 'ttu-task-4' });
  const r = await a.startRun({ input: 'hello', sessionId: sid, instructions: 'x' });
  codex.api.finish(parseRunId(r).threadId);
  await until(async () => (await a.getRun(r)).status === 'completed');
  const fork = await a.forkSession(sid, { id: 'ttu-task-5', title: 'Carried on' });
  assert.equal(fork, 'ttu-task-5');
  assert.equal((await a.messages(fork))[0].content, 'hello');
  await a.deleteSession(sid);
  await assert.rejects(a.messages(sid), (e) => e.gone === true);
  await assert.rejects(a.startRun({ input: 'x', sessionId: 'ttu-task-never', instructions: '' }), (e) => e.gone === true);
});

test('labels: a one-off answer from a throwaway thread with the system text as its only instructions', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  assert.equal(await a.complete('Word steps plainly.', 'calls'), 'labels for: calls');
  const start = codex.called('thread/start').at(-1).params;
  assert.equal(start.ephemeral, true);
  assert.equal(start.baseInstructions, 'Word steps plainly.');
  assert.equal(start.sandbox, 'read-only');
  assert.equal(start.config, undefined, 'no TechTeamUp tools in a label call');
});

test('a run started before an app restart is read back and followed by a new process', async (t) => {
  const codex = await standInCodex();
  const db = openDb(':memory:');
  const a = make(codex, { db });
  const sid = await a.createSession('S', { id: 'ttu-task-6' });
  const r = await a.startRun({ input: 'go', sessionId: sid, instructions: 'x', idempotencyKey: 'once' });
  a.close();
  const b = make(codex, { db });
  t.after(async () => {
    b.close();
    await codex.close();
  });
  assert.equal(await b.startRun({ input: 'go', sessionId: sid, instructions: 'x', idempotencyKey: 'once' }), r, 'the start key is remembered across restarts');
  assert.equal((await b.getRun(r)).status, 'running');
  const events = [];
  const streaming = b.streamRun(r, (e) => events.push(e), new AbortController().signal, -1);
  await until(() => events.length > 0);
  assert.equal(events[0].event, 'replay.truncated', 'the earlier events are gone, so the page shows the stored conversation');
  codex.api.finish(parseRunId(r).threadId);
  await streaming;
  assert.equal(events.at(-1).event, 'run.completed');
  assert.equal(codex.called('thread/start').length, 1, 'the id table kept the thread');
  // The thread was busy when this process first followed it; once the turn ends the next starts.
  const r2 = await b.startRun({ input: 'next', sessionId: sid, instructions: 'x' });
  assert.notEqual(r2, r);
});

// A start Codex took just as the app restarted (its answer lost, so the run was never written
// down): start-up sends it again with the same key. That turn is the start's, going or already
// done; it must be followed, never refused as 'already running a turn' (a run-failed card) nor
// started a second time.
test('a start taken by Codex but not written down before an app restart is followed, not refused or doubled', async (t) => {
  const codex = await standInCodex();
  t.after(() => codex.close());
  for (const doneBefore of [false, true]) {
    const db = openDb(':memory:');
    const a = make(codex, { db });
    const sid = await a.createSession('S', { id: `ttu-task-cut-${doneBefore}` });
    const r = await a.startRun({ input: 'go', sessionId: sid, instructions: 'x', idempotencyKey: 'cut' });
    a.close();
    // What the restart left: Codex took the turn, the app never recorded the run.
    db.prepare('DELETE FROM codex_runs WHERE idem = ?').run('cut');
    if (doneBefore) codex.api.finish(parseRunId(r).threadId);
    const starts = codex.called('turn/start').length;
    const b = make(codex, { db });
    t.after(() => b.close());
    assert.equal(await b.startRun({ input: 'go', sessionId: sid, instructions: 'x', idempotencyKey: 'cut' }), r, `the same run (${doneBefore ? 'done' : 'going'})`);
    assert.equal(codex.called('turn/start').length, starts, 'no second turn');
    assert.equal((await b.getRun(r)).status, doneBefore ? 'completed' : 'running');
    if (!doneBefore) codex.api.finish(parseRunId(r).threadId);
  }
});

test('Codex down: calls say unreachable; the connection test says what is wrong in plain words', async (t) => {
  const codex = await standInCodex();
  t.after(() => codex.close());
  const down = createCodexAgent({ env: { AGENT_URL: 'ws://127.0.0.1:9', AGENT_KEY: 'k' }, log: quiet });
  const e = await down.messages('0199aaaa-0000-7000-8000-000000000000').catch((x) => x);
  assert.equal(e.unreachable, true);
  down.close();
  const ok = await CODEX_CONNECTION.test({ url: codex.url, key: TOKEN, sandbox: 'workspace-write' });
  assert.equal(ok.ok, true);
  assert.match(ok.message, /^Codex 0\.173\.0 answered, signed in with ChatGPT \(pro\)\.$/);
  const bad = await CODEX_CONNECTION.test({ url: codex.url, key: 'wrong' });
  assert.deepEqual(bad, { ok: false, message: 'Codex is up but did not accept that token.' });
  const none = await CODEX_CONNECTION.test({ url: 'ws://127.0.0.1:9', key: 'k' });
  assert.equal(none.ok, false);
  assert.match(none.message, /Codex did not answer at ws:\/\/127\.0\.0\.1:9/);
  assert.match((await CODEX_CONNECTION.test({ url: 'http://x', key: 'k' })).message, /starts with ws:\/\//);
  const old = await standInCodex({ version: '0.160.0' });
  const o = await CODEX_CONNECTION.test({ url: old.url, key: TOKEN });
  await old.close();
  assert.match(o.message, /Codex 0\.160\.0 is older than TechTeamUp supports: update it to 0\.173\.0 or later/);
  const out = await standInCodex({ signedIn: false });
  const s = await CODEX_CONNECTION.test({ url: out.url, key: TOKEN });
  await out.close();
  assert.equal(s.ok, false);
  assert.match(s.message, /not signed in: run codex login/);
});

test('a dropped connection ends the stream with replay.truncated; the next call reconnects', async (t) => {
  const codex = await standInCodex();
  const a = make(codex);
  t.after(async () => {
    a.close();
    await codex.close();
  });
  const sid = await a.createSession('S', { id: 'ttu-task-7' });
  const r = await a.startRun({ input: 'go', sessionId: sid, instructions: 'x' });
  const events = [];
  const streaming = a.streamRun(r, (e) => events.push(e), new AbortController().signal, -1);
  await until(() => events.some((e) => e.event === 'message.interim'));
  codex.drop();
  await streaming;
  assert.equal(events.at(-1).event, 'replay.truncated');
  assert.equal((await a.getRun(r)).status, 'running');
  codex.api.finish(parseRunId(r).threadId);
  await until(async () => (await a.getRun(r)).status === 'completed');
});

test('items map to steps the app knows: commands, file changes, searches', () => {
  assert.deepEqual(stepOf({ type: 'commandExecution', command: 'ls', cwd: '/w', aggregatedOutput: 'a\n', exitCode: 0, status: 'completed' }), { tool: 'terminal', args: { command: 'ls', workdir: '/w' }, result: 'a\n', error: false });
  assert.equal(stepOf({ type: 'commandExecution', command: 'false', aggregatedOutput: '', exitCode: 1, status: 'failed' }).error, true);
  assert.equal(stepOf({ type: 'fileChange', changes: [{ path: '/w/a.md', kind: { type: 'add' } }], status: 'completed' }).args.path, '/w/a.md');
  assert.equal(stepOf({ type: 'webSearch', query: 'hockey' }).tool, 'web_search');
  assert.equal(stepOf({ type: 'reasoning' }), null);
  const m = toMessages([{ turnId: 't', item: { type: 'reasoning', id: 'r', summary: [] } }, { turnId: 't', item: { type: 'agentMessage', id: 'a', text: 'hi', startedAtMs: 1764672000000 } }]);
  assert.deepEqual(m, [{ id: 'a', role: 'assistant', content: 'hi', timestamp: 1764672000 }]);
});

test('an added Codex agent is told how to add the workspace to its own config', () => {
  const text = joinInstruction({ baseUrl: 'https://tasks.example.com', token: 'tok', joinHelp: CODEX_CONNECTION.joinHelp });
  assert.match(text, /\[mcp_servers\.techteamup\]\nurl = "https:\/\/tasks\.example\.com\/mcp"\nbearer_token_env_var = "TECHTEAMUP_MCP_TOKEN"\ndefault_tools_approval_mode = "approve"/);
});

test('a task runs end to end on Codex: session, first run with its rules, the reply, the next turn', async (t) => {
  const codex = await standInCodex();
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = defineAgent(make(codex, { db }));
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  t.after(async () => {
    tasks.stop();
    adapter.close();
    await codex.close();
  });
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'Hockey team names', brief: 'Suggest three names for a Sunday-league hockey team and ask me to pick one' });
  const task = getTask(db, r.ref);
  assert.match(task.session_id, /^ttu-task-/);
  assert.equal(codex.called('thread/start').length, 1);
  assert.equal(codex.called('turn/start').length, 1);
  const th = [...codex.threads.values()][0];
  assert.match(th.dev[0].content[0].text, /Hockey team names/, "the task's rules reach Codex as developer instructions");
  assert.equal(codex.called('turn/start')[0].params.input[0].text, 'Suggest three names for a Sunday-league hockey team and ask me to pick one');
  tasks.update(r.ref, { status: 'waiting', ...WAIT() });
  codex.api.finish(th.id, 'Pick one: Ice Breakers, Puck Norris, Stick Together.');
  await until(() => db.prepare('SELECT status FROM task_runs WHERE task_id = ? ORDER BY rowid DESC').get(task.id)?.status === 'completed');
  const said = await adapter.messages(task.session_id);
  assert.equal(said.at(-1).content, 'Pick one: Ice Breakers, Puck Norris, Stick Together.');
  await tasks.message(r.ref, 'Puck Norris');
  await until(() => codex.called('turn/start').length === 2);
  assert.equal(codex.called('turn/start')[1].params.threadId, th.id, 'the next turn is in the same thread');
  assert.equal(codex.called('turn/start')[1].params.input[0].text, 'Puck Norris');
  codex.api.finish(th.id, 'Puck Norris it is.');
  await until(() => db.prepare('SELECT COUNT(*) n FROM task_runs WHERE task_id = ? AND status = ?').get(task.id, 'completed').n === 2);
});
