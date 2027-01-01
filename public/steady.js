// A list on screen stays still. Live updates come every second or so while agents work: a task starts or
// ends, the order changes, a line gets longer. Drawn as they come, the rows being read or about to be tapped
// jump. So what is on screen keeps its place and its height, and only its words are brought up to date:
//   - something new waits behind one small button over the list ("2 new"), which takes no room;
//   - one that has gone stays where it was, dimmed, and says where it is now;
//   - one that would grow keeps its height until the list is next drawn whole.
// Above and below the screen the list is always up to date, with the scroll moved by exactly what changed above.
// An urgent request is the exception: it has minutes to live and takes its own room at the top, as everywhere else.
// It is drawn whole when nobody is in the middle of reading it: another tab is opened, the button is
// pressed, the page is opened or come back to, or nothing has been touched for a while (app.js says when).
import { holdRows, morphTo, patchNode, scrollerOf } from './morph.js';

const BOXES = '.rows, details.ov-all'; // hold items; everything else in a panel is an item itself
export const itemsOf = (root) => [...root.children].flatMap((n) => (n.matches(BOXES) ? itemsOf(n) : n.matches('summary, [data-own]') ? [] : [n]));
const refOf = (el) => el.dataset.task || el.querySelector('[data-task]')?.dataset.task || '';
// Which item it is, whatever it looks like: its task, else its address, else the kind of line it is.
function named(items) {
  const seen = new Map();
  return items.map((el) => {
    const k = refOf(el) || el.getAttribute('href') || `${el.nodeName}.${el.classList[0] || ''}`;
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    return { el, ref: refOf(el), id: n > 1 ? `${k}~${n}` : k };
  });
}
const kindOf = (x) => `${x.el.nodeName}|${x.id}`;
const cardOf = (el) => el.querySelector('input[name="card"]')?.value || '';
const isAway = (el) => el.hasAttribute('data-away');

// The part of the screen a list shows in: below what sticks to its top, above the box at its foot.
export function viewOf(panel) {
  const area = scrollerOf(panel);
  const page = area === document.scrollingElement;
  const box = page ? { top: 0, bottom: innerHeight } : area.getBoundingClientRect();
  let { top, bottom } = box;
  for (const el of document.querySelectorAll('header.top, .hold-strip, .col-list .tabs-fit')) {
    if (!el.offsetParent || !/sticky|fixed/.test(getComputedStyle(el).position)) continue;
    const r = el.getBoundingClientRect();
    if (r.top <= top + 2) top = Math.max(top, r.bottom);
  }
  const ask = document.querySelector('form.ask');
  if (ask?.offsetParent) bottom = Math.min(bottom, ask.getBoundingClientRect().top);
  return { area, top, bottom };
}
const shows = (el, v) => {
  const r = el.getBoundingClientRect();
  return r.height > 0 && r.bottom > v.top + 1 && r.top < v.bottom - 1;
};
const shownPanel = (holder) => [...holder.querySelectorAll('[data-inbox] > [data-panel]')].find((p) => !p.hidden);

const WHERE = { needs_you: 'Needs you', working: 'Working', waiting: 'Waiting', done: 'Done', upcoming: 'Upcoming' };
function dim(el, ref, fresh) {
  const in_ = [...fresh.querySelectorAll('[data-panel]')].find((p) => p.querySelector(`[data-task="${CSS.escape(ref)}"]`));
  const words = in_ ? `Now in ${WHERE[in_.dataset.panel]}` : 'No longer in this list';
  el.classList.add('is-gone');
  el.querySelectorAll('button').forEach((b) => (b.disabled = true));
  const line = el.querySelector('.row-line, .needs-box > span, .review-box > span');
  if (line) line.textContent = words;
}

// The new list with this panel as it stands on the page: the same items in the same order, each with its new words.
function asItStands(panel, next, fresh) {
  const now = new Map(named(itemsOf(next)).map((x) => [x.id, x]));
  const copy = panel.cloneNode(true);
  copy.querySelectorAll('[data-own]').forEach((n) => n.remove());
  for (const x of named(itemsOf(copy))) {
    const to = now.get(x.id);
    if (to && to.el.nodeName === x.el.nodeName) x.el.replaceWith(to.el.cloneNode(true));
    else if (!to && x.ref && !isAway(x.el)) dim(x.el, x.ref, fresh);
  }
  next.replaceChildren(...copy.childNodes);
}

