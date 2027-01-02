// Screens for who may have what: an owner's page, and each person's own.
import { changes, jobWaiting, shownOf } from './wants.js';
import { OWN, factsListed, jobOf, kinds, rowsOf, sayFact, sayLevel, sayNew, stamp, sickFiles } from './knows.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
const li = (rows, say) => rows.map((r) => `<li><b>${esc(r.name)}</b>${say ? `<span>${esc(sayLevel(r))}</span>` : ''}</li>`).join('');

// What this job gets besides what everyone here gets. A kind for everyone that this person doesn't get is said.
export function inWords(rows) {
  const all = rows.filter((r) => r.level === 'all' && !r.open_all);
  const some = rows.filter((r) => r.level === 'some');
  const none = rows.filter((r) => r.level === 'none');
  return `<div class="kn-cols"><section><h4>Gets</h4>${all.length ? `<ul>${li(all)}</ul><p>and what everyone gets</p>` : '<p>Only what everyone gets</p>'}</section>
  <section><h4>Gets part of</h4>${some.length ? `<ul class="part">${li(some, true)}</ul>` : '<p>Nothing</p>'}</section>
  <section class="no"><h4>Doesn’t get</h4>${none.length ? `<ul>${li(none)}</ul>` : '<p>Nothing is left out</p>'}</section></div>`;
}
export const CSS = `<style>
.admin-page .set-form.ppl-wrap:has(.kn){max-width:none;columns:auto;display:block}.kn{max-width:none}.kn h2{margin:0 0 6px}.kn>.set-note{margin:0 0 18px;max-width:72ch}
.kn details{border-top:1px solid var(--line)}.kn details>summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:minmax(110px,180px) minmax(0,1fr) auto 20px;gap:16px;align-items:center;padding:16px 4px;min-height:28px}
.kn summary::-webkit-details-marker{display:none}.kn summary::after{content:"";width:8px;height:8px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(45deg);opacity:.6;justify-self:center}.kn details[open]>summary::after{transform:rotate(-135deg)}
.kn summary b{font-size:1.05rem}.kn summary .job{opacity:.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.kn details[open] summary .job{visibility:hidden}.kn .st{font-size:.9rem;opacity:.8}.kn .st.wait{opacity:1;font-weight:650;color:var(--amber-ink)}
.kn-in{padding:0 4px 26px;display:grid;gap:22px}.kn-cols{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px 36px}.kn h4{margin:0 0 8px;font-size:.95rem}.kn ul{list-style:none;margin:0;padding:0}.kn-cols li{padding:5px 0;line-height:1.4}.kn-cols li b{font-weight:500}.kn-cols li span{display:block;opacity:.75;font-size:.92rem}.kn-cols p{margin:0;opacity:.75}.kn-cols .no li{opacity:.72}
.kn form{margin:0}.kn .f{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px 10px;align-items:start}.kn .f label{grid-column:1/-1;font-weight:600;font-size:.95rem}
.kn textarea,.kn input[type=text]{font:inherit;font-size:16px;color:inherit;background:var(--sunken);border:1px solid var(--line-strong,var(--line));border-radius:10px;padding:10px 12px;width:100%;box-sizing:border-box;min-height:44px;line-height:1.45}.kn textarea{resize:vertical;field-sizing:content}.kn .btn{min-height:44px}
.kn-edit{display:grid;grid-template-columns:1fr 1fr;gap:20px 36px;align-items:start}.kn-go{display:flex;gap:14px;align-items:center;flex-wrap:wrap}.kn-go p{margin:0}.kn-all ul{columns:3;column-gap:36px}.kn-all li{padding:4px 0;break-inside:avoid}
.kk{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:20px}.kk .set-card{margin:0;padding:18px 20px}.kk h2{margin:0 0 6px;font-size:1.05rem}.kk ul{list-style:none;margin:0;padding:0}.kk li{display:flex;gap:16px;justify-content:space-between;align-items:center;min-height:44px;padding:2px 0;line-height:1.45}.kk .x{background:none;border:0;color:inherit;opacity:.7;font:inherit;font-size:.92rem;text-decoration:underline;cursor:pointer;min-height:44px;padding:0 4px}.kk .x:hover{opacity:1}
.kn-foot{display:flex;gap:16px 32px;justify-content:space-between;align-items:center;border-top:1px solid var(--line);padding:18px 4px}.kn-foot h4{margin:0 0 4px}.kn-foot p{margin:0;opacity:.8;max-width:68ch;line-height:1.45}.kn-foot form{flex:none}.kn-tog{border-top:1px solid var(--line);padding:18px 4px 22px}.kn-tog li{padding:6px 0;line-height:1.45}.kn-tog li b{font-weight:600}.kn-tog li span{display:block;opacity:.82}.kn-tog .kn-go{margin-top:14px}.kn-new li{padding:4px 0}.kn-new span{opacity:.8}
@media(max-width:820px){.kn-foot{flex-direction:column;align-items:flex-start}.kn-cols,.kn-edit{grid-template-columns:1fr}.kn details>summary{grid-template-columns:minmax(0,1fr) auto 20px;gap:4px 12px}.kn summary .job{grid-column:1/-1;grid-row:2;white-space:normal}.kn details[open] summary .job{display:none}.kn-all ul{columns:1}.kn .f{grid-template-columns:1fr}.kn .f .btn{justify-self:start}}
.kn-ask{max-width:760px}.kn-ask>*{margin:0 0 14px}.kn-ask .said{font-size:1.1rem;line-height:1.5;margin:0 0 8px}.kn-ask h4{margin:22px 0 6px}.kn-ask li{padding:7px 0;line-height:1.45}.kn-ask li b{font-weight:600}.kn-ask li span{display:block;opacity:.8}.kn-ask .kn-go{margin-top:22px}
</style>`;

