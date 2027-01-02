import { ME, draftsLetGo, mineKey } from './mine.js'; // first: it clears what the last person's tab left
import { liveStream } from './live.js';
import { initTask } from './task.js';
import { initCall } from './call.js';
import { initComposer } from './compose.js';
import { morph, morphOuter } from './morph.js';
import { give } from './answer.js';
import { steady } from './steady.js';
import './connect.js';
import { clickToggles, keyToggles, syncContext } from './context.js';
import { initUsage } from './usage.js';
import { initFloats, place } from './float.js';
import { initTabsFit } from './tabsfit.js';
import { say } from './manage.js';
import { current, timed, timedFresh, untilAnswered } from './net.js';
import { sendUnsent } from './unsent.js';
import { bringBack } from './refill.js';
import { closeOnPop, onThumbInLink, onViewerClick } from './viewer.js';
import { editorHtml, fileRefs, keepSure, laterPost, sure } from './later.js';
import { installExternalLinks } from './external-links.js';
import { installOutsidePictures } from './pictures.js';
import { initTabTitle, pageTitle, setPageTitle, setTabFigures } from './tabtitle.js';
import { initTapGuard, jolt } from './tapguard.js';
import { initLiveType } from './livetype.js';
import { searchClosesOnPop } from './search.js';
import { tickProgress } from './progress.js';
import { initCopyGrip } from './copygrip.js';
import { initYears } from './years.js';

// Menus and pop-ups made of <details>.
const OPEN_MENUS = 'details.account-menu, details.area-menu, details.later';

// Decision buttons ignore a tap that lands while they have just moved or changed.
initTapGuard();
initLiveType();
initCopyGrip();
initYears();

// Change on a repeating job opens its form below the buttons: on a phone that is out of sight in the page's
// header, and the press looked as if it had only taken the button away.
document.addEventListener('toggle', (e) => e.target.matches?.('.rep-edit[open]') && e.target.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }), true);

// The phone's Back (and Esc) closes a menu or Send later that is open, as it does the app's boxes and
// pop-ups, instead of leaving the page under it. Browsers without CloseWatcher keep to the next tap outside.
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!('CloseWatcher' in window) || !d.matches?.(OPEN_MENUS)) return;
  d.__watch?.destroy();
  d.__watch = null;
  if (!d.open) return;
  d.__watch = new window.CloseWatcher();
  d.__watch.onclose = () => (d.open = false);
}, true);

// Links to other websites open in a new tab, ours stay in the same tab.
installExternalLinks(['techteamup.com']);
initFloats();
initTabsFit();
initUsage();
initTabTitle();

// Page behaviour shared by every page: the open task, the desktop task pane,
// step lists, answer buttons, the Ask box and a light refresh of the inbox.
const wide = () => matchMedia('(min-width: 1100px)').matches;
// The tag filter in force (?tags=...), kept when a task opens in the pane.
const tagsQuery = () => {
  const t = new URLSearchParams(location.search).get('tags');
  return t ? `?tags=${t.split(',').map(encodeURIComponent).join(',')}` : '';
};
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let disposeTask = null;

// The next task in a run through Needs you: the pane on desktop, the task page on a phone.
// No next one: back to the inbox, where the Needs you tab shows what is left.
// The task on screen has just been filed (it was sent from the Ask box a moment ago): its address, title
// and row follow it. to: '' = it was taken back.
document.addEventListener('task-moved', (e) => {
  const { from, to, title } = e.detail;
  if (location.pathname === `/t/${from}`) {
    if (!to) return void (location.href = `/${tagsQuery()}`);
    history.replaceState({ ...(history.state || {}), ref: to }, '', `/t/${to}${location.search}${location.hash}`);
    setPageTitle(`${title} · TechTeamUp`);
  }
  refreshInbox();
});
document.addEventListener('open-task', async (e) => {
  const ref = e.detail?.ref;
  // Beside a chat: the next task opens there too, and with none left the chat has the room again.
  if (document.body.classList.contains('has-beside') && chatSplitOn()) {
    if (!ref || !(await openBeside(ref))) closeBeside();
    return;
  }
  if (ref) {
    if (wide() && document.getElementById('detail') && (await openPane(ref))) return;
    location.href = `/t/${encodeURIComponent(ref)}${tagsQuery()}`;
    return;
  }
  if (wide() && document.querySelector('#detail [data-task-root]')) {
    if (disposeTask) disposeTask();
    disposeTask = null;
    document.getElementById('detail').innerHTML = document.querySelector('template#empty-pane')?.innerHTML || '';
    history.pushState({}, '', `/${tagsQuery()}`);
    document.body.classList.remove('p-task');
    document.body.classList.add('p-home');
    markSelected(null);
    refreshInbox();
  } else location.href = `/${tagsQuery()}`;
});
// A task that is part of a routine shows it on its row; the mark opens the routine.
// It sits inside the row's own link, so it is handled first, before the row opens the task.
function openRoutineMark(e) {
  const mark = e.target.closest?.('[data-href].row-routine');
  if (!mark) return false;
  e.preventDefault();
  e.stopPropagation();
  if (e.metaKey || e.ctrlKey || e.button === 1) window.open(mark.dataset.href, '_blank');
  else location.href = mark.dataset.href;
  return true;
}
document.addEventListener('click', openRoutineMark, true);
// A picture in a card's or row's thumbnail strip opens over the list, not the task.
document.addEventListener('click', onThumbInLink, true);
document.addEventListener('auxclick', (e) => e.button === 1 && openRoutineMark(e), true);
document.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('.row-routine') && openRoutineMark(e), true);

// Back on the inbox page itself: a run through Needs you is over, so skipped tasks count again.
if (!document.querySelector('[data-task-root]')) try { sessionStorage.removeItem('skipped'); } catch { /* private mode */ }

// The open task a form belongs to: the page or pane it sits in, when it acts on that task. A card for
// another task shown inside a chat (chatcards.js) acts like a card in the Tasks list: it answers its
// own task by the same route, never the chat around it.
function ownRoot(el) {
  const root = el.closest('[data-task-root]');
  return root && (!el.dataset.ref || el.dataset.ref === root.dataset.ref) ? root : null;
}

function mountTask() {
  if (disposeTask) disposeTask();
  disposeTask = null;
  const root = document.querySelector('[data-task-root]');
  if (root) disposeTask = initTask(root);
}

function markSelected(ref) {
  // Task selection only: an Overview list keeps its open project marked.
  document.querySelectorAll('.col-list .sel:not(.ov-p):not(.ov-chat):not(.chat-row)').forEach((el) => el.classList.remove('sel'));
  if (!ref) return;
  document.querySelectorAll(`.col-list [data-task="${CSS.escape(ref)}"]`).forEach((el) => (el.closest('.card') || el).classList.add('sel'));
}

// Opening a task feels instant: resting the pointer on a row fetches it ahead (without
// marking it seen), and a click shows the selection and a loading bar at once.
const peeks = new Map();
const PEEK_MS = 15000;
let paneSeq = 0;
const getPane = (url) => timed(url, { headers: { Accept: 'application/json' } }, 30_000).then((r) => (r.status === 200 ? r.json() : null)).catch(() => null);
const taskPane = (ref) => `/t/${encodeURIComponent(ref)}/pane`;
// What a row in the list opens beside it: a task, or a chat in Chats.
const rowPane = (e) => {
  const a = wide() && document.getElementById('detail') && e.target.closest?.('.col-list a[data-task]:not([data-reply]), .chats-list a.chat-row');
  return a ? (a.dataset.task ? taskPane(a.dataset.task) : `${a.pathname}/pane`) : null;
};
function peek(url) {
  const hit = peeks.get(url);
  if (hit && Date.now() - hit.at < PEEK_MS) return;
  peeks.set(url, { at: Date.now(), p: getPane(`${url}?peek=1`) });
}
// The one fetched ahead (early), else asked for now.
async function takePane(url) {
  const hit = peeks.get(url);
  peeks.delete(url);
  const d = hit && Date.now() - hit.at < PEEK_MS ? await hit.p : null;
  return { d: d || (await getPane(url)), early: !!d };
}
let hoverTimer = null;
document.addEventListener('pointerover', (e) => {
  const url = rowPane(e);
  clearTimeout(hoverTimer);
  if (url) hoverTimer = setTimeout(() => peek(url), 70);
});
document.addEventListener('pointerdown', (e) => {
  const url = rowPane(e);
  if (url && e.button === 0) peek(url);
});

// Desktop: open a task in the right-hand pane without leaving the list.
async function openPane(ref, { push = true, reply = false, notdone = false } = {}) {
  const detail = document.getElementById('detail');
  if (!detail) return false;
  if (ownPage()) return openBeside(ref, { push, reply, notdone });
  if (!document.querySelector('template#empty-pane') && detail.querySelector('.pane-empty')) {
    const t = document.createElement('template');
    t.id = 'empty-pane';
    t.innerHTML = detail.innerHTML;
    document.body.appendChild(t);
  }
  markSelected(ref);
  const none = detail.querySelector(':scope > .pane-empty p');
  if (none) none.textContent = 'Opening the task…';
  detail.classList.add('loading');
  const seq = ++paneSeq;
  const { d, early } = await takePane(taskPane(ref));
  if (seq !== paneSeq) return true; // another task was clicked meanwhile; it wins
  detail.classList.remove('loading');
  if (!d) return false;
  detail.innerHTML = d.html;
  tickProgress();
  setPageTitle(d.title);
  if (push) history.pushState({ ref }, '', `/t/${ref}${tagsQuery()}${notdone ? '#notdone' : reply ? '#reply' : ''}`);
  document.body.classList.remove('p-home');
  document.body.classList.add('p-task');
  markSelected(ref);
  mountTask();
  syncTray(); // its notification leaves the tray
  // Fetched ahead: now mark it seen and bring it up to the moment.
  if (early) detail.querySelector('[data-task-root]')?.__refresh?.();
  refreshInbox(); // the open task's list entry becomes a compact row (its decision is in the pane)
  if (notdone) detail.querySelector('[data-task-root]')?.__notDone?.();
  else if (reply) detail.querySelector('[data-task-root]')?.__reply?.();
  return true;
}

// Chats on a computer: another chat opens in place, the list and the rest of the page staying put.
async function openChat(path, { push = true } = {}) {
  const detail = document.getElementById('detail');
  const rows = [...document.querySelectorAll('.chats-list a.chat-row')];
  if (!detail || !wide() || !rows.length) return false;
  closeBeside();
  const seq = ++paneSeq;
  // The address moves at once, so a list refresh or a quick Back meanwhile goes by the chat just picked.
  if (push && location.pathname !== path) history.pushState({ chat: path }, '', path);
  rows.forEach((a) => a.classList.toggle('sel', a.pathname === path));
  detail.classList.add('loading');
  const { d, early } = await takePane(`${path}/pane`);
  if (seq !== paneSeq) return true; // another chat was picked meanwhile; it wins
  detail.classList.remove('loading');
  if (!d) return false;
  detail.innerHTML = d.html;
  tickProgress();
  setPageTitle(d.title);
  document.body.classList.remove('p-home');
  document.body.classList.add('p-task');
  try { sessionStorage.setItem('at', path); } catch { /* private mode */ }
  mountTask();
  syncTray();
  // Fetched ahead: now mark it seen and bring it up to the moment.
  if (early) await detail.querySelector('[data-task-root]')?.__refresh?.();
  refreshInbox(); // its dot goes
  return true;
}

