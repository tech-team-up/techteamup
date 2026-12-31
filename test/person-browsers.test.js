import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPersonBrowsers, signPass } from '../src/personbrowsers.js';
import { personOfWork, plantRunKey } from '../src/runscope.js';

const NICK = 1;
const SCOTT = 2;
function set() {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE tasks (id INTEGER, session_id TEXT); CREATE TABLE asks (id INTEGER, session_id TEXT, started INTEGER); INSERT INTO tasks VALUES (71,'s-task'),(72,'s-quiet'); INSERT INTO asks VALUES (81,'s-ask',1);");
  const may = new Set([NICK, SCOTT]);
  const shared = new Set();
  return { may, shared, b: createPersonBrowsers({ db, sendKey: 'send', companySites: () => ['supplier.example'], mayCompany: (id) => may.has(id), othersRead: (w) => shared.has(w.taskId) }) };
}

test('work opens the browser of whoever asked for it, not of the task’s owner', () => {
  const { b } = set();
  const end = plantRunKey({ userId: SCOTT, taskId: 71 });
  const r = b.step('s-task', 'https://shop.example/orders');
  assert.equal(r.browser, 'p2');
  assert.match(r.pass, /^p2\.\d{10}\.[0-9a-f]{64}$/);
  end();
  const next = plantRunKey({ userId: NICK, taskId: 71 });
  assert.equal(b.step('s-task').browser, 'p1', 'the next person’s turn doesn’t carry on in Scott’s page');
  next();
});

test('nobody known, or two people at once, opens nothing', () => {
  const { b } = set();
  assert.equal(b.step('s-quiet').ok, false);
  assert.equal(b.step('no-such').ok, false);
  const a = plantRunKey({ userId: SCOTT, taskId: 72 });
  const c = plantRunKey({ userId: NICK, taskId: 72 });
  assert.equal(b.step('s-quiet').ok, false);
  a();
  assert.equal(b.step('s-quiet').browser, 'p1');
  c();
  assert.equal(personOfWork({ taskId: 72 }), null);
});

test('a company login is used where there is one, only by people who may', () => {
  const { b, may } = set();
  const end = plantRunKey({ userId: SCOTT, askId: 81 });
  assert.equal(b.step('s-ask', 'https://portal.supplier.example/x').browser, 'main');
  assert.equal(b.step('s-ask').browser, 'main', 'a click stays on that page');
  may.delete(SCOTT);
  assert.equal(b.step('s-ask').browser, 'p2', 'taken away while he is on it');
  assert.equal(b.step('s-ask', 'https://portal.supplier.example/x').browser, 'p2');
  may.add(SCOTT);
  for (const u of ['https://supplier.example.evil.test/', 'https://notsupplier.example/', 'https://supplier.example@evil.test/', 'javascript:supplier.example', 'supplier.example', ''])
    assert.equal(b.step('s-ask', u).browser, 'p2', u);
  end();
});

test('a person’s own logins stay out of work others read', () => {
  const { b, shared } = set();
  const end = plantRunKey({ userId: SCOTT, taskId: 71 });
  assert.equal(b.step('s-task').browser, 'p2');
  shared.add(71);
  const r = b.step('s-task');
  assert.equal(r.ok, false, 'shared while he is on the page');
  assert.equal(r.pass, undefined);
  assert.equal(b.step('s-task', 'https://supplier.example/').browser, 'main', 'the company login still works there');
  end();
});

test('the pass is what the gate checks', () => {
  const p = signPass('p2', 'send', 1_800_000_000_000);
  const sig = crypto.createHmac('sha256', 'send').update('browser.p2.1800000060').digest('hex');
  assert.equal(p, `p2.1800000060.${sig}`);
});
