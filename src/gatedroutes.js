// The pages for actions only a person can set off (gated.js): check and approve one, the second
// sign-in step, and an owner's settings. Who is asking comes from the login cookie and nothing else:
// the assistant's keys open none of these (auth.js middleware), and there is no tool that answers one.
import express from 'express';
import qrcode from 'qrcode-generator';
import { ALWAYS_ASK, KINDS, toPence } from './gated.js';
import { localeNumber } from './clock.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const money = (p) => `£${localeNumber(p / 100, 'en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nice = (s) => {
  const t = String(s).replace(/_/g, ' ');
  return /^(sku|id|vat|url)$/i.test(t) ? t.toUpperCase() : t[0].toUpperCase() + t.slice(1);
};
const SAID = { done: 'Done', failed: 'It was refused, so nothing was done', unknown: 'It may or may not have gone through, so check there before asking again', declined: 'Turned down, so nothing was done', replaced: 'This was taken back, so nothing was done', doing: 'Being done now' };
const errLine = (e) => (e ? `<p class="set-msg set-err" role="alert">${esc(e)}</p>` : '');
const codeField = (note) => `<label class="set-field">Code from your authenticator app<input name="code" class="ga-code" inputmode="numeric" autocomplete="one-time-code" required maxlength="40"><span class="set-note">${note}</span></label>`;
// Only a page of this app, never another site.
const nextOf = (s) => (/^\/(?![/\\])[\w/?=&.-]{0,200}$/.test(String(s || '')) ? String(s) : '/');

