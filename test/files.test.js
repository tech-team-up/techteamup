import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createFiles, extractFiles, localFetcher } from '../src/files.js';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';
import { getTask as getTaskRow } from '../src/db.js';

test('file references are found in replies and tool results; secrets and dotfiles never', () => {
  const found = extractFiles(`MEDIA:/srv/out/post.png
{"image": "/srv/out/mock.webp", "ok": true}
Rendered /srv/out/clip.mp4. See /home/x/.env and /home/x/.hidden.png and /srv/notes/CHARTER.md and /home/x/.cache/gen/rocket.png
Sheet: [Pricing](https://docs.google.com/spreadsheets/d/abc123/edit) and https://youtu.be/dQw4w9WgXcQ and https://cdn.example.com/a/photo.jpg
Upload: https://app.test/files/abcdefghijkl`, { appBase: 'https://app.test' });
  const paths = found.filter((f) => f.type === 'path').map((f) => f.path);
  assert.deepEqual(paths, ['/srv/out/post.png', '/srv/out/mock.webp', '/srv/out/clip.mp4', '/home/x/.cache/gen/rocket.png']);
  const links = found.filter((f) => f.type === 'link').map((f) => `${f.kind}:${f.title}`);
  assert.deepEqual(links, ['gsheet:Pricing', 'youtube:YouTube video', 'imglink:photo.jpg']);
  assert.deepEqual(found.filter((f) => f.type === 'upload'), [{ type: 'upload', id: 'abcdefghijkl' }]);
});

test('local files: only media/document types under the roots; thumbnails and Range', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-f-'));
  const img = path.join(root, 'shot.png');
  await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 7, g: 178, b: 208 } } }).png().toFile(img);
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  const fetcher = localFetcher({ roots: [root] });
  assert.equal((await fetcher.stat(path.join(root, '.env'))).error, 'denied');
  assert.equal((await fetcher.stat('/etc/hostname')).error, 'denied');
  assert.equal((await fetcher.stat(img)).mime, 'image/png');

  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-fc-')), fetcher, log: quiet });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // A tool result in a task names the image: it shows as a thumbnail, no ref anywhere.
  await ctx.tasks.create({ brand: 'SC', project: 'Content', title: 'Social post', brief: 'b', start: false });
  ctx.adapter.messagesBySession[getTaskRow(ctx.db, 'SC-1').session_id] = [
    { role: 'user', content: 'Make the post image' },
    { role: 'assistant', content: 'Making it.', tool_calls: [{ id: 'a', function: { name: 'image_generate', arguments: '{"prompt":"x"}' } }] },
    { role: 'tool', tool_call_id: 'a', content: JSON.stringify({ image: img }) },
    { role: 'assistant', content: `Here it is: ${path.join(root, '.env')}` },
  ];
  const html = await (await fetch(`${base}/t/SC-1`)).text();
  const id = html.match(/href="\/files\/([a-z0-9]+)" data-viewer/)[1];
  assert.doesNotMatch(html.replace(/href="[^"]*"|data-[a-z-]+="[^"]*"|action="[^"]*"/g, ''), /\b[A-Z]{2,4}-\d+\b/, 'no task refs on the page');
  const thumb = await fetch(`${base}/files/${id}/thumb`);
  assert.equal(thumb.headers.get('content-type'), 'image/webp');
  assert.ok((await sharp(Buffer.from(await thumb.arrayBuffer())).metadata()).width <= 640);
  const part = await fetch(`${base}/files/${id}`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  assert.match(part.headers.get('content-security-policy'), /sandbox/);
  const meta = await (await fetch(`${base}/files/meta?ids=${id}`)).json();
  assert.equal(meta[id].ok, true);
  assert.equal((await fetch(`${base}/files/nosuchfile123`)).status, 404);
  assert.match(await (await fetch(`${base}/t/SC-1/files`)).text(), new RegExp(`/files/${id}/thumb`));

  // The owner uploads a photo: it reaches the assistant inline and as a URL, and shows in the thread.
  const photo = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ff5032' } }).jpeg().toBuffer();
  const up = await (await fetch(`${base}/t/SC-1/upload?name=desk.jpg`, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: photo })).json();
  assert.equal(up.kind, 'image');
  const sent = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'What is in this photo?', files: [up.id] }) });
  assert.equal(sent.status, 200);
  const input = ctx.adapter.runs[0].input;
  assert.equal(input[0].role, 'user');
  assert.match(input[0].content[0].text, /What is in this photo\?\n\n\[Attached files\]\n- desk\.jpg \(image\/jpeg, 1 KB\): \/files\/[a-z0-9]+ \(GET with your TechTeamUp MCP Bearer token\)/);
  assert.match(input[0].content[1].image_url.url, /^data:image\/jpeg;base64,/);
  ctx.adapter.messagesBySession[getTaskRow(ctx.db, 'SC-1').session_id].push({ role: 'user', content: input[0].content[0].text });
  const after = await (await fetch(`${base}/t/SC-1`)).text();
  assert.match(after, new RegExp(`/files/${up.id}/thumb`));
  assert.doesNotMatch(after, /\[Attached files\]/);
});

