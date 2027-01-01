import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/server.js';
import { createConnections } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { createHelp, deviceOf, knownNames, pagePattern, parseWriteUp, plainWriteUp, reportBody, writeUpPrompt } from '../src/help.js';
import { scrub, scrubbedKinds } from '../src/scrub.js';
import { quiet, setup, until } from './helpers.js';

const CID = '6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const rigs = [];
after(() => rigs.forEach((s) => s.tasks.stop()));

// The relay as the app sees it: records what was posted, answers like the real one.
function fakeRelay({ fail = 0, status = 201 } = {}) {
  const posted = [];
  let n = 40;
  const fetchImpl = async (url, opts) => {
    if (fail > 0) {
      fail--;
      throw new TypeError('fetch failed');
    }
    const b = JSON.parse(opts.body);
    posted.push({ url, ...b });
    const num = ++n;
    const kind = b.kind === 'problem' ? 'issues' : 'discussions';
    return new Response(JSON.stringify(status < 300 ? { url: `https://github.com/tech-team-up/techteamup/${kind}/${num}`, number: num } : { error: 'Too many reports from your address in the last hour. Try again later.' }), { status });
  };
  return { posted, fetchImpl };
}

function rig({ reply = null, relay = fakeRelay(), files = null, relayUrl = 'https://relay.test' } = {}) {
  const s = setup();
  rigs.push(s);
  s.db.prepare("UPDATE users SET name = 'Priya Shah' WHERE id = (SELECT min(id) FROM users)").run();
  const adapter = reply === null ? { complete: null } : { complete: async (system, user) => (typeof reply === 'function' ? reply(system, user) : reply) };
  const help = createHelp({ db: s.db, adapter, files, relayUrl, version: '1.2.3', baseUrl: 'https://tasks.acme.example', names: { owner: 'Priya Shah', assistant: 'Hal' }, fetchImpl: relay.fetchImpl, log: quiet, pollMs: 5, retryMs: 20 });
  return { ...s, help, relay };
}

const WRITTEN = JSON.stringify({ title: 'Send button does nothing on a task', did: 'I opened a task and typed a message, then pressed Send.', happened: 'I expected the message to go. Nothing happened and the words stayed in the box.' });

test('scrub takes out emails, links, phones, keys, refs and the install’s own names', () => {
  const names = [{ text: 'Priya Shah', as: 'name' }, { text: 'Acme Widgets', as: 'workspace' }, { text: 'Spring Launch', as: 'project' }, { text: 'Hal', as: 'agent' }];
  const raw = 'Priya asked Hal on ABC-12 (Acme Widgets / Spring Launch) to email bob@acme.co.uk, call +44 20 7946 0958, see https://tasks.acme.example/t/ABC-12 and use sk-abcdefghijklmnop1234 from 10.0.0.12 on 2026-12-03.';
  const out = scrub(raw, { names });
  for (const leak of ['Priya', 'Hal', 'ABC-12', 'Acme', 'Spring', 'bob@', '7946', 'https://', 'sk-abc', '10.0.0.12']) assert.ok(!out.includes(leak), `${leak} left in: ${out}`);
  assert.match(out, /\[name\] asked \[agent\] on \[task\] \(\[workspace\] \/ \[project\]\)/);
  assert.match(out, /\[email\].*\[phone\].*\[link\].*\[secret\].*\[address\]/);
  assert.match(out, /2026-12-03/, 'a date is not a phone number');
  assert.deepEqual(scrubbedKinds(raw, out).sort(), ['address', 'agent', 'email', 'link', 'name', 'phone', 'project', 'secret', 'task', 'workspace']);
  assert.equal(scrub('Node.js v22 and the Overview page'), 'Node.js v22 and the Overview page', 'ordinary words stay');
});

test('the screen is sent as a pattern, never a ref, id or name', () => {
  assert.equal(pagePattern('https://x.example/t/ABC-1372?tab=files'), '/t/<task>');
  assert.equal(pagePattern('https://x.example/w/acme-widgets'), '/w/<name>');
  assert.equal(pagePattern('https://x.example/run/0123456789abcdef0123'), '/run/<id>');
  assert.equal(pagePattern('https://x.example/overview'), '/overview');
  assert.equal(deviceOf('Mozilla/5.0 (Linux; Android 14; Pixel 9) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', '412x915'), 'Chrome on Android, screen 412x915');
});