// A chat on a computer: a task opened from it (a card, a task's link, a row in the list) opens beside
// the chat (views.js chatSplit), so the chat stays where it was. Close puts the chat back to full
// width; Open full page leaves the chat for the task's own page. Its width is kept per device.
let disposeBeside = null;
// A project's, workspace's or routine's own page: the task opens beside it, in the chat's place, and the
// page stays. The address says which (?open=REF), so a reload, Back and a sent link all work.
const ownPage = () => document.body.classList.contains('p-own');
const openRef = () => (ownPage() ? new URLSearchParams(location.search).get('open') : (location.pathname.match(/^\/t\/([^/]+)$/) || [])[1]);
let besideStep = 0;
const chatSplitOn = () => (wide() ? document.querySelector('#detail > .chat-split') : null);
const BESIDE_MIN = 360;
function setBesideWidth(split, w) {
  const room = split.getBoundingClientRect().width;
  const v = Math.round(Math.max(BESIDE_MIN, Math.min(w, room - 420)));
  split.style.setProperty('--beside-w', `${v}px`);
  return v;
}
async function openBeside(ref, { reply = false, notdone = false, push = true } = {}) {
  const split = chatSplitOn();
  if (!split) return false;
  const box = split.querySelector('#beside');
  const seq = ++paneSeq;
  // The step for Back is made at once, so a quick Back undoes this and not the page before.
  if (ownPage() && push && openRef() !== ref) history.pushState({ beside: ref, step: ++besideStep }, '', `${location.pathname}?open=${encodeURIComponent(ref)}`);
  markSelected(ref);
  box.hidden = false;
  split.querySelector('[data-beside-resize]').hidden = false;
  split.classList.add('has-beside');
  document.body.classList.add('has-beside');
  box.classList.add('loading');
  const saved = +localStorage.getItem('besideW');
  if (saved) setBesideWidth(split, saved);
  const d = await timed(`/t/${encodeURIComponent(ref)}/pane`, { headers: { Accept: 'application/json' } }, 30_000).then((r) => (r.ok ? r.json() : null), () => null);
  if (seq !== paneSeq) return true; // another task was opened meanwhile; it wins
  box.classList.remove('loading');
  if (!d) {
    closeBeside();
    return false;
  }
  if (disposeBeside) disposeBeside();
  disposeBeside = null;
  box.dataset.ref = ref;
  if (ownPage()) setPageTitle(d.title);
  box.innerHTML = `<div class="beside-bar"><a class="btn link" href="/t/${esc(encodeURIComponent(ref))}">Open in Tasks</a><button type="button" class="btn link beside-close" data-beside-close aria-label="Close the task beside the chat" title="Close">Close</button></div>${d.html}`;
  const root = box.querySelector('[data-task-root]');
  if (root) disposeBeside = initTask(root);
  markSelected(ref);
  syncTray(); // its notification leaves the tray
  if (notdone) root?.__notDone?.();
  else if (reply) (root?.querySelector('.task-top form.qreply textarea') || root?.querySelector('.composer textarea'))?.focus();
  return true;
}
function closeBeside() {
  const split = document.querySelector('#detail > .chat-split');
  if (!split) return false;
  paneSeq++; // one still loading stays closed
  if (disposeBeside) disposeBeside();
  disposeBeside = null;
  const box = split.querySelector('#beside');
  box.innerHTML = '';
  box.hidden = true;
  delete box.dataset.ref;
  split.querySelector('[data-beside-resize]').hidden = true;
  split.classList.remove('has-beside');
  document.body.classList.remove('has-beside');
  markSelected(null);
  return true;
}
// Closed by its own button or Esc: the steps it added to Back go too.
function shutBeside() {
  if (ownPage() && besideStep) return history.go(-besideStep);
  if (ownPage() && openRef()) history.replaceState({}, '', location.pathname);
  if (ownPage()) setPageTitle(ownTitle);
  closeBeside();
}
const ownTitle = pageTitle();
// Back or forward on such a page: the task the address names, or none.
function ownPop() {
  if (!ownPage()) return false;
  besideStep = history.state?.step || 0;
  const ref = openRef();
  if (ref) openBeside(ref, { push: false });
  else {
    setPageTitle(ownTitle);
    closeBeside();
  }
  return true;
}
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-beside-close]')) shutBeside();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('has-beside') && !e.target.closest?.('textarea, input, dialog')) shutBeside();
});
let besideDrag = null;
document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('[data-beside-resize]');
  if (!h || e.button !== 0) return;
  e.preventDefault();
  const split = h.closest('.chat-split');
  besideDrag = { h, split, right: split.getBoundingClientRect().right, w: 0 };
  h.setPointerCapture(e.pointerId);
  h.classList.add('on');
  document.body.classList.add('resizing');
});
document.addEventListener('pointermove', (e) => {
  if (besideDrag) besideDrag.w = setBesideWidth(besideDrag.split, besideDrag.right - e.clientX);
});
const endBesideDrag = () => {
  if (!besideDrag) return;
  const { h, w } = besideDrag;
  besideDrag = null;
  h.classList.remove('on');
  document.body.classList.remove('resizing');
  if (w) localStorage.setItem('besideW', String(w));
};
document.addEventListener('pointerup', endBesideDrag);
document.addEventListener('pointercancel', endBesideDrag);
document.addEventListener('dblclick', (e) => {
  const h = e.target.closest('[data-beside-resize]');
  if (!h) return;
  localStorage.removeItem('besideW');
  h.closest('.chat-split').style.removeProperty('--beside-w');
});
document.addEventListener('keydown', (e) => {
  const h = e.target.closest?.('[data-beside-resize]');
  if (!h || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  const split = h.closest('.chat-split');
  const box = split.querySelector('#beside');
  const w = setBesideWidth(split, box.getBoundingClientRect().width + (e.key === 'ArrowLeft' ? 20 : -20));
  localStorage.setItem('besideW', String(w));
});

// A long step, or a call's long input or result: the page has it folded empty (or only its start),
// and the whole of it is read when its box is first opened (views.js stepHtml, longPart). A failed
// read says so and is tried again on the next open.
document.addEventListener(
  'toggle',
  (e) => {
    const box = e.target;
    if (!(box instanceof HTMLDetailsElement) || !box.open || !box.dataset.call) return;
    const into = box.querySelector(':scope > [data-keep]');
    if (!into || into.dataset.for === box.dataset.call) return;
    const src = box.dataset.call;
    into.dataset.for = src;
    into.textContent = 'Loading…';
    timed(src, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok || (typeof j.text !== 'string' && typeof j.html !== 'string')) throw new Error(j.error || 'Could not read it just now. Close it and open it again to retry.');
        if (into.dataset.for !== src) return;
        if (typeof j.html === 'string') into.innerHTML = j.html;
        else into.textContent = j.text;
      })
      .catch((err) => {
        if (into.dataset.for !== src) return;
        into.textContent = err.message;
        delete into.dataset.for;
      });
  },
  true,
);

document.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) return copyText(copy);
  const ctxBtn = e.target.closest('[data-ctx-toggle]');
  if (ctxBtn) return toggleContext(ctxBtn.previousElementSibling);
  // The context text itself opens and shuts it too (not on a link inside, not after selecting text).
  const ctxBox = e.target.closest('.decide-card .context');
  if (ctxBox && clickToggles(e.target, ctxBox, getSelection())) return toggleContext(ctxBox);
  const more = e.target.closest('.more-steps');
  if (more) {
    const work = more.closest('.work');
    const all = work.classList.toggle('all');
    more.querySelector('span').textContent = all ? 'Show fewer steps' : `Show all ${more.dataset.more} steps`;
    more.classList.toggle('up', all);
    return;
  }
  const reply = e.target.closest('[data-task-root] a[data-reply]');
  if (reply && (!reply.dataset.task || reply.dataset.task === reply.closest('[data-task-root]').dataset.ref)) {
    e.preventDefault();
    const root = reply.closest('[data-task-root]');
    if (reply.hasAttribute('data-notdone') && root.__notDone) root.__notDone();
    else root.__reply?.();
    return;
  }
  const chat = e.target.closest('.chats-list a.chat-row');
  if (chat && wide() && document.getElementById('detail') && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault();
    if (!(await openChat(chat.pathname))) location.href = chat.href;
    return;
  }
  const link = e.target.closest('a[data-task]');
  if (link && chatSplitOn() && !e.metaKey && !e.ctrlKey && !e.shiftKey && !link.closest('#beside')) {
    e.preventDefault();
    if (!(await openBeside(link.dataset.task, { reply: link.hasAttribute('data-reply'), notdone: link.hasAttribute('data-notdone') }))) location.href = link.href;
    return;
  }
  if (link && wide() && document.getElementById('detail') && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
    e.preventDefault();
    if (!(await openPane(link.dataset.task, { reply: link.hasAttribute('data-reply'), notdone: link.hasAttribute('data-notdone') }))) location.href = link.href;
  }
});

window.addEventListener('popstate', () => {
  // Under a voice call the pages show in the call's frame and Back is the call's to handle (call.js).
  if (document.documentElement.classList.contains('call-framed')) return;
  if (closeOnPop()) return; // Back with a file open closes the file, and only that
  if (searchClosesOnPop()) return; // Back with search open on a phone closes the search
  if (document.querySelector('[data-task-root]')?.__drawerPop?.()) return; // Back with a task's card open folds it (task.js)
  if (ownPop()) return;
  const m = location.pathname.match(/^\/t\/([^/]+)$/);
  if (m && wide()) openPane(decodeURIComponent(m[1]), { push: false });
  else if (/^\/chats\/./.test(location.pathname) && document.querySelector('.chats-list')) openChat(location.pathname, { push: false }).then((ok) => ok || location.reload());
  else location.reload();
});

// A link to a folded card (Connections) opens it.
const openLinked = () => {
  const d = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
  if (!d || !d.matches('details.cx-app') || d.open) return;
  d.open = true;
  d.scrollIntoView({ block: 'start' });
};
window.addEventListener('hashchange', openLinked);
openLinked();

// A form that takes a while (a login tested with the system it's for) says so on its button, and can't be sent twice.
document.addEventListener('submit', (e) => {
  const b = e.submitter;
  if (!b?.dataset.wait || e.defaultPrevented) return;
  const was = b.textContent;
  setTimeout(() => {
    b.textContent = b.dataset.wait;
    b.closest('.cx-page')?.querySelectorAll('button').forEach((x) => (x.disabled = true));
  });
  // Back in the history shows this page again as it was left.
  window.addEventListener('pageshow', (p) => p.persisted && ((b.textContent = was), document.querySelectorAll('.cx-page button').forEach((x) => (x.disabled = false))), { once: true });
});

// A form that changes something hard to undo (a new agent key, removing a person) asks first, in the app's
// own box: the question, what follows from it, and the safe answer under the cursor.
document.addEventListener('submit', (e) => {
  const form = e.target.closest('form[data-confirm]');
  if (!form || form.__sure) return void (form && (form.__sure = false));
  e.preventDefault();
  e.stopImmediatePropagation();
  const by = e.submitter;
  const [, ask, rest] = /^(.*?\?)\s*([\s\S]*)$/.exec(form.dataset.confirm) || [null, form.dataset.confirm, ''];
  const d = document.createElement('dialog');
  d.className = 'hold-dlg';
  d.setAttribute('aria-labelledby', 'sure-h');
  d.innerHTML = `<div class="call-off-in"><h2 id="sure-h">${esc(ask)}</h2>${rest ? `<p>${esc(rest)}</p>` : ''}<div class="hold-acts"><button type="button" class="btn secondary" data-no autofocus>Cancel</button><button type="button" class="btn primary" data-yes>${esc(by?.textContent.trim() || 'Go ahead')}</button></div></div>`;
  d.addEventListener('close', () => {
    d.remove();
    by?.focus();
  });
  d.addEventListener('click', (c) => {
    if (!c.target.closest('[data-no], [data-yes]')) return;
    d.close();
    if (!c.target.closest('[data-yes]')) return;
    form.__sure = true;
    form.requestSubmit(by?.form === form ? by : null);
  });
  document.body.append(d);
  d.showModal();
}, true);

// Why a form in place wasn't saved, under its buttons. The page's own (data-own), so a live update leaves it
// there: while a turn is running one comes every second or so, and the reason was gone before it was read.
const unsaid = (form) => form.querySelector('.warn[data-own]')?.remove();
function sayWhy(form, why) {
  unsaid(form);
  form.insertAdjacentHTML('beforeend', '<p class="warn" role="alert" data-own></p>');
  form.lastElementChild.textContent = why;
  form.lastElementChild.scrollIntoView({ block: 'nearest' });
}
// Opened again later, a form starts without the last reason.
document.addEventListener('toggle', (e) => e.target.matches?.('.rep-edit[open]') && unsaid(e.target), true);

// Why an answer to one of the earlier questions of a set didn't go (every other answer and Approve: answer.js). An
// open task keeps it by its buttons until something is answered (__refused, task.js). From a list it is said in the
// lines at the foot of the screen, until the next press.
let unsayWhy = null;
const notSent = (root, why) => (root?.__refused ? root.__refused(why) : (unsayWhy = say({ text: why, ms: 10_000 }, { bad: true })));
document.addEventListener('submit', () => (unsayWhy?.(), (unsayWhy = null)), true);

// Done: Mark all as read, without leaving the page.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.done-read');
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector('button');
  unsaid(form);
  btn.disabled = true;
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ tags: form.elements.tags.value }) });
    if (!r.ok) throw new Error();
    refreshInbox();
  } catch {
    btn.disabled = false;
    sayWhy(form, 'Not saved. Try again.');
  }
});

// When each question's answer buttons first appeared on this page (by task and question number).
const SETTLE_MS = 900;
const qSeen = new Map();
const qKey = (form) => `${form.dataset.ref}#${form.elements.qs?.value}.${form.elements.q?.value}`;
const shownAt = (form) => qSeen.get(qKey(form)) ?? 0;
const noteQuestions = (at) => document.querySelectorAll('form.answer.q').forEach((f) => qSeen.has(qKey(f)) || qSeen.set(qKey(f), at));
// Questions already there when the page loads count as seen long ago; ones that appear later
// (the next question patched in, or the next task opened in the pane) from that moment.
noteQuestions(0);
new MutationObserver(() => noteQuestions(Date.now())).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['value'] });

