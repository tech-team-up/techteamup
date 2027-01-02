// Somebody asks for more, or their job has changed: an owner's tap gives it, and nothing else does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import * as K from '../src/knows.js';
import { startKnows } from '../src/knowsrun.js';
import { createApp } from '../src/server.js';
import * as T from '../src/teams.js';
import { shownOf } from '../src/wants.js';
import { quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
async function company(t) {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  await setOwner(db, 'nick@example.test', PW); db.prepare("UPDATE users SET name = 'Nick' WHERE id = 1").run();
  const [steve, scott] = [Number(await addPerson(db, { email: 'steve@example.test', name: 'Steve', role: 'member', password: PW })), Number(await addPerson(db, { email: 'scott@example.test', name: 'Scott', role: 'member', password: PW }))];
  let work; T.startTeams(db, 'one', (n) => (work = ensureTag(db, n, 'brand').brand_id), 1); T.setStanding(db, 1, 'owner', 1); T.setPeople(db, work, [steve, scott], 1);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  const id = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES ('MORE-1', ?, 'Check a payment', 'x', 'waiting', 's-more', ?, 1, 1)").run(work, steve).lastInsertRowid);
  const notes = []; tasks.note = async (ref, text, o) => { notes.push({ ref, text, ...o }); return {}; };
  let rows = []; const asked = []; const complete = async (_s, u) => { asked.push(`${_s}\n${u}`); return JSON.stringify({ rows: rows.map((r) => ({ asked: true, ...r })) }); };
  const knows = startKnows({ db, tasks, adapter, complete, log: quiet }); const alerts = []; knows.wants.alert = (...a) => alerts.push(a);
  for (const [name, details] of [['Selling prices', ['price', 'lowest price']], ['Supplier payments', ['amount', 'bank details']], ['Profit', ['amount']]]) K.addKind(db, { name, details });
  K.setJob(db, 1, steve, 'Sets the prices'); K.suggest(db, steve, [{ kind: 'Selling prices', level: 'all' }, { kind: 'Supplier payments', level: 'none' }, { kind: 'Profit', level: 'none' }]); K.confirm(db, 1, steve, K.stamp(K.rowsOf(db, steve, 'suggested')));
  const has = (u) => Object.fromEntries(K.rowsOf(db, u, 'on').map((r) => [r.name, K.sayLevel(r)]));
  const serve = async () => {
    const server = createApp({ db, tasks, adapter, knows, auth: createAuth({ db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0); t.after(() => (server.closeAllConnections(), server.close())); const base = `http://127.0.0.1:${server.address().port}`;
    const as = async (email) => { const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email, password: PW }) }); const cookie = r.headers.getSetCookie().map((x) => x.split(';')[0]).join('; '); return async (path, body) => { const q = await fetch(base + path, { method: body ? 'POST' : 'GET', redirect: 'manual', headers: { cookie, origin: base, accept: 'text/html', ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(body ? { body: new URLSearchParams(body) } : {}) }); return { status: q.status, text: await q.text() }; }; };
    return { base, as };
  };
  return { db, knows, wants: knows.wants, steve, scott, id, notes, alerts, asked, has, serve, says: (r) => { rows = r; } };
}
const MORE = [{ kind: 'Supplier payments', level: 'some', leaves: ['bank details'] }, { kind: 'Selling prices', level: 'none' }, { kind: 'Profit', level: 'none' }];

test('asking adds only what was asked, and nothing changes until an owner says yes', async (t) => {
  const c = await company(t); c.says(MORE); const before = c.has(c.steve);
  const r = await c.wants.ask({ by: c.steve, uid: c.steve, what: 'I check supplier payments now', taskId: c.id }); assert.equal(r.asked, true); assert.deepEqual(c.has(c.steve), before); assert.match(c.asked.at(-1), /They ask for more themselves/);
  assert.deepEqual(K.toldTo(c.db, 1).map((x) => [x.text, x.href]), [['Steve is asking for more from the agent.', r.href]]); assert.deepEqual(c.alerts[0][0], [1]); assert.doesNotMatch(c.alerts[0].join(' '), /payments/); assert.equal(K.toldTo(c.db, c.steve).length, 0);
  assert.deepEqual(K.rowsOf(c.db, c.steve, 'suggested').map((x) => x.name), ['Supplier payments'], 'what he has isn’t taken away by his own asking');
  assert.throws(() => c.wants.answer(r.id, c.steve, true, shownOf(c.db, c.steve)), /owner/); assert.throws(() => c.wants.answer(r.id, 1, true, 'something else'), /changed while/); assert.deepEqual(c.has(c.steve), before);
  c.wants.answer(r.id, 1, true, shownOf(c.db, c.steve)); assert.deepEqual(c.has(c.steve), { ...before, 'Supplier payments': 'everything except bank details' });
  assert.equal(K.toldTo(c.db, 1).length, 0); assert.equal(c.notes.length, 1); assert.equal(c.notes[0].act, true); assert.equal(c.notes[0].from, c.steve); assert.doesNotMatch(c.notes[0].text, /payment|bank|Steve/i, 'others may read the task'); assert.throws(() => c.wants.answer(r.id, 1, false, ''), /already/);
});

test('not now leaves everything as it was, and asking for what they have asks nobody', async (t) => {
  const c = await company(t); c.says(MORE); const before = c.has(c.steve); const r = await c.wants.ask({ by: c.steve, uid: c.steve, what: 'Payments', taskId: c.id }); assert.throws(() => c.wants.answer(r.id, 1, false, ''), /changed while/); c.wants.answer(r.id, 1, false, shownOf(c.db, c.steve));
  assert.deepEqual(c.has(c.steve), before); assert.equal(K.rowsOf(c.db, c.steve, 'suggested').length, 0); assert.match(c.notes[0].text, /not now/);
  K.addKind(c.db, { name: 'Projects', details: [] }); await c.wants.ask({ by: c.steve, uid: c.steve, what: 'x' }); assert.match(c.asked.at(-1), /- Projects: nothing/, 'nobody has decided on it, so it isn’t given along with something else'); c.wants.answer(c.wants.openFor(c.steve)[0].id, 1, false, shownOf(c.db, c.steve));
  c.says([{ kind: 'Selling prices', level: 'all' }]); assert.deepEqual(await c.wants.ask({ by: c.steve, uid: c.steve, what: 'Prices' }), { asked: false, why: 'nothing' }); assert.deepEqual(await c.wants.ask({ by: 1, uid: 1, what: 'All' }), { asked: false, why: 'owner' });
  await assert.rejects(c.wants.ask({ by: c.steve, uid: c.scott, what: 'x' }), /only ask for themselves/);
});

test('a changed job: an owner says so once, sees what starts and what stops, and the job line follows', async (t) => {
  const c = await company(t); c.says([{ kind: 'Supplier payments', level: 'all' }, { kind: 'Selling prices', level: 'none' }, { kind: 'Profit', level: 'none' }]);
  const r = await c.wants.ask({ by: 1, uid: c.steve, what: 'Steve pays suppliers now and Scott sets prices', job: 'Pays the suppliers' }); assert.match(c.asked.at(-1), /Their job has changed/); assert.match(c.asked.at(-1), /Job: Pays the suppliers/); assert.equal(K.jobOf(c.db, c.steve), 'Sets the prices'); assert.equal(c.has(c.steve)['Selling prices'], 'all of it', 'he can go on working meanwhile');
  const { as } = await c.serve(); const nick = await as('nick@example.test'); const steve = await as('steve@example.test'); assert.notEqual((await steve(r.href)).status, 200); assert.notEqual((await steve(r.href, { answer: 'yes', seen: '' })).status, 200);
  const page = await nick(r.href); assert.equal(page.status, 200); assert.match(page.text, /Change what Steve gets/); assert.match(page.text, /Supplier payments<\/b><span>All of it/); assert.match(page.text, /Selling prices<\/b><span>Stops getting this/); assert.match(page.text, /Pays the suppliers/); assert.doesNotMatch(page.text, /Profit<\/b>/);
  const seen = /name="seen" value="([^"]*)"/.exec(page.text)[1].replaceAll('&quot;', '"'); const done = await nick(r.href, { answer: 'yes', seen }); assert.match(done.text, /Steve has this now/); assert.match(done.text, /Supplier payments<\/b><span>All of it/); assert.deepEqual(c.has(c.steve), { Profit: 'nothing', 'Selling prices': 'nothing', 'Supplier payments': 'all of it' }); assert.equal(K.jobOf(c.db, c.steve), 'Pays the suppliers');
});

