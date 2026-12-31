// The Connections screens: what each one shows, and who can use it, by name.
import { words } from './connectionuse.js';
import { workspaceIcon } from './workspaces.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const svg = (p) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const ICONS = {
  linnworks: svg('<path d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5z"/><path d="m4 8.5 8 4.5 8-4.5M12 13v7"/>'),
  xero: svg('<path d="M6 3.5h12v17l-2.4-1.6-2.4 1.6-2.4-1.6-2.4 1.6L6 20.5z"/><path d="M9 8.5h6M9 12.5h6"/>'),
  outlook: svg('<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/>'),
  slack: svg('<path d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5Z"/>'),
  onepassword: svg('<circle cx="8" cy="15.5" r="4"/><path d="m11 12.5 8.5-8.5M16 7.5l2.5 2.5"/>'),
  web: svg('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c5 5.2 5 11.8 0 17M12 3.5c-5 5.2-5 11.8 0 17"/>'),
  browser: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M3.5 9h17"/>'),
  other: svg('<path d="M9 7V3.5M15 7V3.5M7 7h10v4a5 5 0 0 1-10 0zM12 16v4.5"/>'),
};
const icon = (k) => `<span class="cx-ic">${ICONS[k] || (/^web-/.test(k) ? ICONS.browser : ICONS.other)}</span>`;
const PEOPLE = svg('<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.2a3.2 3.2 0 0 1 0 5.6M17.5 14a5.5 5.5 0 0 1 3 5"/>');
const LOCK = svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>');

// Who can use it, by name, a line for each workspace it works in.
export function whoList(u, me = null) {
  const name = (p) => (p.id === me ? 'you' : p.name.replace(/ /g, '\u00a0'));
  const order = (list) => (me ? [...list].sort((x, y) => (y.id === me) - (x.id === me)) : list);
  const say = (list) => words(order(list).map(name)).replace(/^you\b/, 'You');
  if (!u.people.length) return `<div class="cx-who none">${LOCK}<span>Nobody can use it yet</span></div>`;
  const only = u.owners ? '<small>Only company owners</small>' : '';
  if (!u.places.length) return `<div class="cx-who">${u.owners ? LOCK : PEOPLE}<span><b>${esc(say(u.people))}</b>${u.owners ? '<small>Only company owners, in work nobody else can see</small>' : ''}</span></div>`;
  const groups = [];
  for (const w of u.places) {
    const k = w.people.map((p) => p.id).join();
    const g = groups.find((x) => x.k === k);
    if (g) g.names.push(w.name);
    else groups.push({ k, people: w.people, names: [w.name] });
  }
  return `<div class="cx-who">${u.owners ? LOCK : PEOPLE}<span>${groups.map((g) => `<span class="cx-g"><b>${esc(say(g.people))}</b><small>in&nbsp;${esc(words(g.names))}</small></span>`).join('')}${only}</span></div>`;
}

// One line of the list. acts: its buttons. state: '' or a pill.
const row = ({ id = '', key, name, about, who = '', acts = '', off = false, state = '' }) => `<li class="cx-row${off ? ' off' : ''}"${id ? ` id="${id}"` : ''}>${icon(key)}<div class="cx-what"><h3>${esc(name)}${state}</h3><p>${esc(about)}</p></div>${who}<div class="cx-acts">${acts}</div></li>`;
// The Connected beside it says that part already.
const shortly = (said) => said.replace(/^Connected\. (?=\S)/, '');
const ON = '<span class="pill h-ok"><i></i>Connected</span>';

// The company's connections, for an owner. systems: null where the install has none to offer.
export function connectionsList({ systems = null, others = [], error = '' }) {
  if (!systems && !others.length) return '';
  const sys = (systems || []).map((x) => row({
    id: `s-${x.svc}`, key: x.svc, name: x.name, off: !x.on, about: x.on && x.said ? shortly(x.said) : x.looks, state: x.on ? ON : '',
    who: x.on ? whoList(x.uses) : x.asked ? `<div class="cx-who">${PEOPLE}<span><b>Waiting for ${esc(x.asked)}</b><small>to add the login</small></span></div>` : '',
    acts: `<a class="btn ${x.on || x.asked ? 'secondary' : 'primary'}" href="/admin/systems/${x.svc}" aria-label="${x.on || x.asked ? 'Change' : 'Connect'} ${esc(x.name)}">${x.on || x.asked ? 'Change' : 'Connect'}</a>`,
  })).join('');
  const rest = others.map((c) => row({ key: c.name, name: c.title, about: c.looks, who: whoList(c.uses), acts: c.can ? `<a class="btn secondary" href="/admin/connections/use/${encodeURIComponent(c.name)}" aria-label="Change who can use ${esc(c.title)}">Change</a>` : '' })).join('');
  return `<h2 class="sec-h cx-h">What the assistant can use</h2><section class="set-card cx">${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}<ul class="cx-list">${sys}${rest}</ul></section>`;
}

