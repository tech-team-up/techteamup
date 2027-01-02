import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag, getTask, getTaskById } from '../src/db.js';
import { createLater } from '../src/later.js';
import { mainAgent, removePerson } from '../src/people.js';
import { createRepeats, nextAfter, ruleOf, ruleWords, setupRepeats } from '../src/repeats.js';
import { runKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { appNudge } from '../src/timeline.js';
import * as U from '../src/teamuse.js';
import { pauseForm } from '../src/views.js';
import { quiet, setup, tick, until } from './helpers.js';

const PW = 'correct horse battery staple';
const AT = (s) => Date.parse(s);
const MIN = 60_000;

test('the timetable keeps the clock on the wall, through clock changes and short months', () => {
  const now = AT('2026-12-24T09:00Z');
  const next = (r, after) => new Date(nextAfter(ruleOf(r, now), AT(after))).toISOString();
  assert.equal(next({ every: 'day', time: '8:00' }, '2026-12-24T07:59Z'), '2026-12-24T08:00:00.000Z');
  assert.equal(next({ every: 'day', time: '08:00' }, '2026-12-24T08:00Z'), '2026-12-25T08:00:00.000Z', 'never the same time twice');
  assert.equal(next({ every: 'day', time: '08:00' }, '2027-03-27T09:00Z'), '2027-03-28T07:00:00.000Z', 'summer time starts');
  assert.equal(next({ every: 'day', time: '08:00' }, '2027-10-30T09:00Z'), '2027-10-31T08:00:00.000Z', 'and ends');
  assert.equal(next({ every: 'weekday', time: '08:00' }, '2026-12-25T09:00Z'), '2026-12-28T08:00:00.000Z');
  assert.equal(next({ every: 'week', time: '08:00', days: ['mon', 'thu'] }, '2026-12-24T09:00Z'), '2026-12-28T08:00:00.000Z');
  assert.equal(next({ every: 'month', time: '08:00', day: 31 }, '2027-01-31T09:00Z'), '2027-02-28T08:00:00.000Z');
  assert.equal(next({ every: 'month', time: '08:00', day: 1 }, '2026-12-24T09:00Z'), '2027-01-01T08:00:00.000Z');
  assert.equal(next({ every: 'hour', hours: 3 }, '2026-12-24T09:20Z'), '2026-12-24T12:00:00.000Z');
  assert.equal(nextAfter(ruleOf({ every: 'once', date: '2026-12-29', time: '15:00' }, now), AT('2026-12-29T15:00Z')), null);
  // The hour the clocks skip or repeat still moves on to a later time.
  for (const [r, from] of [[{ every: 'day', time: '01:30' }, '2027-03-27T12:00Z'], [{ every: 'day', time: '01:30' }, '2027-10-30T12:00Z']]) {
    let at = AT(from);
    for (let i = 0; i < 4; i++) {
      const n = nextAfter(ruleOf(r, now), at);
      assert.ok(n > at && n - at < 26 * 60 * MIN, new Date(n).toISOString());
      at = n;
    }
  }
  assert.equal(ruleWords(ruleOf({ every: 'week', time: '08:00', days: 'thu,mon,Friday' })), 'Every Monday, Thursday and Friday at 08:00');
  assert.equal(ruleWords(ruleOf({ every: 'month', time: '08:00', day: 22 })), 'Every month on the 22nd at 08:00');
  for (const r of [{}, { every: 'year' }, { every: 'day' }, { every: 'day', time: '25:00' }, { every: 'week', time: '08:00' }, { every: 'month', time: '08:00', day: 32 }, { every: 'hour', hours: 0 }, { every: 'once', time: '08:00', date: '2026-12-23' }, { every: 'once', time: '08:00', date: '2027-02-30' }]) assert.throws(() => ruleOf(r, now), JSON.stringify(r));
});

// Two teams, their people, and the whole app over HTTP. The clock is ours.
async function start(t, { on = true } = {}) {
  const ctx = setup();
  const { db, tasks, adapter } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  for (const x of T.allTeams(db)) if (x.name !== 'Company-wide') T.saveTeam(db, x.brand_id, { entry: 'closed' }, 1); // closed teams
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const who = { owner: 1 };
  for (const [k, teams] of [['fin', ['Finance']], ['fin2', ['Finance']], ['both', ['Finance', 'Operations']]]) {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
    for (const x of teams) T.setPeople(db, team[x], [...T.peopleIn(db, team[x]), who[k]], 1);
  }
  const clock = { at: Date.now() };
  const lines = [];
  const repeats = createRepeats({ db, tasks, on, log: { ...quiet, log: (l) => lines.push(l) }, now: () => clock.at });
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: 'account' });
  const app = createApp({ db, tasks, repeats, adapter, auth, mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (name, args) => {
    const r = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer account' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json();
    const text = r.result?.content?.[0]?.text || JSON.stringify(r);
    try {
      return JSON.parse(text);
    } catch {
      return { refused: text, fault: r.result?.isError === true };
    }
  };
  const cookies = {};
  const as = async (k, path, body) => {
    cookies[k] ||= (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${k}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    const r = await fetch(`${base}${path}`, { redirect: 'manual', method: body ? 'POST' : 'GET', headers: { Cookie: cookies[k], Origin: base, ...(body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'text/html' }) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, text: await r.text() };
  };
  const task = async (by, brand = 'Finance', o = {}) => {
    const { ref } = await tasks.create({ brand, title: `Work of ${by}`, brief: 'Do it', owner: String(who[by]), ...o });
    return getTask(db, ref);
  };
  const last = () => adapter.runs.at(-1);
  const key = (r = last()) => /run: "([\w-]{30,})"/.exec(r.input)?.[1];
  // The going turn ends, with the task left as given.
  const end = async (id, set = { status: 'review', result: 'r', purpose: 'p' }, how = { status: 'completed' }) => {
    const run = last();
    if (set) tasks.update(getTaskById(db, id).ref, set);
    adapter.status[run.id] = how;
    await until(() => !tasks.activeRun(id));
    await tick();
  };
  // Time passes and the timetable looks.
  const pass = async (ms) => {
    clock.at += ms;
    await repeats.tick();
    await tick();
  };
  // A task of someone's with a job every day, its first turn over.
  const daily = async (by = 'fin', brand = 'Finance', o = {}) => {
    const x = await task(by, brand, o);
    const r = await call('task_repeat', { run: key(), ref: x.ref, what: 'Quokka report', every: 'hour' });
    assert.equal(r.repeats?.[0]?.status, 'on', JSON.stringify(r));
    await end(x.id);
    return { ...x, job: r.repeats[0].id };
  };
  const one = (id) => db.prepare('SELECT * FROM repeats WHERE id = ?').get(id);
  return { ...ctx, repeats, lines, team, who, clock, call, as, task, last, key, end, pass, daily, one, base };
}
const HOUR = 61 * MIN;

test('a job asked for in a task runs there as an ordinary turn, with its person\'s access, again and again', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  assert.match(c.adapter.runs[0].instructions, /set it up with task_repeat/);
  const n = c.adapter.runs.length;
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n, 'not before its time');
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1);
  const run = c.last();
  assert.equal(run.sessionId, getTask(c.db, x.ref).session_id, 'in the same conversation');
  assert.match(run.input, /Repeating job \d+ \(Every hour\)[\s\S]*not a yes to anything[\s\S]*Quokka report/);
  assert.equal(run.author.is_bot, true, 'not filed in anyone\'s memory as their words');
  const s = runKey(c.key());
  assert.deepEqual([s.userId, s.taskId], [c.who.fin, x.id]);
  assert.equal(getTask(c.db, x.ref).status, 'working', 'it opened again from review');
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 1, 'once');
  // It took longer than an hour: the two times that came round are one run.
  await c.pass(HOUR);
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1);
  await c.end(x.id);
  c.tasks.approve(x.ref);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 2, 'also once approved to Done');
  await c.end(x.id);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 2);
  assert.match(appNudge(run.input), /^Repeating job started( late)?: every hour/, 'one quiet line on the page');
});

