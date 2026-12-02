import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attentionOf, combineTurns, createWorkers, expectedEnd, itemText, overrunSlack, PASS_OK_KEY, progressParts, QUIET_MS, resumeSince, turnState, workerLine } from '../src/workers.js';
import { getMeta, getTask, setMeta } from '../src/db.js';
import { taskTop, workerCard, workerStrip } from '../src/views.js';
import { setup } from './helpers.js';

// Three ways the app can misread long workers:
// 1. Five delegate_task helpers died when a watchdog restarted the Hermes gateway; they
//    read as Finished, only when 30 minutes had passed with no message.
// 2. A supervisor's hermes -z clients lost the gateway and it exited minutes later: the app
//    showed the worker finished while its five Hermes runs went on inside the gateway for hours.
// 3. A lane's progress (a file it added a line to per directory) and its heartbeat never reached
//    the task page, so a three-hour lane looked stalled.
// Hermes keeps a heartbeat per session (last_activity_at, at most a minute apart while a turn
// runs) and a label of what it is doing, cleared when a turn ends and left set when a restart
// kills it. The bridge passes both on, with the start of the gateway now running.

const MIN = 60_000;
const notFound = (id) => Object.assign(new Error(`Hermes GET /api/sessions/${id}/messages -> 404`), { status: 404 });
const s = (ms) => ms / 1000;

function withSessions(adapter, sessions) {
  adapter.messages = async (id) => {
    if (!sessions[id]) throw notFound(id);
    return sessions[id].msgs;
  };
  adapter.session = async (id) => {
    if (!sessions[id]) throw notFound(id);
    return sessions[id].meta;
  };
  return adapter;
}

// The agent's host as the bridge answers: processes, Hermes turns, progress files.
function host({ procs = {}, turns = {}, files = {}, gateway = null }) {
  const h = {
    procs: async (pids) => ({ procs: Object.fromEntries(pids.map((p) => [p, procs[p] || { alive: false }])) }),
    turns: async (ids) => {
      h.turnCalls++;
      return { gateway_started_at: gateway ? s(gateway) : null, sessions: Object.fromEntries(ids.map((i) => [i, turns[i] || { found: false }])) };
    },
    progressFiles: async (paths) => ({ files: Object.fromEntries(paths.map((p) => [p, files[p] || { found: false }])) }),
    turnCalls: 0,
  };
  return h;
}

async function parent(tasks) {
  await tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Parent', brief: 'b', start: false });
}
const msg = (role, content, at) => ({ role, content, timestamp: s(at) });

test('turnState: live while Hermes says what it is doing; cut when its last beat is older than the gateway now running; idle when the label is cleared; ended when closed', () => {
  const now = Date.now();
  assert.equal(turnState({ found: true, started_at: s(now - 60 * MIN), beat_at: s(now - 20_000), doing: 'tool running: terminal' }, now - 5 * 3600_000).state, 'live');
  const cut = turnState({ found: true, started_at: s(now - 90 * MIN), beat_at: s(now - 61 * MIN), doing: 'executing tool: terminal' }, now - 60 * MIN);
  assert.equal(cut.state, 'cut');
  assert.equal(cut.restart, now - 60 * MIN);
  assert.equal(turnState({ found: true, started_at: s(now - 90 * MIN), beat_at: s(now - 70 * MIN), doing: '' }, now - 60 * MIN).state, 'idle');
  assert.equal(turnState({ found: true, ended_at: s(now - 5 * MIN), doing: 'x' }).state, 'ended');
  assert.equal(turnState({ found: false }), null);
  // A live turn wins over a dead one; else a cut one; else the newest.
  assert.equal(combineTurns([{ state: 'cut', at: 5 }, { state: 'live', at: 1 }]).state, 'live');
  assert.equal(combineTurns([{ state: 'idle', at: 9 }, { state: 'cut', at: 1 }]).state, 'cut');
  assert.equal(combineTurns([null, null]), null);
});

