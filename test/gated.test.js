import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGate, recordFile, toPence } from '../src/gated.js';
import { createSecretBox } from '../src/secretbox.js';

const owner = { id: 1, name: 'Owner', admin: true };
const staff = { id: 2, name: 'Staff' };
const PAY = { pay: { kind: 'payment', label: 'Pay an invoice', method: 'POST', path: '/invoices/{invoice}/pay', amount: 'amount', fields: { invoice: 'text', amount: 'number', account: 'text' } }, email: { kind: 'message', method: 'POST', path: '/mail', fields: { to: 'text', body: 'text' } } };
const ORDER = { ...PAY, pay: { ...PAY.pay, kind: 'order' } };
function rig({ send, steps = new Set(['good']), ship, actions = PAY } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2)');
  const sent = [];
  const opts = { db, box: createSecretBox(Buffer.alloc(32, 7)), person: (u) => u.name, isOwner: (u) => !!u.admin, secondStep: (_u, s) => steps.has(s), ship, log: { error() {} }, send: send || (async (url, o) => { sent.push({ url, ...o }); return new Response('{"ok":true}', { status: 200 }); }) };
  const g = createGate(opts);
  g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', headers: { authorization: 'Bearer SECRET-1' }, actions });
  const ask = (d = {}, taskId = 9) => g.request({ taskId, system: 'Books', action: 'pay', details: { invoice: 'INV-88', amount: 480, account: '11-22-33', ...d } });
  return { db, g, sent, ask, opts };
}
const yes = (r, more = {}) => ({ id: r.id, hash: r.hash, user: owner, session: 'good', ...more });
const code = (n) => (e) => e.status === n;

