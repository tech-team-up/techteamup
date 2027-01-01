import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles } from '../src/files.js';
import { createHelp } from '../src/help.js';
import { issueAgentKey } from '../src/agentkeys.js';
import { issueRunKey } from '../src/runscope.js';
import { getTask } from '../src/db.js';
import { addAgent, mainAgent, savePerson } from '../src/people.js';
import { quiet, setup } from './helpers.js';

// Two-tenant matrix (security pass 5 Dec 2026): two members in different workspaces, each with a
// task, an uploaded file and a help report. Every route that takes a task ref or a record id is tried
// by one member against the other's records, every method; an added agent's own key reaches only the
// MCP endpoint and file downloads; a member run's key finds only that member's tasks over MCP.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';
const OPEN = [/^\/login$/, /^\/account-deleted$/, /^\/forgot$/, /^\/reset\//, /^\/api\/version$/, /^\/healthz$/, /^\/manifest\.webmanifest$/, /^\/sw\.js$/, /^\/favicon\.ico$/];
const SECRET = 'pt1205 kate only marker';

async function rig(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const priya = await addPerson(db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const ws = (key) => db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
  savePerson(db, priya, { access: { workspace: [String(ws('SC'))] }, agents: [mainAgent(db).id] });
  savePerson(db, kate, { access: { workspace: [String(ws('HC'))] }, agents: [mainAgent(db).id] });
  const mine = await ctx.tasks.create({ brand: 'SC', title: 'Priya task', brief: 'x', start: false });
  const theirs = await ctx.tasks.create({ brand: 'HC', title: `Kate task ${SECRET}`, brief: SECRET, start: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pt1205-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = createFiles({ db, dir, fetcher: null, log: quiet });
  const up = (name, by) => files.saveUpload({ name, mime: 'text/plain', stream: Readable.from([Buffer.from(SECRET)]), taskId: null, by });
  const kateLoose = await up('kate-unsent.txt', kate);
  const kateOnTask = await up('kate-on-task.txt', kate);
  db.prepare('UPDATE files SET task_id = ? WHERE id = ?').run(getTask(db, theirs.ref).id, kateOnTask.id);
  const help = createHelp({ db, relayUrl: 'https://relay.test', fetchImpl: async () => new Response(JSON.stringify({ url: 'https://github.com/x/y/issues/1', number: 1 }), { status: 201 }), log: quiet, retryMs: 10 });
  const kateHelp = help.submit({ kind: 'idea', message: SECRET }, { userId: kate });
  const robin = addAgent(db, { name: 'Robin', kind: 'hermes' });
  const agentKey = issueAgentKey(db, robin.id);
  const auth = createAuth({ db, log: quiet, delayMs: 1 });
  const a = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, auth, files, help, mcpToken: MCP, urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = a.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = async (email) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email, password: PW, next: '/' }) });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const routes = [];
  for (const layer of a.router.stack) {
    if (!layer.route) continue;
    for (const p of [].concat(layer.route.path)) for (const m of Object.keys(layer.route.methods)) if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) routes.push({ method: m.toUpperCase(), path: p });
  }
  return { ...ctx, base, login, routes, priya, kate, mine, theirs, files, kateLoose, kateOnTask, kateHelp, agentKey };
}

const snapshot = (r) => ({
  task: JSON.stringify(r.db.prepare('SELECT title, brief, status, owner_id, worker, snoozed_until, priority FROM tasks WHERE ref = ?').get(r.theirs.ref)),
  files: r.db.prepare('SELECT id FROM files WHERE id IN (?, ?)').all(r.kateLoose.id, r.kateOnTask.id).length,
  help: JSON.stringify(r.db.prepare('SELECT id, words FROM help_reports WHERE id = ?').get(r.kateHelp.id)),
});

