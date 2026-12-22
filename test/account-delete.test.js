import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth, setOwner, addPerson } from '../src/auth.js';
import { accountOwnerId, deleteBlockOf, FORMER_NAME, listPeople, savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// Delete my account (the app stores require it in the app; Apple 5.1.1(v), Google Play): the person's
// password again; the account's owner (and the only admin) can't; their own rows go, the person row is
// anonymised so tasks and messages keep their history; they are signed out to a public page and the old
// login no longer works.

const PW = 'correct horse battery staple';

async function app(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const a = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'mcp-test', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = (email, password = PW) => fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password, next: '/' }) });
  const signIn = async (email) => (await login(email)).headers.get('set-cookie').split(';')[0];
  const del = (cookie, password) => fetch(`${base}/settings/delete-account`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, Cookie: cookie }, body: new URLSearchParams({ password }) });
  return { ...ctx, base, login, signIn, del };
}

const count = (db, sql, ...a) => db.prepare(sql).get(...a).n;

test('My settings links to Delete my account', async (t) => {
  const { base, db, signIn } = await app(t);
  await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const html = await (await fetch(`${base}/settings`, { headers: { Cookie: await signIn('sam@example.test') } })).text();
  assert.match(html, /<a class="btn danger" href="\/settings\/delete-account">Delete my account<\/a>/);
});

