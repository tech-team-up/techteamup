import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkers, parseClaudeLine, parseCodexLine, nowLine, findClaudeTranscript, findCodexTranscript } from '../src/workers.js';
import { buildTimeline } from '../src/timeline.js';
import { threadHtml } from '../src/views.js';
import { getTask } from '../src/db.js';
import { setup, quiet } from './helpers.js';

const claudeLines = [
  { type: 'user', timestamp: '2026-10-20T10:00:00Z', message: { role: 'user', content: 'Build the login page' } },
  { type: 'assistant', timestamp: '2026-10-20T10:00:05Z', message: { id: 'm1', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Reading the current server routes.' }] } },
  { type: 'assistant', timestamp: '2026-10-20T10:00:06Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/x/server.js' } }] } },
  { type: 'user', timestamp: '2026-10-20T10:00:07Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] } },
  { type: 'assistant', timestamp: '2026-10-20T10:01:00Z', message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done: login page added.' }] } },
];

function writeJsonl(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

test('Claude Code transcripts become steps, with the text before a call as its step line', () => {
  const state = { msgs: [], meta: {} };
  claudeLines.forEach((l) => parseClaudeLine(l, state));
  assert.equal(state.meta.model, 'claude-opus-5-5');
  assert.equal(state.meta.lastStop, 'end_turn');
  const items = buildTimeline(state.msgs, { brief: true });
  assert.deepEqual(items.map((i) => i.kind), ['owner', 'step', 'assistant']);
  assert.equal(items[0].brief, true);
  assert.equal(items[1].label, 'Reading the current server routes.');
  assert.equal(items[1].calls[0].result, 'file text');
  assert.equal(nowLine(state.msgs), 'Reading the current server routes.');
});

test('Codex session logs become steps and report completion', () => {
  const state = { msgs: [], meta: {} };
  [
    { timestamp: '2026-10-20T10:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the test' }] } },
    { timestamp: '2026-10-20T10:00:02Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'c1' } },
    { timestamp: '2026-10-20T10:00:09Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'ok' } },
    { timestamp: '2026-10-20T10:00:10Z', type: 'event_msg', payload: { type: 'task_complete' } },
  ].forEach((l) => parseCodexLine(l, state));
  assert.equal(state.meta.done, true);
  const items = buildTimeline(state.msgs);
  assert.equal(items.filter((i) => i.kind === 'step').length, 1);
});

test('attach, live status from the log, Done blocked while a worker runs, cards in the thread', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-w-'));
  const file = path.join(dir, 'proj', 'abc-123.jsonl');
  writeJsonl(file, claudeLines.slice(0, 4));
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: dir, codexDir: dir });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  const r = workers.attach('SYS-1', { kind: 'claude_code', id: 'abc-123', title: 'Build the login page' });
  assert.equal(r.worker, 'SYS-1/1');
  assert.equal(workers.attach('SYS-1', { kind: 'claude_code', id: 'abc-123', title: 'again' }).already, true);
  await workers.refresh(getTask(db, 'SYS-1').id);
  let w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running');
  assert.equal(w.now_line, 'Reading the current server routes.');
  assert.equal(w.model, 'claude-opus-5-5');
  assert.equal(getTask(db, 'SYS-1').workers_running, 1);
  assert.throws(() => tasks.update('SYS-1', { status: 'done', result: 'x' }), /worker SYS-1\/1 \("Build the login page"/);

  // The session ends its turn and goes quiet: it reads as finished.
  writeJsonl(file, claudeLines);
  const old = (Date.now() - 20 * 60_000) / 1000;
  fs.utimesSync(file, old, old);
  await workers.refresh(getTask(db, 'SYS-1').id);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
  assert.equal(tasks.update('SYS-1', { status: 'done', result: 'ok' }).status, 'done');

  const html = threadHtml([{ kind: 'owner', text: 'hi', ts: w.started_at - 1000 }, { kind: 'assistant', text: 'later', ts: w.started_at + 1000 }], { ref: 'SYS-1', workers: [w] });
  assert.ok(html.indexOf('hi') < html.indexOf('SYS-1/1') && html.indexOf('SYS-1/1') < html.indexOf('later'));
  assert.match(html, /Claude Code \(Opus\)/);
  assert.match(html, /Finished/);
});