test('a member reaches none of another member\'s tasks, files or reports, on any route or method', async (t) => {
  const r = await rig(t);
  const cookie = await r.login('priya@example.test');
  const before = snapshot(r);
  const ids = [r.kateLoose.id, r.kateOnTask.id, String(r.kateHelp.id), '1'];
  const bad = [];
  for (const route of r.routes) {
    if (OPEN.some((x) => x.test(route.path))) continue;
    if (!/:(ref|id)\b/.test(route.path)) continue;
    for (const id of ids) {
      const p = route.path.replace(/:ref/g, r.theirs.ref).replace(/:id\b/g, id).replace(/:(\w+)/g, (m, k) => (k === 'act' ? 'cancel' : k === 'words' ? 'chat' : '1'));
      const res = await fetch(r.base + p, { method: route.method, redirect: 'manual', headers: { cookie, Origin: r.base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: route.method === 'GET' ? undefined : JSON.stringify({ text: 'x', watch: '1', status: 'review', answer: 'x', p: 1, move: 'up', snooze: 'tomorrow' }) });
      const text = await res.text();
      // DELETE /uploads/:id answers 200 {"ok":false} when the upload is not the caller's to remove.
      const refusedOk = res.status === 200 && /^\{"ok":false\}$/.test(text);
      if ((res.status < 300 && !refusedOk) || text.includes(SECRET)) bad.push(`${route.method} ${p} -> ${res.status}${text.includes(SECRET) ? ' (shows Kate\'s words)' : ''}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.deepEqual(snapshot(r), before, 'nothing of Kate\'s changed');
  // The lists a member may open show none of Kate's work either.
  for (const p of ['/', '/inbox', '/live-list', '/api/tab', '/urgent', '/push/open', '/api/help', '/search?q=pt1205', '/api/search?q=pt1205', '/?tab=done', '/?tab=waiting']) {
    const res = await fetch(r.base + p, { headers: { cookie, Accept: p.startsWith('/api/') || p.startsWith('/push/') ? 'application/json' : 'text/html' } });
    assert.doesNotMatch(await res.text(), new RegExp(SECRET), p);
  }
});

// The run line (/api/slots/routine, /api/slots/helpers and its counts) is every agent's: each runs
// routines and helpers (agentkeys.js, by design).
test('an added agent\'s own key reaches only the MCP endpoint, the run line and file downloads', async (t) => {
  const r = await rig(t);
  const bad = [];
  for (const route of r.routes) {
    if (OPEN.some((x) => x.test(route.path)) || /^\/(mcp|api\/agent\/(may|cut|files)|api\/voice\/|api\/slots\/(routine|helpers|status))/.test(route.path) || (route.method === 'GET' && /^\/files\//.test(route.path))) continue;
    const p = route.path.replace(/:ref/g, r.theirs.ref).replace(/:(\w+)/g, '1');
    const res = await fetch(r.base + p, { method: route.method, redirect: 'manual', headers: { Authorization: `Bearer ${r.agentKey}`, Origin: r.base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: route.method === 'GET' ? undefined : '{}' });
    if (![401, 403, 303, 429].includes(res.status)) bad.push(`${route.method} ${p} -> ${res.status}`);
  }
  assert.deepEqual(bad, []);
});

test('a member run\'s key over MCP finds only that member\'s tasks and no account tools', async (t) => {
  const r = await rig(t);
  const { token } = issueRunKey(r.db, r.priya, {});
  const call = async (name, args) => {
    const res = await fetch(`${r.base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return res.text();
  };
  assert.match(await call('task_get', { ref: r.mine.ref }), /Priya task/);
  const got = await call('task_get', { ref: r.theirs.ref });
  assert.doesNotMatch(got, new RegExp(SECRET));
  assert.match(got, /No task/);
  assert.doesNotMatch(await call('task_list', {}), new RegExp(SECRET));
  assert.match(await call('task_message', { ref: r.theirs.ref, text: 'hi' }), /No task/);
  assert.match(await call('strategy_set', { brand: 'HC', strategy: 'x' }), /not available in this run/);
});
