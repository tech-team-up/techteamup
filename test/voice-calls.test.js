import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createApp } from '../src/server.js';
import { answerText, createVoice, conversation, repliesSince, RESUME_MS, VIA } from '../src/voice.js';
import { callLogHtml, setCalls, taskTop } from '../src/views.js';
import { ensureTag, getTask } from '../src/db.js';
import { TOKEN_SCHEMA } from '../src/tokens.js';
import { quiet, setup, until } from './helpers.js';

// Voice calls. The voice service (voice/server.py) is the far end of the call socket and
// the only caller of /api/voice/*; here a stand-in plays its part.

async function appWith(t, { token = 'vtok', serviceUrl = 'http://127.0.0.1:9', auth = null } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, url: serviceUrl, token, log: quiet });
  const app = createApp({ voice, db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  voice.attach(server);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, voice, base: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

const key = { authorization: 'Bearer vtok', 'content-type': 'application/json' };

test('what the voice is told: the latest of the conversation, owner and assistant, no steps', () => {
  const msgs = [
    { role: 'user', content: 'Book the van for Friday', timestamp: 1 },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: '{}' } }], timestamp: 2 },
    { role: 'tool', tool_call_id: 'c1', content: 'ok', timestamp: 3 },
    { role: 'assistant', content: 'Booked for Friday at 9.', timestamp: 4 },
    { role: 'user', content: '[Relayed from Voice call] "Is it the big van?"', timestamp: 5 },
  ];
  const c = conversation(msgs);
  assert.equal(c.length, 3);
  assert.deepEqual(c[1], { who: 'Assistant', text: 'Booked for Friday at 9.' });
  assert.match(c[2].who, /relayed from Voice call/);
  assert.deepEqual(repliesSince(msgs, 3000).map((r) => r.text), ['Booked for Friday at 9.']);
  assert.deepEqual(repliesSince(msgs, 4000), []);
});

test('the voice API needs the voice key; with it, the task, sending to it and the call lines work', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'Book the van', start: false });
  const ref = 'SC-1';
  assert.equal((await fetch(`${a.base}/api/voice/${ref}/context`)).status, 401);
  assert.equal((await fetch(`${a.base}/api/voice/${ref}/context`, { headers: { authorization: 'Bearer nope' } })).status, 401);
  const ctxRes = await fetch(`${a.base}/api/voice/${ref}/context`, { headers: key });
  assert.equal(ctxRes.status, 200);
  const c = await ctxRes.json();
  assert.equal(c.title, 'Van booking');
  assert.equal(c.status_label, 'Working');
  assert.ok(Array.isArray(c.thread));
  assert.equal((await fetch(`${a.base}/api/voice/NOPE-9/context`, { headers: key })).status, 404);

  // The owner's request from the call goes to the task as their message, relayed from the call.
  const runs = a.adapter.runs.length;
  const sent = await fetch(`${a.base}/api/voice/${ref}/send`, { method: 'POST', headers: key, body: JSON.stringify({ text: 'Alex said: "check the van is booked"', call: 1 }) });
  assert.equal(sent.status, 200);
  await until(() => a.adapter.runs.length > runs, 3000);
  const input = a.adapter.runs.at(-1).input;
  assert.match(typeof input === 'string' ? input : input[0].content[0].text, new RegExp(`^\\[Relayed from ${VIA}\\] Alex said: "check the van is booked"`));

  // Lines said on a call are kept and show in the task's conversation as one call.
  const call = a.voice.start(getTask(a.db, ref).id);
  for (const [who, text] of [['owner', 'Is the van booked?'], ['assistant', 'Checking now.']]) {
    const r = await fetch(`${a.base}/api/voice/calls/${call}/lines`, { method: 'POST', headers: key, body: JSON.stringify({ who, text, at: Date.now() }) });
    assert.equal(r.status, 200);
  }
  assert.equal((await fetch(`${a.base}/api/voice/calls/${call}/lines`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"who":"owner","text":"x"}' })).status, 401);
  a.voice.end(call);
  const calls = a.voice.callsFor(getTask(a.db, ref).id);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].lines.map((l) => l.text), ['Is the van booked?', 'Checking now.']);
  const page = await (await fetch(`${a.base}/t/${ref}`)).text();
  assert.match(page, /class="t-sys t-call"/);
  assert.match(page, /Voice call, 1 min/);
  assert.match(page, /Is the van booked\?/);
});

