import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VOICE_PENDING } from '../src/files.js';
import { setup, until } from './helpers.js';

// A voice note answer can still be waiting on Whisper while the owner types
// "See voice note" for the same question; refusing the note's answer as stale when it comes in
// would mean the note never reaches the session. An answer with the owner's words or files for a
// question answered meanwhile is added to that question; a tapped option is still refused.
const QS = [{ question: 'Approve this structure and start the build?', options: ['Approve', 'Change something'] }, { question: 'Header button wording?', options: ['Free audit', 'Get a quote'] }];
const voice = (id, said = 'Voice note, typed up by TechTeamUp\'s own Whisper (take it as the owner\'s words): "Offer general SEO too."') => ({ text: `[Attached files]\n- voice-note-085421.webm (audio/webm, 600 KB, 1:34): https://app.test/files/${id} (GET with your TechTeamUp MCP Bearer token)\n  ${said}`, images: [] });
const answer = (db, n) => db.prepare('SELECT answer FROM questions WHERE n = ? ORDER BY id DESC LIMIT 1').get(n).answer;
const toSession = (env) => [...env.adapter.runs.map((r) => (typeof r.input === 'string' ? r.input : r.input[0].content[0].text)), ...env.db.prepare('SELECT text FROM queued').all().map((q) => q.text)].join('\n----\n');

async function asked() {
  const env = setup();
  await env.tasks.create({ brand: 'SC', tags: ['SEO'], title: 'Site build', brief: 'b', start: false });
  env.tasks.update('SC-1', { status: 'needs_you', needs: 'Two decisions', questions: QS });
  return env;
}

test('late answer: a voice note for a question answered meanwhile is added to it, and reaches the session with the rest', async (t) => {
  const env = await asked();
  t.after(() => env.tasks.stop());
  await env.tasks.message('SC-1', 'See voice note', { q: 1 });
  const r = await env.tasks.message('SC-1', '', { files: voice('hiz1'), q: 1 });
  assert.equal(r.added, true);
  assert.match(answer(env.db, 1), /^See voice note\n\n\[Attached files\]\n- voice-note-085421\.webm .*\n {2}Voice note, typed up .*Offer general SEO too/s);
  assert.equal(answer(env.db, 2), null, 'question 2 untouched');
  await env.tasks.message('SC-1', 'Free audit', { q: 2 });
  await until(() => env.adapter.runs.length === 1, 3000);
  assert.match(toSession(env), /1\. Approve this structure and start the build\?\nAnswer: See voice note\n\n\[Attached files\][\s\S]*Offer general SEO too[\s\S]*2\. Header button wording\?\nAnswer: Free audit/);
});

test('late answer: a tapped option for an old question is still refused, not added', async (t) => {
  const env = await asked();
  t.after(() => env.tasks.stop());
  await env.tasks.message('SC-1', 'Approve', { q: 1 });
  await assert.rejects(env.tasks.message('SC-1', 'Change something', { q: 1 }), (e) => e.status === 409);
  assert.equal(answer(env.db, 1), 'Approve');
});

test('late answer: after the set has gone to the session, the voice note follows as a message', async (t) => {
  const env = await asked();
  t.after(() => env.tasks.stop());
  await env.tasks.message('SC-1', 'See voice note', { q: 1 });
  await env.tasks.message('SC-1', 'Free audit', { q: 2 });
  await until(() => env.adapter.runs.length === 1, 3000);
  const r = await env.tasks.message('SC-1', '', { files: voice('hiz2'), q: 1 });
  assert.equal(r.added, true);
  assert.match(toSession(env), /\[TechTeamUp\] More for your question 1 of "Two decisions" \(Approve this structure and start the build\?\), sent after the answers came to you:\n\n\[Attached files\][\s\S]*Offer general SEO too/);
  assert.match(answer(env.db, 1), /Offer general SEO too/);
});

test('late answer: still being typed up when added, the words follow once ready', async (t) => {
  const env = await asked();
  t.after(() => env.tasks.stop());
  await env.tasks.message('SC-1', 'See voice note', { q: 1 });
  await env.tasks.message('SC-1', '', { files: voice('hiz3', `${VOICE_PENDING} Listen to it at the link above, or ask the owner.`), q: 1 });
  assert.equal(await env.tasks.voiceTyped('hiz3', '- voice-note-085421.webm (audio/webm, 600 KB, 1:34): https://app.test/files/hiz3 (GET with your TechTeamUp MCP Bearer token)\n  Voice note, typed up: "Offer general SEO too."'), 1);
  assert.match(answer(env.db, 1), /^See voice note\n\n\[Attached files\]\n.*hiz3.*\n {2}Voice note, typed up: "Offer general SEO too\."$/s);
});
