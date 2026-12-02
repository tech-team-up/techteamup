// What the assistant writes through the new process and
// workspace tools reaches the owner's pages only as text. A workspace (brand)
// name, a process's name, purpose and rhythm, and each step's title, who, trigger, missing note
// and link are all set over MCP, and the MCP key's holder may be steered by outside content
// (prompt injection), so none of them may become markup in the owner's signed-in session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, text: r.content[0].text };
};

// A workspace name that starts like the gap count's own bold tag (the chat header let any part
// starting "<b" through unescaped), carrying an image whose error handler would run script.
const BRAND = '<b><img src=x onerror=alert(1)>';
const RAW = /<img src=x onerror|<svg onload|<script>alert/i;

test('a workspace name with markup shows as text on every process page, the process chat header included', async (t) => {
  const { base, db } = await serve(t);
  const renamed = await callTool(base, 'tag_set', { name: 'SC', rename_to: BRAND });
  assert.equal(renamed.isError, false, renamed.text);
  const proj = await callTool(base, 'project_set', { name: 'Site <img src=x onerror=alert(9)>', brand: BRAND, types: ['website'] });
  assert.equal(proj.isError, false, proj.text);
  const sub = await callTool(base, 'process_set', { name: 'Links <svg onload=alert(10)>', function: 'marketing', steps: [{ title: 'Ask <img src=x onerror=alert(11)>', cadence: 'Daily <svg onload=alert(12)>' }] });
  assert.equal(sub.isError, false, sub.text);
  const made = await callTool(base, 'process_set', {
    name: 'Outreach <svg onload=alert(2)>',
    function: 'marketing',
    applies_to: ['website'],
    purpose: 'Win links <script>alert(3)</script>',
    done_when: 'Judged <img src=x onerror=alert(4)>',
    steps: [
      { title: 'Find <img src=x onerror=alert(5)>', who: 'tom', sop: 'Brief <svg onload=alert(6)>' },
      { title: 'Choose', requirement: 'decision', question: 'Paid <img src=x onerror=alert(7)>?' },
      { sub_process: 'Links <svg onload=alert(10)>' },
    ],
  });
  assert.equal(made.isError, false, made.text);
  const slug = JSON.parse(made.text).url.replace(/^.*\/processes\//, '');
  const projSlug = JSON.parse(proj.text).slug;
  const pages = ['/processes', '/processes?tab=gaps', '/processes?tab=loose', `/processes/${slug}`, `/processes/${slug}/chat`, `/processes/${slug}/on/${projSlug}`, `/projects/${projSlug}`, '/overview', '/tags'];
  const leaks = [];
  for (const p of pages) {
    const html = await (await fetch(base + p)).text();
    if (RAW.test(html)) leaks.push(`${p}: ${html.match(new RegExp(`.{0,80}(${RAW.source}).{0,40}`, 'i'))[0]}`);
  }
  assert.deepEqual(leaks, []);
  // The process pages name the project and the process, as text.
  const on = await (await fetch(`${base}/processes/${slug}/on/${projSlug}`)).text();
  assert.match(on, /Site &lt;img src=x onerror=alert\(9\)&gt;/);
  const chat = await (await fetch(`${base}/processes/${slug}/chat`)).text();
  assert.match(chat, /Chat: Outreach &lt;svg onload=alert\(2\)&gt;/);
  // The chat's live refresh (the same header, sent as JSON) is text too.
  const ref = `PCHAT-${db.prepare('SELECT id FROM processes WHERE slug = ?').get(slug).id}`;
  assert.match((await fetch(`${base}/t/${ref}`, { redirect: 'manual' })).headers.get('location'), /\/chat$/);
  const partial = await fetch(`${base}/t/${ref}/partial`);
  if (partial.ok && /json/.test(partial.headers.get('content-type') || '')) assert.doesNotMatch((await partial.json()).top || '', RAW);
});

test('a step is done only by a routine or a task of ours: nothing else can be linked, nothing saved', async (t) => {
  const { base, db } = await serve(t);
  await callTool(base, 'project_set', { name: 'Shop', brand: 'SC', types: ['website'] });
  await callTool(base, 'process_set', { name: 'Linky', function: 'marketing', applies_to: ['website'], steps: [{ title: 'Go' }] });
  for (const args of [{ routine: 'javascript:alert(1)' }, { task: 'data:text/html,<script>alert(1)</script>' }, { task: '//evil.example/' }, {}]) {
    const r = await callTool(base, 'process_link', { process: 'Linky', step: 'go', project: 'Shop', ...args });
    assert.equal(r.isError, true, JSON.stringify(args));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM step_links').get().n, 0);
});
