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
// Omar owns the company. Priya and Lewis are staff in the same workspace.
async function company(t, { workspaces = true } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db, tasks } = ctx;
  await setOwner(db, 'omar@example.test', PW);
  const add = async (name) => Number(await addPerson(db, { email: `${name}@example.test`, name, role: 'member', password: PW }));
  const [priya, lewis] = [await add('priya'), await add('lewis')];
  const a = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 1').get();
  if (workspaces) {
    T.switchOn(db, 1);
    T.setPeople(db, a.id, [priya, lewis], 1);
  }
  const task = async (lead, mine, brand = a.name) => {
    const { ref } = await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(lead) });
    const { id } = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${id}`, id);
    if (mine) T.setPrivate(db, id, true, lead);
    return { id, sid: `s-${id}` };
  };
  return { db, a, add, priya, lewis, task, b: createPersonBrowsers({ db, sendKey: 'send' }) };
}

test('work opens the browser of whoever asked for it, on a pass the gate checks', async (t) => {
  const { priya, task, b } = await company(t);
  const x = await task(priya, true);
  const end = plantRunKey({ userId: priya, taskId: x.id });
  const r = b.step(x.sid, 'https://shop.example.com/orders');
  assert.equal(r.browser, `p${priya}`);
  const [, ends, sig] = r.pass.split('.');
  assert.equal(sig, crypto.createHmac('sha256', 'send').update(`browser.p${priya}.${ends}`).digest('hex'));
  end();
  assert.equal(b.step(x.sid).ok, false, 'nobody’s run is going');
  assert.equal(signPass('p2', 'send', 1_800_000_000_000).split('.')[1], '1800000060');
  assert.equal(personOfKey('p2'), 2);
  for (const k of ['main', 'p0', 'p-1', 'p2x', 'a2', '', null]) assert.equal(personOfKey(k), null, String(k));
});

test('the look back over a finished turn is nobody’s words, and opens no browser', async (t) => {
  const { db, priya, lewis, task } = await company(t);
  const x = await task(priya, true);
  const back = issueLessonKey(db, { uid: priya, at: x.id }, 1);
  assert.ok(back);
  assert.equal(personOfWork({ taskId: x.id }), null, 'the look back counts as nobody');
  const end = plantRunKey({ userId: lewis, taskId: x.id });
  assert.equal(personOfWork({ taskId: x.id }), lewis, 'and stands in nobody else’s way');
  end();
});
test('what waits in somebody’s browser is asked for in their work alone', async (t) => {
  const { db, priya, lewis, task, b } = await company(t);
  const x = await task(priya, true);
  const end = plantRunKey({ userId: priya, taskId: x.id });
  assert.equal(b.mayAsk(x.sid, `p${priya}-0123456789abcdef`), true);
  assert.equal(b.mayAsk(x.sid, `p${lewis}-0123456789abcdef`), false);
  assert.equal(b.mayAsk(x.sid, '0123456789abcdef'), true, 'the company’s');
  setCompanyPeople(db, [lewis]);
  assert.equal(b.mayAsk(x.sid, '0123456789abcdef'), false);
  end();
  assert.equal(b.mayAsk(x.sid, `p${priya}-0123456789abcdef`), false, 'nobody’s run is going');
  assert.equal(personOfHeld(`p${priya}-0a`), priya);
  assert.equal(personOfHeld('0123456789abcdef'), null);
});

test('two people’s runs at once: neither’s browser, never a guess', async (t) => {
  const { priya, lewis, task, b } = await company(t);
  const x = await task(priya, true);
  const [one, two] = [plantRunKey({ userId: priya, taskId: x.id }), plantRunKey({ userId: lewis, taskId: x.id })];
  assert.equal(b.step(x.sid).ok, false);
  two();
  assert.equal(b.step(x.sid).browser, `p${priya}`);
  one();
});

test('somebody’s own account works the same in work others read, and only for what they ask', async (t) => {
  const { db, priya, lewis, task, b } = await company(t);
  const x = await task(priya, false); // Lewis and the owner can read it
  signedInTo(db, `p${priya}`, 'https://mail.example.com/');
  let end = plantRunKey({ userId: priya, taskId: x.id });
  assert.equal(b.step(x.sid, 'https://mail.example.com/inbox').browser, `p${priya}`);
  assert.equal(b.step(x.sid).browser, `p${priya}`);
  assert.equal(b.signsIn(x.sid, 'https://other.example/', 'person').browser, `p${priya}`);
  assert.deepEqual(b.usable(x.sid), [`p${priya}`, 'main']);
  end();
  // Lewis, in the same task, a moment later: his own, never Priya's, whatever page was open.
  end = plantRunKey({ userId: lewis, taskId: x.id });
  assert.equal(b.step(x.sid).browser, `p${lewis}`);
  assert.equal(b.step(x.sid, 'https://mail.example.com/inbox').browser, `p${lewis}`);
  assert.equal(b.mayAsk(x.sid, `p${priya}-0123456789abcdef`), false);
  end();
});

test('somebody who can no longer open the task has no account used in it', async (t) => {
  const { db, a, priya, lewis, task, b } = await company(t);
  const x = await task(lewis, false);
  signedInTo(db, `p${priya}`, 'https://mail.example.com/');
  const end = plantRunKey({ userId: priya, taskId: x.id });
  assert.equal(b.step(x.sid, 'https://mail.example.com/').browser, `p${priya}`);
  T.saveTeam(db, a.id, { entry: 'closed' }, 1);
  T.setPeople(db, a.id, [lewis], 1);
  assert.equal(b.step(x.sid).ok, false);
  assert.equal(b.workOf(x.sid), null);
  end();
});

test('a site with two accounts: the assistant says which, and it is never guessed', async (t) => {
  const { db, priya, lewis, task, b } = await company(t);
  const x = await task(priya, false);
  const shop = 'https://supplier.com/orders';
  companySignedIn(db, 'https://supplier.com/');
  signedInTo(db, `p${priya}`, 'https://supplier.com/');
  let end = plantRunKey({ userId: priya, taskId: x.id });
  const no = b.step(x.sid, shop);
  assert.equal(no.ok, false);
  assert.equal(no.pass, undefined);
  assert.match(no.why, /two accounts for supplier\.com[^]*do use/);
  assert.equal(b.signsIn(x.sid, shop).ok, false);
  assert.equal(b.use(x.sid, shop, 'company').browser, 'main');
  assert.equal(b.step(x.sid, 'https://portal.supplier.com/x').browser, 'main');
  assert.equal(b.use(x.sid, shop, 'person').browser, `p${priya}`);
  assert.equal(b.step(x.sid, shop).browser, `p${priya}`);
  assert.equal(b.use(x.sid, 'https://elsewhere.example/', 'person').ok, false, 'only one that is connected');
  end();
  // What was chosen for Priya says nothing about Lewis, who has no account of his own there.
  end = plantRunKey({ userId: lewis, taskId: x.id });
  assert.equal(b.step(x.sid, shop).browser, 'main');
  assert.equal(b.use(x.sid, shop, 'person').ok, false);
  end();
  end = plantRunKey({ userId: priya, taskId: x.id });
  assert.equal(b.step(x.sid, shop).browser, `p${priya}`, 'hers is still chosen when she is back');
  end();
  // The company's is used only while every reader's job has it.
  const mine = await task(priya, true);
  end = plantRunKey({ userId: priya, taskId: mine.id });
  b.use(mine.sid, shop, 'company');
  setCompanyPeople(db, [lewis]);
  assert.equal(b.step(mine.sid, shop).browser, `p${priya}`, 'the one left to him');
  assert.match(b.use(mine.sid, shop, 'company').why, /belongs to the company/);
  end();
});

test('a sign-in says whose account it is, and a company one is only for those whose job has it', async (t) => {
  const { db, priya, lewis, task, b } = await company(t);
  const x = await task(priya, true);
  assert.equal(b.signsIn(x.sid, 'https://other.com/', 'person').ok, false, 'nobody’s run is going');
  const end = plantRunKey({ userId: priya, taskId: x.id });
  assert.match(b.signsIn(x.sid, 'https://other.com/').why, /whose account/);
  assert.equal(b.signsIn(x.sid, 'https://other.com/', 'person').browser, `p${priya}`);
  assert.equal(b.signsIn(x.sid, 'https://other.com/', 'company').browser, 'main');
  signedInTo(db, `p${priya}`, 'https://other.com/');
  assert.equal(b.signsIn(x.sid, 'https://other.com/').browser, `p${priya}`, 'signed in again as what it is');
  setCompanyPeople(db, [lewis]);
  assert.match(b.signsIn(x.sid, 'https://new.com/', 'company').why, /belongs to the company/);
  end();
});

test('a company login is used where there is one, by the people an owner chose', async (t) => {
  const { db, priya, lewis, task, b } = await company(t);
  const x = await task(priya, true);
  const end = plantRunKey({ userId: priya, taskId: x.id });
  companySignedIn(db, 'https://supplier.com/');
  assert.equal(b.step(x.sid, 'https://supplier.com/x').browser, 'main');
  assert.equal(b.step(x.sid).browser, 'main', 'a click stays on that page');
  assert.equal(b.signsIn(x.sid, 'https://supplier.com/').browser, 'main');
  assert.equal(b.signsIn(x.sid, 'https://other.com/').unsaid, true, 'a new one: whose it is has to be said');
  setCompanyPeople(db, [lewis]);
  assert.equal(b.step(x.sid).browser, `p${priya}`, 'taken away while he is on it');
  assert.equal(b.step(x.sid, 'https://supplier.com/x').browser, `p${priya}`);
  setCompanyPeople(db, null);
  for (const u of ['https://supplier.com.evil.test/', 'https://notsupplier.com/', 'https://supplier.com@evil.test/', 'javascript:supplier.com', 'supplier.com', ''])
    assert.equal(b.step(x.sid, u).browser, `p${priya}`, u);
  setMeta(db, 'company_browser_people', '{broken');
  assert.deepEqual(companyPeople(db), [], 'a list that can’t be read lets nobody in');
  end();
});

test('a new person never gets what was left by somebody with the same number', async (t) => {
  const { db, lewis, priya, task, b } = await company(t);
  signedInTo(db, `p${lewis}`, 'https://shop.example.com/');
  setCompanyPeople(db, [priya, lewis]);
  const did = [];
  const make = async (k) => did.push(`make ${k}`);
  await b.ready(`p${lewis}`, make, null);
  const k = b.leaves(lewis);
  assert.deepEqual(companyPeople(db), [priya]);
  assert.deepEqual(sitesOf(db, k), []);
  await b.gone(k, async () => { throw new Error('busy'); }).catch(() => {});
  const x = await task(lewis, true);
  const end = plantRunKey({ userId: lewis, taskId: x.id });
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
  const { db, lewis } = await company(t); // it has been on here
  assert.equal(personLeaves(db, lewis), `p${lewis}`);
  const again = createPersonBrowsers({ db, sendKey: 'send' });
  assert.deepEqual(again.waitingToGo(), [`p${lewis}`]);
  const did = [];
  await again.ready(`p${lewis}`, async () => did.push('make'), async () => did.push('wipe'));
  assert.deepEqual(did, ['wipe', 'make']);
  const never = setup();
  t.after(() => never.tasks.stop());
  assert.equal(personLeaves(never.db, 5), null, 'nothing to do where it was never on');
});

test('with workspaces off, one person’s words never open another’s browser', async (t) => {
  const { priya, task, b } = await company(t, { workspaces: false });
  const x = await task(priya, false);
  const end = plantRunKey({ userId: priya, taskId: x.id });
  for (const r of [b.step(x.sid, 'https://shop.example/'), b.signsIn(x.sid, 'https://shop.example/')]) {
    assert.equal(r.ok, false);
    assert.match(r.why, /needs workspace access switched on/);
    assert.equal(r.pass, undefined);
  }
  assert.equal(b.mayAsk(x.sid, `p${priya}-abc`), false);
  assert.deepEqual(b.usable(x.sid), []);
  end();
});

test('the sites a piece of work may use: the person’s own, and the company’s if theirs to use', async (t) => {
  const { db, priya, lewis, task } = await company(t);
  const b = createPersonBrowsers({ db, sendKey: 'send', mayCompany: (id) => id === lewis });
  const [mine, shared] = [await task(priya, true), await task(lewis, false)];
  const ends = [plantRunKey({ userId: priya, taskId: mine.id }), plantRunKey({ userId: lewis, taskId: shared.id })];
  assert.deepEqual(b.usable(mine.sid), [`p${priya}`]);
  assert.deepEqual(b.usable(shared.sid), [`p${lewis}`], 'a reader lacks access to the company login');
  assert.deepEqual(b.usable('nobody'), []);
  // A company site, for somebody it isn't open to, is opened in their own browser instead.
  companySignedIn(db, 'https://portal.example/');
  assert.equal(b.step(mine.sid, 'https://portal.example/').browser, `p${priya}`);
  assert.equal(b.step(shared.sid, 'https://portal.example/').browser, `p${lewis}`);
  ends.forEach((e) => e());
});


test('company logins require the existing workspace grant and every reader to be allowed', async (t) => {
  const { db, a, add, priya, lewis, task } = await company(t);
  const ann = await add('ann');
  const other = db.prepare('SELECT id, name FROM brands WHERE id != ? LIMIT 1').get(a.id);
  T.setPeople(db, other.id, [lewis, ann], 1);
  const agent = mainAgent(db);
  sawConnections(db, agent.id, ['web-browser']);
  setConnection(db, agent.id, 'web-browser', { used_by: 'teams', teams: [a.id] }, 1);
  const allowed = new Set([1, priya, lewis, ann]);
  const b = createPersonBrowsers({ db, sendKey: 'send', mayCompany: (uid) => allowed.has(uid),
    mayCompanyHere: (session) => mayUse(db, agent, session, 'web-browser').ok });
  const url = 'https://portal.example/';
  companySignedIn(db, url);
  const good = await task(lewis, false);
  const wrongPlace = await task(lewis, false, other.name);
  for (const [x, ok] of [[good, true], [wrongPlace, false]]) {
    const end = plantRunKey({ userId: lewis, taskId: x.id });
    try {
      assert.equal(b.step(x.sid, url).browser === 'main', ok);
      assert.equal(b.signsIn(x.sid, url).browser === 'main', ok);
      assert.equal(b.usable(x.sid).includes('main'), ok);
      assert.equal(b.mayAsk(x.sid, 'held-company'), ok);
      if (ok) {
        allowed.delete(priya);
        assert.notEqual(b.step(x.sid).browser, 'main', 'removing a reader also blocks an existing page');
        assert.equal(b.signsIn(x.sid, url).ok, false);
        assert.equal(b.usable(x.sid).includes('main'), false);
        assert.equal(b.mayAsk(x.sid, 'held-company'), false);
        allowed.add(priya);
      }
    } finally { end(); }
  }
});
