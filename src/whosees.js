// A workspace an assistant makes: only company owners see it until one of them says who should.
//
// createBrand keeps every new workspace closed. That is safe, but silent: nobody would know it was waiting
// to be opened. So one an assistant makes is hidden from staff, name included, and put to the owners: a card
// at the top of Needs you, a notification, and a page asking who can see it and which assistant works on it.
// Saving that page, or the workspace's own settings, answers it. A person making one is asked as they make it.
import * as T from './teams.js';
import { agentAway, agentWorkspaces, agentsToGive, isMainAgent, mainAgent, ownTakesTasks, saveAgentAccess, saveWorkspaceRule } from './people.js';
import { workspaceIcon } from './workspaces.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const peopleOf = (db) => db.prepare('SELECT id, name, email FROM users WHERE deleted_at IS NULL ORDER BY id').all().map((p) => ({ ...p, name: p.name || p.email.split('@')[0] }));
const tasksIn = (db, id) => db.prepare("SELECT COUNT(*) AS n FROM tags g JOIN task_tags x ON x.tag_id = g.id JOIN tasks t ON t.id = x.task_id WHERE g.brand_id = ? AND t.status != 'chat' AND t.deleted_at IS NULL AND COALESCE(t.test, 0) = 0").get(id).n;

export const whoHref = (id) => `/workspaces/${id}/who`;

// The workspaces made since a point, by whatever just ran: put to the owners. Returns the ones that ask.
// agent: the id of the assistant that ran, so the card and the notification name it.
export const lastWorkspace = (db) => db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM brands').get().id;
export function askAboutNew(db, since, agent = null) {
  if (!T.teamsOn(db)) return [];
  return db.prepare('SELECT id, name FROM brands WHERE id > ? ORDER BY id').all(since).filter((b) => T.askWhoSees(db, b.id, null, agent));
}

// The people who read a workspace, as words: "Helen, Priya and Dan".
export function whoSees(db, id) {
  const names = peopleOf(db).filter((p) => T.personReach(db, p.id).has(Number(id))).map((p) => p.name);
  return { n: names.length, words: names.length > 6 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || 'nobody' };
}

// The assistant that made a workspace, by the name it has now ('Your assistant' where that wasn't kept or it has gone).
export const madeWorkspace = (db, id) => {
  const agent = T.needsAsking(db).find((w) => w.id === Number(id))?.made_agent;
  return (agent && db.prepare('SELECT name FROM agents WHERE id = ?').get(agent)?.name) || 'Your assistant';
};
const says = (db, id) => {
  const by = T.needsAsking(db).find((w) => w.id === Number(id))?.made_by;
  if (by) return `${peopleOf(db).find((p) => p.id === by)?.name || 'An owner'} added this workspace. Only company owners can see it until one of them chooses who else can.`;
  const c = tasksIn(db, id);
  return `${madeWorkspace(db, id)} made this workspace${c ? ` and put ${c} ${c === 1 ? 'task' : 'tasks'} in it` : ''}. Only company owners can see the workspace until one of them chooses who else can.`;
};
export const whoCards = (db, user) => T.needsAsking(db, user).map((w) => `<article class="card who-card"><a class="card-link" href="${whoHref(w.id)}"><span class="card-title">${workspaceIcon(w.key)}<span>Who should see ${esc(w.name)}?</span></span><span class="needs-box"><span>${esc(says(db, w.id))}</span></span></a><div class="card-act"><a class="btn primary" href="${whoHref(w.id)}">Choose who sees it</a></div></article>`).join('');