test('replies wait for the task: a reply that lands while waiting comes straight back', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'Book the van', start: false });
  const task = getTask(a.db, 'SC-1');
  const since = Date.now();
  const waiting = fetch(`${a.base}/api/voice/SC-1/replies?since=${since}&wait=10`, { headers: key }).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 150));
  a.adapter.messagesBySession[task.session_id] = [{ role: 'assistant', content: 'The van is booked for Friday.', timestamp: (Date.now() + 5) / 1000 }];
  a.tasks.hub.emit(`task:${task.id}`, { type: 'run_end' });
  const d = await waiting;
  assert.deepEqual(d.replies.map((r) => r.text), ['The van is booked for Friday.']);
  assert.equal(d.task.title, 'Van booking');
});

test('the call socket: refused without a login, passed through to the voice service with its key once signed in', async (t) => {
  // A stand-in voice service: reads the upgrade it is sent and accepts it.
  const got = [];
  const svc = net.createServer((s) => {
    s.once('data', (d) => {
      got.push(d.toString());
      s.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    });
  });
  await new Promise((r) => svc.listen(0, '127.0.0.1', r));
  t.after(() => svc.close());
  const signedIn = new Set(['good']);
  const auth = {
    middleware: (req, res, next) => next(),
    session: (req) => (signedIn.has((req.headers.cookie || '').replace('ttu=', '')) ? { email: 'o@x' } : null),
    sameOrigin: (req) => new URL(req.headers.origin).host === req.headers.host,
  };
  const a = await appWith(t, { serviceUrl: `http://127.0.0.1:${svc.address().port}`, auth });
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'b', start: false });
  const upgrade = (cookie, origin = `http://127.0.0.1:${a.port}`, path = '/t/SC-1/call') =>
    new Promise((resolve) => {
      const s = net.connect(a.port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${a.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${origin}\r\nCookie: ttu=${cookie}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
      s.once('data', (d) => {
        resolve(d.toString().split('\r\n')[0]);
        s.destroy();
      });
    });
  assert.match(await upgrade('bad'), /401/);
  assert.match(await upgrade('good', 'https://evil.example'), /401/);
  assert.match(await upgrade('good', undefined, '/t/SC-99/call'), /404/);
  assert.match(await upgrade('good', undefined, '/t/ABC2-1/call'), /404/);
  assert.equal(got.length, 0, 'nothing reached the voice service');
  assert.match(await upgrade('good'), /101/);
  assert.match(got[0], /^GET \/call\?ref=SC-1&call=1 HTTP\/1\.1/);
  assert.match(got[0], /X-Voice-Token: vtok/);
  // The socket closing is the line dropping, not the end of the call.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(a.db.prepare('SELECT ended_at FROM calls WHERE id = 1').get().ended_at, null);
  // The page comes back with ?resume=<id>: the same call carries on, and the service is told.
  assert.match(await upgrade('good', undefined, '/t/SC-1/call?resume=1'), /101/);
  assert.match(got[1], /^GET \/call\?ref=SC-1&call=1&resume=1 HTTP\/1\.1/);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM calls').get().n, 1);
  // Resuming another task's call, or one long over, starts a new call instead.
  a.db.prepare('UPDATE calls SET ended_at = ? WHERE id = 1').run(Date.now() - 6 * 60_000);
  assert.match(await upgrade('good', undefined, '/t/SC-1/call?resume=1'), /101/);
  assert.match(got[2], /^GET \/call\?ref=SC-1&call=2 HTTP\/1\.1/);
  // The voice service says when the owner hung up.
  assert.equal((await fetch(`${a.base}/api/voice/calls/2/end`, { method: 'POST', headers: key, body: '{}' })).status, 200);
  assert.ok(a.db.prepare('SELECT ended_at FROM calls WHERE id = 2').get().ended_at);
  // A workspace whose letters were taken has a number in its key: its tasks are called the same way,
  // and the voice is told the key, so it never says one aloud.
  for (const name of ['Acme Bread Cafe', 'Acorn Bike Club']) ensureTag(a.db, name, 'brand');
  await a.tasks.create({ brand: 'Acorn Bike Club', title: 'Mend the trailer', brief: 'b', start: false });
  assert.match(await upgrade('good', undefined, '/t/ABC2-1/call'), /101/);
  assert.match(got[3], /^GET \/call\?ref=ABC2-1&call=3 HTTP/);
  assert.deepEqual((await fetch(`${a.base}/api/voice/ABC2-1/context`, { headers: key }).then((r) => r.json())).ref_keys, ['ABC2']);
});

