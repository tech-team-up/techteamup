// The OpenCode adapter against a stand-in of `opencode serve`'s HTTP API: sessions found again by the
// app's id in their metadata, a run's rules sent as its system prompt, run state read back from the
// session, live events from the event stream, Send now, stop, fork, the workspace's tools added
// through OpenCode's API, and a task running end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createAgent, AGENT_CONNECTIONS, limitedByRules } from '../src/agents/index.js';
import { runSpan, runState, toChat } from '../src/agents/opencode/client.js';
import { isSessionGone, isUnreachable } from '../src/agents/shared.js';
import { importSeed, openDb, getTask } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';
import { seed, quiet, settling, until, WAIT } from './helpers.js';

const PASSWORD = 'pw-test';

// A small OpenCode: sessions, messages with parts, a prompt answered by a bash call and some words
// (or held while `hold` is set, so a turn can be stopped or steered), the event stream, MCP servers.
function fakeOpenCode() {
  const st = { sessions: new Map(), msgs: new Map(), busy: new Set(), mcp: {}, mcpAdds: [], prompts: [], hold: false, n: 0, clients: new Set(), held: new Map() };
  const id = (p) => `${p}_${String(++st.n).padStart(6, '0')}x`;
  const send = (type, properties) => {
    const line = `data: ${JSON.stringify({ id: id('evt'), type, properties })}\n\n`;
    for (const c of st.clients) c.write(line);
  };
  const part = (sid, mid, p) => {
    const full = { id: id('prt'), sessionID: sid, messageID: mid, ...p };
    send('message.part.updated', { sessionID: sid, part: full, time: Date.now() });
    return full;
  };
  const reply = (sid, { words, steerSeen = false, aborted = false }) => {
    const info = { id: id('msg'), sessionID: sid, role: 'assistant', time: { created: Date.now() } };
    send('message.updated', { sessionID: sid, info });
    const parts = [];
    if (!aborted) {
      const call = `call_${st.n}`;
      parts.push(part(sid, info.id, { type: 'tool', tool: 'bash', callID: call, state: { status: 'running', input: { command: 'echo hi' }, time: { start: Date.now() } } }));
      parts[0] = part(sid, info.id, { ...parts[0], state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi\n', title: 'echo hi', metadata: {}, time: { start: Date.now(), end: Date.now() } } });
      const text = part(sid, info.id, { type: 'text', text: '', time: { start: Date.now() } });
      send('message.part.delta', { sessionID: sid, messageID: info.id, partID: text.id, field: 'text', delta: words });
      parts.push({ ...text, text: words, time: { start: Date.now(), end: Date.now() } });
      info.time.completed = Date.now();
      info.finish = 'stop';
    } else {
      info.error = { name: 'MessageAbortedError', data: { message: 'aborted' } };
    }
    st.msgs.get(sid).push({ info, parts });
    st.busy.delete(sid);
    send('session.status', { sessionID: sid, status: { type: 'idle' } });
    send('session.idle', { sessionID: sid });
    return steerSeen;
  };
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }
    let body = '';
    for await (const c of req) body += c;
    const b = body ? JSON.parse(body) : null;
    const u = new URL(req.url, 'http://x');
    const json = (code, v) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(v === undefined ? '' : JSON.stringify(v));
    };
    const p = u.pathname;
    let m;
    if (p === '/global/health') return json(200, { healthy: true, version: '1.19.6' });
    if (p === '/config') return json(200, {});
    if (p === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ type: 'server.connected', properties: {} })}\n\n`);
      st.clients.add(res);
      req.on('close', () => st.clients.delete(res));
      st.onConnect?.();
      return;
    }
    if (p === '/mcp' && req.method === 'GET') return json(200, st.mcp);
    if (p === '/mcp' && req.method === 'POST') {
      st.mcpAdds.push(b);
      st.mcp[b.name] = { status: 'connected' };
      return json(200, { [b.name]: { status: 'connected' } });
    }
    if (p === '/session/status') return json(200, Object.fromEntries([...st.busy].map((s) => [s, { type: 'busy' }])));
    if (p === '/session' && req.method === 'GET') return json(200, [...st.sessions.values()].reverse());
    if (p === '/session' && req.method === 'POST') {
      const s = { id: id('ses'), title: b.title, metadata: b.metadata, permission: b.permission, time: { created: Date.now(), updated: Date.now() } };
      st.sessions.set(s.id, s);
      st.msgs.set(s.id, []);
      return json(200, s);
    }
    if ((m = p.match(/^\/session\/(ses_\w+)$/))) {
      const s = st.sessions.get(m[1]);
      if (!s) return json(404, { name: 'NotFoundError' });
      if (req.method === 'GET') return json(200, s);
      if (req.method === 'PATCH') {
        if (b.title) s.title = b.title;
        if (b.metadata) s.metadata = { ...s.metadata, ...b.metadata };
        return json(200, s);
      }
      if (req.method === 'DELETE') {
        st.sessions.delete(m[1]);
        st.msgs.delete(m[1]);
        return json(200, true);
      }
    }
    if ((m = p.match(/^\/session\/(ses_\w+)\/(\w+)$/))) {
      const [, sid, what] = m;
      if (!st.sessions.has(sid)) return json(404, { name: 'NotFoundError' });
      if (what === 'message' && req.method === 'GET') {
        const all = st.msgs.get(sid);
        const lim = Number(u.searchParams.get('limit'));
        return json(200, lim ? all.slice(-lim) : all);
      }
      if (what === 'prompt_async') {
        st.prompts.push({ sid, ...b });
        const info = { id: id('msg'), sessionID: sid, role: 'user', time: { created: Date.now() }, ...(b.system ? { system: b.system } : {}) };
        st.msgs.get(sid).push({ info, parts: b.parts.map((x) => ({ id: id('prt'), sessionID: sid, messageID: info.id, ...x })) });
        if (st.busy.has(sid)) return json(204); // the running turn takes it after its step
        st.busy.add(sid);
        send('session.status', { sessionID: sid, status: { type: 'busy' } });
        const words = `Done: ${b.parts[0].text.slice(0, 20)}`;
        if (st.hold) st.held.set(sid, () => reply(sid, { words }));
        else setTimeout(() => reply(sid, { words }), 30);
        return json(204);
      }
      if (what === 'abort') {
        if (st.busy.has(sid)) {
          st.held.delete(sid);
          reply(sid, { aborted: true });
        }
        return json(200, true);
      }
      if (what === 'fork') {
        const s = { id: id('ses'), title: 'fork', time: { created: Date.now(), updated: Date.now() } };
        st.sessions.set(s.id, s);
        st.msgs.set(s.id, structuredClone(st.msgs.get(sid)));
        return json(200, s);
      }
    }
    json(404, { name: 'NotFoundError', path: p });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}`;
    resolve({ st, url, close: () => { for (const c of st.clients) c.destroy(); server.close(); }, release: (sid) => st.held.get(sid)?.() });
  }));
}

