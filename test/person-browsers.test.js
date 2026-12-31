import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { addPerson, setOwner } from '../src/auth.js';
import { companyPeople, companySignedIn, createPersonBrowsers, personOfHeld, personOfKey, setCompanyPeople, signedInTo, signPass, sitesOf } from '../src/personbrowsers.js';
import { setMeta } from '../src/db.js';
import { plantRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { setup } from './helpers.js';

const PW = 'correct horse battery staple';
// Nick owns the company. Scott and Steve are staff in the same workspace.
async function company(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'nick@example.test', PW);
  const add = async (name) => Number(await addPerson(db, { email: `${name}@example.test`, name, role: 'member', password: PW }));
  const [scott, steve] = [await add('scott'), await add('steve')];
  const a = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 1').get();
  T.switchOn(db, 1);
  T.setPeople(db, a.id, [scott, steve], 1);
  const task = async (lead, mine) => {
    const { ref } = await tasks.create({ brand: a.name, title: 'Work', brief: 'b', start: false, owner: String(lead) });
    const { id } = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${id}`, id);
    if (mine) T.setPrivate(db, id, true, lead);
    return { id, sid: `s-${id}` };
  };
  return { db, scott, steve, task, b: createPersonBrowsers({ db, sendKey: 'send' }) };
}

test('work opens the browser of whoever asked for it, on a pass the gate checks', async (t) => {
  const { scott, task, b } = await company(t);
  const x = await task(scott, true);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  const r = b.step(x.sid, 'https://shop.example.com/orders');
  assert.equal(r.browser, `p${scott}`);
  const [, ends, sig] = r.pass.split('.');
  assert.equal(sig, crypto.createHmac('sha256', 'send').update(`browser.p${scott}.${ends}`).digest('hex'));
  end();
  assert.equal(b.step(x.sid).ok, false, 'nobody’s run is going');
  assert.equal(signPass('p2', 'send', 1_800_000_000_000).split('.')[1], '1800000060');
  assert.equal(personOfKey('p2'), 2);
  for (const k of ['main', 'p0', 'p-1', 'p2x', 'a2', '', null]) assert.equal(personOfKey(k), null, String(k));
});

test('what waits in somebody’s browser is asked for in their work alone', async (t) => {
  const { db, scott, steve, task, b } = await company(t);
  const x = await task(scott, true);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  assert.equal(b.mayAsk(x.sid, `p${scott}-0123456789abcdef`), true);
  assert.equal(b.mayAsk(x.sid, `p${steve}-0123456789abcdef`), false);
  assert.equal(b.mayAsk(x.sid, '0123456789abcdef'), true, 'the company’s');
  setCompanyPeople(db, [steve]);
  assert.equal(b.mayAsk(x.sid, '0123456789abcdef'), false);
  end();
  assert.equal(b.mayAsk(x.sid, `p${scott}-0123456789abcdef`), false, 'nobody’s run is going');
  assert.equal(personOfHeld(`p${scott}-0a`), scott);
  assert.equal(personOfHeld('0123456789abcdef'), null);
});

test('two people’s runs at once: neither’s browser, never a guess', async (t) => {
  const { scott, steve, task, b } = await company(t);
  const x = await task(scott, true);
  const [one, two] = [plantRunKey({ userId: scott, taskId: x.id }), plantRunKey({ userId: steve, taskId: x.id })];
  assert.equal(b.step(x.sid).ok, false);
  two();
  assert.equal(b.step(x.sid).browser, `p${scott}`);
  one();
});

test('what somebody’s own login shows stays out of work others read', async (t) => {
  const { db, scott, task, b } = await company(t);
  const x = await task(scott, true);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  assert.equal(b.step(x.sid).browser, `p${scott}`);
  T.setPrivate(db, x.id, false, scott);
  const r = b.step(x.sid);
  assert.equal(r.ok, false, 'shared while he is on the page');
  assert.equal(r.pass, undefined);
  companySignedIn(db, 'https://www.supplier.com/login');
  assert.equal(b.step(x.sid, 'https://portal.supplier.com/x').browser, 'main', 'a company login still works there');
  end();
});

test('a company login is used where there is one, by the people an owner chose', async (t) => {
  const { db, scott, steve, task, b } = await company(t);
  const x = await task(scott, true);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  companySignedIn(db, 'https://supplier.com/');
  assert.equal(b.step(x.sid, 'https://supplier.com/x').browser, 'main');
  assert.equal(b.step(x.sid).browser, 'main', 'a click stays on that page');
  assert.equal(b.signsIn(x.sid, 'https://supplier.com/').browser, 'main');
  assert.equal(b.signsIn(x.sid, 'https://other.com/').browser, `p${scott}`);
  setCompanyPeople(db, [steve]);
  assert.equal(b.step(x.sid).browser, `p${scott}`, 'taken away while he is on it');
  assert.equal(b.step(x.sid, 'https://supplier.com/x').browser, `p${scott}`);
  setCompanyPeople(db, null);
  for (const u of ['https://supplier.com.evil.test/', 'https://notsupplier.com/', 'https://supplier.com@evil.test/', 'javascript:supplier.com', 'supplier.com', ''])
    assert.equal(b.step(x.sid, u).browser, `p${scott}`, u);
  setMeta(db, 'company_browser_people', '{broken');
  assert.deepEqual(companyPeople(db), [], 'a list that can’t be read lets nobody in');
  end();
});

test('a new person never gets what was left by somebody with the same number', async (t) => {
  const { db, steve, scott, task, b } = await company(t);
  signedInTo(db, `p${steve}`, 'https://shop.example.com/');
  setCompanyPeople(db, [scott, steve]);
  const did = [];
  const make = async (k) => did.push(`make ${k}`);
  await b.ready(`p${steve}`, make, null);
  const k = b.leaves(steve);
  assert.deepEqual(companyPeople(db), [scott]);
  assert.deepEqual(sitesOf(db, k), []);
  await b.gone(k, async () => { throw new Error('busy'); }).catch(() => {});
  const x = await task(steve, true);
  const end = plantRunKey({ userId: steve, taskId: x.id });
  assert.equal(b.step(x.sid).ok, false, 'not opened while the old one is still there');
  await assert.rejects(b.ready(k, make, null), /somebody else/);
  await b.ready(k, make, async (y) => did.push(`wipe ${y}`));
  assert.deepEqual(did, [`make ${k}`, `wipe ${k}`, `make ${k}`]);
  assert.equal(b.step(x.sid).ok, true);
  end();
});

test('a browser is made once, the first time it is needed', async (t) => {
  const { b } = await company(t);
  const made = [];
  await b.ready('main', async (k) => made.push(k));
  await b.ready('p2', async () => { throw new Error('busy'); }).catch(() => {});
  await b.ready('p2', async (k) => made.push(k));
  await b.ready('p2', async (k) => made.push(k));
  assert.deepEqual(made, ['p2']);
});
