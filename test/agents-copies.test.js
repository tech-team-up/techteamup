import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHermesAgent, HERMES_CONNECTION } from '../src/agents/hermes/index.js';
import { copyAddresses } from '../src/agents/hermes/copies.js';
import { createConnections } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { createSlots } from '../src/slots.js';
import { openDb } from '../src/db.js';
import { quiet } from './helpers.js';

// One Hermes Agent run as several copies: conversations are shared out by load and stay where they
// were made, every call about one goes to its copy, and an install with one Hermes is as before.

const A = 'http://a.test:1';
const B = 'http://b.test:2';
const C = 'http://c.test:3';

// Stand-in Hermes servers by address, each with its own sessions and runs, as real copies have.
function servers(...urls) {
  const s = new Map(urls.map((u, i) => [u, { pid: 100 + i, active: 0, state: 'running', up: true, sessions: new Map(), runs: new Map(), calls: [] }]));
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (full, opts = {}) => {
    const u = new URL(full);
    const h = s.get(u.origin);
    if (!h?.up) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    if (opts.headers?.Authorization !== 'Bearer k') return json(401, { error: 'unauthorized' });
    const body = opts.body ? JSON.parse(opts.body) : null;
    h.calls.push(`${opts.method || 'GET'} ${u.pathname}`);
    if (u.pathname === '/health/detailed') return json(200, { pid: h.pid, active_agents: h.active, gateway_state: h.state });
    if (u.pathname === '/api/sessions' && opts.method === 'POST') {
      if (h.sessions.has(body.id)) return json(409, { error: { code: 'session_exists' } });
      h.sessions.set(body.id, []);
      return json(200, { session: { id: body.id } });
    }
    if (u.pathname === '/api/sessions') return json(200, { data: h.children || [] });
    if (u.pathname === '/v1/runs') {
      if (!h.sessions.has(body.session_id)) return json(404, { error: { code: 'session_not_found' } });
      const id = `run_${h.pid}_${h.runs.size + 1}`;
      h.runs.set(id, body.session_id);
      return json(202, { run_id: id });
    }
    const run = u.pathname.match(/^\/v1\/runs\/([^/]+)(?:\/(\w+))?$/);
    if (run) {
      if (!h.runs.has(run[1])) return json(404, { error: 'no such run' });
      if (run[2] === 'events') return new Response(`data: ${JSON.stringify({ event: 'subagent.start', session_id: `child-${h.pid}` })}\n\n`);
      return json(200, { status: 'running', on: u.origin });
    }
    const ses = u.pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(\w+))?$/);
    if (ses) {
      if (!h.sessions.has(ses[1]) && ses[1] !== `child-${h.pid}`) return json(404, { error: { code: 'session_not_found' } });
      if (ses[2] === 'fork') { h.sessions.set(body.id, []); return json(200, { session: { id: body.id } }); }
      if (ses[2] === 'messages') return json(200, { data: [{ id: 1, role: 'user', content: `held by ${u.origin}` }] });
      return json(200, { session: { id: ses[1], on: u.origin } });
    }
    return json(404, {});
  };
  return { s, fetchImpl, at: (u) => s.get(u) };
}
const agent = (net, db, copies = '') => createHermesAgent({ env: { AGENT_URL: A, AGENT_KEY: 'k' }, fetchImpl: net.fetchImpl, log: quiet, db, settings: { copies } });

test('with no other copy every call goes straight to the one Hermes, and nothing is written down', async () => {
  const net = servers(A);
  const db = openDb(':memory:');
  const h = agent(net, db);
  await h.createSession('One', { id: 'ses-1' });
  const run = await h.startRun({ input: 'x', sessionId: 'ses-1' });
  assert.equal((await h.getRun(run)).on, A);
  assert.ok(!net.at(A).calls.includes('GET /health/detailed'), 'its load is never asked');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_copy_sessions').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM agent_copy_runs').get().n, 0);
});