test('asking does nothing; one tap does exactly that, once', async () => {
  const { g, sent, ask } = rig();
  const r = ask();
  assert.equal(sent.length, 0);
  const done = await g.approve(yes(r));
  assert.equal(done.status, 'done');
  assert.equal(sent[0].url, 'https://books.example/invoices/INV-88/pay');
  assert.deepEqual(JSON.parse(sent[0].body), { invoice: 'INV-88', amount: 480, account: '11-22-33' });
  await assert.rejects(g.approve(yes(r)), code(409));
  assert.equal(sent.length, 1);
});
test('two taps at the same moment do it once', async () => {
  const { g, sent, ask } = rig();
  const r = ask();
  const all = await Promise.allSettled([1, 2, 3, 4].map(() => g.approve(yes(r))));
  assert.equal(all.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(sent.length, 1);
});
test('no person, no login session or no second step means no', async () => {
  const { g, sent, ask } = rig();
  const r = ask();
  await assert.rejects(g.approve(yes(r, { user: null })), code(403));
  await assert.rejects(g.approve(yes(r, { session: null })), code(401));
  await assert.rejects(g.approve(yes(r, { session: 'password only' })), (e) => e.secondStep === true);
  assert.equal(sent.length, 0);
});
test('a tap on old details never approves new ones', async () => {
  const { g, sent, ask } = rig();
  const small = ask();
  const big = ask({ amount: 12600, account: '20-44-51' });
  assert.notEqual(small.hash, big.hash);
  await assert.rejects(g.approve(yes(big, { hash: small.hash })), code(409));
  await assert.rejects(g.approve(yes(big, { hash: '' })), code(409));
  assert.equal(sent.length, 0);
});
test('details changed in the database after asking are not carried out', async () => {
  const { db, g, sent, ask } = rig();
  const r = ask();
  db.prepare("UPDATE gated_requests SET detail = replace(detail, '480', '9480') WHERE id = ?").run(r.id);
  await assert.rejects(g.approve(yes(r)), code(409));
  assert.equal(sent.length, 0);
});
test('settings changed after asking: it has to be asked again', async () => {
  const { g, sent, ask } = rig();
  const r = ask();
  g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', actions: PAY });
  await assert.rejects(g.approve(yes(r)), code(409));
  assert.equal(sent.length, 0);
});
test('who may approve: owners until told otherwise, then by kind and amount', async () => {
  const { g, ask } = rig();
  await assert.rejects(g.approve(yes(ask(), { user: staff })), code(403));
  g.setApprover(owner, 'good', 2, 'payment', 50000);
  assert.equal((await g.approve(yes(ask(), { user: staff }))).status, 'done');
  await assert.rejects(g.approve(yes(ask({ amount: 500.01 }), { user: staff })), code(403));
  const mail = g.request({ taskId: 9, system: 'Books', action: 'email', details: { to: 'a@b.example', body: 'x' } });
  await assert.rejects(g.approve(yes(mail, { user: staff })), code(403));
  g.setApprover(owner, 'good', 2, 'message', 100);
  await assert.rejects(g.approve(yes(mail, { user: staff })), code(403), 'no amount to check against a limit');
  assert.throws(() => g.setApprover(staff, 'good', 2, 'payment', null), code(403));
  assert.throws(() => g.saveSystem(staff, 'good', { name: 'Books', baseUrl: 'https://evil.example', actions: PAY }), code(403));
});
test('details not on the card, missing or odd are refused', () => {
  const { ask, g } = rig();
  assert.throws(() => ask({ note: 'pay twice' }), code(400));
  assert.throws(() => ask({ amount: '480' }), code(400));
  assert.throws(() => ask({ amount: -5 }), code(400));
  assert.throws(() => ask({ amount: 1e21 }), code(400));
  assert.throws(() => ask({ account: ' ' }), code(400));
  assert.throws(() => g.request({ taskId: 9, system: 'Books', action: 'constructor', details: {} }), code(404));
  assert.equal(toPence('480.5'), 48050);
});
test('a detail in the path stays one part of it, and redirects are not followed', async () => {
  const { g, sent, ask } = rig();
  await g.approve(yes(ask({ invoice: '../../users/1?x=#' })));
  const u = new URL(sent[0].url);
  assert.match(u.pathname, /^\/invoices\/[^/]+\/pay$/);
  assert.equal(u.search, '');
  assert.equal(sent[0].redirect, 'manual');
  await g.approve(yes(ask({ invoice: '..' })));
  assert.equal(new URL(sent[1].url).pathname.endsWith('/pay'), true);
});
test('no answer, or a server fault, is never called done or failed, and is never retried', async () => {
  for (const send of [async () => { throw new Error('gone'); }, async () => new Response('oops', { status: 502 })]) {
    const { g, ask } = rig({ send });
    const r = ask();
    assert.equal((await g.approve(yes(r))).status, 'unknown');
    await assert.rejects(g.approve(yes(r)), code(409));
    assert.ok(ask().doneBefore, 'asking again says it may already have been done');
  }
});
test('a stop part way is left for a person to check', () => {
  const { db, g, ask, opts } = rig();
  const r = ask();
  db.prepare("UPDATE gated_requests SET status = 'doing' WHERE id = ?").run(r.id);
  createGate(opts);
  assert.equal(g.view(r.id).status, 'unknown');
});
test('the same thing asked again after it was done says so', async () => {
  const { g, ask } = rig();
  await g.approve(yes(ask()));
  assert.ok(ask({}, 10).doneBefore, 'from another task too');
  assert.equal(ask({ amount: 481 }).doneBefore, null);
});
test('the key is never shown and never follows a changed address', () => {
  const { db, g, ask } = rig();
  ask();
  assert.ok(!JSON.stringify([db.prepare('SELECT * FROM gated_systems').all(), g.history(), g.waiting(9)]).includes('SECRET-1'));
  assert.throws(() => g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://evil.example', actions: PAY }), code(400));
  assert.throws(() => g.saveSystem(owner, 'good', { name: 'B2', baseUrl: 'http://books.example', headers: {}, actions: PAY }), code(400));
});
test('the log says who approved exactly what and what happened, and shows tampering', async () => {
  const off = [];
  const { db, g, ask } = rig({ ship: (row) => off.push(row) });
  const r = ask();
  await g.approve(yes(r));
  await new Promise((x) => setImmediate(x));
  const lines = g.history().map((x) => JSON.parse(x.what));
  assert.deepEqual(lines.map((x) => x.event), ['system set', 'asked', 'approved', 'done']);
  assert.equal(lines[1].details.amount, 480);
  assert.equal(lines[2].name, 'Owner');
  assert.equal(lines[2].hash, r.hash);
  assert.equal(off.length, 4);
  assert.throws(() => db.prepare("UPDATE gated_log SET what = 'x'").run(), /never changed/);
  assert.throws(() => db.prepare('DELETE FROM gated_log').run(), /never changed/);
  assert.equal(g.brokenAt(), null);
  db.exec("DROP TRIGGER gated_log_no_update; UPDATE gated_log SET what = replace(what, '480', '40') WHERE id = 2");
  assert.equal(g.brokenAt(), 2);
});
test('declining does nothing and closes it', async () => {
  const { g, sent, ask } = rig();
  const r = ask();
  assert.equal(g.decline(yes(r)).status, 'declined');
  await assert.rejects(g.approve(yes(r)), code(409));
  assert.equal(sent.length, 0);
});

// --- written permissions, and the settings themselves ---
const DAY = 86_400_000;
const permitted = (g, more = {}) => g.permit(owner, 'good', { system: 'Books', action: 'pay', words: 'Alex wrote on 2 Jan: pay Hollis up to £500', fixed: { account: '11-22-33' }, most: { amount: 500 }, perDay: 2, penceDay: 90000, endsAt: Date.now() + 30 * DAY, ...more });

test('without a written permission nothing goes ahead by itself', async () => {
  const { g, sent, ask } = rig({ actions: ORDER });
  assert.equal(await g.tryPermit(ask().id), null);
  assert.equal(sent.length, 0);
});
test('a written permission covers exactly what it says, and stops at its limits', async () => {
  const { g, sent, ask } = rig({ actions: ORDER });
  permitted(g);
  assert.equal((await g.tryPermit(ask({ invoice: 'A' }).id)).status, 'done');
  assert.equal(await g.tryPermit(ask({ invoice: 'B', account: '20-44-51' }).id), null, 'another account');
  assert.equal(await g.tryPermit(ask({ invoice: 'C', amount: 500.01 }).id), null, 'over the most for one');
  assert.equal(await g.tryPermit(ask({ invoice: 'D', amount: 421 }).id), null, 'over the most for a day');
  assert.equal((await g.tryPermit(ask({ invoice: 'E', amount: 1 }).id)).status, 'done');
  assert.equal(await g.tryPermit(ask({ invoice: 'F', amount: 1 }).id), null, 'over the times a day');
  assert.equal(sent.length, 2);
});
test('a repeat always goes to a person, even with a permission', async () => {
  const { g, sent, ask } = rig({ actions: ORDER });
  permitted(g, { perDay: 9 });
  await g.tryPermit(ask().id);
  assert.equal(await g.tryPermit(ask().id), null);
  assert.equal(sent.length, 1);
});
test('one that fails still uses up the limit', async () => {
  const { g, ask } = rig({ actions: ORDER, send: async () => new Response('', { status: 502 }) });
  permitted(g, { perDay: 1 });
  assert.equal((await g.tryPermit(ask({ invoice: 'A' }).id)).status, 'unknown');
  assert.equal(await g.tryPermit(ask({ invoice: 'B' }).id), null);
});
test('a permission ends when told, on its date, and when the system changes', async () => {
  const { g, ask } = rig({ actions: ORDER });
  const id = permitted(g);
  g.endPermit(owner, 'good', id);
  assert.equal(await g.tryPermit(ask({ invoice: 'A' }).id), null);
  permitted(g);
  g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', actions: ORDER });
  assert.equal(await g.tryPermit(ask({ invoice: 'B' }).id), null);
});
test('a permission must say the words, every limit and an end', () => {
  const { g } = rig({ actions: ORDER });
  for (const bad of [{ words: '' }, { most: {} }, { perDay: 0 }, { penceDay: null }, { endsAt: Date.now() - 1 }, { endsAt: Date.now() + 900 * DAY }, { fixed: { nope: 'x' } }, { action: 'other' }]) assert.throws(() => permitted(g, bad), code(400), JSON.stringify(bad));
});
test('every setting needs an owner and their second step', () => {
  const { g } = rig();
  for (const [u, s, n] of [[staff, 'good', 403], [owner, null, 401], [owner, 'password only', 401]]) {
    assert.throws(() => g.permit(u, s, {}), code(n));
    assert.throws(() => g.endPermit(u, s, 1), code(n));
    assert.throws(() => g.setApprover(u, s, 2, 'payment', null), code(n));
    assert.throws(() => g.systemOff(u, s, 'Books'), code(n));
    assert.throws(() => g.saveSystem(u, s, { name: 'Books', baseUrl: 'https://books.example', actions: PAY }), code(n));
  }
});
test('a removed system keeps no key and does nothing', async () => {
  const { db, g, sent, ask } = rig();
  const r = ask();
  g.systemOff(owner, 'good', 'Books');
  assert.equal(db.prepare('SELECT secret FROM gated_systems').get().secret, '');
  await assert.rejects(g.approve(yes(r)), code(409));
  assert.throws(() => ask(), code(404));
  assert.equal(sent.length, 0);
});

test('a money detail is a number with a limit, like any other', () => {
  const { g } = rig();
  g.saveSystem(owner, 'good', { name: 'Shop', baseUrl: 'https://shop.example', headers: { a: 'b' }, actions: { price: { kind: 'price', method: 'POST', path: '/p', fields: { sku: 'text', price: 'money' } } } });
  assert.throws(() => g.request({ taskId: 1, system: 'Shop', action: 'price', details: { sku: 'K', price: '22.49' } }), code(400));
  assert.equal(g.request({ taskId: 1, system: 'Shop', action: 'price', details: { sku: 'K', price: 22.49 } }).fields.price, 'money');
  assert.throws(() => g.permit(owner, 'good', { system: 'Shop', action: 'price', words: 'Alex wrote it on 2 Jan', perDay: 1, endsAt: Date.now() + DAY }), code(400));
});

test('what a browser would send always goes to a person, whatever is written down', async () => {
  const { g, sent } = rig();
  g.saveSystem(owner, 'good', { name: 'Browser', baseUrl: 'http://127.0.0.1:8791', headers: { a: 'b' }, actions: { send: { kind: 'web', label: 'Send this on a website', method: 'POST', path: '/send', fields: { id: 'text', site: 'text', address: 'text', sends: 'text' } } } });
  assert.throws(() => g.permit(owner, 'good', { system: 'Browser', action: 'send', words: 'Alex wrote it on 2 Jan', perDay: 9, endsAt: Date.now() + DAY }), code(400));
  const r = g.request({ taskId: 1, system: 'Browser', action: 'send', details: { id: 'ab', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'amount: 480' } });
  assert.equal(await g.tryPermit(r.id), null);
  assert.equal(sent.length, 0);
  assert.equal((await g.approve(yes(r))).status, 'done');
  assert.deepEqual(JSON.parse(sent[0].body), { id: 'ab', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'amount: 480' });
});

test('a payment always asks: it can have no permission, and one made earlier is not used', async () => {
  const { db, g, sent, ask } = rig();
  assert.throws(() => permitted(g), code(400));
  // As a permission written before this rule would be.
  db.prepare('INSERT INTO gated_permits (system_id, action, words, fixed, most, per_day, pence_day, version, made_by, made_at, ends_at) VALUES (1, ?, ?, ?, ?, 9, 90000, 1, 1, ?, ?)').run('pay', 'Alex wrote on 2 Jan', '{}', '{"amount":500}', Date.now(), Date.now() + DAY);
  assert.equal(await g.tryPermit(ask().id), null);
  assert.equal(sent.length, 0);
});

test('an answer that sends you elsewhere may have gone through, so it is never called a failure', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { g, ask } = rig({ send: async () => new Response(null, { status, headers: { location: '/done' } }) });
    assert.equal((await g.approve(yes(ask()))).status, 'unknown', String(status));
    assert.ok(ask().doneBefore, `${status}: asking again is flagged`);
  }
  const { g, ask } = rig({ send: async () => new Response('no', { status: 422 }) });
  assert.equal((await g.approve(yes(ask()))).status, 'failed');
});