export function approvalPage({ r, task, assistant, why = null, needCode = false, needSetUp = false, error = '', who = '', when = String }) {
  const val = (k, v) => (r.pence != null && k === r.amountField ? money(r.pence) : r.fields?.[k] === 'money' ? money(v * 100) : v);
  // In the order its set-up lists them.
  const order = (k) => Object.keys(r.fields || {}).indexOf(k);
  const web = r.kind === 'web';
  const names = web ? { sends: 'What the page sends', address: 'Goes to', id: 'Reference' } : {};
  const rows = Object.entries(r.details).sort((x, y) => order(x[0]) - order(y[0])).map(([k, v]) => `<div class="ga-row"><dt>${esc(names[k] || nice(k))}</dt><dd>${esc(val(k, v))}</dd></div>`).join('');
  const again = r.doneBefore && r.status === 'waiting' ? `<p class="set-msg set-err" role="alert">The same thing already went ahead on ${esc(when(r.doneBefore))}. Check this isn’t a repeat.</p>` : '';
  const by = r.permit ? 'A written permission' : who;
  let form;
  if (r.status !== 'waiting') form = `<p class="set-msg ${r.status === 'done' ? 'set-ok' : 'set-err'}" role="status">${SAID[r.status]}.${by ? ` ${esc(by)}, ${esc(when(r.answeredAt))}.` : ''}</p>${r.outcome ? `<details class="ga-more"><summary>What ${esc(r.system)} answered</summary><p class="set-note ga-said">${esc(r.outcome)}</p></details>` : ''}${task ? `<div class="set-acts"><a class="btn secondary" href="/t/${esc(task.ref)}">Back to the task</a></div>` : ''}`;
  else if (why) form = errLine(why);
  else if (needSetUp) form = `<p>Before you can approve anything, set up a second sign-in step. It takes a minute.</p><div class="set-acts"><a class="btn primary" href="/second-step?next=/approve/${r.id}">Set it up</a></div>`;
  else form = `<form method="post" action="/approve/${r.id}" autocomplete="off"><input type="hidden" name="hash" value="${esc(r.hash)}">${needCode ? codeField('Asked once on each device.') : ''}<div class="set-acts"><button class="btn primary" name="answer" value="yes">${esc(r.label)}${r.doneBefore ? ' again' : ''}</button><button class="btn secondary" name="answer" value="no">Don’t do it</button></div></form>`;
  const about = task ? ` on the task <a href="/t/${esc(task.ref)}">${esc(task.title)}</a>` : '';
  return `<div class="widepage set-form"><section class="set-card ga"><h1 class="headline">${esc(r.label)}</h1>${r.pence != null ? `<p class="ga-amount">${money(r.pence)}</p>` : ''}
    <p class="set-note">${r.status === 'waiting' ? `${esc(assistant)} is asking${about}. ${web ? 'If you say yes, this is sent once, word for word. A page doesn’t always say who is paid or in what currency, so check the task if you’re unsure.' : `If you say yes, TechTeamUp does this in ${esc(r.system)}, once, exactly as shown.`}` : `${esc(assistant)} asked for this${about}, in ${esc(r.system)}.`}</p>
    <dl class="ga-list">${rows}</dl>${again}${errLine(error)}${form}</section></div>`;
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

const rowOf = (r) => `<div class="grant-row"><span class="grant-text"><span class="gseg">${esc(r.label)}${r.pence != null ? ` · ${money(r.pence)}` : ''}</span></span><a class="btn primary" href="/approve/${r.id}">Check and approve</a></div>`;
// On the task: what waits for a person's yes.
export const waitingRows = (list) => (list || []).map(rowOf).join('');

const LOG_WORDS = { asked: 'Asked', approved: 'Approved', declined: 'Turned down', done: 'Done', failed: 'Refused by the system', unknown: 'Unclear', replaced: 'Taken back', 'went ahead under a permission': 'Went ahead under a written permission', 'system set': 'System set up', 'system removed': 'System removed', 'approver set': 'Who can approve changed', 'sign-in started': 'Took over the assistant’s browser', 'sign-in finished': 'Gave the browser back', 'free sites set': 'Sites it can use without asking', 'permission given': 'Written permission added', 'permission ended': 'Written permission ended', 'second step cleared': 'Second sign-in step cleared', 'second step allowed': 'Second sign-in step allowed' };
// An agent's own browser, where the server has one (BROWSER_GATE_URL). agent: whose (its key); name is said when
// there is more than one.
export function browserCard({ agent = 'main', name = '', sites, owner, error = '' }) {
  const whose = `<input type="hidden" name="agent" value="${esc(agent)}">`;
  return `<section class="set-card" id="browser${agent === 'main' ? '' : `-${esc(agent)}`}"><h2 class="sec-h">${name ? `${esc(name)}’s browser` : 'The assistant’s browser'}</h2><p class="set-note">It can open and read any page. Anything it would send, like a form or a payment, waits for a yes${owner ? ', except on sites you list below' : ''}.</p>${errLine(error)}
    <form method="post" action="/assistant-browser" class="ga-form">${whose}<label class="set-field">Sign the browser in to a site<input name="url" required maxlength="500" inputmode="url" placeholder="https://"><span class="set-note">You type the password yourself. The assistant can’t see it.</span></label><div class="set-acts"><button class="btn primary">Open the site</button></div></form>
    ${owner ? `<details class="ga-more"><summary>Sites it can use without asking</summary><form method="post" action="/admin/approvals/free-sites" class="ga-form">${whose}<label class="set-field">One site per line<textarea name="sites" rows="4" maxlength="5000" spellcheck="false" placeholder="example.com">${esc((sites || []).join('\n'))}</textarea></label><label class="ga-tick"><input type="checkbox" name="sure" value="1" required> I’ve checked none of these handles money, prices, orders, stock or email</label><div class="set-acts"><button class="btn primary">Save</button></div></form></details>` : ''}</section>`;
}
export const signInPage = ({ agent = 'main', live, site = '', until, when }) => `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Sign in${site ? ` to ${esc(site)}` : ' below'}</h1><p class="set-note">Tap a box in the page, then type in the bar under it. Check the address above the page before you type a password. The assistant can’t use its browser until you finish. This closes by itself at ${esc(when(until * 1000))}.</p><iframe class="ga-live" src="${esc(live)}" title="The assistant’s browser"></iframe><form method="post" action="/assistant-browser/done"><input type="hidden" name="agent" value="${esc(agent)}"><div class="set-acts"><button class="btn primary">I’ve finished</button></div></form></section></div>`;

export function settingsPage({ passed, on, browser = '', systems = [], people = [], approvers = [], permits = [], log = [], broken = null, when = String }) {
  if (!passed) return `<section class="set-card"><h2 class="sec-h">Approvals</h2><p>${on ? 'Confirm it’s you on this device to see and change these.' : 'Set up your second sign-in step first. It takes a minute.'}</p><div class="set-acts"><a class="btn primary" href="/second-step?next=/admin/approvals">${on ? 'Confirm it’s me' : 'Set it up'}</a></div></section>`;
  const nameOf = (id) => people.find((p) => p.id === id)?.name || 'Someone';
  const kindOpts = Object.entries(KINDS).map(([k, l]) => `<option value="${k}">${l}</option>`).join('');
  const sys = systems.filter((s) => !s.builtIn).map((s) => `<li class="key-row"><span><b>${esc(s.name)}</b><span class="set-note">${esc(Object.values(s.actions).map((a) => a.label).join(', '))}</span></span><form method="post" action="/admin/approvals/system-off" data-confirm="Remove ${esc(s.name)} and its key?"><input type="hidden" name="name" value="${esc(s.name)}"><button class="btn secondary">Remove</button></form></li>`).join('');
  const who = approvers.map((a) => `<li class="key-row"><span><b>${esc(nameOf(a.user_id))}</b><span class="set-note">${esc(KINDS[a.kind])}, ${a.max_pence == null ? 'any amount' : `up to ${money(a.max_pence)} each`}</span></span><form method="post" action="/admin/approvals/approver"><input type="hidden" name="person" value="${a.user_id}"><input type="hidden" name="kind" value="${a.kind}"><input type="hidden" name="remove" value="1"><button class="btn secondary">Remove</button></form></li>`).join('');
  const staff = people.filter((p) => !p.owner);
  const label = (s, a) => systems.find((x) => x.name === s)?.actions[a]?.label || a;
  const pos = permits.map((p) => {
    const lim = [...Object.entries(JSON.parse(p.fixed)).map(([k, v]) => `${nice(k)} is ${v}`), ...Object.entries(JSON.parse(p.most)).map(([k, v]) => `${nice(k)} up to ${v}`), `${p.per_day} a day`, ...(p.pence_day ? [`${money(p.pence_day)} a day in all`] : []), `until ${when(p.ends_at)}`];
    return `<li class="key-row"><span><b>${esc(label(p.system, p.action))}</b><span class="set-note">${esc(lim.join(', '))}</span><span class="set-note">“${esc(p.words)}”</span></span><form method="post" action="/admin/approvals/permit-end"><input type="hidden" name="id" value="${p.id}"><button class="btn secondary">End it</button></form></li>`;
  }).join('');
  const acts = systems.flatMap((s) => Object.entries(s.actions).filter(([, a]) => !ALWAYS_ASK.includes(a.kind)).map(([k, a]) => `<option value="${esc(`${s.name}/${k}`)}">${esc(a.label)} (${esc(s.name)})</option>`)).join('');
  const steps = people.map((p) => `<li class="key-row"><span><b>${esc(p.name)}</b><span class="set-note">${p.step ? 'On' : p.blocked ? 'Waiting for you to let them set it up' : 'Not set up'}</span></span>${p.me ? '' : p.step ? `<form method="post" action="/admin/approvals/step" data-confirm="Only do this once you’ve spoken to ${esc(p.name)}. It signs them out everywhere. Clear it?"><input type="hidden" name="person" value="${p.id}"><button class="btn secondary" name="do" value="clear">Lost their phone</button></form>` : p.blocked ? `<form method="post" action="/admin/approvals/step" data-confirm="Only do this once you’ve spoken to ${esc(p.name)}. Let them?"><input type="hidden" name="person" value="${p.id}"><button class="btn secondary" name="do" value="allow">Let them</button></form>` : ''}</li>`).join('');
  const lines = log.map((l) => {
    const w = JSON.parse(l.what);
    const bits = [w.label || w.system || w.site || w.sites?.join(', '), w.details ? Object.entries(w.details).map(([k, v]) => `${nice(k)}: ${typeof v === 'number' && ['money', 'amount'].includes(systems.find((x) => x.name === w.system)?.actions[w.action]?.fields[k] || k) ? money(v * 100) : v}`).join(', ') : '', w.by ? `by ${w.name || nameOf(w.by)}` : '', w.request ? `request ${w.request}` : ''].filter(Boolean);
    return `<li><b>${esc(LOG_WORDS[w.event] || w.event)}</b> <span>${esc(bits.join(' · '))}</span><span class="set-note">${esc(when(l.at))}</span></li>`;
  }).join('');
  return `<section class="set-card"><h2 class="sec-h">Who can approve</h2><p class="set-note">Owners can approve everything. Add anyone else here.</p>${who ? `<ul class="key-list">${who}</ul>` : ''}
    ${staff.length ? `<form method="post" action="/admin/approvals/approver" class="ga-form"><label class="set-field">Person<select name="person">${staff.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label><label class="set-field">Can approve<select name="kind">${kindOpts}</select></label><label class="set-field">Limit for each one, in £<input name="max" class="ga-code" inputmode="decimal" maxlength="15"></label><label class="ga-tick"><input type="checkbox" name="any" value="1"> No limit, any amount</label><div class="set-acts"><button class="btn primary">Add this person</button></div></form>` : ''}</section>
  <section class="set-card"><h2 class="sec-h">Can go ahead without asking</h2><p class="set-note">Only what you’ve agreed in writing, and never a payment. The same action with the same details twice, or anything over a limit, still asks.</p>${pos ? `<ul class="key-list">${pos}</ul>` : '<p>Nothing yet, so every action needs a person’s yes.</p>'}
    ${acts ? `<details class="ga-more"><summary>Add one</summary><form method="post" action="/admin/approvals/permit" class="ga-form"><label class="set-field">Action<select name="action">${acts}</select></label><label class="set-field">What was agreed, who wrote it and when<textarea name="words" rows="3" required maxlength="2000"></textarea></label><label class="set-field">Only when these are exactly<textarea name="fixed" rows="2" maxlength="1000" placeholder="supplier = Hollis Freight"></textarea><span class="set-note">One per line. Leave blank for any.</span></label><label class="set-field">The most for each number<textarea name="most" rows="2" maxlength="1000" placeholder="amount = 500"></textarea></label><label class="set-field">Most times in 24 hours<input name="per_day" inputmode="numeric" required maxlength="6"></label><label class="set-field">Most in all in 24 hours, in £<input name="pence_day" inputmode="decimal" maxlength="15"><span class="set-note">Needed when it has an amount.</span></label><label class="set-field">Ends on<input name="ends" type="date" required></label><div class="set-acts"><button class="btn primary">Add it</button></div></form></details>` : ''}</section>
  <section class="set-card"><h2 class="sec-h">Second sign-in step</h2><p class="set-note">Everyone who approves needs one. They’re asked to set it up the first time they open something to approve.</p><ul class="key-list">${steps}</ul></section>
  <section class="set-card"><h2 class="sec-h">Systems</h2><p class="set-note">The key saved here is used only after someone approves, or under a written permission above. The assistant never sees it, and needs its own read-only key.</p>${sys ? `<ul class="key-list">${sys}</ul>` : ''}
    <details class="ga-more"><summary>Add or change one</summary><form method="post" action="/admin/approvals/system" class="ga-form" autocomplete="off"><label class="set-field">Name<input name="name" required maxlength="60"></label><label class="set-field">Address<input name="address" required maxlength="300" placeholder="https://"></label><label class="set-field">Header its key goes in<input name="header" maxlength="60" value="Authorization"></label><label class="set-field">Key<input name="key" type="password" autocomplete="off" maxlength="8000"><span class="set-note">Leave blank to keep the saved one.</span></label><label class="set-field">Actions<textarea name="actions" rows="8" required maxlength="20000" spellcheck="false"></textarea><span class="set-note">In the form the docs show.</span></label><div class="set-acts"><button class="btn primary">Save</button></div></form></details></section>
  ${browser}
  <section class="set-card"><h2 class="sec-h">Record</h2>${broken ? `<p class="set-msg set-err" role="alert">This record was changed after it was written, from line ${broken}. Compare it with the copy kept off this server.</p>` : '<p class="set-note">Each line is sealed to the one before it, so a change shows.</p>'}<ol class="ga-log">${lines || '<li>Nothing yet.</li>'}</ol></section>`;
}

const pairs = (text, fields) => Object.fromEntries(String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
  const i = l.indexOf('=');
  if (i < 1) throw Object.assign(new Error(`Write it as name = value. This line isn’t: ${l}`), { status: 400 });
  const k = l.slice(0, i).trim().toLowerCase().replace(/ /g, '_');
  const v = l.slice(i + 1).trim();
  return [k, fields[k] && fields[k] !== 'text' ? Number(v.replace(/[£,]/g, '')) : v];
}));

