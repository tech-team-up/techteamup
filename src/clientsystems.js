// The company's own systems an assistant may look things up in (Linnworks, Xero, Outlook, Slack), connected by an
// owner on Admin settings > Connections > Your own systems.
//
// The login is typed here and handed straight to the install's own command (CONNECT_COMMAND) on its standard input.
// That command keeps it with a small program that can only look things up; it is never stored here, logged, shown
// again or given to the assistant. What the app keeps is the record of who connected what, and when.
// The command: `<command...> [--agent aN] list | check SVC | prepare SVC | set SVC | remove SVC`, one JSON line back
// ({ ok, message, ... }). With no command set the page isn't there.
import express from 'express';
import { spawn } from './spawner.js';
import { agentArgs } from './agentcommand.js';
import { esc } from './views.js';

const list = (s) => [...new Set(String(s || '').split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))];
// f: a field's name, its label, what helps to fill it in; many: several, with spaces, commas or lines between them.
export const SYSTEMS = {
  linnworks: {
    name: 'Linnworks', looks: 'Orders, stock, purchase orders, suppliers and sales.',
    steps: ['Your Linnworks account owner signs in at developer.linnworks.com and makes an application of the type System Integration.', 'They open its Installation URL and install it. Leave the Postback URL empty.', 'Linnworks then shows an application ID, a secret and a token. Copy all three here.'],
    fields: [{ f: 'application_id', label: 'Application ID' }, { f: 'application_secret', label: 'Application secret', secret: true }, { f: 'token', label: 'Token', secret: true }],
    warn: 'Linnworks has no read-only login, so this one could change anything in your Linnworks account. A separate program on your server keeps it and only looks things up. Your assistant never sees it. That limit is the program’s, not Linnworks’.',
    agree: 'I understand this login could change things in Linnworks if that program or this server were broken into.',
  },
  xero: {
    name: 'Xero', looks: 'Invoices, bills, payments, contacts, profit and loss and the balance sheet.',
    steps: ['The person who owns your Xero subscription signs in at developer.xero.com and makes a new app. They choose Just my organisation, then the Maker plan. Xero charges you for that plan.', 'They choose client credentials, and only permissions that end in .read.', 'They connect it to your company and copy the client ID and secret here.'],
    fields: [{ f: 'client_id', label: 'Client ID' }, { f: 'client_secret', label: 'Client secret', secret: true }],
    after: 'If Xero gives the login more than looking, it isn’t used.',
  },
  outlook: {
    name: 'Outlook', looks: 'Email in the mailboxes you name. It leaves out most sign-in codes and password emails, though it can’t know them all.',
    steps: ['Get the certificate below.', 'Whoever looks after your Microsoft 365 makes an app registration in Entra, adds the certificate to it, and gives it no permissions there.', 'In Exchange they give it Application Mail.Read for the mailboxes you choose, and only those.', 'Fill in the details here. We also try one mailbox it shouldn’t reach, and connect only if Microsoft refuses.'],
    fields: [{ f: 'tenant_id', label: 'Directory (tenant) ID' }, { f: 'client_id', label: 'Application (client) ID' }, { f: 'mailboxes', label: 'Mailboxes it reads', many: true, hint: 'One on each line.' }, { f: 'must_refuse', label: 'A mailbox it must not reach', hint: 'Any other mailbox in your company.' }, { f: 'hidden_senders', label: 'Senders to leave out', many: true, optional: true, hint: 'Addresses or whole domains it should never read from.' }],
    prepare: true,
    warn: 'Whoever reads a mailbox can catch its password emails. Don’t give a shared assistant the mailbox of anyone who approves things here.',
  },
  slack: {
    name: 'Slack', looks: 'Messages and file names in the channels you choose.',
    steps: ['An owner of your Slack workspace makes an app at api.slack.com/apps, in your own workspace.', 'Give its bot these scopes and no others: channels:history, groups:history, channels:read, groups:read, files:read, users:read.', 'Install it, then type /invite and its name in each channel it should read.', 'Copy its bot token here, with the ID of each channel (at the bottom of the channel’s details).'],
    fields: [{ f: 'token', label: 'Bot token', secret: true, hint: 'It starts xoxb-.' }, { f: 'channels', label: 'Channel IDs', many: true, hint: 'One on each line. It reads no other channel, even if someone invites it.' }],
    warn: 'Choose only channels that everyone using this assistant can already open.',
  },
};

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

