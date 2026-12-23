import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk } from '../src/ask.js';
import { setup, quiet, until } from './helpers.js';

// The Ask box is tasks only, and nothing asked in it is lost: every ask is kept for good (only a
// cancelled one is forgotten), and any answer one got stays on the Asks page and in its search.
function fixture(t, extra = {}) {
  const c = setup();
  t.after(() => c.tasks.stop());
  const ask = createAsk({ ...c, baseUrl: 'https://app.test', log: quiet, pollMs: 5, retryMs: 5, ...extra });
  t.after(() => ask.stop());
  return { ...c, ask };
}
async function ended(c, text, output, opts = {}) {
  const id = c.ask.start(text, opts);
  await until(() => c.adapter.runs.some((r) => r.input === text));
  const run = c.adapter.runs.find((r) => r.input === text);
  c.adapter.status[run.id] = { status: 'completed', output: typeof output === 'function' ? await output(id) : output };
  await until(() => c.ask.get(id).status === 'done');
  return id;
}

test('every ask is kept for good; only cancelled asks are forgotten', async (t) => {
  const c = fixture(t, { keepMs: 100 });
  const old = await ended(c, 'Where can I buy a kite?', 'Try the toy shop.');
  c.db.prepare('UPDATE asks SET started = ? WHERE id = ?').run(Date.now() - 400 * 86400000, old);
  c.db.prepare("INSERT INTO asks (id, text, files, started, status) VALUES ('gone', 'never mind', '[]', ?, 'cancelled')").run(Date.now() - 400 * 86400000);
  await ended(c, 'Another question', 'Another answer');
  assert.ok(c.db.prepare('SELECT 1 FROM asks WHERE id = ?').get(old), 'a year-old ask is still there');
  assert.equal(c.db.prepare("SELECT 1 FROM asks WHERE id = 'gone'").get(), undefined, 'an old cancelled ask is forgotten');
});

test('the intake putting the words into an existing task opens that task, and reopens it if done', async (t) => {
  const c = fixture(t);
  const old = await c.tasks.create({ brand: 'SC', title: 'Banner reprint', brief: 'b', start: false });
  c.db.prepare("UPDATE tasks SET status = 'done' WHERE ref = ?").run(old.ref);
  const id = await ended(c, 'The banner reprint needs the new logo too', async (askId) => {
    await c.tasks.message(old.ref, 'The banner reprint needs the new logo too', { via: 'Ask box' });
    c.tasks.linkAskMessage(askId, old.ref);
    return old.ref;
  });
  const got = c.ask.get(id);
  assert.equal(got.ref, old.ref, 'the ask opens the existing task');
  assert.equal(got.answer, null);
  assert.notEqual(c.db.prepare('SELECT status FROM tasks WHERE ref = ?').get(old.ref).status, 'done', 'the finished task is revived');
});

test('the Asks page history: whole conversations, newest first, searchable, one by any ask in it, a member only their own', async (t) => {
  const c = fixture(t);
  // A conversation from before the Ask box was tasks only: a question, its answer, a reply and its answer.
  const old = c.db.prepare("INSERT INTO asks (id, text, files, started, status, session_id, answer, ended_at) VALUES (?, ?, '[]', ?, 'done', 'old-talk', ?, ?)");
  old.run('first', 'Where can I buy a kite?', Date.now() - 5000, 'Try the toy shop on Market Street.', Date.now() - 4900);
  old.run('reply', 'And the department store?', Date.now() - 4000, 'Yes, on the top floor.', Date.now() - 3900);
  const [first, reply] = ['first', 'reply'];
  const other = await ended(c, 'What time is practice?', 'Thursday evening.');
  const all = c.ask.history();
  assert.equal(all.threads.length, 2);
  assert.deepEqual(all.threads[0].asks.map((a) => a.id), [other], 'newest conversation first');
  assert.deepEqual(all.threads[1].asks.map((a) => a.text), ['Where can I buy a kite?', 'And the department store?'], 'a conversation shows whole');
  assert.equal(all.threads[1].asks[0].answer, 'Try the toy shop on Market Street.');
  const hit = c.ask.history({ q: 'top floor' });
  assert.equal(hit.threads.length, 1, 'an answer word finds its conversation');
  assert.equal(hit.threads[0].asks.length, 2);
  assert.equal(c.ask.history({ q: '100%_' }).threads.length, 0, 'LIKE wildcards are taken literally');
  assert.equal(c.ask.history({ id: reply }).threads[0].asks[0].id, first, 'one conversation by any ask in it');
  const page = c.ask.history({ limit: 1 });
  assert.equal(page.threads.length, 1);
  assert.equal(c.ask.history({ limit: 1, before: page.more }).threads[0].asks[0].id, first, 'older ones page on');

  const mine = await ended(c, 'A member asks', 'Member answer', { userId: 7 });
  assert.deepEqual(c.ask.history({ userId: 7, member: true }).threads.map((x) => x.asks[0].id), [mine]);
  assert.equal(c.ask.history({ userId: 8, member: true }).threads.length, 0, 'another member sees none of it');
});
