import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createApp, serviceWorkerScript, shellFiles } from '../src/server.js';
import { createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { shareTasks, SHARE_TARGET } from '../src/share.js';
import { getTask } from '../src/db.js';
import { quiet, setup, until } from './helpers.js';

// Share to TechTeamUp: the app is in the phone's share menu. These are the server's parts:
// the manifest entry, the task list the share page picks from, the share route used when the service
// worker doesn't take a share in, and the sign-in and same-site rules around it. The whole flow
// through a real browser and service worker is in test/share-browser.test.js.

const PW = 'correct horse battery staple';

async function serve(t, { auth = false } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-share-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = createFiles({ db: ctx.db, dir, fetcher: null, log: quiet });
  let a = null;
  if (auth) {
    await setOwner(ctx.db, 'owner@example.test', PW);
    a = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  }
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, auth: a, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  if (auth) {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: 'owner@example.test', password: PW }) });
    cookie = r.headers.get('set-cookie').split(';')[0];
  }
  return { ...ctx, files, base, cookie };
}

// A share as Android's share menu posts it (multipart, the manifest's field names).
async function shareForm() {
  const form = new FormData();
  form.set('title', '');
  form.set('text', 'Can you check this receipt against the October invoice? https://example.test/order/42');
  form.set('url', 'https://example.test/order/42');
  const png = await sharp({ create: { width: 60, height: 120, channels: 3, background: '#ffffff' } }).png().toBuffer();
  form.append('files', new Blob([png], { type: 'image/png' }), 'Screenshot_20261201-091500.png');
  form.append('files', new Blob(['%PDF-1.4 receipt'], { type: 'application/pdf' }), 'Receipt 1042.pdf');
  form.append('files', new Blob([Buffer.alloc(2048, 1)], { type: 'audio/ogg' }), 'PTT-20261201-WA0003.opus');
  return form;
}

test('the manifest puts the app in the share menu: text, links and files (pictures, PDFs, audio) posted to /share', async (t) => {
  const { base } = await serve(t);
  const m = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.deepEqual(m.share_target, SHARE_TARGET);
  assert.equal(m.share_target.action, '/share');
  assert.equal(m.share_target.method, 'POST');
  assert.equal(m.share_target.enctype, 'multipart/form-data');
  assert.deepEqual(Object.keys(m.share_target.params).sort(), ['files', 'text', 'title', 'url']);
  const accept = m.share_target.params.files[0].accept;
  for (const type of ['image/*', 'application/pdf', 'audio/*']) assert.ok(accept.includes(type), type);
  assert.equal(m.share_target.params.files[0].name, 'files');
  assert.equal(m.scope, '/'); // the action is inside the app
});

test('the service worker takes shares in and keeps the share page for offline; its script ships in the build', () => {
  const sw = serviceWorkerScript('b123456');
  assert.ok(shellFiles().includes('shareout.js'));
  assert.ok(shellFiles().includes('share.js'));
  assert.match(sw, /importScripts\(`\$\{BUILD_DIR\}shareout\.js`\)/);
  assert.match(sw, /req\.method === 'POST' && url\.pathname === '\/share'/);
  assert.match(sw, /e\.tag === 'ttu-share'/);
  assert.match(sw, /c\.put\('\/share', res\)/);
});

test('the share page lists the most recently active tasks (no chats or routine runs), and finds older ones by their words', async (t) => {
  const { base, tasks, db } = await serve(t);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'October invoices', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Banner redesign', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', project: 'Content', title: 'Weekly report run', brief: 'b', start: false });
  db.prepare("UPDATE tasks SET run_key = 'job-1:1' WHERE ref = 'SC-3'").run();
  db.prepare("UPDATE tasks SET updated_at = updated_at + 5000 WHERE ref = 'SC-1'").run();
  const d = await (await fetch(`${base}/share/tasks`)).json();
  const refs = d.tasks.map((x) => x.ref);
  assert.deepEqual(refs.slice(0, 2), ['SC-1', 'SC-2']);
  assert.ok(!refs.includes('SC-3'), 'routine runs are not offered');
  assert.ok(!d.tasks.some((x) => db.prepare('SELECT status FROM tasks WHERE ref = ?').get(x.ref).status === 'chat'), 'no chats');
  assert.equal(d.tasks[0].title, 'October invoices');
  assert.equal(d.tasks[0].label, 'Working');
  assert.match(d.icons.SC, /class="ws-icon/);
  const q = await (await fetch(`${base}/share/tasks?q=${encodeURIComponent('invoic octo')}`)).json();
  assert.deepEqual(q.tasks.map((x) => x.ref), ['SC-1']);
  assert.deepEqual((await (await fetch(`${base}/share/tasks?q=100%25`)).json()).tasks, []);
  // One walk of the newest tasks, not a scan and sort of every task.
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT t.ref FROM tasks t INDEXED BY tasks_updated JOIN brands b ON b.id = t.brand_id WHERE t.status != 'chat' AND t.run_key IS NULL ORDER BY t.updated_at DESC LIMIT 5").all().map((r) => r.detail).join(' | ');
  assert.doesNotMatch(plan, /TEMP B-TREE/);
  assert.equal(shareTasks(db, '', { limit: 1 }).tasks.length, 1);
});