const make = (url, key = PASSWORD) => createAgent({ AGENT: 'opencode', AGENT_URL: url, AGENT_KEY: key }, { log: quiet, retryBaseMs: 5, busyBaseMs: 5, idleCheckMs: 10 });

test('the OpenCode adapter keeps to the contract and offers what its API supports', async () => {
  const a = make('http://127.0.0.1:9');
  assert.equal(a.id, 'opencode');
  assert.equal(a.name, 'OpenCode');
  assert.deepEqual([...a.capabilities].sort(), ['fork', 'remove', 'rename', 'sessionInfo', 'steer']);
  assert.equal(typeof a.useMcp, 'function');
  const c = AGENT_CONNECTIONS.opencode;
  assert.deepEqual(c.fields.map((f) => f.name), ['url', 'key']);
  assert.equal(c.runCredential, false);
  assert.equal(c.joinsItself, true);
  assert.equal(limitedByRules('opencode'), true);
  assert.match(c.joinHelp({ url: 'http://app/mcp', name: 'techteamup', tokenVar: 'T' }).join('\n'), /nothing to do[\s\S]*"url": "http:\/\/app\/mcp"[\s\S]*\{env:T\}/);
});

test('connection test: a real call that proves the password', async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const c = AGENT_CONNECTIONS.opencode;
  assert.deepEqual(await c.test({ url: oc.url, key: PASSWORD }), { ok: true, message: 'OpenCode answered (version 1.19.6).' });
  assert.match((await c.test({ url: oc.url, key: 'wrong' })).message, /did not accept that password/);
  assert.match((await c.test({ url: oc.url, key: '' })).message, /needs its password/);
  const down = await c.test({ url: 'http://127.0.0.1:9', key: PASSWORD });
  assert.equal(down.ok, false);
  assert.match(down.message, /OpenCode did not answer/);
});

