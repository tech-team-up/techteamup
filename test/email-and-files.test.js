import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, linkOf, makeLink, setOwner } from '../src/auth.js';
import { createConnections, SERVICES } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { createNotifier } from '../src/notify.js';
import { createFiles } from '../src/files.js';
import { createMailer, mailBody } from '../src/mail.js';
import { savePrefs } from '../src/prefs.js';
import { connectionsPage, loginPage, settingsPage } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// Every outside service is an option an admin sets up in Connections, shown before it is set up:
// Email (alerts by email, Forgot password, invites) and the Agent's files, plus the add-ons that stay
// in the env file, listed so they are known.

const PW = 'correct horse battery staple';
const box = () => createSecretBox(crypto.randomBytes(32));

// A stand-in mail server: what nodemailer's transport does, kept in memory.
function fakeSmtp({ user = 'mailer', pass = 'right-password', refuseFrom = '' } = {}) {
  const sent = [];
  const make = (opts) => ({
    async verify() {
      if (opts.host === 'nowhere.test') throw Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.test'), { code: 'EDNS' });
      if (opts.auth?.user !== user || opts.auth?.pass !== pass) throw Object.assign(new Error('535 5.7.8 Authentication failed'), { code: 'EAUTH' });
      return true;
    },
    async sendMail(m) {
      if (refuseFrom && m.from.address === refuseFrom) throw new Error('550 sender not allowed');
      sent.push({ ...m, opts });
      return { messageId: `<${sent.length}@test>` };
    },
    close() {},
  });
  return { make, sent };
}
const EMAIL = { host: 'smtp.example.test', port: '587', security: 'starttls', username: 'mailer', password: 'right-password', from: 'tasks@example.test', from_name: 'Acme tasks' };

test('Email connection: signs in live, sends the admin a test email, and says why when it cannot', async () => {
  const smtp = fakeSmtp();
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet, smtp: smtp.make });
  assert.deepEqual(SERVICES.map((s) => s.key), ['telegram', 'email', 'files', 'voice', 'transcribe']);
  await assert.rejects(c.connect('email', { ...EMAIL, password: 'wrong' }, { ctx: { to: 'owner@example.test' } }), /smtp\.example\.test did not accept that username and password/);
  await assert.rejects(c.connect('email', { ...EMAIL, host: 'nowhere.test' }), /Could not find a mail server called nowhere\.test/);
  await assert.rejects(c.connect('email', { ...EMAIL, from: 'not an address' }), /Send from must be an email address/);
  const r = await c.connect('email', EMAIL, { ctx: { to: 'owner@example.test' } });
  assert.equal(r.message, 'Signed in to smtp.example.test and sent a test email to owner@example.test.');
  const m = smtp.sent[0];
  assert.deepEqual(m.from, { name: 'Acme tasks', address: 'tasks@example.test' });
  assert.equal(m.to, 'owner@example.test');
  assert.equal(m.subject, 'TechTeamUp test email');
  assert.match(m.html, /Email from TechTeamUp works/);
  assert.match(m.text, /Email from TechTeamUp works/);
  assert.equal(m.opts.requireTLS, true);
  assert.equal(m.opts.port, 587);
  assert.doesNotMatch(JSON.stringify(c.view('email')), /right-password/);
  // Signed in but the provider won't send from that address: said, and nothing saved.
  const picky = fakeSmtp({ refuseFrom: 'other@example.test' });
  const c2 = createConnections({ db: setup().db, box: box(), log: quiet, smtp: picky.make });
  await assert.rejects(c2.connect('email', { ...EMAIL, from: 'other@example.test' }, { ctx: { to: 'a@example.test' } }), /would not send from other@example\.test/);
  assert.equal(c2.on('email'), false);
});

test('mailer: sends through the connection as it is now, never throws; every email has a designed and a plain part', async () => {
  const smtp = fakeSmtp();
  let cfg = null;
  const errors = [];
  const mailer = createMailer({ settings: () => cfg, make: smtp.make, log: { log() {}, error: (e) => errors.push(e) } });
  assert.equal(mailer.on, false);
  assert.equal(await mailer.send({ to: 'a@example.test', subject: 'x', text: 'x' }), false);
  cfg = EMAIL;
  assert.equal(mailer.on, true);
  assert.equal(await mailer.send({ to: 'a@example.test', subject: 'Hi', ...mailBody({ heading: 'Hello <there>', lines: ['One & two'], button: { label: 'Open', url: 'https://app.test/t/SC-1' } }) }), true);
  assert.match(smtp.sent[0].html, /Hello &lt;there&gt;[\s\S]*One &amp; two[\s\S]*href="https:\/\/app\.test\/t\/SC-1"/);
  assert.match(smtp.sent[0].text, /Hello <there>\n\nOne & two\n\nOpen: https:\/\/app\.test\/t\/SC-1/);
  cfg = { ...EMAIL, password: 'wrong' };
  const bad = createMailer({ settings: () => cfg, make: () => ({ sendMail: async () => { throw new Error('535 auth'); } }), log: { log() {}, error: (e) => errors.push(e) } });
  assert.equal(await bad.send({ to: 'someone@example.test', subject: 'x', text: 'x' }), false);
  assert.match(errors.at(-1), /email to s\*\*\*@example\.test failed: 535 auth/);
});