export function gatedRoutes(app, { browsers = new Map(), gate, second, auth, layout, adminShell, adminOnly, people, taskOf, canSee, nameOf, tell, sameSite, assistant, when }) {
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
  const page = (req, res, { r, task, sees }, error = '', status = 200) => {
    show(res, r.label, approvalPage({ r, task: sees ? task : null, assistant: assistant(task), error, when, why: gate.whyNot(req.user, r.id), needSetUp: !second.has(req.user.id), needCode: !second.passed(req.user.id, device(req)), who: r.answeredBy ? nameOf(r.answeredBy) : '' }), status);
  };
  app.get('/approvals', (req, res) => {
    if (!device(req)) return no(res);
    const mine = gate.everyWaiting().filter((r) => !gate.whyNot(req.user, r.id));
    show(res, 'Waiting for your yes', `<div class="widepage set-form"><section class="set-card"><h1 class="headline">Waiting for your yes</h1>${mine.length ? mine.map(rowOf).join('') : '<p>Nothing is waiting for you.</p>'}</section></div>`);
  });
  app.get('/approve/:id', (req, res) => {
    const f = find(req);
    if (!f) return no(res);
    page(req, res, f);
  });
  app.post('/approve/:id', form, async (req, res) => {
    const f = find(req);
    if (!f) return no(res);
    if (!sameSite(req)) return no(res, 403);
    const session = device(req);
    try {
      const why = gate.whyNot(req.user, f.r.id);
      if (why) throw Object.assign(new Error(why), { status: 403 });
      if (!['yes', 'no'].includes(req.body?.answer)) throw Object.assign(new Error('Choose one of the buttons.'), { status: 400 });
      if (!second.passed(req.user.id, session)) second.pass(req.user.id, session, req.body?.code);
      const go = { id: f.r.id, user: req.user, session, hash: String(req.body?.hash || '') };
      const r = req.body.answer === 'yes' ? await gate.approve(go) : gate.decline(go);
      tell(f.task, r, nameOf(req.user.id));
      res.redirect(303, `/approve/${r.id}`);
    } catch (e) {
      page(req, res, { ...f, r: gate.view(f.r.id) }, e.status ? e.message : 'Something went wrong. Check the system before trying again.', e.status || 500);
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
  const whose = (req) => {
    const k = String(req.body?.agent || req.query?.agent || 'main');
    return browsers.has(k) ? k : null;
  };
  const called = (k) => (browsers.size > 1 ? browsers.get(k)?.name() || '' : '');
  const mayDrive = (req) => {
    if (!whose(req) || !device(req)) return 404;
    if (!gate.mayKind(req.user, 'web')) return 403;
    return second.passed(req.user.id, device(req)) ? 0 : 401;
  };
  const drivers = new Map([...browsers.keys()].map((k) => [k, { user: null, session: null, until: 0 }]));
  const drives = (req) => {
    const d = drivers.get(whose(req));
    return !!d && d.until > Date.now() && d.session === device(req) && d.user === req.user?.id;
  };
  const back = (k) => `/assistant-browser${k === 'main' ? '' : `?agent=${k}`}`;
  const cardPage = (req, res, error = '', status = 200) => show(res, 'The assistant’s browser', `<div class="widepage set-form">${browserCard({ agent: whose(req), name: called(whose(req)), owner: false, error })}</div>`, status);
  app.get('/assistant-browser', async (req, res) => {
    const no_ = mayDrive(req);
    if (no_ === 401) return res.redirect(303, `/second-step?next=${encodeURIComponent(back(whose(req)))}`);
    if (no_) return no(res, no_);
    const driver = drivers.get(whose(req));
    if (drives(req) && driver.live) return show(res, 'Sign in', signInPage({ agent: whose(req), live: driver.live, site: driver.site, until: driver.until / 1000, when }));
    cardPage(req, res);
  });
  app.post('/assistant-browser', form, async (req, res) => {
    const no_ = mayDrive(req);
    if (no_) return no(res, no_);
    if (!sameSite(req)) return no(res, 403);
    const k = whose(req);
    const driver = drivers.get(k);
    let url = String(req.body?.url || '').trim();
    if (!/^[a-z]+:\/\//i.test(url)) url = `https://${url}`;
    try {
      if (driver.until > Date.now() && !drives(req)) throw new Error('Someone else is using it just now.');
      const u = new URL(url);
      const r = await browsers.get(k).call('POST', '/person', { minutes: 10, url: u.href });
      Object.assign(driver, { user: req.user.id, session: device(req), until: r.until * 1000, live: r.live, site: u.host });
      gate.record({ event: 'sign-in started', site: u.host, by: req.user.id, name: nameOf(req.user.id), ...(k === 'main' ? {} : { agent: k }) });
      res.redirect(303, back(k));
    } catch (e) {
      cardPage(req, res, e.code === 'ERR_INVALID_URL' ? 'Give the site’s address.' : e.message, 400);
    }
  });
  app.post('/assistant-browser/done', form, async (req, res) => {
    if (!whose(req) || !device(req)) return no(res);
    if (!sameSite(req) || !drives(req)) return no(res, 403);
    const k = whose(req);
    try {
      await browsers.get(k).call('POST', '/person', { minutes: 0 });
      Object.assign(drivers.get(k), { user: null, session: null, until: 0, live: '' });
      gate.record({ event: 'sign-in finished', by: req.user.id, name: nameOf(req.user.id), ...(k === 'main' ? {} : { agent: k }) });
      res.redirect(303, isOwnerReq(req) ? `/admin/approvals#browser${k === 'main' ? '' : `-${k}`}` : back(k));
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
        card += browserCard({ agent: k, name: called(k), sites: (await b.call('GET', '/free-sites')).sites, owner: true });
      } catch {
        card += browserCard({ agent: k, name: called(k), sites: null, owner: false, error: 'The browser isn’t answering just now.' });
      }
    }
    const on = second.has(req.user.id);
    show(res, 'Admin settings', adminShell(settingsPage(!passed ? { passed, on } : { passed, on, when, browser: card, systems: gate.systems(), approvers: gate.approvers(), permits: gate.permits(), log: gate.recent(50), broken: gate.brokenAt(), people: people().map((p) => ({ ...p, me: p.id === req.user.id, step: second.has(p.id), blocked: !second.has(p.id) && !second.mayStart(p.id) })) }), msg), status);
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
    if (!b.sure) throw bad('Tick the box to say none of these handles money, prices, orders, stock or email.');
    const sites = [...new Set(String(b.sites || '').split(/[\s,]+/).map((x) => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter(Boolean))];
    const r = await browsers.get(k).call('POST', '/free-sites', { sites });
    gate.record({ event: 'free sites set', sites: r.sites, by: u.id, ...(k === 'main' ? {} : { agent: k }) });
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
  change('permit', (u, s, b) => {
    const at = String(b.action || '').lastIndexOf('/');
    const [system, action] = [String(b.action || '').slice(0, at), String(b.action || '').slice(at + 1)];
    const fields = gate.systems().find((x) => x.name === system)?.actions[action]?.fields || {};
    // To the end of the day given.
    const endsAt = Date.parse(`${b.ends}T23:59:59Z`);
    gate.permit(u, s, { system, action, words: b.words, fixed: pairs(b.fixed, fields), most: pairs(b.most, fields), perDay: Number(b.per_day), penceDay: String(b.pence_day || '').trim() ? pounds(b.pence_day, 'That isn’t an amount.') : null, endsAt });
    return 'Added. It can now go ahead without asking, inside those limits.';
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