test('MEDIA lines show as previews, not text; a passing fetch failure is retried, not marked missing', async () => {
  const { buildTimeline } = await import('../src/timeline.js');
  const items = buildTimeline([
    { role: 'user', content: 'Post it' },
    { role: 'assistant', content: 'Posted.\n\nMEDIA:/srv/storage/a/one.jpg\nMEDIA:/srv/storage/a/two.jpg' },
  ]);
  const reply = items.find((i) => i.kind === 'assistant');
  assert.equal(reply.text, 'Posted.');
  assert.equal(reply.files.length, 2);

  const ctx = setup();
  let calls = 0;
  const fetcher = { kind: 'test', stat: async () => (++calls === 1 ? { error: 'error' } : { size: 5, mime: 'image/jpeg' }), get: async () => false };
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-fr-')), fetcher, log: quiet });
  const { id } = files.forPath('/srv/storage/a/one.jpg');
  assert.equal((await files.check(files.row(id))).status, 'unknown');
  assert.equal((await files.check(files.row(id))).status, 'ok');
  assert.equal(await files.local(files.row(id)), null); // the copy failed: checked again next time
  assert.equal(files.row(id).status, 'unknown');
  ctx.tasks.stop();
});

test("a card's strip is the task's newest images, whatever the owner said since", async () => {
  const { updateStrip } = await import('../src/server.js');
  const ctx = setup();
  const fetcher = { kind: 'test', stat: async () => ({ size: 5, mime: 'image/jpeg' }), get: async () => false };
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-st-')), fetcher, log: quiet });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Strip', brief: 'b', start: false });
  const t = (n) => ({ timestamp: 1_800_000_000 + n });
  const messages = [
    { role: 'assistant', content: 'Mockups:\nMEDIA:/srv/storage/a/1.jpg\nMEDIA:/srv/storage/a/2.jpg', ...t(1) },
    { role: 'assistant', content: 'More:\nMEDIA:/srv/storage/a/3.jpg\nMEDIA:/srv/storage/a/4.png\nMEDIA:/srv/storage/a/notes.pdf', ...t(2) },
    { role: 'user', content: 'Thanks, all good', ...t(3) },
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, getTaskRow(ctx.db, task.ref), messages);
  const ids = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files);
  assert.deepEqual(ids.map((id) => files.row(id).name), ['3.jpg', '4.png', '1.jpg']);
  ctx.tasks.stop();
});

test('a whole-line path with spaces is taken whole; refs in step labels and call headers read as titles', async () => {
  const found = extractFiles('Pricelist:\n/srv/storage/sc-2025/Printvision Core Collection 2024 Pricelist.xlsx\nMEDIA:/srv/a b/c d.jpg\nsee /srv/x/y.png too');
  assert.deepEqual(found.map((f) => f.path), ['/srv/storage/sc-2025/Printvision Core Collection 2024 Pricelist.xlsx', '/srv/a b/c d.jpg', '/srv/x/y.png']);
  const { stepHtml, setTaskTitles } = await import('../src/views.js');
  setTaskTitles((ref) => (ref === 'HC-3' ? 'Branded merchandise quote' : null));
  const html = stepHtml({ label: 'Opened the HC-3 task and marked it as in progress', calls: [{ tool: 'task_update', preview: ' HC-3', args: { ref: 'HC-3' }, result: 'ok' }] });
  assert.doesNotMatch(html.replace(/<pre[\s\S]*?<\/pre>/g, ''), /HC-3/);
  assert.match(html, /Opened the “Branded merchandise quote” task/);
  setTaskTitles(() => null);
});

test('refs in messages and summaries read as titles; links and unknown refs are left alone', async () => {
  const { richText, plainText, setTaskTitles } = await import('../src/views.js');
  setTaskTitles((ref) => (ref === 'HC-3' ? 'Branded merchandise quote' : null));
  assert.equal(richText('HC-3 is set to needs you. ISO-9001 stays.'), '“Branded merchandise quote” is set to needs you. ISO-9001 stays.');
  assert.match(richText('See https://x.example/t/HC-3'), /href="https:\/\/x.example\/t\/HC-3"/);
  assert.equal(plainText('(HC-3 is waiting on you)'), '(“Branded merchandise quote” is waiting on you)');
  setTaskTitles(() => null);
});

test("a card's strip never carries an image that is not there", async () => {
  const { updateStrip } = await import('../src/server.js');
  const ctx = setup();
  const there = new Set(['/srv/storage/a/ok1.jpg', '/srv/storage/a/ok2.jpg']);
  const fetcher = { kind: 'test', stat: async (p) => (there.has(p) ? { size: 5, mime: 'image/jpeg' } : { error: 'missing' }), get: async () => false };
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sg-')), fetcher, log: quiet });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Devserver', title: 'Strip gone', brief: 'b', start: false });
  const messages = [
    { role: 'assistant', content: 'MEDIA:/srv/storage/a/ok1.jpg\nMEDIA:/srv/storage/a/ok2.jpg', timestamp: 1_800_000_001 },
    // Website paths quoted in a reply look like files on the host but are not there.
    { role: 'assistant', content: 'Images: /wp-content/uploads/2026/10/a.webp /wp-content/uploads/2026/10/b.webp', timestamp: 1_800_000_002 },
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, getTaskRow(ctx.db, task.ref), messages);
  assert.deepEqual(JSON.parse(getTaskRow(ctx.db, task.ref).recent_files).map((id) => files.row(id).name), ['ok1.jpg', 'ok2.jpg']);
  ctx.tasks.stop();
});