test('a call whose line stays down ends after RESUME_MS; one with its line up, or back in time, does not', async (t) => {
  let clock = Date.now();
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const voice = createVoice({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, url: 'http://127.0.0.1:9', token: 'vtok', log: quiet, now: () => clock });
  t.after(() => voice.stop());
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'b', start: false });
  const id = voice.start(getTask(ctx.db, 'SC-1').id); // open from before a restart: counted from the start
  clock += RESUME_MS - 1000;
  voice.sweep();
  assert.equal(ctx.db.prepare('SELECT ended_at FROM calls WHERE id = ?').get(id).ended_at, null);
  clock += 2000;
  voice.sweep();
  assert.ok(ctx.db.prepare('SELECT ended_at FROM calls WHERE id = ?').get(id).ended_at);
});

test('words from a call never cut the going turn short, even with stop words; they go into it', async (t) => {
  const a = await appWith(t);
  const h = a.adapter;
  h.stops = [];
  h.steers = [];
  h.stopRun = async (id) => {
    h.stops.push(id);
    h.status[id] = { status: 'cancelled' };
  };
  h.steerRun = async (id, text) => h.steers.push([id, text]);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Hosting tidy', brief: 'Plan' });
  await until(() => a.tasks.activeRun(getTask(a.db, 'SC-1').id));
  const r = await fetch(`${a.base}/api/voice/SC-1/send`, { method: 'POST', headers: key, body: JSON.stringify({ text: 'Alex said: "we should stop hosting the ones who don\'t pay"', call: 1 }) });
  assert.equal(r.status, 200);
  await until(() => h.steers.length === 1);
  await new Promise((res) => setTimeout(res, 100));
  assert.deepEqual(h.stops, [], 'the turn went on');
  assert.equal(h.steers[0][0], 'run_1');
  assert.match(h.steers[0][1], /stop hosting/);
  // The same words typed by the owner in the app still cut the turn short (unchanged).
  await a.tasks.message('SC-1', 'stop the emails');
  await until(() => h.stops.length === 1);
});

