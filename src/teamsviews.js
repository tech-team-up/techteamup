// The teams screens (teams.js holds the rule): who can see a task, an owner opening a private one, the
// team chosen in the Ask box, and Admin settings > Teams.
import { markHidden } from './hidden.js';
import * as T from './teams.js';
import { appClock, formatter } from './clock.js';
import { listAgents, mainAgent, teamAgent } from './people.js';
import { asksAssistant, assistantField } from './whosees.js';
import { markField } from './samecard.js';
import { learnsItself, skillsOf } from './teamuse.js';
import { workspaceIcon } from './workspaces.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const n = (x, one, many = `${one}s`) => `${x} ${x === 1 ? one : many}`;
const pp = (x) => n(x, 'person', 'people');
const svg = (p) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const IC = {
  lock: svg('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>'),
  eye: svg('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/>'),
  down: svg('<path d="m7 10 5 5 5-5"/>'),
  tick: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
};
const tile = (db, id) => workspaceIcon(db.prepare('SELECT key FROM brands WHERE id = ?').get(id)?.key);
const peopleOf = (db) => db.prepare('SELECT id, name, email FROM users WHERE deleted_at IS NULL ORDER BY id').all().map((p) => ({ ...p, name: p.name || p.email.split('@')[0] }));
const readers = (db, id, people = peopleOf(db)) => people.filter((p) => T.personReach(db, p.id).has(id));
const accountOwner = (db) => db.prepare('SELECT owner_user_id AS id FROM accounts WHERE id = 1').get()?.id;
const leadOf = (db, t) => t.owner_id ?? accountOwner(db);

// --- Who can see a task ----------------------------------------------------------------------------
export function seesBit(db, t, me) {
  if (!me || !T.teamsOn(db)) return '';
  const who = T.audience(db, t.id);
  const people = peopleOf(db).filter((p) => who.includes(p.id));
  const own = T.isPrivate(db, t.id);
  const lead = leadOf(db, t);
  const mine = lead === me.id;
  const tm = T.team(db, t.brand_id);
  const leadName = peopleOf(db).find((p) => p.id === lead)?.name || 'one person';
  const label = own ? (people.length <= 1 ? (mine ? 'Private to you' : `Private to ${leadName}`) : `Private, seen by ${people.length}`) : `Seen by ${tm.name}, ${pp(people.length)}`;
  const opens = own ? T.opensOf(db, t.id) : [];
  const rule = { logged: "A company owner can open it only by giving a reason, and you'll be told.", all: 'Company owners can see it.', none: 'Nobody else can open it.' }[tm.owner_view];
  return `<span class="tm-sees"><button type="button" class="tm-seesb" popovertarget="tm-sees-pop">${own ? IC.lock : IC.eye}<span>${esc(label)}</span>${IC.down}</button><div class="tm-pop" id="tm-sees-pop" popover><h2>Who can see this</h2>
  <ul class="tm-names">${people.map((p) => `<li>${esc(p.name)}${p.id === me.id ? '<span>You</span>' : T.isOwner(db, p.id) ? '<span>Company owner</span>' : p.id === lead ? '<span>Lead</span>' : ''}</li>`).join('')}</ul>
  ${opens.map((o) => `<p class="set-note">${esc(o.who)} opened it. Reason given: ${esc(o.reason)}</p>`).join('')}
  ${own && mine ? `<p class="set-note">${rule}</p>` : ''}
  ${mine ? `<form method="post" action="/t/${esc(t.ref)}/private"><input type="hidden" name="on" value="${own ? 0 : 1}"><button class="btn secondary">${own ? `Share with ${esc(tm.name)}` : 'Make it private'}</button></form>` : ''}</div></span>`;
}

// A private task a company owner may open by giving a reason. It says whose it is and which team it is
// in, never what it is.
export function lockedPage(db, t, { error = '' } = {}) {
  const lead = peopleOf(db).find((p) => p.id === leadOf(db, t))?.name || 'one person';
  return `<div class="widepage"><section class="set-card tm-locked"><span class="tm-lock">${IC.lock}</span><h1 class="headline">This task is private to ${esc(lead)}</h1><p>It's in ${esc(T.team(db, t.brand_id)?.name)}. You can open it because you're a company owner.</p>
  ${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}<form method="post" action="/t/${esc(t.ref)}/open"><label>Your reason for opening it<textarea name="reason" rows="2" required maxlength="${T.REASON_MAX}"></textarea></label><p class="set-note">${esc(lead)} and the other owners will see this reason.</p><div class="set-acts"><button class="btn primary">Open the task</button><a class="btn secondary" href="/">Leave it closed</a></div></form></section></div>`;
}

