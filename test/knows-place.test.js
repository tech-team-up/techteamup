import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createAsk } from '../src/ask.js';
import * as K from '../src/knows.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { startKnows } from '../src/knowsrun.js';
import { createLater } from '../src/later.js';
import { createApp } from '../src/server.js';
import { saveWorkspaceRule } from '../src/people.js';
import * as T from '../src/teams.js';
import { askTeam, askTeams } from '../src/teamsviews.js';
import { pageReady, quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
// Alex owns the company. Work is everybody's, Personal the owners' own.
async function company(t, { on = true } = {}) {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  await setOwner(db, 'alex@example.test', PW);
  const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  let work; T.startTeams(db, 'one', (n) => (work = ensureTag(db, n, 'brand').brand_id), 1); T.setStanding(db, 1, 'owner', 1); T.setPeople(db, work, [sam], 1);
  for (const x of T.allTeams(db)) if (x.brand_id !== work) T.removeTeam?.(db, x.brand_id, 1);
  const home = ensureTag(db, 'Personal', 'brand').brand_id; T.saveTeam(db, home, { entry: 'hidden' }, 1);
  const put = () => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run(); if (on) put();
  const sent = []; let place = { n: 0, sure: true }; let asked = 0; let down = false; let sorted = null;
  const complete = async (system, user) => {
    if (!/which workspace it belongs in/.test(system)) return JSON.stringify(sorted ? sorted(user) : { facts: [], asks: [], clean: user.match(/Order boxes|Book my leave|Plan something/)?.[0] || 'Go', bare: 'Go' });
    asked++; if (down) throw new Error('away');
    return JSON.stringify(typeof place === 'function' ? place(user) : place);
  };
  const known = new Set(); const ask = { start: (text, o) => { sent.push({ text, team: o.team, own: o.own }); known.add(o.id || 'x'); return o.id || 'x'; }, get: (id) => (known.has(id) ? { id, status: 'running' } : null) };
  const knows = startKnows({ db, tasks, ask, adapter, complete, log: quiet });
  return { db, tasks, adapter, ask, knows, sam, work, home, sent, put, say: (p) => { place = p; }, fail: () => { down = true; }, sort: (f) => { sorted = f; }, asked: () => asked, at: (user, name) => Number(user.match(new RegExp(`(\\d+): ${name}\\.`))[1]) };
}
const last = (c) => { const { team, own } = c.sent.at(-1); return { team, own: !!own }; };

test('nobody says who it is for: staff in one workspace go there, an owner’s goes where it plainly belongs, and a doubt stays theirs', async (t) => {
  const c = await company(t);
  await c.ask.begin('Order boxes', { userId: c.sam }); assert.deepEqual(last(c), { team: c.work, own: false }); assert.equal(c.asked(), 0, 'one workspace: nothing to work out');
  c.say((u) => { assert.match(u, /Personal\. Read by (its writer alone|company owners only)/); assert.match(u, /staff included/); return { n: c.at(u, T.team(c.db, c.work).name), sure: true }; });
  await c.ask.begin('Order boxes', { userId: 1 }); assert.deepEqual(last(c), { team: c.work, own: false });
  c.say((u) => ({ n: c.at(u, 'Personal'), sure: true })); await c.ask.begin('Book my leave', { userId: 1, team: '' }); assert.equal(last(c).team, c.home);
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: false })); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.work, own: true }, 'could be either: seen by its writer alone');
  for (const odd of [{ n: 99, sure: true }, { n: null }, {}]) { c.say(odd); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: true }, JSON.stringify(odd)); }
  c.fail(); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: true }, 'not worked out: theirs alone');
});
test('Private and a workspace somebody did choose are kept', async (t) => {
  const c = await company(t);
  await c.ask.begin('Order boxes', { userId: c.sam, own: true }); assert.deepEqual(last(c), { team: c.work, own: true });
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true })); await c.ask.begin('Order boxes', { userId: 1, own: true }); assert.deepEqual(last(c), { team: c.work, own: true });
  const n = c.asked(); await c.ask.begin('Order boxes', { userId: 1, team: c.work }); assert.deepEqual(last(c), { team: c.work, own: false }); assert.equal(c.asked(), n);
});
test('the box and the Share page ask only while it is off; Send later keeps Private and works the place out as it goes', async (t) => {
  const c = await company(t, { on: false }); const alex = { id: 1, role: 'admin' }; const sam = { id: c.sam, role: 'member' };
  assert.match(askTeam(c.db, alex), /Who is this for\?/); assert.equal(askTeams(c.db, alex).length, T.startsIn(c.db, 1).length);
  c.put();
  for (const me of [alex, sam]) { const h = askTeam(c.db, me); assert.doesNotMatch(h, /Who is this for|name="team"/); assert.match(h, /data-chosen/); assert.match(h, /name="private"/); assert.doesNotMatch(h, /checked/); assert.deepEqual(askTeams(c.db, me), []); }
  const later = createLater({ db: c.db, tasks: c.tasks, ask: c.ask, log: quiet, attachments: async () => null, claim() {}, discard() {} }); t.after(() => later.stop?.());
  const server = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, ask: c.ask, later, knows: c.knows, auth: createAuth({ db: c.db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email: 'alex@example.test', password: PW }) });
  const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true }));
  assert.equal((await post('/ask', { text: 'Order boxes' })).status, 200); assert.deepEqual(last(c), { team: c.work, own: false });
  for (const [priv, own] of [[undefined, false], ['1', true]]) {
    const r = await post('/later', { kind: 'ask', text: 'Order boxes', at: new Date(Date.now() + 3600e3).toISOString(), private: priv }); assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = c.db.prepare("SELECT * FROM later WHERE status = 'pending'").get(); assert.equal(row.team_id, null); assert.equal(row.own, own ? 1 : null);
    const n = c.sent.length; await post(`/later/${row.id}/now`, {}); for (let i = 0; i < 40 && c.sent.length === n; i++) await new Promise((f) => setTimeout(f, 50));
    assert.deepEqual(last(c), { team: c.work, own });
  }
  const share = await (await fetch(`${base}/share`, { headers: { cookie, accept: 'text/html' } })).text(); assert.doesNotMatch(share, /data-ask data-team/); assert.match(share, /data-ask/);
});