test('alerts by email: to the owner\'s sign-in address when push is not reaching them (or always), never when off', async () => {
  const { db } = setup();
  await setOwner(db, 'owner@example.test', PW);
  const mails = [];
  const mailer = { on: true, send: async (m) => (mails.push(m), true) };
  const sender = { setVapidDetails() {}, async sendNotification() {} };
  const n = createNotifier({ db, telegram: { on: false, send: async () => false }, mailer, baseUrl: 'https://app.test', vapid: { publicKey: 'pk', privateKey: 'sk' }, sender, log: quiet });
  const task = { ref: 'SC-1', title: 'Pick a colour', status: 'needs_you', needs: 'Blue or green?' };
  assert.equal(await n.alert(task), 'email');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'owner@example.test');
  assert.equal(mails[0].subject, 'Needs you: Pick a colour');
  assert.match(mails[0].html, /Pick a colour needs you[\s\S]*Blue or green\?[\s\S]*href="https:\/\/app\.test\/t\/SC-1"[^>]*>Open the task</);
  // Push working: 'backup' sends no email; 'always' does; 'off' never.
  n.subscribe({ endpoint: 'https://fcm.googleapis.com/fcm/send/1', keys: { p256dh: 'a', auth: 'b' } });
  await n.alert(task);
  assert.equal(await n.alert(task), 'push');
  const before = mails.length;
  savePrefs(db, null, { alerts: { needs: true, review: true, messages: true }, email: { when: 'always' } });
  await n.alert({ ...task, status: 'review', summary: 'Blue it is' });
  assert.equal(mails.length, before + 1);
  assert.equal(mails.at(-1).subject, 'Ready for review: Pick a colour');
  savePrefs(db, null, { alerts: { needs: true, review: true, messages: true }, email: { when: 'off' } });
  await n.alert(task);
  assert.equal(mails.length, before + 1);
  // Test alert from My settings reaches email when it is on for them.
  savePrefs(db, null, { alerts: { needs: true, review: true, messages: true }, email: { when: 'always' } });
  assert.equal((await n.testAlert(null)).email, true);
  assert.equal(mails.at(-1).subject, 'TechTeamUp test alert');
  // No Email connection: nothing emailed, whatever the setting.
  const n2 = createNotifier({ db, telegram: { on: false, send: async () => false }, mailer: { on: false, send: async (m) => (mails.push(m), true) }, baseUrl: 'https://app.test', vapid: {}, sender, log: quiet });
  const had = mails.length;
  await n2.alert(task);
  assert.equal(mails.length, had);
});

async function serve(t, { mailer = null } = {}) {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  await setOwner(ctx.db, 'owner@example.test', PW);
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 1 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mailer, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base, ...headers }, body: new URLSearchParams(body) });
  return { ...ctx, base, post };
}
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('not in time');
};

