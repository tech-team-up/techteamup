import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VOICE_PENDING } from '../src/files.js';
import { setup, until } from './helpers.js';

// An answer with a voice note is saved the moment it is sent, before Whisper types it up.
// The answer carries the "still being typed up" line; the words take its place when they come.
const QS = [{ question: 'Send the email to Workers Direct?', options: ['Send it', 'Change something'] }, { question: 'Send the email to Host Staffing?', options: ['Send it', 'Change something'] }];
const note = (id) => ({ text: `[Attached files]\n- voice-note-075520.webm (audio/webm, 270 KB, 0:48): https://app.test/files/${id} (GET with your TechTeamUp MCP Bearer token)\n  ${VOICE_PENDING} Listen to it at the link above, or ask the owner.`, images: [] });
const line = (id, said) => `- voice-note-075520.webm (audio/webm, 270 KB, 0:48): https://app.test/files/${id} (GET with your TechTeamUp MCP Bearer token)\n  ${said}`;
const WORDS = line('abc123', 'Voice note, typed up by TechTeamUp\'s own Whisper (take it as the owner\'s words): "Outreach should start a conversation."');
const answers = (db) => db.prepare('SELECT n, answer FROM questions ORDER BY n').all();
const sessionText = (adapter) => adapter.runs.map((r) => (typeof r.input === 'string' ? r.input : r.input[0].content[0].text)).join('\n----\n');

async function asked() {
  const env = setup();
  await env.tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Agency emails', brief: 'b', start: false });
  env.tasks.update('SC-1', { status: 'needs_you', needs: 'Two agency emails', questions: QS });
  return env;
}

test('voice answer: saved at once on an open set, its words filled in when typed up, nothing sent to the session yet', async (t) => {
  const { db, tasks, adapter } = await asked();
  t.after(() => tasks.stop());
  const r = await tasks.message('SC-1', '', { files: note('abc123'), q: 1 });
  assert.equal(r.answered, true);
  assert.match(answers(db)[0].answer, /still being typed up/);
  assert.equal(await tasks.voiceTyped('abc123', WORDS), 1);
  assert.match(answers(db)[0].answer, /files\/abc123 \(GET with your TechTeamUp MCP Bearer token\)\n {2}Voice note, typed up .*"Outreach should start a conversation\."$/);
  assert.doesNotMatch(answers(db)[0].answer, /still being typed up/);
  assert.equal(adapter.runs.length, 0, 'the set is still open: nothing goes to the session');
  assert.equal(await tasks.voiceTyped('abc123', WORDS), 0, 'a second call changes nothing');
  // Still pending (a retry that failed again): nothing changes.
  assert.equal(await tasks.voiceTyped('abc123', line('abc123', `${VOICE_PENDING} Listen`)), 0);
});

test('voice answer: the set finished while it was typed up, so the words follow in one message of their own', async (t) => {
  const { db, tasks, adapter } = await asked();
  t.after(() => tasks.stop());
  await tasks.message('SC-1', '', { files: note('abc123'), q: 1 });
  await tasks.message('SC-1', 'Send it', { q: 2 });
  await until(() => adapter.runs.length === 1, 3000);
  assert.match(sessionText(adapter), /Answers to: Two agency emails[\s\S]*still being typed up/);
  adapter.runs.forEach((x) => (adapter.status[x.id] = { status: 'completed' }));
  assert.equal(await tasks.voiceTyped('abc123', WORDS), 1);
  await until(() => sessionText(adapter).includes('Outreach should start a conversation') || db.prepare('SELECT COUNT(*) n FROM queued').get().n > 0, 5000);
  const all = sessionText(adapter) + db.prepare('SELECT text FROM queued').all().map((q) => q.text).join('\n');
  assert.match(all, /\[TechTeamUp\] Your question 1 of "Two agency emails" \(Send the email to Workers Direct\?\) was answered with a voice note .*It is:\n- voice-note-075520\.webm [^\n]*\n {2}Voice note, typed up .*Outreach should start a conversation/s);
  assert.equal(await tasks.voiceTyped('abc123', WORDS), 0, 'sent once');
});

test('voice answer: typed up while the app was stopping, the start-up sweep fills it in', async (t) => {
  const { db, tasks } = await asked();
  t.after(() => tasks.stop());
  await tasks.message('SC-1', '', { files: note('abc123'), q: 1 });
  await tasks.message('SC-1', '', { files: note('pend99'), q: 2 }).catch(() => {});
  const rows = { abc123: { transcript_status: 'done' }, pend99: { transcript_status: 'pending' } };
  const n = await tasks.voiceSweep((id) => rows[id], (id) => (id === 'abc123' ? WORDS : line(id, `${VOICE_PENDING} Listen`)));
  assert.equal(n, 1);
  assert.match(answers(db)[0].answer, /Outreach should start a conversation/);
});