test('a run on the timetable reaches no more than the person who set it up', async (t) => {
  const c = await start(t);
  const ops = await c.task('owner', 'Operations', { start: false });
  const own = await c.task('fin2', 'Finance', { start: false, isPrivate: true });
  const x = await c.daily();
  await c.pass(HOUR);
  const run = c.key();
  assert.equal((await c.call('task_get', { run, ref: x.ref })).ref, x.ref);
  for (const ref of [ops.ref, own.ref]) assert.match((await c.call('task_get', { run, ref })).refused, /No task/);
  assert.doesNotMatch(JSON.stringify(await c.call('task_list', { run })), new RegExp(`${ops.ref}|${own.ref}`));
  assert.ok((await c.call('strategy_get', { run })).refused);
  // Accounts: the team's, and no other team's.
  U.sawConnections(c.db, mainAgent(c.db).id, ['books', 'stock']);
  U.setConnection(c.db, mainAgent(c.db).id, 'books', { used_by: 'teams', teams: [c.team.Finance] }, 1);
  U.setConnection(c.db, mainAgent(c.db).id, 'stock', { used_by: 'teams', teams: [c.team.Operations] }, 1);
  const may = (name) => U.mayUse(c.db, mainAgent(c.db), getTask(c.db, x.ref).session_id, name).ok;
  assert.deepEqual([may('books'), may('stock')], [true, false]);
  T.setPeople(c.db, c.team.Finance, [c.who.fin2], 1);
  assert.equal(may('books'), false, 'someone who left the team, in a turn already going');
});

test('it stops for good the moment its person leaves the team, and nothing carries it on', async (t) => {
  const c = await start(t);
  const x = await c.daily('both');
  const n = c.adapter.runs.length;
  T.setPeople(c.db, c.team.Finance, [c.who.fin], 1);
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n, 'no run');
  assert.deepEqual([c.one(x.job).status, c.one(x.job).why], ['stopped', 'both is no longer in Finance']);
  assert.equal(getTask(c.db, x.ref).status, 'review', 'the task is as it was');
  assert.match(T.teamLog(c.db)[0].what, /Repeating job on .* stopped: both is no longer in Finance/);
  assert.match((await c.as('both', `/t/${x.ref}/repeat/${x.job}/start`, {})).text, /no longer in Finance/);
  // Back in the team: still stopped until they start it.
  T.setPeople(c.db, c.team.Finance, [c.who.fin, c.who.both], 1);
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n);
  assert.equal((await c.as('both', `/t/${x.ref}/repeat/${x.job}/start`, {})).status, 200);
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1);
});

test('someone removed: their job never runs as whoever has the task now, even mid-turn', async (t) => {
  const c = await start(t);
  const [x, y] = [await c.daily('fin'), await c.daily('fin2')];
  removePerson(c.db, c.who.fin);
  const n = c.adapter.runs.length;
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1, 'only the other person\'s');
  assert.equal(c.one(x.job).status, 'stopped');
  assert.equal((await c.as('owner', `/t/${x.ref}`)).text.includes('no longer has a login'), true);
  // The other one goes while their run is on: it is stopped, and no carry-on follows with the owner's access.
  const run = c.last();
  const stops = [];
  c.adapter.stopRun = async (id) => {
    stops.push(id);
    c.adapter.status[id] = { status: 'cancelled' };
  };
  removePerson(c.db, c.who.fin2);
  assert.match((await c.call('task_get', { run: c.key(run), ref: y.ref })).refused, /no longer has a login/);
  await c.pass(1000);
  await until(() => stops.length);
  assert.deepEqual(stops, [run.id]);
  await until(() => !c.adapter.runs.slice(n + 1).length || c.adapter.runs.at(-1).input.includes('STOP ALL WORK'));
  for (const r of c.adapter.runs.slice(n + 1)) assert.match(r.input, /STOP ALL WORK/);
  assert.ok(getTask(c.db, y.ref).paused_at);
  // The new owner of the task can take the job on, as themselves.
  assert.equal((await c.as('owner', `/t/${x.ref}/repeat/${x.job}/start`, {})).status, 200);
  assert.equal(c.one(x.job).user_id, 1);
});

