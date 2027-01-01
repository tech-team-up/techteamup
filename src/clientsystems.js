// The company's own systems an assistant may look things up in (Linnworks, Xero, Outlook, Slack), connected on
// Admin settings > Connections.
//
// The login is typed here and handed straight to the install's own command (CONNECT_COMMAND) on its standard input.
// That command keeps it with a small program that can only look things up; it is never stored here, logged, shown
// again or given to the assistant. What the app keeps is the record of who connected what, and when.
// The command: `<command...> [--agent aN] list | check SVC | prepare SVC | set SVC | share SVC FROM | remove SVC`, one
// JSON line back ({ ok, message, ... }). share gives this assistant the login FROM (another one's key) already has.
// An owner picks workspaces (connectionuse.js) and never an assistant: each that works there is given the login. An
// owner may also ask the colleague who holds a login to add it (/connect/<id>): the owner has said who can use it and
// agreed to its risk, and the colleague can only type a login in, once.
// 1Password is the odd one out (`fills`): no assistant gets it. It fills in saved logins while a person signs one
// assistant's browser in, so it is set up for one browser at a time, is never shared, and its page names everyone who
// gets to use what that browser is signed in to.
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { spawn } from './spawner.js';
import { PERSON_KEY, agentArgs } from './agentcommand.js';
import { askPage, cardDone, connectPage, donePage, fillsPage } from './connectionviews.js';
import { browsersFor, choicesFor, chosenNow, keepUse, planFor, startsAs, whoUses } from './connectionuse.js';
import { listPeople, person } from './people.js';