test('helpers a Hermes restart cut off show Cut off at once (not Finished half an hour later); a helper deep in one long tool call stays Running', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const now = Date.now();
  const restart = now - 2 * MIN;
  withSessions(adapter, {
    cut_helper: { meta: { started_at: s(now - 84 * MIN), ended_at: null }, msgs: [msg('assistant', 'Listing on Cylex', now - 3 * MIN)] },
    busy_helper: { meta: { started_at: s(now - 84 * MIN), ended_at: null }, msgs: [msg('assistant', 'Running the long import', now - 45 * MIN)] },
  });
  const h = host({
    gateway: restart,
    turns: {
      cut_helper: { found: true, started_at: s(now - 84 * MIN), beat_at: s(now - 3 * MIN), doing: 'executing tool: terminal', last_msg_at: s(now - 3 * MIN) },
      // Started before the restart too, but beating since: it is going (e.g. picked up again).
      busy_helper: { found: true, started_at: s(now - 84 * MIN), beat_at: s(now - 30_000), doing: 'terminal command running (2700s elapsed)', last_msg_at: s(now - 45 * MIN) },
    },
  });
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, stateTtlMs: 0, ...h });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: 'cut_helper', title: 'Cylex listings' });
  workers.attach('SYS-1', { kind: 'hermes_subagent', id: 'busy_helper', title: 'Long import' });
  await workers.refresh(getTask(db, 'SYS-1').id);
  const cut = workers.get('SYS-1', 1);
  assert.equal(cut.status, 'failed');
  assert.match(cut.note, /^Cut off by a Hermes restart at \d\d:\d\d UK; its last activity was at \d\d:\d\d\.$/);
  const busy = workers.get('SYS-1', 2);
  assert.equal(busy.status, 'running', '45 minutes since its last message, but Hermes beats for it: running');
  assert.equal(busy.doing, 'terminal command running (2700s elapsed)');
  assert.ok(now - busy.active_at < MIN);
  assert.equal(attentionOf(busy, now), null);
  // The task page: the card says Cut off, and the line under the title shows both.
  assert.match(workerCard('SYS-1', cut), /Cut off/);
  const strip = workerStrip('SYS-1', [cut, busy], now);
  assert.match(strip, /class="wline cut"/);
  assert.match(strip, /Running 1 h 24 min<\/span> · <span class="wp">active just now/);
});

test('a hermes -z run that outlives its launcher (connection dropped) stays Running until the run ends; then it finishes', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const now = Date.now();
  const started = now - 30 * MIN;
  const turns = { 'local-lane1': { found: true, started_at: s(started), beat_at: s(now - 20_000), doing: 'tool running: browser_exec', last_msg_at: s(now - MIN) } };
  const procs = { 4242: { alive: true, started_at: s(started), adapter: false, session_id: null, runs: ['local-lane1', 'local-lane2'], active_at: s(now - 2 * MIN) } };
  withSessions(adapter, { 'local-lane1': { meta: { started_at: s(started) }, msgs: [msg('assistant', 'Submitting to Hotfrog', now - MIN)] } });
  const h = host({ procs, turns, gateway: now - 5 * 3600_000 });
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, stateTtlMs: 0, ...h });
  await parent(tasks);
  workers.attach('SYS-1', { kind: 'process', id: '4242', title: 'Citation lanes (supervisor)' });
  db.prepare('UPDATE workers SET started_at = ?, created_at = ? WHERE n = 1').run(started, started);
  const taskId = getTask(db, 'SYS-1').id;
  await workers.refresh(taskId);
  let w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running');
  assert.deepEqual(JSON.parse(w.run_sessions), ['local-lane1', 'local-lane2'], 'the runs it started are kept');
  // The supervisor exits (its clients lost the gateway); the run goes on inside the gateway.
  procs[4242] = { alive: false };
  await new Promise((r) => setTimeout(r, 20));
  await workers.checkProcesses();
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'running', 'its Hermes run is still going: the worker is too');
  assert.equal(w.ended_at, null);
  // The run ends cleanly (label cleared, session closed): now it is finished.
  turns['local-lane1'] = { found: true, started_at: s(started), ended_at: s(Date.now()), beat_at: s(Date.now()), doing: '' };
  await workers.refresh(taskId);
  w = workers.get('SYS-1', 1);
  assert.equal(w.status, 'finished');
});