// The same list as one person who isn't an owner sees it: what works for them, and where. Anything else is said to
// be off for them in the same words whether an owner has it or nobody has, so it tells them nothing about others.
export function myConnections({ mine, rest, owners, me, error = '' }) {
  return `<div class="widepage"><h1 class="headline">Connections</h1>${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}
  ${mine.length ? `<section class="set-card cx"><h2 class="sec-h">You can use these</h2><ul class="cx-list">${mine.map((c) => row({ key: c.key, name: c.name, about: c.looks, who: whoList(c.uses, me) })).join('')}</ul></section>` : ''}
  ${rest.length ? `<section class="set-card cx"><h2 class="sec-h">Not set up for you</h2><ul class="cx-list">${rest.map((c) => row({ key: c.key, name: c.name, about: c.looks, off: true })).join('')}</ul><p>${esc(words(owners, 4))} can turn ${rest.length > 1 ? 'these' : 'it'} on for you.</p></section>` : ''}
  ${mine.length || rest.length || error ? '' : '<p class="empty">Nothing is connected yet.</p>'}</div>`;
}

const whoNames = (people) => (people.length ? words(people.map((p) => p.name)) : 'Nobody is in it yet');
// Choosing who can use it: workspaces, each with the people it means. One possible answer isn't asked about.
export function whoFields(list, chosen) {
  const said = (c) => `${esc(whoNames(c.people))}${c.note ? `. ${esc(c.note)}.` : ''}${c.together ? '. They share an assistant, so it’s all of them or none.' : ''}`;
  if (list.length === 1) return `<fieldset class="cx-pick"><legend>Who can use it</legend><p>${said(list[0])}</p></fieldset>`;
  return `<fieldset class="cx-pick"><legend>Who can use it?</legend><div class="cx-places">${list.map((c) => `<label class="cx-place"><input type="checkbox" name="place" value="${esc(c.value)}"${chosen.includes(c.value) ? ' checked' : ''}><span class="cx-lock">${c.key ? workspaceIcon(c.key) : c.value === 'owners' ? LOCK : PEOPLE}</span><span><b>${esc(c.label)}</b><small>${said(c)}</small></span></label>`).join('')}</div></fieldset>`;
}

const field = (svc, x, body) => {
  const id = `${svc}-${x.f}`;
  const was = x.secret ? '' : String(body?.[x.f] ?? '');
  const box = x.many ? `<textarea id="${id}" name="${x.f}" rows="3" spellcheck="false" autocapitalize="off"${x.optional ? '' : ' required'}>${esc(was)}</textarea>` : `<input id="${id}" name="${x.f}" type="${x.secret ? 'password' : 'text'}" value="${esc(was)}" autocomplete="off" spellcheck="false" autocapitalize="off"${x.optional ? '' : ' required'}>`;
  return `<div class="set-field"><label for="${id}">${esc(x.label)}${x.optional ? ' (optional)' : ''}</label>${box}${x.hint ? `<span class="set-note">${esc(x.hint)}</span>` : ''}</div>`;
};
const copyList = (all) => (all.length === 1 ? copyBox(all[0]) : `<div class="cx-copy">${all.map((c) => `<code>${esc(c).replace(/\./g, '.<wbr>')}</code>`).join('')}</div>`);
// The vendor's own steps, with its page a tap away and each box at the step that fills it.
function steps(svc, s, { body = null, certificate = null }) {
  return `<p class="cx-need">${esc(s.who)} does this part.</p><ol class="cx-steps">${s.steps.map((x) => `<li><div><p>${esc(x.t)}</p>${x.go ? `<a class="btn secondary" href="${esc(x.go[1])}" target="_blank" rel="noopener noreferrer">${esc(x.go[0])}</a>` : ''}${x.copy ? copyList(x.copy) : ''}${x.cert ? (certificate ? copyBox(certificate.certificate, `Certificate, works until ${certificate.ends}`) : '<p class="set-msg set-err">The certificate couldn’t be made just now. Open this page again in a few minutes.</p>') : ''}${(x.f || []).map((f) => field(svc, f, body)).join('')}</div></li>`).join('')}</ol>`;
}
const agreeBox = (s, body) => (s.agree ? `<label class="set-check"><input type="checkbox" name="agree" value="1" required${body?.agree === '1' ? ' checked' : ''}><span>${esc(s.agree)}</span></label>` : '');
const warn = (s) => (s.warn ? `<p class="sys-warn">${esc(s.warn)}</p>` : '');
const alertBox = (error) => (error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : '');
// The app's own copy box (views.js), given here at start-up, since that file reads this one.
let copyBox = (t) => `<pre>${esc(t)}</pre>`;
export const useCopyBox = (fn) => (copyBox = fn);