const button = (path, on, words, cls = 'secondary') => `<form method="post" action="${path}"><input type="hidden" name="on" value="${on}"><button class="btn ${cls}">${words}</button></form>`;
const OFF = 'One agent for everyone, that knows the whole company and tells each person only what their job needs. You say what each person does, and it works out the rest for you to check. It reads every message before it’s passed on, which adds a few seconds to a reply. Work people can already read stays as it is, with what’s written there.';
const card = (db, p, waiting) => {
  // What they would have once this is confirmed: what stands, with the change over it.
  const rows = [...p.on.filter((r) => !p.sug.some((x) => x.kind_id === r.kind_id)), ...p.sug].sort((a, b) => a.name.localeCompare(b.name));
  const was = (r) => p.on.find((x) => x.kind_id === r.kind_id);
  const fresh = p.on.length ? p.sug.filter((r) => !was(r) || stamp([was(r)]) !== stamp([r])) : [];
  const st = p.sug.length ? '<span class="st wait">Needs your yes</span>' : p.on.length ? '<span class="st">Confirmed</span>' : `<span class="st wait">${p.job ? 'Not set up yet' : 'Needs a job'}</span>`;
  const yes = p.sug.length ? `<form method="post" action="/admin/knows/${p.id}/confirm" class="kn-go"><input type="hidden" name="seen" value="${esc(stamp(p.sug))}">${jobWaiting(db, p.id) ? `<input type="hidden" name="job" value="${esc(jobWaiting(db, p.id))}">` : ''}<button class="btn primary">Yes, give ${esc(p.name)} this</button><p>${p.on.length ? 'What they had before stays until you do.' : 'Until then they get only what everyone gets.'}</p></form>` : '';
  const next = jobWaiting(db, p.id);
  const change = rows.length ? `<form method="post" action="/admin/knows/${p.id}/say" class="f"><label for="s${p.id}">Change something</label><input type="text" id="s${p.id}" name="say" maxlength="300" required placeholder="Leave out cost prices"><button class="btn secondary">Change it</button></form>` : '';
  return `<details id="k${p.id}"${p.sug.length && waiting < 4 ? ' open' : ''}><summary><b>${esc(p.name)}</b><span class="job">${esc(p.job)}</span>${st}</summary><div class="kn-in">
    ${fresh.length ? `<div class="kn-new"><h4>What’s new</h4><ul>${fresh.map((r) => `<li><b>${esc(r.name)}</b> <span>${esc(sayNew(r, was(r)))}</span></li>`).join('')}</ul></div>` : ''}${next ? `<div><h4>Their job from now on</h4><p>${esc(next)}</p></div>` : ''}${rows.length ? inWords(rows) : ''}${yes}
    <div class="kn-edit">${change}<form method="post" action="/admin/knows/${p.id}/job" class="f"><label for="j${p.id}">What ${esc(p.name)} does</label><textarea id="j${p.id}" name="job" rows="2" maxlength="500" required>${esc(p.job)}</textarea><button class="btn secondary">${rows.length ? 'Save' : 'See what they need'}</button></form></div></div></details>`;
};
// What's new for people who are already set up, read once and agreed once, whoever it is for.
const together = (db, staff) => {
  const who = staff.filter((p) => p.on.length && p.sug.length && !jobWaiting(db, p.id)); // a new job is read on their own card
  if (who.length < 2) return '';
  const by = new Map();
  for (const p of who) for (const r of p.sug) {
    const was = p.on.find((x) => x.kind_id === r.kind_id);
    if (!was || stamp([was]) !== stamp([r])) by.set(r.name, [...(by.get(r.name) || []), [p.name, r, was]]);
  }
  const line = ([name, list]) => {
    const and = (x) => (x.length > 1 ? `${x.slice(0, -1).join(', ')} and ${x.at(-1)}` : x[0]);
    const ways = new Map(); // the same part for several people is said once
    for (const [p, r, was] of list) ways.set(sayNew(r, was), [...(ways.get(sayNew(r, was)) || []), p]);
    const kept = staff.some((p) => !list.some(([x]) => x === p.name) && p.on.some((r) => r.name === name && (r.level !== 'none' || r.open_all)));
    if (ways.size === 1 && ways.has('nothing') && list.length > 1 && !kept) return `<li><b>${esc(name)}</b><span>Only company owners get this.</span></li>`;
    return `<li><b>${esc(name)}</b><span>${[...ways].sort((a) => (a[0] === 'nothing' ? 1 : -1)).map(([w, ps]) => `${esc(and(ps))} ${ps.length > 1 ? 'get' : 'gets'} ${esc(w)}.`).join(' ')}</span></li>`;
  };
  return `<section class="kn-tog"><h4>What’s new</h4><ul>${[...by].sort((a, b) => a[0].localeCompare(b[0])).map(line).join('')}</ul><form method="post" action="/admin/knows/confirm" class="kn-go">${who.map((p) => `<input type="hidden" name="seen" value="${p.id} ${esc(stamp(p.sug))}">`).join('')}<button class="btn primary">Yes to all of this</button><p>To change one, open the person below.</p></form></section>`;
};
export function ownerPage(db, people, { on = true, teams = true, health = false } = {}) {
  if (!on) return `${CSS}<section class="set-card kn"><h2 class="sec-h">Who gets what</h2><p class="set-note">${OFF}</p>${teams ? button('/admin/knows/on', 1, 'Switch it on', 'primary') : '<p>Switch on workspace access first, in <a href="/admin/teams">Workspaces</a>.</p>'}</section>`;
  const staff = people.filter((p) => !p.owner).map((p) => ({ ...p, job: jobOf(db, p.id), sug: rowsOf(db, p.id, 'suggested'), on: rowsOf(db, p.id, 'on') }))
    .sort((a, b) => (b.sug.length > 0) - (a.sug.length > 0) || (!b.job) - (!a.job));
  const waiting = staff.filter((p) => p.sug.length).length;
  const cards = staff.map((p) => card(db, p, waiting)).join('');
  const open = kinds(db).filter((k) => k.open_all && !k.never);
  const all = open.length ? `<details class="kn-all"><summary><b>Everyone</b><span class="job">${esc(open.slice(0, 5).map((k) => k.name).join(', '))}${open.length > 5 ? ' and more' : ''}</span><span class="st">${n(open.length, 'thing')}</span></summary><div class="kn-in"><ul>${open.map((k) => `<li>${esc(k.name)}</li>`).join('')}</ul><form method="post" action="/admin/knows/everyone" class="f"><label for="sall">Change something</label><input type="text" id="sall" name="say" maxlength="300" required placeholder="Payment terms aren’t for everyone"><button class="btn secondary">Change it</button></form></div></details>` : '';
  const healthNote = health ? 'Kept, and given only to people whose job needs them. The agent should never be the only place safety information is kept.' : 'Left out of what people write, and whoever wrote them is told, so they can pass them on another way. A file with health details in it stays until it’s removed: only its sender and owners can open it, and the agent can’t.';
  return `${CSS}<section class="set-card kn"><h2 class="sec-h">Who gets what</h2><p class="set-note">People get what their job needs, and their own pay, holiday and records. The agent works with the full picture and tells each person only their part.</p>
  ${together(db, staff)}${cards || '<p>Add the people you work with in <a href="/people">People</a>, then say here what each one does.</p>'}${all}
  <div class="kn-foot"><div><h4>Health details</h4><p>${healthNote}</p></div>${button('/admin/knows/health', health ? 0 : 1, health ? 'Stop keeping them' : 'Keep them')}</div>
  <div class="kn-foot"><div><h4>Switch off Who gets what</h4><p>The agent goes back to telling people whatever their workspace shares. Work some people can’t see stays that way.</p></div>${button('/admin/knows/on', 0, 'Switch off')}</div></section>`;
}
const held = (db, uid) => {
  const fs = sickFiles(db, uid);
  return fs.length ? `<section class="set-card" id="files"><h2>Files with health details</h2><p class="set-note">The agent can’t open these. Only whoever sent each one and the company’s owners can. Removing one deletes it here for good, and the agent’s chat on the task it was sent to starts again, so what it said there goes too. What people wrote stays. Backups made before then keep it until they’re replaced.</p><ul>${fs.map((f) => `<li><span><a href="/files/${esc(f.id)}">${esc(f.name)}</a></span><form method="post" action="/knows/file/${esc(f.id)}/remove"><button class="btn secondary">Remove</button></form></li>`).join('')}</ul></section>` : '';
};
export function minePage(db, uid, mayRemove = () => false) {
  const names = { get: (id) => byId.get(id) || OWN };
  const byId = new Map(kinds(db).map((k) => [k.id, k.name]));
  const by = new Map();
  for (const f of factsListed(db, uid).slice(0, 400)) by.set(names.get(f.kind_id), [...(by.get(names.get(f.kind_id)) || []), f]);
  return `${CSS}<div class="widepage"><h1 class="headline">What the company knows</h1>${by.size ? `<div class="kk">${[...by].sort((a, b) => a[0].localeCompare(b[0])).map(([k, list]) => `<section class="set-card"><h2>${esc(k)}</h2><ul>${list.map((f) => `<li><span>${esc(sayFact(db, f, [uid]))}</span>${mayRemove(f) ? `<form method="post" action="/knows/${f.id}/remove"><button class="x" aria-label="Remove: ${esc(f.text.slice(0, 60))}">Remove</button></form>` : ''}</li>`).join('')}</ul></section>`).join('')}</div>` : '<section class="set-card"><p>Nothing yet. It fills in as people work.</p></section>'}${held(db, uid)}</div>`;
}

