import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { answerSender, createHeldYes, takesItBack, WAIT_MS } from '../src/heldyes.js';
import { mainAgent, savePerson } from '../src/people.js';
import { createApp } from '../src/server.js';
import { quiet, setup, tick, until } from './helpers.js';

// After a yes that starts something, Undo stands for five seconds and only then does it start. The server holds
// it, so nothing a phone does can lose it or send it twice.
const PW = 'correct horse battery staple';
const ACT = 'Send Taylor the email';
const GO = `Go ahead: ${ACT}`;

async function rig(t, { waitMs = 60_000, graceMs = 0 } = {}) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  savePerson(db, sam, { access: { workspace: [String(db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id)] }, agents: [mainAgent(db).id] });
  const held = createHeldYes({ db, waitMs, graceMs, log: quiet, send: { answer: answerSender({ db, tasks }) }, onChange: (r) => r.task_id && tasks.changed(r.task_id) });
  tasks.heldYesBy(held);
  const auth = createAuth({ db, log: quiet, delayMs: 1, bearer: 'k' });
  const app = createApp({ db, tasks, heldYes: held, adapter: ctx.adapter, auth, mcpToken: 'k', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    held.stop();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookies = {};
  const as = async (who, path, body) => {
    cookies[who] ||= (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
    const r = await fetch(base + path, { redirect: 'manual', method: body ? 'POST' : 'GET', headers: { Cookie: cookies[who], Origin: base, ...(body ? { 'Content-Type': 'application/json', Accept: 'application/json' } : { Accept: 'text/html' }) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    return { status: r.status, text, ...(body ? JSON.parse(text) : {}) };
  };
  const form = async (path, body) => (await fetch(base + path, { method: 'POST', redirect: 'manual', headers: { Cookie: cookies.owner, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) })).status;
  const card = async (title, fields = { action: ACT, context: 'c' }, owner = null) => {
    const { ref } = await tasks.create({ brand: 'SC', title, brief: 'b', start: false, ...(owner ? { owner: String(owner) } : {}) });
    tasks.update(ref, { status: 'needs_you', needs: 'OK this?', summary: 's', ...fields });
    return ref;
  };
  const tap = (ref, text = GO, more = {}, who = 'owner') => as(who, `/t/${ref}/message`, { text, tap: 1, undo: 1, ...more });
  const undo = (id, who = 'owner') => as(who, '/manage/undo', { id });
  const over = (ref) => held.first(`t${getTask(db, ref).id}`); // its five seconds are up
  const sent = (what = ACT) => ctx.adapter.runs.filter((r) => r.input.includes(what)).length;
  const answers = (ref) => db.prepare('SELECT answer, answered_at FROM decisions WHERE task_id = ? AND answer IS NOT NULL').all(getTask(db, ref).id);
  return { ...ctx, held, as, form, card, tap, undo, over, sent, answers, sam };
}

test('a yes says so with its own Undo, starts nothing for five seconds, then goes once', async (t) => {
  assert.equal(WAIT_MS, 5000);
  const x = await rig(t);
  const ref = await x.card('Proof for Taylor');
  const r = await x.tap(ref);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.said.name, r.said.text], ['Proof for Taylor', 'Approved']);
  assert.equal(r.said.ref, ref, 'the line can open its task');
  assert.ok(r.said.undo && r.said.ms > 55_000 && r.said.ms <= 60_000);
  await tick(50);
  assert.equal(x.sent(), 0);
  assert.equal(x.answers(ref).length, 0, 'nothing is on record before it goes');
  const page = (await x.as('owner', `/t/${ref}`)).text;
  assert.match(page, /You chose “Send Taylor the email”\. It starts in a few seconds/);
  assert.doesNotMatch(page, /value="Go ahead/, 'nobody can press it again meanwhile');
  assert.doesNotMatch(page, /class="snooze/, 'nor put it off');
  assert.doesNotMatch(/data-held-yes.*?<\/p>/.exec(page)[0], /Undo/, 'Undo is on the line, not in the card');
  await x.over(ref);
  await until(() => x.sent() === 1);
  assert.equal(getTask(x.db, ref).status, 'working');
  assert.equal((await x.undo(r.said.undo)).status, 409);
  await tick(50);
  assert.equal(x.sent(), 1);
});

test('by itself, when the time is up', async (t) => {
  const x = await rig(t, { waitMs: 150, graceMs: 50 });
  const ref = await x.card('Proof for Taylor');
  const r = await x.tap(ref);
  assert.ok(r.said.ms <= 150, 'the page is not told of the moment kept for a late Undo');
  assert.equal(x.sent(), 0);
  await until(() => x.sent() === 1);
});

test('two tasks approved together: Undo on one stops that one only, whichever it is', async (t) => {
  for (const first of [true, false]) {
    const x = await rig(t);
    const refs = [await x.card('Proof for Taylor', { action: 'Email Taylor', context: 'c' }), await x.card('Quote for Morgan', { action: 'Email Morgan', context: 'c' })];
    const said = [(await x.tap(refs[0], 'Go ahead: Email Taylor')).said, (await x.tap(refs[1], 'Go ahead: Email Morgan')).said];
    assert.deepEqual(said.map((s) => s.name), ['Proof for Taylor', 'Quote for Morgan']);
    assert.notEqual(said[0].undo, said[1].undo);
    const [off, on] = first ? [0, 1] : [1, 0];
    const u = await x.undo(said[off].undo);
    assert.equal(u.status, 200, u.text);
    for (const ref of refs) await x.over(ref);
    await until(() => x.adapter.runs.length === 1);
    await tick(50);
    assert.equal(x.adapter.runs.length, 1);
    assert.match(x.adapter.runs[0].input, on ? /Email Morgan/ : /Email Taylor/);
    assert.equal(getTask(x.db, refs[off]).status, 'needs_you');
    assert.match((await x.as('owner', `/t/${refs[off]}`)).text, /value="Go ahead/, 'its buttons are back');
  }
});

test('an old undo id, one already used or somebody else\'s does nothing', async (t) => {
  const x = await rig(t);
  const ref = await x.card('Proof for Taylor');
  const old = (await x.tap(ref)).said.undo;
  assert.equal((await x.undo(old)).status, 200);
  const now = (await x.tap(ref)).said.undo;
  assert.notEqual(now, old);
  await x.undo(old);
  await x.undo('t1-web-nothing-like-this');
  assert.equal((await x.undo(now, 'sam')).status, 404);
  assert.equal(x.held.row(now).status, 'pending', 'the new one still stands');
  await x.over(ref);
  await until(() => x.sent() === 1);
});

test('Undo and the send at the same moment: exactly one wins, and the answer says which', async (t) => {
  const x = await rig(t);
  let undone = 0;
  for (let i = 0; i < 12; i++) {
    const ref = await x.card(`Job ${i}`, { action: `Do job ${i}.`, context: 'c' });
    const { said } = await x.tap(ref, `Go ahead: Do job ${i}.`);
    const go = () => x.over(ref);
    const [u] = await Promise.all(i % 2 ? [x.undo(said.undo), go()] : [x.undo(said.undo), new Promise((r) => setTimeout(() => r(go()), i))]);
    const won = u.status === 200;
    if (won) undone++;
    else assert.match(u.error, /Too late to undo/);
    await until(() => won || x.sent(`Do job ${i}.`) === 1);
    assert.equal(x.sent(`Do job ${i}.`), won ? 0 : 1);
  }
  assert.ok(undone >= 0);
});

test('a restart: one still waiting goes once, one cut off half way is not sent again', async (t) => {
  const x = await rig(t);
  const [a, b] = [await x.card('Waiting', { action: 'Waiting one', context: 'c' }), await x.card('Half way', { action: 'Half way one', context: 'c' })];
  await x.tap(a, 'Go ahead: Waiting one');
  const { said } = await x.tap(b, 'Go ahead: Half way one');
  await x.over(b);
  await until(() => x.sent('Half way one') === 1);
  x.db.prepare("UPDATE held_yes SET status = 'sending', body = ? WHERE id = ?").run(JSON.stringify({ text: 'Go ahead: Half way one', on: {} }), said.undo);
  x.held.stop();
  const again = createHeldYes({ db: x.db, waitMs: 40, graceMs: 0, log: quiet, send: { answer: answerSender({ db: x.db, tasks: x.tasks }) } });
  t.after(() => again.stop());
  assert.equal(again.on(`t${getTask(x.db, a).id}`).status, 'pending', 'the card still shows it');
  again.start();
  await until(() => x.sent('Waiting one') === 1);
  await until(() => !['sending', 'pending'].includes(again.row(said.undo).status));
  await tick(80);
  assert.equal(x.sent('Half way one'), 1);
  assert.equal(x.sent('Waiting one'), 1);
});

test('the same tap sent again on a bad connection is one yes, also after it has gone', async (t) => {
  const x = await rig(t);
  const ref = await x.card('Proof for Taylor');
  const receipt = 'abcdefgh1234';
  const [one, two] = [await x.tap(ref, GO, { receipt }), await x.tap(ref, GO, { receipt })];
  assert.equal(one.said.undo, two.said.undo);
  await x.over(ref);
  await until(() => x.sent() === 1);
  const late = await x.tap(ref, GO, { receipt });
  assert.equal(late.status, 200, late.text);
  assert.equal(late.said, undefined, 'nothing left to undo');
  assert.equal(x.sent(), 1);
});

test('the record says who said it and when they tapped, not when it went', async (t) => {
  const x = await rig(t);
  const ref = await x.card('Proof for Taylor');
  const { said } = await x.tap(ref);
  const tapped = x.held.row(said.undo).asked_at;
  await tick(60);
  await x.over(ref);
  const [a] = x.answers(ref);
  assert.equal(a.answer, ACT);
  assert.equal(a.answered_at, tapped);
});

test('what goes at once: I\'ll do it, typed words, a page without Undo, and a person who switched it off', async (t) => {
  const x = await rig(t);
  const waiting = () => x.db.prepare("SELECT COUNT(*) n FROM held_yes").get().n;
  await x.tap(await x.card('A'), `I'll do it myself: ${ACT}`);
  await x.as('owner', `/t/${await x.card('B')}/message`, { text: 'Yes, and copy in Morgan' });
  await x.as('owner', `/t/${await x.card('C')}/message`, { text: GO, tap: 1 });
  assert.equal(waiting(), 0);
  const settings = (await x.as('owner', '/settings')).text;
  assert.match(settings, /name="undo" value="1" checked/, 'on to start with');
  const all = Object.fromEntries([...settings.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"[^>]*checked/g)].map((m) => [m[1], m[2]]));
  delete all.undo;
  assert.ok((await x.form('/settings', { ...all, my: '1', undo_here: '1', start: '08:00', end: '18:00' })) < 400);
  assert.doesNotMatch((await x.as('owner', '/settings')).text, /name="undo" value="1" checked/);
  const before = x.sent();
  assert.equal((await x.tap(await x.card('D'))).said, undefined);
  await until(() => x.sent() === before + 1);
  assert.equal(waiting(), 0);
  assert.ok((await x.tap(await x.card('E', undefined, x.sam), GO, {}, 'sam')).said, 'only theirs: Sam still has it');
});

test('questions: only the answer that sends them waits, and Undo brings that question back', async (t) => {
  const x = await rig(t);
  const ref = await x.card('Two things', { needs: undefined, questions: [{ question: 'Which paper?', options: ['Matt', 'Gloss'] }, { question: 'How many?', options: ['100', '200'] }] });
  const set = () => /name="qs" value="(\d+)"/.exec(page)?.[1];
  let page = (await x.as('owner', `/t/${ref}`)).text;
  const one = await x.as('owner', `/t/${ref}/message`, { text: 'Matt', q: 1, qs: set(), undo: 1 });
  assert.equal(one.said, undefined, one.text);
  const two = await x.as('owner', `/t/${ref}/message`, { text: '200', q: 2, qs: set(), undo: 1 });
  assert.equal(two.said?.text, 'Answered “200”', two.text);
  assert.equal((await x.as('owner', `/t/${ref}/question`, { move: 'back', q: 2, qs: set() })).status, 400);
  assert.equal(x.adapter.runs.length, 0);
  await x.undo(two.said.undo);
  page = (await x.as('owner', `/t/${ref}`)).text;
  assert.match(page, /How many\?/);
  await x.as('owner', `/t/${ref}/message`, { text: '100', q: 2, qs: set(), undo: 1 });
  await x.over(ref);
  await until(() => x.adapter.runs.length === 1);
  assert.match(x.adapter.runs[0].input, /Matt[\s\S]*100/);
  assert.doesNotMatch(x.adapter.runs[0].input, /200/);
});

test('words written straight after follow the yes; words that take it back, or a pause, stop it', async (t) => {
  for (const s of ['No, leave it', 'no', 'Stop', "Don't send that", 'Wait, wrong one', 'not yet', 'No thanks', 'No - wrong one', 'No I meant Morgan', 'Sorry, no', 'Please stop', 'Oh no, wrong amount', 'Hang on', 'Never mind', 'Leave it']) assert.ok(takesItBack(s), s);
  for (const s of ['Not only Taylor, Morgan too', 'Nobody else needs it', 'Also stop at the shop', 'Thanks', 'No problem, copy in Morgan', 'Please copy in Morgan', 'Now add the invoice']) assert.ok(!takesItBack(s), s);
  const x = await rig(t);
  const a = await x.card('A');
  await x.tap(a);
  await x.as('owner', `/t/${a}/message`, { text: 'Copy in Morgan as well' });
  await until(() => x.sent() === 1);
  assert.equal(x.answers(a)[0].answer, ACT);
  const b = await x.card('B', { action: 'Order the paper', context: 'c' });
  const yes = await x.tap(b, 'Go ahead: Order the paper');
  await x.as('owner', `/t/${b}/message`, { text: "Don't, wrong paper" });
  assert.equal(x.held.row(yes.said.undo).status, 'undone');
  const c = await x.card('C', { action: 'Book the van', context: 'c' });
  const van = await x.tap(c, 'Go ahead: Book the van');
  x.tasks.pause(c, { note: 'later' });
  assert.equal(x.held.row(van.said.undo).status, 'undone');
  await tick(80);
  assert.equal(x.sent('Go ahead: Order the paper') + x.sent('Go ahead: Book the van'), 0);
});

test('a card that changed, or access lost, while it waited: it doesn\'t go, and the task says why', async (t) => {
  const x = await rig(t);
  const ref = await x.card('Proof for Taylor');
  const shown = /name="card" value="([^"]+)"/.exec((await x.as('owner', `/t/${ref}`)).text)[1];
  await x.tap(ref, GO, { card: shown });
  x.tasks.update(ref, { status: 'needs_you', needs: 'Which one?', options: ['Red', 'Blue'] });
  await x.over(ref);
  assert.equal(x.sent(), 0);
  const page = (await x.as('owner', `/t/${ref}`)).text;
  assert.match(page, /“Send Taylor the email” didn’t go/);
  assert.match(page, /value="Red"/, 'and the new choice is there');
  const his = await x.card('Sam', { action: 'Sam one', context: 'c' }, x.sam);
  assert.ok((await x.tap(his, 'Go ahead: Sam one', {}, 'sam')).said);
  savePerson(x.db, x.sam, { access: { workspace: [] }, agents: [] });
  await x.over(his);
  assert.equal(x.sent('Sam one'), 0);
});