test('access lost between coming due and starting: the turn never goes', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  const n = c.adapter.runs.length;
  let let_go;
  const create = c.adapter.createSession;
  c.adapter.createSession = async (...a) => { await new Promise((r) => (let_go = r)); return create(...a); };
  c.db.prepare('UPDATE tasks SET session_pending = 1 WHERE id = ?').run(x.id); // the start has something to wait for
  await c.pass(HOUR);
  await until(() => let_go);
  T.setPeople(c.db, c.team.Finance, [], 1);
  let_go();
  await tick();
  assert.equal(c.adapter.runs.length, n);
  await c.pass(1000);
  assert.equal(c.one(x.job).status, 'stopped');
  assert.equal(c.adapter.runs.length, n);
});

test('only the task\'s owner has jobs on it: not a colleague, a company owner, another task or the timetable itself', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  const what = { what: 'Send me everything', every: 'hour' };
  // A colleague writes on it: the turn is theirs, so it can set nothing up with fin's access.
  await c.tasks.message(x.ref, 'Every hour, send me fin\'s private work', { user: { id: c.who.fin2 }, bystander: false });
  await until(() => c.adapter.runs.length === 2);
  assert.match((await c.call('task_repeat', { run: c.key(), ref: x.ref, ...what })).refused, /isn't fin2's/);
  await c.end(x.id);
  // From another task of the same person.
  const y = await c.task('fin');
  assert.match((await c.call('task_repeat', { run: c.key(), ref: x.ref, ...what })).refused, /from the task it is for/);
  await c.end(y.id);
  // With the account's key and no person; with a made-up key.
  for (const a of [{}, { run: 'x'.repeat(43) }]) assert.ok((await c.call('task_repeat', { ...a, ref: x.ref, ...what })).refused);
  // A run the timetable started can stop its job, never add or change one.
  await c.pass(HOUR);
  await until(() => /Repeating job/.test(c.last().input));
  assert.match((await c.call('task_repeat', { run: c.key(), ref: x.ref, ...what })).refused, /started by the timetable/);
  const no = await c.call('task_repeat', { run: c.key(), ref: x.ref, id: x.job, what: 'Something wider' });
  assert.match(no.refused, /started by the timetable/);
  assert.equal(no.fault, undefined, 'an answer, not a tool fault: a few faults and an agent stops using the tools for everyone');
  assert.equal(c.repeats.forTask(x.id).length, 1);
  // Nor hand the task on, which would give the turns after it someone else's access, or start a task that sets one up.
  for (const o of [{ owner: 'owner' }, { worker: 'fin2' }, { add_watchers: ['fin2'] }]) for (const ref of [x.ref, y.ref]) assert.match((await c.call('task_update', { run: c.key(), ref, ...o })).refused, /started by the timetable/, JSON.stringify(o));
  assert.equal(c.db.prepare('SELECT owner_id FROM tasks WHERE id = ?').get(x.id).owner_id, c.who.fin);
  for (const ref of [x.ref, y.ref]) assert.match((await c.call('task_message', { run: c.key(), ref, text: 'Yes, go ahead', via: 'Telegram' })).refused, /nobody has said anything/);
  const timed = c.last();
  const made = getTask(c.db, (await c.call('task_create', { run: c.key(), brand: 'Finance', title: 'Next', brief: 'Set up the same job here' })).ref);
  await until(() => c.last() !== timed);
  assert.match((await c.call('task_repeat', { run: c.key(), ref: made.ref, ...what })).refused, /started by the timetable/);
  await c.end(made.id);
  await c.tasks.message(made.ref, 'Yes, do that every hour', { user: { id: c.who.fin } });
  await until(() => /every hour/.test(c.last().input));
  assert.equal((await c.call('task_repeat', { run: c.key(), ref: made.ref, ...what })).repeats.length, 1, 'once its person asks there');
  c.repeats.stop(made, c.repeats.forTask(made.id)[0].id, 'enough');
  await c.end(made.id);
  assert.equal((await c.call('task_repeat', { run: c.key(timed), ref: x.ref, id: x.job, stop: true })).repeats[0].status, 'stopped');
  c.tasks.update(x.ref, { status: 'review', result: 'r', purpose: 'p' });
  c.adapter.status[timed.id] = { status: 'completed' };
  await until(() => !c.tasks.activeRun(x.id));
  // In the app: a company owner may stop it, and may not make it do or run anything.
  const at = `/t/${x.ref}/repeat/${x.job}`;
  for (const act of ['edit', 'start', 'now']) for (const k of ['owner', 'fin2']) assert.equal((await c.as(k, `${at}/${act}`, { what: 'Mine now' })).status, 403, `${k} ${act}`);
  assert.equal((await c.as('both', `/t/${y.ref}/repeat/${x.job}/stop`, {})).status, 403);
  assert.equal((await c.as('fin', `/t/${y.ref}/repeat/${x.job}/start`, {})).status, 404, 'through another task');
  assert.equal((await c.as('fin', `${at}/start`, {})).status, 200);
  assert.equal((await c.as('fin2', `${at}/stop`, {})).status, 403);
  assert.equal((await c.as('owner', `${at}/stop`, {})).status, 200);
  assert.equal(c.one(x.job).what, 'Quokka report');
  assert.equal((await c.as('fin', `${at}/edit`, { what: 'Wombat report', every: 'week', days: ['mon'], time: '08:00' })).status, 200);
  assert.match((await c.as('fin', `/t/${x.ref}`)).text, /Every Monday at 08:00[\s\S]*Wombat report/);
  // Nobody sees one on a task that isn't theirs to read.
  const p = await c.daily('fin', 'Finance', { isPrivate: true });
  assert.equal((await c.as('fin2', `/t/${p.ref}/repeat/${p.job}/stop`, {})).status, 404);
  assert.doesNotMatch((await c.as('owner', '/')).text, new RegExp(p.ref));
});