test('new conversations go to the least busy copy and everything about one stays with it', async () => {
  const net = servers(A, B, C);
  const db = openDb(':memory:');
  net.at(A).active = 6;
  net.at(B).active = 2;
  const h = agent(net, db, `${B}, ${C}/`);
  const where = async (id) => (await h.session(id)).on;
  await h.createSession('t', { id: 'ses-1' });
  assert.equal(await where('ses-1'), C, 'nothing going on there');
  // Three at the same moment: each counts towards the next one's choice before its copy reports it.
  await h.createSession('t', { id: 'ses-2' });
  await h.createSession('t', { id: 'ses-3' });
  await h.createSession('t', { id: 'ses-4' });
  assert.deepEqual([await where('ses-2'), await where('ses-3'), await where('ses-4')], [C, B, C]);
  const run = await h.startRun({ input: 'x', sessionId: 'ses-3' });
  assert.ok(net.at(B).runs.has(run));
  assert.equal((await h.getRun(run)).on, B);
  assert.equal(await h.instanceId(run), net.at(B).pid, 'a restart of that copy is told apart from the others');
  assert.equal((await h.messages('ses-3'))[0].content, `held by ${B}`);
  await h.forkSession('ses-3', { id: 'ses-fork' });
  assert.equal(await where('ses-fork'), B, 'a copy of a conversation is made beside it');
  // A helper started in the run is read from the same copy.
  await h.streamRun(run, () => {}, new AbortController().signal);
  assert.equal(await where(`child-${net.at(B).pid}`), B);
  // The app starts again: the same conversations are where they were.
  const again = agent(net, db, `${B} ${C}`);
  assert.equal((await again.session('ses-3')).on, B);
  assert.equal((await again.getRun(run)).on, B);
});

test('a conversation from before there were copies stays on the first Hermes, and a retry never moves one', async () => {
  const net = servers(A, B);
  const db = openDb(':memory:');
  await agent(net, db).createSession('old', { id: 'old-1' });
  net.at(A).active = 9;
  const h = agent(net, db, B);
  const run = await h.startRun({ input: 'x', sessionId: 'old-1' });
  assert.ok(net.at(A).runs.has(run));
  net.at(B).active = 20;
  await h.createSession('t', { id: 'ses-a' });
  net.at(B).active = 0;
  await h.createSession('t', { id: 'ses-a' });
  assert.ok(net.at(A).sessions.has('ses-a') && !net.at(B).sessions.has('ses-a'));
});

test('a copy that is down or shutting down gets nothing new, and the others carry on', async () => {
  const net = servers(A, B, C);
  const h = agent(net, openDb(':memory:'), `${B} ${C}`);
  net.at(A).active = 5;
  net.at(B).up = false;
  net.at(C).state = 'draining';
  await h.createSession('t', { id: 'ses-1' });
  assert.ok(net.at(A).sessions.has('ses-1'));
  net.at(C).state = 'running';
  await h.createSession('t', { id: 'ses-2' });
  assert.ok(net.at(C).sessions.has('ses-2'));
  assert.deepEqual(await h.children(), [], 'a copy that is down does not hide the others');
  // Work already on a copy waits for that copy rather than starting again elsewhere.
  net.at(B).up = true;
  net.at(A).active = net.at(C).active = 50;
  await h.createSession('t', { id: 'ses-3' });
  net.at(B).up = false;
  await assert.rejects(h.messages('ses-3'), (e) => e.unreachable === true);
});

test('the copies change while the app runs', async () => {
  const net = servers(A, B);
  const h = agent(net, openDb(':memory:'));
  net.at(A).active = 3;
  h.configure({ url: A, key: 'k', copies: B });
  await h.createSession('t', { id: 'ses-1' });
  assert.ok(net.at(B).sessions.has('ses-1'));
  h.configure({ url: A, key: 'k', copies: '' });
  await h.createSession('t', { id: 'ses-2' });
  assert.ok(net.at(A).sessions.has('ses-2'));
});

test('connecting: every copy is checked, and two addresses for one Hermes are refused', async () => {
  assert.deepEqual(copyAddresses(` ${B}/,\n${C} ${B} ${A}`, A), [B, C]);
  const net = servers(A, B);
  const check = (copies, key = 'k') => HERMES_CONNECTION.test({ url: A, key, copies }, { fetchImpl: net.fetchImpl });
  assert.match((await check('')).message, /^Hermes answered/);
  assert.equal((await check(B)).message, 'Hermes answered on all 2 copies.');
  net.at(B).pid = net.at(A).pid;
  assert.match((await check(B)).message, /is the same Hermes as/);
  net.at(B).up = false;
  const down = await check(B);
  assert.equal(down.ok, false);
  assert.match(down.message, /The copy at http:\/\/b\.test:2 did not answer/);
});