test('progress file and expected time: "6 of 9 done", latest line in words, expected by; quiet 20 min and overrun show amber, give the task one turn each, and re-arm', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  const now = Date.now();
  const started = now - 60 * MIN;
  const file = '~/.hermes/tmp/job/h6.progress.jsonl';
  const files = { [file]: { found: true, lines: 6, mtime: s(now - 2 * MIN), last: '{"lane":"h6","directory":"Cybo","C4JC":"Live"}' } };
  const turns = { 'local-h6': { found: true, started_at: s(started), beat_at: s(now - 10_000), doing: 'tool running: terminal' } };
  const procs = { 777: { alive: true, started_at: s(started), adapter: true, session_id: 'local-h6', runs: ['local-h6'] } };
  withSessions(adapter, { 'local-h6': { meta: { started_at: s(started) }, msgs: [msg('assistant', 'Opendi next', now - MIN)] } });
  const woke = [];
  const h = host({ procs, turns, files, gateway: now - 5 * 3600_000 });
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, stateTtlMs: 0, ...h, onSettle: async (taskId, info) => (woke.push(info), true) });
  await parent(tasks);
  db.prepare("UPDATE tasks SET session_id = 'ttu-task-x' WHERE ref = 'SYS-1'").run();
  // Bad declarations are refused with the reason.
  assert.throws(() => workers.attach('SYS-1', { kind: 'process', id: '777', title: 'x', progress: 'relative/file' }), /full path/);
  assert.throws(() => workers.attach('SYS-1', { kind: 'process', id: '777', title: 'x', total: 0 }), /whole number/);
  workers.attach('SYS-1', { kind: 'process', id: '777', title: 'Finish the directories', progress: file, total: 9, expected_minutes: 120 });
  db.prepare('UPDATE workers SET started_at = ?, created_at = ?, expected_end = ? WHERE n = 1').run(started, started, started + 120 * MIN);
  const taskId = getTask(db, 'SYS-1').id;
  await workers.refresh(taskId);
  let w = workers.get('SYS-1', 1);
  assert.equal(w.done, 6);
  assert.equal(itemText(w.last_item), 'h6 · Cybo · Live');
  // 6 of 9 in an hour: about 30 minutes to go.
  assert.ok(Math.abs(expectedEnd(w, now) - (started + 90 * MIN)) < MIN);
  const parts = progressParts(w, now).map((p) => p.text);
  assert.equal(parts[0], 'Running 1 h');
  assert.equal(parts[1], 'active just now');
  assert.equal(parts[2], '6 of 9 done');
  assert.match(parts[3], /^expected by \d\d:\d\d$/);
  assert.equal(attentionOf(w, now), null);
  await workers.settle();
  assert.equal(woke.length, 0, 'going normally: nothing to look at');

  // Quiet inside the time its agent said it takes (120 min): not raised, the agent vouched for it
  // (answering a look with a longer expected time used to re-raise it a minute later).
  db.prepare('UPDATE workers SET active_at = ? WHERE id = ?').run(now - 25 * MIN, w.id);
  w = workers.get('SYS-1', 1);
  assert.equal(attentionOf(w, now), null);
  // Past that time and quiet: raised.
  db.prepare('UPDATE workers SET expected_end = ? WHERE id = ?').run(now - 2 * MIN, w.id);
  w = workers.get('SYS-1', 1);
  assert.equal(attentionOf(w, now).kind, 'quiet');
  assert.match(progressParts(w, now)[1].text, /^no activity for 25 min$/);
  assert.equal(progressParts(w, now)[1].warn, true);
  assert.match(workerLine('SYS-1', w, now), /no activity for 25 min/);
  // The list row counts what the poll saved with a recent read (it isn't worked out twice).
  db.prepare("UPDATE workers SET attention = 'quiet', read_at = ? WHERE id = ?").run(Date.now(), w.id);
  assert.equal(getTask(db, 'SYS-1').workers_attention, 1, 'the list row counts it');
  db.prepare('UPDATE workers SET read_at = ? WHERE id = ?').run(Date.now() - 6 * MIN, w.id);
  assert.equal(getTask(db, 'SYS-1').workers_attention, 0, 'not read for 6 minutes: no claim');
  db.prepare('UPDATE workers SET read_at = NULL WHERE id = ?').run(w.id);
  await workers.attend(2);
  assert.equal(woke.length, 1);
  assert.equal(woke[0].kind, 'attention');
  assert.equal(woke[0].attention[0].n, 1);
  await workers.attend(2);
  assert.equal(woke.length, 1, 'raised once per quiet spell');

  // It picks up, then goes well over its expected time: raised again, as an overrun.
  db.prepare('UPDATE workers SET active_at = ?, expected_end = ? WHERE id = ?').run(now - MIN, now - 40 * MIN, w.id);
  await workers.attend(2);
  assert.equal(woke.length, 2);
  assert.equal(attentionOf(workers.get('SYS-1', 1), now).kind, 'overrun');
  // Given longer (worker_update expected_minutes): no longer over.
  workers.update('SYS-1', 1, { expected_minutes: 240 });
  w = workers.get('SYS-1', 1);
  assert.equal(attentionOf(w, now), null);
  assert.equal(w.alerted, null, 'a new expected time re-arms it');
});