// Connect one, or change it: who can use it, then the vendor's steps.
export function connectPage({ svc, s, known, on, said, uses, choices, chosen, body, error, certificate, people, asked }) {
  const url = `/admin/systems/${svc}`;
  const head = `<div class="cx-top"><a class="cx-back" href="/admin/connections">← All connections</a><h2 class="headline">${icon(svc)}${on ? esc(s.name) : `Connect ${esc(s.name)}`}${on ? ON : ''}</h2><p>${esc(on && said ? shortly(said) : s.looks)}</p></div>${alertBox(error)}`;
  if (!known) return `<div class="cx-page">${head}</div>`;
  if (!choices.length) return `<div class="cx-page">${head}<p>There’s no workspace to use it in yet. Add one in <a href="/admin/teams">Workspaces</a>.</p></div>`;
  const ask = people.length ? `<details class="cx-ask"${body?.person ? ' open' : ''}><summary>Somebody else has this login</summary><div class="cx-askin"><label class="set-field">Who has it?<select name="person"><option value="">Choose</option>${people.map((p) => `<option value="${p.id}"${String(body?.person) === String(p.id) ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label><button class="btn secondary" formaction="${url}/ask" formnovalidate>Ask them to add it</button><p class="set-note">They get the steps and a place to type the login. They can’t change who uses it.</p></div></details>` : '';
  const waiting = asked.length ? `<form method="post" action="${url}/unask" class="set-card cx-waiting"><p>${esc(asked[0].name)} has been asked to add this login. You can still do it yourself below.</p><button class="btn secondary">Take the request back</button></form>` : '';
  const login = `<fieldset class="cx-login"><legend>${on ? 'The new login' : `Get the login from ${esc(s.name)}`}</legend>${steps(svc, s, { body, certificate })}</fieldset>${warn(s)}${agreeBox(s, body)}<div class="set-acts"><button class="btn primary" data-wait="Testing it with ${esc(s.name)}…">Test and connect</button><span class="set-note">It’s kept only if it works.</span></div>`;
  if (!on) return `<div class="cx-page cx-wide">${head}${waiting}<form method="post" action="${url}/set" class="set-card cx-form cx-new" autocomplete="off"><div class="cx-side">${whoFields(choices, chosen)}${ask}</div><div class="cx-main">${login}</div></form></div>`;
  const single = choices.length === 1;
  const hidden = chosen.map((p) => `<input type="hidden" name="place" value="${esc(p)}">`).join('');
  return `<div class="cx-page">${head}${waiting}<form method="post" action="${url}/use" class="set-card cx-form">${single ? whoFields(choices, chosen) : `${whoFields(choices, chosen)}<div class="set-acts"><button class="btn primary" data-wait="Saving…">Save</button></div>`}</form>
  <section class="set-card cx-more"><form method="post" action="${url}/check"><button class="btn secondary" data-wait="Testing…">Test it now</button></form>
  <details class="svc-edit"${error && body && fieldTyped(s, body) ? ' open' : ''}><summary>Change the login</summary><form method="post" action="${url}/set" class="cx-form" autocomplete="off">${hidden}${ask}${login}</form></details>
  <details class="svc-off"><summary class="btn link danger">Disconnect</summary><form method="post" action="${url}/remove"><span class="set-note">${esc(words(uses.people.map((p) => p.name)))} can’t use ${esc(s.name)} any more, and its login is deleted from this server.</span><button class="btn secondary danger">Disconnect ${esc(s.name)}</button></form></details></section></div>`;
}
const fieldTyped = (s, body) => s.steps.some((x) => (x.f || []).some((f) => f.f in body));

// Saved logins for signing browsers in: one browser at a time, with everyone who gets to use what it's signed in to.
// What somebody must know before saved logins go to a browser that others share. Any screen that connects one shows
// this, above its button and never folded away. signers: who may sign a browser in ({ name, runs }: runs = the people
// who look after this server).
export function fillsNotes({ people, signers }) {
  const all = whoNames(people);
  const runs = signers.filter((p) => p.runs);
  return `<ul class="cx-notes"><li>${people.length > 1 ? `${esc(all)} share this browser. Once it’s signed in to a website, work for any of them can read what’s there.` : `Only work for ${esc(all)} uses this browser now. Anyone who joins later can have it read what it’s signed in to.`}</li>
  <li>${esc(whoNames(signers))} can sign it in and use every login in the vault. So can anyone you let approve “Sending on a website” later.${runs.length ? ` ${esc(words(runs.map((p) => p.name)))} ${runs.length > 1 ? 'are the support logins' : 'is the support login'} of the people who look after this server for you.` : ''}</li>
  <li>Use a separate vault, holding only logins that everyone named here may use. Leave out banking, payroll and HR, TechTeamUp, and the mailbox of anyone who approves things here.</li></ul>`;
}
export function fillsPage({ svc, s, known, browsers, signers, body, error }) {
  const url = `/admin/systems/${svc}`;
  const head = `<div class="cx-top"><a class="cx-back" href="/admin/connections">← All connections</a><h2 class="headline">${icon(svc)}${esc(s.name)}</h2><p>${esc(s.looks)}</p></div>${alertBox(error)}`;
  if (!known) return `<div class="cx-page">${head}</div>`;
  if (!browsers.length) return `<div class="cx-page">${head}<p>There’s no workspace to use it in yet. Add one in <a href="/admin/teams">Workspaces</a>.</p></div>`;
  const one = (b) => {
    const pick = `<input type="hidden" name="browser" value="${esc(b.value)}">`;
    const mine = body?.browser === b.value;
    return `<section class="set-card cx-form" id="b-${esc(b.value)}"><h3 class="sec-h">${browsers.length > 1 ? `${esc(b.label)}` : 'The assistant’s browser'}${b.on ? ON : ''}</h3>${b.on && b.said ? `<p>${esc(shortly(b.said))}</p>` : ''}${fillsNotes({ people: b.people, signers })}
    ${b.on ? `<form method="post" action="${url}/check">${pick}<button class="btn secondary" data-wait="Testing…">Test it now</button></form>` : ''}
    <details class="svc-edit"${mine && error ? ' open' : !b.on && browsers.length === 1 ? ' open' : ''}><summary>${b.on ? 'Change the token' : 'Set it up'}</summary><form method="post" action="${url}/set" class="cx-form" autocomplete="off">${pick}${steps(`${svc}-${b.value}`, s, {})}<div class="set-acts"><button class="btn primary" data-wait="Testing it with ${esc(s.name)}…">Test and connect</button><span class="set-note">It’s kept only if it works.</span></div></form></details>
    ${b.on ? `<details class="svc-off"><summary class="btn link danger">Disconnect</summary><form method="post" action="${url}/remove">${pick}<span class="set-note">The button goes and the token is deleted from this server. Websites already signed in stay signed in.</span><button class="btn secondary danger">Disconnect ${esc(s.name)}</button></form></details>` : ''}</section>`;
  };
  return `<div class="cx-page">${head}${[...browsers].sort((x, y) => y.on - x.on).map(one).join('')}</div>`;
}

// Who can use one of the assistant's other connections.
export const usePage = ({ c, choices, chosen, error = '' }) => `<div class="cx-page"><div class="cx-top"><a class="cx-back" href="/admin/connections">← All connections</a><h2 class="headline">${icon(c.name)}${esc(c.title)}</h2><p>${esc(c.looks)}</p></div>${alertBox(error)}<form method="post" action="/admin/connections/use/${encodeURIComponent(c.name)}" class="set-card cx-form">${whoFields(choices, chosen)}<div class="set-acts"><button class="btn primary">Save</button></div></form></div>`;

// The colleague an owner asked: the steps and the boxes, and nothing of what the company has.
export const askPage = ({ a, s, svc, by, body, error, certificate }) => `<div class="widepage cx-page"><h1 class="headline">${icon(svc)}Connect ${esc(s.name)}</h1><p>${esc(by)} asked you to add your company’s ${esc(s.name)} login. ${esc(by)} has already chosen who can use it.</p>${alertBox(error)}<form method="post" action="/connect/${a.id}" class="set-card cx-form" autocomplete="off">${steps(svc, s, { body, certificate })}<div class="set-acts"><button class="btn primary" data-wait="Testing it with ${esc(s.name)}…">Test and connect</button><button class="btn secondary" name="no" value="1" formnovalidate>I don’t have this login</button></div></form></div>`;
export const donePage = (say) => `<div class="widepage cx-page"><h1 class="headline">Connections</h1><section class="set-card"><p>${esc(say)}</p><div class="set-acts"><a class="btn secondary" href="/">Back to Tasks</a></div></section></div>`;
// At the top of Needs you, for whoever was asked.
export const askCards = (asks) => asks.map((a) => `<article class="card who-card"><a class="card-link" href="/connect/${a.id}"><span class="card-title">${icon(a.svc)}<span>Connect ${esc(a.name)}</span></span><span class="needs-box"><span>${esc(a.by)} asked you to add its login.</span></span></a><div class="card-act"><a class="btn primary" href="/connect/${a.id}">Add the login</a></div></article>`).join('');