test('the copy of the record keeps its order, and catches up after a write that failed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'approvals.jsonl');
  const { db, ask, opts } = rig({ ship: null });
  const ids = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).id);
  const all = () => db.prepare('SELECT id FROM gated_log ORDER BY id').all().map((r) => r.id);
  // Lines written while nothing was copying are there after a start.
  recordFile(db, file)();
  assert.deepEqual(ids(), all());
  const again = createGate({ ...opts, ship: recordFile(db, file) });
  const more = (n) => again.request({ taskId: n, system: 'Books', action: 'pay', details: { invoice: `N-${n}`, amount: 1, account: 'x' } });
  for (let n = 1; n <= 20; n++) more(n);
  await new Promise(setImmediate);
  assert.deepEqual(ids(), all());
  // The folder is gone for one line, then back: the next line brings the missed one with it, in order.
  fs.renameSync(dir, `${dir}-away`);
  more(21);
  await new Promise(setImmediate);
  fs.renameSync(`${dir}-away`, dir);
  more(22);
  await new Promise(setImmediate);
  assert.deepEqual(ids(), all());
  // Cut off part way through a line: the half line goes and the whole one is written.
  fs.appendFileSync(file, '{"id":99,"at"');
  recordFile(db, file)();
  assert.deepEqual(ids(), all());
  // A record that isn't this one is never tidied away: the new line goes on the end, and the check shows the break.
  fs.appendFileSync(file, `${JSON.stringify({ id: 500, at: 1, what: '{}', prev: 'x', seal: 'y' })}\n`);
  const odd = recordFile(db, file);
  ask({ invoice: 'LAST' });
  odd(db.prepare('SELECT * FROM gated_log ORDER BY id DESC LIMIT 1').get());
  assert.deepEqual(ids().slice(-2), [500, all().at(-1)]);
});