test('a voice note is placed by its words, and one that couldn’t be typed up is its writer’s alone', async (t) => {
  const c = await company(t); const notes = { heard: { id: 'heard', kind: 'audio', name: 'a.m4a', transcript: null }, lost: { id: 'lost', kind: 'audio', name: 'b.m4a', transcript: null } };
  startKnows({ db: c.db, tasks: c.tasks, ask: c.ask, adapter: c.adapter, log: quiet, files: { row: (x) => notes[x], transcriber: { wait: async () => { notes.heard.transcript = 'Order boxes'; } } }, complete: async (s, u) => (/which workspace/.test(s) ? JSON.stringify({ n: c.at(u, T.team(c.db, c.work).name), sure: /Order boxes/.test(u) }) : JSON.stringify({ facts: [], asks: [], clean: 'Order boxes', bare: 'Order boxes' })) });
  await c.ask.begin('', { userId: 1, files: ['heard'] }); assert.deepEqual(last(c), { team: c.work, own: false });
  await c.ask.begin('', { userId: c.sam, files: ['lost'] }); assert.deepEqual(last(c), { team: c.work, own: true });
});

test('it switches on when every agent answers through its add-on, and says which one doesn’t', async (t) => {
  const c = await company(t, { on: false }); let ready = new Error('404');
  const agent = { ...c.adapter, plain: async () => { if (ready instanceof Error) throw ready; return ready; } };
  const k = startKnows({ db: c.db, tasks: { knowsBy() {} }, adapter: { ...agent, forAgent: () => agent }, log: quiet });
  await assert.rejects(k.setOn(1, true), /didn’t answer, or its TechTeamUp add-on/); assert.equal(k.on(), false);
  ready = { text: 'OK', in: 45, out: 4 }; await k.setOn(1, true); assert.equal(k.on(), true); // as the real add-on answers
  await k.setOn(1, false); delete agent.plain; await assert.rejects(k.setOn(1, true), /has no TechTeamUp add-on/); assert.equal(k.on(), false);
});

