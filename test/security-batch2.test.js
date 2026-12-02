import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createFiles, localFetcher } from '../src/files.js';
import { accountOwnerId, mainAgent, savePerson } from '../src/people.js';
import { createAgentKeys } from '../src/agentkeys.js';
import { setupCode, setupLogLine } from '../src/firstrun.js';
import { setMeta } from '../src/db.js';
import { uploadCapBytes } from '../src/files.js';
import { setupLater } from '../src/later.js';
import net from 'node:net';
import crypto from 'node:crypto';
import { createConnections, SERVICES } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { boundedFetch } from '../src/outbound.js';
import { createHermes } from '../src/agents/hermes/client.js';
import { voiceSocket } from '../src/voice.js';
import { createUrgent, urgentTag } from '../src/urgent.js';
import { createNotifier } from '../src/notify.js';
import { withViewer } from '../src/viewer.js';
import { richText } from '../src/views.js';
import { taskTitleByRef } from '../src/db.js';
import { keyStrengthBits, loadMasterKey } from '../src/secretbox.js';
import { lockDown } from '../src/filemodes.js';
import { execFileSync } from 'node:child_process';
import { tick } from './helpers.js';
import { quiet, setup } from './helpers.js';

// The pre-release security review, second part: the medium findings. An admin's app is unchanged
// by every fix here.

const PW = 'correct horse battery staple';
const MCP = 'mcp-key-for-tests';

// The account: its owner (an admin), Priya (a member who sees the SC workspace) and Kate (a member
// who sees SC and LL). Both may use the main agent.
async function account(t, extra = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const priya = await addPerson(ctx.db, { email: 'priya@example.test', name: 'Priya', role: 'member', password: PW });
  const kate = await addPerson(ctx.db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW });
  const brand = (k) => String(ctx.db.prepare('SELECT id FROM brands WHERE key = ?').get(k).id);
  savePerson(ctx.db, priya, { access: { workspace: [brand('SC')] }, agents: [mainAgent(ctx.db).id] });
  savePerson(ctx.db, kate, { access: { workspace: [brand('SC'), brand('LL')] }, agents: [mainAgent(ctx.db).id] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-root-'));
  const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-'));
  const files = createFiles({ db: ctx.db, dir: filesDir, fetcher: localFetcher({ roots: [root] }), log: quiet, ...(extra.files || {}) });
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1, bearer: MCP, ...(extra.auth || {}) });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, files, mcpToken: MCP, urgentToken: 'u', log: quiet, ...(typeof extra.app === 'function' ? extra.app(ctx) : extra.app || {}) });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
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
  const as = (cookie) => ({
    cookie,
    get: (p, headers = {}) => fetch(base + p, { redirect: 'manual', headers: { cookie, ...headers } }),
    send: (method, p, body, headers = {}) => fetch(base + p, { method, redirect: 'manual', headers: { cookie, Origin: base, 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: body == null ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) }),
  });
  return { ...ctx, files, filesDir, root, server, auth, app, base, login, as, priya, kate, brand, owner: accountOwnerId(ctx.db) };
}

// --- 1. A queued message is changed only by who wrote it, the task's owner or an admin ------------

