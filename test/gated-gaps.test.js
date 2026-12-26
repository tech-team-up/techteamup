import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createGate } from '../src/gated.js';
import { approvalPage } from '../src/gatedroutes.js';
import { showHidden } from '../src/hidden.js';
import { createSecretBox } from '../src/secretbox.js';

// Four ways round an approval: a lower version of something that was waiting or refused, a yes given to facts that have
// since changed, one job split into several, and characters the approver can't see.
const DAY = 86_400_000;
const owner = { id: 1, name: 'Owner', admin: true };
const staff = { id: 2, name: 'Staff' };
const ACTIONS = {
  buy: { kind: 'order', label: 'Place an order', method: 'POST', path: '/orders', amount: 'total', about: ['supplier', 'sku'], fields: { supplier: 'text', sku: 'text', total: 'money', currency: 'text' } },
  rush: { kind: 'order', label: 'Place a rush order', method: 'POST', path: '/rush', amount: 'total', fields: { supplier: 'text', total: 'money' } },
  bare: { kind: 'order', label: 'Order the usual', method: 'POST', path: '/usual', amount: 'total', fields: { total: 'money' } },
  pay: { kind: 'payment', label: 'Pay an invoice', method: 'POST', path: '/invoices/{invoice}/pay', amount: 'amount', fields: { invoice: 'text', supplier: 'text', amount: 'money' }, check: { path: '/invoices/{invoice}', show: { 'items.0.status': 'text', 'items.0.due': 'money', 'items.0.account': 'text' } } },
};
function rig({ record = null } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2)');
  const clock = { t: Date.UTC(2026, 11, 28, 9) };
  const sent = [];
  const looked = [];
  const live = { record, status: 200, fail: false, during: null };
  const send = async (url, o) => {
    if (o.method === 'GET') {
      looked.push({ url, ...o });
      await live.during?.();
      if (live.fail) throw new Error('gone');
      return new Response(JSON.stringify(live.record), { status: live.status });
    }
    sent.push({ url, body: JSON.parse(o.body) });
    return new Response('{"ok":true}', { status: 200 });
  };
  const g = createGate({ db, box: createSecretBox(Buffer.alloc(32, 7)), person: (u) => u.name, isOwner: (u) => !!u.admin, secondStep: (_u, s) => s === 'good', log: { error() {} }, now: () => clock.t, send });
  const save = (actions = ACTIONS) => g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', headers: { authorization: 'Bearer SECRET-1' }, actions });
  save();
  const ask = (action, details, taskId = 9) => g.request({ taskId, system: 'Books', action, details });
  const go = async (action, details, taskId = 9) => (await g.tryPermit(ask(action, details, taskId).id))?.status || 'waiting';
  const buy = (total, more = {}) => ({ supplier: 'Hollis Freight', sku: 'KET-01', currency: 'GBP', total, ...more });
  const yes = (r, more = {}) => ({ id: r.id, hash: r.hash, seen: g.view(r.id).seen, user: owner, session: 'good', ...more });
  const limit = (pounds = 500) => g.setChoice(owner, 'good', { system: 'Books', kind: 'order', mode: 'over', eachPence: pounds * 100, perDay: 50 });
  return { db, g, clock, sent, looked, live, save, ask, go, buy, yes, limit, log: () => g.history().map((l) => JSON.parse(l.what)) };
}
const page = (r, more = {}) => approvalPage({ r, assistant: 'Robin', when: (ms) => new Date(ms).toISOString().slice(0, 16), ...more });