// --- Choosing the team before sending ----------------------------------------------------------------
const seenLine = (db, t, people) => {
  const count = readers(db, t.brand_id, people).length;
  return count > 1 ? `Seen by ${pp(count)}` : 'Only you';
};
export function askTeam(db, me) {
  if (!me || !T.asksWho(db)) return '';
  const mine = T.startsIn(db, me.id);
  if (!mine.length) return '';
  const people = peopleOf(db);
  const one = mine.length === 1 ? mine[0] : null;
  const row = (t) => `<label class="tm-to-o"><input type="radio" name="team" value="${t.brand_id}"${one ? ' checked' : ''}${t.new_tasks === 'private' ? ' data-own' : ''}${readers(db, t.brand_id, people).length > 1 ? '' : ' data-alone'}>${tile(db, t.brand_id)}<span><b>${esc(t.name)}</b><small>${seenLine(db, t, people)}</small></span><i>${IC.tick}</i></label>`;
  return `<div class="tm-to"${one ? ' data-chosen' : ''}><button type="button" class="tm-tob" popovertarget="tm-to-pop"><span class="tm-to-l">${one ? `${tile(db, one.brand_id)}<b>${esc(one.name)}</b><small>${one.new_tasks === 'private' ? 'Only you' : seenLine(db, one, people)}</small>` : '<b>Who is this for?</b>'}</span>${IC.down}</button><label class="tm-only"${one && readers(db, one.brand_id, people).length < 2 ? ' hidden' : ''}><input type="checkbox" name="private" value="1"${one?.new_tasks === 'private' ? ' checked' : ''}>${IC.lock}<b>Private</b><em class="tm-sw"></em></label>
  <div class="tm-to-menu" id="tm-to-pop" popover role="group" aria-label="Who is this for"><h2 class="tm-to-h">Who is this for?</h2><div class="tm-to-list">${mine.map(row).join('')}</div></div></div>`;
}
// The Share page's choices of a team for a new ask: [{ id, name }].
export const askTeams = (db, me) => (me && T.asksWho(db) ? T.startsIn(db, me.id).map((t) => ({ id: t.brand_id, name: t.name })) : []);

// --- First time: how the company is set up ----------------------------------------------------------
const pic = (rows) => {
  const w = 132;
  const y = [8, 38, 68].map((v) => v + (3 - rows.length) * 15);
  const boxes = [];
  const lines = [];
  const at = (c, i) => {
    const bw = c > 3 ? 24 : 30;
    const gap = (w - c * bw) / (c + 1);
    return { x: gap + i * (bw + gap), bw };
  };
  rows.forEach((c, r) => {
    for (let i = 0; i < c; i++) {
      const { x, bw } = at(c, i);
      boxes.push(`<rect x="${x}" y="${y[r]}" width="${bw}" height="16" rx="4" class="l${r}"/>`);
      if (!r) continue;
      const up = at(rows[r - 1], Math.min(rows[r - 1] - 1, Math.floor((i * rows[r - 1]) / c)));
      lines.push(`<path d="M${up.x + up.bw / 2} ${y[r - 1] + 16}V${y[r] - 7}H${x + bw / 2}V${y[r]}"/>`);
    }
  });
  return `<svg class="tm-pic" viewBox="0 0 132 92" aria-hidden="true">${lines.join('')}${boxes.join('')}</svg>`;
};
const SHAPES = [['one', 'One workspace', 'Everyone works together', [1]], ['departments', 'Departments', 'Such as sales, finance and operations', [1, 3]], ['companies', 'Several companies', 'Each with its own departments', [1, 2, 4]], ['branches', 'Branches', 'Shops, depots or sites', [1, 4]], ['projects', 'Projects', 'People move between them', [1, 2]], ['clients', 'Clients', 'Each client kept apart', [3]]];
function startPage(db, me) {
  if (!me || me.role !== 'admin') return '';
  const has = db.prepare("SELECT 1 FROM tasks WHERE status != 'chat' LIMIT 1").get();
  const b = db.prepare('SELECT COUNT(*) AS n FROM brands').get().n;
  const card = ([k, t, s, r], on) => `<label class="tm-startc"><input type="radio" name="start" value="${k}"${on ? ' checked' : ''}>${pic(r)}<b>${t}</b><span>${s}</span></label>`;
  const cards = [...(has ? [card(['keep', 'What you have now', `Your ${n(b, 'workspace')} and who is in ${b === 1 ? 'it' : 'them'}`, [Math.min(b, 4)]], true)] : []), ...SHAPES.map((x) => card(x, !has && x[0] === 'departments'))];
  return `<form class="tm-start" method="post" action="/admin/teams/start"><h2 class="tm-h">How is the company set up?</h2><p class="set-note">${has ? 'Everyone keeps seeing exactly what they see now, and what you have stays closed until you open it. Company-wide is added for what everyone should know. ' : 'This adds a starting set of workspaces, open to everyone in the company. Close the ones that shouldn\'t be. '}You can rename, move or remove any of them.</p><div class="tm-starts">${cards.join('')}</div><div class="set-acts"><button class="btn primary">${has ? 'Switch on workspace access' : 'Create these workspaces'}</button>${has ? '' : '<button class="btn secondary" name="skip" value="1">Skip, I\'ll add my own</button>'}</div></form>`;
}

