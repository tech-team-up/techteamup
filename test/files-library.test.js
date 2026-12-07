import test from 'node:test';
import assert from 'node:assert/strict';
import { filesPage, fileLibrary } from '../src/views.js';
import { names } from '../src/names.js';

// A task's Files page says why each file is there and which is newest: the files on its card,
// then what was sent in the conversation, then what the work made, with what tools came across
// folded away at the bottom. Each file shows once, with when it was last named.
const H = 3600_000;
const now = Date.UTC(2026, 11, 7, 15, 0);
const files = {
  proposal: { id: 'pdf00000000001', kind: 'pdf', name: 'Proposal - Dec 2026.pdf' },
  v1: { id: 'pdf00000000002', kind: 'pdf', name: 'Proposal - draft.pdf' },
  shot: { id: 'img00000000001', kind: 'image', name: 'mockup.png' },
  older: { id: 'img00000000002', kind: 'image', name: 'sheet1.png' },
  brief: { id: 'img00000000003', kind: 'image', name: 'brief-photo.jpg' },
  research: { url: 'https://www.food.gov.uk/guide.pdf', kind: 'pdflink', title: 'guide.pdf' },
  theirs: { id: 'img00000000009', kind: 'image', name: 'other-task.png', other: true },
};
const resolve = (f) => files[f.k] || null;
const list = [
  { type: 'upload', k: 'proposal', from: 'call', ts: now - 3 * H },
  { type: 'upload', k: 'proposal', from: 'assistant', ts: now - 2 * H },
  { type: 'upload', k: 'v1', from: 'assistant', ts: now - 5 * H },
  { type: 'path', k: 'shot', from: 'call', ts: now - 1 * H },
  { type: 'path', k: 'older', from: 'call', ts: now - 26 * H },
  { type: 'upload', k: 'brief', from: 'owner', ts: now - 30 * H },
  { type: 'link', k: 'research', from: 'call', ts: now - 4 * H },
  { type: 'path', k: 'theirs', from: 'call', ts: now - 0.5 * H },
  { type: 'path', k: 'shot', from: 'call', ts: now - 0.2 * H, elsewhere: 'SYS-9' },
];

test('the Files page sorts files by why they are there, newest first, each once with its date', () => {
  const parts = fileLibrary({ ref: 'ABC-1' }, list, resolve);
  assert.deepEqual(parts.chat.map((x) => x.d.name), ['Proposal - Dec 2026.pdf', 'Proposal - draft.pdf', 'brief-photo.jpg'], 'the conversation: newest first, sent and received together');
  assert.deepEqual(parts.chat.map((x) => x.who), [`From ${names.assistant}`, `From ${names.assistant}`, 'From you']);
  assert.deepEqual(parts.made.map((x) => x.d.name), ['mockup.png', 'sheet1.png'], "what the work made, not a file it made for another task, nor another task's file");
  assert.deepEqual(parts.seen.map((x) => x.d.title), ['guide.pdf'], 'what a tool came across');
  assert.equal(parts.card.length, 0);

  const html = filesPage({ task: { ref: 'ABC-1', title: 'Proposal' }, list, resolve, nowMs: now });
  const order = [...html.matchAll(/data-part="(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['chat', 'made', 'seen'], 'parts in order, none empty');
  assert.match(html, /<details class="flib-part" data-part="seen"><summary><h2>Found while working <span class="flib-n">1<\/span><\/h2><\/summary>/, 'found while working is folded');
  assert.match(html, /<h2>In the conversation <span class="flib-n">3<\/span><\/h2>/);
  // Pictures and documents in one list in time order, each named with its time.
  assert.match(html, new RegExp(`Proposal - Dec 2026\\.pdf</span><span class="fmeta">PDF · <time class="fwhen"[^>]*>13:00</time> · From ${names.assistant}`));
  assert.match(html, /sheet1\.png<\/span><span class="fmeta">Picture · <time class="fwhen"[^>]*>Yesterday 13:00<\/time>/);
  assert.equal(html.split('pdf00000000001').length - 1, 3, 'the proposal shows once (link, data-fid, thumb)');
  assert.ok(!html.includes('other-task.png'));
});

test("files the task's card names come first, dated by when they were last named", () => {
  const task = { ref: 'ABC-1', title: 'Proposal', status: 'needs_you', needs: 'Check the proposal', context: 'Here it is: /files/pdf00000000001' };
  const parts = fileLibrary(task, list, (f) => (f.type === 'upload' && f.id ? files.proposal : resolve(f)));
  assert.deepEqual(parts.card.map((x) => [x.d.name, x.ts]), [['Proposal - Dec 2026.pdf', now - 2 * H]]);
  assert.ok(!parts.chat.some((x) => x.d.name === 'Proposal - Dec 2026.pdf'), 'not listed again under the conversation');
  const html = filesPage({ task, list, resolve: (f) => (f.type === 'upload' && f.id ? files.proposal : resolve(f)), nowMs: now });
  assert.deepEqual([...html.matchAll(/data-part="(\w+)"/g)].map((m) => m[1]), ['card', 'chat', 'made', 'seen']);
  assert.match(html, /<h2>On the card <span class="flib-n">1<\/span><\/h2>/);
});

test('a task whose files were all found while working shows them open, and an empty one says so', () => {
  const only = list.filter((f) => f.k === 'research');
  assert.match(filesPage({ task: { ref: 'X-1', title: 't' }, list: only, resolve, nowMs: now }), /<section class="flib-part" data-part="seen">/);
  assert.match(filesPage({ task: { ref: 'X-1', title: 't' }, list: [], resolve, nowMs: now }), /No files in this task yet\./);
});