test('on a call the owner can pause, resume, answer and approve tasks; each shows in its task', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Quote for Acme', brief: 'Quote', start: false });
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Email to Jordan', brief: 'Email', start: false });
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'New banner', brief: 'Banner', start: false });
  const chat = await a.tasks.ensureChat(null);
  const call = a.voice.start(chat.id);
  const act = (body) => fetch(`${a.base}/api/voice/${chat.ref}/act`, { method: 'POST', headers: key, body: JSON.stringify({ call, ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

  // Answer: "go ahead" on a task offering an action is its Go ahead button.
  await a.tasks.update('SC-2', { status: 'needs_you', needs: 'Approve the email to Jordan', context: 'Body...', action: 'Send the email' });
  const runs = a.adapter.runs.length;
  const ans = await act({ kind: 'answer', to: 'SC-2', answer: 'Yes go ahead' });
  assert.equal(ans.status, 200, JSON.stringify(ans));
  await until(() => a.adapter.runs.length > runs);
  const input = a.adapter.runs.at(-1).input;
  assert.match(typeof input === 'string' ? input : input[0].content[0].text, /^\[Relayed from Voice call\] Go ahead: Send the email/);
  // An answer naming one of the offered answers is that answer.
  await a.tasks.update('SC-1', { status: 'needs_you', needs: 'Which price?', options: ['£400', '£500'] });
  const ans2 = await act({ kind: 'answer', to: 'SC-1', answer: '500' });
  assert.equal(ans2.status, 200);
  assert.match(ans2.text, /Answered "Quote for Acme": £500/); // said "500", the offered answer is "£500"
  // Nothing to answer on a task not waiting on him.
  assert.equal((await act({ kind: 'answer', to: 'SC-3', answer: 'yes' })).status, 409);

  // Pause and resume.
  const p = await act({ kind: 'pause', to: 'SC-3' });
  assert.equal(p.status, 200, JSON.stringify(p));
  assert.ok(getTask(a.db, 'SC-3').paused_at);
  assert.equal(p.task.paused, true);
  assert.equal((await act({ kind: 'resume', to: 'SC-3' })).status, 200);
  assert.ok(!getTask(a.db, 'SC-3').paused_at);

  // Approve a task ready for review: Done. Not one that isn't.
  // The voice asks first and approves once the owner says yes aloud (the call's own words).
  await a.tasks.update('SC-3', { status: 'review', result: 'Banner live', purpose: 'A banner', next_step: 'nothing' });
  const ask = await act({ kind: 'approve', to: 'SC-3' });
  assert.equal(ask.status, 409);
  assert.match(ask.error, /Approve New banner\? It becomes Done/);
  // The result is replaced while the voice waits for the answer: that yes was to the first one.
  await a.tasks.update('SC-3', { status: 'review', result: 'Banner taken down again', purpose: 'A banner', next_step: 'nothing' });
  a.db.prepare('INSERT INTO call_lines (call_id, who, text, at) VALUES (?, ?, ?, ?)').run(call, 'owner', 'Yes', Date.now());
  assert.equal((await act({ kind: 'approve', to: 'SC-3', confirmed: true })).status, 409);
  assert.equal(getTask(a.db, 'SC-3').status, 'review');
  a.db.prepare("DELETE FROM call_lines WHERE text = 'Yes'").run();
  a.db.prepare('INSERT INTO call_lines (call_id, who, text, at) VALUES (?, ?, ?, ?)').run(call, 'owner', 'Yes', Date.now() + 1);
  assert.equal((await act({ kind: 'approve', to: 'SC-3', confirmed: true })).status, 200);
  assert.equal(getTask(a.db, 'SC-3').status, 'done');
  assert.equal((await act({ kind: 'approve', to: 'SC-1' })).status, 409);
  assert.equal((await act({ kind: 'explode', to: 'SC-1' })).status, 400);
  assert.equal((await act({ kind: 'pause' })).status, 404, 'the chat itself is not a task');

  // The call remembers what it touched, for its cost.
  assert.deepEqual(JSON.parse(a.db.prepare('SELECT touched FROM calls WHERE id = ?').get(call).touched).sort(), [getTask(a.db, 'SC-1').id, getTask(a.db, 'SC-2').id, getTask(a.db, 'SC-3').id].sort());
  // The transcript so far, for a voice service picking the call up again.
  a.db.prepare('INSERT INTO call_lines (call_id, who, text, at) VALUES (?, ?, ?, ?)').run(call, 'owner', 'Pause the banner', Date.now());
  assert.deepEqual((await (await fetch(`${a.base}/api/voice/calls/${call}/lines`, { headers: key })).json()).lines.map((l) => l.text), ['Yes', 'Pause the banner']);
  assert.match((await (await fetch(`${a.base}/api/voice/calls/${call}/cost`, { headers: key })).json()).text, /^\$0(\.\d+)? so far$/);
});

test('a call gets the whole question set and can answer any question by its number', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Journalist answer bank', brief: 'Answers', start: false });
  a.tasks.update('SC-1', { status: 'needs_you', needs: '3 journalist answers', questions: [
    { question: 'Best low-cost way to stand out?' },
    { question: 'Most common stand mistake?', options: ['Clutter', 'No lighting'] },
    { question: 'One lead capture tip?' },
  ] });
  const chat = await a.tasks.ensureChat(null);
  const call = a.voice.start(chat.id);
  // The look-up and the task's own context carry every question with where it stands.
  const found = await (await fetch(`${a.base}/api/voice/lookup?q=journalist%20answer%20bank`, { headers: key })).json();
  const qs = found.tasks[0].questions;
  assert.equal(qs.items.length, 3);
  assert.equal(qs.on_screen, 1);
  assert.deepEqual(qs.items[1].options, ['Clutter', 'No lighting']);
  const ctx = await (await fetch(`${a.base}/api/voice/SC-1/context`, { headers: key })).json();
  assert.equal(ctx.questions.items.length, 3);
  // Answering question 3 while 1 is on screen answers 3, and 1 stays open.
  const act = (body) => fetch(`${a.base}/api/voice/${chat.ref}/act`, { method: 'POST', headers: key, body: JSON.stringify({ call, to: 'SC-1', kind: 'answer', ...body }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
  const r3 = await act({ answer: 'Use a spin the wheel', question: 3 });
  assert.equal(r3.status, 200, JSON.stringify(r3));
  assert.match(r3.text, /question 3 of 3/);
  const rows = a.db.prepare('SELECT n, answer FROM questions ORDER BY n').all();
  assert.equal(rows.find((q) => q.n === 3).answer, 'Use a spin the wheel');
  assert.equal(rows.find((q) => q.n === 1).answer, null);
  // A number that isn't in the set is refused with a plain reason.
  assert.equal((await act({ answer: 'x', question: 9 })).status, 409);
  // The on-screen one is answered without a number, as before.
  const r1 = await act({ answer: 'Good graphics and LED' });
  assert.match(r1.text, /question 1 of 3/);
  // A request sent from the call while questions are open is not an answer: it reaches the
  // session now and the open questions stay as they are.
  const runs = a.adapter.runs.length;
  const sent = await fetch(`${a.base}/api/voice/${chat.ref}/send`, { method: 'POST', headers: key, body: JSON.stringify({ call, to: 'SC-1', text: 'Draft answers to all of them for me to approve' }) });
  assert.equal(sent.status, 200);
  assert.equal(a.db.prepare('SELECT answer FROM questions WHERE n = 2').get().answer, null);
  assert.equal(getTask(a.db, 'SC-1').status, 'needs_you');
  await until(() => a.adapter.runs.length > runs);
  const input = a.adapter.runs.at(-1).input;
  assert.match(typeof input === 'string' ? input : input[0].content[0].text, /not an answer to one of them[\s\S]*Draft answers to all of them/);
});

test('a question on screen is what an answer on the call answers', () => {
  const t = { status: 'needs_you', action: '', options: '[]' };
  assert.equal(answerText(t, 'the second one', ['First one', 'The second one']), 'The second one');
  assert.equal(answerText({ ...t, action: 'Send it' }, "I'll do it"), "I'll do it myself: Send it");
  assert.equal(answerText({ ...t, action: 'Send it' }, 'Okay'), 'Go ahead: Send it');
  assert.equal(answerText(t, 'Make it Thursday instead'), 'Make it Thursday instead');
});

test("a call's cost is its own use: the work it sends to tasks is counted on those tasks, not on the call", async (t) => {
  const a = await appWith(t);
  a.db.exec(TOKEN_SCHEMA);
  a.db.prepare('INSERT INTO model_prices (model, input, output, cache_read, cache_write, updated_at) VALUES (?, 4, 20, 0.2, 5, 0)').run('claude-opus-5-5');
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Other task', brief: 'b', start: false });
  const chat = await a.tasks.ensureChat(null);
  const other = getTask(a.db, 'SC-1');
  const call = a.voice.start(chat.id);
  const t0 = Date.now();
  a.db.prepare('UPDATE calls SET touched = ?, ended_at = ? WHERE id = ?').run(JSON.stringify([other.id]), t0 + 60000, call);
  a.db.prepare("INSERT INTO task_runs (run_id, task_id, kind, input, created_at, ended_at, status) VALUES ('r9', ?, 'message', 'x', ?, ?, 'completed')").run(other.id, t0 + 1000, t0 + 3000);
  a.db.prepare("INSERT INTO token_calls (ts, day, session_id, kind, model, input, output, cache_read, cache_write) VALUES (?, '2026-11-19', ?, 'main', 'claude-opus-5-5', 1000, 0, 0, 0)").run((t0 + 2000) / 1000, other.session_id);
  assert.equal(a.voice.usageOf(a.db.prepare('SELECT * FROM calls WHERE id = ?').get(call)).cost, 0);
  const r = await fetch(`${a.base}/api/voice/calls/${call}/usage`, { method: 'POST', headers: key, body: JSON.stringify({ model: 'claude-haiku-5-5', turns: 1, input: 100, output: 10, cache_read: 0, cache_write: 0, stt_paid_s: 60, models: { 'claude-haiku-5-5': { input: 100, output: 10, cache_read: 0, cache_write: 0 } } }) });
  assert.equal(r.status, 200);
  const u = a.voice.usageOf(a.db.prepare('SELECT * FROM calls WHERE id = ?').get(call));
  assert.equal(u.work, undefined);
  assert.ok(Math.abs(u.cost - 0.0078) < 1e-9, String(u.cost)); // one minute heard at list price; the model on a login
});

test('the Call button rings once the voice service is set up, and shows dimmed before; a call shows its words folded', () => {
  const t = { ref: 'SC-1', title: 'Van', status: 'working', summary: '', tags: '[]' };
  setCalls(false);
  assert.match(taskTop(t, { running: false, options: [] }), /<button type="button" class="call-btn call-off" data-call data-call-off /);
  setCalls(true);
  assert.match(taskTop(t, { running: false, options: [] }), /<button type="button" class="call-btn" data-call data-who/);
  setCalls(false);
  const html = callLogHtml({ started_at: 0, ended_at: 150_000, lines: [{ who: 'owner', text: 'Hi <there>' }, { who: 'assistant', text: 'Hello', cut: 1 }] });
  assert.match(html, /Voice call, 3 min/);
  assert.match(html, /Hi &lt;there&gt;/);
  assert.match(html, /Hello …/);
});

test('a call shows what the call itself cost: hearing, speaking and the voice model, part by part', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'b', start: false });
  const task = getTask(a.db, 'SC-1');
  const call = a.voice.start(task.id);
  const t0 = Date.now();
  // The voice service reports after each turn; the last report stands. The model was reached with a login.
  for (const turns of [1, 2]) {
    const r = await fetch(`${a.base}/api/voice/calls/${call}/usage`, { method: 'POST', headers: key, body: JSON.stringify({ model: 'claude-haiku-5-5', turns, input: 10000, output: 200, cache_read: 0, cache_write: 0, stt_s: 0, tts_s: 1.2, heard_s: 8, spoken_s: 12, stt_paid_s: 402, tts_chars: 1966, models: { 'claude-haiku-5-5': { input: 10000, output: 200, cache_read: 0, cache_write: 0 } } }) });
    assert.equal(r.status, 200);
  }
  a.db.prepare('UPDATE calls SET ended_at = ? WHERE id = ?').run(t0 + 60000, call);
  const u = a.voice.usageOf(a.db.prepare('SELECT * FROM calls WHERE id = ?').get(call));
  assert.equal(u.voice.turns, 2);
  assert.equal(u.voice.on_plan, true);
  assert.ok(Math.abs(u.cost - (402 / 60 * 0.0078 + 1.966 * 0.04)) < 1e-9, String(u.cost));
  a.db.prepare('INSERT INTO call_lines (call_id, who, text, at) VALUES (?, ?, ?, ?)').run(call, 'owner', 'Hello', t0);
  const page = await (await fetch(`${a.base}/t/SC-1`)).text();
  assert.match(page, /class="call-use"><p><b>This call cost \$0\.13<\/b>/);
  assert.match(page, /Hearing you: 6\.7 min sent to speech-to-text, \$0\.05/);
  assert.match(page, /Speaking: 1,966 characters of voice, \$0\.08/);
  assert.match(page, /Voice model: 2 replies, 10k tokens on [^,]+, on your plan \(no charge per call\)/);
  assert.doesNotMatch(page.match(/<div class="call-use">.*?<\/div>/)[0], /list price|work it started/);
});

test("a call on the paid voice providers counts their use at the connection's own rates, list price when none is set", async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van booking', brief: 'b', start: false });
  const task = getTask(a.db, 'SC-1');
  const call = a.voice.start(task.id);
  // One minute of his audio sent to Deepgram and 1,000 characters spoken by ElevenLabs, no model use.
  const r = await fetch(`${a.base}/api/voice/calls/${call}/usage`, { method: 'POST', headers: key, body: JSON.stringify({ model: 'claude-haiku-5-5', turns: 1, input: 0, output: 0, cache_read: 0, cache_write: 0, stt_s: 0, tts_s: 0.4, heard_s: 30, spoken_s: 50, stt_paid_s: 60, tts_chars: 1000 }) });
  assert.equal(r.status, 200);
  const row = () => a.db.prepare('SELECT * FROM calls WHERE id = ?').get(call);
  const u = a.voice.usageOf(row());
  assert.equal(u.voice.stt_paid_s, 60);
  assert.equal(u.voice.tts_chars, 1000);
  assert.ok(Math.abs(u.voice.cost - (0.0078 + 0.04)) < 1e-9, String(u.voice.cost));
  // The install's own rates (a plan, another provider) replace the list prices.
  const own = createVoice({ db: a.db, tasks: a.tasks, adapter: null, settings: () => ({ url: 'http://127.0.0.1:9', token: 'vtok', stt_per_min: '0.00785', tts_per_1k: '$0.031' }), log: quiet });
  t.after(() => own.stop());
  assert.ok(Math.abs(own.usageOf(row()).cost - (0.00785 + 0.031)) < 1e-9, String(own.usageOf(row()).cost));
});