const list = (s) => [...new Set(String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
const SLACK_APP = { display_information: { name: 'TechTeamUp' }, features: { bot_user: { display_name: 'TechTeamUp', always_online: false } }, oauth_config: { scopes: { bot: ['channels:history', 'groups:history', 'channels:read', 'groups:read', 'files:read', 'users:read'] } }, settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false } };
// steps: what to do in the system, in order, each with the button that opens it (go), what to copy into it (copy)
// and the boxes for what it gives you (f). A box: its name, its label, what helps to fill it in; many: several, with
// spaces, commas or lines between them. shows: what anybody given it could ask about, said beside each workspace ("Kate
// could then ask about ..."). site: its website, and what a login there shows when that isn't the same. The steps are the vendor's own, checked against its guide on 31 Dec 2026.
export const SYSTEMS = {
  linnworks: {
    name: 'Linnworks', looks: 'Orders, stock, purchase orders, suppliers and sales.', who: 'The Linnworks account owner',
    shows: 'every order with its customer, your sales totals, and what you pay suppliers', site: { at: /(^|\.)linnworks\.(net|com)$/ },
    steps: [
      { t: 'Sign in with the account owner’s email.', go: ['Open Linnworks', 'https://developer.linnworks.com'] },
      { t: 'Make a new application. Call it TechTeamUp, choose System Integration as its type, and save it.' },
      { t: 'Linnworks shows an application ID and secret. Copy both here.', f: [{ f: 'application_id', label: 'Application ID' }, { f: 'application_secret', label: 'Application secret', secret: true }] },
      { t: 'Open the application’s App Modules tab and press Create New Version.' },
      { t: 'Go back to the application’s General page. Open the Installation URL and install it. If it asks for a Postback URL, leave that empty.' },
      { t: 'Linnworks shows a permanent token. Copy it here.', f: [{ f: 'token', label: 'Permanent token', secret: true }] },
    ],
    warn: 'Linnworks has no read-only login, so this one could change anything in your Linnworks account. A separate program on your server keeps it and only looks things up. Your assistant never sees it. That limit is the program’s, not Linnworks’.',
    agree: 'I understand this login could change things in Linnworks if that program or this server were broken into.',
  },
  xero: {
    name: 'Xero', looks: 'Invoices, bills, payments, contacts, profit and loss and the balance sheet.', who: 'The person who owns your Xero subscription',
    shows: 'your profit, bank balances, total wages, and every invoice, bill and payment', site: { at: /(^|\.)xero\.com$/ },
    steps: [
      { t: 'Sign in with the login that owns your company’s Xero.', go: ['Open Xero', 'https://developer.xero.com/app/manage'] },
      { t: 'Make a new app. Choose Just my organisation, then Workflow automation, data syncs or AI tools.' },
      { t: 'Pick the Maker plan and pay by card. Xero charges you for it every month.', go: ['See Xero’s price', 'https://developer.xero.com/single-org-app-pricing'] },
      // What the look-up program asks for (its own list): one missing and Xero turns the login down, one more and we do.
      { t: 'On the app’s Configuration page, choose these permissions and no others.', copy: ['accounting.contacts.read', 'accounting.invoices.read', 'accounting.payments.read', 'accounting.reports.profitandloss.read', 'accounting.reports.balancesheet.read', 'accounting.attachments.read', 'accounting.settings.read'] },
      { t: 'Authorise the app for your company.' },
      { t: 'Back on Configuration, copy the client ID here. Generate a client secret and copy that too.', f: [{ f: 'client_id', label: 'Client ID' }, { f: 'client_secret', label: 'Client secret', secret: true }] },
    ],
  },
  outlook: {
    name: 'Outlook', looks: 'Email in the mailboxes you name. It leaves out most sign-in codes and password emails, though it can’t know them all.', who: 'Whoever looks after your Microsoft 365',
    shows: 'every email in those mailboxes, apart from the ones it leaves out', site: { at: /(^|\.)(outlook\.com|office\.com|office365\.com|live\.com|microsoftonline\.com|microsoft365\.com|cloud\.microsoft)$/, shows: 'every email and file your login can open' },
    steps: [
      { t: 'Save this certificate as a file ending in .cer.', cert: true },
      { t: 'Make an app registration. Add the certificate to it, and give it no permissions there.', go: ['Open Microsoft Entra', 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade'] },
      { t: 'In Exchange, give it the role Application Mail.Read for the mailboxes you choose, and only those. It can take Microsoft two hours to act on it.', go: ['See Microsoft’s steps', 'https://learn.microsoft.com/exchange/permissions-exo/application-rbac'] },
      { t: 'Copy these from the app registration.', f: [{ f: 'tenant_id', label: 'Directory (tenant) ID' }, { f: 'client_id', label: 'Application (client) ID' }] },
      { t: 'Say which mailboxes it reads, and one it mustn’t. We try that one, and connect only if Microsoft refuses.', f: [{ f: 'mailboxes', label: 'Mailboxes it reads', many: true, hint: 'One on each line.' }, { f: 'must_refuse', label: 'A mailbox it must not reach', hint: 'Any other mailbox in your company.' }, { f: 'hidden_senders', label: 'Senders to leave out', many: true, optional: true, hint: 'Addresses or whole domains it should never read from.' }] },
    ],
    prepare: true,
    warn: 'Whoever reads a mailbox can catch its password emails. Don’t share the mailbox of anyone who approves things here.',
  },
  slack: {
    name: 'Slack', looks: 'Messages and file names in the channels you choose.', who: 'An owner of your Slack workspace',
    shows: 'every message in those channels, private ones included', site: { at: /(^|\.)slack\.com$/, shows: 'every message your login can open' },
    steps: [
      { t: 'Slack opens with the app filled in. Pick your workspace and press Create.', go: ['Make the app in Slack', `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(SLACK_APP))}`] },
      { t: 'Press Install to Workspace. Then copy the Bot User OAuth Token from the OAuth & Permissions page.', f: [{ f: 'token', label: 'Bot token', secret: true, hint: 'It starts xoxb-.' }] },
      { t: 'In each channel it should read, type this and send it.', copy: ['/invite @TechTeamUp'] },
      { t: 'Copy each channel’s ID here. It’s at the bottom of the channel’s details.', f: [{ f: 'channels', label: 'Channel IDs', many: true, hint: 'One on each line. It reads no other channel, even if someone invites it.' }] },
    ],
    warn: 'Choose only channels that everyone who can use this connection can already open.',
  },
  onepassword: {
    name: '1Password', fills: true, key: /^op_/i, who: 'An owner or administrator of your 1Password',
    looks: 'Lets the assistant sign in to websites with logins you’ve saved. It never sees the password or code.',
    steps: [
      { t: 'Sign in to 1Password on its website, where you normally do. Make a new vault for this browser alone. Copy in only the logins it may use, each with its website saved.' },
      { t: 'Open Developer, then Directory. Choose Other, then Create a Service Account.' },
      { t: 'Name it. Tick only that one vault and leave it on Read. Skip the environments page by pressing Create Account.' },
      { t: '1Password shows a token once. Copy it here.', f: [{ f: 'token', label: 'Service account token', secret: true, hint: 'It starts ops_.' }] },
    ],
  },
};
// One of these by what it's called or the site it is at.
export const systemAt = (name, host = '') => Object.keys(SYSTEMS).find((k) => SYSTEMS[k].site && (SYSTEMS[k].name.toLowerCase() === String(name || '').trim().toLowerCase() || SYSTEMS[k].site.at.test(host))) || null;
export const fieldsOf = (s) => s.steps.flatMap((x) => x.f || []);

const TIMEOUT_MS = 180_000;
// Its one line of answer is read, and nothing else it prints: that line never holds a login (the command's own rule).
function runCommand(argv, args, given, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const end = (r) => {
      if (done) return;
      done = true;
      resolve(r);
    };
    let child;
    try {
      child = spawn(argv[0], [...argv.slice(1), ...args], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' } });
    } catch {
      return end(null);
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      end(null);
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (out.length < 100_000) out += d;
    });
    child.on('error', () => {
      clearTimeout(timer);
      end(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const r = JSON.parse(out.trim().split('\n').at(-1));
        end(r && typeof r.ok === 'boolean' ? r : null);
      } catch {
        end(null);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(given == null ? '' : JSON.stringify(given));
  });
}

const bad = (m, status = 400) => Object.assign(new Error(m), { status });
export function createSystems({ command = '', agents = [], timeoutMs = TIMEOUT_MS }) {
  const argv = String(command || '').trim().split(/\s+/).filter(Boolean);
  const keys = ['main', ...agents];
  const run = async (agent, action, svc = null, given = null, from = null) => {
    if (!keys.includes(agent) && !(PERSON_KEY.test(agent) && (svc == null || SYSTEMS[svc]?.fills))) throw bad('No such assistant.', 404);
    if (svc != null && !Object.hasOwn(SYSTEMS, svc)) throw bad('No such system.', 404);
    const r = await runCommand(argv, [...agentArgs(agent), action, ...(svc ? [svc] : []), ...(from ? [from] : [])], given, timeoutMs);
    if (!r) throw bad('The server didn’t answer. Try again in a few minutes.', 502);
    if (!r.ok) throw bad(String(r.message || 'That didn’t work.').slice(0, 400));
    return r;
  };
  // What was typed, as the command takes it. A box left empty is named, so nobody waits to be told.
  const read = (svc, body) => {
    const out = {};
    for (const x of fieldsOf(SYSTEMS[svc])) {
      const v = x.many ? list(body?.[x.f]) : String(body?.[x.f] || '').trim();
      if (!v.length) {
        if (x.optional) continue;
        throw bad(`Fill in ${x.label}.`);
      }
      out[x.f] = v;
    }
    return out;
  };
  // What each assistant has: { on: { svc: [keys] }, offered: [svc] }.
  const all = async () => {
    const got = await Promise.all(keys.map((k) => run(k, 'list')));
    const on = {};
    got.forEach((r, i) => (r.connected || []).forEach((s) => Object.hasOwn(SYSTEMS, s) && (on[s] ??= []).push(keys[i])));
    const names = Object.keys(SYSTEMS);
    const offered = got.every((r) => Array.isArray(r.offered)) ? names.filter((s) => got.some((r) => r.offered.includes(s))) : names.filter((s) => !SYSTEMS[s].fills); // a command has to name one that needs a browser's gate as well
    // named: the install said which are on for this company, rather than leaving all four open to it.
    return { on, settling: keys.filter((k, i) => got[i].settling), named: got.every((r) => Array.isArray(r.offered)), offered: names.filter((s) => offered.includes(s) || on[s]) };
  };
  // A key the assistant would hold itself, for a system it is only ever given through here: the name of that system, so
  // whoever is about to hand it over (or ask for it) is sent to Connections instead.
  const notAKey = async (name) => {
    const svc = argv.length ? Object.keys(SYSTEMS).find((s) => String(name || '').trim().toLowerCase().startsWith(s) || SYSTEMS[s].key?.test(String(name || '').trim())) : null;
    if (!svc) return null;
    const has = await all().catch(() => null);
    return has?.named && has.offered.includes(svc) ? SYSTEMS[svc].name : null;
  };
  // A person's own browser: made by the server the first time (under a minute), and gone with its sign-ins when they leave.
  const browser = async (word, k) => {
    if (!PERSON_KEY.test(k)) throw bad('No such browser.', 404);
    const r = await runCommand(argv, [word, k], null, 180_000);
    if (!r?.ok) throw bad(String(r?.message || 'The server didn’t answer.').slice(0, 400), 502);
  };
  return { on: argv.length > 0, agents: keys, run, read, all, notAKey, makeBrowser: (k) => browser('browser', k), dropBrowser: (k) => browser('browser-gone', k) };
}

export function setupSystems(db) {
  db.exec(`-- Which account each system is connected to, in the vendor's words (never a login).
  CREATE TABLE IF NOT EXISTS system_accounts (svc TEXT PRIMARY KEY, said TEXT NOT NULL, by_user INTEGER, at INTEGER NOT NULL);
  -- An owner asking a colleague to type a login in: who may use it was chosen, and any risk agreed to, by the owner.
  CREATE TABLE IF NOT EXISTS system_asks (id INTEGER PRIMARY KEY, svc TEXT NOT NULL, choice TEXT NOT NULL, agreed INTEGER NOT NULL DEFAULT 0, to_user INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, by_user INTEGER NOT NULL, created_at INTEGER NOT NULL, closed_at INTEGER);`);
}
const OWNERS = { used_by: 'owners', teams: [] };
// The assistant whose certificate is shown: the one connected, else the first.
const certAgent = (on) => on[0] || 'main';
export const saidOf = (db, svc) => db.prepare('SELECT said FROM system_accounts WHERE svc = ?').get(svc)?.said || '';
export const asksOpen = (db, uid = null) => db.prepare('SELECT * FROM system_asks WHERE closed_at IS NULL AND (? IS NULL OR to_user = ?) ORDER BY id').all(uid, uid);
const closeAsks = (db, where, ...a) => db.prepare(`UPDATE system_asks SET closed_at = ? WHERE closed_at IS NULL AND ${where}`).run(Date.now(), ...a);

// owner(req): the signed-in device's session when this is a company owner on it, else null.
export function systemsRoutes(app, { db, systems, owner, isOwnerNow, refuse, second, sameSite, record, nameOf, agentName, listed, tell, show, showOwn, cards = null, startCard = null, settled = null, asked = null, seesTask = () => false, signers = () => [], sites = null }) {
  setupSystems(db);
  const form = express.urlencoded({ extended: false, limit: '32kb' });
  const choiceOf = (b) => [].concat(b?.place ?? []).map(String);
  // Each try starts a program on the server and asks the vendor, so a stuck page or a guesser can't keep at it.
  const tries = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `p${req.user?.id ?? 0}`, handler: (req, res) => refuse(req, res, 'That’s a lot of tries. Wait a minute, then go on.', 429) });
  const doing = new Set(); // one change to a system at a time, so two can't leave half of each

  // An owner, on their own device, past their second step: what is typed here opens the company's systems.
  const may = (req, res, next) => {
    const session = owner(req);
    if (!session) return refuse(req, res, 'Only a company owner can open this.'), false;
    if (!second.passed(req.user.id, session) && json(req)) return res.status(403).json({ go: `/second-step?next=${encodeURIComponent(next)}` }), false;
    if (!second.passed(req.user.id, session)) return res.redirect(303, `/second-step?next=${encodeURIComponent(next)}`), false;
    return true;
  };
  const known = (svc) => Object.hasOwn(SYSTEMS, svc);
  // A card on a task sends in the background and shows the answer where it is.
  const json = (req) => req.accepts(['html', 'json']) === 'json';
  // A card somebody who isn't an owner asked for, as the owner's own page for it needs it.
  const cardOf = (req, svc) => {
    const c = cards && req.query?.card ? cards.get(req.query.card) : null;
    if (!c?.open || c.svc !== svc) return null;
    const p = c.by && !isOwnerNow(c.by) ? person(db, c.by) : null;
    return { ...c, asker: p ? { id: p.id, name: p.label } : null };
  };
  const agreedWords = (s) => (s.agree ? { agreed: `${s.warn} ${s.agree}` } : {});
  const others = (req) => listPeople(db).filter((p) => p.id !== req.user.id).map((p) => ({ id: p.id, name: p.label }));

  async function page(req, res, svc, { error = '', body = null, status = 200, certificate = null } = {}) {
    let has = null;
    try {
      has = await systems.all();
      if (!has.offered.includes(svc)) return refuse(req, res, `${SYSTEMS[svc].name} isn’t switched on for your company yet.`, 404);
      if (SYSTEMS[svc].prepare) certificate ??= await systems.run(certAgent(has.on[svc] || []), 'prepare', svc);
    } catch (e) {
      error ||= e.message;
    }
    const on = has?.on[svc] || [];
    if (SYSTEMS[svc].fills) return show(res.status(status).set('Cache-Control', 'no-store'), fillsPage({ svc, s: SYSTEMS[svc], known: !!has, signers: signers(), browsers: browsersFor(db, systems.agents).map((b) => ({ ...b, on: on.includes(b.value), said: saidOf(db, `${svc}:${b.value}`), itself: sites ? sites.signsItself(b.value) : false })), body, error }));
    show(res.status(status).set('Cache-Control', 'no-store'), connectPage({ svc, s: SYSTEMS[svc], known: !!has, on: on.length > 0, said: saidOf(db, svc), uses: whoUses(db, svc, on), choices: choicesFor(db, systems.agents), chosen: body ? choiceOf(body) : !on.length ? startsAs(db, systems.agents) : cardOf(req, svc)?.kind === 'who' && cardOf(req, svc).place.length ? cardOf(req, svc).place : chosenNow(db, svc, on), card: cardOf(req, svc), body, error, certificate, people: others(req), asked: asksOpen(db).filter((a) => a.svc === svc).map((a) => ({ id: a.id, name: nameOf(a.to_user) })) }));
  }

  // The login goes to each assistant in the plan, and is taken from any that isn't in it. Connected afresh, it is held
  // to company owners until it works, whoever had it before; only then does the owner's choice count.
  // Every assistant after the first is given the login by the server (share), so a certificate or a one-time token works too.
  async function connect(svc, given, plan, { by, asker = null }) {
    const s = SYSTEMS[svc];
    const on = (await systems.all()).on[svc] || [];
    const lines = (agent, event, more = {}) => record({ event, system: s.name, agent, agent_name: agentName(agent) || agent, by, name: nameOf(by), ...(asker ? { asked_by: nameOf(asker) } : {}), ...more });
    const held = asker || by;
    const first = s.prepare ? certAgent(on) : [...plan.keys()].find((k) => on.includes(k)) || [...plan.keys()][0];
    const has = new Set(on);
    const give = async (k, how) => {
      if (!has.has(k)) keepUse(db, k, svc, OWNERS, held);
      let r;
      try {
        r = await how();
      } catch (e) {
        // No answer: the login may have been kept all the same, so the record says it isn't known.
        if (e.status === 502) lines(k, 'look-ups connection unclear', agreedWords(s));
        throw e;
      }
      has.add(k);
      listed(k, svc);
      lines(k, 'look-ups connected', agreedWords(s));
      return r;
    };
    const said = String((await give(first, () => systems.run(first, 'set', svc, given))).message || 'Connected.').slice(0, 300);
    db.prepare('INSERT INTO system_accounts (svc, said, by_user, at) VALUES (?, ?, ?, ?) ON CONFLICT(svc) DO UPDATE SET said = excluded.said, by_user = excluded.by_user, at = excluded.at').run(svc, said, by, Date.now());
    if (plan.has(first)) keepUse(db, first, svc, plan.get(first), held);
    for (const [k, part] of plan) {
      if (k === first) continue;
      try {
        await give(k, () => systems.run(k, 'share', svc, null, first).catch((e) => {
          // A command of the install's own may not know share: it is given the login itself, where that can work.
          if (e.status === 502 || s.prepare) throw e;
          return systems.run(k, 'set', svc, given);
        }));
      } catch (e) {
        throw bad(`${s.name} is connected, but not yet for everyone you chose. ${e.message}`, e.status);
      }
      keepUse(db, k, svc, part, held);
    }
    for (const k of has) if (!plan.has(k)) await drop(svc, k, lines);
    closeAsks(db, 'svc = ?', svc);
    return said;
  }
  async function drop(svc, k, lines) {
    try {
      const r = await systems.run(k, 'remove', svc);
      lines(k, 'look-ups disconnected');
      return r;
    } catch (e) {
      if (e.status === 502) lines(k, 'look-ups disconnection unclear');
      throw e;
    }
  }
  const once = async (svc, fn) => {
    if (doing.has(svc)) throw bad(`${SYSTEMS[svc].name} is being changed just now. Try again in a minute.`, 409);
    doing.add(svc);
    try {
      return await fn();
    } finally {
      doing.delete(svc);
    }
  };
  // One browser's saved logins, by itself: another assistant's are never touched, and its token is never passed on.
  async function fillsAct(svc, act, body, lines, by) {
    const s = SYSTEMS[svc];
    const all = browsersFor(db, systems.agents);
    const b = all.length === 1 && body?.browser == null ? all[0] : all.find((x) => x.value === body?.browser);
    if (!b) throw bad('Choose whose browser it’s for.');
    const said = (m) => db.prepare('INSERT INTO system_accounts (svc, said, by_user, at) VALUES (?, ?, NULL, ?) ON CONFLICT(svc) DO UPDATE SET said = excluded.said, at = excluded.at').run(`${svc}:${b.value}`, String(m || '').slice(0, 300), Date.now());
    if (act === 'check') {
      said((await systems.run(b.value, 'check', svc)).message);
      return `${s.name} is working.`;
    }
    if (act === 'set' && !(await systems.all()).offered.includes(svc)) throw bad(`${s.name} isn’t switched on for your company yet.`);
    const given = act === 'set' ? systems.read(svc, body) : null;
    return once(svc, async () => {
      let r;
      try {
        r = await systems.run(b.value, act, svc, given);
      } catch (e) {
        if (e.status === 502) lines(b.value, act === 'set' ? 'saved logins connection unclear' : 'saved logins disconnection unclear');
        throw e;
      }
      if (act === 'set') said(r.message);
      else db.prepare('DELETE FROM system_accounts WHERE svc = ?').run(`${svc}:${b.value}`);
      lines(b.value, act === 'set' ? 'saved logins connected' : 'saved logins disconnected');
      settled?.(svc, act === 'set' ? 'connected' : 'disconnected', by, null, b.value);
      return act === 'set' ? `${s.name} is connected. The assistant signs in with it by itself when work needs a website.` : r.message || 'Disconnected.';
    });
  }
  const back = (res, svc, message) => {
    if (json(res.req)) return res.json({ ok: true, message, html: cardDone(svc, SYSTEMS[svc].name, message) });
    res.redirect(303, `/admin/connections?ok=${encodeURIComponent(message)}#s-${svc}`);
  };

  // From the list: a task with the card on it, so the assistant is there to ask.
  app.post('/admin/systems/:svc/start', form, async (req, res) => {
    const { svc } = req.params;
    if (!known(svc)) return refuse(req, res, 'Not found.', 404);
    if (!owner(req)) return refuse(req, res, 'Only a company owner can open this.');
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    try {
      res.redirect(303, `/t/${await startCard(svc, req.body?.kind === 'login' ? 'login' : 'connect', req.user)}`);
    } catch (e) {
      refuse(req, res, e.status ? e.message : 'That didn’t work. Try again.', e.status || 500);
    }
  });
  // Which step they're on, and putting a card away. Whoever can open its task may do either.
  const cardHere = (req) => {
    const c = cards?.get(req.params.id);
    return c?.open && seesTask(req, c.taskId) ? c : null;
  };
  app.post('/connect/card/:id/step', express.json({ limit: '1kb' }), (req, res) => {
    const c = cardHere(req);
    if (!c || !sameSite(req)) return res.status(404).json({ error: 'Not found.' });
    cards.step(c.id, req.body?.step);
    res.json({ ok: true });
  });
  app.post('/connect/card/:id/cancel', form, (req, res) => {
    const c = cardHere(req);
    if (!c) return refuse(req, res, 'Not found.', 404);
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    const said = settled(c.svc, 'cancelled', req.user?.id ?? null, c.id);
    res.redirect(303, said ? `/t/${said}` : '/');
  });

  app.get('/admin/systems', (req, res) => res.redirect(303, '/admin/connections'));
  app.get('/admin/systems/:svc', tries, (req, res) => (!known(req.params.svc) ? refuse(req, res, 'Not found.', 404) : may(req, res, `/admin/systems/${req.params.svc}`) ? page(req, res, req.params.svc) : null));
  app.post('/admin/systems/:svc/:act', tries, form, async (req, res) => {
    const { svc, act } = req.params;
    if (!known(svc) || !(SYSTEMS[svc].fills ? ['set', 'check', 'remove', 'itself'] : ['set', 'use', 'check', 'remove', 'ask', 'unask']).includes(act)) return refuse(req, res, 'Not found.', 404);
    if (!may(req, res, `/admin/systems/${svc}`)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    const s = SYSTEMS[svc];
    const by = req.user.id;
    const lines = (agent, event, more = {}) => record({ event, system: s.name, agent, agent_name: agentName(agent) || agent, by, name: nameOf(by), ...more });
    try {
      if (s.fills) {
        if (act === 'itself' && sites) {
          const b = browsersFor(db, systems.agents).find((x) => x.value === String(req.body?.browser));
          if (!b) throw bad('Choose whose browser it’s for.');
          sites.setSignsItself(b.value, req.body?.on === '1');
          lines(b.value, 'signs itself in set', { why: req.body?.on === '1' ? 'on' : 'off' });
          return back(res, svc, req.body?.on === '1' ? 'It signs in by itself now.' : 'It waits for a person to sign in now.');
        }
        if (!['set', 'check', 'remove'].includes(act)) return refuse(req, res, 'Not found.', 404);
        return back(res, svc, await fillsAct(svc, act, req.body, lines, by));
      }
      if (act === 'unask') {
        closeAsks(db, 'svc = ?', svc);
        asked?.(svc);
        return back(res, svc, 'You’ve taken the request back.');
      }
      if (s.agree && ['set', 'ask'].includes(act) && ![].concat(req.body?.agree || []).includes('1')) throw bad('Tick the box to say you understand what this login could do.');
      if (act === 'set') {
        const plan = planFor(db, systems.agents, choiceOf(req.body));
        const given = systems.read(svc, req.body);
        await once(svc, () => connect(svc, given, plan, { by }));
        settled?.(svc, 'connected', by);
        return back(res, svc, `${s.name} is connected.`);
      }
      if (act === 'ask') {
        planFor(db, systems.agents, choiceOf(req.body));
        const to = person(db, Number(req.body?.person));
        if (!to || to.id === by) throw bad('Choose who has the login.');
        closeAsks(db, 'svc = ?', svc);
        const id = Number(db.prepare('INSERT INTO system_asks (svc, choice, agreed, to_user, by_user, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(svc, JSON.stringify(choiceOf(req.body)), s.agree ? 1 : 0, to.id, by, Date.now()).lastInsertRowid);
        record({ event: 'look-ups asked for', system: s.name, by, name: nameOf(by), why: `from ${nameOf(to.id)}`, ...agreedWords(s) });
        tell(to.id, `Connect ${s.name}`, `${nameOf(by)} asked you to add its login. The steps are on the page.`, `/connect/${id}`);
        asked?.(svc, to.id);
        return back(res, svc, `${nameOf(to.id)} has been asked to add it.`);
      }
      const on = (await systems.all()).on[svc] || [];
      if (!on.length) throw bad('That isn’t connected.');
      if (act === 'check') {
        let said = '';
        for (const k of on) said = (await systems.run(k, 'check', svc)).message;
        db.prepare('UPDATE system_accounts SET said = ? WHERE svc = ?').run(String(said || '').slice(0, 300), svc);
        return back(res, svc, `${s.name} is working.`);
      }
      if (act === 'remove') {
        let said = '';
        await once(svc, async () => {
          for (const k of on) said = (await drop(svc, k, lines)).message;
        });
        db.prepare('DELETE FROM system_accounts WHERE svc = ?').run(svc);
        closeAsks(db, 'svc = ?', svc);
        settled?.(svc, 'disconnected', by);
        return back(res, svc, said || 'Disconnected.');
      }
      // Who can use it: the login it has goes to any assistant that now needs it, and leaves any that doesn't.
      const plan = planFor(db, systems.agents, choiceOf(req.body));
      await once(svc, async () => {
        for (const [k, part] of plan) {
          if (!on.includes(k)) {
            keepUse(db, k, svc, OWNERS, by);
            try {
              await systems.run(k, 'share', svc, null, on[0]);
            } catch (e) {
              throw bad(`${s.name} couldn’t be given to everyone you chose (${e.message}) Type its login again under Change the login.`, e.status === 502 ? 502 : 400);
            }
            listed(k, svc);
            lines(k, 'look-ups connected', agreedWords(s));
          }
          keepUse(db, k, svc, part, by);
        }
        for (const k of on) if (!plan.has(k)) await drop(svc, k, lines);
      });
      // A colleague still to type its login in does it for whoever has it now, not whoever had it when they were asked.
      db.prepare('UPDATE system_asks SET choice = ? WHERE svc = ? AND closed_at IS NULL').run(JSON.stringify(choiceOf(req.body)), svc);
      settled?.(svc, 'given', by);
      return back(res, svc, 'Saved.');
    } catch (e) {
      if (json(req)) return res.status(e.status || 500).json({ error: e.status ? e.message : 'That didn’t work. Try again.' });
      await page(req, res, svc, { error: e.status ? e.message : 'That didn’t work. Try again.', body: ['set', 'ask', 'use'].includes(act) ? req.body : null, status: e.status || 500 });
    }
  });

  // The colleague's page. It takes a login in and shows nothing else of the company's, so it needs no second step.
  const askFor = (req) => {
    const a = db.prepare('SELECT * FROM system_asks WHERE id = ?').get(Number(req.params.id));
    return a && req.user && a.to_user === req.user.id ? a : null;
  };
  const askShown = async (req, res, a, { error = '', status = 200 } = {}) => {
    planFor(db, systems.agents, JSON.parse(a.choice)); // still there to choose, or the page says to ask again
    let certificate = null;
    if (SYSTEMS[a.svc].prepare) certificate = await systems.all().then((has) => systems.run(certAgent(has.on[a.svc] || []), 'prepare', a.svc)).catch(() => null);
    showOwn(res.status(status).set('Cache-Control', 'no-store'), `Connect ${SYSTEMS[a.svc].name}`, askPage({ a, s: SYSTEMS[a.svc], svc: a.svc, by: nameOf(a.by_user), body: req.body || null, error, certificate }));
  };
  const askLive = (req, res) => {
    const a = askFor(req);
    if (!a) return refuse(req, res, 'Not found.', 404), null;
    // The owner who asked has to be one still: what they chose is theirs to choose only while they are.
    if (a.closed_at || !isOwnerNow(a.by_user)) return showOwn(res, 'Connections', donePage('This request has been dealt with. There’s nothing left for you to do.')), null;
    return a;
  };
  app.get('/connect/:id', tries, async (req, res) => {
    const a = askLive(req, res);
    if (!a) return;
    try {
      await askShown(req, res, a);
    } catch {
      showOwn(res, 'Connections', donePage(`Who can use it has changed since ${nameOf(a.by_user)} asked. Ask them to send it again.`));
    }
  });
  app.post('/connect/:id', tries, form, async (req, res) => {
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    const a = askLive(req, res);
    if (!a) return;
    const s = SYSTEMS[a.svc];
    if (req.body?.no) {
      closeAsks(db, 'id = ?', a.id);
      asked?.(a.svc);
      tell(a.by_user, `${s.name} isn’t connected yet`, `${nameOf(req.user.id)} doesn’t have its login.`, `/admin/systems/${a.svc}`);
      if (json(req)) return res.json({ ok: true, html: cardDone(a.svc, s.name, `Thanks. ${nameOf(a.by_user)} has been told.`) });
      return showOwn(res, 'Connections', donePage(`Thanks. ${nameOf(a.by_user)} has been told.`));
    }
    try {
      const plan = planFor(db, systems.agents, JSON.parse(a.choice));
      if (s.agree && !a.agreed) throw bad('An owner has to agree to this one first.');
      const given = systems.read(a.svc, req.body);
      const said = await once(a.svc, () => connect(a.svc, given, plan, { by: req.user.id, asker: a.by_user }));
      tell(a.by_user, `${s.name} is connected`, `${nameOf(req.user.id)} added it. ${said}`, '/admin/connections');
      settled?.(a.svc, 'connected', req.user.id);
      if (json(req)) return res.json({ ok: true, html: cardDone(a.svc, s.name, `${s.name} is connected. ${nameOf(a.by_user)} has been told.`) });
      showOwn(res, 'Connections', donePage(`${s.name} is connected. ${nameOf(a.by_user)} has been told, so you’re finished.`));
    } catch (e) {
      if (json(req)) return res.status(e.status || 500).json({ error: e.status ? e.message : 'That didn’t work. Try again.' });
      await askShown(req, res, a, { error: e.status ? e.message : 'That didn’t work. Try again.', status: e.status || 500 }).catch(() => refuse(req, res, 'That didn’t work. Try again.', 500));
    }
  });
}