test("the account's owner can't delete their account and is told what to do; nothing changes", async (t) => {
  const { base, db, signIn, del } = await app(t);
  const cookie = await signIn('owner@example.test');
  const page = await (await fetch(`${base}/settings/delete-account`, { headers: { Cookie: cookie } })).text();
  assert.match(page, /You own this TechTeamUp, so your account can&#39;t be deleted on its own|You own this TechTeamUp, so your account can't be deleted on its own/);
  assert.doesNotMatch(page, /name="password"/, 'no password box when it cannot be done');
  const r = await del(cookie, PW);
  assert.equal(r.status, 409);
  assert.equal(count(db, "SELECT COUNT(*) n FROM users WHERE email = 'owner@example.test' AND deleted_at IS NULL"), 1);
  assert.equal(count(db, 'SELECT COUNT(*) n FROM sessions'), 1, 'still signed in');
});

test('the only admin is told to make someone else an admin first', async () => {
  const { db } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const id = await addPerson(db, { email: 'ada@example.test', name: 'Ada', role: 'admin', password: PW });
  assert.equal(deleteBlockOf(db, id), '', 'another admin (the owner) exists');
  // The owner stops being an admin some other way (not possible in the app): Ada is the only admin.
  db.prepare("UPDATE users SET role = 'member' WHERE id = ?").run(accountOwnerId(db));
  db.prepare('UPDATE accounts SET owner_user_id = NULL').run();
  assert.match(deleteBlockOf(db, id), /only admin. Make someone else an admin in Admin settings, People/);
});

test('wrong password refused; right password deletes the person: own rows gone, history kept, signed out, old login dead', async (t) => {
  const { base, db, tasks, signIn, login, del } = await app(t);
  const sam = await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW });
  const cookie = await signIn('sam@example.test');
  // Sam's own things: a phone, a browser, settings, access, watching, quiet-hours state.
  db.prepare("INSERT INTO native_devices (platform, token, push_key, user_id, created_at, last_seen_at) VALUES ('ios', 'apns-token-0123456789abcdef', 'k', ?, 1, 1)").run(sam);
  db.prepare("INSERT INTO push_subs (endpoint, sub, created_at, user_id) VALUES ('https://fcm.googleapis.com/fcm/send/sam', '{}', 1, ?)").run(sam);
  db.prepare("INSERT INTO push_shown (endpoint, tag, shown_at) VALUES ('https://fcm.googleapis.com/fcm/send/sam', 'SC-1', 1)").run();
  db.prepare("INSERT INTO user_prefs (user_id, prefs, updated_at) VALUES (?, '{}', 1)").run(sam);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, '[]')").run(`quiet_held:${sam}`);
  savePerson(db, sam, { access: { workspace: ['1'] } });
  // Sam's work: a finished task they owned and wrote on, and an open one they owned.
  await tasks.create({ brand: 'SC', title: 'Finished job', brief: 'Done earlier' });
  await tasks.create({ brand: 'SC', title: 'Open job', brief: 'Still going' });
  const done = db.prepare("SELECT id FROM tasks WHERE title = 'Finished job'").get();
  const open = db.prepare("SELECT id FROM tasks WHERE title = 'Open job'").get();
  db.prepare("UPDATE tasks SET owner_id = ?, status = 'done' WHERE id = ?").run(sam, done.id);
  db.prepare('UPDATE tasks SET owner_id = ? WHERE id = ?').run(sam, open.id);
  db.prepare("INSERT INTO task_messages (task_id, user_id, author, text, created_at) VALUES (?, ?, 'Sam', 'All sorted', 1)").run(done.id, sam);
  db.prepare('INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)').run(open.id, sam);

  const wrong = await del(cookie, 'not my password at all');
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /That password isn&#39;t right|That password isn't right/);
  assert.equal(count(db, 'SELECT COUNT(*) n FROM users WHERE id = ? AND deleted_at IS NULL', sam), 1, 'a wrong password changes nothing');

  const ok = await del(cookie, PW);
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/account-deleted');
  assert.match(ok.headers.get('set-cookie') || '', /Max-Age=0/, 'signed out on this device');
  const gone = await fetch(`${base}/account-deleted`);
  assert.equal(gone.status, 200, 'a public page');
  assert.match(await gone.text(), /Your account has been deleted/);

  // Their own rows are gone.
  for (const [table, col] of [['sessions', 'user_id'], ['password_links', 'user_id'], ['push_subs', 'user_id'], ['native_devices', 'user_id'], ['user_prefs', 'user_id'], ['access', 'user_id'], ['user_agents', 'user_id'], ['task_watchers', 'user_id']]) {
    assert.equal(count(db, `SELECT COUNT(*) n FROM ${table} WHERE ${col} = ?`, sam), 0, `${table} cleared`);
  }
  assert.equal(count(db, "SELECT COUNT(*) n FROM push_shown WHERE endpoint = 'https://fcm.googleapis.com/fcm/send/sam'"), 0);
  assert.equal(count(db, 'SELECT COUNT(*) n FROM meta WHERE key = ?', `quiet_held:${sam}`), 0);
  // The person row stays, with nothing personal left.
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(sam);
  assert.equal(u.email, `deleted-${sam}@deleted.invalid`);
  assert.equal(u.name, FORMER_NAME);
  assert.ok(u.deleted_at);
  assert.ok(!listPeople(db).some((p) => p.id === sam), 'not in the people list');
  // History kept: the finished task still points at the (anonymous) person, and so does their message.
  assert.equal(db.prepare('SELECT owner_id FROM tasks WHERE id = ?').get(done.id).owner_id, sam);
  assert.deepEqual({ ...db.prepare('SELECT user_id, author, text FROM task_messages WHERE task_id = ?').get(done.id) }, { user_id: sam, author: FORMER_NAME, text: 'All sorted' });
  // Open work goes to the account's owner.
  assert.equal(db.prepare('SELECT owner_id FROM tasks WHERE id = ?').get(open.id).owner_id, null);

  // The old login no longer works, and the old cookie is no session.
  assert.equal((await login('sam@example.test')).status, 401);
  assert.equal((await login(`deleted-${sam}@deleted.invalid`, PW)).status, 401);
  const after = await fetch(`${base}/settings`, { redirect: 'manual', headers: { Cookie: cookie } });
  assert.equal(after.status, 303);
});

test('signed out, Delete my account is not there to use', async (t) => {
  const { base } = await app(t);
  const r = await fetch(`${base}/settings/delete-account`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: 'password=x' });
  assert.equal(r.status, 401);
});