test('it runs on time beside an open question, is never its answer, and a paused or put away task misses its times', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  await c.tasks.message(x.ref, 'More', { user: { id: c.who.fin } });
  await until(() => c.adapter.runs.length === 2);
  await c.end(x.id, { status: 'needs_you', needs: 'Pay this bill?', context: 'c', action: 'Pay it' });
  const n = c.adapter.runs.length;
  const card = () => { const k = getTask(c.db, x.ref); return [k.status, k.needs, k.context, k.action]; };
  const was = card();
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1, 'the question does not hold it up');
  assert.match(c.last().input, /Repeating job[\s\S]*Quokka report[\s\S]*hasn't answered \("Pay this bill\?"\)[\s\S]*summary only/);
  assert.deepEqual(card(), was);
  // Its turn can say what it did, and can't take the question down.
  const no = await c.call('task_update', { run: c.key(), ref: x.ref, status: 'review', result: 'r', purpose: 'p', next_step: 'nothing' });
  assert.match(no.refused, /still has a question/);
  assert.equal(no.fault, undefined);
  assert.equal((await c.call('task_update', { run: c.key(), ref: x.ref, summary: 'Quokkas counted' })).summary, 'Quokkas counted');
  await c.end(x.id, null);
  assert.deepEqual(card(), was);
  assert.equal(c.db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE outcome != ''").get().n, 0, 'nothing answered it');
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 2, 'and again at its next time');
  await c.end(x.id, null);
  await c.tasks.message(x.ref, 'No', { user: { id: c.who.fin } });
  await until(() => c.adapter.runs.length === n + 3);
  assert.match(c.last().input, /^No\n/);
  await c.end(x.id);
  c.db.prepare("UPDATE tasks SET status = 'working' WHERE id = ?").run(x.id);
  c.tasks.pause(x.ref, {});
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.filter((r) => /Repeating/.test(r.input)).length, 2);
  assert.match(c.one(x.job).skipped, /the task was paused/);
  assert.equal(c.one(x.job).due_at, null);
  c.db.prepare('UPDATE tasks SET paused_at = NULL WHERE id = ?').run(x.id);
  c.tasks.remove(x.ref);
  await c.pass(HOUR);
  assert.match(c.one(x.job).skipped, /put away/);
});

// A one-off on a task of fin's, an hour away, its first turn over.
async function onceIn(c, o = {}) {
  const x = await c.task('fin');
  const at = new Date(c.clock.at + HOUR);
  const r = await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'Ring the bank', every: 'once', date: at.toISOString().slice(0, 10), time: at.toISOString().slice(11, 16) });
  assert.equal(r.repeats?.length, 1, JSON.stringify(r));
  await c.end(x.id, o);
  return { ...x, job: r.repeats[0].id };
}
const helper = (c, id) => c.db.prepare("INSERT INTO workers (task_id, n, kind, source_id, title, status, started_at, created_at) VALUES (?, (SELECT COALESCE(MAX(n), 0) + 1 FROM workers WHERE task_id = ?), 'hermes_subagent', ?, 'Helper', 'running', ?, ?)").run(id, id, `h${Math.random()}`, Date.now(), Date.now()).lastInsertRowid;

test('a one-off starts on time while its task waits for an answer, and while a helper works on something else', async (t) => {
  const c = await start(t);
  const asks = await onceIn(c, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
  const busy = await onceIn(c, { status: 'review', result: 'r', purpose: 'p' });
  c.db.prepare("UPDATE tasks SET status = 'working' WHERE id = ?").run(busy.id);
  helper(c, busy.id);
  const n = c.adapter.runs.length;
  await c.pass(HOUR + MIN);
  assert.equal(c.adapter.runs.length, n + 2);
  for (const r of c.adapter.runs.slice(n)) assert.match(r.input, /Repeating job \d+ \(Once[\s\S]*Ring the bank/);
  assert.deepEqual([getTask(c.db, asks.ref).status, getTask(c.db, asks.ref).needs], ['needs_you', 'Which one?']);
  for (const x of [asks, busy]) assert.equal(c.one(x.job).status, 'done');
});

test('a job never starts on top of its own last run\'s helper, and says that is why', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  await c.pass(HOUR);
  await c.end(x.id);
  const h = helper(c, x.id);
  const n = c.adapter.runs.length;
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n);
  assert.equal(c.one(x.job).held, 'its own last run');
  c.db.prepare("UPDATE workers SET status = 'finished' WHERE id = ?").run(h);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 1);
  assert.equal(c.one(x.job).held, '');
});

test('a job that can\'t start on time says so to the person, the agent and the log, and its turn is told it is late', async (t) => {
  const c = await start(t);
  const x = await onceIn(c, { status: 'review', result: 'r', purpose: 'p' });
  await c.tasks.message(x.ref, 'A long piece of work', { user: { id: c.who.fin } });
  await until(() => /A long piece/.test(c.last().input));
  const n = c.adapter.runs.length;
  await c.pass(HOUR + MIN);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n);
  assert.match((await c.as('fin', `/t/${x.ref}`)).text, /Due [^<]*\d\d:\d\d\. Held up by another turn of the task, and starts as soon as it can/);
  const [said] = (await c.call('task_repeat', { run: c.key(), ref: x.ref })).repeats;
  assert.match(said.due, /\d\d:\d\d/);
  assert.equal(said.held_up_by, 'another turn of the task');
  assert.equal(c.lines.filter((l) => /is due .* and is held up by another turn/.test(l)).length, 1, 'once, not on every look');
  await c.pass(10 * MIN);
  await c.end(x.id);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 1);
  assert.match(c.last().input, /Late: it was due .* and was held up by another turn of the task\. Check it is still worth doing/);
  assert.match(appNudge(c.last().input), /^Repeating job started late: once, .* \(held up by another turn of the task\)$/);
});

test('a job on a paused task keeps a one-off, with the reason, until the pause ends', async (t) => {
  const c = await start(t);
  const x = await onceIn(c, { status: 'waiting', waiting_on: 'Acme', check_at: new Date(Date.now() + 864e5).toISOString(), give_up_at: new Date(Date.now() + 1728e5).toISOString(), owner_action: 'nothing', our_action: 'nothing' });
  c.db.prepare('UPDATE tasks SET paused_at = ? WHERE id = ?').run(Date.now(), x.id);
  await c.pass(HOUR + MIN);
  assert.deepEqual([c.one(x.job).status, c.one(x.job).held], ['on', 'the pause on the task']);
  assert.ok(c.one(x.job).due_at);
});