test('a Hermes helper between turns (no "doing" label) is never raised as quiet: it settles by itself', () => {
  const now = Date.now();
  const w = { kind: 'hermes_subagent', status: 'running', active_at: now - 25 * MIN, doing: null, started_at: now - 60 * MIN };
  assert.equal(attentionOf(w, now), null);
  // A delegate_task helper is not raised even mid-tool: Hermes' own stall monitor ends one idle 7.5
  // minutes or 20 minutes in one tool call and hands its work back.
  assert.equal(attentionOf({ ...w, doing: 'executing tool: terminal' }, now), null);
  // Another Hermes session attached mid-turn and quiet still is.
  assert.equal(attentionOf({ ...w, kind: 'hermes_session', doing: 'executing tool: terminal' }, now).kind, 'quiet');
  // A total set too low never claims all done while it runs, and gives no end time.
  const over = { ...w, kind: 'process', active_at: now, total: 9, done: 10 };
  const texts = progressParts(over, now).map((p) => p.text);
  assert.equal(texts[2], '10 done (9 expected)');
  assert.equal(texts.length, 3);
  assert.equal(QUIET_MS, 20 * MIN);
});

test('the task header shows one line per running worker, with amber for one that needs a look; nothing for a done task', () => {
  const now = Date.now();
  const w = { n: 8, kind: 'process', title: 'Finish remaining directories', status: 'running', started_at: now - 170 * MIN, active_at: now - 30_000, total: 9, done: 6 };
  const t = { ref: 'LL-18', title: 'Priya citations', status: 'working', summary: 'Lane going', tags_json: '[]', created_at: now - 1e8, updated_at: now };
  const html = taskTop(t, { running: false, options: [], workers: [w] });
  assert.match(html, /class="wstrip"/);
  assert.match(html, /href="\/t\/LL-18\/8"/);
  assert.match(html, /Running 2 h 50 min<\/span> · <span class="wp">active just now<\/span> · <span class="wp">6 of 9 done<\/span> · <span class="wp">expected by \d\d:\d\d/);
  const quiet = taskTop(t, { running: false, options: [], workers: [{ ...w, active_at: now - 40 * MIN }] });
  assert.match(quiet, /class="wline warn"/);
  assert.match(quiet, /<span class="wp w-warn">no activity for 40 min<\/span>/);
  assert.doesNotMatch(taskTop({ ...t, status: 'done' }, { running: false, options: [], workers: [w] }), /wstrip/);
  assert.equal(workerStrip('LL-18', [{ ...w, status: 'finished' }]), '');
});

test('status reviews and worker turns carry each worker\'s live line', async (t) => {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  withSessions(adapter, {});
  await parent(tasks);
  const now = Date.now();
  const id = getTask(db, 'SYS-1').id;
  db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at, active_at, total, done, doing) VALUES (?, 1, 'process', '999', 'Lane h6', 'running', ?, ?, ?, 9, 6, 'tool running: terminal')").run(id, now - 90 * MIN, now - 90 * MIN, now - 30_000);
  const line = workerLine('SYS-1', db.prepare('SELECT * FROM workers WHERE task_id = ?').get(id), now);
  assert.equal(line.startsWith('SYS-1/1 "Lane h6" (Background run): Running 1 h 30 min; active just now; 6 of 9 done; expected by '), true, line);
  assert.match(line, /Hermes says: tool running: terminal/);
});


