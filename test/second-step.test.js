import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { base32, codeAt, createSecondStep } from '../src/secondstep.js';
import { createSecretBox } from '../src/secretbox.js';

function rig() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2); CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER); INSERT INTO sessions VALUES ('one',1),('two',1),('hers',2)");
  const t = { at: 1_800_000_000_000 };
  const s = createSecondStep({ db, box: createSecretBox(Buffer.alloc(32, 7)), now: () => t.at });
  const secrets = {};
  const unbase = (x) => Buffer.from([...x].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('').match(/.{8}/g).map((b) => parseInt(b, 2)));
  const setUp = (id, session) => { secrets[id] = unbase(s.start(id, 'a@b.example').secret); return s.confirm(id, session, code(id)); };
  const code = (id) => codeAt(secrets[id], Math.floor(t.at / 30_000));
  return { db, s, t, code, setUp };
}
const st = (n) => (e) => e.status === n;

test('codes match the published standard', () => {
  const k = Buffer.from('12345678901234567890');
  assert.equal(codeAt(k, 1), '287082');
  assert.equal(codeAt(k, 37037036), '081804');
  assert.equal(base32(Buffer.from('foobar')), 'MZXW6YTBOI');
});
test('asked once on each device, and only for that person', () => {
  const { s, t, code, setUp } = rig();
  assert.equal(s.passed(1, 'one'), false);
  assert.equal(setUp(1, 'one').length, 8);
  assert.equal(s.passed(1, 'one'), true);
  assert.equal(s.passed(1, 'two'), false);
  assert.equal(s.passed(2, 'one'), false);
  t.at += 60_000;
  s.pass(1, 'two', code(1));
  assert.equal(s.passed(1, 'two'), true);
});
test('a code works once, and guessing is stopped', () => {
  const { s, code, setUp } = rig();
  setUp(1, 'one');
  assert.throws(() => s.pass(1, 'two', code(1)), st(401), 'the code used to set it up');
  for (let i = 0; i < 4; i++) assert.throws(() => s.pass(1, 'two', '12345'), st(401));
  assert.throws(() => s.pass(1, 'two', code(1)), st(429));
});
test('a spare code works once', () => {
  const { s, db, setUp } = rig();
  const [spare] = setUp(1, 'one');
  s.pass(1, 'two', spare.toLowerCase());
  assert.throws(() => s.pass(1, 'two', spare), st(401));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM second_step_spares').all()).includes(spare));
});
test('a password reset by email gets nobody past it', () => {
  const { s, db, t, code, setUp } = rig();
  setUp(1, 'one');
  s.passwordFromOthers(1);
  db.exec("DELETE FROM sessions WHERE user_id = 1; INSERT INTO sessions VALUES ('intruder',1)");
  assert.equal(s.passed(1, 'intruder'), false);
  assert.throws(() => s.start(1, 'a@b.example'), st(409));
  assert.throws(() => s.clear(1, 1), st(403));
  t.at += 60_000;
  s.pass(1, 'intruder', code(1)); // the real person, with their phone
});
test('a lost phone still signed in can’t set it up again', () => {
  const { s, db, setUp } = rig();
  setUp(1, 'one');
  s.clear(1, 2);
  assert.deepEqual(db.prepare('SELECT token_hash FROM sessions').all(), [{ token_hash: 'hers' }], 'signed out everywhere, nobody else');
  assert.equal(s.passed(1, 'one'), false);
});
test('nor can it be used to set the step up first', () => {
  const { s } = rig();
  s.passwordFromOthers(2);
  assert.throws(() => s.start(2, 'x@y.example'), st(403));
  assert.throws(() => s.confirm(2, 'hers', '000000'), st(403));
  assert.throws(() => s.allow(2, 2), st(403));
  const code = s.allow(2, 1);
  assert.throws(() => s.start(2, 'x@y.example'), st(403), 'not without the code');
  assert.throws(() => s.unblock(2, 'AAAA-AAAA'), st(401));
  s.unblock(2, code);
  assert.throws(() => s.unblock(2, code), st(401), 'once');
  assert.ok(s.start(2, 'x@y.example').secret);
});
test('My settings offers it only while it is theirs to finish', () => {
  const { s, t, setUp } = rig();
  assert.equal(s.unfinished(2), false, 'nothing asked of them');
  s.passwordFromOthers(2);
  assert.equal(s.unfinished(2), false, 'no code to use yet');
  s.allow(2, 1);
  assert.equal(s.unfinished(2), true);
  t.at += 25 * 3600_000;
  assert.equal(s.unfinished(2), false, 'the code has run out');
  s.unblock(2, s.allow(2, 1));
  s.start(2, 'x@y.example');
  assert.equal(s.unfinished(2), true, 'left half way');
  setUp(1, 'one');
  assert.equal(s.unfinished(1), false, 'done');
});
test('a set-up begun before the reset can’t be finished after it', () => {
  const { s } = rig();
  s.start(2, 'x@y.example');
  s.passwordFromOthers(2);
  assert.throws(() => s.confirm(2, 'hers', '000000'), st(403));
});

test('the server command lets a sole owner start again, and touches nobody else', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { openDb } = await import('../src/db.js');
  const { addPerson, setOwner } = await import('../src/auth.js');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-step-')), 'x.db');
  const db = openDb(file);
  await setOwner(db, 'owner@example.test', 'a long enough password');
  const other = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: 'a long enough password' });
  for (const id of [1, other]) {
    db.prepare("INSERT INTO second_steps (user_id, secret, confirmed_at) VALUES (?, 'x', 1)").run(id);
    db.prepare('INSERT INTO second_step_blocks VALUES (?, 1)').run(id);
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, 1, 2)').run(`s${id}`, id);
  }
  const script = new URL('../scripts/second-step-reset.js', import.meta.url).pathname;
  const run = (email, dbPath = file) => spawnSync(process.execPath, [script, '--email', email], { env: { ...process.env, DB_PATH: dbPath }, encoding: 'utf8' });
  assert.equal(run('nobody@example.test').status, 1);
  assert.equal(run('owner@example.test', `${file}.typo`).status, 1);
  assert.equal(fs.existsSync(`${file}.typo`), false);
  assert.equal(run('Owner@example.test').status, 0);
  assert.deepEqual(db.prepare('SELECT user_id FROM second_steps').all(), [{ user_id: other }]);
  assert.deepEqual(db.prepare('SELECT user_id FROM second_step_blocks ORDER BY user_id').all(), [{ user_id: 1 }, { user_id: other }], 'the code it printed is needed too');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM second_step_codes').get().n, 1);
  assert.deepEqual(db.prepare('SELECT user_id FROM sessions').all(), [{ user_id: other }], 'signed out everywhere');
  db.close();
});