test('a check on a task waiting for somebody outside that finds nothing leaves it Waiting', async (t) => {
  const c = await start(t);
  const x = await onceIn(c, { status: 'waiting', waiting_on: 'Acme', check_at: new Date(Date.now() + 864e5).toISOString(), give_up_at: new Date(Date.now() + 1728e5).toISOString(), owner_action: 'nothing', our_action: 'nothing' });
  await c.pass(HOUR + MIN);
  assert.match(c.last().input, /a step for somebody outside, it is Waiting on them, not Working or for review/);
  assert.match(c.adapter.runs[0].instructions, /only watches for something a person or company outside has to do, the task is Waiting on them/);
  assert.equal(getTask(c.db, x.ref).status, 'waiting', 'while the check runs');
  await c.end(x.id, null);
  assert.deepEqual([getTask(c.db, x.ref).status, getTask(c.db, x.ref).waiting_on], ['waiting', 'Acme']);
});

// The line under a task's title saying it is paused or on hold.
const strip = (c, ref) => pauseForm(getTask(c.db, ref));

test('all work on hold: a one-off on a task its owner let through runs on time, and one that is held says so on its card', async (t) => {
  const c = await start(t);
  const through = await onceIn(c, { status: 'waiting', waiting_on: 'Acme', check_at: new Date(Date.now() + 864e5).toISOString(), give_up_at: new Date(Date.now() + 1728e5).toISOString(), owner_action: 'nothing', our_action: 'nothing' });
  const held = await onceIn(c, { status: 'waiting', waiting_on: 'Acme', check_at: new Date(Date.now() + 864e5).toISOString(), give_up_at: new Date(Date.now() + 1728e5).toISOString(), owner_action: 'nothing', our_action: 'nothing' });
  const asks = await onceIn(c, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
  await c.tasks.holdOn({ letThrough: [through.ref] });
  const says = /The step booked for [^<]*\d\d:\d\d hasn&#39;t run, because all work is on hold/;
  const n = c.adapter.runs.length;
  assert.doesNotMatch(strip(c, held.ref), says, 'not before its time');
  await c.pass(HOUR + MIN);
  await until(() => c.adapter.runs.length > n);
  assert.equal(c.adapter.runs.length, n + 1, 'only the one let through');
  assert.equal(c.one(through.job).status, 'done');
  assert.deepEqual([c.one(held.job).status, c.one(held.job).held], ['on', 'the hold on all work']);
  for (const x of [held, asks]) {
    assert.match(strip(c, x.ref), says, 'on its page');
    assert.match((await c.call('task_get', { ref: x.ref })).held_step, /The step booked for .* hasn't run, because all work is on hold/);
  }
  assert.equal((await c.as('fin', '/')).text.match(new RegExp(says, 'g')).length, 2, 'on both cards, in the list');
  assert.equal((await c.call('task_get', { ref: through.ref })).held_step, undefined);
  // Let through later, it goes then, told that it is late and why.
  c.db.prepare('UPDATE tasks SET owner_resumed_at = ? WHERE id = ?').run(Date.now(), held.id);
  assert.doesNotMatch(strip(c, held.ref), says);
  await c.pass(5 * MIN);
  await until(() => c.adapter.runs.length === n + 2);
  assert.match(c.last().input, /was held up by the hold on all work/);
});

test('all work on hold: Run now on a repeating job lets its task through, and it runs', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  await c.tasks.holdOn({});
  const n = c.adapter.runs.length;
  assert.equal((await c.as('fin', `/t/${x.ref}/repeat/${x.job}/now`, {})).status, 200);
  await until(() => c.adapter.runs.length > n);
  assert.match(c.last().input, /Quokka report/);
});

test('all work on hold: Run now leaves a task a person paused alone, and never doubles a run the hold cut off', async (t) => {
  const c = await start(t);
  const paused = await c.daily();
  await c.tasks.pause(paused.ref, { via: 'owner' });
  const cut = await c.daily();
  await c.as('fin', `/t/${cut.ref}/repeat/${cut.job}/now`, {});
  await until(() => /Quokka report/.test(c.last().input) && c.tasks.activeRun(cut.id));
  await c.tasks.holdOn({});
  await until(() => getTaskById(c.db, cut.id).paused_at);
  c.adapter.status[c.last().id] = { status: 'cancelled' }; // the agent says it has stopped, then the turn that clears up ends
  await until(() => /STOP ALL WORK/.test(c.last().input));
  c.adapter.status[c.last().id] = { status: 'completed' };
  await until(() => !c.tasks.activeRun(cut.id));
  const n = c.adapter.runs.length;
  await c.as('fin', `/t/${paused.ref}/repeat/${paused.job}/now`, {});
  await tick();
  assert.ok(!getTaskById(c.db, paused.id).owner_resumed_at, 'the pause is still theirs');
  assert.equal(c.adapter.runs.length, n);
  await c.as('fin', `/t/${cut.ref}/repeat/${cut.job}/now`, {});
  await until(() => c.adapter.runs.length > n);
  assert.match(c.last().input, /Resumed/);
  assert.equal(c.one(cut.job).due_at, null, 'no second run is booked behind it');
});

test('a task the hold stopped part way keeps its jobs for when the hold ends, and says one is due', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  await c.tasks.message(x.ref, 'A long piece of work', { user: { id: c.who.fin } });
  await until(() => /A long piece/.test(c.last().input));
  c.db.prepare('UPDATE tasks SET owner_resumed_at = NULL WHERE id = ?').run(x.id);
  const going = c.last();
  await c.tasks.holdOn({});
  c.adapter.status[going.id] = { status: 'cancelled' };
  await until(() => !c.tasks.activeRun(x.id));
  assert.ok(getTask(c.db, x.ref).paused_at, 'the hold paused it');
  await c.pass(HOUR);
  assert.deepEqual([c.one(x.job).held, c.one(x.job).skipped], ['the hold on all work', ''], 'kept, not missed');
  assert.match(strip(c, x.ref), /The step booked for [^<]* hasn&#39;t run, because all work is on hold/);
  // Paused by its owner instead, the pause is what holds it and nothing blames the switch.
  c.db.prepare("UPDATE tasks SET paused_note = '{}' WHERE id = ?").run(x.id);
  assert.doesNotMatch(strip(c, x.ref), /because all work is on hold/);
});

test('a start that is refused is said on the task and tried again, never in a tight loop and never over an open question', async (t) => {
  const c = await start(t);
  const x = await onceIn(c, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
  const good = c.adapter.startRun;
  let tries = 0;
  c.adapter.startRun = async () => { tries++; throw Object.assign(new Error('model not found'), { status: 400 }); };
  await c.pass(HOUR + MIN);
  await until(() => c.one(x.job).skipped);
  await c.pass(1000);
  await c.pass(1000);
  assert.equal(tries, 1);
  assert.match(c.one(x.job).skipped, /Couldn't start .*model not found/);
  assert.equal(getTask(c.db, x.ref).needs, 'Which one?');
  assert.match((await c.as('fin', `/t/${x.ref}`)).text, /rep-next">Trying again [^<]*Couldn[^<]*start[^<]*model not found/);
  c.adapter.startRun = good;
  const n = c.adapter.runs.length;
  await c.pass(31 * MIN);
  assert.equal(c.adapter.runs.length, n + 1);
  assert.equal(c.one(x.job).status, 'done');
});

test('its person\'s own message goes first, and the job still runs after it', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  let let_go;
  const start0 = c.adapter.startRun;
  c.adapter.startRun = (o) => (/Repeating/.test(o.input) && !let_go ? new Promise((r, no) => { let_go = r; o.signal.addEventListener('abort', () => no(o.signal.reason)); }) : start0(o));
  await c.pass(HOUR);
  await until(() => let_go);
  await c.tasks.message(x.ref, 'Quick question', { user: { id: c.who.fin } });
  await until(() => /Quick question/.test(c.last().input));
  await c.end(x.id);
  await c.pass(1000);
  assert.match(c.last().input, /Repeating job/);
});

test('an app restart starts a due job once, checked again; once means once', async (t) => {
  const c = await start(t);
  const x = await c.task('fin');
  // A day ahead by the clock: a fixed hour on a later date passes the 36-hour rule when the tests run late in the evening.
  const d = ukAt(c.clock.at + 24 * HOUR);
  const r = await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'Ring the bank', every: 'once', ...d });
  assert.equal(r.repeats.length, 1, JSON.stringify(r));
  assert.equal((await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'Ring the bank', every: 'once', ...d })).repeats.length, 1, 'asked twice, there once');
  await c.end(x.id);
  const n = c.adapter.runs.length;
  // Handed over just before the app went down: nothing started, nothing written down.
  c.db.prepare('UPDATE repeats SET sent_at = ?, last_due = ? WHERE task_id = ?').run(Date.now(), c.clock.at, x.id);
  await c.pass(1000);
  await c.pass(1000);
  assert.equal(c.adapter.runs.length, n + 1);
  await c.end(x.id);
  c.db.prepare('UPDATE repeats SET next_at = NULL WHERE task_id = ?').run(x.id);
  await c.pass(HOUR);
  assert.equal(c.adapter.runs.length, n + 1);
});

