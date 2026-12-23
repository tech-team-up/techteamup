// What public/manage.js opens and fills: the + and ... buttons, the sidebar's tree, the add rows and
// the page of what was put away. The menus themselves come from manage.js.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const PLUS = svg('<path d="M12 5v14M5 12h14"/>');
const DOTS = svg('<path class="mi-dots" d="M5 12h.01M12 12h.01M19 12h.01"/>');
const TWIST = svg('<path d="m9 6 6 6-6 6"/>');

export const addButton = (what, label, ws = '') => `<button type="button" class="mi-b" data-add="${what}"${ws ? ` data-in="${ws}"` : ''} aria-label="${esc(label)}" title="${esc(label)}">${PLUS}</button>`;
export const moreButton = (m, name, cls = '') => `<button type="button" class="mi-b${cls ? ` ${cls}` : ''}" data-menu="${esc(m)}" aria-haspopup="menu" aria-label="Change ${esc(name)}" title="Change">${DOTS}</button>`;

// A sidebar row someone may change: its link, with its buttons beside it (a button can't sit in a link).
export const sideRow = (m, link, tools, cls = '') => `<div class="mi-row${cls ? ` ${cls}` : ''}" data-m="${esc(m)}">${link}<span class="mi-tools">${tools}</span></div>`;

// A workspace in the sidebar with its projects folded under it.
export function sideWorkspace(t, link, { projects = [], open = false, page = '', change = false } = {}) {
  const twist = projects.length ? `<button type="button" class="mi-tw" data-fold="${t.brand_id}" aria-expanded="${open}" aria-label="${esc(t.name)} projects">${TWIST}</button>` : '';
  const kid = (p) => {
    const a = `<a href="/projects/${esc(p.slug)}" class="nav-item tag-item mi-sub${page === `project:${p.slug}` ? ' on' : ''}"><span class="nav-label" title="${esc(p.name)}">${esc(p.name)}</span></a>`;
    return change ? sideRow(`project:${p.id}`, a, moreButton(`project:${p.id}`, p.name)) : `<div class="mi-row">${a}</div>`;
  };
  const row = change ? sideRow(`workspace:${t.brand_id}`, `${twist}${link}`, `${addButton('project', `New project in ${t.name}`, t.brand_id)}${moreButton(`workspace:${t.brand_id}`, t.name)}`) : `<div class="mi-row">${twist}${link}</div>`;
  return `<div class="mi-ws" data-ws-id="${t.brand_id}">${row}<div class="mi-kids"${change ? ` data-order="project"` : ''}${open ? '' : ' hidden'}>${projects.map(kid).join('')}</div></div>`;
}

// A new task typed straight into the project's list. Who does it: the project's usual worker unless changed.
export function addTaskRow(p, { people = [], agents = [], usual = '' } = {}) {
  const opt = (v, n) => `<option value="${v}"${v === usual ? ' selected' : ''}>${esc(n)}</option>`;
  return `<form class="mi-add" data-add-task="${p.id}"><input name="value" maxlength="300" autocomplete="off" placeholder="Add a task" aria-label="Add a task"><select name="worker" aria-label="Who does it">${agents.map((a) => opt(`agent:${a.id}`, a.name)).join('')}${people.map((x) => opt(`user:${x.id}`, x.label)).join('')}</select><button class="btn primary">Add</button></form>`;
}

export function putAwayPage({ workspaces, projects, tasks }, { when, days }) {
  const row = (m, name, line) => `<li class="row"><span class="row-body"><span class="row-title">${esc(name)}</span><span class="row-meta"><span class="meta-t">${line}</span></span></span><button type="button" class="btn secondary" data-restore="${esc(m)}">Put back</button></li>`;
  const sec = (title, list) => (list.length ? `<section class="sec"><h2 class="sec-h">${title}</h2><ul class="rows mi-away">${list.join('')}</ul></section>` : '');
  const left = (at) => Math.max(1, Math.ceil((at + days * 86400_000 - Date.now()) / 86400_000));
  const body = [
    sec('Workspaces', workspaces.map((w) => row(`workspace:${w.id}`, w.name, `Archived ${when(w.at)}`))),
    sec('Projects', projects.map((p) => row(`project:${p.id}`, p.name, `${esc(p.workspace)} · archived ${when(p.at)}`))),
    sec('Deleted tasks', tasks.map((t) => row(`task:${t.ref}`, t.title, `Deleted ${when(t.at)} · gone for good in ${left(t.at)} ${left(t.at) === 1 ? 'day' : 'days'}`))),
  ].join('');
  return `<div class="widepage"><h1 class="headline">Archived and deleted</h1>${body || '<p class="empty">Nothing here.</p>'}</div>`;
}
export const deletedTaskPage = (t) => `<div class="widepage"><h1 class="headline">${esc(t.title)}</h1><p class="empty">This task was deleted.</p><button type="button" class="btn primary" data-restore="task:${esc(t.ref)}">Put back</button></div>`;