test('a whole-work call: the voice gets the overview, can look a task up by name and send to it', async (t) => {
  const a = await appWith(t);
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Van hire for the Expo show', brief: 'Book a van', start: false });
  await a.tasks.create({ brand: 'SC', project: 'Content', title: 'Harbour Coffee quote for Acme', brief: 'Quote', start: false });
  await a.tasks.update('SC-2', { status: 'needs_you', needs: 'Approve the quote', options: ['Send it', 'Hold'], summary: 'Quote ready' });
  const chat = await a.tasks.ensureChat(null);
  const c = await (await fetch(`${a.base}/api/voice/${chat.ref}/context`, { headers: key })).json();
  assert.ok(c.overview, 'a chat call gets the overview');
  assert.match(c.overview.scope, /all the work/);
  assert.deepEqual(c.overview.needs_you.map((x) => x.title), ['Harbour Coffee quote for Acme']);
  assert.deepEqual(c.overview.needs_you[0].options, ['Send it', 'Hold']);
  assert.ok(c.overview.working.some((x) => x.ref === 'SC-1'));
  // A task call has no overview.
  assert.equal((await (await fetch(`${a.base}/api/voice/SC-1/context`, { headers: key })).json()).overview, undefined);

  // Looked up by what he called it.
  const found = await (await fetch(`${a.base}/api/voice/lookup?q=${encodeURIComponent('the van for Expo')}`, { headers: key })).json();
  assert.equal(found.tasks[0].ref, 'SC-1');
  assert.equal(found.tasks[0].title, 'Van hire for the Expo show');
  assert.ok(Array.isArray(found.tasks[0].thread));
  assert.deepEqual((await (await fetch(`${a.base}/api/voice/lookup?q=zebra`, { headers: key })).json()).tasks, []);

  // Work for one named task goes to that task, relayed from the call; a bad ref is refused.
  const runs = a.adapter.runs.length;
  const call = a.voice.start(chat.id);
  const r = await (await fetch(`${a.base}/api/voice/${chat.ref}/send`, { method: 'POST', headers: key, body: JSON.stringify({ text: 'Alex said: "move the van to Thursday"', to: 'SC-1', call }) })).json();
  assert.equal(r.ref, 'SC-1');
  await until(() => a.adapter.runs.length > runs, 3000);
  assert.equal(a.adapter.runs.at(-1).sessionId, getTask(a.db, 'SC-1').session_id);
  assert.equal((await fetch(`${a.base}/api/voice/${chat.ref}/send`, { method: 'POST', headers: key, body: JSON.stringify({ text: 'x', to: chat.ref }) })).status, 404, 'never another chat');

  // Replies from a task the call sent to come back with the call's, saying which task.
  const since = Date.now();
  a.adapter.messagesBySession[getTask(a.db, 'SC-1').session_id] = [{ role: 'assistant', content: 'Moved to Thursday.', timestamp: (Date.now() + 5) / 1000 }];
  const d = await (await fetch(`${a.base}/api/voice/${chat.ref}/replies?since=${since}&also=SC-1`, { headers: key })).json();
  assert.deepEqual(d.replies.map((x) => [x.ref, x.title, x.text]), [['SC-1', 'Van hire for the Expo show', 'Moved to Thursday.']]);
});