// What the owner just did shows in the list at once, without the wait that gathers live changes together.
// From a card in the list the rest of it keeps still; from an open task it moves on beside it.
const actedOn = (root) => (root?.__acted ? root.__acted() : refreshNow());
// Answer buttons, in an open task, on a card in the list and in a chat (answer.js).
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.answer');
  if (!form || form.classList.contains('approve')) return;
  e.preventDefault();
  const b = e.submitter;
  const text = b?.value;
  if (!text) return;
  const root = ownRoot(form);
  const q = form.classList.contains('q');
  // The next question appears where the last one was, its recommended answer under the same
  // finger: a tap on a question that came up a moment ago is the tail of the tap that answered
  // the one before (a double tap), not a choice, so it is ignored.
  if (q && Date.now() - shownAt(form) < SETTLE_MS) return;
  // q: which question this is the answer to, so a tap on a card that had not caught up
  // never answers a later question (the server refuses it and this shows the one now on).
  const which = q ? { q: form.elements.q?.value, qs: form.elements.qs?.value } : { tap: 1, card: form.elements.card?.value };
  if (!q || 'last' in form.dataset) {
    const label = [...b.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim() || text; // without "Recommended"
    const approved = /^Go ahead: /.test(text) || form.querySelector('.primary') === b && form.classList.contains('decide');
    return give(form, {
      label,
      line: approved ? 'Approved' : `Answered “${label}”`,
      waits: 'undo' in document.documentElement.dataset && !('goes' in b.dataset),
      body: (receipt) => ({ text, ...which, receipt, undo: 1 }),
      root,
      after: () => actedOn(root),
    });
  }
  // A question of several: the answer is stored and the next question shows in its place; no chat bubble.
  form.querySelectorAll('button').forEach((x) => (x.disabled = true));
  b.classList.add('chosen');
  form.classList.add('acting');
  form.parentElement?.querySelector(':scope > .warn')?.remove();
  try {
    const r = await fetch(form.action, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text, ...which, undo: 1 }) });
    form.classList.remove('acting');
    if (r.status === 409) {
      const d = await r.json().catch(() => ({}));
      notSent(root, d.error || 'That question was already answered.');
      refreshInbox();
      return;
    }
    if (!r.ok) throw new Error();
    // The answer that starts the assistant waits a few seconds (src/heldyes.js), and its line has the Undo.
    const { said } = await r.json().catch(() => ({}));
    if (said) say(said);
    actedOn(root);
  } catch {
    form.classList.remove('acting');
    form.querySelectorAll('button').forEach((x) => (x.disabled = false));
    b.classList.remove('chosen');
    notSent(root, 'Not sent. Try again.');
  }
});

// A yes to something TechTeamUp does itself (its own page, src/gatedroutes.js): the same few seconds, with Undo.
// The page looks again until it is settled, so it says what became of it, also on another device.
let yesTimer = null;
async function showApproval(html) {
  const now = document.querySelector('.ga')?.closest('.widepage');
  const next = new DOMParser().parseFromString(html, 'text/html').querySelector('.ga')?.closest('.widepage');
  if (now && next) morph(now, next.innerHTML);
  watchApproval();
}
function watchApproval() {
  clearTimeout(yesTimer);
  if (!document.querySelector('.ga [data-held-yes]')) return;
  yesTimer = setTimeout(async () => {
    const r = await timedFresh(location.pathname, { headers: { Accept: 'text/html' }, cache: 'no-store' }, 30_000).catch(() => null);
    if (r?.ok) showApproval(await r.text());
    else watchApproval();
  }, 1000);
}
watchApproval();
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.ga-answer');
  if (!form || e.submitter?.value !== 'yes') return;
  e.preventDefault();
  const body = new URLSearchParams([...new FormData(form), ['answer', 'yes'], ['undo', '1']]);
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  form.querySelector('.warn')?.remove();
  try {
    let r = await fetch(form.action, { method: 'POST', body });
    if (r.headers.get('content-type')?.includes('json')) {
      const { said } = await r.json();
      if (said) say(said);
      r = await timedFresh(form.action, { headers: { Accept: 'text/html' }, cache: 'no-store' }, 30_000);
    }
    await showApproval(await r.text());
  } catch {
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
    form.insertAdjacentHTML('beforeend', '<p class="warn" role="alert">No answer came back. Open this page again to see whether it went.</p>');
  }
});

// Ready for review: Approve makes the task Done, in place (the open task or the inbox card).
// Words on it still unread go first, so it stays open (tasks.js wordsFirst): the line says so.
document.addEventListener('submit', (e) => {
  const form = e.target.closest('form.approve');
  // A project's own form holds Not finished as well, each with its own address: the browser sends it.
  if (!form || !new URL(form.action).pathname.startsWith('/t/')) return;
  e.preventDefault();
  const root = ownRoot(form);
  give(form, { label: 'Approve', line: 'Approved', waits: true, body: () => ({ card: form.elements.card?.value }), root, after: () => actedOn(root) });
});

// Snooze / Unsnooze, in place (the open task or the inbox card).
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.snooze');
  if (!form) return;
  e.preventDefault();
  const root = ownRoot(form);
  unsaid(form);
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  form.classList.add('acting');
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ snooze: e.submitter?.value || 'on' }) });
    form.classList.remove('acting');
    if (!r.ok) throw new Error();
    if (root?.__acted) root.__acted();
    refreshInbox();
  } catch {
    form.classList.remove('acting');
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
    sayWhy(form, 'Not saved. Try again.');
  }
});

// The live browser closed (Browserbase posts this from the frame): say so instead of a dead frame.
window.addEventListener('message', (e) => {
  if (e.data !== 'browserbase-disconnected') return;
  document.querySelectorAll('[data-live-browser]').forEach((box) => {
    const f = box.querySelector('iframe');
    if (f && f.contentWindow !== e.source) return;
    box.querySelector('.lb-frame')?.remove();
    box.querySelector('.lb-gone')?.removeAttribute('hidden');
  });
});

// Stop a standing approval, in place on the task page.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.grant-row');
  if (!form) return;
  e.preventDefault();
  const root = ownRoot(form);
  unsaid(form);
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error();
    form.remove();
    if (root?.__acted) root.__acted();
  } catch {
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
    sayWhy(form, 'Not stopped. Try again.');
  }
});

// A repeating job's buttons and its form, in place on the task page.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.rep-act, form.rep-form');
  if (!form) return;
  e.preventDefault();
  const root = ownRoot(form);
  const f = new FormData(form);
  const body = { ...Object.fromEntries(f), days: f.getAll('days') };
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  unsaid(form);
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Not saved. Try again.');
    form.closest('.rep-edit')?.removeAttribute('open');
    if (root?.__refresh) root.__refresh();
    else if (root?.__acted) root.__acted();
    refreshInbox();
    refreshRoutinePage();
  } catch (err) {
    sayWhy(form, err instanceof TypeError ? 'No connection. Try again.' : err.message);
  } finally {
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
  }
});

// Pause / Delay / Resume, in place on the task page.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.pause');
  if (!form) return;
  e.preventDefault();
  const root = ownRoot(form);
  const body = { pause: e.submitter?.name === 'pause' ? e.submitter.value : form.querySelector('input[name=pause]')?.value || 'on' };
  if (e.submitter?.name === 'until') body.until = e.submitter.value;
  const at = form.querySelector('input[name=at]')?.value;
  if (at) body.at = at;
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  unsaid(form);
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Not saved. Try again.');
    if (root?.__refresh) root.__refresh();
    else if (root?.__acted) root.__acted();
    refreshInbox();
  } catch (err) {
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
    sayWhy(form, err instanceof TypeError ? 'No connection. Try again.' : err.message || 'Not saved. Try again.');
  }
});

// Run slots: a task's priority, Run now, and the limits on Runs and limits, saved in place.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.slotctl');
  if (!form) return;
  e.preventDefault();
  const b = e.submitter;
  if (!b?.name) return;
  const root = ownRoot(form);
  form.querySelectorAll('button').forEach((x) => (x.disabled = true));
  unsaid(form);
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ [b.name]: b.value }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Not saved. Try again.');
    if (root?.__refresh) root.__refresh();
    else if (root?.__acted) root.__acted();
    refreshInbox();
    if (typeof refreshWide === 'function') refreshWide();
  } catch (err) {
    form.querySelectorAll('button').forEach((x) => (x.disabled = false));
    sayWhy(form, err instanceof TypeError ? 'No connection. Try again.' : err.message || 'Not saved. Try again.');
  }
});

// Question mode: Back and Skip move through the questions in place.
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.qnav');
  if (!form) return;
  e.preventDefault();
  const move = e.submitter?.value;
  if (!move) return;
  const root = ownRoot(form);
  form.querySelectorAll('button').forEach((b) => (b.disabled = true));
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ move, q: form.elements.q?.value, qs: form.elements.qs?.value }) });
    if (!r.ok) throw new Error();
    if (root?.__refresh) root.__refresh();
    else refreshInbox();
  } catch {
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
  }
});

// Live updates everywhere: one stream says "something changed"; the page then
// refreshes its list column and the counts. Quietly reconnects if the stream drops.
let liveTimer = null;
let liveBusy = false;
// The task the quick chat last turned into, and when (its row lights up for ARRIVAL_MS).
let arrival = null;
const ARRIVAL_MS = 1800;
// The list keeps still under somebody reading it (steady.js) and is drawn whole when they aren't: as the page is
// opened or come back to, after something they did to the list themselves, and when nobody can be reading it: another
// window is in use and nothing here was touched for AWAY_MS, or nothing at all for IDLE_MS.
const AWAY_MS = 60_000;
const IDLE_MS = 10 * 60_000;
const FREE_MS = 1000;
let touchedAt = Date.now(); // the last touch, key, scroll or move of the mouse
let scrolledAt = 0;
let fingerDown = false;
let freeUntil = performance.now() < 5000 ? Date.now() + FREE_MS : 0;
const freeList = (ms = FREE_MS) => (freeUntil = Date.now() + ms);
for (const type of ['pointermove', 'pointerdown', 'touchstart', 'wheel', 'keydown', 'scroll']) document.addEventListener(type, () => {
  touchedAt = Date.now();
  if (type === 'scroll') scrolledAt = touchedAt;
}, { capture: true, passive: true });
document.addEventListener('pointerdown', () => (fingerDown = true), { capture: true, passive: true });
for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, () => setTimeout(() => (fingerDown = false), 60), { capture: true, passive: true });
// Nothing is redrawn between a finger going down and its tap, or while the list is moving under it.
async function stillHand() {
  for (let i = 0; i < 30 && (fingerDown || Date.now() - scrolledAt < 150); i++) await new Promise((ok) => setTimeout(ok, 100));
}
const drawWhole = (holder = document.querySelector('[data-live-list]')) => holder?.__behind && holder.__html && (steady(holder, holder.__html, { free: true }), tickProgress());
setInterval(() => {
  if (Date.now() - touchedAt < (document.hasFocus() ? IDLE_MS : AWAY_MS)) return;
  drawWhole();
  touchedAt = Date.now(); // and then not again until as long has gone by
}, 15_000);
async function refreshLive() {
  const holder = document.querySelector('[data-live-list]');
  if (liveBusy || document.hidden) return;
  liveBusy = true;
  try {
    // The version this page has: the server sends the list only when it changed.
    const have = holder?.__v ? `&v=${encodeURIComponent(holder.__v)}` : '';
    // Never one asked before the owner's latest tap finished (it would bring that card back).
    // A workspace's Tasks keep no tab of their own in the cookie, so the one on screen is named.
    const tab = placed() ? holder?.querySelector('[data-tab][aria-selected="true"]')?.dataset.tab : '';
    const at = location.pathname;
    const r = await timedFresh(`/live-list?path=${encodeURIComponent(at + tagsQuery())}${tab ? `&tab=${tab}` : ''}${have}`);
    if (!r.ok) return;
    const d = await r.json();
    // Another chat was opened meanwhile: this list still marks the last one.
    if (at !== location.pathname && at.startsWith('/chats')) return void refreshInbox();
    for (const el of document.querySelectorAll('[data-count]')) {
      const n = el.dataset.count === 'total' ? d.counts.total : d.counts.byTag[el.dataset.count] || 0;
      el.textContent = n;
      el.hidden = !n;
    }
    setTabFigures({ n: d.counts.total });
    // Patched in place, so the list keeps its scroll, focus, open sections and search text.
    if (holder && d.list != null && d.list !== holder.__html) {
      await stillHand();
      // Something was answered meanwhile: this list is from before it.
      if (!current(r)) return void refreshInbox();
      holder.__html = d.list;
      holder.__v = d.v || null;
      steady(holder, d.list, { free: Date.now() < freeUntil });
      endHeld(holder, d.list);
      // An urgent request that came with it shows in the same step. Left to the next tick it sat above the screen for up
      // to a second, and then moved everything under a finger already on its way down.
      showArrived();
      tickProgress();
      // A tab chosen while this refresh was on its way wins over the tab it was rendered for.
      if (chosenTab) showTab(chosenTab);
      if (wide()) markSelected(openRef());
      // A task just arrived from the quick chat keeps its highlight through a list refresh.
      const since = arrival ? Date.now() - arrival.at : Infinity;
      const lit = since < ARRIVAL_MS && holder.querySelector(`a[data-task="${CSS.escape(arrival.ref)}"]`);
      if (lit) {
        lit.classList.add('arrived');
        lit.style.animationDelay = `-${since}ms`;
      }
    }
  } catch {
    // The server is out of reach (a restart, no signal): the next change or reconnect refreshes again.
  } finally {
    liveBusy = false;
  }
}
// At most one refresh per 800ms, however busy the assistant is.
const refreshInbox = () => {
  if (liveTimer) return;
  liveTimer = setTimeout(() => {
    liveTimer = null;
    refreshLive();
  }, 800);
};
document.addEventListener('task-changed', refreshInbox);
// The owner just answered or acted in the open task: the list follows now, without the wait that
// gathers live changes together.
function refreshNow() {
  clearTimeout(liveTimer);
  liveTimer = null;
  refreshLive();
}
document.addEventListener('task-acted', () => {
  freeList(4000);
  refreshNow();
});