test('queued messages: a watcher cannot edit, cancel or send now another person\'s; the author, owner and admins can', async (t) => {
  const a = await account(t);
  const task = await a.tasks.create({ brand: 'SC', title: 'Shared work', brief: 'x' });
  const priya = a.as(await a.login('priya@example.test'));
  const kate = a.as(await a.login('kate@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  // The first run is going, so each message waits in the queue.
  const say = async (who, text) => (await who.send('POST', `/t/${task.ref}/message`, { text })).json();
  assert.equal((await say(priya, 'Priya words')).queued, true);
  const row = () => a.db.prepare("SELECT * FROM queued WHERE text LIKE '%Priya words%'").get();
  assert.equal(row().author_id, a.priya, 'the author is stored');
  const id = row().id;
  for (const act of ['edit', 'cancel', 'now']) {
    const r = await kate.send('POST', `/t/${task.ref}/queued/${id}/${act}`, { text: 'Kate rewrote it' });
    assert.equal(r.status, 403, `a watcher could ${act} another person's queued message`);
  }
  assert.match(row().text, /Priya words/);
  assert.equal(row().steered_run, null);
  // Priya edits her own; the task's owner (an admin here) may too.
  assert.equal((await priya.send('POST', `/t/${task.ref}/queued/${id}/edit`, { text: 'Priya words, changed' })).status, 200);
  assert.equal((await admin.send('POST', `/t/${task.ref}/queued/${id}/edit`, { text: 'Priya words, by the owner' })).status, 200);
  // Send now is using the agent: without leave to use it, Priya is refused.
  savePerson(a.db, a.priya, { agents: [] });
  assert.equal((await priya.send('POST', `/t/${task.ref}/queued/${id}/now`)).status, 403);
  assert.equal(row().steered_run, null);
  savePerson(a.db, a.priya, { agents: [mainAgent(a.db).id] });
  assert.equal((await priya.send('POST', `/t/${task.ref}/queued/${id}/cancel`)).status, 200);
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM queued WHERE id = ?').get(id).n, 0);
});

test('queued messages: the Edit, Cancel and Send now buttons show only to who may use them', async (t) => {
  const a = await account(t);
  const task = await a.tasks.create({ brand: 'SC', title: 'Shared work', brief: 'x' });
  const priya = a.as(await a.login('priya@example.test'));
  const kate = a.as(await a.login('kate@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  await priya.send('POST', `/t/${task.ref}/message`, { text: 'Priya words' });
  const queue = async (who) => (await (await who.get(`/t/${task.ref}/partial`, { Accept: 'application/json' })).json()).queue;
  assert.match(await queue(priya), /data-qact="edit"/);
  assert.match(await queue(admin), /data-qact="edit"/);
  const k = await queue(kate);
  assert.match(k, /Priya words/, 'Kate still sees it waiting');
  assert.doesNotMatch(k, /data-qact=/);
});

// --- 2. The agent's key can be replaced from Admin settings > Agents ---------------------------------

test('agent key: an admin issues a new one; the old one stops working at once everywhere', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-keys-'));
  let keys;
  const a = await account(t, { auth: { bearer: () => keys.mcp() }, app: (ctx) => ({ agentKeys: (keys = createAgentKeys({ dir, db: ctx.db, mcp: MCP, urgent: 'helper-key' })) }) });
  const priya = a.as(await a.login('priya@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  // Each place a key opens: 401 means refused, anything else means let in.
  const opens = async (key) => {
    const h = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
    const out = [
      (await fetch(`${a.base}/mcp`, { headers: h })).status,
      (await fetch(`${a.base}/files/nosuchfile12`, { headers: h })).status,
      (await fetch(`${a.base}/api/slots/routine/release`, { method: 'POST', headers: h, body: '{}' })).status,
      (await fetch(`${a.base}/api/urgent/999`, { headers: h })).status,
    ];
    return out.map((s) => s !== 401 && s !== 302 && s !== 303);
  };
  assert.deepEqual(await opens(MCP), [true, true, true, true]);
  // Only an admin, and only from this site.
  assert.equal((await priya.send('POST', '/admin/agents/key', '', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 403);
  assert.equal((await admin.send('POST', '/admin/agents/key', '', { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example' })).status, 403);
  assert.equal(keys.mcp(), MCP, 'not replaced by a refused request');
  const r = await admin.send('POST', '/admin/agents/key', '', { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' });
  assert.equal(r.status, 200);
  const html = await r.text();
  const fresh = keys.mcp();
  assert.notEqual(fresh, MCP);
  assert.equal(Buffer.from(fresh, 'base64url').length, 32, '256 bits');
  assert.ok(html.includes(fresh), 'the new key is shown, in the instruction to paste to the agent');
  assert.match(html, /Please join my/);
  // Kept where the key is kept: the file beside the database, readable by the app's user only.
  const file = path.join(dir, 'mcp.token');
  assert.equal(fs.readFileSync(file, 'utf8').trim(), fresh);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await opens(MCP), [false, false, false, false], 'the old key opens nothing');
  assert.deepEqual(await opens(fresh), [true, true, true, true]);
  // A restart keeps the new key, even where the env file still gives the old one.
  assert.equal(createAgentKeys({ dir, db: a.db, mcp: MCP }).mcp(), fresh);
});

test('helper key: replaced the same way when one is set up; the old one stops working', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-keys-'));
  let keys;
  const a = await account(t, { auth: { bearer: () => keys.mcp() }, app: (ctx) => ({ agentKeys: (keys = createAgentKeys({ dir, db: ctx.db, mcp: MCP, urgent: 'helper-key' })) }) });
  const admin = a.as(await a.login('owner@example.test'));
  const urgentOpen = async (key) => (await fetch(`${a.base}/api/urgent/999`, { headers: { Authorization: `Bearer ${key}` } })).status !== 401;
  assert.equal(await urgentOpen('helper-key'), true);
  assert.match(await (await admin.get('/admin/agents')).text(), /action="\/admin\/agents\/urgent-key"/);
  const r = await admin.send('POST', '/admin/agents/urgent-key', '', { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' });
  assert.equal(r.status, 200);
  const fresh = keys.urgent();
  assert.ok((await r.text()).includes(fresh));
  assert.equal(await urgentOpen('helper-key'), false);
  assert.equal(await urgentOpen(fresh), true);
  assert.equal(keys.mcp(), MCP, 'the agent key is unchanged');
  // With no helper key set up there is nothing to replace.
  const none = createAgentKeys({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-keys-')), mcp: MCP, urgent: '' });
  assert.throws(() => none.reissue('urgent'), /No helper key/);
});

// --- 3. The setup code stays out of the service log, browser history and proxy logs ------------------

async function fresh(t) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-setup-'));
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: MCP, log: quiet, setup: { dataDir: dir } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...ctx, dir, auth, base, code: setupCode(ctx.db, { dir }) };
}

test('setup code: the service log names the setup address and the code file, never the code', () => {
  const line = setupLogLine({ baseUrl: 'http://10.0.0.5:3140', file: '/data/setup-code' });
  assert.match(line, /http:\/\/10\.0\.0\.5:3140\/setup/);
  assert.match(line, /\/data\/setup-code/);
  assert.doesNotMatch(line, /code=/);
});

test('setup code: the link swaps the code for a short-lived cookie and drops it from the address; the form still opens straight away', async (t) => {
  const f = await fresh(t);
  const r = await fetch(`${f.base}/setup?code=${f.code}`, { redirect: 'manual' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/setup', 'the code is not left in the address bar or history');
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  assert.match(set, /Path=\/setup/);
  const age = Number((set.match(/Max-Age=(\d+)/) || [])[1]);
  assert.ok(age > 0 && age <= 3600, 'short-lived');
  const cookie = set.split(';')[0];
  assert.ok(!cookie.includes(f.code), 'the cookie carries proof, not the code');
  const form = await fetch(`${f.base}/setup`, { redirect: 'manual', headers: { cookie } });
  assert.equal(form.status, 200);
  const html = await form.text();
  assert.match(html, /Create my login/);
  assert.ok(!html.includes(f.code), 'the code is not written into the page either');
  // A made-up or tampered cookie opens nothing.
  const forged = cookie.replace(/=(.*)$/, (m, v) => `=${v.slice(0, -2)}xx`);
  assert.match(await (await fetch(`${f.base}/setup`, { headers: { cookie: forged } })).text(), /Open your setup link/);
  // The form is sent with the cookie, no code field.
  const made = await fetch(`${f.base}/setup`, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: f.base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: 'Owner', email: 'owner@example.test', password: PW }) });
  assert.equal(made.status, 303);
  assert.equal(f.auth.hasOwner(), true);
});

test('setup code: a link opened from another site still lands on the form (one same-site hop picks up the cookie)', async (t) => {
  const f = await fresh(t);
  // After the redirect from a link on another site, a SameSite=Strict cookie is not sent: the page
  // sends the browser on to /setup itself, and that request carries it.
  const r = await fetch(`${f.base}/setup`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /http-equiv="refresh" content="0;url=\/setup"/);
  // A same-site request with no cookie gets the where-is-my-link page, not a loop.
  assert.match(await (await fetch(`${f.base}/setup`, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).text(), /Open your setup link/);
});

// --- 4. Passwords over plain http from the internet: the setup and login pages say so ---------------

test('plain http from a public address: the login and setup pages warn and link to the HTTPS recipe; local, private and https do not', async (t) => {
  const f = await fresh(t);
  const from = (ip, extra = {}) => ({ 'X-Forwarded-For': ip, ...extra });
  const warned = async (p, headers) => /data-plain-http/.test(await (await fetch(f.base + p, { headers })).text());
  assert.equal(await warned('/setup', from('203.0.113.7')), true, 'setup, public address, http');
  assert.equal(await warned('/login', from('203.0.113.7')), true, 'login, public address, http');
  const html = await (await fetch(`${f.base}/login`, { headers: from('203.0.113.7') })).text();
  assert.match(html, /unencrypted/);
  assert.match(html, /docs\/install\.md#https/);
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.20', '172.16.5.4', '100.101.102.103', 'fd12::1', '::1']) {
    assert.equal(await warned('/login', from(ip)), false, `no warning from ${ip}`);
  }
  assert.equal(await warned('/login', from('203.0.113.7', { 'X-Forwarded-Proto': 'https' })), false, 'https through a proxy');
  assert.equal(await warned('/login', {}), false, 'this machine');
});

test('install docs: the HTTPS section gives the reverse-proxy recipe; compose shows the loopback-only port', () => {
  const doc = fs.readFileSync(new URL('../docs/install.md', import.meta.url), 'utf8');
  const https = doc.slice(doc.indexOf('## HTTPS'));
  assert.match(https, /reverse_proxy 127\.0\.0\.1:3140/);
  assert.match(https, /unencrypted/);
  const compose = fs.readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');
  assert.match(compose, /^\s+- "3140:3140"/m, 'the published port stays');
  assert.match(compose, /^\s+# - "127\.0\.0\.1:3140:3140"/m);
});

// --- 5. A change must come from this site: the full origin, scheme included -------------------------

test('same origin: with a public address set, the scheme, host and port must all match it (or the address the request came to)', () => {
  const ctx = setup();
  const req = (origin, host, protocol = 'http') => ({ headers: { origin, host }, protocol });
  const auth = createAuth({ db: ctx.db, log: quiet, publicOrigin: () => 'https://tasks.example.test' });
  assert.equal(auth.sameOrigin(req('https://tasks.example.test', 'tasks.example.test', 'http')), true, 'through a proxy the app does not trust');
  assert.equal(auth.sameOrigin(req('https://tasks.example.test', 'tasks.example.test', 'https')), true);
  assert.equal(auth.sameOrigin(req('http://tasks.example.test', 'tasks.example.test', 'https')), false, 'the public name over another scheme');
  assert.equal(auth.sameOrigin(req('https://tasks.example.test:8443', 'tasks.example.test', 'https')), false, 'another port');
  assert.equal(auth.sameOrigin(req('https://evil.example', 'tasks.example.test', 'https')), false);
  // The same app opened at its other address on the local network still works, scheme included.
  assert.equal(auth.sameOrigin(req('http://10.0.0.5:3140', '10.0.0.5:3140', 'http')), true);
  assert.equal(auth.sameOrigin(req('https://10.0.0.5:3140', '10.0.0.5:3140', 'http')), false);
  // No public address set: as before, the browser's origin matches the Host it asked.
  const plain = createAuth({ db: ctx.db, log: quiet, publicOrigin: () => null });
  assert.equal(plain.sameOrigin(req('http://localhost:3140', 'localhost:3140')), true);
  assert.equal(plain.sameOrigin(req('https://evil.example', 'localhost:3140')), false);
  assert.equal(plain.sameOrigin({ headers: { host: 'localhost:3140' }, protocol: 'http' }), false, 'no Origin or Referer');
});

// --- 6. App pages: scripts only from the app, and its own inline script by this response's nonce ---

test('page CSP: script-src self plus a fresh nonce on the one inline script; no plugins, base or outside forms', async (t) => {
  const a = await account(t);
  const admin = a.as(await a.login('owner@example.test'));
  const task = await a.tasks.create({ brand: 'SC', title: 'CSP check', brief: 'x', start: false });
  const seen = new Set();
  for (const p of ['/', `/t/${task.ref}`, '/admin/agents', '/settings']) {
    const r = await admin.get(p);
    assert.equal(r.status, 200, p);
    const csp = r.headers.get('content-security-policy') || '';
    const nonce = (csp.match(/script-src 'self' 'nonce-([^']+)'/) || [])[1];
    assert.ok(nonce, `${p}: script-src with a nonce`);
    for (const d of ["object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"]) assert.ok(csp.includes(d), `${p}: ${d}`);
    assert.ok(!seen.has(nonce), 'a new nonce every response');
    seen.add(nonce);
    const html = await r.text();
    // Every inline script that runs carries this response's nonce; every other script loads from the app.
    for (const [tag] of html.matchAll(/<script\b[^>]*>/g)) {
      if (/type="application\/json"/.test(tag)) continue;
      assert.ok(tag.includes(`nonce="${nonce}"`) || /src="\/(static|sw)/.test(tag), `${p}: ${tag}`);
    }
    assert.doesNotMatch(html, /\son[a-z]+="/, `${p}: no inline event handlers`);
  }
  // The pages before signing in, too.
  for (const p of ['/login']) {
    const r = await fetch(a.base + p);
    const csp = r.headers.get('content-security-policy') || '';
    const nonce = (csp.match(/'nonce-([^']+)'/) || [])[1];
    assert.ok(nonce, p);
    assert.match(await r.text(), new RegExp(`<script nonce="${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}">`));
  }
});

// --- 7. Uploads: a cap per member, limits enforced while reading, unsent ones cleared -----------------

const bytes = (n) => new Uint8Array(n).fill(65);
// A body sent in pieces with no Content-Length (chunked) that goes on until the server answers (at
// most 50 MB): the status the server answered with while it was still being sent.
function endless(url, { method = 'PUT', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers: { ...headers, 'Transfer-Encoding': 'chunked' } });
    let sent = 0;
    let done = false;
    req.on('response', (res) => {
      done = true;
      res.resume();
      resolve({ status: res.statusCode, sent });
      req.destroy();
    });
    req.on('error', (e) => (done ? null : reject(e)));
    const more = () => {
      if (done) return;
      if (sent > 50 * 1024 * 1024) return req.end();
      sent += 64 * 1024;
      if (req.write(bytes(64 * 1024))) setImmediate(more);
      else req.once('drain', more);
    };
    more();
  });
}

test('uploads: members have 2 GB each by default (an admin can change it); admins have no cap', async (t) => {
  const a = await account(t);
  assert.equal(uploadCapBytes(a.db, { id: a.priya, role: 'member' }), 2 * 1024 ** 3);
  assert.equal(uploadCapBytes(a.db, { id: a.owner, role: 'admin' }), Infinity);
  const admin = a.as(await a.login('owner@example.test'));
  const r = await admin.send('POST', '/admin/general/uploads', new URLSearchParams({ member_gb: '5' }).toString(), { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' });
  assert.equal(r.status, 303);
  assert.equal(uploadCapBytes(a.db, { id: a.priya, role: 'member' }), 5 * 1024 ** 3);
  assert.match(await (await admin.get('/admin/general')).text(), /name="member_gb"[^>]*value="5"/);
});

test('uploads: a member past their space is refused while the file is read, and nothing is left on disk', async (t) => {
  const a = await account(t);
  setMeta(a.db, 'upload_cap_member_gb', String(3000 / 1024 ** 3)); // 3000 bytes
  const task = await a.tasks.create({ brand: 'SC', title: 'Uploads', brief: 'x', start: false });
  const priya = a.as(await a.login('priya@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  const up = (who, n, p = `/t/${task.ref}/upload?name=a.txt`) => who.send('PUT', p, bytes(n), { 'Content-Type': 'text/plain' });
  assert.equal((await up(priya, 2000)).status, 200);
  const over = await up(priya, 2000);
  assert.equal(over.status, 413);
  assert.match((await over.json()).error, /upload space/);
  assert.equal((await up(priya, 2000, '/ask/upload?name=a.txt')).status, 413, 'the Ask box too');
  assert.equal(a.db.prepare('SELECT COUNT(*) n FROM files WHERE uploaded_by = ?').get(a.priya).n, 1);
  assert.equal(fs.readdirSync(path.join(a.filesDir, 'uploads')).length, 1, 'no partial file kept');
  assert.equal((await up(admin, 10000)).status, 200, 'an admin has no cap');
  // A body with no length that never ends: refused once the space is used, not read to the end.
  const r = await endless(`${a.base}/t/${task.ref}/upload?name=b.txt`, { headers: { cookie: priya.cookie, Origin: a.base, 'Content-Type': 'text/plain' } });
  assert.equal(r.status, 413);
  assert.ok(r.sent < 50 * 1024 * 1024, 'answered before the body ended');
});

test('uploads: the size limit is enforced while reading, for raw uploads and the share page, with no Content-Length', async (t) => {
  const a = await account(t, { app: { uploadMaxBytes: 100 * 1024, shareMaxBytes: 100 * 1024 } });
  const task = await a.tasks.create({ brand: 'SC', title: 'Uploads', brief: 'x', start: false });
  const admin = a.as(await a.login('owner@example.test'));
  const send = (method, p, type) => endless(a.base + p, { method, headers: { cookie: admin.cookie, Origin: a.base, 'Content-Type': type } });
  const raw = await send('PUT', `/t/${task.ref}/upload?name=big.bin`, 'application/octet-stream');
  assert.equal(raw.status, 413);
  assert.ok(raw.sent < 10 * 1024 * 1024, 'stopped near the limit, not read to the end');
  const share = await send('POST', '/share', 'multipart/form-data; boundary=x');
  assert.equal(share.status, 413);
  assert.ok(share.sent < 10 * 1024 * 1024);
  assert.equal(a.db.prepare("SELECT COUNT(*) n FROM files WHERE source = 'upload'").get().n, 0);
});

test('uploads: ones never sent are deleted after 24 hours; sent, recent and Send later ones are kept', async (t) => {
  const a = await account(t);
  const { Readable } = await import('node:stream');
  const task = await a.tasks.create({ brand: 'SC', title: 'Uploads', brief: 'x', start: false });
  const save = (name) => a.files.saveUpload({ name, mime: 'text/plain', stream: Readable.from([Buffer.from('hello')]), taskId: null, by: a.priya });
  const old = await save('old.txt');
  const recent = await save('recent.txt');
  const sent = await save('sent.txt');
  const later = await save('later.txt');
  const DAY = 24 * 3600 * 1000;
  for (const f of [old, sent, later]) a.db.prepare('UPDATE files SET created_at = ? WHERE id = ?').run(Date.now() - DAY - 60_000, f.id);
  a.files.claim([sent.id], a.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(task.ref).id);
  setupLater(a.db);
  a.db.prepare("INSERT INTO later (id, kind, files, due_at, created_at) VALUES ('l1', 'message', ?, ?, ?)").run(JSON.stringify([{ id: later.id, name: 'later.txt', kind: 'file' }]), Date.now() + DAY, Date.now());
  assert.equal(a.files.sweepUnsent(), 1);
  assert.equal(a.files.row(old.id), null);
  assert.equal(fs.existsSync(old.path), false);
  for (const f of [recent, sent, later]) assert.ok(a.files.row(f.id), f.name);
});

// --- 8. Connections: a saved key never goes to a new address; outbound calls are bounded ----------

// A throwaway local server: handler(req, res); answers its address and the requests it saw.
async function localServer(t, handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    handler(req, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return { url: `http://127.0.0.1:${srv.address().port}`, seen };
}

test('connections: when the address changes, the saved key is not reused; it must be given again', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const sent = [];
  const svc = { key: 'svc', name: 'Service', fields: [{ name: 'url', label: 'Service address', required: true }, { name: 'token', label: 'Service token', secret: true, required: true }], test: async (cfg) => (sent.push({ ...cfg }), { ok: true, message: 'ok' }) };
  const c = createConnections({ db: ctx.db, box: createSecretBox(crypto.randomBytes(32)), services: [svc], log: quiet });
  await c.connect('svc', { url: 'http://one.example', token: 'secret-1' });
  // Same address, key left blank: the saved one is kept.
  await c.connect('svc', { url: 'http://one.example', token: '' });
  assert.equal(c.config('svc').token, 'secret-1');
  // A new address with the key left blank: refused, and the saved key was sent nowhere.
  await assert.rejects(c.connect('svc', { url: 'http://two.example', token: '' }), /address changed/);
  assert.ok(!sent.some((x) => x.url === 'http://two.example'), 'the old key was not sent to the new address');
  assert.equal(c.config('svc').url, 'http://one.example');
  // Given again, it is kept.
  await c.connect('svc', { url: 'http://two.example', token: 'secret-2' });
  assert.equal(c.config('svc').token, 'secret-2');
  // The page says so beside the saved key.
  assert.match(JSON.stringify(c.view('svc')), /svc/);
});

test('outbound: connection tests do not follow redirects, time out, and cap what they read at 1 MB', async (t) => {
  const elsewhere = await localServer(t, (req, res) => res.end('{"ok":true}'));
  const redirect = await localServer(t, (req, res) => res.writeHead(302, { Location: `${elsewhere.url}/health` }).end());
  const huge = await localServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('x'.repeat(2 * 1024 * 1024));
  });
  const slow = await localServer(t, () => {});
  const r = await boundedFetch(`${redirect.url}/health`);
  assert.equal(r.status, 302);
  assert.equal(elsewhere.seen.length, 0, 'the redirect was not followed');
  await assert.rejects(boundedFetch(huge.url), /larger than/);
  await assert.rejects(boundedFetch(slow.url, {}, { timeoutMs: 200 }), /timeout|aborted/i);
  // The voice service's test, as the Connections page runs it: a redirect is a failure, not followed.
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const c = createConnections({ db: ctx.db, box: createSecretBox(crypto.randomBytes(32)), services: SERVICES, log: quiet });
  await assert.rejects(c.connect('voice', { url: redirect.url, token: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90' }), /answered 302/);
  assert.equal(elsewhere.seen.length, 0);
});

test('hermes client: answers and history are bounded, an endless event line is dropped, redirects are refused', async (t) => {
  const big = await localServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pad: 'x'.repeat(3 * 1024 * 1024) }));
  });
  const h = createHermes({ url: big.url, key: 'k', log: quiet, maxAnswerBytes: 1024 * 1024 });
  await assert.rejects(h.getRun('r1'), /larger than/);
  const redirect = await localServer(t, (req, res) => res.writeHead(302, { Location: `${big.url}/x` }).end());
  await assert.rejects(createHermes({ url: redirect.url, key: 'k', log: quiet }).getRun('r1'));
  assert.equal(big.seen.filter((u) => u === '/x').length, 0, 'not followed, so the key went nowhere else');
  // History: a session that never ends its pages stops at the cap.
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: i, role: 'user', content: 'x' }));
  const endlessHistory = await localServer(t, (req, res) => res.end(JSON.stringify({ data: rows })));
  await assert.rejects(createHermes({ url: endlessHistory.url, key: 'k', log: quiet, maxHistoryPages: 3 }).messages('s1'), /too long/);
  // Events: a line with no end is dropped, the events after it still arrive.
  const events = await localServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${'y'.repeat(3 * 1024 * 1024)}`);
    res.write('\n');
    res.end('data: {"event":"done"}\n\n');
  });
  const got = [];
  await createHermes({ url: events.url, key: 'k', log: quiet, maxLineBytes: 1024 * 1024 }).streamRun('r1', (e) => got.push(e), AbortSignal.timeout(5000));
  assert.deepEqual(got, [{ event: 'done' }]);
});

test('voice: the call to an https voice service goes over TLS', async (t) => {
  const first = [];
  const srv = net.createServer((s) => s.once('data', (b) => {
    first.push(b[0]);
    s.destroy();
  }));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.address().port;
  const dial = (url) => new Promise((resolve) => {
    const s = voiceSocket(new URL(url), () => s.write('GET /call HTTP/1.1\r\n\r\n'));
    s.on('error', () => {});
    s.on('close', resolve);
  });
  await dial(`https://127.0.0.1:${port}`);
  assert.equal(first[0], 0x16, 'a TLS handshake, not plain text');
  await dial(`http://127.0.0.1:${port}`);
  assert.equal(String.fromCharCode(first[1]), 'G', 'plain http stays plain');
});

// --- 9. Urgent answers: kept only until delivered or out of time; a code never lands in a task -----

function urgentService(t, extra = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const delivered = [];
  const reports = [];
  let at = Date.now();
  const u = createUrgent({ db: ctx.db, log: quiet, handoverMs: 20, now: () => at, deliver: async (task, text) => delivered.push(text), report: async (task, text) => reports.push(text), ...extra });
  t.after(() => u.stop());
  const stored = (id) => ctx.db.prepare('SELECT status, answer FROM urgent_asks WHERE id = ?').get(id);
  return { ...ctx, u, delivered, reports, stored, later: (ms) => (at += ms) };
}

test('urgent: a code handed to the waiting call is then cleared from the database; the row and status stay', async (t) => {
  const s = urgentService(t);
  const task = await s.tasks.create({ brand: 'SC', title: 'Sign in', brief: 'b', start: false });
  const r = s.u.raise({ ref: task.ref, kind: 'code', question: 'Bank code', expires_in_minutes: 5 });
  const waiting = s.u.wait(r.id, 30);
  await tick(10);
  s.u.answer(r.id, '482913');
  assert.equal((await waiting).answer, '482913', 'the asker gets it');
  assert.deepEqual(s.stored(r.id), { status: 'answered', answer: '[cleared]' });
  await tick(60);
  assert.ok(!s.delivered.join(' ').includes('482913'), 'nothing went to the task');
});

test('urgent: a code nobody was waiting for is not written into the task; the agent collects it once, then it is cleared', async (t) => {
  const s = urgentService(t);
  const task = await s.tasks.create({ brand: 'SC', title: 'Sign in', brief: 'b', start: false });
  const r = s.u.raise({ ref: task.ref, kind: 'code', question: 'Bank code', expires_in_minutes: 5 });
  s.u.answer(r.id, '771204');
  await tick(80);
  assert.equal(s.delivered.length, 1, 'the task is told it was answered');
  assert.ok(!s.delivered[0].includes('771204'), 'but not the code');
  assert.match(s.delivered[0], new RegExp(`urgent_wait.*${r.id}`));
  assert.equal(s.stored(r.id).answer, '771204', 'kept until the agent collects it');
  // A report on what was done with it never repeats the code either.
  await s.u.report(r.id, 'Signed in to the bank.');
  assert.ok(!s.reports.join(' ').includes('771204'));
  assert.equal((await s.u.wait(r.id, 0)).answer, '771204');
  assert.deepEqual(s.stored(r.id), { status: 'answered', answer: '[cleared]' });
});

test('urgent: an answer never collected is cleared once its time is up', async (t) => {
  const s = urgentService(t, { deliver: null });
  const r = s.u.raise({ kind: 'code', question: 'Routine code', expires_in_minutes: 5 });
  s.u.answer(r.id, '555111');
  assert.equal(s.stored(r.id).answer, '555111');
  s.later(6 * 60_000);
  s.u.expireDue();
  assert.deepEqual(s.stored(r.id), { status: 'answered', answer: '[cleared]' });
});

test('urgent: a tapped answer goes to the task as before, is kept for the action\'s report, and cleared once its time is up', async (t) => {
  const s = urgentService(t);
  const task = await s.tasks.create({ brand: 'SC', title: 'Approve', brief: 'b', start: false });
  const r = s.u.raise({ ref: task.ref, kind: 'confirm', question: 'Approve the login?', options: ['Approved', 'Not me'], expires_in_minutes: 5 });
  s.u.answer(r.id, 'Approved');
  await tick(80);
  assert.match(s.delivered[0], /Approved/);
  await s.u.report(r.id, 'Logged in.');
  assert.match(s.reports[0], /answered: Approved/);
  s.later(6 * 60_000);
  s.u.expireDue();
  assert.deepEqual(s.stored(r.id), { status: 'answered', answer: '[cleared]' });
});

// --- 10. A task's title shows only to who may see that task --------------------------------------

test('titles: a ref to a task the member cannot see stays a bare ref; admins see the title as before', async (t) => {
  const a = await account(t);
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Secret merger plan', brief: 'x', start: false });
  const seen = await a.tasks.create({ brand: 'SC', title: 'Open plan', brief: 'x', start: false });
  const text = `The plan is in ${hidden.ref}; see also ${seen.ref}.`;
  // As the pages draw a message, for whoever is looking.
  const asMember = withViewer({ id: a.priya, role: 'member' }, () => richText(text));
  assert.ok(!asMember.includes('Secret merger plan'), 'the hidden title does not show');
  assert.ok(asMember.includes(hidden.ref), 'its bare ref shows instead');
  assert.ok(asMember.includes('Open plan'), 'a task they can see still reads as its title');
  const asAdmin = withViewer({ id: a.owner, role: 'admin' }, () => richText(text));
  assert.ok(asAdmin.includes('Secret merger plan'), 'an admin sees the title as before');
  assert.equal(taskTitleByRef(a.db, hidden.ref), 'Secret merger plan', 'outside a request (the app itself) as before');
  // A worker's page title, likewise.
  assert.equal(withViewer({ id: a.priya, role: 'member' }, () => taskTitleByRef(a.db, hidden.ref)), null);
});

test('push tags: what a member\'s device is told is still open covers only what they may see', async (t) => {
  const sent = [];
  const sender = { setVapidDetails() {}, async sendNotification(sub, body) { sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) }); } };
  let notifier;
  const a = await account(t, { app: (ctx) => ({ notifier: (notifier = createNotifier({ db: ctx.db, telegram: null, baseUrl: 'https://app.test', vapid: { publicKey: 'p', privateKey: 'k' }, sender, log: quiet })) }) });
  const hidden = await a.tasks.create({ brand: 'HC', title: 'Hidden', brief: 'x', start: false });
  const seen = await a.tasks.create({ brand: 'SC', title: 'Seen', brief: 'x', start: false });
  for (const r of [hidden.ref, seen.ref]) a.tasks.update(r, { status: 'needs_you', needs: 'Which one?' });
  const u = a.db.prepare("INSERT INTO urgent_asks (task_id, kind, question, options, created_at, expires_at) VALUES (?, 'code', 'code?', '[]', ?, ?)").run(a.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(hidden.ref).id, Date.now(), Date.now() + 600_000).lastInsertRowid;
  const priya = a.as(await a.login('priya@example.test'));
  const admin = a.as(await a.login('owner@example.test'));
  const open = async (who) => (await (await who.get('/push/open', { Accept: 'application/json' })).json()).tags;
  const mine = await open(priya);
  assert.ok(mine.includes(seen.ref));
  assert.ok(!mine.includes(hidden.ref), 'no hidden task ref');
  assert.ok(!mine.includes(urgentTag(u)), 'no urgent request on a task they cannot see');
  const all = await open(admin);
  assert.ok(all.includes(hidden.ref) && all.includes(urgentTag(u)), 'an admin is told everything, as before');
  // A push to Priya's device carries her own open list; the owner's carries all of it.
  const sub = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'x', auth: 'y' } });
  a.db.prepare('INSERT INTO push_subs (endpoint, sub, created_at, user_id) VALUES (?, ?, ?, ?)').run(sub('priya').endpoint, JSON.stringify(sub('priya')), Date.now(), a.priya);
  a.db.prepare('INSERT INTO push_subs (endpoint, sub, created_at, user_id) VALUES (?, ?, ?, NULL)').run(sub('owner').endpoint, JSON.stringify(sub('owner')), Date.now());
  await notifier.testAlert?.(a.priya);
  await notifier.testAlert?.(null);
  const toPriya = sent.find((x) => x.endpoint.endsWith('/priya'));
  const toOwner = sent.find((x) => x.endpoint.endsWith('/owner'));
  assert.ok(toPriya && toOwner, 'both devices got a push');
  assert.ok(!toPriya.body.open.includes(hidden.ref));
  assert.ok(toPriya.body.open.includes(seen.ref));
  assert.ok(toOwner.body.open.includes(hidden.ref));
});

// --- 11. Secrets at rest: a strong master key, private files, backups without the key --------------

test('master key: a weak ENCRYPTION_KEY is refused at start with a clear message; a random one is taken', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-key-'));
  for (const weak of ['hunter2', 'correct horse battery staple', 'a'.repeat(200), '0123456789abcdef']) {
    assert.throws(() => loadMasterKey({ env: { ENCRYPTION_KEY: weak }, dir, log: quiet }), /ENCRYPTION_KEY is too weak.*32 random bytes/s, weak);
  }
  for (const strong of [crypto.randomBytes(32).toString('base64url'), crypto.randomBytes(32).toString('hex'), crypto.randomBytes(32).toString('base64')]) {
    assert.equal(loadMasterKey({ env: { ENCRYPTION_KEY: strong }, dir, log: quiet }).from, 'ENCRYPTION_KEY');
    assert.ok(keyStrengthBits(strong) >= 256);
  }
  // The one the app makes itself is 32 random bytes, kept readable by the app's user only, even
  // when the file was left readable by others.
  const made = loadMasterKey({ env: {}, dir, log: quiet });
  const file = path.join(dir, 'encryption.key');
  assert.equal(made.from, file);
  assert.ok(keyStrengthBits(fs.readFileSync(file, 'utf8').trim()) >= 256);
  fs.chmodSync(file, 0o644);
  loadMasterKey({ env: {}, dir, log: quiet });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('file modes: the data folder is 700 and the database, its journal and the key files 600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-data-'));
  fs.chmodSync(dir, 0o755);
  const names = ['techteamup.db', 'techteamup.db-wal', 'techteamup.db-shm', 'encryption.key', 'mcp.token', 'vapid.json', 'setup-code'];
  for (const n of names) fs.writeFileSync(path.join(dir, n), 'x', { mode: 0o644 });
  lockDown({ dir, db: path.join(dir, 'techteamup.db'), log: quiet });
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  for (const n of names) assert.equal(fs.statSync(path.join(dir, n)).mode & 0o777, 0o600, n);
});

test('backups: the database only, never its key; private files in a private folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sec2-bk-'));
  const dbPath = path.join(dir, 'data', 'techteamup.db');
  fs.mkdirSync(path.dirname(dbPath));
  const { db } = setup();
  db.exec(`VACUUM INTO '${dbPath}'`);
  const key = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(dir, 'data', 'encryption.key'), `${key}\n`, { mode: 0o600 });
  const out = path.join(dir, 'backups');
  execFileSync(process.execPath, [new URL('../scripts/backup.js', import.meta.url).pathname], { env: { ...process.env, DB_PATH: dbPath, BACKUP_DIR: out }, stdio: 'pipe' });
  const files = fs.readdirSync(out);
  assert.equal(files.length, 1);
  assert.match(files[0], /^techteamup-\d{14}\.db$/);
  assert.equal(fs.statSync(out).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(out, files[0])).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(path.join(out, files[0])).includes(key), 'the key is not in the backup');
});