// ---- Look turns ----------------------------------------------------------------------------
// Helpers stuck, or only marked as stuck, with 'no activity for X time' notices on and on. Most
// look turns are noise: healthy remote releases with a quiet log, repeats a minute apart after
// the agent had answered, 'under a minute over' overruns, and a poll that fails on every pass
// so no helper is read at all.

test('one finished Claude Code worker whose transcript was deleted no longer stops every pass', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { db, adapter, tasks } = setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-792-'));
  const file = path.join(dir, 'proj', 'old-1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  const now = Date.now();
  withSessions(adapter, { helper1: { msgs: [msg('user', 'go', now - 10 * MIN)], meta: {} } });
  const errors = [];
  const h = host({ turns: { helper1: { found: true, started_at: s(now - 10 * MIN), beat_at: s(now - 10_000), doing: 'tool running: terminal' } } });
  const workers = createWorkers({ db, adapter, log: { log() {}, error: (m) => errors.push(m) }, stateTtlMs: 0, claudeDir: dir, codexDir: dir, ...h });
  try {
    await parent(tasks);
    workers.attach('SYS-1', { kind: 'claude_code', id: 'old-1', title: 'Old build' });
    workers.update('SYS-1', 1, { status: 'finished' });
    db.prepare("UPDATE workers SET manual = 0 WHERE n = 1").run();
    await workers.tick();
    fs.rmSync(file); // Claude Code prunes old transcripts
    workers.attach('SYS-1', { kind: 'hermes_subagent', id: 'helper1', title: 'Helper' });
    db.prepare('UPDATE workers SET active_at = ? WHERE n = 2').run(now - 10 * MIN);
    await workers.tick();
    const w = workers.get('SYS-1', 2);
    assert.ok(w.active_at > now - MIN, 'the helper is still read: its heartbeat moved active_at');
    assert.ok(w.read_at > now - MIN);
    assert.equal(errors.filter((e) => /ENOENT/.test(e)).length, 0, 'no failing pass');
    assert.ok(Number(getMeta(db, PASS_OK_KEY)) >= now, 'the pass got all the way through');
  } finally {
    tasks.stop();
  }
});

test('what ended while passes were failing still wakes its task, however long the outage', async () => {
  const { db, adapter, tasks } = setup();
  const woke = [];
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, onSettle: async (id, info) => (woke.push(info), true) });
  try {
    await parent(tasks);
    db.prepare("UPDATE tasks SET session_id = 'ttu-task-x' WHERE ref = 'SYS-1'").run();
    const now = Date.now();
    workers.attach('SYS-1', { kind: 'process', id: '4242', title: 'Release' });
    db.prepare("UPDATE workers SET status = 'finished', ended_at = ?, settled_at = ? WHERE n = 1").run(now - 3 * 3600_000, now);
    setMeta(db, PASS_OK_KEY, now - 4 * 3600_000); // last good pass before the outage
    assert.ok(resumeSince(db, now) <= now - 4 * 3600_000);
    await workers.settle();
    assert.equal(woke.length, 1, 'ended 3 h ago during a 4 h outage: still acted on');
    assert.equal(woke[0].kind, 'worker');
    setMeta(db, PASS_OK_KEY, now);
    assert.equal(resumeSince(db, now), now - 2 * 3600_000, 'normally the usual 2 hours, so a restart wakes no backlog');
    setMeta(db, PASS_OK_KEY, now - 5 * 24 * 3600_000);
    assert.equal(resumeSince(db, now), now - 24 * 3600_000, 'never more than a day back');
  } finally {
    tasks.stop();
  }
});