test("sessions: the app's id is kept in OpenCode's metadata, so creating twice or after a restart finds the same one", async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  const id = 'ttu-task-11111111-2222-3333-4444-555555555555';
  assert.equal(await a.createSession('Check prices', { id }), id);
  assert.equal(await a.createSession('Check prices', { id }), id);
  assert.equal(oc.st.sessions.size, 1);
  const s = [...oc.st.sessions.values()][0];
  assert.deepEqual(s.metadata, { ttu_id: id });
  assert.deepEqual(s.permission, [{ permission: 'question', pattern: '*', action: 'deny' }]);
  // A new adapter (the app restarted) knows nothing yet and finds it by its metadata.
  const b = make(oc.url);
  assert.equal(await b.createSession('Check prices', { id }), id);
  assert.equal(oc.st.sessions.size, 1);
  await b.renameSession(id, 'SC-1 Check prices');
  assert.equal(s.title, 'SC-1 Check prices');
  const info = await b.session(id);
  assert.equal(info.title, 'SC-1 Check prices');
  assert.equal(typeof info.started_at, 'number');
  // Fork: a copy under a new app id.
  const runId = await b.startRun({ input: 'hello', sessionId: id, instructions: 'rules' });
  await until(async () => (await b.getRun(runId)).status === 'completed');
  const fid = 'ttu-task-fork';
  assert.equal(await b.forkSession(id, { id: fid, title: 'Forked' }), fid);
  assert.equal((await b.messages(fid)).length, (await b.messages(id)).length);
  await b.deleteSession(fid);
  const e = await b.messages(fid).catch((x) => x);
  assert.equal(isSessionGone(e), true);
});

test("a run: the rules go as OpenCode's system prompt, never as the owner's words; events, state and conversation read back", async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  const id = 'ttu-task-run';
  await a.createSession('T', { id });
  oc.st.hold = true;
  const runId = await a.startRun({ input: 'Please check prices', sessionId: id, instructions: 'TechTeamUp rules here', idempotencyKey: 'k1' });
  assert.match(runId, /^ses_\w+\.r[0-9a-f]{24}$/);
  assert.equal(oc.st.prompts.length, 1);
  assert.equal(oc.st.prompts[0].system, 'TechTeamUp rules here');
  assert.equal(oc.st.prompts[0].parts[0].text, 'Please check prices');
  // The same idempotency key never sends the prompt twice.
  assert.equal(await a.startRun({ input: 'Please check prices', sessionId: id, instructions: 'TechTeamUp rules here', idempotencyKey: 'k1' }), runId);
  assert.equal(oc.st.prompts.length, 1);
  assert.equal((await a.getRun(runId)).status, 'running');
  const events = [];
  const ac = new AbortController();
  const streaming = a.streamRun(runId, (e) => events.push(e), ac.signal);
  await until(() => oc.st.clients.size === 1);
  oc.release(oc.st.prompts[0].sid);
  await streaming;
  const names = events.map((e) => e.event);
  assert.deepEqual(names, ['tool.started', 'tool.completed', 'message.delta', 'run.completed']);
  assert.equal(events[0].tool, 'bash');
  assert.equal(events[0].preview, '{"command":"echo hi"}');
  assert.ok(events.every((e, i) => Number.isInteger(e.seq) && (i === 0 || e.seq > events[i - 1].seq) && e.timestamp > 1e9));
  assert.equal(events.at(-1).output, 'Done: Please check prices');
  assert.deepEqual(await a.getRun(runId), { status: 'completed', output: 'Done: Please check prices' });
  const msgs = await a.messages(id);
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(msgs[0].content, 'Please check prices');
  assert.ok(!JSON.stringify(msgs).includes('TechTeamUp rules here'), 'the rules never show as said');
  assert.equal(msgs[1].tool_calls[0].function.name, 'bash');
  assert.equal(msgs[1].tool_calls[0].function.arguments, '{"command":"echo hi"}');
  assert.equal(msgs[2].tool_call_id, msgs[1].tool_calls[0].id);
  assert.equal(msgs[2].tool_name, 'bash');
  assert.equal(msgs[2].content, 'hi\n');
  assert.ok(msgs.every((m) => m.timestamp > 1e9 && m.timestamp < 1e11), 'timestamps in seconds');
  assert.equal((await a.lastMessage(id)).content, 'Done: Please check prices');
  assert.deepEqual((await a.recentMessages(id, 2)).map((m) => m.role), ['assistant', 'tool']);
  // A stream opened after the run ended says so at once.
  const late = [];
  await a.streamRun(runId, (e) => late.push(e), new AbortController().signal, events.at(-1).seq);
  assert.equal(late[0].event, 'run.completed');
  assert.ok(late[0].seq > events.at(-1).seq);
});

