import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createGate } from '../src/gated.js';
import { createSecretBox } from '../src/secretbox.js';
import { hide, carriesLogin } from '../src/recordsecrets.js';

const owner = { id: 1, name: 'Owner', admin: true };
const MAIL = { mail: { kind: 'message', label: 'Send an email', method: 'POST', path: '/send', fields: { to: 'text', body: 'text' } } };
function rig(answer = 'ok') {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1)');
  const copied = [];
  const g = createGate({ db, box: createSecretBox(Buffer.alloc(32, 7)), person: (u) => u.name, isOwner: (u) => !!u.admin, secondStep: () => true, ship: (r) => copied.push(r), log: { error() {} }, send: async () => new Response(answer) });
  g.saveSystem(owner, 's', { name: 'Post', baseUrl: 'https://post.example', headers: { authorization: 'Bearer Zebra-Key-91' }, actions: MAIL });
  const ask = (body) => g.request({ taskId: 1, system: 'Post', action: 'mail', details: { to: 'a@b.example', body } });
  return { db, g, ask, copied, all: () => JSON.stringify([db.prepare('SELECT * FROM gated_log').all(), db.prepare('SELECT outcome FROM gated_requests').all(), copied]) };
}
const HOOK = ['wh', 'sec_'].join('') + 'a1B2c3D4e5F6g7H8';

test('what a system answers goes in the record without its passwords, codes and keys', async () => {
  const says = { a: 'Hunter 77 zebra', b: 'tok-9f8e7d', c: '4242 4242 4242 4242', d: HOOK, e: 'Zebra-Key-91', f: '774411', g: 'Quoted\\"half' };
  const t = rig(`{"password":"${says.a}","access_token":"${says.b}","card":"${says.c}","hook":"${says.d}","sent":"with ${says.e}"} Your sign-in code is ${says.f}. See https://x.example/in?session_id=abc99&order=PO-7 Invoice INV-88 total 480.00`);
  const r = t.ask('Hello');
  await t.g.approve({ id: r.id, hash: r.hash, user: owner, session: 's' });
  await new Promise((d) => setTimeout(d, 5));
  for (const v of [says.a, says.b, says.c, says.d, says.e, says.f, 'abc99']) assert.ok(!t.all().includes(v), v);
  assert.match(t.all(), /order=PO-7 Invoice INV-88 total 480\.00/, 'the rest is still there');
  assert.equal(t.copied.length, 4);
  assert.equal(t.g.brokenAt?.() ?? null, null);
});
test('a login or a card is never put to a person, nor kept', () => {
  const t = rig();
  for (const body of ['Password: Hunter77', 'the PIN is 4821', 'api_key=abc123def', 'Card 4242 4242 4242 4242 exp 12/29', 'use Zebra-Key-91', 'Your verification code: 553311']) assert.throws(() => t.ask(body), (e) => e.status === 400 && /never go in an approval/.test(e.message), body);
  assert.equal(t.db.prepare('SELECT COUNT(*) n FROM gated_requests').get().n, 0);
  assert.equal(t.db.prepare("SELECT COUNT(*) n FROM gated_log WHERE what LIKE '%asked%'").get().n, 0);
});
test('ordinary messages, orders and form tokens can still be asked for and read in the record', () => {
  const t = rig();
  for (const body of ['We can’t reset your password over email', 'Password: see the letter', 'Order PO-1883, 2,000 cups, tracking 1234567890123456', 'Pay 20-00-00 55779911 ref INV-88', 'Call 01245 945559', 'csrf_token: k9', 'https://shop.example/invoices/2026-12-23/how-to-do-2-things-with-a-long-title']) assert.ok(t.ask(body).id, body);
  assert.match(t.all(), /tracking 1234567890123456/);
  assert.match(t.all(), /how-to-do-2-things-with-a-long-title/);
  assert.match(t.all(), /csrf_token: \[hidden\]/);
});
test('awkward ones', () => {
  assert.equal(hide('client_secret = "a b c", next'), 'client_secret = "[hidden]", next');
  assert.equal(hide('{\\"password\\":\\"x y\\"}'), '{\\"password\\":\\"[hidden]\\"}');
  assert.equal(hide('Authorization: Bearer abc.def'), 'Authorization: [hidden]');
  assert.equal(hide('shipping: next day, pinned: yes, company: Hollis'), 'shipping: next day, pinned: yes, company: Hollis');
  assert.equal(carriesLogin('new_password', 'x'), true);
  assert.equal(carriesLogin('shopping', 'x'), false);
  assert.equal(hide('{"ok":1,"password":"cut off he'), '{"ok":1,"password":"[hidden]"', 'cut short before its closing quote');
  assert.equal(hide('newPassword=abc&userToken=def&n=1'), 'newPassword=[hidden]&userToken=[hidden]&n=1');
  const from = Date.now();
  for (const x of ['a-', 'a', 'password ', '"password":"', '4 ', 'aB3', 'token=', 'eyJaaaaaaaaaa.']) hide(x.repeat(100_000));
  assert.ok(Date.now() - from < 2000, 'a long answer doesn’t hold the app');
});