test('said yes to on Who gets what instead, it is answered there too; somebody who leaves takes theirs along', async (t) => {
  const c = await company(t); c.says(MORE); await c.wants.ask({ by: c.steve, uid: c.steve, what: 'Payments', taskId: c.id }); const { as } = await c.serve(); const nick = await as('nick@example.test');
  await nick(`/admin/knows/${c.steve}/confirm`, { seen: K.stamp(K.rowsOf(c.db, c.steve, 'suggested')) }); assert.equal(c.wants.openFor(c.steve).length, 0); assert.match(c.notes[0].text, /said yes/);
  await c.wants.ask({ by: c.scott, uid: c.scott, what: 'Payments' }); assert.equal(c.wants.openFor(c.scott).length, 1); c.db.prepare('UPDATE users SET deleted_at = 1 WHERE id = ?').run(c.scott); assert.equal(c.wants.openFor(c.scott).length, 0);
});

test('an owner gives what they read: a job waiting, another owner’s change, and two people asking on one task', async (t) => {
  const c = await company(t); c.says(MORE); const rows = (u) => K.rowsOf(c.db, u, 'suggested');
  const r = await c.wants.ask({ by: 1, uid: c.steve, what: 'He pays suppliers now', job: 'Pays the suppliers', taskId: c.id }); const was = shownOf(c.db, c.steve); const { as } = await c.serve(); const nick = await as('nick@example.test');
  await nick(`/admin/knows/${c.steve}/confirm`, { seen: K.stamp(rows(c.steve)) }); assert.equal(c.has(c.steve)['Supplier payments'], 'nothing', 'the new job wasn’t sent back, so it wasn’t read'); await nick('/admin/knows/confirm', { seen: `${c.steve} ${K.stamp(rows(c.steve))}` }); assert.equal(c.has(c.steve)['Supplier payments'], 'nothing'); assert.match((await nick('/admin/knows')).text, /Their job from now on<\/h4><p>Pays the suppliers/);
  await c.wants.ask({ by: 1, uid: c.steve, what: 'Again', job: 'Something else', taskId: c.id }); assert.throws(() => c.wants.answer(r.id, 1, true, was), /changed while/);
  K.suggest(c.db, c.steve, [{ kind: 'Supplier payments', level: 'all' }], [K.kindNamed(c.db, 'Supplier payments')]); c.wants.answer(r.id, 1, false, shownOf(c.db, c.steve)); assert.deepEqual(rows(c.steve).map((x) => [x.name, x.level]).filter(([, l]) => l === 'all'), [['Supplier payments', 'all']], 'changed by an owner since: still waits for a yes');
  const d = await company(t); d.says(MORE); await d.wants.ask({ by: d.steve, uid: d.steve, what: 'Mine', taskId: d.id }); await d.wants.ask({ by: 1, uid: d.steve, what: 'The owner’s', taskId: d.id }); assert.deepEqual(d.wants.openFor(d.steve).map((w) => [w.by_id, w.what]), [[d.steve, 'Mine'], [1, 'The owner’s']]);
});