// A task's usage figure opens its breakdown just under it (public/float.js places it); a tap
// anywhere else closes it.
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('[data-usage-pop][open]')) if (!d.contains(e.target)) d.open = false;
});

// Snooze, Run now, a move in the line, the menu: what somebody does to the list themselves shows in full.
document.addEventListener('submit', (e) => e.target.closest?.('[data-live-list]') && !e.target.matches('form.answer') && freeList(4000), true);

// Inbox tabs, one per status: switch instantly and remember the choice in a cookie, so the
// next visit and every live refresh render the same tab. Left/Right move between tabs.
let chosenTab = null;
// A workspace's Tasks open on its own first list with something in it, so a tab picked there is not the
// one the whole list is left on.
const placed = () => !!document.querySelector('.col-list .place-head');
function showTab(name, focus = false) {
  const was = document.querySelector('[data-live-list] [data-tab][aria-selected="true"]')?.dataset.tab;
  chosenTab = name;
  const tabs = [...document.querySelectorAll('[data-live-list] [data-tab]')];
  if (!tabs.some((t) => t.dataset.tab === name)) return;
  // The address names the tab on screen, so Back and a reload return to it, not to the one first opened.
  const u = new URL(location.href);
  if (u.pathname === '/' && was !== name && (u.searchParams.has('tab') || placed())) {
    u.searchParams.set('tab', name);
    history.replaceState(history.state, '', u.pathname + u.search);
  }
  for (const t of tabs) {
    const on = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(on));
    if (on) t.removeAttribute('tabindex');
    else t.setAttribute('tabindex', '-1');
    if (on && focus) t.focus();
  }
  document.querySelectorAll('[data-live-list] [data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== name));
  // Another list starts at its top, under the tabs, drawn as it now is.
  if (was !== name) {
    drawWhole();
    const col = document.querySelector('.col-list');
    if (col && col.scrollHeight > col.clientHeight) col.scrollTop = 0;
    const row = document.querySelector('[data-live-list] .tabs-fit');
    if (!wide() && row && row.getBoundingClientRect().top < 0) row.scrollIntoView({ block: 'start' });
  }
  if (!placed()) document.cookie = `inbox_tab${location.port ? `_${location.port}` : ''}=${name}; Path=/; Max-Age=31536000; SameSite=Lax`;
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-live-list] [data-tab]');
  if (!t || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  showTab(t.dataset.tab);
  // Upcoming shows times to come: brought up to date as it opens.
  if (t.dataset.tab === 'upcoming') refreshInbox();
});
// While Upcoming or Runs and limits is open, keep it current: "Next · in 12 min", what is running, what it used.
setInterval(() => {
  const p = document.querySelector('[data-live-list] [data-panel="upcoming"]:not([hidden]), [data-live-list][data-runs]');
  if (p) refreshLive();
}, 30000);
document.addEventListener('keydown', (e) => {
  const t = e.target.closest?.('[data-live-list] [data-tab]');
  if (!t || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...t.parentElement.querySelectorAll('[data-tab]')];
  const i = tabs.indexOf(t);
  const j = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  e.preventDefault();
  showTab(tabs[j].dataset.tab, true);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  // Back on screen: the list as it now is, at once, not a second into reading the old one.
  freeList();
  refreshLive();
  refreshUrgent();
});
// Back (or Forward) to a page: the browser draws it as it was when it was left, so a card answered since was
// up again with its buttons on. The list and the urgent requests are asked for at once, not at the next change.
addEventListener('pageshow', (e) => {
  if (!e.persisted && performance.getEntriesByType('navigation')[0]?.type !== 'back_forward') return;
  freeList();
  refreshLive();
  refreshUrgent();
  refreshRoutinePage();
});

const events = liveStream('/events');
let greeted = false;
events.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  if (msg.type === 'hello') {
    // Connected again: what changed while it was down was never sent, and the refresh asked for on
    // opening the app may have been lost with the old connection.
    if (greeted) { refreshInbox(); refreshUrgent(); refreshRoutinePage(); }
    greeted = true;
    return;
  }
  if (msg.type === 'urgent') refreshUrgent();
  if (msg.type === 'hold') refreshHold();
  if (msg.type === 'later') return void document.dispatchEvent(new Event('later-changed'));
  refreshInbox();
  if (msg.type === 'routine' || msg.type === 'task' || msg.type === 'processes') refreshRoutinePage();
};

// Routine pages (Routines, one routine, one of its runs) have no list column: when a
// scheduled job or task changes they load themselves again and swap the page body,
// keeping the scroll position and any steps the owner has open.
const routinePage = () => /^\/(routines|processes(\/[^/]+(\/on\/[^/]+)?)?|run\/[^/]+|runs\/[2-9a-hjkmnp-tv-z]{6}\/[^/]+)$/.test(location.pathname) && !/\/chat$/.test(location.pathname);

// Routines page status tabs: switch at once with no fetch; the address keeps the choice
// (the tab's own link, tags included) so a reload or live refresh shows the same tab. All is the
// default for a fresh visit.
let chosenRoutineTab = null;
function showRoutineTab(name, focus = false) {
  const tabs = [...document.querySelectorAll('[data-rtabs] [data-rtab]')];
  const tab = tabs.find((t) => t.dataset.rtab === name);
  if (!tab) return;
  chosenRoutineTab = name;
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    if (on) t.removeAttribute('tabindex');
    else t.setAttribute('tabindex', '-1');
    if (on && focus) t.focus();
  }
  document.querySelectorAll('[data-rpanel]').forEach((p) => (p.hidden = p.dataset.rpanel !== name));
  const href = tab.getAttribute('href');
  if (location.pathname + location.search !== href) history.replaceState(history.state, '', href);
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-rtabs] [data-rtab]');
  if (!t || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  showRoutineTab(t.dataset.rtab);
});
document.addEventListener('keydown', (e) => {
  const t = e.target.closest?.('[data-rtabs] [data-rtab]');
  if (!t || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  const tabs = [...t.parentElement.querySelectorAll('[data-rtab]')];
  const i = tabs.indexOf(t);
  const j = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  e.preventDefault();
  showRoutineTab(tabs[j].dataset.rtab, true);
});
let wideTimer = null;
let wideBusy = false;
async function refreshWide() {
  const main = document.querySelector('main.col-wide');
  if (!main || !routinePage() || wideBusy || document.hidden) return;
  wideBusy = true;
  try {
    const r = await timedFresh(location.pathname + location.search, { headers: { Accept: 'text/html' }, cache: 'no-store' }, 30_000);
    if (!r.ok) return;
    const fresh = new DOMParser().parseFromString(await r.text(), 'text/html').querySelector('main.col-wide');
    if (!fresh) return;
    morph(main, fresh.innerHTML);
    tickProgress();
    if (chosenRoutineTab) showRoutineTab(chosenRoutineTab);
  } catch {
    // The server is out of reach (a restart, no signal): the next change refreshes again.
  } finally {
    wideBusy = false;
  }
}
function refreshRoutinePage() {
  if (wideTimer || !routinePage()) return;
  wideTimer = setTimeout(() => {
    wideTimer = null;
    refreshWide();
  }, 800);
}
document.addEventListener('visibilitychange', () => !document.hidden && refreshRoutinePage());
// The "Now:" line moves with the assistant's steps; keep it current while anything is live.
setInterval(() => document.querySelector('[data-live-list] .is-live') && refreshLive(), 15000);

// Theme: dark unless Light or Match my device is picked in My settings > Appearance,
// remembered on this device (the page applies it before first paint, views.js themeBoot).
const lightDevice = matchMedia('(prefers-color-scheme: light)');
function applyTheme(saved) {
  const t = saved === 'light' || saved === 'system' ? saved : 'dark';
  if (t === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  document.querySelectorAll('input[data-theme-set]').forEach((r) => (r.checked = r.value === t));
  // The phone's own bar round the page.
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t === 'light' || (t === 'system' && lightDevice.matches) ? '#ffffff' : '#0e0f10');
}
applyTheme(localStorage.getItem('theme'));
lightDevice.addEventListener('change', () => applyTheme(localStorage.getItem('theme')));
document.addEventListener('change', (e) => {
  const r = e.target.closest?.('input[data-theme-set]');
  if (!r || !r.checked) return;
  localStorage.setItem('theme', r.value);
  applyTheme(r.value);
});
document.addEventListener('click', (e) => {
  document.querySelectorAll('details.account-menu[open], details.area-menu[open]').forEach((d) => !d.contains(e.target) && (d.open = false));
});

// Phones: the keyboard coming up makes the page shorter, and the task's header (which scrolls in what
// is left) can then hold a box being typed in (the live browser's type box) out of sight. Bring it back
// into the header's view; the message box under the conversation is outside the header and left alone.
// The box's own form comes with it when it fits (the live browser's line under its box says which field
// the text goes into), else the box alone.
addEventListener('resize', () => {
  const a = document.activeElement;
  const top = a?.matches?.('input, textarea') && a.closest('.task-top');
  if (!top) return;
  const form = a.closest('form');
  (form && top.contains(form) && form.offsetHeight <= top.clientHeight ? form : a).scrollIntoView({ block: 'nearest' });
});

// Desktop: the sidebar folds to a slim strip (logo, Inbox, Routines, account) and back,
// remembered on this device; the page sets it before first paint (views.js themeBoot).
function applySide() {
  const hidden = document.documentElement.dataset.side === 'hidden';
  const label = hidden ? 'Show the sidebar' : 'Hide the sidebar';
  document.querySelectorAll('[data-side-toggle]').forEach((b) => {
    b.setAttribute('aria-label', label);
    b.title = label;
    b.setAttribute('aria-expanded', String(!hidden));
  });
}
applySide();

// Desktop: drag the edge between the sidebar and the list, or between the list and the task, to
// resize them (double-click resets; arrow keys work too). Limits keep each column usable: sidebar
// 200-360px, list from 320px up to whatever leaves the task at least 480px. Remembered per device;
// the page applies the saved widths before first paint (views.js themeBoot).
// Each edge's width on the page and where it is remembered: the sidebar, a task list, and a workspace's or
// project's own page (which wants more room than a list, so it keeps its own).
const WIDTHS = { side: ['--side-w', 'sideW'], list: ['--list-w', 'listW'], place: ['--place-w', 'placeW'] };
const SIDE = [200, 360];
const LIST_MIN = 320;
const MAIN_MIN = 480;
const sideNow = () => (document.documentElement.dataset.side === 'hidden' ? 64 : document.querySelector('.side')?.getBoundingClientRect().width || 248);
const clampSide = (w) => Math.round(Math.min(SIDE[1], Math.max(SIDE[0], w)));
const clampList = (w) => Math.round(Math.max(LIST_MIN, Math.min(w, innerWidth - sideNow() - MAIN_MIN)));
function setWidth(kind, w) {
  const v = kind === 'side' ? clampSide(w) : clampList(w);
  document.documentElement.style.setProperty(WIDTHS[kind][0], `${v}px`);
  return v;
}
function placeHandles() {
  if (!wide()) return;
  for (const h of document.querySelectorAll('.col-resize')) {
    const col = document.querySelector(h.dataset.resize === 'side' ? '.side' : '.col-list');
    if (col) h.style.left = `${col.getBoundingClientRect().right}px`; // shown once it has its place (app.css)
  }
}
// The saved widths again after the window changes size (the list never squeezes the task under its minimum).
function reapplyWidths() {
  if (!wide()) return;
  const sw = +localStorage.getItem('sideW');
  if (sw) setWidth('side', sw);
  for (const kind of ['list', 'place']) {
    const w = +localStorage.getItem(WIDTHS[kind][1]);
    if (w) setWidth(kind, w);
  }
  placeHandles();
}
let dragging = null;
document.addEventListener('pointerdown', (e) => {
  const h = e.target.closest('.col-resize');
  if (!h || e.button !== 0) return;
  e.preventDefault();
  const col = document.querySelector(h.dataset.resize === 'side' ? '.side' : '.col-list');
  dragging = { h, kind: h.dataset.resize, left: col.getBoundingClientRect().left, w: 0 };
  h.setPointerCapture(e.pointerId);
  h.classList.add('on');
  document.body.classList.add('resizing');
});
document.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  dragging.w = setWidth(dragging.kind, e.clientX - dragging.left);
  placeHandles();
});
const endDrag = () => {
  if (!dragging) return;
  const { h, kind, w } = dragging;
  dragging = null;
  h.classList.remove('on');
  document.body.classList.remove('resizing');
  if (w) localStorage.setItem(WIDTHS[kind][1], String(w));
  window.dispatchEvent(new Event('resize'));
};
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);
document.addEventListener('dblclick', (e) => {
  const h = e.target.closest('.col-resize');
  if (!h) return;
  const kind = h.dataset.resize;
  localStorage.removeItem(WIDTHS[kind][1]);
  document.documentElement.style.removeProperty(WIDTHS[kind][0]);
  placeHandles();
  window.dispatchEvent(new Event('resize'));
});
document.addEventListener('keydown', (e) => {
  const h = e.target.closest?.('.col-resize');
  if (!h || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
  e.preventDefault();
  const kind = h.dataset.resize;
  const col = document.querySelector(kind === 'side' ? '.side' : '.col-list');
  const w = setWidth(kind, col.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 20 : -20));
  localStorage.setItem(WIDTHS[kind][1], String(w));
  placeHandles();
});
window.addEventListener('resize', () => !dragging && reapplyWidths());
new ResizeObserver(() => placeHandles()).observe(document.body);
reapplyWidths();
document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-side-toggle]')) return;
  const root = document.documentElement;
  if (root.dataset.side === 'hidden') delete root.dataset.side;
  else root.dataset.side = 'hidden';
  try {
    localStorage.setItem('side', root.dataset.side === 'hidden' ? 'hidden' : 'shown');
  } catch {
    // private mode: it still toggles for this page
  }
  applySide();
  window.dispatchEvent(new Event('resize')); // boxes sized to the column (decision cards) fit again; the handles move
});