test('Forgot password with Email: one link, an hour, one use; the answer never says whether the email has a login', async (t) => {
  const mails = [];
  const s = await serve(t, { mailer: { on: true, send: async (m) => (mails.push(m), true) } });
  assert.match(await (await fetch(`${s.base}/login`)).text(), /<a href="\/forgot">Forgot your password\?<\/a>/);
  assert.equal((await s.post('/forgot', { email: 'owner@example.test' }, { Origin: 'https://evil.test' })).status, 403);
  const nobody = await (await s.post('/forgot', { email: 'nobody@example.test' })).text();
  const owner = await (await s.post('/forgot', { email: 'OWNER@example.test' })).text();
  const same = (h, e) => h.replace(e, 'X').replace(/nonce="[^"]+"/g, '');
  assert.equal(same(nobody, 'nobody@example.test'), same(owner, 'owner@example.test'), 'the same answer either way');
  const m = await waitFor(() => mails[0]);
  assert.equal(mails.length, 1, 'only the real login gets an email');
  assert.equal(m.to, 'owner@example.test');
  assert.equal(m.subject, 'Reset your TechTeamUp password');
  const url = m.text.match(/Set a new password: (\S+)/)[1];
  const token = url.split('/reset/')[1];
  assert.ok(linkOf(s.db, token));
  assert.match(await (await fetch(`${s.base}/reset/${token}`)).text(), /Set a new password[\s\S]*For owner@example\.test/);
  assert.equal((await s.post(`/reset/${token}`, { password: 'a brand new password', again: 'something else entirely' })).status, 400);
  assert.equal((await s.post(`/reset/${token}`, { password: 'short', again: 'short' })).status, 400);
  const done = await s.post(`/reset/${token}`, { password: 'a brand new password', again: 'a brand new password' });
  assert.equal(done.status, 303);
  assert.match(done.headers.get('set-cookie'), /ttu_session=/);
  assert.equal((await s.post(`/reset/${token}`, { password: 'another new password', again: 'another new password' })).status, 400, 'one use');
  assert.equal((await s.post('/login', { email: 'owner@example.test', password: PW })).status, 401, 'the old password is gone');
  assert.equal((await s.post('/login', { email: 'owner@example.test', password: 'a brand new password' })).status, 303);
  // An hour, then the link is dead.
  const old = makeLink(s.db, 1, 'reset', Date.now() - 61 * 60_000);
  assert.equal(linkOf(s.db, old), null);
  // Too many asks: refused for a while.
  for (let i = 0; i < 3; i++) await s.post('/forgot', { email: 'owner@example.test' });
  assert.equal((await s.post('/forgot', { email: 'owner@example.test' })).status, 429);
});

test('without Email the sign-in page says who can reset a password, and Forgot password explains it needs Email', async (t) => {
  const s = await serve(t);
  assert.match(await (await fetch(`${s.base}/login`)).text(), /Forgot your password\? Ask an admin to set a new one \(Admin settings, People\)\./);
  const page = await (await fetch(`${s.base}/forgot`)).text();
  assert.match(page, /Ask an admin of this workspace to set a new one for you[\s\S]*Emailed reset links need Email connected/);
  assert.equal((await s.post('/forgot', { email: 'owner@example.test' })).status, 400);
});

test('invites: with Email an admin adds someone without a password and they set their own; without it a password is needed', async (t) => {
  const mails = [];
  const s = await serve(t, { mailer: { on: true, send: async (m) => (mails.push(m), true) } });
  const cookie = (await s.post('/login', { email: 'owner@example.test', password: PW })).headers.get('set-cookie').split(';')[0];
  const people = await (await fetch(`${s.base}/admin/people`, { headers: { cookie } })).text();
  assert.match(people, /Password <i>\(optional\)<\/i>[\s\S]*Leave the password blank and they get an email with a link to set their own \(it works for a week\)\. If you set one, share it with them yourself\./);
  const add = await s.post('/people', { name: 'Kate', email: 'kate@example.test', password: '', role: 'member' }, { cookie });
  assert.equal(add.status, 303);
  const m = await waitFor(() => mails.find((x) => x.to === 'kate@example.test'));
  assert.equal(m.subject, 'Your TechTeamUp login', m.text);
  assert.match(m.text, /The link works for a week\./);
  const token = (m.text.match(/Set my password: \S*\/reset\/(\S+)/) || [])[1];
  assert.ok(token, m.text);
  assert.equal(linkOf(s.db, token).kind, 'invite');
  assert.match(await (await fetch(`${s.base}/reset/${token}`)).text(), /Set your password/);
  assert.equal((await s.post(`/reset/${token}`, { password: 'kates own password', again: 'kates own password' })).status, 303);
  assert.equal((await s.post('/login', { email: 'kate@example.test', password: 'kates own password' })).status, 303);
  // An admin can email anyone a reset link from their row.
  const kate = s.db.prepare("SELECT id FROM users WHERE email = 'kate@example.test'").get().id;
  const sent = await s.post(`/people/${kate}/reset-link`, {}, { cookie });
  assert.equal(sent.status, 303);
  assert.match(await (await fetch(`${s.base}${sent.headers.get('location').split('#')[0]}`, { headers: { cookie } })).text(), /Emailed kate@example\.test a link to set a new password/);
});