test('worker_update ends a worker the app cannot see ending; unknown kinds are refused', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  assert.throws(() => workers.attach('SYS-1', { kind: 'robot', id: 'x', title: 'y' }), /kind must be/);
  workers.attach('SYS-1', { kind: 'cron_job', id: '000000000001', title: 'Watch the build' });
  assert.equal(workers.update('SYS-1', 1, { status: 'finished', note: 'build passed' }).status, 'finished');
  assert.equal(workers.get('SYS-1', 1).note, 'build passed');
});

test('Hermes-injected notices are hidden; relayed and reminder text is cleaned; coder tools read plainly', async () => {
  const { buildTimeline: bt } = await import('../src/timeline.js');
  const { cleanClaudeUser } = await import('../src/workers.js');
  const { describeCall } = await import('../public/describe.js');
  const items = bt([
    { role: 'user', content: 'Do it' },
    { role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_1]\nRole: helper\nModel: x\nLog: /srv/storage/x.log' },
    { role: 'assistant', content: 'Done.' },
  ]);
  assert.deepEqual(items.map((i) => i.kind), ['owner', 'assistant']);
  assert.equal(cleanClaudeUser('Another Claude session sent a message:\n<cross-session-message from="x">Fix the card</cross-session-message>\n\nThis came from another Claude session — boilerplate'), 'Fix the card');
  assert.equal(cleanClaudeUser('<system-reminder>internal</system-reminder>'), '');
  assert.equal(describeCall('Bash', { command: 'cd /x && npm test' }), 'Ran a command on the server');
  assert.equal(describeCall('Read', { file_path: '/a/b/views.js' }), 'Read views.js');
  assert.equal(describeCall('Edit', { file_path: '/a/app.css' }), 'Edited app.css');
  assert.equal(describeCall('Grep', { pattern: 'needs' }), 'Searched files for "needs"');
  assert.equal(describeCall('shell', { command: ['bash', '-lc', 'curl -s https://www.example.com'] }), 'Fetched example.com');
});

test('a cron job Hermes no longer lists is marked removed and its worker finishes', async (t) => {
  const { createCronSync } = await import('../src/cronsync.js');
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  adapter.jobs = async () => [{ id: '000000000002', name: 'Journalist requests', enabled: true }];
  let at = Date.now();
  const sync = createCronSync({ db, adapter, log: quiet, now: () => at });
  for (let i = 0; i < 4; i++) { await sync.syncJobs(); at += 3600_000; } // missing for hours, not for one read
  const gone = db.prepare("SELECT enabled, last_status FROM task_types WHERE cron_job_id = '000000000001'").get();
  assert.deepEqual(gone, { enabled: 0, last_status: 'removed' });
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: '/nonexistent', codexDir: '/nonexistent' });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'cron_job', id: '000000000001', title: 'Watch' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  assert.equal(workers.get('SYS-1', 1).status, 'finished');
});

test('app-started runs read as one neutral line, not as the owner; coder internals read plainly', async () => {
  const { describeCall } = await import('../public/describe.js');
  const items = buildTimeline([
    { role: 'user', content: 'Do it' },
    { role: 'assistant', content: 'On it.' },
    { role: 'user', content: '[TechTeamUp] Your last turn on SYS-41 ended with the task still marked Working and nothing running. Set the correct status now.' },
    { role: 'user', content: 'Your last turn on SYS-40 ended with the task still marked Working and nothing running.' },
    { role: 'user', content: 'The previous run ended with an error; continue the task.' },
  ]);
  assert.deepEqual(items.map((i) => i.kind), ['owner', 'assistant', 'note', 'note', 'note']);
  const html = threadHtml(items, { ref: 'SYS-41' });
  assert.doesNotMatch(html, /SYS-4[01]/);
  assert.match(html, /Reminded .+ to set the status/);
  assert.equal(describeCall('ListAgents', {}), 'Checked the other sessions');
  assert.equal(describeCall('SomeNewTool', {}), 'Used a tool');
});

