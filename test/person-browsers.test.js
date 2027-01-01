import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { addPerson, setOwner } from '../src/auth.js';
import { companyPeople, createPersonBrowsers, personOfHeld, personOfKey, setCompanyPeople, personLeaves, signPass, sitesOf } from '../src/personbrowsers.js';
import { setMeta } from '../src/db.js';
import { bindRunKey, endRunKeyOf, issueLessonKey, nameRuns, noteRun, personOfRun, personOfWork, plantRunKey, runKey, scopeOfRun } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { mayUse, sawConnections, setConnection } from '../src/teamuse.js';
import { mainAgent } from '../src/people.js';
import { setupSites } from '../src/sites.js';
import { setup } from './helpers.js';

const PW = 'correct horse battery staple';
// A site a browser is signed in to, as sites.js records it.
const signedInTo = (db, k, url) => {
  setupSites(db);
  db.prepare('INSERT OR IGNORE INTO connected_sites (browser, site, name, url, at) VALUES (?, ?, ?, ?, 0)').run(k, new URL(url).hostname.replace(/^www\./, ''), 'x', url);
};
const companySignedIn = (db, url) => signedInTo(db, 'main', url);
// Nick owns the company. Scott and Steve are staff in the same workspace.
async function company(t, { workspaces = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'nick@example.test', PW);
  const add = async (name) => Number(await addPerson(db, { email: `${name}@example.test`, name, role: 'member', password: PW }));
  const [scott, steve] = [await add('scott'), await add('steve')];
  const a = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 1').get();
  if (workspaces) {
    T.switchOn(db, 1);
    T.setPeople(db, a.id, [scott, steve], 1);
  }
  const task = async (lead, mine, brand = a.name) => {
    const { ref } = await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(lead) });
    const { id } = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${id}`, id);
    if (mine) T.setPrivate(db, id, true, lead);
    return { id, sid: `s-${id}` };
  };
  return { db, a, add, scott, steve, task, b: createPersonBrowsers({ db, sendKey: 'send' }) };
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

test('the look back over a finished turn is nobody’s words, and opens no browser', async (t) => {
  const { db, scott, steve, task } = await company(t);
  const x = await task(scott, true);
  const back = issueLessonKey(db, { uid: scott, at: x.id }, 1);
  assert.ok(back);
  assert.equal(personOfWork({ taskId: x.id }), null, 'the look back counts as nobody');
  const end = plantRunKey({ userId: steve, taskId: x.id });
  assert.equal(personOfWork({ taskId: x.id }), steve, 'and stands in nobody else’s way');
  end();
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

test('a sign-in is asked for only where the work could use it, and never falls to the company’s browser', async (t) => {
  const { db, scott, task, b } = await company(t);
  const x = await task(scott, true);
  assert.equal(b.signsIn(x.sid, 'https://other.com/').ok, false, 'nobody’s run is going');
  assert.equal(b.signsIn(x.sid, 'https://other.com/').browser, undefined);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  assert.equal(b.signsIn(x.sid, 'https://other.com/').browser, `p${scott}`);
  T.setPrivate(db, x.id, false, scott);
  assert.match(b.signsIn(x.sid, 'https://other.com/').why, /Other people can read/);
  signedInTo(db, 'main', 'https://supplier.com/');
  assert.equal(b.signsIn(x.sid, 'https://supplier.com/').browser, 'main');
  end();
});

test('an owner’s run is known by name, and gets nothing it didn’t have', async (t) => {
  const { task, b } = await company(t);
  t.after(() => nameRuns(false));
  const x = await task(1, true);
  assert.equal(noteRun(1, { taskId: x.id }), null, 'off unless there is a browser for each person');
  nameRuns(true);
  const k = noteRun(1, { taskId: x.id });
  bindRunKey(k, 'run_9');
  assert.equal(b.step(x.sid).browser, 'p1');
  assert.equal(personOfRun('run_9'), 1);
  assert.equal(scopeOfRun('run_9'), null, 'the run keeps the account’s access');
  assert.equal(runKey(k), null, 'and it opens nothing if somebody had it');
  endRunKeyOf('run_9');
  assert.equal(b.step(x.sid).ok, false);
});

test('somebody who leaves while it is switched off is still wiped before their number is used again', async (t) => {
  const { db, steve } = await company(t); // it has been on here
  assert.equal(personLeaves(db, steve), `p${steve}`);
  const again = createPersonBrowsers({ db, sendKey: 'send' });
  assert.deepEqual(again.waitingToGo(), [`p${steve}`]);
  const did = [];
  await again.ready(`p${steve}`, async () => did.push('make'), async () => did.push('wipe'));
  assert.deepEqual(did, ['wipe', 'make']);
  const never = setup();
  t.after(() => never.tasks.stop());
  assert.equal(personLeaves(never.db, 5), null, 'nothing to do where it was never on');
});

test('with workspaces off, one person’s words never open another’s browser', async (t) => {
  const { scott, task, b } = await company(t, { workspaces: false });
  const x = await task(scott, false);
  const end = plantRunKey({ userId: scott, taskId: x.id });
  for (const r of [b.step(x.sid, 'https://shop.example/'), b.signsIn(x.sid, 'https://shop.example/')]) {
    assert.equal(r.ok, false);
    assert.match(r.why, /needs workspace access switched on/);
    assert.equal(r.pass, undefined);
  }
  assert.equal(b.mayAsk(x.sid, `p${scott}-abc`), false);
  assert.deepEqual(b.usable(x.sid), []);
  end();
});

test('the sites a piece of work may use: the person’s own only where nobody else reads it, the company’s only if theirs to use', async (t) => {
  const { db, scott, steve, task } = await company(t);
  const b = createPersonBrowsers({ db, sendKey: 'send', mayCompany: (id) => id === steve });
  const [mine, shared] = [await task(scott, true), await task(steve, false)];
  const ends = [plantRunKey({ userId: scott, taskId: mine.id }), plantRunKey({ userId: steve, taskId: shared.id })];
  assert.deepEqual(b.usable(mine.sid), [`p${scott}`]);
  assert.deepEqual(b.usable(shared.sid), [], 'a reader lacks access to the company login');
  assert.deepEqual(b.usable('nobody'), []);
  // A company site, for somebody it isn't open to, is opened in their own browser instead.
  companySignedIn(db, 'https://portal.example/');
  assert.equal(b.step(mine.sid, 'https://portal.example/').browser, `p${scott}`);
  assert.equal(b.step(shared.sid, 'https://portal.example/').ok, false);
  ends.forEach((e) => e());
});


test('company logins require the existing workspace grant and every reader to be allowed', async (t) => {
  const { db, a, add, scott, steve, task } = await company(t);
  const ann = await add('ann');
  const other = db.prepare('SELECT id, name FROM brands WHERE id != ? LIMIT 1').get(a.id);
  T.setPeople(db, other.id, [steve, ann], 1);
  const agent = mainAgent(db);
  sawConnections(db, agent.id, ['web-browser']);
  setConnection(db, agent.id, 'web-browser', { used_by: 'teams', teams: [a.id] }, 1);
  const allowed = new Set([1, scott, steve, ann]);
  const b = createPersonBrowsers({ db, sendKey: 'send', mayCompany: (uid) => allowed.has(uid),
    mayCompanyHere: (session) => mayUse(db, agent, session, 'web-browser').ok });
  const url = 'https://portal.example/';
  companySignedIn(db, url);
  const good = await task(steve, false);
  const wrongPlace = await task(steve, false, other.name);
  for (const [x, ok] of [[good, true], [wrongPlace, false]]) {
    const end = plantRunKey({ userId: steve, taskId: x.id });
    try {
      assert.equal(b.step(x.sid, url).browser === 'main', ok);
      assert.equal(b.signsIn(x.sid, url).browser === 'main', ok);
      assert.equal(b.usable(x.sid).includes('main'), ok);
      assert.equal(b.mayAsk(x.sid, 'held-company'), ok);
      if (ok) {
        allowed.delete(scott);
        assert.equal(b.step(x.sid).ok, false, 'removing a reader also blocks an existing page');
        assert.equal(b.signsIn(x.sid, url).ok, false);
        assert.equal(b.usable(x.sid).includes('main'), false);
        assert.equal(b.mayAsk(x.sid, 'held-company'), false);
        allowed.add(scott);
      }
    } finally { end(); }
  }
});