export function createSystems({ command = '', agents = [], timeoutMs = TIMEOUT_MS }) {
  const argv = String(command || '').trim().split(/\s+/).filter(Boolean);
  const keys = ['main', ...agents];
  const bad = (m, status = 400) => Object.assign(new Error(m), { status });
  const run = async (agent, action, svc = null, given = null) => {
    if (!keys.includes(agent)) throw bad('No such assistant.', 404);
    if (svc != null && !Object.hasOwn(SYSTEMS, svc)) throw bad('No such system.', 404);
    const r = await runCommand(argv, [...agentArgs(agent), action, ...(svc ? [svc] : [])], given, timeoutMs);
    if (!r) throw bad('The server didn’t answer. Try again in a few minutes.', 502);
    if (!r.ok) throw bad(String(r.message || 'That didn’t work.').slice(0, 400));
    return r;
  };
  // What was typed, as the command takes it. A box left empty is named, so nobody waits to be told.
  const read = (svc, body) => {
    const s = SYSTEMS[svc];
    const out = {};
    for (const x of s.fields) {
      const v = x.many ? list(body?.[x.f]) : String(body?.[x.f] || '').trim();
      if (!v.length) {
        if (x.optional) continue;
        throw bad(`Fill in ${x.label}.`);
      }
      out[x.f] = v;
    }
    if (s.agree && body?.agree !== '1') throw bad('Tick the box to say you understand what this login could do.');
    return out;
  };
  return { on: argv.length > 0, agents: keys, run, read };
}

// known: the command said what is connected. Without that no card is drawn, as each would say Not connected.
// held: who may use a connection is enforced for this agent (workspace access on, and its guard has reported).
export function systemsPage({ held = false, known = true, agent, agents, connected, prepared, offered = null, certificate = null, error = '', ok = '' }) {
  const hid = `<input type="hidden" name="agent" value="${esc(agent)}">`;
  const card = ([k, s]) => {
    const on = connected.includes(k);
    const field = (x) => {
      const id = `${k}-${x.f}`;
      const box = x.many ? `<textarea id="${id}" name="${x.f}" rows="3" spellcheck="false" autocapitalize="off"></textarea>` : `<input id="${id}" name="${x.f}" type="${x.secret ? 'password' : 'text'}" autocomplete="off" spellcheck="false" autocapitalize="off">`;
      return `<div class="set-field"><label for="${id}">${esc(x.label)}${x.optional ? ' (optional)' : ''}</label>${box}${x.hint ? `<span class="set-note">${esc(x.hint)}</span>` : ''}</div>`;
    };
    const cert = !s.prepare ? '' : certificate
      ? `<div class="set-field"><label for="cert">Certificate to add in Microsoft. It works until ${esc(certificate.ends)}.</label><textarea id="cert" rows="6" readonly spellcheck="false">${esc(certificate.certificate)}</textarea><span class="set-note">Save it as a file ending in .cer. It isn’t a secret: its key never leaves your server.</span></div>`
      : `<form method="post" action="/admin/systems/${k}/prepare">${hid}<button class="btn secondary">${prepared.includes(k) ? 'Show the certificate' : 'Get the certificate'}</button></form>`;
    return `<section class="set-card svc" id="s-${k}"><div class="svc-head"><h2 class="sec-h">${esc(s.name)}</h2>${on ? '<span class="pill h-ok"><i></i>Connected</span>' : '<span class="pill h-none"><i></i>Not connected</span>'}</div>
    <p class="svc-gives">${esc(s.looks)}</p>
    ${on ? `<div class="svc-acts"><form method="post" action="/admin/systems/${k}/check">${hid}<button class="btn secondary">Test now</button></form><details class="svc-off"><summary class="btn link danger">Disconnect</summary><form method="post" action="/admin/systems/${k}/remove">${hid}<span class="set-note">The assistant stops using ${esc(s.name)} and the login is deleted from this server.</span><button class="btn secondary danger">Disconnect ${esc(s.name)}</button></form></details></div>` : ''}
    <details class="svc-edit"${certificate && s.prepare ? ' open' : ''}><summary>${on ? 'Change the login' : 'Connect'}</summary>
      <ol class="sys-steps">${s.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>${s.warn ? `<p class="sys-warn">${esc(s.warn)}</p>` : ''}${cert}
      <form method="post" action="/admin/systems/${k}/set" class="svc-form" autocomplete="off">${hid}${s.fields.map(field).join('')}
        ${s.agree ? `<label class="set-check"><input type="checkbox" name="agree" value="1"><span>${esc(s.agree)}</span></label>` : ''}
        <div class="set-acts"><button class="btn primary">Test and connect</button><span class="set-note">It’s tested first, and kept only if it works.${s.after ? ` ${esc(s.after)}` : ''}</span></div></form></details></section>`;
  };
  const pick = agents.length > 1 ? `<nav class="sys-agents" aria-label="Assistant">${agents.map((a) => `<a class="btn ${a.key === agent ? 'primary' : 'secondary'}" href="/admin/systems?agent=${esc(a.key)}"${a.key === agent ? ' aria-current="page"' : ''}>${esc(a.name)}</a>`).join('')}</nav>` : '';
  return `<div class="sys-top"><p class="set-note"><a href="/admin/connections">Back to Connections</a></p><h2 class="headline">Your own systems</h2>
  <p>Let ${esc(agents.find((a) => a.key === agent)?.name || 'your assistant')} look things up in the systems you already use. It can’t change anything in them from here.</p>
  <p>${held ? 'A new connection works only on company owners’ tasks that nobody else can read. Choose who else uses it in <a href="/admin/agents">Agents</a>.' : 'Everyone this assistant works for can use what you connect here. Choosing who takes workspace access and a guard in the agent. <a href="https://techteamup.com/docs/people-and-access/#team-accounts" target="_blank" rel="noopener">How to set that up</a>'}</p>${pick}</div>
  ${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}${ok ? `<p class="set-msg set-ok" role="status">${esc(ok)}</p>` : ''}${!known ? '' : Object.entries(SYSTEMS).filter(([k]) => !offered || offered.includes(k) || connected.includes(k)).map(card).join('')}`;
}

