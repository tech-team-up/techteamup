// The pages for actions only a person can set off (gated.js): check and approve one, the second
// sign-in step, and an owner's settings. Who is asking comes from the login cookie and nothing else:
// the assistant's keys open none of these (auth.js middleware), and there is no tool that answers one.
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import qrcode from 'qrcode-generator';
import { ALWAYS_ASK, KINDS, inPounds, toPence } from './gated.js';
import { appClock, localeDate, localeNumber } from './clock.js';
import { hasHidden, showHidden } from './hidden.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// A detail as it will be sent, with anything that can't be seen marked, and kept from turning round the words beside it.
const seen = (s) => `<bdi>${showHidden(esc(s), (c) => `<mark class="ga-hid">[${c}]</mark>`)}</bdi>`;
const dayNo = (ms) => Date.parse(localeDate(ms, 'en-CA', { timeZone: appClock.zone })) / 86_400_000;
const STATE = { waiting: 'waiting for a yes', doing: 'being done', done: 'done', failed: 'refused by the system', unknown: 'may have gone through', declined: 'turned down', replaced: 'taken back' };
export const money = (p) => `£${localeNumber(p / 100, 'en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// What a request comes to, in words: pounds, or the number and the currency it names.
export const amountOf = (r) => (r.pence != null ? money(r.pence) : r.cost ? showHidden(r.cost) : '');
const nice = (s) => {
  const t = String(s).replace(/_/g, ' ');
  return /^(sku|id|vat|url)$/i.test(t) ? t.toUpperCase() : t[0].toUpperCase() + t.slice(1);
};
const SAID = { done: 'Done', failed: 'It was refused, so nothing was done', unknown: 'It may or may not have gone through, so check there before asking again', declined: 'Turned down, so nothing was done', replaced: 'This was taken back, so nothing was done', doing: 'Being done now' };
const errLine = (e) => (e ? `<p class="set-msg set-err" role="alert">${esc(e)}</p>` : '');
const codeField = (note) => `<label class="set-field">Code from your authenticator app<input name="code" class="ga-code" inputmode="numeric" autocomplete="one-time-code" required maxlength="40"><span class="set-note">${note}</span></label>`;
// Only a page of this app, never another site.
const nextOf = (s) => (/^\/(?![/\\])[\w/?=&.-]{0,200}$/.test(String(s || '')) ? String(s) : '/');

const lastPart = (f) => f.split('.').filter((x) => !/^\d+$/.test(x)).at(-1) || f;
const partName = (r, f) => nice(Object.keys(r.show).filter((k) => lastPart(k) === lastPart(f)).length > 1 ? f.replace(/\./g, ' ') : lastPart(f));
const listed = (names) => names.join(', ').replace(/, ([^,]*)$/, ' and $1');
// Said first, above everything: what a yes would now be to isn't what was asked about.
function movedNote(r) {
  if (r.status !== 'waiting' || !r.record?.facts) return '';
  const say = r.now.gone ? `This isn’t in ${r.system} any more.` : listed(Object.keys(r.show).filter((f) => r.record.facts[f] !== r.now.facts[f]).map((f) => partName(r, f)));
  return say ? `<p class="set-msg set-err" role="alert">${esc(r.now.gone ? say : `${say} changed in ${r.system} after this was asked.`)} Check why before you say yes.</p>` : '';
}
// The outside record as last read, and what each part said when this was asked if that has moved.
function recordRows(r, read) {
  if (!r.show || r.status !== 'waiting') return '';
  if (!r.now) return `<p class="set-msg set-err" role="alert">TechTeamUp couldn’t read this in ${esc(r.system)} just now, so it can’t be approved yet. Open this page again in a minute.</p>`;
  const say = (f, v) => (v == null || v === '' ? 'Nothing' : r.show[f] === 'money' && !r.cost && toPence(v) != null ? money(toPence(v)) : seen(v));
  const old = r.record?.facts;
  const rows = r.now.gone ? '' : Object.keys(r.show).map((f) => `<div class="ga-row"><dt>${esc(partName(r, f))}</dt><dd>${say(f, r.now.facts[f])}${old && old[f] !== r.now.facts[f] ? `<span class="ga-old">It was ${say(f, old[f])} when this was asked</span>` : ''}</dd></div>`).join('');
  return `<h2 class="sec-h">In ${esc(r.system)} ${read ? 'now' : 'when last read'}</h2>${read ? '' : `<p class="ga-old">TechTeamUp couldn’t read it again just now.</p>`}${r.now.gone ? `<p class="ga-old">This isn’t there${old ? ' any more' : ''}.</p>` : `<dl class="ga-list">${rows}</dl>`}`;
}
// What else went, or is waiting to go, to the same supplier, customer or order.
function otherRows(r, o, when) {
  if (!o || r.status !== 'waiting') return '';
  const cost = (q) => (amountOf(q) ? ` for ${esc(amountOf(q))}` : '');
  const e = o.earlier;
  const past = e ? `<p class="ga-old"><a href="/approve/${e.id}">One like this${cost(e)}</a> ${e.status === 'waiting' ? `is still waiting for a yes, asked ${esc(when(e.askedAt))}` : `was ${STATE[e.status]} on ${esc(when(e.at))}`}. Ones like it wait until someone says yes.</p>` : '';
  if (!o.list.length && !o.unseen) return past;
  const total = (s, words) => (s.n ? `${s.n} ${words}${s.pence ? `, ${money(s.pence)} in all` : ''}` : '');
  const says = [total(o.today, `other${o.today.n === 1 ? '' : 's'} today`), o.week.n > o.today.n ? total(o.week, 'in the last 7 days') : ''].filter(Boolean).map((x) => `${x}.`).join(' ');
  const rows = o.list.map((q) => `<li><a href="/approve/${q.id}">${esc(q.label)}${amountOf(q) ? `, ${esc(amountOf(q))}` : ''}</a><span class="set-note">${esc(when(q.askedAt))}, ${STATE[q.status]}</span></li>`).join('');
  return `${past}<h2 class="sec-h">Same supplier, customer or order</h2>${says ? `<p>${says}</p>` : ''}${o.list.some((q) => q.cost) ? '<p class="set-note">Any in another currency aren’t in the total.</p>' : ''}${o.unseen ? '<p class="set-note">There are others that only an owner can see.</p>' : ''}${rows ? `<details class="ga-more"${o.list.length < 6 ? ' open' : ''}><summary>${o.list.length === 1 ? 'The other one' : `All ${o.list.length} from the last 7 days`}</summary><ul class="ga-log">${rows}</ul></details>` : ''}`;
}

export function approvalPage({ r, login = null, others = null, read = true, now = Date.now(), task, assistant, why = null, needCode = false, needSetUp = false, error = '', who = '', when = String, held = '' }) {
  const val = (k, v) => (r.pence != null && k === r.amountField ? money(r.pence) : r.fields?.[k] === 'money' && !r.cost ? money(v * 100) : seen(v));
  // In the order its set-up lists them.
  const order = (k) => Object.keys(r.fields || {}).indexOf(k);
  const web = r.kind === 'web' || r.kind === 'connect';
  const names = web ? { what: 'What it does, in the assistant’s words', does: 'What TechTeamUp can tell', who: 'Who can then ask about what it reads there', uses: 'Login used', sends: r.system === 'Commands' ? 'What is sent' : 'What the page sends', address: 'Goes to', people: 'Their numbers here', id: 'Reference' } : {};
  const rows = (login ? `<div class="ga-row"><dt>Login used</dt><dd>${esc(login)}</dd></div>` : '') + Object.entries(r.details).filter(([k]) => !['id', 'people'].includes(k) || r.status !== 'waiting' || !r.system.startsWith('Commands')).sort((x, y) => order(x[0]) - order(y[0])).map(([k, v]) => `<div class="ga-row"><dt>${esc(names[k] || nice(k))}</dt><dd>${val(k, v)}</dd></div>`).join('');
  const again = r.doneBefore && r.status === 'waiting' ? `<p class="set-msg set-err" role="alert">The same thing already went ahead on ${esc(when(r.doneBefore))}. Check this isn’t a repeat.</p>` : '';
  const odd = Object.keys(r.details).filter((k) => hasHidden(r.details[k])).map((k) => names[k] || nice(k));
  const unseen = odd.length ? `<p class="set-msg set-err" role="alert">${esc(listed(odd))} ${odd.length > 1 ? 'have' : 'has'} characters that can’t normally be seen, shown here in square brackets. They would be sent too.</p>` : '';
  const free = r.status === 'waiting' && r.amountField && r.details[r.amountField] === 0 ? '<p class="ga-old">The amount is nothing. Check a price isn’t missing.</p>' : '';
  const days = dayNo(now) - dayNo(r.askedAt);
  const asked = r.status !== 'waiting' ? '' : days > 0 ? `<p class="ga-old">Asked ${days === 1 ? 'yesterday' : `${days} days ago`}, ${esc(when(r.askedAt))}. Check it still needs doing.</p>` : `<p class="set-note">Asked ${esc(when(r.askedAt))}.</p>`;
  const by = r.choice ? 'It went ahead without asking, as an owner chose' : r.permit ? 'A written permission' : who;
  let form;
  if (r.status !== 'waiting') form = `<p class="set-msg ${r.status === 'done' ? 'set-ok' : 'set-err'}" role="status">${SAID[r.status]}.${by ? ` ${esc(by)}, ${esc(when(r.answeredAt))}.` : ''}</p>${r.outcome ? `<details class="ga-more"><summary>What ${esc(r.system)} answered</summary><p class="set-note ga-said">${seen(r.outcome)}</p></details>` : ''}${task ? `<div class="set-acts"><a class="btn secondary" href="/t/${esc(task.ref)}">Back to the task</a></div>` : ''}`;
  else if (held) form = held;
  else if (why) form = errLine(why);
  else if (needSetUp) form = `<p>Before you can approve anything, set up a second sign-in step. It takes a minute.</p><div class="set-acts"><a class="btn primary" href="/second-step?next=/approve/${r.id}">Set it up</a></div>`;
  else form = `<form class="ga-answer" method="post" action="/approve/${r.id}" autocomplete="off"><input type="hidden" name="hash" value="${esc(r.hash)}"><input type="hidden" name="seen" value="${esc(r.seen)}">${needCode ? codeField('Asked once on each device.') : ''}<div class="set-acts"><button class="btn primary" name="answer" value="yes">${esc(r.label)}${r.doneBefore ? ' again' : ''}</button><button class="btn secondary" name="answer" value="no">Don’t do it</button></div></form>`;
  const about = task ? ` on the task <a href="/t/${esc(task.ref)}">${esc(task.title)}</a>` : '';
  return `<div class="widepage set-form"><section class="set-card ga"><h1 class="headline">${esc(r.label)}</h1>${amountOf(r) ? `<p class="ga-amount">${esc(amountOf(r))}</p>` : ''}
    <p class="set-note">${r.status === 'waiting' ? `${esc(assistant)} is asking${about}. ${web ? 'If you say yes, this is sent once, word for word. A page doesn’t always say who is paid or in what currency, so check the task if you’re unsure.' : `If you say yes, TechTeamUp does this in ${esc(r.system)}, once, exactly as shown.`}` : `${esc(assistant)} asked for this${about}, in ${esc(r.system)}.`}</p>
    ${asked}${free}${movedNote(r)}<dl class="ga-list">${rows}</dl>${unseen}${recordRows(r, read)}${otherRows(r, others, when)}${again}${errLine(error)}${form}</section></div>`;
}

export function secondStepPage({ setup = null, spares = null, blocked = false, on = false, passed = false, next = '/', error = '' }) {
  const hidden = `<input type="hidden" name="next" value="${esc(next)}">`;
  let body;
  if (spares) body = `<p>It’s on. Keep these spare codes somewhere safe, away from your email. Each works once if you lose your phone.</p><ul class="ga-spares">${spares.map((s) => `<li>${esc(s)}</li>`).join('')}</ul><div class="set-acts"><a class="btn primary" href="${esc(next)}">I’ve saved them</a></div>`;
  else if (on && passed) body = `<p class="set-msg set-ok" role="status">Your second sign-in step is on, and this device has passed it.</p><div class="set-acts"><a class="btn primary" href="${esc(next)}">Carry on</a></div>`;
  else if (on) body = `<form method="post" action="/second-step" autocomplete="off">${hidden}${codeField('Asked once on each device. A spare code works too.')}<div class="set-acts"><button class="btn primary">Confirm it’s me</button></div></form>`;
  else if (blocked) body = `<p>You need this step before you can approve anything. An owner has to let you set it up. Ask them for a code, which they get in Admin settings, Approvals.</p><form method="post" action="/second-step" autocomplete="off">${hidden}<label class="set-field">The code they gave you<input name="unblock" class="ga-code" autocomplete="off" required maxlength="20"></label><div class="set-acts"><button class="btn primary">Carry on</button></div></form>`;
  else {
    const qr = qrcode(0, 'M');
    qr.addData(setup.url);
    qr.make();
    body = `<p>Add TechTeamUp to an authenticator app, then type the code it shows.</p><div class="ga-qr">${qr.createSvgTag({ cellSize: 5, margin: 10, scalable: true, alt: { text: 'Scan with your authenticator app' } })}</div><div class="set-acts"><a class="btn secondary" href="${esc(setup.url)}">On this phone? Open the app</a></div><p class="set-note">Or type this key into the app.</p><p class="ga-key">${esc(setup.secret.match(/.{1,4}/g).join(' '))}</p>
      <form method="post" action="/second-step" autocomplete="off">${hidden}<label class="set-field">Code<input name="code" class="ga-code" inputmode="numeric" autocomplete="one-time-code" required maxlength="12"></label><div class="set-acts"><button class="btn primary">Turn it on</button></div></form>`;
  }
  return `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Second sign-in step</h1>${errLine(error)}${body}</section></div>`;
}

// One of the agent's own commands (outgate.js), answered where it is read: what it does in the agent's words, then exactly
// what goes out. The page itself is for a device that hasn't had the second step, and for anybody who wants it.
const tapCard = (r) => `<section class="cc ga-tap"><header><h2>${esc(r.details.what)}</h2></header>${r.action === 'connect' ? `<p>It would use the login saved here as ${esc(r.details.keys)}, on ${esc(r.details.site)} only. Anything it wants to change there still comes to you.</p>${r.details.who && r.details.who !== 'Only owners' ? `<p>${esc(listed(r.details.who.split(', ')))} could then ask about what it reads there too.</p>` : ''}` : `<p><strong>${seen(r.details.does)}</strong></p><details class="ga-more"${r.details.sends.length < 700 ? ' open' : ''}><summary>What is sent to ${esc(r.details.site)}</summary><p class="set-note">${seen(r.details.address)}<br>Login used: ${seen(r.details.uses)}</p><pre class="ga-sent">${seen(r.details.sends)}</pre></details>`}${r.tap ? `<form class="ga-answer" method="post" action="/approve/${r.id}"><input type="hidden" name="hash" value="${esc(r.hash)}"><input type="hidden" name="seen" value="${esc(r.seen)}"><input type="hidden" name="back" value="1"><div class="set-acts"><button class="btn primary" name="answer" value="yes">${esc(r.label)}</button><button class="btn secondary" name="answer" value="no">Don’t do it</button></div></form>` : `<div class="set-acts"><a class="btn primary" href="/approve/${r.id}">Check and approve</a></div>`}</section>`;
const rowOf = (r) => r.tap !== undefined ? tapCard(r) : `<div class="grant-row"><span class="grant-text"><span class="gseg">${esc(r.label)}${amountOf(r) ? ` · ${esc(amountOf(r))}` : ''}</span></span><a class="btn primary" href="/approve/${r.id}">Check and approve</a></div>`;
// On the task: what waits for a person's yes.
export const waitingRows = (list) => (list || []).map(rowOf).join('');
export const skillRows = (list) => (list || []).map((d) => `<div class="grant-row"><span class="grant-text"><span class="gseg">Check the skill “${esc(d.name)}”</span></span><a class="btn primary" href="/skill-check/${d.id}">Check it</a></div>`).join('');
// Pressed on the task, it opens the site at once: the address is said here, because a page only looks like the site it claims to be.
const allowCard = (a) => `<section class="cc" id="sign-in-${a.id}"><header><h2>Let ${esc(a.place)} use the assistant’s browser?</h2>${notNow(a)}</header>${a.mine ? `<p>It’s needed to connect ${esc(a.name)}. ${esc(a.people)} could then have the assistant sign in to websites and read them.${a.open ? ` It’s already signed in to ${esc(a.open)}.` : ''}</p><form method="post" action="/assistant-browser/allow"><input type="hidden" name="ask" value="${a.id}"><div class="set-acts"><button class="btn primary" data-wait="Saving…">Let them use it</button><span class="set-note">You can change this in Admin settings, Connections.</span></div></form>` : `<p>${esc(a.owners)} can turn this on for you. They’ve been asked.</p>`}</section>`;
// Who else gets what a login signed in here can read, said before anybody signs in. others: their names, ready to read.
// first: an owner's to open, because people who aren't owners would get what is named ({ names, shows }).
const othersLine = (others, first = null, name = '') => (first ? `<p>${esc(first.names)} could then ask about ${esc(first.shows)}. They share this browser with you, so ${esc(name || 'this site')} can’t be kept to owners here.</p>` : others ? `<p>${esc(others)} could then have the assistant read what your login sees.</p>` : '');
// Whose account it is, said before they sign in, with a tap if that is wrong.
const whoseLine = (a) => (!a.account ? '' : `<form method="post" action="/assistant-browser/whose" class="cc-whose"><input type="hidden" name="ask" value="${a.id}"><p>${a.account.mine ? 'Your own account. The assistant only uses it for what you ask for.' + (a.account.seen ? ' Others on this task can read what it finds and the pages it opens.' : '') : 'A company account.'}${a.account.flip ? ` <button class="btn link">${a.account.mine ? 'It’s a company account' : 'It’s my own account'}</button>` : ''}</p></form>`);
const notNow = (a) => (a.mayStop ? `<form method="post" action="/assistant-browser/not-now"><input type="hidden" name="ask" value="${a.id}"><button class="btn link">Not now</button></form>` : '');
export const signInRows = (list) => (list || []).map((a) => a.waitsFor ? `<section class="cc" id="sign-in-${a.id}"><header><h2>Waiting for ${esc(a.waitsFor)} to sign in to ${esc(a.name || a.site)}</h2></header></section>` : a.allow ? allowCard(a) : `<section class="cc" id="sign-in-${a.id}"><header><h2>Sign in to ${esc(a.name)}</h2>${notNow(a)}</header><p>${esc(a.why)}</p>${a.left ? `<p>${esc(a.left)}</p>` : ''}${a.can === false ? `<p>${esc(a.who)} can sign in here. They’ve been asked.</p></section>` : `${whoseLine(a)}${othersLine(a.others, a.first, a.name)}<form method="post" action="/assistant-browser"><input type="hidden" name="ask" value="${a.id}"><input type="hidden" name="agent" value="${esc(a.agent)}"><div class="set-acts"><button class="btn primary" data-wait="Opening ${esc(a.name)}…">Open ${esc(a.name)}</button><span class="set-note">It opens ${esc(a.site)}. The assistant can’t see your password.</span></div></form></section>`}`).join('');

const LOG_WORDS = { asked: 'Asked', approved: 'Approved', declined: 'Turned down', done: 'Done', failed: 'Refused by the system', unknown: 'Unclear', replaced: 'Taken back', 'went ahead under a permission': 'Went ahead under a written permission', 'record changed': 'Changed in the system while waiting', 'system set': 'System set up', 'system removed': 'System removed', 'approver set': 'Who can approve changed', 'sign-in started': 'Took over the assistant’s browser', 'sign-in finished': 'Gave the browser back', 'free sites set': 'Sites it can use without asking', 'company logins set': 'Who can use company logins changed', 'asking switched off': 'Asking switched off', 'asking switched on': 'Asking switched back on', 'went ahead without asking': 'Went ahead without asking', 'permission given': 'Written permission added', 'permission ended': 'Written permission ended', 'login filled in': 'Filled in a saved login', 'signed itself in': 'Signed itself in with a saved login', 'could not sign itself in': 'Tried a saved login and stopped', 'site connected': 'Website connected', 'site disconnected': 'Website disconnected', 'signs itself in set': 'Signing in by itself', 'staff sign-in set': 'Staff signing in to websites', 'saved logins connected': 'Saved logins connected', 'saved logins disconnected': 'Saved logins disconnected', 'saved logins connection unclear': 'Saved logins connection not confirmed', 'saved logins disconnection unclear': 'Saved logins disconnection not confirmed', 'look-ups asked for': 'Look-ups login asked for', 'look-ups connected': 'Look-ups connected', 'look-ups disconnected': 'Look-ups disconnected', 'look-ups connection unclear': 'Look-ups connection not confirmed', 'look-ups disconnection unclear': 'Look-ups disconnection not confirmed', 'second step cleared': 'Second sign-in step cleared', 'second step allowed': 'Second sign-in step allowed' };
// An agent's own browser, where the server has one (BROWSER_GATE_URL). agent: whose (its key); name is said when
// there is more than one.
export function browserCard({ agent = 'main', name = '', own = false, signed = [], company = null, sites, owner, error = '', ask = null, asker = '', task = null, others = '', first = null, staff = null }) {
  const whose = `<input type="hidden" name="agent" value="${esc(agent)}">${ask ? `<input type="hidden" name="ask" value="${ask.id}">` : ''}`;
  // Asked for on a task: the site is said plainly, because a page only looks like the site it claims to be.
  if (ask) return `<section class="set-card"><h1 class="headline">Sign in to ${esc(ask.site)}</h1><p>${esc(asker)} needs this${task ? ` for <a href="/t/${esc(task.ref)}">${esc(task.title)}</a>` : ''}. ${esc(ask.why)}</p><p>Only carry on if ${esc(ask.site)} is where you normally sign in. ${esc(asker)} can’t see the password. Afterwards it stays signed in, for ${own ? 'your work only' : 'the work it does here'}.</p>${othersLine(others, first, ask.name)}${errLine(error)}<form method="post" action="/assistant-browser" class="ga-form">${whose}<input type="hidden" name="url" value="${esc(ask.url)}"><div class="set-acts"><button class="btn primary" data-wait="Opening…">Open ${esc(ask.site)}</button></div></form></section>`;
  return `<section class="set-card" id="browser${agent === 'main' ? '' : `-${esc(agent)}`}"><h2 class="sec-h">${own ? 'Your sites' : company ? 'Company logins' : name ? `${esc(name)}’s browser` : 'The assistant’s browser'}</h2><p class="set-note">${company ? `For sites where the company has one login. Everybody’s other sites are in a browser of their own.${company.on.length ? ` Signed in to ${esc(listed(company.on))}.` : ''}` : ''} ${own ? `Sign in to a website once and the assistant can use it for your work. It uses your login for nobody else.${signed.length ? ` You’ve signed in to ${esc(listed(signed))}.` : ''}` : 'It can open and read most websites.'} Anything it would send, like a form or a payment, waits for a yes${owner ? ', except on sites you list below' : ''}.</p>${errLine(error)}
    <form method="post" action="/assistant-browser" class="ga-form">${whose}<label class="set-field">${own ? 'Which website?' : 'Sign the browser in to a site'}<input name="url" required maxlength="500" inputmode="url" autocapitalize="off" placeholder="${own ? 'example.com' : 'https://'}"><span class="set-note">You sign in yourself. The assistant can’t see the password.</span></label>${own || company ? '' : othersLine(others)}<div class="set-acts"><button class="btn primary" data-wait="Opening…">Open the site</button></div></form>
    ${company ? `<form method="post" action="/admin/approvals/company-logins" class="ga-form"><fieldset class="set-field"><legend>Whose work can use them</legend>${company.people.map((p) => `<label class="ga-tick"><input type="checkbox" name="who" value="${p.id}"${company.who.includes(p.id) ? ' checked' : ''}> ${esc(p.name)}</label>`).join('')}</fieldset><div class="set-acts"><button class="btn secondary">Save</button></div></form>` : ''}
    ${staff ? `<form method="post" action="/admin/approvals/staff-sign-in" class="ga-form"><p>${staff.on ? 'Staff can sign in to ordinary websites when a task they can see asks for it and their work uses this browser. They use their own logins. What they sign in to can then be read for everyone whose work uses this browser. A site waits for an owner when the assistant recognises it as showing money, pay or a mailbox.' : 'Only owners, and people who can approve sending on a website, can sign in to websites.'}</p><input type="hidden" name="on" value="${staff.on ? '' : '1'}"><div class="set-acts"><button class="btn secondary">${staff.on ? 'Stop staff signing in' : 'Let staff sign in'}</button></div></form>` : ''}
    ${owner ? `<details class="ga-more"><summary>Sites it can use without asking</summary><form method="post" action="/admin/approvals/free-sites" class="ga-form">${whose}<label class="set-field">One site per line<textarea name="sites" rows="4" maxlength="5000" spellcheck="false" placeholder="example.com">${esc((sites || []).join('\n'))}</textarea></label><p>On a site listed here it can change prices, place orders, send messages and delete things, and nobody checks first. A payment it can recognise still asks, but not every site makes that clear, so an order on a saved card could go through. A page or email with hidden instructions could also trick it. You’re responsible for what it does there. Banks and payment companies can’t be listed. Take a site off to have it ask again.</p><label class="ga-tick"><input type="checkbox" name="sure" value="1" required> I’m happy for it to do anything on these sites without asking</label><div class="set-acts"><button class="btn primary">Save</button></div></form></details>` : ''}</section>`;
}
export const signInPage = ({ agent = 'main', live, site = '', until, when }) => `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Sign in${site ? ` to ${esc(site)}` : ' below'}</h1><p class="set-note">Tap a box in the page, then type in the bar under it. Check the address above the page before you type a password. The assistant can’t use its browser until you finish. This closes by itself at ${esc(when(until * 1000))}.</p><iframe class="ga-live" src="${esc(live)}" title="The assistant’s browser"></iframe><form method="post" action="/assistant-browser/done"><input type="hidden" name="agent" value="${esc(agent)}"><div class="set-acts"><button class="btn primary">I’ve finished</button></div></form></section></div>`;

const moved = (w) => (w.now.gone || w.was.gone ? (w.now.gone ? 'no longer there' : 'there again') : Object.keys(w.now.facts).filter((k) => w.now.facts[k] !== w.was.facts[k]).map((k) => `${k}: ${showHidden(w.was.facts[k])} to ${showHidden(w.now.facts[k])}`).join(', '));
export function settingsPage({ passed, on, browser = '', systems = [], people = [], approvers = [], permits = [], choices = [], log = [], broken = null, when = String }) {
  if (!passed) return `<section class="set-card"><h2 class="sec-h">Approvals</h2><p>${on ? 'Confirm it’s you on this device to see and change these.' : 'Set up your second sign-in step first. It takes a minute.'}</p><div class="set-acts"><a class="btn primary" href="/second-step?next=/admin/approvals">${on ? 'Confirm it’s me' : 'Set it up'}</a></div></section>`;
  const nameOf = (id) => people.find((p) => p.id === id)?.name || 'Someone';
  const kindOpts = Object.entries(KINDS).filter(([k]) => k !== 'connect').map(([k, l]) => `<option value="${k}">${l}</option>`).join('');
  const sys = systems.filter((s) => !s.builtIn).map((s) => `<li class="key-row"><span><b>${esc(s.name)}</b><span class="set-note">${esc(Object.values(s.actions).map((a) => a.label).join(', '))}</span></span><form method="post" action="/admin/approvals/system-off" data-confirm="Remove ${esc(s.name)} and its key?"><input type="hidden" name="name" value="${esc(s.name)}"><button class="btn secondary">Remove</button></form></li>`).join('');
  const who = approvers.map((a) => `<li class="key-row"><span><b>${esc(nameOf(a.user_id))}</b><span class="set-note">${esc(KINDS[a.kind])}, ${a.max_pence == null ? 'any amount' : `up to ${money(a.max_pence)} each`}</span></span><form method="post" action="/admin/approvals/approver"><input type="hidden" name="person" value="${a.user_id}"><input type="hidden" name="kind" value="${a.kind}"><input type="hidden" name="remove" value="1"><button class="btn secondary">Remove</button></form></li>`).join('');
  const staff = people.filter((p) => !p.owner);
  const label = (s, a) => systems.find((x) => x.name === s)?.actions[a]?.label || a;
  const pos = permits.map((p) => {
    const lim = [...Object.entries(JSON.parse(p.fixed)).map(([k, v]) => `${nice(k)} is ${v}`), ...Object.entries(JSON.parse(p.most)).map(([k, v]) => `${nice(k)} up to ${v}`), `${p.per_day} a day`, ...(p.pence_day ? [`${money(p.pence_day)} a day in all`] : []), `until ${when(p.ends_at)}`];
    return `<li class="key-row"><span><b>${esc(label(p.system, p.action))}</b><span class="set-note">${esc(lim.join(', '))}</span><span class="set-note">“${esc(p.words)}”</span></span><form method="post" action="/admin/approvals/permit-end"><input type="hidden" name="id" value="${p.id}"><button class="btn secondary">End it</button></form></li>`;
  }).join('');
  const says = (c) => (!c ? 'Always asks' : c.mode === 'over' ? `Asks above ${money(c.each_pence)}, up to ${c.per_day} a day` : `Goes ahead and tells you, up to ${c.per_day} a day`);
  const rows = systems.filter((s) => !s.builtIn).flatMap((s) => [...new Set(Object.values(s.actions).map((a) => a.kind))].map((kind) => {
    const c = choices.find((x) => x.system === s.name && x.kind === kind);
    const head = `<b>${esc(s.name)}, ${esc(KINDS[kind].toLowerCase())}</b><span class="set-note">${esc(ALWAYS_ASK.includes(kind) ? 'Always asks. This one can’t be changed.' : says(c))}</span>`;
    if (ALWAYS_ASK.includes(kind)) return `<li class="key-row"><span>${head}</span></li>`;
    const amount = Object.values(s.actions).some((a) => a.kind === kind && a.amount);
    const pick = (v, l) => `<label class="ga-tick"><input type="radio" name="mode" value="${v}"${(c?.mode || 'ask') === v ? ' checked' : ''}> ${l}</label>`;
    return `<li class="key-row ga-choice"><details><summary><span>${head}</span></summary><form method="post" action="/admin/approvals/choice" class="ga-form"><input type="hidden" name="system" value="${esc(s.name)}"><input type="hidden" name="kind" value="${esc(kind)}">${pick('ask', 'Always ask')}${amount ? `${pick('over', 'Ask above this amount')}<label class="set-field ga-under">Amount for each one, in £<input name="each" class="ga-code" inputmode="decimal" maxlength="15" value="${c?.each_pence ? c.each_pence / 100 : ''}"></label>` : ''}${pick('go', 'Go ahead and tell me')}<label class="set-field">Most times a day without asking<input name="per_day" class="ga-code" inputmode="numeric" maxlength="6" value="${c?.per_day || ''}"></label><p>Without asking, a mistake can repeat until someone notices, up to that many times a day. What goes ahead is shown on its task and in the record below. You’re responsible for actions you’ve switched asking off for. Switch it back to Always ask here at any time.</p><div class="set-acts"><button class="btn primary">Save</button></div></form></details></li>`;
  })).join('');
  const steps = people.map((p) => `<li class="key-row"><span><b>${esc(p.name)}</b><span class="set-note">${p.step ? 'On' : p.blocked ? 'Waiting for you to let them set it up' : 'Not set up'}</span></span>${p.me ? '' : p.step ? `<form method="post" action="/admin/approvals/step" data-confirm="Only do this once you’ve spoken to ${esc(p.name)}. It signs them out everywhere. Clear it?"><input type="hidden" name="person" value="${p.id}"><button class="btn secondary" name="do" value="clear">Lost their phone</button></form>` : p.blocked ? `<form method="post" action="/admin/approvals/step" data-confirm="Only do this once you’ve spoken to ${esc(p.name)}. Let them?"><input type="hidden" name="person" value="${p.id}"><button class="btn secondary" name="do" value="allow">Let them</button></form>` : ''}</li>`).join('');
  const lines = log.map((l) => {
    const w = JSON.parse(l.what);
    // What was switched: the kind, what it is now and what it was, since the record is what shows who allowed what.
    const as = (c) => (!c || c.mode === 'ask' ? 'always ask' : `${c.mode === 'over' ? `ask above ${money(c.eachPence)}` : 'go ahead and tell'}, up to ${c.perDay} a day`);
    const switched = /^asking switched/.test(w.event) ? `${KINDS[w.kind]}: now ${as(w)}, was ${as(w.was)}` : '';
    const sites = w.event === 'free sites set' ? [w.added?.length ? `added ${w.added.join(', ')}` : '', w.removed?.length ? `taken off ${w.removed.join(', ')}` : ''].filter(Boolean).join(', ') : '';
    const bits = [['login filled in', 'signed itself in', 'could not sign itself in'].includes(w.event) ? w.login : '', w.label || w.system || w.site || (sites ? '' : w.sites?.join(', ')), w.agent_name && /^(look-ups|saved logins)/.test(w.event) ? `for ${w.agent_name}` : '', switched, sites, w.why || '', w.details ? Object.entries(w.details).map(([k, v]) => `${nice(k)}: ${typeof v === 'number' && inPounds(w.details) && ['money', 'amount'].includes(systems.find((x) => x.name === w.system)?.actions[w.action]?.fields[k] || k) ? money(v * 100) : showHidden(v)}`).join(', ') : '', w.event === 'record changed' ? moved(w) : '', w.by ? `by ${w.name || nameOf(w.by)}` : '', w.asked_by ? `asked by ${w.asked_by}` : '', w.request ? `request ${w.request}` : ''].filter(Boolean);
    return `<li><b>${esc(LOG_WORDS[w.event] || w.event)}</b> <span>${esc(bits.join(' · '))}</span>${w.agreed ? `<span class="set-note">Agreed to: ${esc(w.agreed)}</span>` : ''}<span class="set-note">${esc(when(l.at))}</span></li>`;
  }).join('');
  return `<section class="set-card"><h2 class="sec-h">Who can approve</h2><p class="set-note">Owners can approve everything. Add anyone else here.</p>${who ? `<ul class="key-list">${who}</ul>` : ''}
    ${staff.length ? `<form method="post" action="/admin/approvals/approver" class="ga-form"><label class="set-field">Person<select name="person">${staff.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label><label class="set-field">Can approve<select name="kind">${kindOpts}</select></label><label class="set-field">Limit for each one, in £<input name="max" class="ga-code" inputmode="decimal" maxlength="15"></label><label class="ga-tick"><input type="checkbox" name="any" value="1"> No limit, any amount</label><div class="set-acts"><button class="btn primary">Add this person</button></div></form>` : ''}</section>
  <section class="set-card"><h2 class="sec-h">What it asks about</h2><p class="set-note">Payments always ask. The same thing twice in a day asks too, and so does a later version of one that’s waiting, was turned down or was taken back.</p>${rows ? `<ul class="key-list">${rows}</ul>` : '<p>No systems are set up yet, so there’s nothing to choose.</p>'}${pos ? `<h3 class="set-h3">Written permissions</h3><ul class="key-list">${pos}</ul>` : ''}</section>
  <section class="set-card"><h2 class="sec-h">Second sign-in step</h2><p class="set-note">Everyone who approves needs one. They’re asked to set it up the first time they open something to approve.</p><ul class="key-list">${steps}</ul></section>
  <section class="set-card"><h2 class="sec-h">Systems</h2><p class="set-note">The key saved here is used only after someone approves, or where you’ve switched asking off above. The assistant never sees it, and needs its own read-only key.</p>${sys ? `<ul class="key-list">${sys}</ul>` : ''}
    <details class="ga-more"><summary>Add or change one</summary><form method="post" action="/admin/approvals/system" class="ga-form" autocomplete="off"><label class="set-field">Name<input name="name" required maxlength="60"></label><label class="set-field">Address<input name="address" required maxlength="300" placeholder="https://"></label><label class="set-field">Header its key goes in<input name="header" maxlength="60" value="Authorization"></label><label class="set-field">Key<input name="key" type="password" autocomplete="off" maxlength="8000"><span class="set-note">Leave blank to keep the saved one.</span></label><label class="set-field">Actions<textarea name="actions" rows="8" required maxlength="20000" spellcheck="false"></textarea><span class="set-note">In the form the docs show.</span></label><div class="set-acts"><button class="btn primary">Save</button></div></form></details></section>
  ${browser}
  <section class="set-card"><h2 class="sec-h">Record</h2>${broken ? `<p class="set-msg set-err" role="alert">This record was changed after it was written, from line ${broken}. Compare it with the copy kept off this server.</p>` : '<p class="set-note">Each line is sealed to the one before it, so a change shows.</p>'}<ol class="ga-log">${lines || '<li>Nothing yet.</li>'}</ol></section>`;
}

export function gatedRoutes(app, { mayRead = () => true, browsers = new Map(), signIns = null, signsItself = () => false, signedIn = () => {}, othersOn = () => '', ownersFirst = () => null, staffMaySign = () => false, takesGuests = async () => false, notKept = () => {}, signedInStill = () => true, staffSignIn = null, gate, second, auth, layout, adminShell, adminOnly, people, taskOf, canSee, nameOf, loginOf = () => null, ownSaved = null, tell, sameSite, assistant, when, heldYes = null, waitsForUndo = () => false, yesSaid = null, userOf = null, heldLine = null }) {
  const about = (id) => `g${id}`;
  const heldOn = (id) => heldYes?.on(about(id)) || null;
  // A yes whose few seconds of Undo are over (heldyes.js): checked again in full, by whoever said it.
  heldYes?.sends('gated', async (h, { id, ...said }) => {
    const r = await gate.approve({ id, user: userOf(h.user_id), ...said, at: h.asked_at });
    tell(taskOf(r.taskId), r, nameOf(h.user_id));
  });
  const form = express.urlencoded({ extended: false, limit: '64kb' });
  const show = (res, title, wide, status = 200) => res.status(status).set('Cache-Control', 'no-store').type('html').send(layout({ title, wide }, res));
  const no = (res, status = 404) => res.status(status).type('text').send(status === 403 ? 'Forbidden' : 'Not found.');
  // The device's own login, from its cookie. Never req.user alone.
  const device = (req) => {
    const s = auth?.session(req);
    return s && req.user && s.user_id === req.user.id ? s.token_hash : null;
  };
  // Open to whoever sees its task, and to whoever may approve it (without the task's name if they can't see that).
  const find = (req) => {
    if (!device(req)) return null;
    let r;
    try {
      r = gate.view(req.params.id);
    } catch {
      return null;
    }
    const task = taskOf(r.taskId);
    const sees = !!task && canSee(req.user, task);
    return sees || !gate.whyNot(req.user, r.id) ? { r, task, sees } : null;
  };
  const page = async (req, res, { r, task, sees }, error = '', status = 200) => {
    if (!error && r.status === 'waiting' && heldOn(r.id)?.status === 'refused') error = heldOn(r.id).error;
    // The live record, as the page opens. After a tap it has just been read.
    const read = error ? status !== 502 : await gate.look(r.id);
    r = gate.view(r.id);
    if (!mayRead(req.user, r)) r = { ...r, outcome: '' };
    show(res, r.label, approvalPage({ r, login: loginOf(r), read, others: gate.others(r.id, req.user), task: sees ? task : null, assistant: assistant(task), error, when, why: gate.whyNot(req.user, r.id), needSetUp: !second.has(req.user.id), needCode: !second.passed(req.user.id, device(req)), who: r.answeredBy ? nameOf(r.answeredBy) : '', held: ['pending', 'sending'].includes(heldOn(r.id)?.status) ? heldLine(heldOn(r.id)) : '' }), status);
  };
  app.get('/approvals', (req, res) => {
    if (!device(req)) return no(res);
    const mine = gate.everyWaiting().filter((r) => !gate.whyNot(req.user, r.id));
    show(res, 'Waiting for your yes', `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Waiting for your yes</h1>${mine.length ? mine.map(rowOf).join('') : '<p>Nothing is waiting for you.</p>'}</section></div>`);
  });
  const approvalLimit = (limit) => rateLimit({
    windowMs: 60_000,
    limit,
    keyGenerator: (req) => req.user?.id ? `person ${req.user.id}` : ipKeyGenerator(req.ip),
    message: 'Too many approval requests. Wait a minute.',
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  const approvalReads = approvalLimit(120);
  const approvalAnswers = approvalLimit(30);
  app.get('/approve/:id', approvalReads, (req, res) => {
    const f = find(req);
    if (!f) return no(res);
    return page(req, res, f);
  });
  app.post('/approve/:id', approvalAnswers, form, async (req, res) => {
    const f = find(req);
    if (!f) return no(res);
    if (!sameSite(req)) return no(res, 403);
    const session = device(req);
    try {
      const why = gate.whyNot(req.user, f.r.id);
      if (why) throw Object.assign(new Error(why), { status: 403 });
      if (!['yes', 'no'].includes(req.body?.answer)) throw Object.assign(new Error('Choose one of the buttons.'), { status: 400 });
      if (!second.passed(req.user.id, session)) second.pass(req.user.id, session, req.body?.code);
      const go = { id: f.r.id, user: req.user, session, hash: String(req.body?.hash || ''), seen: String(req.body?.seen || '') };
      if (req.body.answer === 'yes' && waitsForUndo(req)) {
        await gate.ready(go);
        const h = heldYes.hold({ kind: 'gated', about: about(f.r.id), taskId: f.r.taskId, userId: req.user.id, label: f.r.label, body: { id: go.id, session, hash: go.hash, seen: go.seen } });
        return res.json(yesSaid(req, h, f.sees ? f.task.title : f.r.label, f.sees ? `Approved “${f.r.label}”` : 'Approved', f.sees ? f.task.ref : ''));
      }
      heldYes?.drop(about(f.r.id)); // a no, or a yes given without the wait, settles it instead
      const r = req.body.answer === 'yes' ? await gate.approve(go) : gate.decline(go);
      tell(f.task, r, nameOf(req.user.id));
      res.redirect(303, req.body.back === '1' && f.sees && f.task ? `/t/${f.task.ref}` : `/approve/${r.id}`);
    } catch (e) {
      await page(req, res, f, e.status ? e.message : 'Something went wrong. Check the system before trying again.', e.status || 500);
    }
  });

  const stepPage = (req, res, { error = '', status = 200, next = '/' } = {}) => {
    const id = req.user.id;
    const on = second.has(id);
    const blocked = !on && !second.mayStart(id);
    show(res, 'Second sign-in step', secondStepPage({ on, blocked, next, error, passed: second.passed(id, device(req)), setup: on || blocked ? null : second.start(id, req.user.email, { again: !!error }) }), status);
  };
  app.get('/second-step', (req, res) => (device(req) ? stepPage(req, res, { next: nextOf(req.query.next) }) : no(res)));
  app.post('/second-step', form, (req, res) => {
    if (!device(req)) return no(res);
    if (!sameSite(req)) return no(res, 403);
    const next = nextOf(req.body?.next);
    try {
      if (req.body?.unblock != null) {
        second.unblock(req.user.id, req.body.unblock);
        return res.redirect(303, `/second-step?next=${encodeURIComponent(next)}`);
      }
      if (second.has(req.user.id)) {
        second.pass(req.user.id, device(req), req.body?.code);
        return res.redirect(303, next);
      }
      show(res, 'Second sign-in step', secondStepPage({ next, spares: second.confirm(req.user.id, device(req), req.body?.code) }));
    } catch (e) {
      stepPage(req, res, { error: e.message, status: e.status || 400, next });
    }
  });

  // ---- a person signs an agent's browser in ----
  // Whoever may approve what it sends may drive it: while they do, what they send goes. Several agents:
  // `agent` says whose, on every form and on the web server's own question.
  // The task's ask behind this page, when there is one: it says whose browser, and only while it is open.
  const askOf = (req) => {
    const a = signIns && /^\d+$/.test(String(req.body?.ask || req.query?.ask || '')) ? signIns.get(req.body?.ask || req.query.ask) : null;
    return a?.open ? a : null;
  };
  const whose = (req) => {
    // With a browser each, theirs unless another is named. The web server's own question names none for the company's.
    const k = String(askOf(req)?.agent || req.body?.agent || req.query?.agent || (browsers.own && req.user && !req.path.endsWith('/ok') ? `p${req.user.id}` : 'main'));
    return browserOf(k) ? k : null;
  };
  const browserOf = (k) => browsers.get(k) || browsers.own?.(k) || null;
  const called = (k) => (browsers.size > 1 ? browserOf(k)?.name() || '' : '');
  const isGuest = (req) => browserOf(whose(req)).person == null && !gate.mayKind(req.user, 'web');
  const mayDrive = (req) => {
    if (!whose(req) || !device(req)) return 404;
    // Somebody's own browser is theirs alone, an owner included, and needs no right to approve: what it sends once they
    // have gone still waits for one. The second step is asked for where they have set one up.
    const theirs = browserOf(whose(req)).person;
    if (theirs != null) return theirs !== req.user.id ? 404 : !second.has(req.user.id) || second.passed(req.user.id, device(req)) ? 0 : 401;
    // Staff are let in for one site asked for on a task, and for as long as that is so. As with a browser of their own,
    // the second step is asked for where they have one.
    if (isGuest(req)) {
      const ask = askOf(req) || (drives(req) && signIns?.get(driverOf(whose(req)).ask));
      if (!ask || ask.agent !== whose(req) || !staffMaySign(ask, req.user)) return 403;
      return !second.has(req.user.id) || second.passed(req.user.id, device(req)) ? 0 : 401;
    }
    if (askOf(req) && ownersFirst(askOf(req)) && !people().find((p) => p.id === req.user.id)?.owner) return 403;
    return second.passed(req.user.id, device(req)) ? 0 : 401;
  };
  const drivers = new Map();
  const driverOf = (k) => {
    if (!drivers.has(k)) drivers.set(k, { user: null, session: null, until: 0 });
    return drivers.get(k);
  };
  // Somebody on the staff is in only for as long as they may be: a request withdrawn, a workspace they have left or an
  // owner's switch ends it, with what they had done there.
  const watchGuest = (k) => {
    const d = driverOf(k);
    clearInterval(d.watch);
    let n = 0;
    d.watch = setInterval(() => {
      if (!d.guest || d.until <= Date.now()) return clearInterval(d.watch);
      const a = signIns?.get(d.ask);
      if (a && staffMaySign(a, { id: d.user }) && signedInStill(d.session) && (!second.has(d.user) || second.passed(d.user, d.session))) {
        // Said every few seconds. The gate shuts it by itself when this stops, as when the app does.
        if (++n % 3 === 0) browserOf(k).call('POST', '/stay', { pass: d.pass }).catch(() => {});
        return;
      }
      clearInterval(d.watch);
      Object.assign(d, { user: null, session: null, until: 0, live: '', ask: null, guest: false });
      const shut = (left) => browserOf(k).call('POST', '/person', { minutes: 0 }).catch(() => left > 0 && d.until <= Date.now() && setTimeout(shut, 2000, left - 1).unref?.());
      shut(10); // and by itself within the ten minutes if none of them gets through
    }, 1500);
    d.watch.unref?.();
  };
  const drives = (req) => {
    const d = whose(req) && driverOf(whose(req));
    return !!d && d.until > Date.now() && d.session === device(req) && d.user === req.user?.id;
  };
  // The browser's gate says which saved logins were filled in since it was last asked, by name: whoever drove it then.
  const filledIn = (k, r, was) => {
    for (const f of Array.isArray(r?.filled) ? r.filled.slice(0, 40) : []) {
      const what = Array.isArray(f?.what) ? f.what.map((x) => ({ username: 'username', password: 'password', code: 'sign-in code' })[x]).filter(Boolean).join(', ') : '';
      gate.record({ event: 'login filled in', login: String(f?.login || '').slice(0, 80), site: String(f?.site || '').slice(0, 200), why: what, ...(was?.user ? { by: was.user, name: nameOf(was.user) } : {}), ...(k === 'main' ? {} : { agent: k }) });
    }
  };
  const notYours = '<div class="widepage set-form"><section class="set-card"><h1 class="headline">Someone else needs to do this</h1><p>You can’t sign the browser in. An owner can do it, or can let you in Admin settings, Approvals.</p></section></div>';
  const back = (k) => `/assistant-browser${k === 'main' && !browsers.own ? '' : `?agent=${k}`}`;
  const cardPage = async (req, res, error = '', status = 200, savedError = '') => {
    const ask = askOf(req);
    const task = ask && taskOf(ask.taskId);
    const own = browserOf(whose(req))?.person != null;
    const saved = own && !ask && ownSaved ? await ownSaved.card(whose(req), savedError).catch(() => '') : '';
    show(res, own ? 'Your sites' : 'The assistant’s browser', `<div class="widepage set-form">${browserCard({ agent: whose(req), name: called(whose(req)), own, signed: own ? browsers.sitesOf(whose(req)) : [], owner: false, error, ask, asker: ask ? assistant(task) : '', task: task && canSee(req.user, task) ? task : null, others: ask ? othersOn(ask.agent, req.user.id) : '', first: ask ? ownersFirst(ask) : null })}${saved}</div>`, status);
  };
  // Somebody's own saved logins, for their own browser: theirs to add and take off, with nobody asked.
  app.post('/assistant-browser/saved', form, async (req, res) => {
    const k = req.user && `p${req.user.id}`;
    if (!ownSaved || !device(req) || browserOf(k)?.person !== req.user.id) return no(res);
    if (!sameSite(req)) return no(res, 403);
    const token = String(req.body?.token || '').trim();
    if (req.body) req.body.token = undefined;
    try {
      const off = !!req.body?.off;
      if (!off && !token) throw bad('Paste the token in the last step.');
      await ownSaved.set(k, off ? null : token);
      gate.record({ event: off ? 'saved logins disconnected' : 'saved logins connected', by: req.user.id, name: nameOf(req.user.id), agent: k });
      res.redirect(303, '/assistant-browser#saved');
    } catch (e) {
      cardPage(req, res, '', 400, e.status ? e.message : 'That didn’t work. Try again in a minute.');
    }
  });
  app.get('/assistant-browser', async (req, res) => {
    const no_ = mayDrive(req);
    if (no_ === 401) return res.redirect(303, `/second-step?next=${encodeURIComponent(askOf(req) ? `/assistant-browser?ask=${askOf(req).id}` : back(whose(req)))}`);
    if (no_ === 403 && askOf(req)) return show(res, 'The assistant’s browser', notYours, 403);
    if (no_) return no(res, no_);
    const driver = driverOf(whose(req));
    if (drives(req) && driver.live) return show(res, 'Sign in', signInPage({ agent: whose(req), live: driver.live, site: driver.site, until: driver.until / 1000, when }));
    cardPage(req, res);
  });
  app.post('/assistant-browser', form, async (req, res) => {
    const no_ = mayDrive(req);
    if (askOf(req) && no_ === 401) return res.redirect(303, `/assistant-browser?ask=${askOf(req).id}`);
    if (askOf(req) && no_ === 403) return show(res, 'The assistant’s browser', notYours, 403);
    if (no_) return no(res, no_);
    if (!sameSite(req)) return no(res, 403);
    const k = whose(req);
    const driver = driverOf(k);
    const ask = askOf(req);
    const guest = isGuest(req);
    if (guest && !ask) return no(res, 403); // only ever where a request sends them
    // An old page or alert, for something since withdrawn or done: never a sign-in nobody is asking for.
    if (req.body?.ask && !ask) return show(res, 'The assistant’s browser', '<div class="widepage set-form"><section class="set-card"><h1 class="headline">Nothing to sign in to</h1><p>That request has been answered or withdrawn.</p></section></div>', 409);
    let url = ask ? ask.url : String(req.body?.url || '').trim();
    if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
    try {
      // Left open on another device of theirs: this one takes over, and the page there stops.
      if ((driver.starting || (driver.until > Date.now() && !drives(req))) && browserOf(k).person == null) throw new Error('Someone else is using it just now.');
      const u = new URL(url);
      u.hostname = u.hostname.replace(/\.+$/, '');
      // With no task asking, the address is all there is to go by. An owner's site stays an owner's here too.
      const isOwner = !!people().find((p) => p.id === req.user.id)?.owner;
      if (!ask && !isOwner && browserOf(k).person == null && ownersFirst({ agent: k, name: '', site: u.hostname, shows: '' })) throw new Error('An owner needs to sign in to this one.');
      driver.starting = true;
      if (guest && !(await takesGuests(k, u.href))) throw new Error('An owner needs to sign in to this one.');
      const r = await browserOf(k).call('POST', '/person', { minutes: 10, url: u.href, ...(guest ? { guest: true } : { fill: signsItself(k) }) }, 120_000); // signing itself in first takes its time
      // Opening takes a while, and it may have been withdrawn meanwhile.
      if (guest && (r.guest !== true || !staffMaySign(signIns.get(ask.id), req.user))) {
        await browserOf(k).call('POST', '/person', { minutes: 0 });
        throw new Error('An owner needs to sign in to this one.');
      }
      filledIn(k, r, { user: driver.last }); // left from a sign-in that ran out of time
      Object.assign(driver, { user: req.user.id, last: req.user.id, session: device(req), until: r.until * 1000, live: r.live, site: u.host, ask: ask?.id || null, guest, pass: String(r.live || '').split('t=')[1] || '' });
      if (guest) watchGuest(k);
      gate.record({ event: 'sign-in started', site: u.host, by: req.user.id, name: nameOf(req.user.id), ...(k === 'main' ? {} : { agent: k }) });
      res.redirect(303, back(k));
    } catch (e) {
      cardPage(req, res, e.code === 'ERR_INVALID_URL' ? 'Give the site’s address.' : e.message, 400);
    } finally {
      driver.starting = false;
    }
  });
  app.post('/assistant-browser/done', form, async (req, res) => {
    if (!whose(req) || !device(req)) return no(res);
    if (!sameSite(req) || !drives(req)) return no(res, 403);
    const k = whose(req);
    try {
      const { ask, site, guest, pass } = driverOf(k);
      // Somebody on the staff had an empty browser of their own. That one site comes across if the request still stands.
      // Ended first, so a Not now pressed meanwhile can't come too late to stop it.
      const was = ask && signIns?.get(ask);
      const stands = guest && staffMaySign(was, req.user) && (!second.has(req.user.id) || second.passed(req.user.id, device(req))) && signIns.end(ask, req.user.id);
      const r = await browserOf(k).call('POST', '/person', { minutes: 0, ...(stands ? { keep: pass } : {}) }, 120_000);
      filledIn(k, r, driverOf(k));
      if (site && !guest && (!ask || !signIns?.get(ask)?.open)) await browsers.signed?.(k, `https://${site}`, req.user.id);
      Object.assign(driverOf(k), { user: null, session: null, until: 0, live: '', ask: null, guest: false });
      gate.record({ event: 'sign-in finished', by: req.user.id, name: nameOf(req.user.id), ...(k === 'main' ? {} : { agent: k }) });
      const a = ask && signIns?.get(ask);
      if (guest && r.kept !== true) {
        const task = a && taskOf(a.taskId);
        if (stands && task) notKept(task, a, nameOf(req.user.id), req.user.id);
        return task && canSee(req.user, task) ? res.redirect(303, `/t/${task.ref}`) : no(res);
      }
      if (stands || (a?.open && signIns.end(a.id, req.user.id))) {
        const task = taskOf(a.taskId);
        await signedIn(task, a, nameOf(req.user.id), req.user.id);
        if (task && canSee(req.user, task)) return res.redirect(303, `/t/${task.ref}`);
      }
      if (ask) return show(res, 'Thank you', `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Thank you</h1><p>The browser is closed to you now, and the assistant carries on with ${esc(site)}.</p></section></div>`);
      res.redirect(303, isOwnerReq(req) && browserOf(k).person == null ? `/admin/approvals#browser${k === 'main' ? '' : `-${k}`}` : back(k));
    } catch (e) {
      show(res, 'The assistant’s browser', `<div class="widepage set-form"><section class="set-card">${errLine(`It didn’t close: ${e.message} It shuts by itself within 10 minutes.`)}</section></div>`, 502);
    }
  });
  // The web server asks this before it opens the live view to anyone (Caddy forward_auth), naming whose browser.
  app.get('/assistant-browser/ok', (req, res) => res.status(!mayDrive(req) && drives(req) ? 204 : 403).end());
  const isOwnerReq = (req) => gate.mayKind(req.user, 'web') && !!people().find((p) => p.id === req.user.id)?.owner;

  // ---- an owner's settings ----
  const settings = async (req, res, msg = {}, status = 200) => {
    const passed = second.passed(req.user.id, device(req));
    let card = '';
    for (const [k, b] of passed ? browsers : []) {
      try {
        card += browserCard({ agent: k, name: called(k), sites: (await b.call('GET', '/free-sites')).sites, owner: true, staff: k === [...browsers.keys()][0] && staffSignIn?.applies() ? { on: staffSignIn.on() } : null, others: req.user ? othersOn(k, req.user.id) : '', company: k === 'main' && browsers.setCompany ? { people: people(), who: browsers.companyWho(), on: browsers.companyOn() } : null });
      } catch {
        card += browserCard({ agent: k, name: called(k), sites: null, owner: false, error: 'The browser isn’t answering just now.' });
      }
    }
    const on = second.has(req.user.id);
    show(res, 'Admin settings', adminShell(settingsPage(!passed ? { passed, on } : { passed, on, when, browser: card, systems: gate.systems(), approvers: gate.approvers(), permits: gate.permits(), choices: gate.choices(), log: gate.recent(50), broken: gate.brokenAt(), people: people().map((p) => ({ ...p, me: p.id === req.user.id, step: second.has(p.id), blocked: !second.has(p.id) && !second.mayStart(p.id) })) }), msg), status);
  };
  app.get('/admin/approvals', (req, res) => {
    if (adminOnly(req, res)) return;
    if (!device(req)) return no(res);
    settings(req, res, { ok: String(req.query.ok || '').slice(0, 200) });
  });
  const change = (path, fn) => app.post(`/admin/approvals/${path}`, form, async (req, res) => {
    if (adminOnly(req, res)) return;
    if (!device(req)) return no(res);
    if (!sameSite(req)) return no(res, 403);
    const b = req.body || {};
    try {
      if (!second.passed(req.user.id, device(req))) throw Object.assign(new Error("Confirm it’s you first."), { status: 401 });
      const ok = await fn(req.user, device(req), b);
      if (ok.say) return settings(req, res, { ok: ok.say }); // never in an address, which is kept in histories
      res.redirect(303, `/admin/approvals?ok=${encodeURIComponent(ok)}`);
    } catch (e) {
      settings(req, res, { error: e.status ? e.message : 'That didn’t save. Check what you typed.' }, e.status || 400);
    }
  });
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  const pounds = (s, m) => {
    const p = toPence(String(s || '').replace(/[£,\s]/g, ''));
    if (p == null) throw bad(m);
    return p;
  };
  change('system', (u, s, b) => {
    let actions;
    try {
      actions = JSON.parse(b.actions);
    } catch {
      throw bad('The actions aren’t in the right form.');
    }
    const key = String(b.key || '');
    const header = String(b.header || '').trim();
    if (key && (!/^[A-Za-z][A-Za-z0-9-]{0,59}$/.test(header) || /[\r\n]/.test(key))) throw bad('That header or key isn’t right.');
    gate.saveSystem(u, s, { name: String(b.name || '').trim(), baseUrl: String(b.address || '').trim(), headers: key ? { [header]: key } : null, actions });
    return 'Saved.';
  });
  change('free-sites', async (u, s, b) => {
    const k = b.agent ? String(b.agent) : 'main';
    if (!browsers.has(k)) throw bad('There is no browser here.');
    if (!b.sure) throw bad('Tick the box to say you’re happy for it to use these without asking.');
    const before = (await browsers.get(k).call('GET', '/free-sites')).sites || [];
    const sites = [...new Set(String(b.sites || '').split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean))];
    const r = await browsers.get(k).call('POST', '/free-sites', { sites });
    gate.record({ event: 'free sites set', sites: r.sites, added: r.sites.filter((x) => !before.includes(x)), removed: before.filter((x) => !r.sites.includes(x)), by: u.id, name: nameOf(u.id), ...(k === 'main' ? {} : { agent: k }) });
    return 'Saved.';
  });
  change('staff-sign-in', (u, s, b) => {
    if (!staffSignIn?.applies()) throw bad('There is nothing to set here.');
    staffSignIn.set(b.on === '1');
    gate.record({ event: 'staff sign-in set', why: b.on === '1' ? 'on' : 'off', by: u.id, name: nameOf(u.id) });
    return b.on === '1' ? 'Staff can sign in to websites.' : 'Only owners and approvers can sign in now.';
  });
  // Whose work may use the company's own logins, where each person has a browser too.
  change('company-logins', (u, s, b) => {
    if (!browsers.setCompany) throw bad('There is no company browser here.');
    const ids = [].concat(b.who || []).map(Number).filter((id) => people().some((p) => p.id === id));
    browsers.setCompany(ids);
    gate.record({ event: 'company logins set', who: ids.map(nameOf), by: u.id, name: nameOf(u.id) });
    return 'Saved.';
  });
  change('system-off', (u, s, b) => {
    if (gate.systems().find((x) => x.name === String(b.name))?.builtIn) throw bad('That one comes with the server.');
    gate.systemOff(u, s, String(b.name || ''));
    return 'Removed, with its key.';
  });
  change('approver', (u, s, b) => {
    const p = people().find((x) => String(x.id) === String(b.person));
    if (!p) throw bad('Choose a person.');
    gate.setApprover(u, s, p.id, String(b.kind), b.remove ? false : b.any ? null : pounds(b.max, 'Give a limit in pounds, or tick No limit.'));
    return b.remove ? 'Removed.' : `${p.name} can now approve ${KINDS[b.kind].toLowerCase()}.`;
  });
  change('choice', (u, s, b) => {
    gate.setChoice(u, s, { system: b.system, kind: b.kind, mode: b.mode, eachPence: b.mode === 'over' ? pounds(b.each, 'That isn’t an amount.') : null, perDay: /^\d{1,6}$/.test(String(b.per_day || '').trim()) ? Number(b.per_day) : null });
    return b.mode === 'ask' ? 'Saved. It always asks from now on.' : 'Saved. It can go ahead without asking from now on.';
  });
  change('permit-end', (u, s, b) => {
    gate.endPermit(u, s, b.id);
    return 'Ended. It asks from now on.';
  });
  change('step', (u, s, b) => {
    const p = people().find((x) => String(x.id) === String(b.person));
    if (!p || !['clear', 'allow'].includes(b.do)) throw bad('Choose a person.');
    const code = second[b.do](p.id, u.id);
    gate.record({ event: b.do === 'clear' ? 'second step cleared' : 'second step allowed', person: p.id, by: u.id });
    return { say: `Give ${p.name} this code, by phone or in person: ${code}. It works once, for 24 hours.${b.do === 'clear' ? ' They’ve been signed out everywhere.' : ''}` };
  });
}