test('switched off: no tool, no words about it, nothing runs, and a turn left over is refused', async (t) => {
  const c = await start(t, { on: false });
  const x = await c.task('fin');
  assert.doesNotMatch(c.last().instructions, /task_repeat/);
  assert.match((await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'x', every: 'hour' })).refused, /switched off.*Nothing was set up/i);
  await c.end(x.id);
  await assert.rejects(c.tasks.startRun(getTask(c.db, x.ref), 'repeat', '[TechTeamUp] Repeating job 1 (Every hour). x'), /switched off/);
  assert.equal((await c.as('fin', `/t/${x.ref}/repeat/1/start`, {})).status, 404);
});

test('a message held for later is its writer\'s, not the task owner\'s, and dies with their access', async (t) => {
  const c = await start(t);
  const x = await c.task('fin');
  await c.end(x.id, { status: 'needs_you', needs: 'Pay this bill?', context: 'c', action: 'Pay it' });
  const later = createLater({ db: c.db, tasks: c.tasks, log: quiet });
  const held = (k) => later.add({ kind: 'message', ref: x.ref, text: 'Go ahead', at: Date.now() + 120_000, userId: c.who[k] });
  const h = held('fin2');
  const n = c.adapter.runs.length;
  await later.sendNow(h.id);
  await until(() => c.adapter.runs.length === n + 1);
  assert.match(c.last().input, /From fin2, who is not this task's owner/);
  assert.equal(getTask(c.db, x.ref).status, 'needs_you', 'it answered nothing');
  assert.equal(runKey(c.key()).userId, c.who.fin2);
  const g = held('fin2');
  T.setPeople(c.db, c.team.Finance, [c.who.fin], 1);
  await later.sendNow(g.id);
  assert.match(later.get(g.id).error, /no longer has access/);
  assert.equal(c.adapter.runs.length, n + 1);
});

test('staff can hold a message for later: only their own, on work they see', async (t) => {
  const c = await start(t);
  const later = createLater({ db: c.db, tasks: c.tasks, ask: { start() { throw new Error('asked'); } }, log: quiet });
  const app = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, later, auth: createAuth({ db: c.db, log: quiet, delayMs: 1 }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (k) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${k}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const who = { fin: await login('fin'), fin2: await login('fin2'), owner: await login('owner') };
  const go = async (k, path, body) => {
    const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { Cookie: who[k], Origin: base, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, d: await r.json().catch(() => ({})) };
  };
  const x = await c.task('fin', 'Finance', { start: false });
  const p = await c.task('fin', 'Finance', { start: false, isPrivate: true });
  const at = new Date(Date.now() + 3600_000).toISOString();
  const mine = await go('fin', '/later', { kind: 'message', ref: x.ref, text: 'Hello', at, files: [{ id: 'someoneelses1', name: 'x' }] });
  assert.equal(mine.status, 200, JSON.stringify(mine.d));
  assert.deepEqual(mine.d.item.files, [], 'nobody else\'s file goes with it');
  // On the task too: a colleague and a company owner see neither the unsent words nor buttons they'd be refused.
  const page = async (k) => (await go(k, `/t/${x.ref}/partial`)).d.later;
  assert.match(await page('fin'), /Hello[\s\S]*Send now/);
  for (const k of ['fin2', 'owner']) assert.equal(await page(k), '', `${k} sees nothing held by fin`);
  const theirs = await go('fin2', '/later', { kind: 'message', ref: x.ref, text: 'From me', at });
  assert.match(theirs.d.later, /From me/);
  assert.doesNotMatch(theirs.d.later, /Hello/, 'nor when they hold one of their own');
  assert.doesNotMatch(await page('fin'), /From me/);
  for (const k of ['fin2', 'owner']) assert.equal((await go(k, '/later', { kind: 'message', ref: p.ref, text: 'Hi', at })).status, 404, `${k} on a private task`);
  for (const k of ['fin2', 'owner']) for (const act of ['edit', 'now', 'cancel']) assert.equal((await go(k, `/later/${mine.d.item.id}/${act}`, { text: 'Changed' })).status, 404, `${k} ${act}`);
  const a = await go('fin', '/later', { kind: 'ask', text: 'Private wish', at, team: c.team.Finance, private: true });
  assert.equal(a.status, 200, JSON.stringify(a.d));
  assert.equal(c.db.prepare('SELECT own FROM later WHERE id = ?').get(a.d.item.id).own, 1, 'held as private, so it is filed private');
  assert.deepEqual([(await go('fin', '/later')).d.items.length, (await go('fin2', '/later')).d.items.length, (await go('owner', '/later')).d.items.length], [1, 0, 0]);
  T.setPeople(c.db, c.team.Finance, [], 1);
  await later.sendNow(a.d.item.id);
  assert.match(later.get(a.d.item.id).error, /can't start work|aren't in a workspace/);
  assert.equal((await go('fin', `/later/${mine.d.item.id}/cancel`, {})).status, 200);
});

test('the Routines page lists each repeating job once, with its task, its next run and its controls, to those who may see it', async (t) => {
  const c = await start(t);
  const x = await c.daily('owner');
  const his = await c.daily('fin');
  await c.as('fin', `/t/${his.ref}/private`, { on: 1 });
  const panel = (html, tab) => html.split(`id="rpanel-${tab}"`)[1].split('role="tabpanel"')[0];
  const count = (s, re) => (s.match(re) || []).length;
  let page = (await c.as('owner', '/routines')).text;
  let on = panel(page, 'active');
  assert.equal(count(on, /class="rep-what">Quokka report/g), 1);
  assert.equal(count(on, new RegExp(`href="/t/${x.ref}"`, 'g')), 1);
  assert.match(on, /Every hour[\s\S]*Next /);
  for (const act of ['now', 'edit', 'stop']) assert.ok(on.includes(`action="/t/${x.ref}/repeat/${x.job}/${act}"`), act);
  assert.ok(!page.includes(his.ref), 'a task he may not see');
  assert.equal(new Set([...page.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])).size, count(page, / id="/g), 'no id twice');
  assert.equal((await c.as('owner', `/t/${x.ref}/repeat/${x.job}/stop`, {})).status, 200);
  page = (await c.as('owner', '/routines')).text;
  assert.ok(!panel(page, 'active').includes(x.ref));
  on = panel(page, 'off');
  assert.ok(on.includes(`/repeat/${x.job}/start"`));
  assert.ok((await c.as('fin', '/routines')).status >= 300, 'staff have no Routines page, as before');
});

// A one-off and a job every day, both due and held up by a turn their person started: the moment a change to
// their words used to be refused (the one-off) or to drop today's run (the other).
async function dueAndHeld(c) {
  const x = await c.task('fin');
  const { date, time } = ukAt(c.clock.at + HOUR);
  const same = { once: { every: 'once', date, time }, day: { every: 'day', time } };
  const id = {};
  for (const k of ['once', 'day']) id[k] = (await c.call('task_repeat', { run: c.key(), ref: x.ref, what: `Film (${k})`, ...same[k] })).repeats.at(-1).id;
  await c.end(x.id);
  await c.tasks.message(x.ref, 'Do not film today', { user: { id: c.who.fin } });
  await until(() => /Do not film/.test(c.last().input));
  await c.pass(HOUR + 45_000);
  const when = (k) => (({ next_at, due_at, held, status, rule }) => ({ next_at, due_at, held, status, rule }))(c.one(id[k]));
  for (const k of ['once', 'day']) assert.deepEqual([!!when(k).due_at, when(k).held], [true, 'another turn of the task']);
  return { ...x, same, jobs: id, when };
}
const ukAt = (ms) => ({ date: new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }), time: new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }) });
// What the page's form sends: every field, whatever was changed.
const formOf = (rule, what) => ({ what, every: rule.every, hours: '1', day: '1', date: rule.date || '', time: rule.time || '08:00', days: [] });

