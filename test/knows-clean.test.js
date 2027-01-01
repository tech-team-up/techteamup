import test from 'node:test';
import assert from 'node:assert/strict';
import { chatsBefore } from '../src/db.js';
import * as K from '../src/knows.js';
import { startKnows } from '../src/knowsrun.js';
import { createAgentPool } from '../src/agents/pool.js';
import { ensureTag } from '../src/db.js';
import { insertPerson } from '../src/people.js';
import * as T from '../src/teams.js';
import { quiet, setup, until } from './helpers.js';

// Before people's limits were switched on the agent was told everything. Its next turn on that work starts in a clean
// chat; the page still shows what was said, and removing something takes the earlier chat as well.
test('work from before it was switched on goes on in a clean chat, once, and nothing of the page is lost', async (t) => {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  const alex = Number(insertPerson(db, { email: 'a@x.test', name: 'Alex', role: 'admin', passHash: 'x' }).id ?? 1);
  db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(alex);
  T.startTeams(db, 'one', (n) => ensureTag(db, n, 'brand').brand_id, alex); T.setStanding(db, alex, 'owner', alex);
  const k = startKnows({ db, tasks, adapter, complete: async (s) => (/word OK/.test(s) ? 'OK' : JSON.stringify({ facts: [], asks: [], clean: 'Go on' })), log: quiet });
  const brand = db.prepare('SELECT name FROM brands ORDER BY id LIMIT 1').get().name;
  const { ref } = await tasks.create({ brand, title: 'Old work', brief: 'b', start: false });
  const row = () => db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
  await until(() => row().session_id && !row().session_pending);
  const old = row().session_id; const user = db.prepare('SELECT * FROM users WHERE id = ?').get(alex);
  await k.setOn(alex, true);
  const starts = []; const real = adapter.startRun.bind(adapter); adapter.startRun = (o) => { starts.push(o); return real(o); };
  await tasks.message(ref, 'Go on', { user }); await until(() => starts.length === 1);
  assert.notEqual(starts[0].sessionId, old); assert.match(JSON.stringify(starts[0].input), /starts fresh/); assert.deepEqual(chatsBefore(db, starts[0].sessionId), [old]);
  assert.equal(db.prepare('SELECT 1 FROM info_uncut WHERE session_id = ?').get(starts[0].sessionId), undefined); // so once only
  const main = { id: 'hermes', name: 'x', capabilities: new Set(), messages: async (id) => [{ role: 'user', content: id, timestamp: id === old ? 1 : 2 }] };
  for (const m of ['createSession', 'startRun', 'getRun', 'streamRun', 'stopRun', 'recentMessages', 'lastMessage']) main[m] = async () => null;
  const pool = createAgentPool({ db, main, mainId: 1, log: quiet });
  assert.deepEqual((await pool.messages(starts[0].sessionId)).map((m) => m.content), [old, starts[0].sessionId]);
  const gone = []; adapter.deleteSession = async (id) => { gone.push(id); };
  db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, task_id, created_at) VALUES ('f', 'upload', '/nowhere', 'a.txt', 'x', 'doc', 1, 'ok', ?, ?, 1)").run(alex, row().id);
  const k2 = startKnows({ db, tasks, adapter, files: { row: (x) => db.prepare('SELECT * FROM files WHERE id = ?').get(x), remove() {} }, complete: async () => 'OK', log: quiet });
  await k2.removeFile({ id: 'f', by: alex });
  assert.ok(gone.includes(old) && gone.includes(starts[0].sessionId)); assert.deepEqual(chatsBefore(db, row().session_id), []); void K;
});

