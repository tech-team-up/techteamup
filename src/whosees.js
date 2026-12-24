// A workspace an assistant makes: only company owners see it until one of them says who should.
//
// createBrand keeps every new workspace closed. That is safe, but silent: nobody would know it was waiting
// to be opened. So one an assistant makes is hidden from staff, name included, and put to the owners: a card
// at the top of Needs you, a notification, and a page asking who can see it and which assistant works on it.
// Saving that page, or the workspace's own settings, answers it. A person making one is asked as they make it.
import * as T from './teams.js';
import { agentWorkspaces, isLimited, isMainAgent, listAgents, mainAgent, saveAgentAccess, saveWorkspaceRule } from './people.js';
import { workspaceIcon } from './workspaces.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const peopleOf = (db) => db.prepare('SELECT id, name, email FROM users WHERE deleted_at IS NULL ORDER BY id').all().map((p) => ({ ...p, name: p.name || p.email.split('@')[0] }));
const tasksIn = (db, id) => db.prepare("SELECT COUNT(*) AS n FROM tags g JOIN task_tags x ON x.tag_id = g.id JOIN tasks t ON t.id = x.task_id WHERE g.brand_id = ? AND t.status != 'chat' AND t.deleted_at IS NULL AND COALESCE(t.test, 0) = 0").get(id).n;

export const whoHref = (id) => `/workspaces/${id}/who`;

// The workspaces made since a point, by whatever just ran: put to the owners. Returns the ones that ask.
export const lastWorkspace = (db) => db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM brands').get().id;
export function askAboutNew(db, since) {
  if (!T.teamsOn(db)) return [];
  return db.prepare('SELECT id, name FROM brands WHERE id > ? ORDER BY id').all(since).filter((b) => T.askWhoSees(db, b.id));
}

// The people who read a workspace, as words: "Helen, Priya and Dan".
export function whoSees(db, id) {
  const names = peopleOf(db).filter((p) => T.personReach(db, p.id).has(Number(id))).map((p) => p.name);
  return { n: names.length, words: names.length > 6 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] || 'nobody' };
}

const says = (db, id) => {
  const by = T.needsAsking(db).find((w) => w.id === Number(id))?.made_by;
  if (by) return `${peopleOf(db).find((p) => p.id === by)?.name || 'An owner'} added this workspace. Only company owners can see it until one of them chooses who else can.`;
  const c = tasksIn(db, id);
  return `Your assistant made this workspace${c ? ` and put ${c} ${c === 1 ? 'task' : 'tasks'} in it` : ''}. Only company owners can see the workspace until one of them chooses who else can.`;
};
export const whoCards = (db, user) => T.needsAsking(db, user).map((w) => `<article class="card who-card"><a class="card-link" href="${whoHref(w.id)}"><span class="card-title">${workspaceIcon(w.key)}<span>Who should see ${esc(w.name)}?</span></span><span class="needs-box"><span>${esc(says(db, w.id))}</span></span></a><div class="card-act"><a class="btn primary" href="${whoHref(w.id)}">Choose who sees it</a></div></article>`).join('');

const radio = (name, v, label, note, on) => `<label class="tm-radio"><input type="radio" name="${name}" value="${esc(v)}" required${on ? ' checked' : ''}><span><b>${esc(label)}</b>${note ? `<small>${esc(note)}</small>` : ''}</span></label>`;
export function whoPage(db, id, { error = '', draft = {} } = {}) {
  const w = T.team(db, id);
  const staff = peopleOf(db).filter((p) => !T.isOwner(db, p.id));
  const outside = staff.filter((p) => T.isOutside(db, p.id));
  const picked = new Set([].concat(draft.people ?? []).map(Number));
  const agents = listAgents(db);
  const usual = draft.agent ?? '';
  // One a person adds starts open, as in Admin settings, with the choice in front of them.
  if (!draft.who && T.needsAsking(db).find((x) => x.id === Number(id))?.made_by) draft = { ...draft, who: 'all' };
  return `<div class="widepage"><form class="set-card who-form" method="post" action="${whoHref(id)}"><h1 class="headline">Who should see ${esc(w.name)}?</h1><p>${esc(says(db, id))}</p>
  ${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}
  <fieldset><legend>Who can see this workspace</legend><div class="tm-radios">${radio('who', 'owners', 'Only company owners', "Nobody else is told it's there.", draft.who === 'owners')}${staff.length ? radio('who', 'some', 'The people I choose', 'Company owners can always see it too.', draft.who === 'some') : ''}
  ${staff.length ? `<div class="tm-checks who-some">${staff.map((p) => `<label><input type="checkbox" name="people" value="${p.id}"${picked.has(p.id) ? ' checked' : ''}><span>${esc(p.name)}</span></label>`).join('')}</div>` : ''}${radio('who', 'all', 'Everyone in the company', outside.length ? `Not ${outside.map((p) => p.name).join(' or ')}, from outside the company.` : 'All staff can read its work.', draft.who === 'all')}</div></fieldset>
  ${agents.length > 1 ? `<fieldset><legend>Which assistant works here</legend><div class="tm-radios">${agents.map((a) => radio('agent', isMainAgent(a) ? '' : a.id, a.name, isMainAgent(a) ? 'The one that works everywhere.' : '', String(usual) === String(isMainAgent(a) ? '' : a.id))).join('')}</div></fieldset>` : ''}
  <div><button class="btn primary">Save</button></div></form></div>`;
}

// The owner's answer. b = { who: owners | some | all, people: [ids], agent: '' (the main one) or an id }.
export function answerWho(db, id, b, by) {
  T.mustBeOwner(db, by);
  if (!T.team(db, id)) throw bad('That workspace has gone.', 404);
  if (!['owners', 'some', 'all'].includes(b.who)) throw bad('Choose who can see it.');
  const people = b.who === 'some' ? [...new Set([].concat(b.people ?? []).map(Number).filter(Boolean))] : [];
  if (b.who === 'some' && !people.length) throw bad('Tick at least one person, or choose Only company owners.');
  const agent = b.agent ? listAgents(db).find((a) => String(a.id) === String(b.agent)) : null;
  if (b.agent && !agent) throw bad('That assistant has gone. Choose another.');
  return db.transaction(() => {
    T.setPeople(db, id, people, by);
    if (agent && isLimited(agent)) saveAgentAccess(db, agent.id, { limited: true, workspaces: [...agentWorkspaces(db, agent), Number(id)] });
    saveWorkspaceRule(db, id, { default_worker: agent && !isMainAgent(agent) ? `agent:${agent.id}` : '' });
    T.saveTeam(db, id, { entry: { owners: 'hidden', some: 'closed', all: 'open' }[b.who] }, by);
    return { text: `${T.team(db, id).name} is seen by ${whoSees(db, id).words}.`, agent: agent?.name || mainAgent(db)?.name };
  })();
}