// --- Teams -----------------------------------------------------------------------------------------
const radios = (name, cur, opts) => `<div class="tm-radios">${opts.map(([v, l, s]) => `<label class="tm-radio"><input type="radio" name="${name}" value="${v}"${String(cur) === String(v) ? ' checked' : ''}><span><b>${l}</b>${s ? `<small>${s}</small>` : ''}</span></label>`).join('')}</div>`;
const opt = (v, l, cur) => `<option value="${esc(v)}"${String(cur) === String(v) ? ' selected' : ''}>${esc(l)}</option>`;

export function teamsPage(db, { me = null, as = null, sel = null, view = '', draft = null, skillFiles = null } = {}) {
  if (!T.teamsOn(db)) return startPage(db, me);
  const all = T.allTeams(db);
  const ids = new Set(all.map((t) => t.brand_id));
  const people = peopleOf(db);
  const kids = (p) => all.filter((t) => (ids.has(t.parent_id) ? t.parent_id : null) === p);
  const own = !!me && T.isOwner(db, me.id);
  const seg = [['', 'Structure'], ['people', 'Who sees what'], ...(own ? [['changes', 'Changes']] : [])];
  const tabs = `<div class="tm-top"><nav class="tm-seg" aria-label="View">${seg.map(([k, l]) => `<a href="/admin/teams${k ? `?view=${k}` : ''}"${view === k ? ' aria-current="page"' : ''}>${l}</a>`).join('')}</nav>${own && !view ? `<a class="btn secondary tm-add" href="/admin/teams?team=new#team">${IC.plus}Add a workspace</a>` : ''}</div>`;
  if (view === 'people') return `<div class="tm-page">${tabs}${seePage(db, me, as, all, people, kids)}</div>`;
  if (view === 'changes' && own) {
    const at = (ms) => formatter('en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
    return `<div class="tm-page">${tabs}<section class="set-card"><ul class="tm-log">${T.teamLog(db, 200).map((l) => `<li><span>${esc(l.what)}</span><small>${esc([l.who, at(l.created_at)].filter(Boolean).join(', '))}</small></li>`).join('')}</ul></section></div>`;
  }
  const cur = sel === 'new' ? { brand_id: 'new', name: '', ...T.TEAM_DEFAULTS, ...(T.sharesByDefault(db) ? { entry: 'open' } : {}), ...(draft || {}) } : T.team(db, sel) ? { ...T.team(db, sel), ...(draft || {}) } : null;
  const facts = (t) => [t.entry === 'open' ? 'Open to everyone' : t.entry === 'hidden' ? 'Hidden' : '', t.own_agent ? (teamAgent(db, t.brand_id) ? 'Own assistant' : 'Own assistant not set up') : ''].filter(Boolean);
  const node = (t) => `<li><a class="tm-node" href="/admin/teams?team=${t.brand_id}#team"${cur?.brand_id === t.brand_id ? ' aria-current="true"' : ''}>${tile(db, t.brand_id)}<span class="tm-nm"><b>${esc(t.name)}</b><small>${[pp(T.peopleIn(db, t.brand_id).length), ...facts(t)].join(' · ')}</small></span></a>${kids(t.brand_id).length ? `<ul>${kids(t.brand_id).map(node).join('')}</ul>` : ''}</li>`;
  // Access was switched on before sharing was the default: an owner may turn it on, seeing what it does first.
  const open = all.filter((t) => t.entry === 'open').map((t) => t.name);
  const offer = own && !cur && !T.sharesByDefault(db) ? `<form method="post" action="/admin/teams/sharing" class="set-card tm-share"><h2 class="tm-h">Share across the company</h2><p>${open.length ? `The assistant would use what's in ${esc(open.join(', '))} in everyone's work, and the company's values and working rules would reach every task.` : 'The company\'s values and working rules would reach every task. No workspace is open to everyone yet, so open the ones you want shared.'} Workspaces that are closed or hidden stay that way, and so do private tasks. A new workspace would start open to the company, unless you choose otherwise.</p><div class="set-acts"><button class="btn secondary">Share across the company</button></div></form>` : '';
  return `<div class="tm-page${cur ? ' has-sel' : ''}">${tabs}${offer}<div class="tm-grid${cur ? ' has-sel' : ''}"><section class="set-card tm-tree" aria-label="Structure"><ul>${kids(null).map(node).join('')}</ul></section>${cur ? panel(db, cur, { all, people, kids, own, skillFiles }) : "<section class=\"set-card tm-empty\"><p>Choose a workspace to see who's in it and change its settings.</p></section>"}</div></div>`;
}

function panel(db, t, { all, people, kids, own, skillFiles }) {
  const fresh = t.brand_id === 'new';
  const inn = t.people || (fresh ? [] : T.peopleIn(db, t.brand_id));
  const parent = all.find((x) => x.brand_id === t.parent_id);
  const under = fresh ? [] : kids(t.brand_id);
  const shares = t.share_to || (fresh ? [] : T.sharesOf(db, t.brand_id));
  const see = fresh ? [] : readers(db, t.brand_id, people);
  const priv = fresh || !own ? [] : db.prepare("SELECT x.ref, x.owner_id FROM private_tasks p CROSS JOIN tasks x ON x.id = p.task_id WHERE x.brand_id = ? AND x.status != 'done' ORDER BY x.updated_at DESC LIMIT 20").all(t.brand_id);
  const b = fresh ? null : db.prepare('SELECT assign_to, default_owner_id, default_worker FROM brands WHERE id = ?').get(t.brand_id);
  const why = (p) => (inn.includes(p.id) ? 'In the workspace' : T.isOwner(db, p.id) ? 'Company owner' : t.entry === 'open' ? 'Open to everyone' : `Through ${esc(all.find((x) => T.teamsOf(db, p.id).includes(x.brand_id) && T.teamReach(db, x.brand_id, all).has(t.brand_id))?.name || 'sharing')}`);
  const count = shares.length + t.share_up + t.share_down;
  const others = all.filter((x) => x.brand_id !== t.brand_id && x.brand_id !== t.parent_id && x.parent_id !== t.brand_id && (x.entry !== 'hidden' || own));
  const block = fresh ? '' : T.removeBlock(db, t.brand_id);
  const agents = listAgents(db).filter((a) => a.key !== 'main');
  // An existing one asks too, once a change would put staff's work with the main assistant (whosees.js askFirst).
  const several = asksAssistant(db);
  const asks = (fresh || t.asks) && several;
  const worker = t.default_worker ?? b?.default_worker;
  const lead = t.default_owner ?? b?.default_owner_id ?? '';
  const rest = fresh ? '' : `<div class="tm-three"><label>New tasks go to<select name="assign_to">${[['agent', 'The assistant'], ['person', 'A person in the workspace'], ['both', 'Either, chosen each time']].map(([v, l]) => opt(v, l, t.assign_to || b.assign_to || 'both')).join('')}</select></label>
    <label>Done by, unless the task says<select name="default_worker">${opt('', asks ? 'The one chosen above' : 'The shared assistant', worker)}${asks ? '' : agents.map((a) => opt(`agent:${a.id}`, a.name, worker)).join('')}${people.filter((p) => inn.includes(p.id)).map((p) => opt(`user:${p.id}`, p.name, worker)).join('')}</select></label>
    <label>Led by, unless the task says<select name="default_owner">${opt('', 'Whoever asks', lead)}${people.map((p) => opt(p.id, p.name, lead)).join('')}</select></label></div>`;
  return `<form method="post" action="/admin/teams/${t.brand_id}" class="set-card tm-panel" id="team">${fresh ? '' : markField(db, 'workspace', t.brand_id)}<fieldset class="tm-all"${own ? '' : ' disabled'}><div class="tm-ph"><a class="tm-back" href="/admin/teams">← All workspaces</a><h2 class="tm-h">${fresh ? 'New workspace' : `${tile(db, t.brand_id)}${esc(t.name)}`}</h2>${own ? '' : '<p class="set-note">Only a company owner can change this.</p>'}</div>
  <div class="tm-two"><label>Name<input name="name" value="${esc(t.name)}" maxlength="40" required autocomplete="off"></label><label>Part of<select name="parent_id">${opt('', 'Nothing, it stands alone', t.parent_id ?? '')}${all.filter((x) => x.brand_id !== t.brand_id).map((x) => opt(x.brand_id, x.name, t.parent_id)).join('')}</select></label></div>
  <fieldset><legend>People in this workspace</legend><ul class="tm-people">${people.filter((p) => inn.includes(p.id)).map((p) => `<li><input type="hidden" name="people" value="${p.id}">${esc(p.name)}${own ? `<button type="button" data-out aria-label="Remove ${esc(p.name)}">×</button>` : ''}</li>`).join('')}${own ? `<li class="tm-addp"><select name="people" aria-label="Add someone"><option value="">Add someone</option>${people.filter((p) => !inn.includes(p.id)).map((p) => opt(p.id, p.name)).join('')}</select></li>` : ''}</ul></fieldset>
  <fieldset><legend>Who can see its work</legend>${radios('entry', t.entry, T.sharesByDefault(db)
    ? [['open', 'Everyone in the company', 'The assistant uses what it learns here in everyone\'s work. People from outside the company don\'t see it.'], ['closed', 'Only the people in it', 'For things like pay or HR. Company owners can see it too.'], ['hidden', 'Only the people in it, and hide it from other staff']]
    : [['closed', 'The people in it'], ['open', 'Everyone in the company'], ['hidden', 'The people in it, and hide it from other staff']])}
    ${parent || under.length || others.length ? `<details class="tm-more"><summary>Share with other workspaces${count ? ` (${count})` : ''}${IC.down}</summary><div class="tm-checks">${parent ? `<label><input type="checkbox" name="share_up" value="1"${t.share_up ? ' checked' : ''}><span>${esc(parent.name)}<small>The workspace above</small></span></label>` : ''}${under.length ? `<label><input type="checkbox" name="share_down" value="1"${t.share_down ? ' checked' : ''}><span>Every workspace inside it<small>${under.map((x) => esc(x.name)).join(', ')}</small></span></label>` : ''}${others.map((x) => `<label><input type="checkbox" name="share_to" value="${x.brand_id}"${shares.includes(x.brand_id) ? ' checked' : ''}><span>${esc(x.name)}</span></label>`).join('')}</div></details>` : ''}
    ${fresh ? '' : `<div class="tm-now"><b>${IC.eye}${pp(see.length)} can see it now</b><ul>${[...see].sort((x, y) => inn.includes(y.id) - inn.includes(x.id)).map((p) => `<li>${esc(p.name)}<span>${why(p)}</span></li>`).join('')}</ul></div>`}</fieldset>
  <div class="tm-two"><fieldset><legend>New tasks start</legend>${radios('new_tasks', t.new_tasks, [['team', 'Shared with the people in it'], ['private', 'Private to whoever asks']])}</fieldset>
  <fieldset><legend>Private tasks and company owners</legend>${radios('owner_view', t.owner_view, [['logged', 'Owners can open one with a reason'], ['all', 'Owners can see them all'], ['none', "Owners can't open them"]])}${priv.length && t.owner_view !== 'none' ? `<b class="tm-privh">${n(priv.length, 'private task')} here now</b><ul class="tm-priv">${priv.map((x) => `<li>${IC.lock}<span>${esc(people.find((p) => p.id === leadOf(db, x))?.name || '')}</span><a href="/t/${esc(x.ref)}">Open</a></li>`).join('')}</ul>` : ''}</fieldset></div>
  ${asks ? assistantField(db, { staff: t.entry === 'open' || !fresh, cur: t.agent, now: t.asks === 'now' }) : `<fieldset><legend>Who does its work</legend>${radios('own_agent', t.own_agent, [[0, `The shared assistant${several ? ` (${mainAgent(db).name})` : ''}`, several ? "Works everywhere, including on owners' own work." : ''], [1, 'Its own assistant, not the shared one', `Separate history, memory and keys, working only in the workspaces you give it. ${T.sharesByDefault(db) ? 'It can still read the tasks and files open to the whole company. ' : ''}It needs its own AI sign-in and room on the server.`]])}
    ${fresh ? '' : `${t.own_agent && !teamAgent(db, t.brand_id) ? `<p class="set-msg set-err">Its assistant isn't set up yet, so its work waits. Add one in <a href="/admin/agents">Agents</a>, limit it to ${esc(t.name)}, then choose it below.</p>` : ''}
    ${rest}`}</fieldset>`}${asks && !fresh ? rest : ''}
  ${fresh ? '' : skillsBlock(db, t, own, skillFiles)}
  <div class="set-acts tm-save"><button class="btn primary">${fresh ? 'Add the workspace' : 'Save changes'}</button>${fresh || !own ? '' : `<details class="tm-rm"><summary class="btn link danger">Remove this workspace</summary>${block ? `<p class="set-note">${esc(block)}</p>` : `<button class="btn secondary danger" formnovalidate formaction="/admin/teams/${t.brand_id}/remove">Yes, remove ${esc(t.name)}</button>`}</details>`}</div></fieldset></form>`;
}

// How the team does its jobs, as saved from its work (teamuse.js). Its text shows only to someone who may
// read the team's work, so an admin who runs the settings sees none of it.
function skillsBlock(db, t, own, skillFiles) {
  if (!own) return '';
  const all = skillsOf(db, t.brand_id);
  // The agent learns this one's in its own skills (teamuse.js learnsItself); what was saved here before still shows.
  const itself = learnsItself(db, teamAgent(db, t.brand_id) || mainAgent(db), t.brand_id);
  if (itself && !all.length) return '';
  // A file opens from the check it came through, which goes when its task is deleted for good.
  const filesOf = (s) => {
    const list = skillFiles?.ofSkill(t.brand_id, s.name) || [];
    return list.length ? `<p class="set-note tm-sf">Files: ${list.map((f) => (skillFiles.draft(f.draft_id) ? `<a href="/skill-check/${f.draft_id}/file/${f.id}">${esc(f.name)}</a>` : esc(f.name))).join(', ')}</p>` : '';
  };
  return `<fieldset><legend>Skills</legend><p class="set-note">${itself ? 'Skills with files show here once someone has checked them, with any saved earlier. The assistant keeps the rest with its own skills.' : `How jobs are done in ${esc(t.name)}. The assistant saves these from its shared tasks, and uses them only where its work can be seen.`}</p>${all.length ? `<div class="tm-skills">${all.map((s) => `<details class="tm-skill"><summary><span><b>${esc(s.name)}</b><small>${esc(s.about)}</small></span>${IC.down}</summary><pre>${esc(s.body)}</pre>${filesOf(s)}<button class="btn link danger" formnovalidate formaction="/admin/teams/skills/${s.id}/remove">Remove this skill</button></details>`).join('')}</div>` : '<p class="set-note">None yet.</p>'}</fieldset>`;
}

const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
export function skillCheckPage({ d, files, seal, task, who = '', assistant, error = '' }) {
  const said = d.ended_at ? `<p class="set-msg ${d.saved ? 'set-ok' : ''}" role="status">${d.saved ? `Saved${who ? ` by ${esc(who)}` : ''}.` : who ? `${esc(who)} said not to save it.` : 'A newer one took its place.'}</p>` : '';
  const one = (f) => `<li><details class="tm-skill"${f.text != null ? '' : ' open'}><summary><span><b>${esc(f.name)}</b><small>${size(f.size)}</small></span>${IC.down}</summary>${f.text != null ? `<pre>${markHidden(esc(f.text))}</pre>` : `<p class="set-note">${f.ok ? 'Open it on your own device to look inside.' : 'This file can’t be read any more.'}</p>`}${f.ok ? `<a class="btn secondary" href="/skill-check/${d.id}/file/${f.id}">Download</a>` : ''}</details></li>`;
  return `<div class="widepage set-form"><section class="set-card"><h1 class="headline">${esc(d.name)}</h1><p>${esc(assistant)} wants to save this so ${esc(d.team)} gets the job done the same way each time.${task ? ` It came from <a href="/t/${esc(task.ref)}">${esc(task.title)}</a>.` : ''}</p><p>Check nothing here surprises you. It will follow these steps and use these files on later tasks.</p>
    <h2 class="sec-h">When it’s used</h2><p>${markHidden(esc(d.about))}</p><h2 class="sec-h">Steps</h2><pre class="tm-steps">${markHidden(esc(d.body))}</pre>${files.length ? `<h2 class="sec-h">Files</h2><ul class="tm-skills tm-files">${files.map(one).join('')}</ul>` : ''}${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}${said || `<form method="post" action="/skill-check/${d.id}"><input type="hidden" name="seal" value="${esc(seal)}"><div class="set-acts"><button class="btn primary" name="answer" value="yes">Save the skill</button><button class="btn secondary" name="answer" value="no">Don’t save it</button></div></form>`}</section></div>`;
}

// Which teams use each of an agent's connected accounts, on its card in Admin settings > Agents.
export function connectionsCard(db, me, agent, list) {
  if (!me || !T.teamsOn(db) || T.allOwners(db) || !list.length) return '';
  const own = T.isOwner(db, me.id);
  const teams = T.allTeams(db);
  const one = (c) => `<form method="post" action="/admin/agents/${agent.id}/connection-use" class="tm-conn"><fieldset class="tm-all"${own ? '' : ' disabled'}><input type="hidden" name="name" value="${esc(c.name)}"><b>${c.name === 'web' ? 'The web (searching and opening pages)' : esc(c.name)}</b><div class="tm-radios">${[['owners', 'Company owners only'], ['everyone', 'Every workspace'], ['teams', 'These workspaces']].map(([v, l]) => `<label class="tm-radio"><input type="radio" name="used_by" value="${v}"${c.used_by === v ? ' checked' : ''}><span><b>${l}</b></span></label>`).join('')}</div><div class="tm-checks tm-connt">${teams.map((t) => `<label><input type="checkbox" name="team" value="${t.brand_id}"${c.teams.includes(t.brand_id) ? ' checked' : ''}><span>${esc(t.name)}</span></label>`).join('')}</div><button class="btn secondary">Save</button></fieldset></form>`;
  return `<section class="agent-access tm-conns"><h3 class="sec-h">Who uses its connected accounts</h3><p class="set-note">Each account works only on tasks in the workspaces you choose. A new one starts with company owners only, and the web with every workspace.</p>${list.map(one).join('')}</section>`;
}

function seePage(db, me, as, all, people, kids) {
  const who = people.find((p) => p.id === as) || people.find((p) => !T.isOwner(db, p.id)) || people[0];
  const reach = T.personReach(db, who.id, all);
  const mine = T.teamsOf(db, who.id);
  const own = T.isOwner(db, who.id);
  const out = T.isOutside(db, who.id);
  const names = mine.map((m) => all.find((t) => t.brand_id === m)?.name).filter(Boolean).join(', ');
  const role = own ? 'Company owner' : out ? `From outside the company${names ? `, in ${names}` : ''}` : names || 'Not in a workspace yet';
  const why = (t) => (mine.includes(t.brand_id) ? 'In this workspace' : own ? 'Company owner' : t.entry === 'open' && !out ? 'Open to everyone' : `Shared through ${all.find((x) => mine.includes(x.brand_id) && T.teamReach(db, x.brand_id, all).has(t.brand_id))?.name || 'another workspace'}`);
  const node = (t) => {
    const ok = reach.has(t.brand_id);
    return `<li><div class="tm-node tm-st${ok ? '' : ' no'}">${tile(db, t.brand_id)}<span class="tm-nm"><b>${esc(t.name)}</b><small>${ok ? esc(why(t)) : t.entry === 'hidden' ? 'Hidden from them' : ''}</small></span><span class="tm-yn">${ok ? `${IC.tick}Can see` : "Can't see"}</span></div>${kids(t.brand_id).length ? `<ul>${kids(t.brand_id).map(node).join('')}</ul>` : ''}</li>`;
  };
  // Their tasks, named only as far as the person looking may read them.
  const s = T.teamScope(db, who.id);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.status != 'chat' AND ${s.sql}`).get(...s.args).n;
  const rows = db.prepare(`SELECT t.id, t.title, t.brand_id FROM tasks t WHERE t.status != 'chat' AND ${s.sql} ORDER BY t.updated_at DESC LIMIT 50`).all(...s.args);
  return `<div class="tm-grid tm-see"><section class="set-card tm-wholist" aria-label="People">${people.map((p) => `<a href="/admin/teams?view=people&as=${p.id}"${p.id === who.id ? ' aria-current="true"' : ''}>${esc(p.name)}</a>`).join('')}</section>
  <form class="tm-whosel" method="get" action="/admin/teams"><input type="hidden" name="view" value="people"><label>Person<select name="as">${people.map((p) => opt(p.id, p.name, who.id)).join('')}</select></label><button class="btn secondary">Show</button></form>
  <section class="set-card tm-tree tm-seet"><h2 class="tm-h">${esc(who.name)}<small>${esc(role)}</small></h2><ul>${kids(null).map(node).join('')}</ul></section>
  <section class="set-card tm-tasks"><h2 class="tm-h">${total ? `All ${n(total, 'task')} they can open` : 'No tasks they can open'}</h2><ul>${rows.map((x) => (me && T.personSees(db, me.id, x.id) ? `<li>${tile(db, x.brand_id)}<span>${esc(x.title)}</span></li>` : `<li>${IC.lock}<span>A task you can't see</span></li>`)).join('')}</ul>${total > rows.length ? `<p class="set-note">The ${rows.length} most recent are shown.</p>` : ''}</section></div>`;
}