test('Claude Code hand-over and local-command text never read as a request', () => {
  const items = buildTimeline([
    { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.\n<tools-used-before-summary>Bash</tools-used-before-summary>\nSummary: ...' },
    { role: 'user', content: 'Caveat: The messages below were generated by the user while running local commands. DO NOT respond.' },
    { role: 'user', content: '<command-name>/compact</command-name>' },
    { role: 'user', content: '<local-command-stdout>Compacted</local-command-stdout>' },
    { role: 'user', content: 'Fix the card' },
  ], { brief: true });
  assert.deepEqual(items.map((i) => i.kind), ['note', 'owner']);
  assert.equal(items[0].label, 'Picked up after a long conversation');
});

test('a finished scheduled check says when it ran; Now lines are plain text without a trailing colon', async (tc) => {
  // Midday: a check that began before midnight is shown with its day, so just after midnight the card reads differently.
  tc.mock.timers.enable({ apis: ['Date'], now: new Date().setUTCHours(12, 0, 0, 0) });
  const { workerCard } = await import('../src/views.js');
  const hm = (ms) => new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' });
  const end = Date.now();
  const t = end - 66 * 60000;
  const done = workerCard('SYS-12', { n: 2, kind: 'cron_job', status: 'finished', title: 'Check', started_at: t, ended_at: end });
  assert.match(done, new RegExp(`Ran ${hm(t)} to ${hm(end)}<`));
  assert.doesNotMatch(done, /Watching/);
  const live = workerCard('SYS-12', { n: 1, kind: 'claude_code', status: 'running', title: 'x', started_at: t, now_line: 'Card lines use `plainText`, so I will check those too:' });
  assert.match(live, /Now: Card lines use plainText, so I will check those too</);
});

test('known refs in worker titles read as task titles', async () => {
  const { workerCard, setTaskTitles } = await import('../src/views.js');
  setTaskTitles((ref) => (ref === 'HC-3' ? 'Branded merchandise quote' : null));
  const html = workerCard('SYS-27', { n: 1, kind: 'cron_job', status: 'running', title: 'Re-present HC-3, close SYS-99', started_at: Date.now() });
  assert.match(html, /Re-present “Branded merchandise quote”, close SYS-99/);
  setTaskTitles(() => null);
});


test('a pruned transcript is looked for once, not on every pass', async (t) => {
  // Each look walks every Claude Code project folder; on the live host (2.6k folders) a pruned
  // transcript searched on every 20 s pass held the server ~0.3 s each time.
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-w-'));
  for (let i = 0; i < 5; i++) fs.mkdirSync(path.join(dir, `proj-${i}`));
  const file = path.join(dir, 'proj-0', 'gone-1.jsonl');
  writeJsonl(file, claudeLines);
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir: dir, codexDir: dir });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'claude_code', id: 'gone-1', title: 'Build it' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  db.prepare("UPDATE workers SET status = 'finished', manual = 0, ended_at = ?, settled_at = ? WHERE source_id = 'gone-1'").run(Date.now(), Date.now());
  fs.rmSync(file); // Claude Code prunes old transcripts
  const walks = () => readdirs.mock.calls.filter((c) => String(c.arguments[0]).startsWith(dir)).length;
  const readdirs = t.mock.method(fs.promises, 'readdir');
  await workers.tick();
  const first = walks();
  assert.ok(first > 0, 'the first pass looks for the transcript');
  await workers.tick();
  await workers.tick();
  assert.equal(walks(), first, 'later passes do not walk the folders again');
});