test('whoever a workspace is open to counts as reading it, and No, false or a late voice note never makes work shared', async (t) => {
  const c = await company(t); const theo = Number(await addPerson(c.db, { email: 'theo@example.test', name: 'Theo', role: 'member', password: PW }));
  T.saveTeam(c.db, c.work, { entry: 'closed' }, 1); assert.ok(!K.readersIn(c.db, c.work).includes(theo)); T.saveTeam(c.db, c.work, { entry: 'open' }, 1); assert.ok(K.readersIn(c.db, c.work).includes(theo)); assert.deepEqual(K.readersIn(c.db, c.home), [1]);
  T.saveTeam(c.db, c.home, { entry: 'open' }, 1); c.say((u) => { assert.match(u, /Personal\. Read by 3 people, staff included/); return { n: 0, sure: false }; });
  await c.ask.begin('Plan something', { userId: 1, own: false }); assert.equal(last(c).own, true, 'not sure: private whatever came with it');
  // Typed up while the place is being worked out: never checked, so still its writer's alone.
  const note = { id: 'n', kind: 'audio', name: 'a.m4a', transcript: null }; c.db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, created_at) VALUES ('n', 'upload', '/x', 'a.m4a', 'x', 'audio', 1, 'ok', 1, 1)").run();
  startKnows({ db: c.db, tasks: c.tasks, ask: c.ask, adapter: c.adapter, log: quiet, files: { row: () => note, transcriber: { wait: async () => {} } }, complete: async (s, u) => { note.transcript = 'Ellis is ill'; return /which workspace/.test(s) ? JSON.stringify({ n: c.at(u, T.team(c.db, c.work).name), sure: true }) : JSON.stringify({ facts: [], asks: [], clean: 'Order boxes', bare: 'Order boxes' }); } });
  await c.ask.begin('Order boxes', { userId: 1, files: ['n'] }); assert.equal(last(c).own, true); assert.equal(c.db.prepare("SELECT 1 FROM info_files WHERE file_id = 'n'").get(), undefined, 'not marked as checked');
});
test('files with no words are shown only to who may have what they hold', async (t) => {
  const c = await company(t); K.addKind(c.db, { name: 'Supplier bills', details: ['amount'] });
  c.db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, created_at) VALUES ('b', 'upload', '/x', 'bill.pdf', 'x', 'pdf', 1, 'ok', 1, 1)").run(); K.setFile(c.db, 'b', [{ kind: 'Supplier bills', details: ['amount'] }]);
  const made = []; const tasks = { knowsBy: (_f, filed) => { made.filed = filed; } }; const ask = { start: (_t, o) => { made.push(o); return o.id; } };
  startKnows({ db: c.db, tasks, ask, adapter: c.adapter, log: quiet, files: { row: (x) => c.db.prepare('SELECT * FROM files WHERE id = ?').get(x) }, complete: async () => '{}' });
  await ask.begin('', { userId: 1, team: c.work, files: ['b'] }); assert.ok(made[0].id);
  const id = Number(c.db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES ('F-1', ?, 'x', 'x', 'working', 's', 1, 1, 1)").run(c.work).lastInsertRowid);
  made.filed(id, made[0].id); assert.deepEqual(K.readersOfTask(c.db, id), [1], 'Sam has no supplier bills');
});
test('private work isn’t given to a colleague by the workspace’s own setting; shared work is', async (t) => {
  const c = await company(t); saveWorkspaceRule(c.db, c.work, { default_worker: `user:${c.sam}` }); const name = T.team(c.db, c.work).name;
  const mk = async (isPrivate) => c.db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await c.tasks.create({ brand: name, title: 'Plan', brief: 'b', start: false, owner: '1', isPrivate })).ref);
  const mine = await mk(true); assert.match(mine.worker || 'agent:1', /^agent:/); assert.equal(T.personSees(c.db, c.sam, mine.id), false); assert.equal((await mk(false)).worker, `user:${c.sam}`);
});
test('a number seen in the talk is never taken for the request’s own task', async (t) => {
  const { db, adapter, tasks, work } = await company(t); const name = T.team(db, work).name;
  const ask = createAsk({ db, adapter, tasks, baseUrl: 'https://app.test', log: quiet, pollMs: 20 }); t.after(() => ask.stop());
  const id = ask.start('Plan something', { userId: 1, team: work, own: true }); const other = await tasks.create({ brand: name, title: 'Somebody else’s', brief: 'b', start: false });
  await until(() => db.prepare('SELECT run_id FROM asks WHERE id = ?').get(id)?.run_id); adapter.status[db.prepare('SELECT run_id FROM asks WHERE id = ?').get(id).run_id] = { status: 'completed', output: `Filed as ${other.ref}` };
  await until(() => db.prepare('SELECT status FROM asks WHERE id = ?').get(id).status === 'done'); assert.notEqual(db.prepare('SELECT ref FROM asks WHERE id = ?').get(id).ref, other.ref);
});