test('somebody removing what they said changes their own work, never a colleague’s, and owners hear there may be more', async (t) => {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name}@x.test`, name, role, passHash: 'x' }); return Number(p.id ?? p); };
  const alex = add('Alex', 'admin'); db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(alex); const [sam, bea] = [add('Sam'), add('Bea')];
  let team; T.startTeams(db, 'one', (n) => (team = ensureTag(db, n, 'brand').brand_id), alex); T.setStanding(db, alex, 'owner', alex);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  const task = (ref, owner, brief) => Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES (?, ?, 'Rota', ?, 'done', ?, ?, 1, 1)").run(ref, team, brief, `s-${ref}`, owner).lastInsertRowid);
  const SAID = 'Ellis is waiting for a hospital appointment'; const [one, two, three] = [task('R-1', sam, `${SAID}. Plan the week.`), task('R-2', bea, `${SAID}. Order the boxes.`), task('R-3', sam, `As before, ${SAID}. Count stock.`)];
  const complete = async (_s, user) => JSON.stringify({ cells: [...user.matchAll(/#(\d+) ([^#]*)/g)].filter((m) => m[2].includes(SAID) && !m[2].startsWith('To remove')).map((m) => ({ n: Number(m[1]), cut: [SAID] })), facts: [] });
  const k = startKnows({ db, tasks, adapter, complete, log: quiet }); const brief = (id) => db.prepare('SELECT brief FROM tasks WHERE id = ?').get(id).brief;
  const r = await k.removeSaid({ taskId: one, words: SAID, by: sam });
  assert.equal(r.done, true); assert.equal(brief(one), '[removed]. Plan the week.'); assert.equal(brief(three), 'As before, [removed]. Count stock.'); assert.match(brief(two), /hospital/, 'Bea’s own task is hers');
  assert.match(K.toldTo(db, alex)[0].text, /tasks they don’t lead/); assert.doesNotMatch(K.toldTo(db, alex)[0].text, /Ellis|hospital/);
  await k.removeSaid({ taskId: two, words: SAID, by: alex }); assert.equal(brief(two), '[removed]. Order the boxes.', 'an owner takes it out everywhere');
});

test('what not everybody on a task may have closes it while only its writer is in it, and isn’t sent once others are', async (t) => {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  const add = (name, role = 'member') => { const p = insertPerson(db, { email: `${name}@x.test`, name, role, passHash: 'x' }); return Number(p.id ?? p); };
  const alex = add('Alex', 'admin'); db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(alex); const [sam, bea] = [add('Sam'), add('Bea')];
  let team; T.startTeams(db, 'one', (n) => (team = ensureTag(db, n, 'brand').brand_id), alex); T.setStanding(db, alex, 'owner', alex); T.setPeople(db, team, [sam, bea], alex);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  K.addKind(db, { name: 'Supplier bills', details: ['amount'] }); K.suggest(db, bea, [{ kind: 'Supplier bills', level: 'all' }]); K.confirm(db, alex, bea, K.stamp(K.rowsOf(db, bea, 'suggested')));
  const SAY = 'Pay Corvane the 12300 on Friday'; const complete = async (_s, u) => JSON.stringify({ facts: u.includes(SAY) ? [{ text: SAY, kind: 'Supplier bills', details: ['amount'] }] : [], asks: [], clean: SAY, bare: SAY, slots: [] });
  const sent = []; tasks.message = async (ref, text) => { sent.push(text); return { ref }; };
  startKnows({ db, tasks, adapter, complete, log: quiet });
  const mk = (ref, owner) => Number(db.prepare("INSERT INTO tasks (ref, brand_id, title, brief, status, session_id, owner_id, created_at, updated_at) VALUES (?, ?, 'x', 'x', 'done', ?, ?, 1, 1)").run(ref, team, `s-${ref}`, owner).lastInsertRowid);
  const a = mk('M-1', bea); const who = db.prepare('SELECT * FROM users WHERE id = ?').get(bea); assert.ok(K.readersOfTask(db, a).includes(sam));
  await tasks.message('M-1', SAY, { user: who }); assert.deepEqual(sent, [SAY]); assert.ok(!K.readersOfTask(db, a).includes(sam), 'closed to Sam before it went'); assert.ok(K.readersOfTask(db, a).includes(bea));
  const b = mk('M-2', bea); db.prepare("INSERT INTO task_watchers (task_id, user_id, created_at) VALUES (?, ?, 1)").run(b, sam);
  await assert.rejects(tasks.message('M-2', SAY, { user: who }), /hasn’t been sent/); assert.equal(sent.length, 1); assert.ok(K.readersOfTask(db, b).includes(sam));
});
test('removing a file starts the agent’s chat on its task again, and a failure to forget is said', async (t) => {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  const p = insertPerson(db, { email: 'a@x.test', name: 'Alex', role: 'admin', passHash: 'x' }); const alex = Number(p.id ?? p); db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(alex);
  T.startTeams(db, 'one', (n) => ensureTag(db, n, 'brand').brand_id, alex); T.setStanding(db, alex, 'owner', alex);
  const fresh = []; tasks.freshChat = async (id) => { fresh.push(id); return 'old-chat'; }; let fails = false;
  const ad = { ...adapter, deleteSession: async () => { if (fails) throw new Error('away'); } };
  for (const id of ['sick', 'well', 'well2']) db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, uploaded_by, task_id, created_at) VALUES (?, 'upload', '/x', 'n.pdf', 'x', 'pdf', 1, 'ok', ?, 7, 1)").run(id, alex);
  K.addKind(db, { name: 'Health details', never: true }); K.setFile(db, 'sick', [{ kind: 'Health details', details: [] }]); K.setFile(db, 'well', []); K.setFile(db, 'well2', []);
  const gone = []; const k = startKnows({ db, tasks, adapter: ad, files: { row: (x) => db.prepare('SELECT * FROM files WHERE id = ?').get(x), remove: (x) => gone.push(x) }, complete: async () => 'OK', log: quiet });
  await k.removeFile({ id: 'sick', by: alex }); assert.deepEqual(fresh, [7]);
  await k.removeFile({ id: 'well', by: alex }); assert.deepEqual(fresh, [7, 7]);
  fails = true; await assert.rejects(k.removeFile({ id: 'well2', by: alex }), /may still hold some/); assert.deepEqual(gone, ['sick', 'well', 'well2']);
});