test('given part of everybody’s, nobody loses any of their own', async (t) => {
  const c = await company(t); const kind = K.kindNamed(c.db, 'Profit'); const own = () => K.allowed(c.db, c.steve, { kind, details: ['amount'], aboutId: c.steve, subjectOk: true }); assert.deepEqual(own(), { ok: true, leaves: [] });
  K.suggest(c.db, c.steve, [{ kind: 'Profit', level: 'some', leaves: ['amount'] }], [kind]); K.confirm(c.db, 1, c.steve, K.stamp(K.rowsOf(c.db, c.steve, 'suggested'))); assert.deepEqual(own(), { ok: true, leaves: [] });
});

test('the newest job wins, the same ask elsewhere hears the answer, and an unrelated one doesn’t', async (t) => {
  const c = await company(t); c.says([]); const two = Number(c.db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) SELECT 'MORE-2', brand_id, 'Two', 'x', 'waiting', 's-two', owner_id, 1, 1 FROM tasks WHERE id = ?").run(c.id).lastInsertRowid);
  const a = { by: 1, uid: c.steve, what: 'x' }; await c.wants.ask({ ...a, job: 'One', taskId: c.id }); await c.wants.ask({ ...a, job: 'Two', taskId: two }); await c.wants.ask({ ...a, job: 'Three', taskId: c.id }); assert.match(shownOf(c.db, c.steve), /Three/);
  const d = await company(t); d.says(MORE); await d.wants.ask({ by: d.steve, uid: d.steve, what: 'Payments', taskId: d.id }); assert.equal((await d.wants.ask({ by: d.steve, uid: d.steve, what: 'Payments again', taskId: null })).asked, true); d.says([{ kind: 'Selling prices', level: 'all' }, { kind: 'Supplier payments', level: 'none' }, { kind: 'Profit', level: 'none' }]); assert.deepEqual(await d.wants.ask({ by: d.steve, uid: d.steve, what: 'Something nobody has recorded' }), { asked: false, why: 'nothing' }); assert.doesNotMatch(d.asked.at(-1), /Supplier payments: everything/, 'worked out from what he has');
  await d.wants.ask({ by: 1, uid: d.steve, what: 'Something else' }); assert.deepEqual(K.rowsOf(d.db, d.steve, 'suggested').map((x) => [x.name, x.level]), [['Supplier payments', 'some']], 'an owner’s other ask leaves what is waiting alone');
});