test('without Email, adding a person needs a password and the page says Email would invite them instead', async (t) => {
  const s = await serve(t);
  const cookie = (await s.post('/login', { email: 'owner@example.test', password: PW })).headers.get('set-cookie').split(';')[0];
  const people = await (await fetch(`${s.base}/admin/people`, { headers: { cookie } })).text();
  assert.match(people, /<label>Password<input type="password" name="password" minlength="12" required/);
  assert.match(people, /Share the email and password with them yourself\. Connect Email \(Admin settings, Connections\) to invite people by email instead\./);
  assert.equal((await s.post('/people', { name: 'Kate', email: 'kate@example.test', password: '', role: 'member' }, { cookie })).status, 400);
  await assert.rejects(addPerson(s.db, { email: 'x@example.test', password: '' }), /at least 12 characters/);
});

test('My settings: email alerts show as a choice once Email is connected, and say how to get them before', () => {
  const prefs = { quiet: { on: false, days: [], start: '09:00', end: '17:00', summary: false }, alerts: { needs: true, review: true, messages: true }, telegram: { chat: '', when: 'backup' }, email: { when: 'backup' }, follow: 'status' };
  const whens = { backup: 'Only when app notifications have not reached me lately', always: 'Always, as well as app notifications', off: 'Never' };
  const off = settingsPage({ prefs, whens, admin: true, me: { email: 'kate@example.test', name: 'Kate' } });
  assert.match(off, /Email alerts are off for everyone: <a href="\/admin\/connections#c-email">connect Email<\/a>/);
  const on = settingsPage({ prefs, whens, admin: false, emailOn: true, me: { email: 'kate@example.test', name: 'Kate' } });
  assert.match(on, /<legend>Email \(to kate@example\.test\)<\/legend>[\s\S]*name="email_when" value="backup" checked/);
  assert.match(loginPage({ mailOn: false }), /Ask an admin to set a new one/);
});

test("Agent's files connection: folders on this machine or SSH, tested live, never the app's own folders, and changed while the app runs", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-agent-'));
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-app-'));
  fs.writeFileSync(path.join(work, 'chart.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet, protect: [appDir] });
  await assert.rejects(c.connect('files', { provider: 'local', roots: '/nope/never' }), /can't read \/nope\/never/);
  await assert.rejects(c.connect('files', { provider: 'local', roots: '/' }), /holds everything on this server/);
  await assert.rejects(c.connect('files', { provider: 'local', roots: path.dirname(appDir) }), /holds the app's own files/);
  await assert.rejects(c.connect('files', { provider: 'ssh', host: 'agent@host.test', key: '/nope/key' }), /There is no key file at \/nope\/key/);
  assert.match((await c.connect('files', { provider: 'local', roots: work })).message, /Reading files under/);
  // Moved from an older env file: SSH when FILES_SSH_HOST and FILES_SSH_KEY were set.
  const c2 = createConnections({ db: setup().db, box: box(), log: quiet });
  assert.deepEqual(c2.importEnv({ FILES_PROVIDER: 'ssh', FILES_SSH_HOST: 'agent@host.test', FILES_SSH_KEY: '~/.ssh/k' }), ['files']);
  assert.deepEqual(c2.config('files'), { provider: 'ssh', host: 'agent@host.test', key: '~/.ssh/k' });
  // The files service follows the connection as it changes.
  const { filesFetcherOf } = await import('../src/files.js');
  let cfg = null;
  const files = createFiles({ db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-f-')), fetcher: () => filesFetcherOf(cfg), log: quiet });
  assert.equal(files.enabled, false);
  cfg = c.config('files');
  assert.equal(files.enabled, true);
  const st = await filesFetcherOf(cfg).stat(path.join(work, 'chart.png'));
  assert.equal(st.size, 8);
  fs.rmSync(work, { recursive: true, force: true });
  fs.rmSync(appDir, { recursive: true, force: true });
});

test('Connections page: Email and Agent\'s files offered with their fields, and the env-file add-ons listed with whether each is on', () => {
  const { db } = setup();
  const c = createConnections({ db, box: box(), log: quiet });
  const html = connectionsPage({ list: c.list(), addons: [{ name: 'Usage ledger', key: 'LEDGER_SSH_KEY', what: 'The Usage page.', on: false }, { name: 'Model usage left', key: 'USAGE_SSH_KEY', what: 'The usage figure.', on: true }] });
  assert.match(html, /id="c-email"[\s\S]*Mail server address[\s\S]*name="security"[\s\S]*Send from/);
  assert.match(html, /id="c-files"[\s\S]*<select name="provider" id="files-provider" data-choice>[\s\S]*data-when-values="ssh" hidden>Key file/);
  assert.match(html, /id="c-addons"[\s\S]*Usage ledger[\s\S]*LEDGER_SSH_KEY[\s\S]*h-none"><i><\/i>Off[\s\S]*Model usage left[\s\S]*h-ok"><i><\/i>On/);
});