test('taken back and asked again just under the limit, it still waits', async () => {
  const { g, go, ask, buy, limit, sent } = rig();
  limit();
  const first = ask('buy', buy(1150));
  assert.equal(await g.tryPermit(first.id), null);
  g.withdraw(first.id, 9);
  assert.equal(await go('buy', buy(499)), 'waiting');
  assert.equal(await go('buy', buy(498), 10), 'waiting', 'from another task');
  assert.equal(await go('buy', buy(497, { supplier: '  HOLLIS  freight Ltd.', sku: 'X' })), 'waiting', 'written another way');
  assert.equal(await go('rush', { supplier: 'Hollis Freight', total: 20 }, 11), 'waiting', 'by another action of the same kind');
  assert.equal(sent.length, 0);
});
test('while one waits, or once one was turned down, a lower one waits too', async () => {
  const { g, go, ask, buy, yes, limit, sent } = rig();
  limit();
  const first = ask('buy', buy(600));
  assert.equal(await g.tryPermit(first.id), null);
  assert.equal(await go('buy', buy(400)), 'waiting');
  g.decline(yes(first));
  assert.equal(await go('buy', buy(300)), 'waiting');
  assert.equal(sent.length, 0);
});
test('named differently on the same task after it was taken back or turned down, it still waits', async () => {
  const { g, go, ask, buy, limit } = rig();
  limit();
  const first = ask('buy', buy(600));
  await g.tryPermit(first.id);
  assert.equal(await go('buy', buy(40, { supplier: 'Marlow', sku: 'MUG-07' })), 'done', 'one still waiting holds up nothing else');
  g.withdraw(first.id, 9);
  assert.equal(await go('buy', buy(400, { supplier: 'Holis F', sku: 'KET01B' })), 'waiting');
  assert.equal(await go('buy', buy(401, { supplier: 'Marlow', sku: 'MUG-08' }), 10), 'done', 'another task, another supplier');
});
test('an action that names nothing can only be told apart by its kind', async () => {
  const { g, go, ask, limit } = rig();
  limit();
  await g.tryPermit(ask('bare', { total: 900 }).id);
  assert.equal(await go('bare', { total: 400 }, 10), 'waiting');
});
test('a person’s yes settles it, up to the amount they said yes to', async () => {
  const { g, go, ask, buy, yes, limit, clock, sent } = rig();
  limit();
  const first = ask('buy', buy(1150));
  await g.tryPermit(first.id);
  g.withdraw(first.id, 9);
  const small = ask('buy', buy(10));
  assert.equal(await g.tryPermit(small.id), null);
  assert.equal((await g.approve(yes(small))).status, 'done');
  assert.equal(await go('buy', buy(499)), 'waiting', 'a yes to £10 is not a yes to £499');
  const r = ask('buy', buy(450));
  await g.approve(yes(r));
  // The £499 one is still open, so it is answered before anything like it goes ahead.
  assert.equal(await go('buy', buy(440)), 'waiting');
  g.decline(yes(ask('buy', buy(499))));
  g.decline(yes(ask('buy', buy(440))));
  clock.t += DAY;
  const again = ask('buy', buy(480));
  assert.equal(await g.tryPermit(again.id), null);
  await g.approve(yes(again));
  assert.equal(await go('buy', buy(300)), 'done');
  assert.equal(sent.length, 4);
});
test('ordinary orders under the limit still go ahead, and an unnamed shared detail links nothing', async () => {
  const { g, go, ask, buy, limit } = rig();
  limit();
  await g.tryPermit(ask('buy', buy(900)).id);
  assert.equal(await go('buy', buy(20, { supplier: 'Marlow', sku: 'MUG-07' }), 10), 'done', 'only the currency is the same');
  assert.equal(await go('buy', buy(21, { supplier: 'Marlow', sku: 'MUG-07' }), 10), 'done');
});
test('go ahead and tell me keeps a refusal too, and so does an old written permission', async () => {
  const { db, g, go, ask, buy, yes } = rig();
  g.decline(yes(ask('buy', buy(60))));
  g.setChoice(owner, 'good', { system: 'Books', kind: 'order', mode: 'go', perDay: 50 });
  assert.equal(await go('buy', buy(50)), 'waiting');
  g.setChoice(owner, 'good', { system: 'Books', kind: 'order', mode: 'ask' });
  const sys = db.prepare('SELECT id, version FROM gated_systems').get();
  db.prepare("INSERT INTO gated_permits (system_id, action, words, per_day, version, made_by, made_at, ends_at) VALUES (?, 'buy', 'from before', 9, ?, 1, 1, ?)").run(sys.id, sys.version, Date.UTC(2027, 5, 1));
  assert.equal(await go('buy', buy(49)), 'waiting');
  assert.equal(await go('buy', buy(9, { supplier: 'Marlow', sku: 'M' }), 10), 'done');
});
test('requests from before the update count too', async () => {
  const { db, g, ask, buy, limit } = rig();
  limit();
  const first = ask('buy', buy(900));
  g.withdraw(first.id, 9);
  db.exec('DROP TABLE gated_about');
  const again = createGate({ db, box: createSecretBox(Buffer.alloc(32, 7)), person: (u) => u.name, isOwner: () => true, secondStep: () => true, log: { error() {} }, send: async () => new Response('{}') });
  assert.equal(await again.tryPermit(again.request({ taskId: 10, system: 'Books', action: 'buy', details: buy(499) }).id), null);
});
test('the page says why it is asking when it is under the limit', async () => {
  const { g, ask, buy, limit } = rig();
  limit();
  const first = ask('buy', buy(1150));
  await g.tryPermit(first.id);
  g.withdraw(first.id, 9);
  const r = ask('buy', buy(499));
  await g.tryPermit(r.id);
  const html = page(g.view(r.id), { others: g.others(r.id, owner) });
  assert.match(html, /£1,150\.00/);
  assert.match(html, /[Tt]aken back/);
});