test('a run that ends the moment the stream connects still gives its steps and words before its end', async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  const id = 'ttu-task-race';
  await a.createSession('T', { id });
  oc.st.hold = true;
  const runId = await a.startRun({ input: 'Please check prices', sessionId: id, instructions: '' });
  // The run ends just after the stream is connected and before its first check reads the session:
  // its events are on the stream, and the session already reads completed.
  oc.st.onConnect = () => {
    oc.st.onConnect = null;
    oc.release(oc.st.prompts[0].sid);
  };
  const events = [];
  await a.streamRun(runId, (e) => events.push(e), new AbortController().signal);
  assert.deepEqual(events.map((e) => e.event), ['tool.started', 'tool.completed', 'message.delta', 'run.completed']);
  assert.equal(events[0].tool, 'bash');
  assert.equal(events[0].preview, '{"command":"echo hi"}');
  assert.equal(events[2].delta, 'Done: Please check prices');
  assert.equal(events[3].output, 'Done: Please check prices');
  assert.ok(events.every((e, i) => Number.isInteger(e.seq) && (i === 0 || e.seq > events[i - 1].seq) && e.timestamp > 1e9));
  // Reopened after all of them were had: only the end.
  const after = [];
  await a.streamRun(runId, (e) => after.push(e), new AbortController().signal, events.at(-1).seq);
  assert.deepEqual(after.map((e) => e.event), ['run.completed']);
});

test('Stop ends the running turn as cancelled; Send now reaches a busy turn and is refused once it has ended', async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  await a.createSession('T', { id: 'ttu-task-s' });
  oc.st.hold = true;
  const r1 = await a.startRun({ input: 'slow work', sessionId: 'ttu-task-s', instructions: 'rules A' });
  await a.steerRun(r1, 'and also the delivery cost');
  const steer = oc.st.prompts[1];
  assert.equal(steer.system, 'rules A', 'Send now carries the run\'s rules');
  assert.equal(steer.parts[0].metadata.ttu_steer, r1.split('.')[1]);
  assert.equal((await a.getRun(r1)).status, 'running');
  await a.stopRun(r1);
  assert.equal((await a.getRun(r1)).status, 'cancelled');
  const e = await a.steerRun(r1, 'too late').catch((x) => x);
  assert.equal(e.status, 409);
  // The steered words are in the conversation as the owner's, at the point they were sent.
  assert.deepEqual((await a.messages('ttu-task-s')).filter((m) => m.role === 'user').map((m) => m.content), ['slow work', 'and also the delivery cost']);
  await a.stopRun(r1); // safe once ended
});