// Work they see besides their teams' (processes, and whole areas of them, given before teams were on), to untick.
function also(db, uid) {
  const rows = T.isOwner(db, uid) ? [] : T.processAccess(db, uid);
  if (!rows.length) return '';
  const label = (r) => (r.kind === 'function' ? `All of ${db.prepare('SELECT name FROM process_areas WHERE key = ?').get(r.value)?.name || r.value}` : db.prepare('SELECT name FROM processes WHERE id = ?').get(Number(r.value))?.name || 'A process that has gone');
  return `<div class="ppl-checks"><span class="set-note">Also sees the work of${T.isOutside(db, uid) ? ' (not while from outside)' : ''}</span>${rows.map((r) => `<label class="set-check"><input type="checkbox" name="also" value="${esc(`${r.kind}:${r.value}`)}" checked><span>${esc(label(r))}</span></label>`).join('')}</div>`;
}

// A person's teams and standing, on their card in Admin settings > People.
export function personTeams(db, p, me) {
  const mine = T.teamsOf(db, p.id);
  const st = T.standing(db, p.id) || '';
  const own = !!me && T.isOwner(db, me.id);
  return `<fieldset class="set-group"${own ? '' : ' disabled'}><legend>Workspaces they're in</legend><input type="hidden" name="teams_shown" value="1"><div class="ppl-checks">${T.allTeams(db).map((t) => `<label class="set-check"><input type="checkbox" name="team" value="${t.brand_id}"${mine.includes(t.brand_id) ? ' checked' : ''}><span>${esc(t.name)}</span></label>`).join('')}</div>
  <label class="set-field">In the company<select name="standing">${opt('', 'Staff', st)}${opt('outside', 'From outside: sees only their workspaces', st)}${opt('owner', 'Company owner: sees all shared work and changes workspaces', st)}</select></label>
  <label class="set-check"><input type="checkbox" name="may_use_agent" value="1"${T.agentOff(db, p.id) ? '' : ' checked'}><span>May use their workspaces' assistant</span></label>${also(db, p.id)}</fieldset>
  <p class="set-note">${own ? `<a href="/admin/teams?view=people&as=${p.id}">See exactly what they can open</a>` : 'Only a company owner changes workspaces.'}</p>`;
}