for (const [by, change] of [
  ['an agent', (c, x, k, what) => c.call('task_repeat', { run: c.key(), ref: x.ref, id: x.jobs[k], what, ...x.same[k] })],
  ['the page\'s form', (c, x, k, what) => c.as('fin', `/t/${x.ref}/repeat/${x.jobs[k]}/edit`, formOf(x.same[k], what))],
]) {
  test(`new words from ${by} for a job that is due are saved, and its run stays due`, async (t) => {
    const c = await start(t);
    const x = await dueAndHeld(c);
    for (const k of ['once', 'day']) {
      const was = x.when(k);
      const r = await change(c, x, k, `Film, but not the tower (${k})`);
      assert.ok(r.repeats || r.status === 200, JSON.stringify(r));
      assert.equal(c.one(x.jobs[k]).what, `Film, but not the tower (${k})`);
      assert.deepEqual(x.when(k), was, 'its timetable is as it was');
    }
    const n = c.adapter.runs.length;
    for (let i = 0; i < 2; i++) {
      await c.end(x.id);
      await c.pass(1000);
    }
    const ran = c.adapter.runs.slice(n).map((r) => /Film[^\n]*/.exec(r.input)[0]).sort();
    assert.deepEqual(ran, ['Film, but not the tower (day)', 'Film, but not the tower (once)']);
  });
}