// What a row can still be told while it keeps its height.
const WORDS = ['.row-line', '.row-prog', '.card-time', '.needs-box'];
function keepHeight(x) {
  const h = () => x.el.getBoundingClientRect().height;
  const was = x.height;
  if (Math.abs(h() - was) < 1) return true;
  if (h() < was) {
    x.el.style.minHeight = `${was}px`;
    return true;
  }
  // A different question is a different card: it takes the room it needs (its buttons wait for a settled tap).
  if (cardOf(x.el) !== x.card) return true;
  patchNode(x.el, x.copy.cloneNode(true));
  for (const q of WORDS) {
    const [a, b] = [x.el.querySelector(q), x.to?.querySelector(q)];
    if (!a || !b) continue;
    const old = a.cloneNode(true);
    patchNode(a, b.cloneNode(true));
    if (h() > was + 1) patchNode(a, old);
  }
  return false;
}

// "2 new", over the top of the list, taking no room.
function news(holder, n, open) {
  let bar = holder.querySelector('.list-news');
  if (!n) return bar?.remove();
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'list-news';
    bar.dataset.own = '';
    bar.setAttribute('role', 'status');
    bar.innerHTML = '<button type="button" class="btn primary"></button>';
    holder.querySelector('[data-panel]').before(bar);
  }
  const b = bar.firstElementChild;
  b.onclick = open;
  const words = `${n} new`;
  if (b.textContent !== words) b.textContent = words;
}

// Cards that left as they were answered: still listed by a server that hadn't heard yet, they stay away. One it
// lists after hearing is back (and so is one that asks something else now, morph.js).
function settleAway(holder, fresh) {
  for (const el of holder.querySelectorAll('[data-away]')) {
    if (el.__told && fresh.querySelector(`[data-key="${CSS.escape(el.dataset.key || '')}"]`)) back(el);
  }
}
// The tab's figure leaves out the cards that are away.
export function countAway(holder, fresh = null) {
  const n = holder.querySelector('#tab-needs_you .tab-n');
  if (!n) return;
  if (fresh || holder.__needs == null) {
    const from = fresh || holder;
    holder.__needs = Number((from.querySelector('#tab-needs_you .tab-n')?.textContent || '').replace(/\D/g, '')) || 0;
    holder.__listed = new Set([...from.querySelectorAll('[data-panel="needs_you"] > [data-key]')].map((c) => c.dataset.key));
  }
  const gone = [...holder.querySelectorAll('[data-panel="needs_you"] > [data-away]')].filter((c) => holder.__listed.has(c.dataset.key)).length;
  const words = String(Math.max(0, holder.__needs - gone));
  if (n.textContent !== words) n.textContent = words;
}

// Each tab's own html. One that is out of sight and came the same as last time is left as it is (morph.js __same):
// five lists of hundreds of tasks are in the page, and mostly one has changed.
const byPanel = (html) => new Map(html.split('<section class="tabpanel"').slice(1).map((s) => [/data-panel="(\w+)"/.exec(s)?.[1], s]));

// Draws the list as the server now has it. free: whole, whatever is on screen.
export function steady(holder, html, { free = false } = {}) {
  const t = document.createElement('template');
  t.innerHTML = html;
  const fresh = t.content;
  const panel = shownPanel(holder);
  const parts = byPanel(html);
  for (const p of fresh.querySelectorAll('[data-inbox] > [data-panel]')) p.__same = p.dataset.panel !== panel?.dataset.panel && holder.__parts?.get(p.dataset.panel) === parts.get(p.dataset.panel);
  holder.__parts = parts;
  const next = panel && fresh.querySelector(`[data-panel="${panel.dataset.panel}"]`);
  settleAway(holder, fresh);
  if (fresh.querySelector('#tab-needs_you')) countAway(holder, fresh);
  const whole = () => {
    holder.__behind = false;
    for (const el of holder.querySelectorAll('[style*="min-height"]')) el.style.minHeight = '';
    news(holder, 0);
    holdRows(holder, () => morphTo(holder, fresh));
    countAway(holder);
  };
  if (!next || free) return whole();
  const v = viewOf(panel);
  const now = named(itemsOf(panel).filter((el) => !isAway(el)));
  const on = now.filter((x) => shows(x.el, v));
  // Nothing but "Nothing needs you" on screen: there is nothing to keep still.
  if (!on.some((x) => x.ref || x.el.matches('a'))) return whole();
  const gone = new Set([...panel.querySelectorAll('[data-away]')].map(refOf));
  const coming = named(itemsOf(next)).filter((x) => !gone.has(x.ref));
  // On screen the list may only change if what is there stays together, in order, at the same place.
  const order = coming.map(kindOf);
  const at = order.indexOf(kindOf(on[0]));
  const top = panel.getBoundingClientRect().top >= v.top - 1;
  const same = at >= 0 && on.every((x, i) => order[at + i] === kindOf(x)) && (!top || at === 0);
  const held = on.map((x) => ({ ...x, top: x.el.getBoundingClientRect().top, height: x.el.getBoundingClientRect().height, copy: x.el.cloneNode(true), card: cardOf(x.el), to: coming.find((c) => c.id === x.id)?.el.cloneNode(true) }));
  const have = new Set(now.map((x) => x.id));
  const fewNew = same ? 0 : coming.filter((x) => x.ref && !have.has(x.id)).length;
  if (!same) asItStands(panel, next, fresh);
  for (const x of now) if (!on.includes(x) && x.el.style.minHeight) x.el.style.minHeight = '';
  morphTo(holder, fresh);
  const full = held.filter((x) => x.el.isConnected).map(keepHeight).every(Boolean);
  holder.__behind = !same || !full;
  if (holder.__behind) parts.delete(panel.dataset.panel); // not as it came
  const moved = held[0].el.isConnected ? held[0].el.getBoundingClientRect().top - held[0].top : 0;
  if (Math.abs(moved) >= 1) v.area.scrollTop += moved;
  countAway(holder);
  news(holder, fewNew, () => {
    const p = shownPanel(holder);
    const w = viewOf(p);
    w.area.scrollTop += Math.min(0, p.getBoundingClientRect().top - w.top);
    steady(holder, holder.__html, { free: true });
  });
}