// owner(req): the signed-in device's session when this is a company owner on it, else null.
export function systemsRoutes(app, { systems, owner, refuse, second, sameSite, record, nameOf, agentName, held, ownersOnly, listed, show }) {
  const form = express.urlencoded({ extended: false, limit: '32kb' });
  const agentOf = (req) => {
    const k = String(req.body?.agent || req.query?.agent || 'main');
    return systems.agents.includes(k) ? k : 'main';
  };
  const page = async (req, res, extra = {}, status = 200) => {
    const agent = agentOf(req);
    let had = null;
    try {
      had = await systems.run(agent, 'list');
    } catch (e) {
      extra = { error: e.message, ...extra };
    }
    show(res.status(status).set('Cache-Control', 'no-store'), systemsPage({ held: held(agent), agent, agents: systems.agents.map((key) => ({ key, name: agentName(key) || (key === 'main' ? 'Assistant' : key) })), connected: had?.connected || [], prepared: had?.prepared || [], offered: Array.isArray(had?.offered) ? had.offered : null, known: !!had, ...extra }));
  };
  // An owner, on their own device, past their second step: what is typed here opens the company's systems.
  const may = (req, res) => {
    const session = owner(req);
    if (!session) return refuse(req, res, 'Only a company owner can open this.'), false;
    if (!second.passed(req.user.id, session)) return res.redirect(303, `/second-step?next=${encodeURIComponent(`/admin/systems${agentOf(req) === 'main' ? '' : `?agent=${agentOf(req)}`}`)}`), false;
    return true;
  };
  app.get('/admin/systems', (req, res) => (may(req, res) ? page(req, res) : null));
  app.post('/admin/systems/:svc/:act', form, async (req, res) => {
    if (!may(req, res)) return;
    if (!sameSite(req)) return refuse(req, res, 'Forbidden.');
    const { svc, act } = req.params;
    let asked = null;
    try {
      if (!Object.hasOwn(SYSTEMS, svc) || !['set', 'check', 'remove', 'prepare'].includes(act)) throw Object.assign(new Error('Not found.'), { status: 404 });
      const agent = agentOf(req);
      const given = act === 'set' ? systems.read(svc, req.body) : null;
      // Connected afresh, it starts with company owners, whoever had it before it was disconnected. Done before it works.
      if (given && !(await systems.run(agent, 'list')).connected?.includes(svc)) ownersOnly(agent, svc, req.user.id);
      const who = { system: SYSTEMS[svc].name, agent, agent_name: agentName(agent) || agent, by: req.user.id, name: nameOf(req.user.id) };
      if (act === 'set' || act === 'remove') asked = { ...who, ...(act === 'set' && SYSTEMS[svc].agree ? { agreed: `${SYSTEMS[svc].warn} ${SYSTEMS[svc].agree}` } : {}) };
      const r = await systems.run(agent, act, svc, given);
      if (act === 'set') listed(agent, svc);
      if (act === 'set') record({ event: 'look-ups connected', ...asked });
      if (act === 'remove') record({ event: 'look-ups disconnected', ...asked });
      await page(req, res, act === 'prepare' ? { certificate: r } : { ok: `${SYSTEMS[svc].name}: ${r.message || 'Done.'}${act === 'set' ? ' The assistant has it once it finishes what it’s doing.' : ''}` });
    } catch (e) {
      // No answer: the login may have been kept or deleted all the same, so the record says it isn't known.
      if (asked && e.status === 502) record({ event: act === 'set' ? 'look-ups connection unclear' : 'look-ups disconnection unclear', ...asked });
      await page(req, res, { error: e.status ? e.message : 'That didn’t work. Try again.' }, e.status || 500);
    }
  });
}
