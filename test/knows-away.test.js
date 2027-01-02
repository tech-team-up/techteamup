// With Who gets what on, words are checked before they go. While no agent can check them they wait, seen by nobody but
// their writer, and go by themselves.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { startKnows } from '../src/knowsrun.js';
import { createLater } from '../src/later.js';
import { createApp } from '../src/server.js';
import * as T from '../src/teams.js';
import { pageReady, quiet, setup, until } from './helpers.js';

const PW = 'correct horse battery staple';
async function company(t) {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  await setOwner(db, 'alex@example.test', PW); const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  for (const g of db.prepare('SELECT id FROM agents').all()) db.prepare('INSERT OR IGNORE INTO user_agents (user_id, agent_id) VALUES (?, ?)').run(sam, g.id);
  let work; T.startTeams(db, 'one', (n) => (work = ensureTag(db, n, 'brand').brand_id), 1); T.setStanding(db, 1, 'owner', 1); T.setPeople(db, work, [sam], 1);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  const id = Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES ('AWAY-1', ?, 'Lids', 'Lids', 'waiting', 's-away', 1, 1, 1)").run(work).lastInsertRowid);
  const got = []; tasks.message = async (ref, text, o) => { got.push({ ref, text, card: o.card, who: o.user?.id, receipt: o.receipt }); return { ref }; };
  const asked = []; const ask = { start: (text, o) => { asked.push({ text, id: o.id }); return o.id; }, get: (x) => (asked.some((a) => a.id === x) ? { id: x, status: 'running' } : null) };
  let mode = 'away';
  adapter.plain = async (system, user) => {
    if (typeof mode === 'function') { const m = mode; mode = 'back'; await m(); }
    if (mode === 'away') throw new Error('You have hit your weekly limit');
    if (mode === 'declines') throw new Error('no answer: empty');
    return { text: /which workspace/.test(system) ? JSON.stringify({ n: 0, sure: true, personal: false }) : JSON.stringify({ facts: [], asks: [], clean: user.match(/Order lids|Make boxes/)?.[0] || '', bare: 'x' }) };
  };
  const knows = startKnows({ db, tasks, ask, adapter, log: quiet });
  const later = createLater({ db, tasks, ask, log: quiet });
  const server = createApp({ db, tasks, adapter, ask, later, knows, auth: createAuth({ db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0); t.after(() => (server.closeAllConnections(), server.close())); const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (email) => { const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email, password: PW }) }); const cookie = r.headers.getSetCookie().map((x) => x.split(';')[0]).join('; '); return async (path, body) => { const q = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { cookie, origin: base, accept: 'application/json', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); return { status: q.status, body: await q.json() }; }; };
  return { base, db, later, work, tasks, got, asked, id, as, mode: (m) => { mode = m; }, due: () => db.prepare("UPDATE later SET due_at = 1 WHERE status = 'pending'").run(), rows: () => db.prepare('SELECT * FROM later').all() };
}

test('a message sent while no agent can check it waits for its writer alone, and goes once by itself', async (t) => {
  const c = await company(t); const sam = await c.as('sam@example.test'); const alex = await c.as('alex@example.test'); const body = { text: 'Order lids', receipt: 'receipt-0001' };
  const r = await sam('/t/AWAY-1/message', body); assert.equal(r.status, 200); assert.equal(r.body.waits, true); assert.match(r.body.later, /Waiting for the agent/); assert.match(r.body.later, /Order lids/);
  assert.equal((await sam('/t/AWAY-1/message', body)).body.waits, true); assert.equal(c.rows().length, 1, 'sent again by the page: still one');
  assert.match((await sam('/t/AWAY-1/partial')).body.later, /Order lids/); assert.doesNotMatch((await alex('/t/AWAY-1/partial')).body.later, /Order lids/); assert.equal(c.got.length, 0);
  c.due(); await c.later.tick(); assert.equal(c.rows()[0].status, 'pending', 'still away: it goes on waiting'); assert.ok(c.rows()[0].due_at > Date.now());
  c.mode('back'); c.due(); await c.later.tick(); await c.later.tick(); assert.equal(c.got.length, 1); assert.equal(c.got[0].text, 'Order lids'); assert.equal(c.rows()[0].status, 'sent');
});

test('an ask waits the same way; one held for a time does too; a change goes at once', async (t) => {
  const c = await company(t); const alex = await c.as('alex@example.test'); const id = 'a-long-enough-id-01';
  const r = await alex('/ask', { id, text: 'Make boxes' }); assert.equal(r.status, 200); assert.equal(r.body.later.waits, true); assert.equal((await alex('/ask', { id, text: 'Make boxes' })).body.later.id, id); assert.equal(c.rows().length, 1);
  await alex(`/later/${id}/edit`, { text: 'Order lids', at: '2020-01-01T09:00' }); c.mode('back'); await c.later.tick(Date.now() + 5); assert.deepEqual(c.asked.map((a) => a.text), ['Order lids']);
  c.mode('away'); await alex('/later', { kind: 'message', ref: 'AWAY-1', text: 'Order lids', at: 'hour' }); c.due(); await c.later.tick(); assert.equal(c.rows().at(-1).status, 'pending'); c.mode('back'); c.due(); await c.later.tick(); assert.match(c.got.at(-1).receipt, /^later-/, 'one held for a time keeps its own number');
});