test('a new turn waits for the session to be idle, so it never joins the turn already running', async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = createAgent({ AGENT: 'opencode', AGENT_URL: oc.url, AGENT_KEY: PASSWORD }, { log: quiet, idleCheckMs: 10 });
  await a.createSession('T', { id: 'ttu-task-q' });
  oc.st.hold = true;
  const r1 = await a.startRun({ input: 'first', sessionId: 'ttu-task-q', instructions: '' });
  let waited = false;
  const second = a.startRun({ input: 'second', sessionId: 'ttu-task-q', instructions: '', onWait: () => { waited = true; } });
  await until(() => waited);
  assert.equal(oc.st.prompts.length, 1, 'not sent while the first turn runs');
  oc.st.hold = false;
  oc.release(oc.st.prompts[0].sid);
  const r2 = await second;
  assert.notEqual(r2, r1);
  assert.equal(oc.st.prompts.length, 2);
  assert.equal((await a.getRun(r1)).status, 'completed');
  await until(async () => (await a.getRun(r2)).status === 'completed');
});

test("TechTeamUp's tools are added to OpenCode through its API, and again after OpenCode restarts", async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  let token = 'mcp-key-1';
  a.useMcp(() => ({ url: 'http://127.0.0.1:3172/mcp', token }));
  await until(() => oc.st.mcpAdds.length === 1);
  assert.deepEqual(oc.st.mcpAdds[0], { name: 'techteamup', config: { type: 'remote', url: 'http://127.0.0.1:3172/mcp', headers: { Authorization: 'Bearer mcp-key-1' }, oauth: false, enabled: true } });
  await a.createSession('T', { id: 'ttu-task-m' });
  await a.startRun({ input: 'x', sessionId: 'ttu-task-m', instructions: '' });
  assert.equal(oc.st.mcpAdds.length, 1, 'still there: not added again');
  oc.st.mcp = {}; // OpenCode restarted: servers added through the API are gone
  await a.startRun({ input: 'y', sessionId: 'ttu-task-m', instructions: '' });
  assert.equal(oc.st.mcpAdds.length, 2);
  token = 'mcp-key-2'; // the key replaced in Admin settings > Agents
  await a.startRun({ input: 'z', sessionId: 'ttu-task-m', instructions: '' });
  assert.equal(oc.st.mcpAdds.at(-1).config.headers.Authorization, 'Bearer mcp-key-2');
});

test('errors: OpenCode down is unreachable, a missing conversation is gone, not connected waits', async (t) => {
  const down = make('http://127.0.0.1:9');
  const e = await down.messages('ses_abc').catch((x) => x);
  assert.equal(isUnreachable(e), true);
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const a = make(oc.url);
  const g = await a.messages('ttu-task-never').catch((x) => x);
  assert.equal(isSessionGone(g), true);
  const s = await a.startRun({ input: 'x', sessionId: 'ttu-task-never', instructions: '', priority: 'owner' }).catch((x) => x);
  assert.equal(s.gone, true);
  const none = createAgent({ AGENT: 'opencode' }, { log: quiet });
  assert.equal((await none.messages('x').catch((x) => x)).notConnected, true);
});