// Desktop keyboard: Esc closes the pane, Up/Down move through the list, Enter opens.
// ("/" and Ctrl/Cmd-K open search: public/search.js.)
document.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input, textarea, [contenteditable]');
  if (e.key === 'Escape') {
    // It closes what is open over the task first (a menu, Send later), never the task with it.
    if (document.querySelector(':popover-open, dialog[open], :is(details.account-menu, details.area-menu, details.later)[open]')) return;
    if (!typing && wide() && document.querySelector('#detail [data-task-root]')) {
      if (disposeTask) disposeTask();
      disposeTask = null;
      document.getElementById('detail').innerHTML = document.querySelector('template#empty-pane')?.innerHTML || '';
      history.pushState({}, '', `/${tagsQuery()}`);
      document.body.classList.remove('p-task');
      document.body.classList.add('p-home');
      markSelected(null);
      refreshInbox();
    }
    return;
  }
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !typing) {
    const items = [...document.querySelectorAll('.col-list [data-live-list] a[data-task]:not([data-reply])')].filter((a) => a.offsetParent);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? items[Math.min(items.length - 1, i + 1)] : items[Math.max(0, i - 1)];
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
  }
});

navigator.serviceWorker?.addEventListener('message', (e) => e.data?.type === 'push' && refreshInbox());
navigator.serviceWorker?.addEventListener('message', (e) => e.data?.type === 'push' && refreshUrgent());

// Urgent requests: a code to type or a prompt to confirm, on top of the inbox and, where the
// inbox column isn't on screen (a task on a phone, the wide pages), in a dock over the page. Each counts
// down on the page's own clock; answering takes it off at once everywhere.
let urgentBusy = false;
// The dock takes its own room at the top instead of floating over the page: on a phone it
// sat over the Needs you card, hiding its question and the top of its Send button. While a request
// is docked the page starts below it (the tap guard covers the moment everything moves down).
{
  const dock = document.querySelector('[data-urgent-dock]');
  const fit = () => {
    const shown = !!dock && getComputedStyle(dock).display !== 'none' && !!dock.querySelector('.ucard');
    const h = shown ? Math.ceil(dock.getBoundingClientRect().bottom) : 0;
    document.documentElement.classList.toggle('has-udock', h > 0);
    document.documentElement.style.setProperty('--udock', `${h}px`);
  };
  if (dock) {
    new ResizeObserver(fit).observe(dock);
    new MutationObserver(fit).observe(dock, { childList: true, subtree: true });
    addEventListener('resize', fit);
    fit();
  }
}
async function refreshUrgent() {
  const dock = document.querySelector('[data-urgent-dock]');
  if (!dock || urgentBusy) return;
  urgentBusy = true;
  try {
    const r = await timedFresh('/urgent');
    if (r.ok) {
      const html = await r.text();
      if (html !== dock.__html) {
        dock.__html = html;
        morph(dock, html);
        endHeld(dock, html);
        tickUrgent();
      }
    }
  } catch {
    // out of reach: the next change or reconnect asks again
  } finally {
    urgentBusy = false;
  }
}
function urgentLeft(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
// A request that arrives while a page is open comes into view (the live refresh keeps the rows on
// screen where they were, which left a card added above them off the top of the screen).
const urgentSeen = new Set([...document.querySelectorAll('.ucard[data-urgent]')].map((c) => c.dataset.urgent));
function showArrived() {
  let first = null;
  for (const c of document.querySelectorAll('.ucard[data-urgent]')) {
    if (urgentSeen.has(c.dataset.urgent) || !c.offsetParent) continue;
    urgentSeen.add(c.dataset.urgent);
    first = first || c;
  }
  if (!first) return;
  const b = first.getBoundingClientRect();
  const head = document.querySelector('.top');
  const top = head?.offsetParent ? head.getBoundingClientRect().bottom : 0;
  if (b.top < top || b.bottom > window.innerHeight) {
    // Everything on screen moves under the finger: no decision button takes a tap for a moment.
    jolt();
    first.scrollIntoView({ block: 'start' });
  }
}
// A request whose box is being typed in stays until they leave it, with what they typed, though its time
// runs out or it is dealt with elsewhere: switching the box off or taking it away closed a phone's
// keyboard mid-code with nothing said. The card says it is over, and goes when they leave the box.
const inCard = (c) => c.contains(document.activeElement) && document.activeElement.matches('input');
function endCard(card, why) {
  card.classList.add('gone');
  const using = inCard(card);
  card.querySelectorAll('button, input').forEach((x) => (x.disabled = !(using && x === document.activeElement)));
  const err = using && card.querySelector('.u-err');
  if (!err) return;
  err.textContent = why;
  err.hidden = false;
}
// After a refresh: the held cards the server no longer lists.
function endHeld(holder, html) {
  for (const c of holder.querySelectorAll('.ucard[data-hold]:not(.gone)')) if (!html.includes(`data-urgent="${c.dataset.urgent}"`)) endCard(c, "This isn't needed any more, so it can't be sent.");
}
document.addEventListener('focusin', (e) => e.target.matches?.('.ucard input') && (e.target.closest('.ucard').dataset.hold = ''));
document.addEventListener('focusout', (e) => {
  const card = e.target.closest?.('.ucard[data-hold]');
  if (!card) return;
  setTimeout(() => {
    // Leaving the app keeps the box the page's own active one: it is still theirs when they are back.
    if (inCard(card)) return;
    delete card.dataset.hold;
    if (!card.classList.contains('gone')) return;
    const list = card.closest('section.urgent');
    card.remove();
    if (list && !list.childElementCount) list.remove();
  }, 0);
});
function tickUrgent() {
  showArrived();
  const at = Date.now();
  for (const card of document.querySelectorAll('.ucard[data-expires]')) {
    const left = Number(card.dataset.expires) - at;
    const t = card.querySelector('.u-left time');
    if (t) t.textContent = urgentLeft(left);
    card.classList.toggle('low', left < 60_000);
    if (left <= 0 && !card.classList.contains('gone')) {
      endCard(card, "Time ran out before this was sent. If it's still needed, a new request will show here.");
      setTimeout(() => {
        refreshInbox();
        refreshUrgent();
      }, 1500);
    }
  }
}
setInterval(tickUrgent, 1000);
// Progress bars and finish times move on between refreshes (progress.js).
setInterval(() => !document.hidden && tickProgress(), 30_000);
tickUrgent();
// Straight after an answer, what happens now: the armed action ("On it: ringing you now"),
// or who it went to. A few seconds at the top of the screen, over whatever re-renders under it.
let urgentAckTimer = null;
function urgentAck(d) {
  if (!d || d.status !== 'answered') return;
  topLine(d.doing ? `On it: ${d.doing}` : d.answer === "Can't now" ? 'Noted: not now' : `Sent to ${d.from || 'the assistant'}`);
}
function topLine(text) {
  let el = document.querySelector('.u-toast');
  if (!el) {
    el = document.createElement('p');
    el.className = 'u-toast';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(urgentAckTimer);
  urgentAckTimer = setTimeout(() => (el.hidden = true), 4000);
}
document.addEventListener('submit', async (e) => {
  const form = e.target.closest('form.u-answer');
  if (!form) return;
  e.preventDefault();
  const id = form.dataset.urgent;
  const input = form.querySelector('input[name="answer"]');
  const answer = e.submitter?.name === 'answer' && e.submitter.value ? e.submitter.value : input?.value || '';
  const err = form.querySelector('.u-err');
  if (!answer.trim()) return input?.focus();
  form.querySelectorAll('button, input').forEach((x) => (x.disabled = true));
  form.classList.add('acting');
  try {
    const r = await fetch(form.action, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ answer }) });
    form.classList.remove('acting');
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Not sent. Try again.');
    urgentAck(d);
    document.querySelectorAll(`.ucard[data-urgent="${CSS.escape(id)}"]`).forEach((c) => c.remove());
    document.querySelectorAll('section.urgent').forEach((s) => s.childElementCount || s.remove());
    refreshInbox();
    refreshUrgent();
  } catch (x) {
    form.classList.remove('acting');
    form.querySelectorAll('button, input').forEach((b) => (b.disabled = false));
    if (err) {
      err.textContent = x.message || 'Not sent. Try again.';
      err.hidden = false;
    }
  }
});
// Opened from its notification (/?u=<id>): straight to its box.
{
  const u = new URLSearchParams(location.search).get('u');
  if (u) {
    const card = [...document.querySelectorAll(`.ucard[data-urgent="${CSS.escape(u)}"]`)].find((c) => c.offsetParent);
    card?.scrollIntoView({ block: 'center' });
    card?.querySelector('input')?.focus();
    history.replaceState(null, '', location.pathname + location.search.replace(/([?&])u=\d+&?/, '$1').replace(/[?&]$/, ''));
  }
}

// Installed app: service worker (instant open, offline inbox, notifications).
const swReady = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).catch(() => null) : Promise.resolve(null);
// Another person signed in on this device: the pages and the share page's task list kept for opening offline were the
// last one's.
swReady.then((reg) => {
  if (!reg?.active || ME === 'nobody' || localStorage.getItem('pages:me') === ME) return;
  localStorage.removeItem('share:tasks');
  reg.active.postMessage({ type: 'new-person' });
  localStorage.setItem('pages:me', ME);
}).catch(() => {});
// Shares sent while offline go as soon as the app is open and online again.
const flushShares = () => swReady.then((reg) => reg?.active?.postMessage({ type: 'share-flush' })).catch(() => {});
flushShares();
window.addEventListener('online', flushShares);
document.addEventListener('visibilitychange', () => document.hidden || flushShares());
// One the server refused is still on this device: say so, and open it to pick again.
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type !== 'share-refused' || location.pathname === '/share' || (e.data.me && e.data.me !== ME)) return;
  say({ text: 'What you shared wasn’t sent. Tap to choose where it goes.', name: e.data.what, href: `/share?k=${encodeURIComponent(e.data.id)}`, ms: 20_000 }, { bad: true });
});

// Notifications left in this device's tray for things that no longer need the owner (handled here,
// on another device, or by the assistant) go whenever the app is on screen, and so does the one
// for the task being looked at. The service worker then tells the app what the tray still shows.
let traySyncing = false;
async function syncTray() {
  const reg = await swReady;
  if (!reg?.getNotifications || document.hidden || traySyncing) return;
  traySyncing = true;
  try {
    const { tags } = (await untilAnswered('/push/open', { cache: 'no-store' })) || {};
    if (!Array.isArray(tags)) return;
    const here = (location.pathname.match(/^\/t\/([^/]+)$/) || [])[1];
    const open = new Set(tags);
    for (const n of await reg.getNotifications()) if (n.tag === 'user_visible_auto_notification' || n.tag === here || !open.has(n.tag)) n.close();
    (navigator.serviceWorker.controller || reg.active)?.postMessage({ type: 'sync', open: tags, here: here || null });
  } catch {
    // the tray can't be read: the next time the app is on screen
  } finally {
    traySyncing = false;
  }
}
syncTray();
document.addEventListener('visibilitychange', syncTray);
window.addEventListener('pageshow', syncTray);
navigator.serviceWorker?.addEventListener('message', (e) => e.data?.type === 'push' && setTimeout(syncTray, 1500));