// ---- the outside record, read again at the tap ----
const INV = () => ({ items: [{ status: 'unpaid', due: 480, account: '11-22-33', updated: 1 }], notes: 'PRIVATE' });
const PAY = { invoice: 'INV-88', supplier: 'Hollis Freight', amount: 480 };
test('a record that changed after it was asked stops the tap, and shows the change', async () => {
  const { g, ask, yes, live, sent, looked, log } = rig({ record: INV() });
  const r = ask('pay', PAY);
  await g.look(r.id);
  assert.equal(looked[0].url, 'https://books.example/invoices/INV-88');
  assert.equal(looked[0].headers.authorization, 'Bearer SECRET-1');
  const before = yes(r);
  live.record.items[0].account = '99-88-77';
  await assert.rejects(g.approve(before), (e) => e.status === 409 && /changed/.test(e.message));
  assert.equal(sent.length, 0);
  assert.equal(g.view(r.id).status, 'waiting');
  const html = page(g.view(r.id));
  assert.match(html, /99-88-77/);
  assert.match(html, /11-22-33/);
  assert.match(html, /role="alert">Account changed in Books after this was asked\. Check why/);
  assert.ok(!html.includes('PRIVATE'), 'only what the owner listed is read out');
  assert.ok(log().some((l) => l.event === 'record changed' && l.request === r.id));
  await assert.rejects(g.approve(before), (e) => e.status === 409, 'the old page still can’t');
  assert.equal((await g.approve(yes(r))).status, 'done', 'a yes to what it says now is a yes');
});
test('something nobody listed changing doesn’t stop it', async () => {
  const { g, ask, yes, live } = rig({ record: INV() });
  const r = ask('pay', PAY);
  await g.look(r.id);
  live.record.items[0].updated = 2;
  live.record.notes = 'x';
  assert.equal((await g.approve(yes(r))).status, 'done');
});
test('a record that is gone or can’t be read stops the tap and leaves it waiting', async () => {
  for (const [how, words] of [[{ status: 404 }, /isn’t there|changed/], [{ status: 503 }, /[Cc]ouldn’t read/], [{ fail: true }, /[Cc]ouldn’t read/], [{ status: 302 }, /[Cc]ouldn’t read/]]) {
    const { g, ask, yes, live, sent } = rig({ record: INV() });
    const r = ask('pay', PAY);
    await g.look(r.id);
    const go = yes(r);
    Object.assign(live, how);
    await assert.rejects(g.approve(go), (e) => e.status >= 400 && words.test(e.message), JSON.stringify(how));
    assert.equal(sent.length, 0);
    assert.equal(g.view(r.id).status, 'waiting');
    assert.equal(g.decline(yes(r)).status, 'declined', 'it can always be turned down');
  }
});
test('a tap from a page that never showed the record is refused', async () => {
  const { g, ask, yes, sent } = rig({ record: INV() });
  const r = ask('pay', PAY);
  await assert.rejects(g.approve(yes(r)), (e) => e.status === 409);
  await assert.rejects(g.approve(yes(r, { seen: undefined })), (e) => e.status === 409);
  assert.equal(sent.length, 0);
  assert.equal((await g.approve(yes(r))).status, 'done');
});
test('two taps while the record is read do it once, and a permission taken away meanwhile counts', async () => {
  const { g, ask, yes, live, sent } = rig({ record: INV() });
  const r = ask('pay', PAY);
  await g.look(r.id);
  const all = await Promise.allSettled([1, 2, 3].map(() => g.approve(yes(r))));
  assert.equal(all.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal(sent.length, 1);
  g.setApprover(owner, 'good', 2, 'payment', null);
  const b = ask('pay', { ...PAY, invoice: 'INV-91' });
  await g.look(b.id);
  live.during = () => g.setApprover(owner, 'good', 2, 'payment', false);
  await assert.rejects(g.approve(yes(b, { user: staff })), (e) => e.status === 403);
  live.during = () => g.saveSystem(owner, 'good', { name: 'Books', baseUrl: 'https://books.example', actions: ACTIONS });
  await assert.rejects(g.approve(yes(b)), (e) => e.status === 409);
  assert.equal(sent.length, 1);
});
test('a look-up is set up like an action: on the same system, with named fields', () => {
  const { save } = rig();
  const bad = (more) => assert.throws(() => save({ pay: { ...ACTIONS.pay, ...more } }), (e) => e.status === 400, JSON.stringify(more));
  bad({ check: { path: '//evil.example/x', show: { a: 'text' } } });
  bad({ check: { path: '/x?y=1', show: { a: 'text' } } });
  bad({ check: { path: '/x/{nope}', show: { a: 'text' } } });
  bad({ check: { path: '/x', show: {} } });
  bad({ check: { path: '/x' } });
  bad({ check: { path: '/x', show: { a: 'date' } } });
  bad({ check: { path: '/x', show: { '__proto__.a': 'text' } } });
  bad({ about: ['nope'] });
  bad({ about: 'supplier' });
  bad({ about: ['amount'] });
});
test('the page says when it was asked, and stands out when that wasn’t today', () => {
  const { g, clock, ask } = rig();
  const r = ask('buy', { supplier: 'A', sku: 'B', total: 1, currency: 'GBP' });
  const at = clock.t;
  const same = page(g.view(r.id), { now: at + 60_000 });
  assert.match(same, /2026-12-28T09:00/);
  assert.ok(!/ga-old/.test(same));
  const later = page(g.view(r.id), { now: at + 9 * DAY });
  assert.match(later, /ga-old/);
  assert.match(later, /9 days ago/);
});

// ---- one job split into several ----
test('five orders to one supplier are shown together on each one', async () => {
  const { g, clock, ask, buy, yes } = rig();
  clock.t -= 3 * DAY;
  await g.approve(yes(ask('buy', buy(70, { sku: 'OLD' }), 3)));
  clock.t -= 9 * DAY;
  await g.approve(yes(ask('buy', buy(9999, { sku: 'OLDER' }), 3)));
  clock.t += 12 * DAY;
  const five = [1, 2, 3, 4, 5].map((n) => ask('buy', buy(490 + n, { sku: `K-${n}`, supplier: n % 2 ? 'Hollis Freight' : 'hollis freight ltd' }), 20 + n));
  ask('buy', buy(5, { supplier: 'Marlow', sku: 'M' }));
  const o = g.others(five[4].id, owner);
  assert.equal(o.list.length, 5);
  assert.deepEqual([o.today.n, o.today.pence], [4, 197000]);
  assert.deepEqual([o.week.n, o.week.pence], [5, 204000]);
  const html = page(g.view(five[4].id), { others: o });
  assert.match(html, /£1,970\.00/);
  assert.match(html, /£2,040\.00/);
  assert.ok(!html.includes('9,999'));
  assert.ok(!html.includes('Marlow'));
});
test('an approver sees only the kinds they may approve, and is told there are others', () => {
  const { g, ask, buy } = rig();
  g.setApprover(owner, 'good', 2, 'order', null);
  const r = ask('buy', buy(100));
  ask('pay', PAY);
  const mine = g.others(r.id, staff);
  assert.deepEqual([mine.list.length, mine.unseen], [0, true]);
  assert.equal(g.others(r.id, owner).list.length, 1, 'a payment to the same supplier counts');
});
test('one that was turned down or taken back is listed and not added up', () => {
  const { g, ask, buy, yes } = rig();
  g.decline(yes(ask('buy', buy(700))));
  const r = ask('buy', buy(100));
  const o = g.others(r.id, owner);
  assert.equal(o.list.length, 1);
  assert.equal(o.today.n, 0);
});

// ---- what can't be seen ----
test('hidden and direction-changing characters are marked, and what is sent keeps them', async () => {
  const { g, ask, buy, yes, sent } = rig();
  const odd = 'Hollis\u200b Freight\u202e33-22-11';
  const r = ask('buy', buy(10, { supplier: odd }));
  const html = page(g.view(r.id));
  assert.match(html, /200b/);
  assert.match(html, /202e/);
  assert.ok(!/[\u200b\u202e]/.test(html));
  assert.match(html, /Supplier has characters that can’t normally be seen/);
  await g.approve(yes(r));
  assert.equal(sent[0].body.supplier, odd);
});
test('every kind of unseen character is marked', () => {
  for (const c of ['\u00ad', '\u034f', '\u061c', '\u115f', '\u180e', '\u200b', '\u200c', '\u200d', '\u200e', '\u2028', '\u2060', '\u2066', '\u2800', '\u3000', '\u00a0', '\u3164', '\ufe0f', '\ufeff', '\uffa0', '\u{e0001}', '\u{e0061}', '\u{e0100}', '\u0007', '\u001b', '\r', '\ue000', '\ud800']) {
    const s = showHidden(`a${c}b`);
    assert.ok(!s.includes(c), c.codePointAt(0).toString(16));
    assert.match(s, new RegExp(`${c.codePointAt(0).toString(16)}`));
  }
});
test('emoji, flags, joined scripts and accents read as they were written', () => {
  for (const s of ['👨‍👩‍👧 ❤️ 👍🏽 1️⃣ 🏴󠁧󠁢󠁥󠁮󠁧󠁿 🇬🇧 🏳️‍🌈 👩🏽‍💻', 'محمد عبد الله', 'می‌خواهم', 'क्‍ष हिन्दी', 'José Müller Żółć', 'עברית', '葛󠄀城', 'Line one\nLine two', 'a\tb']) assert.equal(showHidden(s), s, s);
  assert.equal(showHidden('one\r\ntwo'), 'one\ntwo');
});
test('markup in a detail is still only text', () => {
  const { g, ask, buy } = rig();
  const html = page(g.view(ask('buy', buy(1, { supplier: '<img src=x onerror=alert(1)>\u200b' })).id));
  assert.ok(!html.includes('<img'));
  assert.match(html, /&lt;img/);
});