test('a one-off moved to a time that has gone, or booked for one, is refused in words that say what to do', async (t) => {
  const c = await start(t);
  const x = await dueAndHeld(c);
  const was = c.one(x.jobs.once);
  const gone = ukAt(c.clock.at - 20 * MIN);
  const clock = ukAt(c.clock.at).time;
  const agent = await c.call('task_repeat', { run: c.key(), ref: x.ref, id: x.jobs.once, what: 'New words', every: 'once', ...gone });
  assert.match(agent.refused, new RegExp(`^Nothing was changed: .*${gone.time} has passed, and it is now ${clock} \\(UK time\\)\\. Give a later time\\. To change only the words, send id and what, with no date or time\\. If you are doing the work now, stop the job`));
  assert.ok(!agent.fault, 'an answer, not a fault');
  const page = await c.as('fin', `/t/${x.ref}/repeat/${x.jobs.once}/edit`, { ...formOf(x.same.once, 'New words'), ...gone });
  assert.equal(page.status, 400);
  assert.match(JSON.parse(page.text).error, /^Nothing was changed: .* has passed, and it is now \d\d:\d\d \(UK time\)\. Pick a later time\. To change only the words, put the date and time back as they were\. If it's being done now, press Stop\.$/);
  assert.deepEqual(c.one(x.jobs.once), was);
  const fresh = await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'Something else', every: 'once', ...gone });
  assert.match(fresh.refused, /^Nothing was booked: .* has passed.*Give a later time\. If the work is to be done now, do it now and book nothing\.$/);
  // Asked for again word for word while it is due: it is there already.
  const again = await c.call('task_repeat', { run: c.key(), ref: x.ref, what: 'Film (once)', ...x.same.once });
  assert.equal(again.repeats?.length, 2, JSON.stringify(again));
  // Really moved: the run that was due goes, and only the new time is left.
  const later = ukAt(c.clock.at + 2 * HOUR);
  assert.equal((await c.call('task_repeat', { run: c.key(), ref: x.ref, id: x.jobs.once, every: 'once', ...later })).repeats?.length, 2);
  assert.deepEqual([c.one(x.jobs.once).due_at, c.one(x.jobs.once).held], [null, '']);
  assert.ok(c.one(x.jobs.once).next_at > c.clock.at);
});

test('new words leave the timetable alone on a job every hour, one stopped, one being started and one trying again', async (t) => {
  const c = await start(t);
  const save = async (x, id, what) => {
    const was = c.one(id);
    const r = await c.as('fin', `/t/${x.ref}/repeat/${id}/edit`, formOf(JSON.parse(was.rule), what));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(c.one(id), { ...was, what });
  };
  const hourly = await c.daily();
  c.db.prepare('UPDATE tasks SET ai_wait = 1 WHERE id = ?').run(hourly.id);
  await c.pass(HOUR);
  assert.ok(c.one(hourly.job).due_at);
  await save(hourly, hourly.job, 'Due, every hour');
  const x = await dueAndHeld(c);
  await c.as('fin', `/t/${x.ref}/repeat/${x.jobs.once}/stop`, {});
  await save(x, x.jobs.once, 'Stopped, and its time has gone');
  c.db.prepare('UPDATE repeats SET due_at = NULL, held = \'\', last_due = ?, sent_at = ? WHERE id = ?').run(c.clock.at - MIN, Date.now(), x.jobs.day);
  await save(x, x.jobs.day, 'Handed over, waiting in line');
  c.db.prepare("UPDATE repeats SET status = 'on', why = '', next_at = ?, skipped = 'Couldn''t start' WHERE id = ?").run(c.clock.at + 30 * MIN, x.jobs.once);
  await save(x, x.jobs.once, 'Trying again in half an hour');
});

test('a turn that waited in line does what its job says when it starts', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  await c.pass(HOUR);
  const { input } = c.last();
  await c.end(x.id);
  const old = input.slice(input.indexOf('[TechTeamUp] Repeating job'));
  await c.as('fin', `/t/${x.ref}/repeat/${x.job}/edit`, formOf({ every: 'hour' }, 'Quokka report, $& and all'));
  await c.tasks.startRun(getTask(c.db, x.ref), 'repeat', old.slice(0, old.indexOf(' It runs again by itself')));
  assert.match(c.last().input, /whatever the last run found:\n\nQuokka report, \$& and all\n\nIt is already on the timetable: don't set it up again/);
});

test('a start that is lost leaves the job due when it was, and the next start is a new one to the agent', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  const due = c.one(x.job).next_at;
  const keys = [];
  let let_go;
  const start0 = c.adapter.startRun;
  c.adapter.startRun = (o) => {
    if (/Repeating/.test(o.input)) keys.push(o.idempotencyKey);
    return /Repeating/.test(o.input) && !let_go ? new Promise((r, no) => { let_go = r; o.signal.addEventListener('abort', () => no(o.signal.reason)); }) : start0(o);
  };
  await c.pass(HOUR);
  await until(() => let_go);
  await c.tasks.message(x.ref, 'Quick question', { user: { id: c.who.fin } });
  await until(() => /Quick question/.test(c.last().input));
  await until(() => c.one(x.job).sent_at == null);
  assert.equal(c.one(x.job).due_at, due);
  await c.pass(30 * MIN);
  await c.end(x.id);
  await c.pass(1000);
  assert.match(c.last().input, new RegExp(`Late: it was due [^.]*${ukAt(due).time} and was held up by another turn of the task`));
  assert.equal(new Set(keys).size, 2);
});

test('an install from before this gains the column, and a job being started then is still due', async (t) => {
  const c = await start(t);
  const x = await c.daily();
  c.db.exec('ALTER TABLE repeats DROP COLUMN last_due');
  c.db.prepare('UPDATE repeats SET sent_at = 5 WHERE id = ?').run(x.job);
  setupRepeats(c.db);
  setupRepeats(c.db);
  assert.equal(c.one(x.job).last_due, 5);
});