// One "Turn on notifications" button until notifications are on, then it's gone. The one over the task
// list can be closed for good on this device (kept in this browser, as notifications are per device);
// My settings always has it, and says so when the browser blocks them (nothing here can ask again then).
// Turning them on forgets the close, so a device that later loses them is asked again.
const PUSH_CLOSED = 'pushAskClosed';
const pushClosed = (on) => {
  try {
    if (on === undefined) return localStorage.getItem(PUSH_CLOSED) === '1';
    if (on) localStorage.setItem(PUSH_CLOSED, '1');
    else localStorage.removeItem(PUSH_CLOSED);
  } catch {
    // storage unavailable: closed until the next page
  }
  return !!on;
};
// Getting started: a starter goes into the Ask box to be finished and sent by the person.
document.addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-ask-fill]');
  const box = b && document.querySelector('form.ask textarea');
  if (!box) return;
  box.value = b.dataset.askFill;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.focus();
  const at = box.value.indexOf('...');
  if (at >= 0) box.setSelectionRange(at, at + 3);
});
document.querySelector('.push-close')?.addEventListener('click', (e) => {
  pushClosed(true);
  pushAsked(false);
  e.currentTarget.closest('.push-cta').hidden = true;
  topLine('You can turn them on later in My settings');
});
// Whether this device is asked to turn them on, kept for the next page: the button is then there as the page is
// drawn (views.js), where coming in a second later it pushed the whole list down.
const pushAsked = (on) => {
  try {
    if (on) localStorage.setItem('push:ask', '1');
    else localStorage.removeItem('push:ask');
  } catch {
    // private mode: it comes in when it is known
  }
};
(async () => {
  const cta = document.querySelector('.push-cta');
  const reg = await swReady;
  if (!cta || !reg || !('PushManager' in window)) return;
  const blocked = () => {
    if (Notification.permission !== 'denied') return false;
    pushAsked(false);
    cta.hidden = true;
    const note = document.querySelector('.push-blocked');
    if (note) note.hidden = false;
    return true;
  };
  if (blocked()) return;
  const { key } = (await untilAnswered('/push/key')) || {};
  if (!key) return;
  const subscribed = await reg.pushManager.getSubscription();
  if (subscribed && Notification.permission === 'granted') {
    pushAsked(false);
    pushClosed(false);
    // Keep the server's copy current (it may have been removed after expiring).
    fetch('/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(subscribed) }).catch(() => {}); // next visit tries again
    return;
  }
  if (cta.querySelector('.push-close') && pushClosed()) return pushAsked(false);
  pushAsked(true);
  cta.hidden = false;
  cta.querySelector('button').addEventListener('click', async () => {
    try {
      // The browser's question closed without an answer: the button stays, to ask again.
      if ((await Notification.requestPermission()) !== 'granted') return void blocked();
      const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (key.length % 4)) % 4)), (c) => c.charCodeAt(0));
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
      const r = await fetch('/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) });
      if (r.ok) {
        cta.hidden = true;
        pushAsked(false);
        pushClosed(false);
      }
    } catch {
      cta.querySelector('button').textContent = 'Could not turn on notifications';
    }
  });
})();

window.addEventListener('online', refreshInbox);

// Messages sent on a task that isn't open now and never got through (no signal): they go as soon as there
// is a connection, from whichever page is up (unsent.js), with a line saying so.
async function flushUnsent() {
  if (!navigator.onLine) return;
  const open = [...document.querySelectorAll('[data-task-root]')];
  for (const root of open) root.__resend?.();
  const went = await sendUnsent(open.map((x) => x.dataset.ref));
  if (!went.length) return;
  const words = (went.at(-1).text || 'your files').replace(/\s+/g, ' ');
  topLine(went.length > 1 ? `Sent ${went.length} messages that were waiting` : `Sent: ${words.length > 60 ? `${words.slice(0, 60)}…` : words}`);
  refreshInbox();
}
if (draftsLetGo()) say({ text: 'A half-typed message from before the last update isn’t shown here, as we can’t tell who typed it.', ms: 20_000 });
window.addEventListener('online', flushUnsent);
setInterval(flushUnsent, 30_000);
flushUnsent();

// Ask the assistant anything. Each message gets its own card and its own state, so several
// can be on the go at once and none replaces another. The task is made the moment it is sent: the box
// is clear for the next one, and the card links to the task for anyone who wants to go there. Where it
// belongs is worked out in the background, and the card follows it.
const ask = document.querySelector('form.ask');
if (ask) {
  const out = document.querySelector('.ask-out');
  const KEEP = mineKey('asks'); // each person's own (mine.js)
  const cards = [];
  const DOTS = '<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>';
  const OK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Words the server has not confirmed (sending, or it could not be reached) are kept until it has
  // them; a task still being filed is kept so its link can follow it.
  const remember = () => {
    try {
      const keep = cards.filter((c) => c.id && !c.laterId && (c.state === 'sending' || c.state === 'failed' || (c.state === 'task' && c.sorting)));
      localStorage.setItem(KEEP, JSON.stringify(keep.map(({ id, text, label, started, state, error, fileIds, files, team, own, ref, title }) => ({ id, text, label, started, state, error, fileIds, files, team, own, ref, title }))));
    } catch {
      // storage unavailable
    }
  };
  const fileLabel = (files) => (files.length ? (files.length === 1 ? (files[0].voice != null || /^voice-note-/.test(files[0].name) ? 'Voice note' : files[0].name) : `${files.length} files`) : '');

  function render(c) {
    const q = c.text || c.label ? `<div class="q">${esc(c.text)}${c.label ? `<span class="q-files">${c.text ? ' · ' : ''}${esc(c.label)}</span>` : ''}</div>` : '';
    const close = '<button type="button" class="ask-close" aria-label="Close">×</button>';
    const line = {
      sending: `<div class="a status">${DOTS}<span>Sending…</span></div>`,
      // The task exists from the moment it was sent; while it is being filed it can still be taken back.
      task: `<div class="a status filed">${OK}<span>${c.sorting ? 'Task created' : c.joined ? `Added to ${esc(c.title || 'its task')}` : esc(c.title || 'Task created')}</span>${c.sorting ? '<button type="button" class="ask-cancel">Cancel</button>' : ''}<a class="ask-open" href="/t/${esc(c.ref || '')}" data-task="${esc(c.ref || '')}">Open task</a></div>${close}`,
      late: `<div class="a status filed">${OK}<span>Too late to cancel, the work has started</span><a class="ask-open" href="/t/${esc(c.ref || '')}" data-task="${esc(c.ref || '')}">Open task</a></div>${close}`,
      note: `<div class="a">${esc(c.error || '')}</div>${close}`,
      failed: `<div class="a">${c.error ? esc(c.error) : `That didn't send. Your words are kept here. <button type="button" class="ask-retry">Try again</button>`}</div>${close}`,
      // Send later: held until its time, then it goes like any other ask.
      later: `<div class="a status later">${CLOCK}<span>${c.waits ? 'Waiting for the agent. It sends by itself.' : `Sends ${esc(c.when || '')} (${esc(document.documentElement.dataset.tzLabel || 'local')})`}</span></div><div class="ask-acts"><button type="button" data-lact="edit">Edit</button><button type="button" data-lact="now">Send now</button><button type="button" data-lact="cancel">Cancel</button></div>`,
      lsending: `<div class="a status">${DOTS}<span>Sending…</span></div>`,
      ledit: `<div class="ask-ledit">${editorHtml(esc, c.text || '', c.at || '', c.waits)}</div>`,
    }[c.state];
    c.el.className = `ask-msg is-${c.state}`;
    c.el.innerHTML = (c.state === 'ledit' ? '' : q) + line;
    keepSure(c.el.querySelector('[data-lact="cancel"]'), `later:${c.laterId}`);
  }

  function addCard(c) {
    c.el = document.createElement('div');
    c.el.setAttribute('role', 'status');
    cards.push(c);
    render(c);
    out.appendChild(c.el);
    out.scrollTop = out.scrollHeight;
    return c;
  }

  function drop(c) {
    const i = cards.indexOf(c);
    if (i >= 0) cards.splice(i, 1);
    remember();
    if (reduced()) return c.el.remove();
    // Fold the card away so the cards above it settle smoothly.
    c.el.animate([{ opacity: 1, height: `${c.el.offsetHeight}px` }, { opacity: 0, height: '0px', marginBottom: '0px', paddingTop: '0px', paddingBottom: '0px' }], { duration: 180, easing: 'ease-in' }).finished.then(() => c.el.remove(), () => c.el.remove());
  }

  // The new task's row lights up in the list. Nothing opens and nothing scrolls: the owner stays where
  // they are, and the card's link takes them to it if they want it.
  async function lightUp(ref) {
    await refreshLive();
    arrival = { ref, at: Date.now() };
    const row = document.querySelector(`[data-live-list] a[data-task="${CSS.escape(ref)}"]`);
    row?.classList.add('arrived');
  }

  // The card's link while its task is being filed: it follows the task to where it was filed, or to
  // the task the words went into. While the app restarts for a release the server answers 502/503 (or
  // nothing) for a few seconds, so only an answer changes the card.
  async function follow(c) {
    const began = Date.now();
    while (cards.includes(c)) {
      // Each poll gives up after 15s: a request stalled on a dropped connection would otherwise hold
      // the card for minutes (the browser can take 17 min to fail it).
      const r = await timed(`/ask/${c.id}`).catch(() => null);
      const s = r?.ok ? await r.json().catch(() => null) : null;
      if (r?.status === 404 || s?.status === 'cancelled') return drop(c);
      if (s) {
        const going = s.status === 'running';
        const was = `${c.state}${c.ref}${c.title}${c.sorting}`;
        Object.assign(c, s.ref ? { state: 'task', ref: s.ref, title: s.title || '', joined: !!s.joined, sorting: going } : going ? {} : { state: 'failed', error: s.error || '' });
        if (was !== `${c.state}${c.ref}${c.title}${c.sorting}`) render(c);
        remember();
        if (!going) return;
      }
      await new Promise((res) => setTimeout(res, Date.now() - began < 120_000 ? 1000 : 2000));
    }
  }

  // The id is chosen here, so sending the same words again (no answer came, or the page was reloaded
  // half way) is the same ask, never a second task.
  async function send(c) {
    c.id ||= crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    Object.assign(c, { state: 'sending', error: '', started: c.started || Date.now() });
    render(c);
    remember();
    try {
      const r = await fetch('/ask', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ id: c.id, text: c.text, files: c.fileIds, ...(c.team ? { team: c.team } : {}), ...(c.own == null ? {} : { private: c.own }) }) });
      const d = await r.json();
      // Refused for a reason worth reading.
      // Signed out, or somebody else signed in by now: kept for its sender, and it goes when they are back.
      if (r.status >= 400 && r.status < 500 && r.status !== 401 && !d.otherPerson) c.error = d.error;
      if (!r.ok) throw new Error(d.error);
      if (d.later) {
        // The same card becomes the waiting one, so the words are never there twice.
        if (cards.some((x) => x !== c && x.laterId === d.later.id)) c.el.remove(), cards.splice(cards.indexOf(c), 1);
        else Object.assign(c, { laterId: d.later.id, id: null });
        remember();
        return showLater(d.later);
      }
      Object.assign(c, { id: d.id, state: 'task', ref: d.ref, title: d.title || '', joined: !!d.joined, sorting: d.status === 'running', ...(typeof d.text === 'string' && d.text ? { text: d.text } : {}) }); // the words as kept: some may have been left out
      render(c);
      remember();
      follow(c);
      lightUp(c.ref);
    } catch {
      c.state = 'failed';
      render(c);
      remember();
    }
  }

  // Cancel: the card and its task go at once and the words go back in the box (unless something new is
  // already being typed there). If the task had been filed by then its work has begun, and a card says so.
  function cancelCard(c) {
    drop(c);
    if (!composer.box.value.trim()) {
      composer.restore(c.text || '', c.files || []);
      composer.box.focus();
    }
    withdraw(c);
  }

  async function withdraw(c) {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`/ask/${c.id}/cancel`, { method: 'POST' }).catch(() => null);
      if (r && r.status === 404) return;
      const d = r && r.ok ? await r.json().catch(() => null) : null;
      if (!d) {
        await new Promise((res) => setTimeout(res, 2000)); // restarting or offline: try again
        continue;
      }
      if (d.ref) addCard({ text: c.text, label: c.label, state: 'late', ref: d.ref, title: d.title || '', fileIds: [] });
      return;
    }
  }

  // The list keeps room under its last row for the quick chat however tall it grows (phone).
  const wrap = ask.closest('.ask-wrap');
  if (wrap) new ResizeObserver(() => document.documentElement.style.setProperty('--ask-h', `${Math.ceil(wrap.offsetHeight)}px`)).observe(wrap);

  // Teams on: who this ask is for, as chosen in the box (teams.js asks before anything is sent).
  const teamPicked = () => {
    const t = Number(ask.querySelector('input[name=team]:checked')?.value) || null;
    const own = !!ask.querySelector('.tm-only input')?.checked;
    // With Who gets what on nobody picks a workspace, and Private is sent only when it is switched on.
    return t ? { team: t, private: own } : own ? { private: true } : {};
  };
  const composer = initComposer(ask, {
    draftKey: 'draft:ask',
    dropZone: ask.closest('.col-list') || ask,
    onError: (msg) => addCard({ text: '', label: '', state: 'note', error: msg, fileIds: [] }),
    // Send later: held on the server (any device sees it) until its time, as a card above the box.
    onLater: async (text, files, at) => {
      const { ok, d } = await laterPost('/later', { kind: 'ask', text, files: fileRefs(files), at, ...teamPicked() });
      if (!ok) throw new Error(d.error || 'Could not hold it. Try again.');
      showLater(d.item);
      document.dispatchEvent(new Event('ask-taken'));
    },
    onSend: (text, files) => {
      // Cards for tasks already filed give way to the new one.
      for (const c of [...cards]) if (c.state === 'late' || (c.state === 'task' && !c.sorting)) drop(c);
      const t = teamPicked();
      send(addCard({ text, label: fileLabel(files), files, fileIds: files.map((f) => f.id), state: 'sending', team: t.team, own: t.private }));
      document.dispatchEvent(new Event('ask-taken'));
    },
  });
  // Send later. Held asks live on the server, so every device shows them and they
  // survive restarts. Each is a card: when it goes, Edit (words and time), Send now, Cancel. When it
  // goes, its card becomes an ordinary ask card (a link to its task).
  const seenLater = (c) => c.laterId && laterPost(`/later/${encodeURIComponent(c.laterId)}/seen`);
  function showLater(item) {
    let c = cards.find((x) => x.laterId === item.id);
    if (!c) {
      if (!['pending', 'sending'].includes(item.status) && !item.ask_id && item.status !== 'failed') return;
      c = { laterId: item.id, text: item.text, label: fileLabel(item.files || []), fileIds: [], state: 'later' };
      addCard(c);
    }
    if (c.state === 'ledit') return; // being changed: left alone until saved or closed
    Object.assign(c, { text: item.text, when: item.when, at: item.at, waits: !!item.waits });
    if (item.status === 'pending') c.state = 'later';
    else if (item.status === 'sending') c.state = 'lsending';
    else if (item.status === 'failed') Object.assign(c, { state: 'failed', error: item.error || 'It could not be sent.' });
    else if (item.ask_id && !c.id) {
      Object.assign(c, { id: item.ask_id, state: 'lsending', started: Date.now() });
      render(c);
      return void follow(c).then(() => seenLater(c));
    }
    render(c);
  }
  let syncing = null;
  async function syncLater() {
    if (syncing) return syncing;
    syncing = (async () => {
      const d = await untilAnswered('/later', { headers: { Accept: 'application/json' } });
      if (!d) return;
      const ids = new Set(d.items.map((x) => x.id));
      // Cancelled or sent from another device: a card still only waiting for its time goes.
      for (const c of [...cards]) if (c.laterId && !ids.has(c.laterId) && ['later', 'lsending'].includes(c.state)) drop(c);
      d.items.forEach(showLater);
    })().finally(() => (syncing = null));
    return syncing;
  }
  syncLater();
  document.addEventListener('later-changed', syncLater);
  document.addEventListener('visibilitychange', () => !document.hidden && syncLater());

  async function laterAct(c, b) {
    const act = b.dataset.lact;
    if (act === 'edit') {
      c.state = 'ledit';
      render(c);
      const ta = c.el.querySelector('textarea');
      ta?.focus();
      ta?.setSelectionRange(ta.value.length, ta.value.length);
      return;
    }
    if (act === 'cancel' && !sure(b, `later:${c.laterId}`)) return;
    c.el.querySelectorAll('[data-lact]').forEach((x) => (x.disabled = true));
    const { ok, d } = await laterPost(`/later/${encodeURIComponent(c.laterId)}/${act}`);
    if (!ok) {
      c.el.querySelectorAll('[data-lact]').forEach((x) => (x.disabled = false));
      const s = c.el.querySelector('.a span');
      if (s) s.textContent = d.error || 'That did not work. Try again.';
      if (d.sent) setTimeout(syncLater, 2000);
      return;
    }
    if (act === 'cancel') return drop(c);
    showLater(d.item);
  }
  async function laterEdit(c, b) {
    if (b.dataset.led === 'back') {
      c.state = 'later';
      render(c);
      return syncLater();
    }
    const text = c.el.querySelector('textarea').value.trim();
    const at = c.el.querySelector('input[type=datetime-local]').value;
    const controls = c.el.querySelectorAll('button, textarea, input');
    controls.forEach((x) => (x.disabled = true));
    const { ok, status, d } = await laterPost(`/later/${encodeURIComponent(c.laterId)}/edit`, { text, at });
    controls.forEach((x) => (x.disabled = false));
    if (ok) {
      c.state = 'later';
      return showLater(d.item);
    }
    const p = c.el.querySelector('.later-err');
    p.hidden = false;
    p.textContent = status === 409 ? 'Too late to change it: it has just been sent.' : d.error || 'Not saved. Try again.';
    if (status === 409) {
      c.state = 'later';
      setTimeout(syncLater, 2000);
    }
  }

  out.addEventListener('click', (e) => {
    const el = e.target.closest('.ask-msg');
    const c = cards.find((x) => x.el === el);
    if (!c) return;
    const lb = e.target.closest('[data-lact]');
    if (lb && !lb.disabled) return void laterAct(c, lb);
    const le = e.target.closest('[data-led]');
    if (le && !le.disabled) return void laterEdit(c, le);
    if (e.target.closest('.ask-close')) {
      seenLater(c);
      drop(c);
    } else if (e.target.closest('.ask-open')) setTimeout(() => drop(c), 0); // it has done its job (the page's own link handler opens the task)
    else if (e.target.closest('.ask-cancel')) cancelCard(c);
    else if (e.target.closest('.ask-retry')) send(c);
  });

  // Back in signal: what couldn't be sent goes.
  window.addEventListener('online', () => cards.filter((c) => c.state === 'failed' && c.id && !c.error).forEach(send));

  // Cards kept when the page was left pick up where they were: words that never got an answer are sent
  // again under the same id, so they are never lost and never become two tasks.
  try {
    for (const k of JSON.parse(localStorage.getItem(KEEP) || '[]')) {
      const c = addCard({ ...k, state: k.state || 'sending', sorting: k.state === 'task', fileIds: k.fileIds || [] });
      if (c.state === 'task') follow(c);
      else if (!c.error) send(c); // (a reload also ends the send it interrupts as failed)
    }
  } catch {
    // nothing kept
  }
  remember();
}