test('words the agent won’t check, and answers to a question, are refused as before', async (t) => {
  const c = await company(t); const alex = await c.as('alex@example.test');
  const r = await alex('/t/AWAY-1/message', { text: 'Order lids', q: '0', receipt: 'receipt-0002' }); assert.equal(r.status, 400); assert.match(r.body.error, /hasn’t been sent/);
  c.mode('declines'); assert.equal((await alex('/t/AWAY-1/message', { text: 'Order lids', receipt: 'receipt-0003' })).status, 400); assert.equal(c.rows().length, 0);
});

test('two sends of one message, an edit as it goes, a new reader and a number used before', async (t) => {
  const c = await company(t); const alex = await c.as('alex@example.test'); const at = c.db.prepare("SELECT id FROM tasks WHERE ref = 'AWAY-1'").get().id;
  await alex('/t/AWAY-1/message', { text: 'Order lids', receipt: 'receipt-0009' }); c.mode('back'); c.due(); await c.later.tick(); assert.equal(c.got.at(-1).receipt, 'web-receipt-0009', 'the number it was first sent with, so the task takes it once');
  c.mode('away'); await alex('/ask', { id: 'a-long-enough-id-02', text: 'Make boxes' }); c.mode('back'); c.due(); await c.later.tick(); assert.equal(c.asked.at(-1).id, 'a-long-enough-id-02');
  const timed = (await alex('/later', { text: 'Make boxes', at: 'hour' })).body.item.id; const n = c.asked.length; const fresh = await alex('/ask', { id: timed, text: 'Order lids' }); assert.equal(fresh.body.later, undefined, 'one held for a time is never handed back for a new ask'); assert.equal(c.asked.length, n + 1);
  c.later.cancel(timed); const one = c.later.add({ kind: 'message', ref: 'AWAY-1', text: 'Order lids', userId: 1, waits: true }); const two = c.later.add({ kind: 'message', ref: 'AWAY-1', text: 'Order lids', userId: 1, waits: true }); c.due();
  c.mode(() => c.later.edit(two.id, { text: 'Make boxes' })); await c.later.tick(); assert.deepEqual(c.got.slice(-2).map((g) => g.text), ['Order lids', 'Make boxes']); assert.ok(one.id);
  const before = c.got.length; c.mode(async () => { const bea = Number(await addPerson(c.db, { email: 'bea@example.test', name: 'Bea', role: 'member', password: PW })); T.setPeople(c.db, c.work, [...T.peopleIn(c.db, c.work), bea], 1); });
  const r = await alex('/t/AWAY-1/message', { text: 'Order lids', receipt: 'receipt-0010' }); assert.equal(r.body.waits, true, 'Bea reads it now and it was not checked for her'); assert.equal(c.got.length, before); c.due(); await c.later.tick(); assert.equal(c.got.length, before + 1); assert.ok(at);
});

test('what was never really checked isn’t sent to shared work', async (t) => {
  const c = await company(t); c.mode('back'); const alex = await c.as('alex@example.test'); const r = await alex('/t/AWAY-1/message', { text: `Order lids ${'x'.repeat(60_001)}`, receipt: 'receipt-0011' }); assert.notEqual(r.status, 200); assert.equal(c.got.length, 0); assert.equal(c.rows().length, 0);
});

const CHROME = ['/usr/bin/google-chrome', '/usr/bin/chromium-browser'].find((p) => fs.existsSync(p));
for (const [size, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 780 }]]) {
  test(`the real boxes, ${size}: what waits is shown once, can be changed, and goes`, { skip: !CHROME && 'no Chrome', timeout: 180000 }, async (t) => {
    const c = await company(t); const { chromium } = await import('playwright-core'); const browser = await chromium.launch({ executablePath: CHROME }); t.after(() => browser.close());
    const page = await (await browser.newContext({ viewport })).newPage(); page.setDefaultTimeout(60000); const shot = async (n) => process.env.SHOTS_DIR && page.screenshot({ path: `${process.env.SHOTS_DIR}/away-${n}-${size}.png` });
    await page.goto(`${c.base}/login`); await page.fill('input[name=email]', 'alex@example.test'); await page.fill('input[name=password]', PW); await Promise.all([page.waitForURL((u) => !/login/.test(u.pathname)), page.click('form button[type=submit], form button.primary, form button:not([type=button])')]);
    await page.goto(c.base); await pageReady(page); await page.fill('form.ask textarea', 'Make boxes'); await page.click('form.ask .send');
    const card = page.locator(".ask-msg", { hasText: "Make boxes" }); await shot("first"); await card.getByText('Waiting for the agent. It sends by itself.').waitFor(); assert.equal(await card.count(), 1); await shot('ask');
    await page.goto(`${c.base}/t/AWAY-1`); await pageReady(page); await page.fill('form.composer textarea', 'Order lids'); await page.click('form.composer .send');
    const li = page.locator('li.later-item', { hasText: 'Order lids' }); await li.getByText('Waiting for the agent. It sends by itself.').waitFor(); assert.equal(await page.getByText('Order lids', { exact: true }).count(), 1); await shot('task');
    await li.locator('[data-lact=edit]').click(); assert.equal(await page.locator('.later-item .later-at').isVisible(), false, 'no time to pick'); await page.fill('.later-item textarea', 'Order lids today'); await page.click('.later-item [data-led=save]'); await until(() => c.rows().some((r) => r.text === 'Order lids today'));
    c.mode('back'); c.due(); await c.later.tick(); assert.deepEqual([c.got.length, c.asked.length], [1, 1]); await li.waitFor({ state: 'detached' });
  });
}