test('quiet means no real work; a queued job, a stale read, a helper and a small overrun are not raised', () => {
  const now = Date.now();
  const base = { kind: 'process', status: 'running', started_at: now - 60 * MIN, active_at: now - 30 * MIN, read_at: now - 20_000 };
  assert.equal(attentionOf(base, now).kind, 'quiet');
  assert.equal(attentionOf({ ...base, waiting: 'lock' }, now), null, 'queued behind another release');
  assert.match(progressParts({ ...base, waiting: 'lock' }, now).map((p) => p.text).join(' · '), /queued behind another job/);
  assert.equal(attentionOf({ ...base, read_at: now - 6 * MIN }, now), null, 'the app has not read it lately: no claim');
  assert.equal(attentionOf({ ...base, kind: 'hermes_subagent', doing: 'tool running: terminal' }, now), null);
  // Expected 60 min from start, now 1 min over: inside the slack (10 min or a quarter of the time).
  const over = { ...base, active_at: now - MIN, expected_end: now - MIN };
  assert.equal(attentionOf(over, now), null);
  assert.equal(overrunSlack(over), 14.75 * MIN);
  assert.equal(attentionOf({ ...over, expected_end: now - 16 * MIN }, now).kind, 'overrun');
});

test('a look the agent answered by giving more time is not raised again a minute later; an unanswered one gets one follow-up, then none', async () => {
  const { db, adapter, tasks } = setup();
  const woke = [];
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, onSettle: async (id, info) => (woke.push(info), true) });
  try {
    await parent(tasks);
    db.prepare("UPDATE tasks SET session_id = 'ttu-task-x' WHERE ref = 'SYS-1'").run();
    const now = Date.now();
    workers.attach('SYS-1', { kind: 'process', id: '4242', title: 'Release' });
    db.prepare('UPDATE workers SET started_at = ?, active_at = ?, read_at = ? WHERE n = 1').run(now - 40 * MIN, now - 25 * MIN, now);
    await workers.attend(2, now);
    assert.equal(woke.length, 1);
    // The agent answers: still healthy, expected 75 minutes from its start.
    workers.update('SYS-1', 1, { expected_minutes: 75 });
    db.prepare('UPDATE workers SET read_at = ? WHERE n = 1').run(now);
    for (const t of [now + MIN, now + 2 * MIN, now + 30 * MIN]) await workers.attend(2, t);
    assert.equal(woke.length, 1, 'inside the time it was given: no more looks');
    // A spell nobody answered: one follow-up 40 minutes after the first look, then nothing.
    db.prepare('UPDATE workers SET expected_end = NULL, alerted = NULL, active_at = ? WHERE n = 1').run(now - 25 * MIN);
    await workers.attend(2, now);
    assert.equal(woke.length, 2);
    await workers.attend(2, now + 20 * MIN);
    assert.equal(woke.length, 2);
    db.prepare('UPDATE workers SET read_at = ? WHERE n = 1').run(now + 41 * MIN);
    await workers.attend(2, now + 41 * MIN);
    assert.equal(woke.length, 3);
    assert.equal(woke[2].attention[0].again, true, 'the follow-up says it is the second look');
    db.prepare('UPDATE workers SET read_at = ? WHERE n = 1').run(now + 200 * MIN);
    await workers.attend(2, now + 200 * MIN);
    assert.equal(woke.length, 3, 'and that was the last one for this spell');
  } finally {
    tasks.stop();
  }
});

test('attaching the sleep inside a send script attaches the script', async () => {
  const { db, adapter, tasks } = setup();
  const procs = async (pids) => ({ procs: Object.fromEntries(pids.map((p) => [p, p === '900' ? { alive: true, started_at: s(Date.now()), parent: { pid: 899, command: 'bash ~/.hermes/tmp/x/send.sh', started_at: s(Date.now()) } } : { alive: true, started_at: s(Date.now()) }])) });
  const workers = createWorkers({ db, adapter, log: { log() {}, error() {} }, procs });
  try {
    await parent(tasks);
    const r = await workers.attachTool('SYS-1', { kind: 'process', id: '900', title: 'Send timer' });
    assert.equal(r.pid, 899);
    assert.match(r.note, /sleep inside the script/);
    assert.equal(workers.get('SYS-1', 1).source_id, '899');
    const r2 = await workers.attachTool('SYS-1', { kind: 'process', id: '901', title: 'Other' });
    assert.equal(workers.get('SYS-1', r2.n).source_id, '901');
  } finally {
    tasks.stop();
  }
});