// A background run's output box shows its latest lines: it follows the end as lines arrive,
// unless the owner has scrolled up in it to read.
const followTails = (boxes) => {
  for (const pre of boxes) if (!pre.dataset.held) pre.scrollTop = pre.scrollHeight;
};
document.addEventListener('scroll', (e) => {
  const pre = e.target.closest?.('pre[data-tail]');
  if (!pre) return;
  if (pre.scrollHeight - pre.scrollTop - pre.clientHeight > 24) pre.dataset.held = '1';
  else delete pre.dataset.held;
}, true);
followTails(document.querySelectorAll('pre[data-tail]'));

// A worker's page refreshes itself while the worker runs (or while its steps are being worded).
const workerThread = document.querySelector('[data-worker-thread][data-live]');
if (workerThread) {
  const tick = async () => {
    const d = await timed(workerThread.dataset.src).then((r) => r.json()).catch(() => null);
    if (!d) return setTimeout(tick, 10000);
    const sc = document.querySelector('[data-scroll]');
    const atBottom = Math.abs(sc.scrollTop) < 80;
    morphOuter(document.querySelector('.runview'), d.html);
    followTails(document.querySelectorAll('pre[data-tail]'));
    if (atBottom) sc.scrollTop = 0;
    if (d.live) setTimeout(tick, 8000);
  };
  setTimeout(tick, 8000);
}

// Routine runs: swap in the assistant's step wording once it is ready, and load the steps on
// their own once the assistant is back if it was restarting when the page opened.
// A run still going (one a background job started, say) shows its steps as they happen.
const runThread = document.querySelector('[data-run-thread][data-labelling], [data-run-thread][data-retry], [data-run-thread][data-live]');
if (runThread) {
  let tries = 0;
  let wait = 5000;
  const poll = async () => {
    if (++tries > 120) return;
    const d = await timed(`/run/${encodeURIComponent(runThread.dataset.sid)}/partial`).then((r) => r.json()).catch(() => null);
    if (d && !d.error) {
      morph(runThread, d.thread);
      document.querySelector('[data-run-err]')?.remove();
      if (d.live) tries = 0;
      if (d.top) morphOuter(document.querySelector('.runview .task-top'), d.top);
      if (!d.labelling && !d.live) return;
    } else if (d?.error && !d.retry) {
      const warn = document.querySelector('[data-run-err]');
      if (warn) warn.textContent = d.error;
      return;
    }
    wait = d?.error ? Math.min(wait * 2, 30000) : 5000;
    setTimeout(poll, wait);
  };
  setTimeout(poll, wait);
}

// A copy box's Copy button puts its text on the clipboard, exactly as shown, and says Copied
// for a moment. Without the clipboard API (an older browser) the text is selected and
// copied the old way.
async function copyText(btn) {
  const text = btn.closest('.copybox')?.querySelector('.copy-text')?.textContent ?? '';
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const pre = btn.closest('.copybox')?.querySelector('.copy-text');
    if (pre) {
      const range = document.createRange();
      range.selectNodeContents(pre);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      sel.removeAllRanges();
    }
  }
  const label = btn.querySelector('span');
  if (!label) return;
  clearTimeout(btn.__copyT);
  btn.classList.toggle('done', ok);
  label.textContent = ok ? 'Copied' : 'Select and copy';
  btn.__copyT = setTimeout(() => {
    btn.classList.remove('done');
    label.textContent = 'Copy';
  }, 2000);
}

// Open or shut a decision context (its Show all / Show less link, or the text itself).
function toggleContext(box) {
  if (!box) return;
  const all = box.classList.toggle('all');
  if (!all) (box.querySelector('.ctx-body') || box).scrollTop = 0;
  fadeContext(box);
}
document.addEventListener('keydown', (e) => {
  const box = e.target.closest?.('.decide-card .context');
  if (!box || !keyToggles(e, box)) return;
  e.preventDefault(); // Space would scroll the page
  toggleContext(box);
});

// A decision card longer than its header: "More to read" sits over the pinned answer until the end is on screen.
function moreBelow() {
  for (const ans of document.querySelectorAll('.task-top > .decide-box > .answer')) {
    const top = ans.closest('.task-top');
    const card = ans.previousElementSibling;
    const pinned = getComputedStyle(ans).position === 'sticky' && top.offsetHeight > 0;
    ans.classList.toggle('more-below', pinned && !!card && card.getBoundingClientRect().bottom > ans.getBoundingClientRect().top + 24);
  }
}
document.addEventListener('scroll', (e) => e.target.classList?.contains('task-top') && moreBelow(), { passive: true, capture: true });
addEventListener('resize', moreBelow);
new ResizeObserver(moreBelow).observe(document.body);
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-read-more]');
  if (b) b.closest('.task-top').scrollBy({ top: b.closest('.task-top').clientHeight * 0.6, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  setTimeout(moreBelow, 60); // a drawer opened, a text unfolded
});
new MutationObserver(moreBelow).observe(document.body, { childList: true, subtree: true, characterData: true });
moreBelow();
// A long context box fades at the bottom while there is more to scroll, so no line is cut in half.
// Shut, it is marked long when it holds more than shows, which brings up its Show all button.
// On the task page the text sits in an inner box: clamped when shut, scrolling (with the fade) when open.
function fadeContext(el) {
  const body = el.querySelector('.ctx-body');
  const left = (s) => s.scrollHeight - s.scrollTop - s.clientHeight > 4;
  if (!body) return el.classList.toggle('more', left(el));
  const all = el.classList.contains('all');
  body.classList.toggle('more', all && left(body));
  if (!all) el.classList.toggle('long', body.scrollHeight - body.clientHeight > 4);
  syncContext(el);
}
new MutationObserver(() => document.querySelectorAll('.context').forEach((el) => {
  if (!el.dataset.fade) {
    el.dataset.fade = '1';
    el.addEventListener('scroll', () => fadeContext(el), { passive: true, capture: true }); // capture: the inner box's scroll too
  }
  fadeContext(el); // also when a live update changes the text
})).observe(document.body, { childList: true, subtree: true, characterData: true });
document.querySelectorAll('.context').forEach((el) => {
  el.dataset.fade = '1';
  el.addEventListener('scroll', () => fadeContext(el), { passive: true, capture: true });
  fadeContext(el);
});
window.addEventListener('resize', () => document.querySelectorAll('.context').forEach(fadeContext));

// An inbox decision card's context takes the free height, so its answer buttons end above
// the fixed Ask bar. (On the task page the context stays compact so the conversation shows.)
function fitDecisions() {
  const ask = document.querySelector('.ask')?.getBoundingClientRect().top ?? innerHeight;
  // Only a card that starts on screen: one scrolled past is left as it is, so nothing above the owner moves.
  const first = [...document.querySelectorAll('.card.decision .context')].find((el) => el.offsetParent && el.getBoundingClientRect().top < innerHeight && el.closest('.card').getBoundingClientRect().top >= 0);
  for (const [el, box, limit] of [[first, first?.closest('.card'), Math.min(ask, innerHeight) - 10]]) {
    if (!el || !box || !el.offsetParent) continue;
    el.style.maxHeight = '';
    if (getComputedStyle(el).maxHeight === 'none') continue;
    const h = Math.max(120, Math.min(el.scrollHeight + el.offsetHeight - el.clientHeight, el.offsetHeight + limit - box.getBoundingClientRect().bottom));
    el.style.maxHeight = `${Math.round(h)}px`;
    fadeContext(el);
  }
}
let fitQueued = false;
const queueFit = () => {
  if (fitQueued) return;
  fitQueued = true;
  // A timer, not requestAnimationFrame: frames never come in a hidden or background tab.
  setTimeout(() => {
    fitQueued = false;
    fitDecisions();
  }, 0);
};
new MutationObserver(queueFit).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
new ResizeObserver(queueFit).observe(document.body); // e.g. fonts, images or the notifications button arriving
window.addEventListener('resize', queueFit);
window.addEventListener('load', queueFit);
fitDecisions();