// --- A card that leaves as it is answered, and comes back ---------------------------------------------------
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
const MS = 240;
// What is around a card slides to its new place instead of jumping there: where each was, then from there to where it is.
// Everything is measured before anything changes and once after, as on a page of hundreds of tasks every measuring in
// between costs the tap tens of milliseconds.
function around(card) {
  const panel = card.closest('[data-panel]');
  const was = (panel ? itemsOf(panel) : [...card.parentElement.children]).filter((n) => n !== card).map((n) => [n, n.getBoundingClientRect()]).filter(([, r]) => r.height && r.top > -innerHeight && r.top < innerHeight * 2);
  return () => {
    if (calm()) return;
    for (const [n, d] of was.map(([n, r]) => [n, r.top - n.getBoundingClientRect().top])) if (Math.abs(d) > 1) n.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: MS, easing: EASE });
  };
}
// A picture of it stays in its place as it goes, then runs into the line that says it was taken, once that is up.
function picture(from, card) {
  if (calm() || !from.height) return () => {};
  const look = getComputedStyle(card);
  const g = document.createElement('div');
  g.className = 'answer-ghost';
  g.setAttribute('aria-hidden', 'true');
  Object.assign(g.style, { background: look.backgroundColor, borderRadius: look.borderRadius });
  const inside = card.cloneNode(true);
  inside.classList.remove('away');
  inside.removeAttribute('data-away');
  inside.removeAttribute('data-key');
  // A picture of it only: no form to find, no id or task named twice on the page.
  for (const n of inside.querySelectorAll('[id], [data-task], form')) {
    n.removeAttribute('id');
    n.removeAttribute('data-task');
    if (n.nodeName !== 'FORM') continue;
    const d = document.createElement('div');
    d.className = n.className;
    d.append(...n.childNodes);
    n.replaceWith(d);
  }
  inside.style.width = `${from.width}px`;
  inside.inert = true;
  g.append(inside);
  document.body.append(g);
  const at = (r) => Object.assign(g.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  at(from);
  const box = (r, opacity) => ({ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, opacity });
  return (to) => {
    if (!to?.isConnected) return g.remove();
    const end = to.getBoundingClientRect();
    inside.animate([{ opacity: 1 }, { opacity: 0 }], { duration: MS / 2, easing: 'ease-out', fill: 'forwards' });
    const done = () => g.remove();
    g.animate([box(from, 1), { ...box(end, 1), offset: 0.85 }, box(end, 0)], { duration: MS, easing: EASE, fill: 'forwards' }).finished.then(done, done);
  };
}
// Takes the card away; what it gives back is called with the line its outline runs into, once that is up.
export function leave(card) {
  const panel = card.closest('[data-panel]');
  const from = card.getBoundingClientRect();
  const v = panel && viewOf(panel);
  const slide = around(card);
  const into = picture(from, card);
  card.dataset.away = cardOf(card);
  card.classList.add('away');
  // Answered at the foot of a tall card: the next one starts where this one would be read from, not above the screen.
  if (v && from.top < v.top) v.area.scrollTop += from.top - v.top - 8;
  const holder = card.closest('[data-live-list]');
  if (holder) countAway(holder);
  slide();
  return into;
}
export function back(card) {
  if (!card.isConnected || !card.classList.contains('away')) return;
  const slide = around(card);
  card.classList.remove('away');
  card.removeAttribute('data-away');
  card.__told = false;
  const holder = card.closest('[data-live-list]');
  if (holder) countAway(holder);
  slide();
  if (!calm()) card.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MS });
}