test('the top bar has a Call button for all the work when calls are on', async (t) => {
  const a = await appWith(t);
  setCalls(true);
  t.after(() => setCalls(false));
  await new Promise((r) => setTimeout(r, 50));
  const html = await (await fetch(`${a.base}/`)).text();
  const chat = await a.tasks.ensureChat(null);
  assert.match(html, new RegExp(`<button type="button" class="icon-btn" data-call data-ref="${chat.ref}" data-title="All your work"`));
});

test('the desktop sidebar has the same Call for all the work, worded as on the phone', async (t) => {
  const a = await appWith(t);
  setCalls(true);
  t.after(() => setCalls(false));
  await new Promise((r) => setTimeout(r, 50));
  for (const path of ['/', '/overview', '/routines']) {
    const html = await (await fetch(`${a.base}${path}`)).text();
    const chat = await a.tasks.ensureChat(null);
    const side = html.match(/<nav class="side-nav main-nav">([\s\S]*?)<\/nav>/)[1];
    assert.match(side, new RegExp(`<button type="button" class="nav-item nav-call" data-call data-ref="${chat.ref}" data-title="All your work" data-who="Assistant" aria-label="Call Assistant about all your work" title="Call Assistant about all your work">`), path);
    assert.match(side, /<span class="nav-label">Call Assistant<\/span><\/button>/, path);
    const top = html.match(/<nav class="top-actions">([\s\S]*?)<\/nav><\/header>/)[1];
    assert.match(top, /aria-label="Call Assistant about all your work" title="Call Assistant about all your work"/, path);
  }
  setCalls(false);
  const off = await (await fetch(`${a.base}/`)).text();
  assert.match(off, /<button type="button" class="nav-item nav-call call-off" data-call data-call-off [^>]*data-title="All your work"/, 'while calls are off the Call shows dimmed, to say how to set them up');
  assert.doesNotMatch(off, /data-call data-ref/, 'and none rings');
});

test("the Voice calls connection takes each provider rate as a plain dollar amount", async () => {
  const { ratePerUnitProblem } = await import("../src/connections.js");
  assert.equal(ratePerUnitProblem("0.0078"), "");
  assert.equal(ratePerUnitProblem("$0.031"), "");
  assert.match(ratePerUnitProblem("about 4p"), /plain number of US dollars/);
});