// findFile used to walk ~/.claude/projects (2.6k folders) with readdirSync on the main thread; on
// a busy disk each getdents waited seconds and froze the whole server.
const SYNC_FS = ['readdirSync', 'existsSync', 'statSync', 'openSync', 'readSync', 'lstatSync', 'accessSync', 'readFileSync'];
function spySync(t, dir) {
  const spies = SYNC_FS.map((m) => t.mock.method(fs, m));
  return () => spies.flatMap((s) => s.mock.calls).filter((c) => String(c.arguments[0]).startsWith(dir)).length;
}

test('Claude Code and Codex transcripts are found and read without a synchronous disk call', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const claudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cc-'));
  const codexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cx-'));
  for (let i = 0; i < 400; i++) fs.mkdirSync(path.join(claudeDir, `-home-tom-projects-p${String(i).padStart(3, '0')}`));
  writeJsonl(path.join(claudeDir, '-home-tom-projects-p321', 'cc-1125.jsonl'), claudeLines.slice(0, 4));
  for (const day of ['2026/10/30', '2026/11/30', '2026/12/01']) fs.mkdirSync(path.join(codexDir, day), { recursive: true });
  writeJsonl(path.join(codexDir, '2026/11/30', 'rollout-2026-11-30T10-00-00-cx-1125.jsonl'), [
    { timestamp: '2026-11-30T10:00:00Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Fix the test' }] } },
    { timestamp: '2026-11-30T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running the tests now.' }] } },
    { timestamp: '2026-11-30T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}', call_id: 'c1' } },
  ]);
  const workers = createWorkers({ db, adapter, log: quiet, claudeDir, codexDir });
  await tasks.create({ brand: 'SYS', project: 'Platform', title: 'Parent', brief: 'b', start: false });
  workers.attach('SYS-1', { kind: 'claude_code', id: 'cc-1125', title: 'Claude lane' });
  workers.attach('SYS-1', { kind: 'codex', id: 'cx-1125', title: 'Codex lane' });
  const syncCalls = () => spyClaude() + spyCodex();
  const spyClaude = spySync(t, claudeDir);
  const spyCodex = spySync(t, codexDir);
  await workers.refresh(getTask(db, 'SYS-1').id);
  await workers.tick();
  assert.equal(workers.get('SYS-1', 1).now_line, 'Reading the current server routes.');
  assert.ok(workers.get('SYS-1', 2).started_at, 'the Codex lane shows its time');
  assert.ok(workers.get('SYS-1', 2).now_line, 'the Codex lane shows its steps');
  assert.equal(syncCalls(), 0, 'no synchronous disk call on the server thread');
});

test('the Claude Code lookup reads the projects folder once, not every project folder', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cc-'));
  for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(dir, `p${i}`));
  writeJsonl(path.join(dir, 'p250', 'x-1.jsonl'), claudeLines);
  const readdirs = t.mock.method(fs.promises, 'readdir');
  assert.equal(await findClaudeTranscript(dir, 'x-1'), path.join(dir, 'p250', 'x-1.jsonl'));
  assert.equal(await findClaudeTranscript(dir, 'nope'), null);
  assert.equal(readdirs.mock.calls.length, 2, 'one listing per lookup');
  assert.equal(await findClaudeTranscript(dir, 'x-1', { hints: ['p250'], lanes: 1 }), path.join(dir, 'p250', 'x-1.jsonl'));
  assert.equal(await findClaudeTranscript('/nonexistent-ttu', 'x-1'), null);
});

test('the Codex lookup reads the newest days first and stops at the hit', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-cx-'));
  for (let m = 1; m <= 12; m++) for (let d = 1; d <= 28; d++) fs.mkdirSync(path.join(dir, '2026', String(m).padStart(2, '0'), String(d).padStart(2, '0')), { recursive: true });
  writeJsonl(path.join(dir, '2026/12/27', 'rollout-x-cx-9.jsonl'), []);
  const readdirs = t.mock.method(fs.promises, 'readdir');
  assert.equal(await findCodexTranscript(dir, 'cx-9'), path.join(dir, '2026/12/27', 'rollout-x-cx-9.jsonl'));
  assert.ok(readdirs.mock.calls.length <= 6, `read ${readdirs.mock.calls.length} folders`);
});