const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
for (const [size, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 780 }]]) {
  test(`the real box, ${size}: no question, and Private goes with the one request`, { skip: !CHROME && 'no Chrome', timeout: 120000 }, async (t) => {
    const c = await company(t); c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true }));
    const later = createLater({ db: c.db, tasks: c.tasks, ask: c.ask, log: quiet, attachments: async () => null, claim() {}, discard() {} }); t.after(() => later.stop?.());
    const server = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, ask: c.ask, later, knows: c.knows, auth: createAuth({ db: c.db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r)); t.after(() => (server.closeAllConnections(), server.close()));
    const { chromium } = await import('playwright-core'); const browser = await chromium.launch({ executablePath: CHROME }); t.after(() => browser.close());
    const page = await (await browser.newContext({ viewport })).newPage(); const base = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${base}/login`); await page.fill('input[name=email]', 'alex@example.test'); await page.fill('input[name=password]', PW); await Promise.all([page.waitForURL((u) => !/login/.test(u.pathname)), page.click('form button[type=submit], form button.primary, form button:not([type=button])')]);
    await page.goto(base); await pageReady(page);
    assert.equal(await page.locator('form.ask .tm-tob').count(), 0); assert.equal(await page.locator('form.ask .tm-only').isVisible(), true);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/box-${size}.png` });
    const send = async (words) => { const n = c.sent.length; await page.fill('form.ask textarea', words); await page.click('form.ask .send'); await until(() => c.sent.length > n); };
    await send('Order boxes'); assert.deepEqual(last(c), { team: c.work, own: false });
    await page.click('form.ask .tm-only'); await send('Order boxes'); assert.deepEqual(last(c), { team: c.work, own: true });
    await until(async () => !(await page.isChecked('form.ask input[name=private]'))); await send('Order boxes'); assert.deepEqual(last(c), { team: c.work, own: false }, 'off again for the next one');
  });
}

test('the whole request is read, and a workspace opened meanwhile isn’t trusted', async (t) => {
  const c = await company(t); T.saveTeam(c.db, c.work, { entry: 'closed' }, 1); const long = `Order boxes. ${'Plain words about boxes. '.repeat(900)} Keep this from the team.`;
  c.say((u) => { assert.match(u, /Keep this from the team/); return { n: c.at(u, 'Personal'), sure: true }; }); await c.ask.begin(long, { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: false });
  c.say((u) => { T.saveTeam(c.db, c.home, { entry: 'open' }, 1); return { n: c.at(u, 'Personal'), sure: true }; }); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: true }, 'staff can read it now');
  c.say((u) => { T.saveTeam(c.db, c.work, { new_tasks: 'private' }, 1); return { n: c.at(u, T.team(c.db, c.work).name), sure: true }; }); await c.ask.begin('Order boxes', { userId: 1 }); assert.equal(last(c).own, true, 'private by default since');
  c.say({ n: 0, sure: true }); await c.ask.begin('x '.repeat(40_000), { userId: 1 }); assert.equal(last(c).own, true, 'too long to be read');
});
test('a private request being filed stays out of work other owners read', async (t) => {
  const c = await company(t); const name = T.team(c.db, c.work).name; T.saveTeam(c.db, c.home, { owner_view: 'none' }, 1);
  const two = Number(await addPerson(c.db, { email: 'dee@example.test', name: 'Dee', role: 'admin', password: PW })); T.setStanding(c.db, two, 'owner', 1);
  const mk = async (isPrivate) => c.db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await c.tasks.create({ brand: name, title: 'Plan', brief: 'b', start: false, owner: '1', isPrivate })).ref).id;
  const [shared, mine] = [await mk(false), await mk(true)]; const at = { team: c.work, own: true };
  assert.equal(T.runWrites(c.db, 1, at, shared), false); assert.equal(T.runWrites(c.db, 1, at, mine), true); assert.equal(T.runWrites(c.db, 1, { team: c.work, own: false }, shared), true);
  c.db.prepare("UPDATE meta SET value = '0' WHERE key = 'knows_on'").run(); assert.equal(typeof T.runWrites(c.db, 1, at, shared), 'boolean');
});