test('message and run-state mapping: steps between words, failures, a turn cut short', () => {
  const t = 1_796_000_000_000;
  const list = [
    { info: { id: 'm1', role: 'user', time: { created: t }, system: 'rules' }, parts: [{ id: 'p1', type: 'text', text: 'go', metadata: { ttu_run: 'rA' } }] },
    { info: { id: 'm2', role: 'assistant', time: { created: t + 1, completed: t + 9 }, finish: 'stop' }, parts: [
      { id: 'p2', type: 'step-start' },
      { id: 'p3', type: 'reasoning', text: 'thinking' },
      { id: 'p4', type: 'text', text: 'Looking now.', time: { start: t + 2 } },
      { id: 'p5', type: 'tool', tool: 'read', callID: 'c1', state: { status: 'completed', input: { path: 'a' }, output: 'A', time: { start: t + 3, end: t + 4 } } },
      { id: 'p6', type: 'tool', tool: 'bash', callID: 'c2', state: { status: 'error', input: { command: 'x' }, error: 'no such command', time: { start: t + 3, end: t + 5 } } },
      { id: 'p7', type: 'text', text: 'All done.', time: { start: t + 6 } },
    ] },
  ];
  const chat = toChat(list);
  assert.deepEqual(chat.map((m) => [m.role, m.content]), [['user', 'go'], ['assistant', 'Looking now.'], ['tool', 'A'], ['tool', 'Error: no such command'], ['assistant', 'All done.']]);
  assert.deepEqual(chat[1].tool_calls.map((c) => c.id), ['c1', 'c2']);
  assert.equal(toChat([{ info: { id: 'x', role: 'assistant', time: { created: t } }, parts: [{ id: 'q', type: 'tool', tool: 'techteamup_task_update', callID: 'c9', state: { status: 'completed', input: {}, output: '{}', time: { start: t, end: t } } }] }])[0].tool_calls[0].function.name, 'mcp__techteamup__task_update');
  const span = runSpan(list, 'rA');
  assert.equal(span.length, 2);
  assert.equal(runSpan(list, 'rB'), null);
  assert.deepEqual(runState(span, false, { now: t + 10 }), { status: 'completed', output: 'Looking now.\n\nAll done.' });
  assert.equal(runState(span, true).status, 'running');
  const failed = [list[0], { info: { id: 'm3', role: 'assistant', time: { created: t + 1 }, error: { name: 'APIError', data: { message: 'rate limit exceeded' } } }, parts: [] }];
  assert.deepEqual(runState(failed, false), { status: 'failed', error: 'rate limit exceeded', output: '' });
  const cut = [list[0], { info: { id: 'm4', role: 'assistant', time: { created: t + 1 }, finish: 'tool-calls' }, parts: [] }];
  assert.equal(runState(cut, false).status, 'unknown');
  assert.equal(runState(null, false, { startedAt: t, now: t + 1000 }).status, 'running');
  assert.equal(runState(null, false, { startedAt: t, now: t + 60_000 }).status, 'unknown');
  // A later prompt that is not a Send now for this run ends its part of the session.
  const next = [...list, { info: { id: 'm5', role: 'user', time: { created: t + 20 } }, parts: [{ type: 'text', text: 'next', metadata: { ttu_run: 'rB' } }] }];
  assert.equal(runSpan(next, 'rA').length, 2);
});

test('an OpenCode agent runs a task end to end: session, first run with the rules, its words, the next turn', async (t) => {
  const oc = await fakeOpenCode();
  t.after(oc.close);
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = make(oc.url);
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 20 }));
  t.after(() => tasks.stop());
  oc.st.hold = true;
  const r = await tasks.create({ brand: 'SC', project: 'Content', title: 'Check prices', brief: 'Please check prices' });
  const task = getTask(db, r.ref);
  assert.match(task.session_id, /^ttu-task-/);
  const ses = [...oc.st.sessions.values()].find((s) => s.metadata?.ttu_id === task.session_id);
  assert.ok(ses, 'the session carries the task id');
  assert.equal(oc.st.prompts.length, 1);
  assert.equal(oc.st.prompts[0].parts[0].text, 'Please check prices');
  assert.match(oc.st.prompts[0].system, /Check prices/);
  const runId = db.prepare('SELECT run_id FROM task_runs').get().run_id;
  tasks.update(r.ref, { status: 'waiting', ...WAIT() });
  oc.release(ses.id);
  await until(() => db.prepare('SELECT status FROM task_runs WHERE run_id = ?').get(runId).status === 'completed');
  assert.equal((await adapter.lastMessage(task.session_id)).content, 'Done: Please check prices');
  oc.st.hold = false;
  await tasks.message(r.ref, 'and the delivery cost');
  await until(() => oc.st.prompts.length === 2);
  assert.equal(oc.st.prompts[1].sid, ses.id);
  assert.equal(oc.st.prompts[1].parts[0].text, 'and the delivery cost');
});