const radio = (name, v, label, note, on, focus = false) => `<label class="tm-radio"><input type="radio" name="${name}" value="${esc(v)}" required${on ? ' checked' : ''}${focus ? ' autofocus' : ''}><span><b>${esc(label)}</b>${note ? `<small>${esc(note)}</small>` : ''}</span></label>`;
// Which assistant works in a workspace, asked where there is more than one. It starts on the one staff's work goes
// to when staff can see the workspace, and on the main one when only owners can: on some installs the main one is
// the owner's own, and staff's work must not land on it because nobody looked. public/teams.js follows the choice
// of who sees it. staff: true, false, or null while that isn't chosen. More than one to pick from: none is.
// now: this is what stopped a save, further down a long form: the page opens at it, saying so.
export const asksAssistant = (db) => agentsToGive(db).length > 1;
export function assistantField(db, { staff = null, cur, now = false } = {}) {
  if (!asksAssistant(db)) return '';
  const all = agentsToGive(db);
  const main = all.find(isMainAgent);
  const given = all.filter((a) => !isMainAgent(a));
  // The staff one being away never makes the main one the choice: then none is picked.
  const forStaff = given.length === 1 && !agentAway(db, given[0]) ? given[0].id : '';
  const on = cur != null ? String(cur) : staff == null ? null : staff ? String(forStaff || 'none') : 'main';
  const people = peopleOf(db).filter((p) => !T.isOwner(db, p.id) && !T.isOutside(db, p.id));
  const also = (a) => {
    const at = [...agentWorkspaces(db, a)].filter((id) => db.prepare('SELECT 1 FROM brands WHERE id = ? AND archived_at IS NULL').get(id)).map((id) => T.team(db, id)).filter(Boolean);
    const names = at.map((w) => w.name);
    if (!at.length) return '';
    const kept = at.some((w) => people.some((p) => !T.personReach(db, p.id).has(w.brand_id)));
    return `Also works in ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}.${kept ? ' People here could see the names of skills it learned there.' : ''}`;
  };
  return `<fieldset data-assist data-staff="${forStaff}" data-owners="${peopleOf(db).filter((p) => T.isOwner(db, p.id)).map((p) => p.id).join(',')}" data-down="${T.allTeams(db).filter((w) => w.share_down).map((w) => w.brand_id).join(',')}"><legend>Which assistant works here</legend>${now ? '<p class="set-msg set-err">Not saved yet. This workspace is for more people than company owners, so choose who works here.</p>' : ''}<div class="tm-radios">${radio('agent', 'main', main.name, "Works everywhere, including on owners' own work.", on === 'main', now)}${given.map((a) => (agentAway(db, a) ? `<label class="tm-radio away"><input type="radio" name="agent" value="${a.id}" disabled><span><b>${esc(a.name)}</b><small>${awayWhy(a)}</small></span></label>` : radio('agent', a.id, a.name, also(a), on === String(a.id)))).join('')}</div></fieldset>`;
}
const awayWhy = (a) => `Can't be chosen ${a.paused_at ? "while it's paused. Carry it on in" : "until it's connected, in"} Admin settings, <a href="/admin/agents#agent-${a.id}">Agents</a>.`;
const awaySays = (db, a) => `${a.name} is ${agentAway(db, a)}, so it can't be picked until you ${a.paused_at ? 'carry it on' : 'connect it'} in Admin settings, Agents.`;
// The assistant chosen there, or null when nothing was sent (askFirst says whether that will do).
export function chosenAssistant(db, given) {
  if (given == null || given === '') return null;
  const a = agentsToGive(db).find((x) => (given === 'main' ? isMainAgent(x) : String(x.id) === String(given)));
  if (!a) throw bad('That assistant has gone. Choose another.');
  if (agentAway(db, a)) throw bad(awaySays(db, a));
  return a;
}
// A change to who sees what, made by change(). Where there is another assistant, ready or not, staff's work never starts
// landing on the main one because nobody was asked: a change that would do that to a workspace is undone and refused,
// unless its assistant was chosen in the same breath (chosen = its id). Whatever staff share with the main one already
// stays as it is. instead(name) words the refusal where the choice is made on another page.
export function askFirst(db, change, { chosen = null, instead = null } = {}) {
  const shared = () => new Set(T.teamsOn(db) && asksAssistant(db) ? T.allTeams(db).filter((w) => !w.own_agent && T.forStaff(db, w.brand_id)).map((w) => w.brand_id) : []);
  return db.transaction(() => {
    const before = shared();
    const out = change();
    const newly = [...shared()].filter((x) => !before.has(x) && x !== Number(chosen?.() ?? NaN)).map((x) => T.team(db, x).name);
    if (!newly.length) return out;
    const words = instead ? instead(newly.length > 1 ? `${newly.slice(0, -1).join(', ')} and ${newly.at(-1)}` : newly[0], mainAgent(db).name) : `Not saved yet. Choose which assistant works here.${agentsToGive(db).filter((a) => agentAway(db, a)).map((a) => ` ${awaySays(db, a)}`).join('')}`;
    throw Object.assign(bad(words), { asksAssistant: true });
  })();
}
// Give a workspace its assistant. Returns what its own_agent setting should be (teams.js).
export function giveAssistant(db, id, a) {
  const own = !!a && !isMainAgent(a);
  if (own) saveAgentAccess(db, a.id, { limited: true, workspaces: [...agentWorkspaces(db, a), Number(id)] });
  saveWorkspaceRule(db, id, { default_worker: own ? `agent:${a.id}` : '' });
  return own ? 1 : 0;
}
export function whoPage(db, id, { error = '', draft = {} } = {}) {
  const w = T.team(db, id);
  const staff = peopleOf(db).filter((p) => !T.isOwner(db, p.id));
  const outside = staff.filter((p) => T.isOutside(db, p.id));
  const picked = new Set([].concat(draft.people ?? []).map(Number));
  // One a person adds starts open, as in Admin settings, with the choice in front of them.
  if (!draft.who && T.needsAsking(db).find((x) => x.id === Number(id))?.made_by) draft = { ...draft, who: 'all' };
  return `<div class="widepage"><form class="set-card who-form" method="post" action="${whoHref(id)}"><h1 class="headline">Who should see ${esc(w.name)}?</h1><p>${esc(says(db, id))}</p>
  ${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}
  <fieldset><legend>Who can see this workspace</legend><div class="tm-radios">${radio('who', 'owners', 'Only company owners', "Nobody else is told it's there.", draft.who === 'owners')}${staff.length ? radio('who', 'some', 'The people I choose', 'Company owners can always see it too.', draft.who === 'some') : ''}
  ${staff.length ? `<div class="tm-checks who-some">${staff.map((p) => `<label><input type="checkbox" name="people" value="${p.id}"${picked.has(p.id) ? ' checked' : ''}><span>${esc(p.name)}</span></label>`).join('')}</div>` : ''}${radio('who', 'all', 'Everyone in the company', outside.length ? `Not ${outside.map((p) => p.name).join(' or ')}, from outside the company.` : 'All staff can read its work.', draft.who === 'all')}</div></fieldset>
  ${assistantField(db, { staff: draft.who ? draft.who !== 'owners' : null, cur: draft.agent })}
  <div><button class="btn primary">Save</button></div></form></div>`;
}

// The owner's answer. b = { who: owners | some | all, people: [ids], agent: 'main' or an id }.
export function answerWho(db, id, b, by) {
  T.mustBeOwner(db, by);
  if (!T.team(db, id)) throw bad('That workspace has gone.', 404);
  if (!['owners', 'some', 'all'].includes(b.who)) throw bad('Choose who can see it.');
  const people = b.who === 'some' ? [...new Set([].concat(b.people ?? []).map(Number).filter(Boolean))] : [];
  if (b.who === 'some' && !people.length) throw bad('Tick at least one person, or choose Only company owners.');
  const agent = chosenAssistant(db, b.agent);
  return askFirst(db, () => {
    T.setPeople(db, id, people, by);
    const own_agent = giveAssistant(db, id, agent);
    T.saveTeam(db, id, { entry: { owners: 'hidden', some: 'closed', all: 'open' }[b.who], own_agent }, by);
    ownTakesTasks(db, id);
    return { text: `${T.team(db, id).name} is seen by ${whoSees(db, id).words}.`, agent: (agent || mainAgent(db)).name };
  }, { chosen: () => (agent ? id : null) });
}