test('a colleague who may not read it is neither given it nor told of it, and a private request makes no project', async (t) => {
  const c = await company(t); const name = T.team(c.db, c.work).name; K.addKind(c.db, { name: 'Supplier bills' }); saveWorkspaceRule(c.db, c.work, { default_worker: `user:${c.sam}` });
  const row = (ref) => c.db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref); const mk = async (o) => row((await c.tasks.create({ brand: name, title: 'Pay Corvane', brief: 'b', start: false, owner: '1', ...o })).ref);
  const shut = await mk({ about: [{ kind: 'Supplier bills', details: [] }] }); assert.match(shut.worker || 'agent:1', /^agent:/); assert.equal(T.personSees(c.db, c.sam, shut.id), false);
  assert.equal((await mk({ about: [] })).worker, `user:${c.sam}`);
  const has = (n) => !!c.db.prepare('SELECT 1 FROM projects WHERE name = ?').get(n);
  c.db.prepare("INSERT INTO asks (id, text, files, started, status, user_id, team_id, own) VALUES ('q1', 'x', '[]', 1, 'running', 1, ?, 1), ('q2', 'x', '[]', 1, 'running', 1, ?, 0)").run(c.work, c.work);
  await mk({ ask: 'q1', isPrivate: true, project: 'Dismissing Ellis' }); await mk({ ask: 'q1', isPrivate: true, tags: ['Dismissing Ellis'] }); assert.equal(has('Dismissing Ellis'), false);
  await mk({ ask: 'q2', isPrivate: false, project: 'Spring range' }); assert.equal(has('Spring range'), true);
});
test('a workspace opened while the words are being sorted isn’t trusted either', async (t) => {
  const c = await company(t); T.saveTeam(c.db, c.work, { entry: 'closed' }, 1); let open = () => T.saveTeam(c.db, c.work, { entry: 'open' }, 1); const theo = await addPerson(c.db, { email: 'theo@example.test', name: 'Theo', role: 'member', password: PW }); assert.ok(theo);
  startKnows({ db: c.db, tasks: c.tasks, ask: c.ask, adapter: c.adapter, log: quiet, complete: async () => { open(); return JSON.stringify({ facts: [], asks: [], clean: 'Order boxes', bare: 'Order boxes' }); } });
  await c.ask.begin('Order boxes', { userId: c.sam }); assert.equal(last(c).own, true); open = () => {}; await c.ask.begin('Order boxes', { userId: c.sam }); assert.equal(last(c).own, false);
});

test('private only because the place wasn’t plain: what it says goes to the people whose job needs it', async (t) => {
  const c = await company(t); const text = 'The lowest we sell a carton of lids for is 7.35'; const own = () => K.facts(c.db).map((f) => f.own_id);
  const words = (quiet) => () => ({ facts: [{ text, kind: 'Selling prices', details: ['lowest price'] }], asks: [], quiet, clean: '', bare: text });
  const place = (personal) => c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: false, personal })); const clear = () => c.db.prepare('DELETE FROM info_facts').run();
  c.sort(words(false)); place(false); await c.ask.begin(text, { userId: 1 }); assert.deepEqual(last(c), { team: c.work, own: true }); assert.equal(c.sent.at(-1).text, text, 'whole: its writer alone reads it'); assert.deepEqual(own(), [null]);
  K.suggest(c.db, c.sam, [{ kind: 'Selling prices', level: 'all' }]); assert.equal(K.factsFor(c.db, [c.sam]).length, 0, 'not without an owner’s yes'); K.confirm(c.db, 1, c.sam, K.stamp(K.rowsOf(c.db, c.sam, 'suggested'))); assert.equal(K.factsFor(c.db, [c.sam]).length, 1);
  for (const [why, go] of [['sure and personal at once', async () => { c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true, personal: true })); await c.ask.begin(text, { userId: 1 }); }], ['personal', async () => { place(true); await c.ask.begin(text, { userId: 1 }); }], ['not said', async () => { place(undefined); await c.ask.begin(text, { userId: 1 }); }], ['chosen', async () => { place(false); await c.ask.begin(text, { userId: 1, own: true }); }], ['asked quietly', async () => { c.sort(words(true)); place(false); await c.ask.begin(text, { userId: 1 }); }], ['private by default', async () => { c.sort(words(false)); T.saveTeam(c.db, c.work, { new_tasks: 'private' }, 1); place(false); await c.ask.begin(text, { userId: 1 }); }]]) { clear(); await go(); assert.equal(last(c).own, true, why); assert.deepEqual(own(), [1], why); }
});