// One person's ask, for an owner: what was said, what would change, yes or not now.
export function wantPage(db, w, { name, by, answered = '', others = [], task = null, told = false }) {
  const row = ([kind, gets, now]) => `<li><b>${esc(kind)}</b><span>${esc(gets)}${now ? `. Now: ${esc(now)}` : ''}</span></li>`;
  const mine = w.by_id === w.user_id;
  const says = [w, ...others].map((x) => `<p class="said">“${esc(x.what)}”</p>`).join('');
  const where = task ? `<p>From <a href="/t/${esc(task.ref)}">${esc(task.title)}</a></p>` : '';
  if (w.ended_at) return `${CSS}<section class="set-card kn kn-ask"><h2 class="sec-h">${w.said === 'yes' ? `${esc(name)} has this now` : `${esc(name)} stays as they were`}</h2>${says}${where}${w.said === 'yes' ? `<ul>${JSON.parse(w.gave).map(([kind, gets]) => row([kind, gets, ''])).join('')}</ul>` : ''}<p>${esc(answered)} said ${w.said === 'yes' ? 'yes' : 'not now'}.${told ? ` The agent lets ${esc(by)} know.` : ''}</p><p><a href="/admin/knows#k${w.user_id}">See everything ${esc(name)} gets</a></p></section>`;
  const new_ = changes(db, w.user_id);
  const job = jobWaiting(db, w.user_id);
  return `${CSS}<section class="set-card kn kn-ask"><h2 class="sec-h">${mine ? `${esc(name)} is asking for more` : `Change what ${esc(name)} gets`}</h2>${says}${mine ? '' : `<p>Asked by ${esc(by)}</p>`}${where}
  ${job ? `<h4>Their job from now on</h4><p>${esc(job)}</p>` : ''}${new_.length ? `<h4>What would change</h4><ul>${new_.map(row).join('')}</ul>` : ''}
  <form method="post" action="/admin/knows/ask/${w.id}" class="kn-go"><input type="hidden" name="seen" value="${esc(shownOf(db, w.user_id))}"><button class="btn primary" name="answer" value="yes">${mine ? `Yes, give ${esc(name)} this` : 'Yes, change it'}</button><button class="btn secondary" name="answer" value="no">Not now</button></form>
  <p class="set-note">Nothing changes until you say yes. To give something different, <a href="/admin/knows#k${w.user_id}">change it on ${esc(name)}’s card</a>.</p></section>`;
}