test('without the service worker the server takes a share in: files saved with no task, the page opens on them, and sending them is a normal message', async (t) => {
  const { base, files, tasks, adapter, db } = await serve(t);
  await tasks.create({ brand: 'SC', project: 'Content', title: 'October invoices', brief: 'b', start: false });
  const r = await fetch(`${base}/share`, { method: 'POST', body: await shareForm(), headers: { 'Sec-Fetch-Site': 'none' } });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<body class="p-share">/);
  assert.match(html, /data-share/);
  const data = JSON.parse(html.match(/<script type="application\/json" id="share-data">(.*?)<\/script>/s)[1]);
  assert.match(data.text, /Can you check this receipt/);
  assert.equal(data.url, 'https://example.test/order/42');
  assert.deepEqual(data.files.map((f) => [f.name, f.kind]), [['Screenshot_20261201-091500.png', 'image'], ['Receipt 1042.pdf', 'pdf'], ['PTT-20261201-WA0003.opus', 'audio']]);
  for (const f of data.files) assert.equal(files.row(f.id).task_id, null, 'nothing is sent before the owner picks a task');

  // Send: exactly what the message box sends.
  const ids = data.files.map((f) => f.id);
  const send = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base }, body: JSON.stringify({ text: data.text, files: ids, receipt: data.id }) });
  assert.equal(send.status, 200);
  const task = getTask(db, 'SC-1');
  for (const id of ids) assert.equal(files.row(id).task_id, task.id);
  await until(() => adapter.runs.some((x) => x.sessionId === task.session_id));
  const run = adapter.runs.filter((x) => x.sessionId === task.session_id).at(-1);
  const words = JSON.stringify(run.input);
  assert.match(words, /Can you check this receipt/);
  assert.match(words, /Receipt 1042\.pdf/);
  assert.match(words, /Screenshot_20261201-091500\.png/);
  // The same share sent again (the phone never heard back) is the same message, not a second one.
  const again = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Origin: base }, body: JSON.stringify({ text: data.text, files: ids, receipt: data.id }) });
  assert.equal(again.status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message_receipts WHERE id = ?").get(`web-${data.id}`).n, 1);
});

test('a share launch needs the owner signed in and comes from the browser itself or this site, never another site', async (t) => {
  const { base, cookie } = await serve(t, { auth: true });
  // Signed out: to the sign-in page, not a bare error.
  const out = await fetch(`${base}/share`, { method: 'POST', redirect: 'manual', body: await shareForm(), headers: { 'Sec-Fetch-Site': 'none' } });
  assert.equal(out.status, 303);
  assert.match(out.headers.get('location'), /^\/login/);
  // Another site posting to it is refused, as every other change is.
  const evil = await fetch(`${base}/share`, { method: 'POST', body: await shareForm(), headers: { cookie, 'Sec-Fetch-Site': 'cross-site', Origin: 'https://evil.test' } });
  assert.equal(evil.status, 403);
  const bare = await fetch(`${base}/share`, { method: 'POST', body: await shareForm(), headers: { cookie } });
  assert.equal(bare.status, 403, 'no Origin and no fetch metadata: refused');
  // The browser's own launch (no Origin), and the app's own page.
  for (const site of ['none', 'same-origin']) {
    const ok = await fetch(`${base}/share`, { method: 'POST', body: await shareForm(), headers: { cookie, 'Sec-Fetch-Site': site } });
    assert.equal(ok.status, 200, site);
  }
  // Only /share: other changes still need this site's Origin.
  const other = await fetch(`${base}/t/SC-1/message`, { method: 'POST', headers: { cookie, 'Sec-Fetch-Site': 'none', 'Content-Type': 'application/json' }, body: '{"text":"x"}' });
  assert.equal(other.status, 403);
  assert.equal((await fetch(`${base}/share/tasks`, { headers: { Accept: 'application/json' } })).status, 401);
  assert.equal((await fetch(`${base}/share/tasks`, { headers: { cookie } })).status, 200);
  const page = await fetch(`${base}/share`, { redirect: 'manual', headers: { Accept: 'text/html' } });
  assert.equal(page.status, 303);
});

test('a share that is not a form is refused with a plain message, and nothing is kept', async (t) => {
  const { base, db } = await serve(t);
  const r = await fetch(`${base}/share`, { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x', 'Sec-Fetch-Site': 'none' }, body: 'not a form' });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /could not be read/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM files').get().n, 0);
});