test('adding a copy asks for the key again: a saved key is never sent to a new address', async () => {
  const db = openDb(':memory:');
  const net = servers(A, B);
  const c = createConnections({ db, box: createSecretBox(Buffer.alloc(32, 1)), log: quiet });
  c.define({ key: 'agent:main', name: 'Assistant', gives: '', ...HERMES_CONNECTION, test: (cfg) => HERMES_CONNECTION.test(cfg, { fetchImpl: net.fetchImpl }) });
  await c.connect('agent:main', { url: A, key: 'k' });
  await assert.rejects(c.connect('agent:main', { url: A, key: '', copies: B }), /needed again/);
  assert.equal(net.at(B).calls.length, 0);
  await assert.rejects(c.connect('agent:main', { url: A, key: 'k', copies: 'b.test' }), /each should be a web address/);
  await c.connect('agent:main', { url: A, key: 'k', copies: B });
  // Unchanged, or one taken away: the saved key does.
  await c.connect('agent:main', { url: A, key: '', copies: B });
  await c.connect('agent:main', { url: A, key: '', copies: '' });
  assert.equal(c.config('agent:main').copies, '');
});

test("each copy's report ends only its own helpers", () => {
  const slots = createSlots({ db: openDb(':memory:'), holders: () => [], log: quiet });
  slots.helperBeat({ source: 'main#a', live: ['help-a'] });
  slots.helperBeat({ source: 'main#b', live: ['help-b'] });
  slots.helperBeat({ source: 'main#a', live: ['help-a'] });
  assert.equal(slots.helpersHeld(), 2);
  slots.helperBeat({ source: 'main#b', live: [] });
  assert.deepEqual(slots.helperList().map((x) => x.sessionId), ['help-a']);
});

test('one copy down: helpers on the others are still seen, and where a conversation is can be asked', async () => {
  const net = servers(A, B);
  const db = openDb(':memory:');
  net.at(A).active = 5;
  const h = agent(net, db, B);
  await h.createSession('t', { id: 'ses-b' });
  assert.deepEqual([h.placeOf('ses-b'), h.placeOf('ses-old')], [B, '']);
  net.at(B).children = [{ id: 'child-101', parent_session_id: 'ses-b' }];
  net.at(A).up = false;
  assert.deepEqual((await h.children()).map((c) => c.id), ['child-101'], 'the first copy down does not hide the rest');
  net.at(B).up = false;
  await assert.rejects(h.children(), 'nobody answers: an outage');
});

test('taking out a copy that is still working is said first; the same change saved again goes through', async () => {
  const net = servers(A, B, C);
  const db = openDb(':memory:');
  let at = 1_000_000;
  const conns = createConnections({ db, box: createSecretBox(Buffer.alloc(32, 1)), log: quiet, fetchImpl: net.fetchImpl, now: () => at, services: [{ key: 'h', name: 'H', ...HERMES_CONNECTION }] });
  await conns.connect('h', { url: A, key: 'k', copies: `${B} ${C}` });
  net.at(B).active = 2;
  await assert.rejects(conns.connect('h', { url: A, copies: C }), /still going on at http:\/\/b\.test:2 \(2\)/);
  assert.equal(conns.config('h').copies, `${B} ${C}`, 'nothing kept yet');
  at += 11 * 60_000;
  await assert.rejects(conns.connect('h', { url: A, copies: C }), /still going on/, 'said again when it was a while ago');
  await conns.connect('h', { url: A, copies: C });
  assert.equal(conns.config('h').copies, C);
  await conns.connect('h', { url: A, copies: '' }); // C has nothing going on
  await conns.connect('h', { url: A, key: 'k', copies: B });
  net.at(B).up = false;
  await conns.connect('h', { url: A, copies: '' }); // down: nothing to wait for
  assert.equal(conns.config('h').copies, '');
});
