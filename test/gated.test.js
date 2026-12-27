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

// --- what an owner lets go ahead without asking, and the settings themselves ---
const DAY = 86_400_000;
const SHOP = { ...PAY, order: { kind: 'order', label: 'Place an order', method: 'POST', path: '/orders', amount: 'total', fields: { sku: 'text', total: 'money' } }, note: { kind: 'message', label: 'Send a note', method: 'POST', path: '/notes', fields: { to: 'text' } } };
function shop(o = {}) {
  const clock = { t: Date.UTC(2026, 11, 28, 9) };
  const x = rig(o);
  const g = createGate({ ...x.opts, now: () => clock.t });
  g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', actions: SHOP });
  const go = (action, details, taskId = 9) => g.tryPermit(g.request({ taskId, system: 'Books', action, details }).id);
  const choose = (kind, mode, more = {}, who = owner, session = 'good') => g.setChoice(who, session, { system: 'Books', kind, mode, perDay: 5, ...more });
  const log = () => g.history().map((l) => JSON.parse(l.what));
  return { ...x, g, clock, go, choose, log };
}
test('everything asks until an owner chooses otherwise', async () => {
  const { sent, go } = shop();
  assert.equal(await go('order', { sku: 'CUP', total: 1 }), null);
  assert.equal(await go('note', { to: 'a' }), null);
  assert.equal(sent.length, 0);
});
test('payments and what the browser sends always ask, whatever is chosen or was written before', async () => {
  const { db, g, sent, go, choose, opts, log } = shop();
  for (const mode of ['go', 'over']) assert.throws(() => choose('payment', mode, { eachPence: 100 }), code(400));
  assert.throws(() => choose('web', 'go'), code(400));
  choose('order', 'go');
  choose('message', 'go');
  assert.equal(await go('pay', { invoice: 'A', amount: 1, account: 'x' }), null);
  // Forced into the database, it still asks.
  const sys = db.prepare("SELECT id, version FROM gated_systems WHERE name = 'Books'").get();
  db.prepare("INSERT INTO gated_choices (system_id, kind, mode, per_day, version, made_by, made_at) VALUES (?, 'payment', 'go', 9, ?, 1, 1)").run(sys.id, sys.version);
  const old = (action) => db.prepare("INSERT INTO gated_permits (system_id, action, words, per_day, version, made_by, made_at, ends_at) VALUES (?, ?, 'from before', 9, ?, 1, 1, ?)").run(sys.id, action, sys.version, Date.UTC(2027, 5, 1));
  old('pay');
  assert.equal(await go('pay', { invoice: 'B', amount: 1, account: 'x' }), null);
  assert.equal(sent.length, 0);
  // An old one for a payment ends when the app next starts, and the record says so. Others run on to their end.
  old('note');
  const again = createGate({ ...opts, now: () => Date.UTC(2026, 11, 28, 10) });
  assert.deepEqual(again.permits().map((p) => p.action), ['note']);
  assert.equal(log().at(-1).why, 'Payments always ask');
  assert.equal(g.brokenAt(), null);
});
test('ask above a limit: at it goes, over it asks, and no amount asks', async () => {
  const { sent, go, choose } = shop();
  assert.throws(() => choose('message', 'over', { eachPence: 500 }), code(400), 'a message has no amount');
  for (const bad of [{ eachPence: null }, { eachPence: 0 }, { eachPence: 1.5 }, { eachPence: 500, perDay: 0 }, { eachPence: 500, perDay: null }]) assert.throws(() => choose('order', 'over', bad), code(400), JSON.stringify(bad));
  choose('order', 'over', { eachPence: 50000 });
  assert.equal((await go('order', { sku: 'A', total: 500 })).status, 'done');
  assert.equal(await go('order', { sku: 'B', total: 500.01 }), null);
  assert.equal(await go('note', { to: 'a' }), null, 'another kind still asks');
  assert.equal(sent.length, 1);
});
test('go ahead: up to its times a day, the same thing asks the same day but not next week', async () => {
  const { clock, sent, go, choose } = shop();
  choose('order', 'go', { perDay: 2 });
  assert.equal((await go('order', { sku: 'A', total: 5 })).status, 'done');
  assert.equal(await go('order', { sku: 'A', total: 5 }), null, 'twice in a day');
  assert.equal((await go('order', { sku: 'B', total: 5 })).status, 'done');
  assert.equal(await go('order', { sku: 'C', total: 5 }), null, 'over the times a day');
  clock.t += 7 * DAY;
  assert.equal((await go('order', { sku: 'A', total: 5 })).status, 'done', 'the regular Monday order');
  assert.equal(sent.length, 3);
});
test('one that fails still uses up the day', async () => {
  const { go, choose } = shop({ send: async () => new Response('', { status: 502 }) });
  choose('order', 'go', { perDay: 1 });
  assert.equal((await go('order', { sku: 'A', total: 5 })).status, 'unknown');
  assert.equal(await go('order', { sku: 'B', total: 5 }), null);
});
test('switched back on it asks at once, and a changed system asks until it is chosen again', async () => {
  const { g, go, choose } = shop();
  choose('order', 'go');
  choose('order', 'ask');
  assert.equal(await go('order', { sku: 'A', total: 5 }), null);
  choose('order', 'go');
  g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', actions: SHOP });
  assert.equal(await go('order', { sku: 'B', total: 5 }), null);
  assert.deepEqual(g.choices(), []);
});
test('only an owner with their second step chooses, and the record says who switched what off or on, and when', async () => {
  const { g, clock, go, choose, log } = shop();
  assert.throws(() => choose('order', 'go', {}, staff), code(403));
  assert.throws(() => choose('order', 'go', {}, owner, 'bad'));
  assert.equal(log().filter((w) => /^asking/.test(w.event)).length, 0);
  choose('order', 'over', { eachPence: 2500 });
  const id = g.choices()[0].id;
  await go('order', { sku: 'A', total: 5 });
  clock.t += 60_000;
  choose('order', 'ask');
  const [off, , on] = [log().find((w) => w.event === 'asking switched off'), 0, log().find((w) => w.event === 'asking switched on')];
  assert.deepEqual([off.system, off.kind, off.mode, off.eachPence, off.perDay, off.was, off.by, off.name], ['Books', 'order', 'over', 2500, 5, { mode: 'ask' }, 1, 'Owner']);
  assert.deepEqual([on.kind, on.was, on.by], ['order', { mode: 'over', eachPence: 2500, perDay: 5 }, 1]);
  assert.deepEqual([log().find((w) => w.event === 'went ahead without asking').choice, log().find((w) => w.event === 'went ahead without asking').setBy], [id, 1]);
  const at = g.history().filter((l) => /asking switched/.test(l.what)).map((l) => l.at);
  assert.equal(at[1] - at[0], 60_000);
  assert.equal(g.brokenAt(), null);
});
test('every setting needs an owner and their second step', () => {
  const { g } = rig();
  for (const [u, s, n] of [[staff, 'good', 403], [owner, null, 401], [owner, 'password only', 401]]) {
    assert.throws(() => g.setChoice(u, s, {}), code(n));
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
  assert.throws(() => g.setChoice(owner, 'good', { system: 'Shop', kind: 'price', mode: 'over', eachPence: 500, perDay: 1 }), code(400), 'no field is named as its amount');
});

test('what a browser would send always goes to a person, whatever is chosen', async () => {
  const { g, sent } = rig();
  g.saveSystem(owner, 'good', { name: 'Browser', baseUrl: 'http://127.0.0.1:8791', headers: { a: 'b' }, actions: { send: { kind: 'web', label: 'Send this on a website', method: 'POST', path: '/send', fields: { id: 'text', site: 'text', address: 'text', sends: 'text' } } } });
  assert.throws(() => g.setChoice(owner, 'good', { system: 'Browser', kind: 'web', mode: 'go', perDay: 9 }), code(400));
  const r = g.request({ taskId: 1, system: 'Browser', action: 'send', details: { id: 'ab', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'amount: 480' } });
  assert.equal(await g.tryPermit(r.id), null);
  assert.equal(sent.length, 0);
  assert.equal((await g.approve(yes(r))).status, 'done');
  assert.deepEqual(JSON.parse(sent[0].body), { id: 'ab', site: 'shop.example', address: 'POST https://shop.example/pay', sends: 'amount: 480' });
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
  await recordFile(db, file)();
  assert.deepEqual(ids(), all());
  const copy = recordFile(db, file);
  let going;
  const again = createGate({ ...opts, ship: (row) => (going = copy(row)) });
  const copied = async () => {
    await new Promise(setImmediate);
    await going.catch(() => {});
  };
  const more = (n) => again.request({ taskId: n, system: 'Books', action: 'pay', details: { invoice: `N-${n}`, amount: 1, account: 'x' } });
  for (let n = 1; n <= 20; n++) more(n);
  await copied();
  assert.deepEqual(ids(), all());
  // The folder is gone for one line, then back: the next line brings the missed one with it, in order.
  fs.renameSync(dir, `${dir}-away`);
  more(21);
  await copied();
  fs.renameSync(`${dir}-away`, dir);
  more(22);
  await copied();
  assert.deepEqual(ids(), all());
  // Cut off part way through a line: the half line goes and the whole one is written.
  fs.appendFileSync(file, '{"id":99,"at"');
  await recordFile(db, file)();
  assert.deepEqual(ids(), all());
  // A record that isn't this one is never tidied away: the new line goes on the end, and the check shows the break.
  fs.appendFileSync(file, `${JSON.stringify({ id: 500, at: 1, what: '{}', prev: 'x', seal: 'y' })}\n`);
  const odd = recordFile(db, file);
  ask({ invoice: 'LAST' });
  await odd(db.prepare('SELECT * FROM gated_log ORDER BY id DESC LIMIT 1').get());
  assert.deepEqual(ids().slice(-2), [500, all().at(-1)]);
});

test('a choice for a kind ends its old written permissions, so always ask means always', async () => {
  const { db, g, sent, go, choose, log } = shop();
  const sys = db.prepare("SELECT id, version FROM gated_systems WHERE name = 'Books'").get();
  const old = (action) => db.prepare("INSERT INTO gated_permits (system_id, action, words, per_day, version, made_by, made_at, ends_at) VALUES (?, ?, 'from before', 9, ?, 1, 1, ?)").run(sys.id, action, sys.version, Date.UTC(2027, 5, 1));
  old('order');
  old('note');
  choose('order', 'ask');
  assert.equal(await go('order', { sku: 'A', total: 5 }), null);
  assert.deepEqual(g.permits().map((p) => p.action), ['note'], 'another kind keeps its own');
  const ended = log().filter((w) => w.event === 'permission ended');
  assert.deepEqual([ended.length, ended[0].kind, ended[0].by], [1, 'order', 1]);
  old('order');
  choose('order', 'over', { eachPence: 1000 });
  assert.equal(await go('order', { sku: 'B', total: 50 }), null, 'over the limit asks, whatever was agreed before');
  assert.equal(sent.length, 0);
});