// Files: hide what isn't available, fill in sizes and video lengths. What is known not to be
// there is remembered: a live refresh that brings its tile back has it taken out again before
// the page is drawn, so nothing flashes in and out.
// What the app said of each file is kept by its id, not by its tile: a live update draws the tile again
// without its size, or gives its place to another file, and the size goes back in before the page is drawn.
const told = new Map(); // file id -> { size, duration }, or null while asked or with nothing to show
const unavailable = new Set();
let pendingCheck = null;
function dropFile(el) {
  const grid = el.closest('.files');
  const strip = el.closest('.strip');
  el.remove();
  if (grid && !grid.querySelector('[data-fid], a, .ftile')) grid.remove();
  if (strip && !strip.querySelector('img')) strip.remove();
}
function dropUnavailable() {
  if (!unavailable.size) return;
  for (const el of document.querySelectorAll('[data-fid]')) if (unavailable.has(el.dataset.fid)) dropFile(el);
}
function fillSizes() {
  for (const el of document.querySelectorAll('[data-size]:empty, [data-dur]:empty')) {
    const m = told.get(el.closest('[data-fid]')?.dataset.fid);
    if (!m) continue;
    if ('size' in el.dataset) {
      if (m.size) el.textContent = `${m.size > 1048576 ? (m.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(m.size / 1024)) + ' KB'} · `;
    } else if (m.duration) el.textContent = `${Math.floor(m.duration / 60)}:${String(Math.round(m.duration % 60)).padStart(2, '0')}`;
  }
}
// Each file is asked about once: that one keeps on until it is answered.
function checkFiles() {
  const ids = [...new Set([...document.querySelectorAll('[data-fid]')].map((el) => el.dataset.fid))].filter((id) => !told.has(id));
  ids.forEach((id) => told.set(id, null));
  for (let i = 0; i < ids.length; i += 50) {
    untilAnswered(`/files/meta?ids=${ids.slice(i, i + 50).join(',')}`).then((meta) => {
      for (const [id, m] of Object.entries(meta || {})) {
        if (m.ok) told.set(id, m);
        else unavailable.add(id);
      }
      dropUnavailable();
      fillSizes();
    });
  }
}
new MutationObserver(() => {
  dropUnavailable(); // runs before the page is drawn: a tile known to be gone never shows
  fillSizes();
  clearTimeout(pendingCheck);
  pendingCheck = setTimeout(checkFiles, 150);
}).observe(document.body, { childList: true, subtree: true });
// A thumbnail that fails to load is taken out rather than left as a broken image, but only once the app
// has said there is none, or what it sent is no picture. One lost with the connection keeps its place,
// empty, and is drawn when the connection is back.
const askedFor = new WeakMap(); // picture -> the address asked about
function pictureFailed(img) {
  const el = img.closest('[data-fid]');
  const src = img.getAttribute('src') || '';
  if (!el || !/\/files\//.test(src)) return;
  const out = () => {
    unavailable.add(el.dataset.fid);
    dropFile(el);
  };
  if (askedFor.get(img) === src) return out();
  askedFor.set(img, src);
  img.style.visibility = 'hidden';
  img.addEventListener('load', () => {
    askedFor.delete(img);
    img.style.visibility = '';
  }, { once: true });
  untilAnswered(src, {}, (r) => r.blob()).then((picture) => {
    if (img.getAttribute('src') !== src) return; // a live update gave its place to another picture
    if (picture) img.src = src;
    else out();
  });
}
document.addEventListener('error', (e) => e.target?.tagName === 'IMG' && pictureFailed(e.target), true);
// Those that failed before this script was running, as when the connection drops while the page opens.
for (const img of document.querySelectorAll('[data-fid] img, img[data-fid]')) if (img.complete && !img.naturalWidth) pictureFailed(img);
dropUnavailable();
checkFiles();
// A picture from another website that doesn't load shows as its link instead.
installOutsidePictures(document);

// Video plays where it is; tap the poster.
document.addEventListener('click', (e) => {
  const v = e.target.closest('[data-video]');
  if (!v) return;
  e.preventDefault();
  const video = document.createElement('video');
  video.src = v.dataset.video;
  video.controls = true;
  video.autoplay = true;
  video.playsInline = true;
  video.className = 'fplayer';
  v.replaceWith(video);
});

// Files open in the app's own viewer over the page (viewer.js).
document.addEventListener('click', (e) => onViewerClick(e));

// Phone: the chips in the filter come first, so the row starts at its beginning.

mountTask();
if (wide()) markSelected(openRef());
{
  const ref = ownPage() && openRef();
  if (ref && wide()) openBeside(ref, { push: false });
  else if (ref) location.replace(`/t/${encodeURIComponent(ref)}`);
}
// A task's back arrow (phones) goes to the page it was opened from: a project, a workspace, a routine, a
// search. From another task, or straight in, it is the way it was drawn: the list. In Chats, a chat's
// goes back to Chats.
try {
  const at = location.pathname + location.search;
  const task = /^\/t\/[^/]+$/.test(location.pathname);
  const was = sessionStorage.getItem('at') || '';
  if (task && was !== at && !was.startsWith('/t/')) sessionStorage.setItem('from', was);
  sessionStorage.setItem('at', at);
  sessionStorage.setItem('straight', task && was && was !== at && !was.startsWith('/t/') ? '1' : '');
  const from = task ? sessionStorage.getItem('from') || '' : /^\/chats\/./.test(location.pathname) ? '/chats' : '';
  if (/^\/(projects|w|routines|chats|search|overview)\b/.test(from)) {
    const setBack = () => document.querySelectorAll('[data-task-root] .task-head > .back').forEach((b) => {
      if (b.getAttribute('href') === from) return;
      b.setAttribute('href', from);
      b.setAttribute('aria-label', 'Back');
    });
    // Straight from that page: a real step back, so it is where it was scrolled to. One listener: a live
    // refresh rewrites the arrow, and one on it would be added again each time.
    document.addEventListener('click', (e) => {
      const b = e.target.closest?.('[data-task-root] .task-head > .back');
      if (!b || b.getAttribute('href') !== from || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || sessionStorage.getItem('straight') !== '1' || history.length < 2) return;
      e.preventDefault();
      history.back();
    });
    setBack();
    new MutationObserver(setBack).observe(document.getElementById('detail') || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  }
} catch {
  // private mode: the arrow goes to the list
}

// On a computer the open item's row is in view: where you are in the sidebar, the open chat in Chats.
// Only a row out of view moves its own list: a page never opens part way down itself.
if (wide()) {
  document.querySelector('.col-list .chat-row.sel')?.scrollIntoView({ block: 'nearest' });
  const row = document.querySelector('.side-ws .nav-item.on');
  const box = document.querySelector('.side-ws');
  // It stays where it was scrolled to from page to page, so a row never slides from under the pointer.
  if (box) {
    try { box.scrollTop = +sessionStorage.getItem('sideY') || 0; } catch { /* private mode */ }
    addEventListener('pagehide', () => { try { sessionStorage.setItem('sideY', String(box.scrollTop)); } catch { /* private mode */ } });
  }
  const hidden = () => row.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom || row.getBoundingClientRect().top < box.getBoundingClientRect().top;
  // Its workspace goes to the top of the list, with its projects under it.
  if (row && hidden()) box.scrollTop += (row.closest('.mi-ws') || row).getBoundingClientRect().top - box.getBoundingClientRect().top;
  if (row && hidden()) box.scrollTop += row.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom + 8;
}

// A file chip whose name is cut short shows its whole name on a long press: phones have
// no hover. The tip sits above the chip (below it near the top of the screen) and goes when the
// finger lifts away, the page scrolls or after a few seconds; a press that showed it doesn't open
// the file. Chips whose name fits keep the phone's own long-press menu.
{
  let timer = 0;
  let tip = null;
  let held = 0;
  const hide = () => {
    clearTimeout(timer);
    tip?.remove();
    tip = null;
  };
  const show = (chip) => {
    hide();
    tip = document.createElement('div');
    tip.className = 'fchip-tip';
    tip.setAttribute('role', 'tooltip');
    tip.textContent = chip.dataset.full || chip.querySelector('.fchip-n')?.textContent || '';
    tip.popover = 'manual';
    document.body.append(tip);
    try { tip.showPopover(); } catch { /* no popovers: it stays a fixed box */ }
    place(tip, chip.getBoundingClientRect(), { side: 'above', align: 'start', gap: 8 });
    held = Date.now();
    timer = setTimeout(hide, 4000);
  };
  const cut = (chip) => {
    const n = chip.querySelector('.fchip-n');
    return n && n.scrollWidth > n.clientWidth + 1;
  };
  document.addEventListener('touchstart', (e) => {
    hide();
    const chip = e.target.closest?.('.fchip');
    if (!chip || !cut(chip)) return;
    timer = setTimeout(() => show(chip), 450);
  }, { passive: true });
  for (const ev of ['touchmove', 'touchcancel', 'scroll']) document.addEventListener(ev, () => !tip && clearTimeout(timer), { passive: true, capture: true });
  document.addEventListener('touchend', () => {
    if (!tip) clearTimeout(timer);
  }, { passive: true });
  document.addEventListener('scroll', () => tip && hide(), { passive: true, capture: true });
  // The phone's own long-press menu would cover the tip.
  document.addEventListener('contextmenu', (e) => {
    if (tip && e.target.closest?.('.fchip')) e.preventDefault();
  });
  document.addEventListener('click', (e) => {
    if (held && Date.now() - held < 700 && e.target.closest?.('.fchip')) {
      e.preventDefault();
      e.stopPropagation();
    }
    held = 0;
  }, true);
}

// Voice calls: every Call button on the page, including the top bar one.
initCall();

// Connections: a field that belongs to one choice (e.g. the Deepgram key under Speech-to-text) shows,
// and goes with the form, only while that choice is picked.
function showChoice(sel) {
  const form = sel.closest('form');
  for (const l of form?.querySelectorAll(`[data-when="${sel.name}"]`) || []) {
    const on = l.dataset.whenValues.split(' ').includes(sel.value);
    l.hidden = !on;
    for (const i of l.querySelectorAll('input, textarea, select')) i.disabled = !on;
  }
}
document.addEventListener('change', (e) => e.target.matches?.('select[data-choice]') && showChoice(e.target));
for (const sel of document.querySelectorAll('select[data-choice]')) showChoice(sel);


// Hold all work: the sidebar switch (a menu item and a strip on a phone) opens the one
// dialog, which asks first; the parts redraw from /api/hold whenever the hold changes anywhere.
const holdDlg = () => document.querySelector('[data-hold-dlg]');
async function refreshHold() {
  const { parts } = (await untilAnswered('/api/hold', { headers: { Accept: 'application/json' }, cache: 'no-store' })) || {};
  for (const el of document.querySelectorAll('[data-hold-part]')) {
    const html = parts?.[el.dataset.holdPart];
    if (html == null || (el.dataset.holdPart === 'dlg' && el.open)) continue;
    el.outerHTML = html;
  }
}
document.addEventListener('click', (e) => {
  const open = e.target.closest('[data-hold-open]');
  if (open) {
    e.preventDefault();
    document.querySelectorAll('details.account-menu[open]').forEach((d) => (d.open = false));
    const d = holdDlg();
    if (!d) return;
    d.querySelector('.hold-err')?.setAttribute('hidden', '');
    d.showModal();
    return;
  }
  if (e.target.closest('[data-hold-close]')) return void holdDlg()?.close();
  const sug = e.target.closest('[data-hold-suggest]');
  if (sug) {
    const input = sug.closest('form')?.querySelector('input[name=until]');
    if (input) input.value = sug.dataset.holdSuggest;
    sug.setAttribute('aria-pressed', 'true');
  }
});
document.addEventListener('input', (e) => {
  if (e.target.matches?.('.hold-dlg input[name=until]')) e.target.closest('form')?.querySelector('[data-hold-suggest]')?.setAttribute('aria-pressed', 'false');
});
document.addEventListener('submit', async (e) => {
  const f = e.target.closest('.hold-dlg form');
  if (!f) return;
  e.preventDefault();
  const btn = e.submitter || f.querySelector('button[name=hold]');
  const err = f.querySelector('.hold-err');
  const body = { hold: btn?.value || 'on' };
  const until = f.querySelector('input[name=until]')?.value;
  if (body.hold === 'on' && until) body.until = until;
  btn.disabled = true;
  try {
    const r = await fetch('/hold', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'That did not work. Try again.');
    holdDlg()?.close();
    refreshHold(); // not waited for: with the connection gone it keeps asking, and the hold is already set
    refreshInbox();
  } catch (x) {
    if (err) {
      err.textContent = x.message;
      err.hidden = false;
    }
  } finally {
    btn.disabled = false;
  }
});

bringBack();

// The page's script has run to its end: every handler above is set up. Tests that drive a real
// browser wait for this rather than for the network to go quiet: on a busy machine the last download
// is in well before the scripts have been compiled and run, and a click then did nothing.
document.documentElement.dataset.ready = '1';