test('only what was asked about is put to an owner, and a yes that can’t be finished gives nothing', async (t) => {
  const c = await company(t); c.says([...MORE.slice(0, 1), { kind: 'Profit', level: 'all', asked: false }]); const r = await c.wants.ask({ by: c.steve, uid: c.steve, what: 'Payments', taskId: c.id }); assert.deepEqual(K.rowsOf(c.db, c.steve, 'suggested').map((x) => x.name), ['Supplier payments']);
  const before = c.has(c.steve); c.db.exec("CREATE TRIGGER broken BEFORE UPDATE OF ended_at ON info_wants BEGIN SELECT RAISE(ABORT, 'disk'); END"); assert.throws(() => c.wants.answer(r.id, 1, true, shownOf(c.db, c.steve)), /disk/); assert.deepEqual(c.has(c.steve), before); assert.equal(c.notes.length, 0);
  c.db.exec('DROP TRIGGER broken'); c.wants.answer(r.id, 1, true, shownOf(c.db, c.steve)); assert.equal(c.has(c.steve)['Supplier payments'], 'everything except bank details'); assert.equal(c.notes.length, 1);
});

const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
for (const [size, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 780 }]]) {
  test(`an owner’s yes on the real page, ${size}`, { skip: !CHROME && 'no Chrome', timeout: 120000 }, async (t) => {
    const c = await company(t); c.says(MORE); const r = await c.wants.ask({ by: c.steve, uid: c.steve, what: 'I check what we’ve paid suppliers now, so I need to see supplier payments', taskId: c.id }); const { base } = await c.serve();
    const { chromium } = await import('playwright-core'); const browser = await chromium.launch({ executablePath: CHROME }); t.after(() => browser.close()); const page = await (await browser.newContext({ viewport })).newPage(); page.setDefaultTimeout(60000);
    await page.goto(`${base}/login`); await page.fill('input[name=email]', 'nick@example.test'); await page.fill('input[name=password]', PW); await Promise.all([page.waitForURL((u) => !/login/.test(u.pathname)), page.click('form button[type=submit], form button.primary, form button:not([type=button])')]);
    await page.goto(base); await page.locator('.kn-told').getByText('Steve is asking for more from the agent.').waitFor(); await page.click('.kn-told a'); await page.waitForURL(`**${r.href}`); const shot = async (n) => process.env.SHOTS_DIR && page.screenshot({ path: `${process.env.SHOTS_DIR}/want-${n}-${size}.png` }); await shot('ask');
    await page.getByRole('button', { name: 'Yes, give Steve this' }).click(); await page.getByText('Steve has this now').waitFor(); await shot('yes'); await until(() => c.has(c.steve)['Supplier payments'] === 'everything except bank details');
  });
}