test('the agent’s write-up is read into the form’s sections; a broken reply is refused', () => {
  const w = parseWriteUp(`Here you go:\n${WRITTEN}`, 'problem');
  assert.equal(w.title, 'Send button does nothing on a task');
  assert.deepEqual(w.sections.map(([h]) => h), ['What you did', 'What you expected, and what happened instead']);
  assert.equal(parseWriteUp('{"title":"x"}', 'problem'), null, 'a missing section is not usable');
  assert.equal(parseWriteUp('not json', 'idea'), null);
  const body = reportBody({ ...w, page: '/t/<task>', version: '1.2.3', device: 'Chrome on Android', kind: 'problem' });
  assert.match(body, /### What you did\n\nI opened a task[\s\S]*### Version\n\n1\.2\.3[\s\S]*### Agent, device and browser\n\nChrome on Android[\s\S]*### Screen\n\n\/t\/<task>/);
  assert.match(writeUpPrompt({ kind: 'idea', words: 'x' }), /"job": .*"idea": /);
  assert.equal(plainWriteUp('question', 'How do I add a second agent?\nmore').title, 'How do I add a second agent?');
});

test('a problem is written up by the agent, cleaned and posted; the link comes back', async () => {
  let asked = '';
  const { help, relay, db } = rig({ reply: (sys, user) => ((asked = user), WRITTEN.replace('pressed Send.', 'pressed Send. Priya Shah saw it on ABC-9 at https://tasks.acme.example/t/ABC-9.')) });
  const r = help.submit({ kind: 'problem', message: 'send button broke when I messaged about the Acme launch', page: 'https://tasks.acme.example/t/ABC-9', viewport: '390x844', client_id: CID }, { userId: 1, userAgent: 'Mozilla/5.0 (iPhone) Safari/604.1' });
  assert.equal(r.status, 'writing');
  await until(() => help.one(r.id, 1).status === 'posted');
  const done = help.one(r.id, 1);
  assert.equal(done.post, 'Bug report');
  assert.match(done.url, /\/issues\/41$/);
  assert.equal(done.number, 41);
  assert.match(asked, /send button broke/, 'the agent saw their words');
  assert.match(asked, /\/t\/<task>/, 'and the screen as a pattern');
  const sent = relay.posted[0];
  assert.equal(sent.url, 'https://relay.test/api/report');
  assert.equal(sent.kind, 'problem');
  assert.equal(sent.version, '1.2.3');
  for (const leak of ['Priya', 'ABC-9', 'acme.example']) assert.ok(!sent.body.includes(leak) && !sent.title.includes(leak), `${leak} reached the relay`);
  assert.match(sent.body, /\[name\] saw it on \[task\] at \[link\]/);
  assert.match(sent.body, /### Agent, device and browser\n\nSafari on iOS, screen 390x844/);
  assert.equal(db.prepare('SELECT removed FROM help_reports WHERE id = ?').get(r.id).removed.split(',').sort().join(','), 'link,name,task');
  assert.deepEqual(help.mine(1).map((x) => x.id), [r.id]);
  assert.equal(help.one(r.id, 2), null, "someone else can't read it");
});

test('ideas and questions go as their own kinds; no agent write-up means their own words', async () => {
  const { help, relay } = rig({ reply: null });
  const a = help.submit({ kind: 'idea', message: 'Let me pin a task to the top of the list' }, { userId: 1 });
  const b = help.submit({ kind: 'question', message: 'Can two people share one workspace?' }, { userId: 1 });
  await until(() => help.one(a.id).status === 'posted' && help.one(b.id).status === 'posted');
  assert.deepEqual(relay.posted.map((p) => p.kind).sort(), ['idea', 'question']);
  const idea = relay.posted.find((p) => p.kind === 'idea');
  assert.equal(idea.title, 'Let me pin a task to the top of the list');
  assert.match(idea.body, /^### The job you couldn't do\n\nLet me pin a task/);
  assert.doesNotMatch(idea.body, /### Version/, 'the version section is for problems');
  assert.equal(help.one(a.id).post, 'Idea');
  assert.match(help.one(b.id).url, /discussions/);
});

test('an agent that fails twice still gets the report posted, in their words', async () => {
  let calls = 0;
  const { help, relay } = rig({ reply: () => (calls++, 'sorry, no') });
  const r = help.submit({ message: 'The overview page is blank on my phone' });
  await until(() => help.one(r.id).status === 'posted');
  assert.equal(calls, 2);
  assert.equal(relay.posted[0].title, 'The overview page is blank on my phone');
});

test('the relay not answering is tried again by itself; nothing is lost', async () => {
  const relay = fakeRelay({ fail: 2 });
  const { help } = rig({ reply: WRITTEN, relay });
  const r = help.submit({ message: 'Nothing happens on Send' });
  await until(() => help.one(r.id).status === 'posting' && /Trying again by itself/.test(help.one(r.id).error || ''));
  await until(() => help.one(r.id).status === 'posted');
  assert.equal(relay.posted.length, 1);
  assert.equal(help.one(r.id).error, null);
});

test('a refusal from the relay is shown, and Try again sends the same write-up', async () => {
  const relay = fakeRelay({ status: 422 });
  const { help } = rig({ reply: WRITTEN, relay });
  const r = help.submit({ message: 'Nothing happens on Send' });
  await until(() => help.one(r.id).status === 'failed');
  assert.match(help.one(r.id).error, /Too many reports/);
  const first = relay.posted.length;
  assert.equal(help.retry(r.id, null).id, r.id);
  await until(() => relay.posted.length === first + 1 && help.one(r.id).status === 'failed');
  assert.equal(relay.posted.at(-1).title, relay.posted[0].title, 'the same write-up, not a new one');
});

test('a retried send (same device id) never makes a second report; limits hold', async () => {
  const { help, db } = rig({ reply: WRITTEN });
  const a = help.submit({ message: 'Button does nothing', client_id: CID });
  const b = help.submit({ message: 'Button does nothing', client_id: CID });
  assert.equal(a.id, b.id);
  assert.equal(db.prepare('SELECT count(*) n FROM help_reports').get().n, 1);
  assert.throws(() => help.submit({ message: 'x' }), { status: 422 });
  assert.throws(() => help.submit({ message: 'y'.repeat(5001) }), { status: 422 });
  for (let i = 0; i < 9; i++) help.submit({ message: `report number ${i}` });
  assert.throws(() => help.submit({ message: 'one more please' }), { status: 429 });
});

test('a voice note is typed up first, then written up; the recording is dropped', async () => {
  const rows = new Map([['f1', { id: 'f1', source: 'upload', task_id: null, uploaded_by: 1, transcript_status: 'pending' }]]);
  const dropped = [];
  const files = { row: (id) => rows.get(id) || null, discard: (id) => dropped.push(id) };
  let asked = '';
  const { help } = rig({ reply: (s, u) => ((asked = u), WRITTEN), files });
  const r = help.submit({ kind: 'problem', message: '', voice: 'f1' }, { userId: 1 });
  assert.equal(r.status, 'typing');
  rows.set('f1', { id: 'f1', source: 'upload', task_id: null, uploaded_by: 1, transcript_status: 'done', transcript: 'When I press send nothing happens' });
  await until(() => help.one(r.id).status === 'posted');
  assert.match(asked, /When I press send nothing happens/);
  assert.deepEqual(dropped, ['f1']);
  // a note that can't be typed up says so, in words they can act on
  rows.set('f2', { id: 'f2', source: 'upload', task_id: null, uploaded_by: null, transcript_status: 'off' });
  const r2 = help.submit({ message: '', voice: 'f2' });
  await until(() => help.one(r2.id).status === 'failed');
  assert.match(help.one(r2.id).error, /aren't typed up on this install/);
});

test('trying again waits for a note still being typed up, and goes without one only when it can never be', async () => {
  const note = (id, transcript_status, transcript = null) => ({ id, source: 'upload', task_id: null, uploaded_by: null, transcript_status, transcript });
  const rows = new Map();
  const files = { row: (id) => rows.get(id) || null, discard: (id) => rows.delete(id) };
  const { help, db } = rig({ reply: (s, u) => JSON.stringify({ title: 'A report', did: u, happened: u }), files });
  const failed = async (id, status) => {
    rows.set(id, note(id, status));
    const r = help.submit({ message: 'Typed part', voice: id });
    db.prepare("UPDATE help_reports SET status = 'failed' WHERE id = ?").run(r.id);
    return help.one(r.id);
  };
  const lost = await failed('f1', 'failed');
  await until(() => /couldn't be typed up/.test(help.one(lost.id).error || ''));
  assert.deepEqual([help.one(lost.id).note_lost, help.one(lost.id).typed], [true, true]);
  help.retry(lost.id, null);
  await until(() => help.one(lost.id).status === 'posted');
  assert.equal(db.prepare('SELECT words FROM help_reports WHERE id = ?').get(lost.id).words, 'Typed part');
  // Still being typed up: trying again keeps waiting for it.
  db.prepare("INSERT INTO help_reports (kind, words, voice_file, status, created_at) VALUES ('problem', 'Typed part', 'f2', 'failed', ?)").run(Date.now());
  const { id } = db.prepare("SELECT id FROM help_reports WHERE voice_file = 'f2'").get();
  rows.set('f2', note('f2', 'pending'));
  assert.equal(help.one(id).note_lost, undefined);
  help.retry(id, null);
  rows.set('f2', note('f2', 'done', 'Spoken part'));
  await until(() => help.one(id).status === 'posted');
  assert.equal(db.prepare('SELECT words FROM help_reports WHERE id = ?').get(id).words, 'Spoken part\n\nTyped part');
});

test('the microphone shows wherever voice notes are typed up, also where that was connected before there was a choice of service', async (t) => {
  const { db, tasks, adapter } = setup();
  const box = createSecretBox(crypto.randomBytes(32));
  createConnections({ db, box, log: quiet }).importEnv({ TRANSCRIBE_URL: 'http://127.0.0.1:3141', TRANSCRIBE_TOKEN: 'tt' });
  db.prepare("UPDATE connections SET settings = json_remove(settings, '$.provider')").run(); // saved before services had names
  const connections = createConnections({ db, box, log: quiet });
  const help = createHelp({ db, adapter, files: null, relayUrl: 'https://relay.test', version: 'dev', log: quiet });
  const s = createApp({ db, tasks, adapter, labeller: null, ask: null, connections, help, mcpToken: 'x', log: quiet }).listen(0, '127.0.0.1');
  t.after(() => {
    s.closeAllConnections();
    s.close();
    tasks.stop();
  });
  await new Promise((r) => s.once('listening', r));
  const voice = async () => /help\.js" data-voice="(\d)"/.exec(await (await fetch(`http://127.0.0.1:${s.address().port}/`)).text())?.[1];
  assert.equal(connections.config('transcribe').provider, undefined);
  assert.equal(await voice(), '1');
  connections.disconnect('transcribe');
  assert.equal(await voice(), '0');
});

test('reports mid-way when the app stopped carry on at start', async () => {
  const { help, db } = rig({ reply: WRITTEN });
  db.prepare("INSERT INTO help_reports (kind, words, status, created_at) VALUES ('problem', 'Lists flicker on reload', 'writing', ?)").run(Date.now());
  assert.equal(help.resume(), 1);
  await until(() => db.prepare("SELECT status FROM help_reports WHERE words = 'Lists flicker on reload'").get().status === 'posted');
});

test('knownNames reads people, agents, workspaces, projects and the site', () => {
  const { db } = rig();
  const got = knownNames(db, { owner: 'Priya Shah', assistant: 'Hal', baseUrl: 'https://tasks.acme.example' });
  const as = (kind) => got.filter((n) => n.as === kind).map((n) => n.text);
  assert.ok(as('name').includes('Priya Shah'));
  assert.ok(as('agent').includes('Hal'));
  assert.ok(as('workspace').length > 0, 'the seed workspaces');
  assert.deepEqual(as('site'), ['tasks.acme.example']);
});

test('every page carries the Help & feedback button and the API answers; off = no button', async () => {
  const { db, tasks, adapter, help } = rig({ reply: WRITTEN });
  const app = createApp({ db, tasks, adapter, labeller: null, ask: null, help, voiceTyped: () => true, mcpToken: 'x', log: quiet });
  const srv = app.listen(0);
  try {
    const base = `http://127.0.0.1:${srv.address().port}`;
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<div class="side-foot">(?:(?!<\/div>).)*<button type="button" class="help-btn" data-help-open[^>]*>.*?Help &amp; feedback<\/span><\/button>/, 'the sidebar has its button in the foot, where Account is');
    assert.match(html, /<button type="button" class="menu-link menu-help" data-help-open>/, 'and heads the Account menu on phones');
    assert.match(html, /<script type="module" src="\/static\/v\/dev\/help\.js" data-voice="1"><\/script>/);
    const r = await fetch(`${base}/api/help`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'idea', message: 'Group tasks by week', client_id: CID }) });
    assert.equal(r.status, 201);
    const j = await r.json();
    await until(async () => (await (await fetch(`${base}/api/help/${j.id}`)).json()).status === 'posted');
    const list = await (await fetch(`${base}/api/help`)).json();
    assert.equal(list.reports[0].post, 'Idea');
    assert.match(list.reports[0].url, /discussions/);
    assert.equal((await fetch(`${base}/api/help`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":""}' })).status, 422);
    assert.equal((await fetch(`${base}/api/help/99999`)).status, 404);
  } finally {
    srv.close();
  }
  const off = rig({ relayUrl: 'off' });
  assert.equal(off.help.enabled, false);
  const app2 = createApp({ db: off.db, tasks: off.tasks, adapter: off.adapter, labeller: null, ask: null, help: off.help, mcpToken: 'x', log: quiet });
  const srv2 = app2.listen(0);
  try {
    const b2 = `http://127.0.0.1:${srv2.address().port}`;
    assert.doesNotMatch(await (await fetch(`${b2}/`)).text(), /data-help-open|help\.js/);
    assert.equal((await fetch(`${b2}/api/help`)).status, 404);
  } finally {
    srv2.close();
  }
});
