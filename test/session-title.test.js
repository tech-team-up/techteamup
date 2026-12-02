import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newSession } from '../src/tasks.js';
import { setup } from './helpers.js';
import { getTask } from '../src/db.js';

// A task_create whose session request timed out may still have made the session in Hermes; the next
// try then hears "already in use" for that title. It must still file the task, under a numbered title.
test('a session title already in use gets a number instead of failing the task for ever', async () => {
  const taken = new Set(['New task: Harbour Coffee feedback 19: notes by voice']);
  const made = [];
  const adapter = {
    async createSession(title) {
      if (taken.has(title)) throw new Error(`Hermes POST /api/sessions -> 400: Title '${title}' is already in use by session api_1`);
      taken.add(title);
      made.push(title);
      return `api_${made.length}`;
    },
  };
  assert.equal(await newSession(adapter, 'New task: Harbour Coffee feedback 19: notes by voice'), 'api_1');
  assert.deepEqual(made, ['New task: Harbour Coffee feedback 19: notes by voice (2)']);
  assert.equal(await newSession(adapter, 'New task: Harbour Coffee feedback 19: notes by voice'), 'api_2');
  assert.equal(made[1], 'New task: Harbour Coffee feedback 19: notes by voice (3)');
  // long titles keep within Hermes' 100 characters with the number on the end
  const long = `New task: ${'x'.repeat(120)}`;
  taken.add(long.slice(0, 99) + '…');
  const id = await newSession(adapter, long);
  assert.equal(made.at(-1).length, 100);
  assert.match(made.at(-1), / \(2\)$/);
  assert.ok(id);
  // any other failure is not retried
  await assert.rejects(newSession({ async createSession() { throw new Error('The operation was aborted due to timeout'); } }, 'New task: y'), /timeout/);
});

test('task_create files the task when its first-choice session title is taken', async (t) => {
  const s = setup();
  t.after(() => s.tasks.stop());
  const orig = s.adapter.createSession.bind(s.adapter);
  s.adapter.createSession = async (title, opts) => {
    if (/^SYS-\d+ Shopping tracker feedback LL-1: TEST$/.test(title)) throw new Error(`Title '${title}' is already in use by session api_9`);
    return orig(title, opts);
  };
  const r = await s.tasks.create({ brand: 'Systems', title: 'Shopping tracker feedback LL-1: TEST', brief: 'b', start: false });
  assert.match(r.ref, /^SYS-\d+$/);
  assert.deepEqual(s.adapter.sessions.map((x) => x.title), [`${r.ref} Shopping tracker feedback LL-1: TEST (2)`]);
  // made under the id the task was saved with
  assert.equal(s.adapter.sessions[0].id, getTask(s.db, r.ref).session_id);
});
