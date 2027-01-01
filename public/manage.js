// Managing things where they are seen (src/manage.js). One menu, from ... or a right-click, on a
// workspace, a project, a task or a type of work; + adds one with its name typed in place; a task's
// title and project change with a click; the sidebar's order is dragged. Every change has a line with its Undo.
import { place } from './float.js';
import { jolt } from './tapguard.js';
import { morph } from './morph.js';
import { timed } from './net.js';

const $ = (s, el = document) => el.querySelector(s);
const phone = () => matchMedia('(max-width: 699px)').matches;
const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};
const PATHS = {
  pen: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4', move: 'M4 12h15M13 6l6 6-6 6', tag: 'M4 4.5h7l9 9-6.5 6.5L4 10.5zM8 8.5h.01', flag: 'M5.5 20.5v-16h12l-2.5 4 2.5 4h-12',
  done: 'M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0M8.5 12.3l2.4 2.4 4.6-5', pause: 'M9 6v12M15 6v12', play: 'M8 5.5v13l10-6.500z', bin: 'M4.5 7h15M9.500 7V4.500h5V7M6.500 7l1 12.500h9l1-12.500', box: 'M4 8.500h16v10.500H4zM3 4.500h18v4H3zM10 12.500h4',
  look: 'M20.500 12a8.500 8.500 0 1 1-17 0 8.500 8.500 0 0 1 17 0M12 3.500v17M12 12h8.500', who: 'M12.500 8a3.500 3.500 0 1 1-7 0 3.500 3.500 0 0 1 7 0M3 19.500c.5-3.500 3-5 6-5s5.500 1.500 6 5M16 5a3.500 3.500 0 0 1 0 6.500M18 15c1.800.7 2.800 2.200 3 4.500', plus: 'M12 5v14M5 12h14', check: 'm5 12.500 4.500 4.500L19 7.500', go: 'M8 16 17 7M9.500 7H17v7.500',
};
const icon = (name) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', PATHS[name]);
  s.append(p);
  return s;
};

// --- Talking to the server ----------------------------------------------------------------------------
async function call(path, body) {
  let r;
  try {
    r = body ? await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }) : await timed(path, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  } catch {
    throw new Error("That didn't save: no connection. Try again.");
  }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || "That didn't save. Try again."), { refused: r.status < 500 });
  return d;
}

// The sidebar, the list and a project's header drawn again as they now are, in place.
const PARTS = ['.side', '[data-live-list]', '.task-top', '.tags-page'];
async function redraw() {
  document.dispatchEvent(new Event('task-acted'));
  $('[data-task-root]')?.__refresh?.();
  try {
    const r = await timed(location.pathname + location.search, { headers: { Accept: 'text/html' }, cache: 'no-store' });
    if (!r.ok) return;
    const fresh = new DOMParser().parseFromString(await r.text(), 'text/html');
    for (const s of PARTS) {
      const [now, next] = [$(s), $(s, fresh)];
      if (!now || !next || (s === '.task-top' && !location.pathname.startsWith('/projects/'))) continue;
      const open = [...now.querySelectorAll('details[open]')].map((d) => [...now.querySelectorAll('details')].indexOf(d));
      morph(now, next.innerHTML);
      open.forEach((i) => now.querySelectorAll('details')[i]?.setAttribute('open', ''));
    }
  } catch {
    // out of reach: the next change draws it
  }
}

// --- The lines that say what happened, each with its own Undo -------------------------------------------
// One line for each change, naming what it was done to. A second change never takes the first one's line:
// a new line goes on top and those under it stay where they are, so an Undo someone is reaching for never
// turns into another task's. The lines are kept for this tab, so the next page still offers what is left of
// each one's time.
const KEPT = 'ttu-said';
const MOVED_MS = 600;
let lines = []; // newest first: { text, name, ref, undo, wait, until, bad, keep, busy, el }; wait: see sayNow
let stack = null;
let spots = []; // where each Undo is drawn: { line, at }
let lately = { spots: [], till: 0 }; // where they were until a moment ago

function keepLines() {
  try {
    sessionStorage.setItem(KEPT, JSON.stringify(lines.filter((l) => l.undo || l.keep).map(({ text, name, ref, undo, until }) => ({ text, name, ref, undo, until }))));
  } catch {
    // no room, or not allowed: they still show on this page
  }
}
// Over the list of tasks where there is one, never over the task or chat beside it; with no list, over the
// chat. Clear of the boxes people type in there, and of Skip and Next above one. When that moves the lines, or one
// under them goes, where each Undo was is remembered for a moment: a press landing there then was meant
// for the one it was.
// They never lie on what is there: the page makes room for them (--lines-h and data-lines on <html>, app.css),
// above the box they stand on, or at the foot of a page with none.
const root = document.documentElement;
const roomNow = () => parseFloat(root.style.getPropertyValue('--lines-h')) || 0;
function makeRoom(kind, h, over, column) {
  const was = roomNow();
  if (root.dataset.lines === kind && was === h && kind !== 'page') return;
  // Read to its end, a list stays at its end: the last card's buttons are not left behind the lines.
  const list = [...document.querySelectorAll('.col-list, .col-wide')].find((c) => c.offsetWidth);
  const area = list && getComputedStyle(list).overflowY === 'auto' ? list : document.scrollingElement;
  const atEnd = h > was && area.scrollTop > 0 && area.scrollTop + area.clientHeight >= area.scrollHeight - 4;
  root.dataset.lines = kind;
  root.style.setProperty('--lines-h', `${h}px`);
  root.style.setProperty('--lines-x', `${Math.round(over?.left || 0)}px`);
  root.style.setProperty('--lines-w', over ? `${Math.round(over.width)}px` : '100%');
  const shade = column && getComputedStyle(column).backgroundColor; // the strip behind them is the column's own
  root.style.setProperty('--lines-bg', !shade || shade === 'rgba(0, 0, 0, 0)' ? 'var(--bg)' : shade);
  if (!atEnd) return;
  const toEnd = () => {
    area.scrollTop = area.scrollHeight;
    jolt(); // the cards moved under the finger
  };
  toEnd();
  requestAnimationFrame(() => requestAnimationFrame(toEnd)); // a phone's list learns the room a frame later (--ask-h)
}
function noRoom() {
  delete root.dataset.lines;
  for (const v of ['--lines-h', '--lines-x', '--lines-w', '--lines-bg']) root.style.removeProperty(v);
}
const sized = new ResizeObserver(() => settle()); // a column dragged wider, or a task opened beside a chat
function settle() {
  if (!stack) return noRoom();
  const list = document.querySelector('.col-list:not(:has(.chats-list))');
  const col = list?.offsetWidth ? list.getBoundingClientRect() : null;
  if (col) sized.observe(list);
  // Skip and Next stands on a task's message box: still counted when the room made between them has lifted it.
  const foot = innerHeight - 160 - (root.dataset.lines === 'composer' ? roomNow() : 0);
  const bars = [...document.querySelectorAll('form.ask, form.composer, .composer, .qrun')].filter((f) => f.offsetParent).map((f) => (sized.observe(f), { f, r: f.getBoundingClientRect() })).filter(({ r }) => r.bottom > foot && r.height < innerHeight / 2);
  const page = ['.col-wide', '.col-main', '.col-list'].map((q) => document.querySelector(q)).find((c) => c?.offsetWidth);
  const over = col || bars.reduce((a, { r }) => (!a || r.left < a.left ? r : a), null) || page?.getBoundingClientRect();
  const on = bars.filter(({ r }) => !over || (r.left < over.right && r.right > over.left)).reduce((a, b) => (!a || b.r.top < a.r.top ? b : a), null);
  stack.style.left = over ? `${Math.round(over.left + over.width / 2)}px` : '';
  stack.style.maxWidth = over ? `${Math.round(on?.f.matches('.ask') ? on.r.width : over.width - (col ? 24 : 0))}px` : '';
  // Many lines on a short screen never push the box itself off it.
  makeRoom(!on ? 'page' : on.f.matches('.ask') ? 'ask' : on.f.matches('.qrun') ? 'next' : 'composer', Math.min(stack.offsetHeight, Math.round(innerHeight * 0.45)), over, col ? list : page);
  stack.style.bottom = `${on ? Math.round(innerHeight - on.f.getBoundingClientRect().top + 12) : 24}px`;
  const now = lines.filter((l) => l.undo || l.wait).map((line) => ({ line, at: line.el.querySelector('button').getBoundingClientRect() }));
  if (spots.some((s) => !now.some((n) => n.line === s.line && Math.abs(n.at.top - s.at.top) < 4 && Math.abs(n.at.left - s.at.left) < 4))) lately = { spots, till: Date.now() + MOVED_MS };
  spots = now;
}
const meantForAnother = (l, e) => e.detail > 0 && Date.now() < lately.till && lately.spots.some((s) => s.line !== l && e.clientX >= s.at.left && e.clientX <= s.at.right && e.clientY >= s.at.top && e.clientY <= s.at.bottom);
addEventListener('resize', settle);
function drop(l, place = true) {
  clearTimeout(l.timer);
  l.el.remove();
  lines = lines.filter((x) => x !== l);
  l.over?.();
  if (!lines.length) {
    stack?.remove();
    stack = null;
    spots = [];
    sized.disconnect();
  }
  keepLines();
  if (place) settle();
}
// Swiped to either side, a line goes and its change stands. The last one takes its box with it.
const AWAY_PX = 80;
function swipes(l) {
  let from = null; // where the finger went down: { x, y, t, box }
  let dx = 0;
  const place = (box, x) => {
    box.style.translate = x ? `${x}px` : '';
    box.style.opacity = x ? String(Math.max(0, 1 - Math.abs(x) / 320)) : '';
  };
  const end = (e) => {
    // The words or Undo losing the finger to the line is the swipe beginning, not its end.
    if (!from || (e.type === 'lostpointercapture' && e.target !== l.el)) return;
    const { box, t } = from;
    from = null;
    if (!dx) return;
    box.classList.remove('swiping');
    const flick = Math.abs(dx) > 30 && Math.abs(dx) / (e.timeStamp - t) > 0.5;
    if (e.type !== 'pointerup' || l.busy || !(flick || Math.abs(dx) > AWAY_PX)) return place(box, 0);
    l.el.style.pointerEvents = 'none';
    place(box, Math.sign(dx) * innerWidth);
    setTimeout(() => {
      drop(l);
      if (box === stack) place(box, 0); // a new line came as this one left
    }, 160);
  };
  l.el.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button || l.busy) return;
    dx = 0;
    from = { x: e.clientX, y: e.clientY, t: e.timeStamp, box: null };
  });
  l.el.addEventListener('pointermove', (e) => {
    if (!from) return;
    const x = e.clientX - from.x;
    if (!from.box) {
      if (Math.abs(x) < 10 || Math.abs(x) < Math.abs(e.clientY - from.y)) return;
      from.box = lines.length > 1 ? l.el : stack;
      from.box.classList.add('swiping');
      l.el.setPointerCapture(e.pointerId);
    }
    dx = x || 1;
    place(from.box, dx);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) l.el.addEventListener(type, end);
  // Letting go after a swipe is not a press on the task or on Undo.
  l.el.addEventListener('click', (e) => dx && e.detail && (e.preventDefault(), e.stopPropagation()), true);
}
function drawLine(l) {
  const cls = `mi-toast${l.name ? ' named' : ''}${l.bad ? ' bad' : ''}`;
  if (!l.el) {
    l.el = el('div');
    swipes(l);
  }
  l.el.className = cls;
  l.el.setAttribute('role', l.bad ? 'alert' : 'status');
  // Pressed anywhere but Undo, the line opens its task, where app.js opens any link to one.
  const words = el(l.ref || l.href ? 'a' : 'span', { className: 'mi-said' }, el('span', { textContent: l.text }), l.name ? el('b', { textContent: l.name, title: l.name }) : null);
  if (l.href) {
    words.href = l.href;
    words.draggable = false;
  } else if (l.ref) {
    words.href = `/t/${encodeURIComponent(l.ref)}`;
    words.dataset.task = l.ref;
    words.draggable = false; // a mouse swipes the line, not the link
    words.onclick = (e) => {
      // A second tap on an Undo that has just gone, or this task already open: nothing to do.
      if (!meantForAnother(null, e) && location.pathname !== words.pathname) return;
      e.preventDefault();
      e.stopPropagation();
    };
  }
  const undo = l.undo || l.wait ? el('button', { type: 'button', className: 'btn secondary', textContent: 'Undo', onclick: (e) => takeBack(l, e) }) : null;
  undo?.setAttribute('aria-label', `Undo: ${[l.text, l.name].filter(Boolean).join(', ')}`);
  l.el.replaceChildren(words, ...(undo ? [undo] : []));
  clearTimeout(l.timer);
  if (!l.wait) l.timer = setTimeout(() => l.busy || drop(l), Math.max(0, l.until - Date.now()));
}
// said: words, or what the server answered { text, name, ref, undo, ms }. ref = the task it opens (href = another
// page), ms = how long its Undo stands.
// Gives back a way to take the line off early.
export function say(said, { bad = false, keep = false, place = true } = {}) {
  const d = typeof said === 'string' ? { text: said } : said;
  // Words with nothing to press give way to the next line.
  for (const x of lines.filter((x) => !x.undo && !x.wait && !x.busy)) drop(x, place);
  const l = { text: d.text, name: d.name || '', ref: d.ref || '', href: d.href || '', undo: d.undo || '', until: d.until || Date.now() + (d.ms || (d.undo ? 10_000 : 5000)), bad, keep };
  if (!stack) {
    stack = el('div', { className: 'mi-toasts' });
    document.body.append(stack);
  }
  lines.unshift(l);
  drawLine(l);
  stack.prepend(l.el);
  keepLines();
  if (place) settle(); // else whoever asked does, once everything is in
  // A box can come back just after (a card folding away when it is approved): clear of that one too.
  for (const ms of [250, 800, 2000]) setTimeout(settle, ms);
  return () => lines.includes(l) && drop(l);
}
// The line for an answer just tapped, up before the server has heard of it: its Undo is there from the start,
// and one pressed that early takes the answer back as soon as the server says which it is.
//   told(said): the server took it. said: its own line, with the Undo it gives, or nothing when it went at once.
//   words(text): what it says meanwhile. off(): it never went.
// undone: called when it is taken back. over: when the line has gone.
export function sayNow({ text, name = '', ref = '', undo = false }, { undone = null, over = null } = {}) {
  let tell;
  const off = say({ text, name, ref }, { place: false });
  const l = lines[0];
  Object.assign(l, { undone, over, wait: undo ? new Promise((ok) => (tell = ok)) : null });
  clearTimeout(l.timer);
  if (undo) drawLine(l);
  settle();
  return {
    el: l.el,
    words(t) {
      if (!lines.includes(l) || l.busy || l.text === t) return;
      l.text = t;
      l.el.querySelector('.mi-said > span').textContent = t;
    },
    told(said) {
      Object.assign(l, { wait: null, undo: said?.undo || '', until: Date.now() + (said?.ms || 5000), ...(said?.text ? { text: said.text } : {}) });
      tell?.(l.undo);
      if (!lines.includes(l)) return;
      if (!l.busy) drawLine(l);
      keepLines();
      settle();
    },
    off() {
      l.wait = null;
      tell?.(null);
      off();
    },
  };
}
// Undo on one line takes back that line's change and says so in its own place.
async function takeBack(l, e) {
  if (l.busy || meantForAnother(l, e)) return;
  l.busy = true;
  e.currentTarget.disabled = true;
  l.el.querySelector('.mi-said > span').textContent = 'Undoing…'; // heard, though the server hasn't said yet
  try {
    if (l.wait) l.undo = await l.wait;
    if (l.undo === null) return; // it never went: the line has gone and the card is back
    if (!l.undo) throw Object.assign(new Error('Too late to undo. It has already started.'), { refused: true });
    const d = await call('/manage/undo', { id: l.undo });
    l.undone?.();
    Object.assign(l, { text: d.text, name: d.name || l.name || l.text, ref: d.ref ?? l.ref, undo: '', bad: false, keep: true, until: Date.now() + 5000 });
    drawLine(l);
    keepLines();
    settle();
    if (!goOn(d)) await redraw();
  } catch (err) {
    // Refused: it stands, and there is nothing left to press. Never answered: it can be pressed again.
    Object.assign(l, { text: err.message, name: l.name || l.text, bad: true, until: Date.now() + 10_000, ...(err.refused ? { undo: '' } : {}) });
  } finally {
    l.busy = false;
    drawLine(l);
    keepLines();
    settle();
  }
}
// A change can leave this page with nothing to show, or have one of its own to open.
function goOn(d) {
  const here = location.pathname;
  const go = d.go && (!d.from || here === d.from || here.startsWith(`${d.from}/`)) ? d.go : d.gone && here === d.gone ? '/' : '';
  if (go) location.assign(go);
  return !!go;
}
async function run(body) {
  try {
    const d = await call('/manage', body);
    // Deleted: its earlier lines still up have nothing to open now.
    for (const l of lines.filter((l) => l.ref && d.gone === `/t/${l.ref}`)) drawLine(Object.assign(l, { ref: '' }));
    keepLines();
    if (d.text !== 'No change') say(d, { keep: true });
    if (!goOn(d)) await redraw();
    return d;
  } catch (e) {
    say(e.message, { bad: true });
    return null;
  }
}
function showKept() {
  for (const l of lines) (clearTimeout(l.timer), l.el.remove());
  lines = [];
  stack?.remove();
  stack = null;
  try {
    for (const d of JSON.parse(sessionStorage.getItem(KEPT) || '[]').reverse()) if (d.until > Date.now()) say(d, { keep: true });
  } catch {
    // nothing kept
  }
}
showKept();
// Back to a page the browser had put aside: what was undone or ran out meanwhile is not on offer.
addEventListener('pageshow', (e) => e.persisted && showKept());

// --- The menu -------------------------------------------------------------------------------------------
let panel = null;
let at = null; // where it opened: { rect, from }
function close({ focus = false } = {}) {
  const from = at?.from;
  panel?.remove();
  panel = at = null;
  document.querySelectorAll('.mi-open').forEach((x) => x.classList.remove('mi-open'));
  if (focus && from?.isConnected) from.focus();
}
function draw(title, ...kids) {
  if (!panel) {
    panel = el('div', { className: 'mi-m', popover: 'auto' });
    panel.addEventListener('toggle', (e) => e.newState === 'closed' && e.target === panel && close());
    document.body.append(panel);
  }
  panel.replaceChildren(...(title && phone() ? [el('p', { className: 'mi-mt', textContent: title })] : []), ...kids);
  if (!panel.matches(':popover-open')) panel.showPopover();
  if (phone()) panel.removeAttribute('style');
  else place(panel, at.rect, { side: 'below', align: 'start', gap: 2 });
  (panel.querySelector('input:not([type=radio]), select') || panel.querySelector('[role=menuitem]'))?.focus({ preventScroll: true });
}
const row = (text, ic, onclick, { k = '', bad = false, on = false, sub = false, keep = false } = {}) => {
  const b = el('button', { type: 'button', className: `mi-i${bad ? ' bad' : ''}${sub ? ' mi-ch' : ''}${on ? ' on' : ''}` }, typeof ic === 'string' ? icon(ic) : ic, el('span', { textContent: text }), k ? el('small', { textContent: k }) : null, on ? icon('check') : null);
  b.setAttribute('role', 'menuitem');
  b.addEventListener('click', () => {
    if (!keep) close();
    onclick();
  });
  return b;
};
const line = () => el('div', { className: 'mi-s' });

async function open(m, from, rect, step = '') {
  close();
  at = { from, rect };
  const mine = at;
  let d;
  try {
    d = await call(`/manage?m=${encodeURIComponent(m)}`);
  } catch (e) {
    return say(e.message, { bad: true });
  }
  if (at !== mine || !d.items.length) return;
  from?.closest?.('.mi-row')?.classList.add('mi-open');
  const steps = {
    rename: () => rename(m, d, from),
    move: () => pickProject(m, d),
    tags: () => pickTags(m, d),
    priority: () => draw('Priority', ...['high', 'normal', 'low'].map((p) => row(p[0].toUpperCase() + p.slice(1), 'flag', () => run({ m, do: 'priority', value: p }), { on: d.priority === p }))),
    look: () => pickLook(m, d),
    goes: () => goes(m, d),
    project: () => addProject(d, m.split(':')[1], from),
    place: () => draw('Move to a workspace', ...d.workspaces.map((w) => row(w.name, tile(w.id), () => (w.sees && w.id !== d.workspace ? ((at = mine), sure(m, d, w)) : run({ m, do: 'move', value: w.id })), { on: w.id === d.workspace, keep: !!w.sees && w.id !== d.workspace }))),
  };
  if (step) return steps[step]();
  draw(d.name, ...d.items.map((i) => (i === '-' ? line() : row(i.text, i.icon, () => (steps[i.do] ? (at = mine, steps[i.do]()) : run({ m, do: i.do })), { k: i.k, bad: i.bad, keep: !!steps[i.do] }))));
}
// Before a project changes workspace: who will be able to see its work there.
function sure(m, d, w) {
  const go = el('button', { type: 'button', className: 'btn primary', textContent: 'Move it' });
  go.addEventListener('click', () => (close(), run({ m, do: 'move', value: w.id })));
  const no = el('button', { type: 'button', className: 'btn secondary', textContent: 'Cancel' });
  no.addEventListener('click', () => close({ focus: true }));
  draw(`Move to ${w.name}`, el('div', { className: 'mi-sure' }, el('b', { textContent: `Move ${d.name} to ${w.name}?` }), el('p', { textContent: `Its work will be seen by ${w.sees.words}. Private tasks stay private.` }), el('div', {}, go, no)));
  go.focus({ preventScroll: true });
}
// A workspace's own tile, as the sidebar draws it.
const tile = (id) => $(`[data-ws-id="${id}"] .ws-icon`)?.cloneNode(true) || el('i', { className: 'mi-no' });

// A box over the menu's place: a name typed, Enter saves, Escape leaves it as it was.
function field(value, label, save) {
  const input = el('input', { className: 'mi-in', value, maxLength: 300, autocomplete: 'off', enterKeyHint: 'done' });
  input.setAttribute('aria-label', label);
  const form = el('form', { className: 'mi-f' }, input);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.trim();
    close();
    if (v && v !== value) save(v);
  });
  return form;
}

// Rename in place where the name is on the page (the sidebar, a task's or project's title), else in the menu.
function rename(m, d, from) {
  const spot = from?.closest?.('.mi-row')?.querySelector('.nav-label') || (from?.closest?.('.task-top, .ws-headline') ? from.closest('.task-top, .ws-headline').querySelector('h1 .mi-name, .title-row h1') : null);
  close();
  if (spot && !phone()) return typeOver(spot, d.name, (v) => run({ m, do: 'rename', value: v }));
  at = { from, rect: (from || document.body).getBoundingClientRect() };
  const f = field(d.name, 'Name', (v) => run({ m, do: 'rename', value: v }));
  if (phone()) f.append(el('button', { className: 'btn primary', textContent: 'Save' }));
  draw('Rename', f);
  $('input', f).select();
}
function typeOver(spot, value, save) {
  const input = el('input', { className: `mi-in${spot.matches('h1, .mi-name') ? ' mi-title' : ''}`, value, maxLength: 300, autocomplete: 'off' });
  input.setAttribute('aria-label', 'Name');
  let over = false;
  const end = (keep) => {
    if (over) return;
    over = true;
    const v = input.value.trim();
    input.remove();
    spot.style.display = '';
    if (keep && v && v !== value) {
      spot.textContent = v;
      save(v)?.then?.((ok) => ok || (spot.textContent = value));
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      end(e.key === 'Enter');
    }
  });
  input.addEventListener('click', (e) => (e.preventDefault(), e.stopPropagation()));
  input.addEventListener('blur', () => end(true));
  // The name stays under the box, out of sight, for live updates to patch; the box is the page's own.
  // Swapped for the box, the next update put the name back and took the box, saving a half-typed name.
  input.dataset.own = '';
  spot.style.display = 'none';
  spot.after(input);
  input.focus();
  input.select();
}

const finder = (placeholder, max, show) => {
  const input = el('input', { className: 'mi-in', placeholder, maxLength: max, autocomplete: 'off', enterKeyHint: 'done' });
  input.setAttribute('aria-label', placeholder);
  const list = el('div', { className: 'mi-list' });
  const fill = () => list.replaceChildren(...show(input.value.trim()));
  input.addEventListener('input', fill);
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (input.value.trim()) list.querySelector('[role=menuitem]')?.click();
  });
  fill();
  return [el('div', { className: 'mi-f' }, input), list];
};
const has = (name, q) => name.toLowerCase().includes(q.toLowerCase());

function pickProject(m, d) {
  const home = d.workspaces.find((w) => w.id === d.workspace);
  // The label on a task was the way to its project, and still is: the first thing in the list.
  const link = d.open && at?.from?.matches?.('[data-step=move]') ? [el('a', { className: 'mi-i', href: d.open.href, role: 'menuitem' }, icon('go'), el('span', { textContent: `Open ${d.open.name}` })), line()] : [];
  draw('Move to a project', ...link, ...finder('Find a project', 60, (q) => {
    const rows = d.workspaces.flatMap((w) => {
      const kids = w.projects.filter((p) => !q || has(p.name, q));
      // The workspace itself: no project.
      const self = !q || has(w.name, q);
      if (!kids.length && !self) return [];
      return [...(self ? [row(w.name, tile(w.id), () => run({ m, do: 'move', value: `w${w.id}` }), { on: d.project === `w${w.id}` })] : []), ...kids.map((p) => row(p.name, self ? null : tile(w.id), () => run({ m, do: 'move', value: p.id }), { sub: self, on: d.project === p.id }))];
    });
    const same = d.workspaces.some((w) => w.projects.some((p) => p.name.toLowerCase() === q.toLowerCase()));
    if (q && d.create && home && !same) rows.push(row(`Create “${q}” in ${home.name}`, 'plus', () => run({ m, do: 'move', create: q })));
    return rows.length ? rows : [el('p', { className: 'mi-none', textContent: 'No project by that name' })];
  }));
}

function pickTags(m, d) {
  draw('Tags', ...finder(d.create ? 'Find or add a tag' : 'Find a tag', 40, (q) => {
    const rows = d.tags.filter((t) => !q || has(t.name, q)).sort((a, b) => b.on - a.on).map((t) => row(t.name, 'tag', () => run({ m, do: 'tag', value: t.id, on: !t.on }), { on: t.on }));
    if (q && d.create && !d.tags.some((t) => t.name.toLowerCase() === q.toLowerCase())) rows.push(row(`Create “${q}”`, 'plus', () => run({ m, do: 'tag', create: q })));
    return rows.length ? rows : [el('p', { className: 'mi-none', textContent: 'No tag by that name' })];
  }));
}

function pickLook(m, d) {
  const grid = (cls, list) => el('div', { className: `mi-grid ${cls}` }, ...list);
  const colour = Object.entries(d.colours).map(([k, v]) => {
    const b = el('button', { type: 'button', className: `mi-c${d.colour === k || d.colour === v ? ' on' : ''}`, title: k, onclick: () => (close(), run({ m, do: 'look', colour: k })) });
    b.style.background = v;
    b.setAttribute('aria-label', k);
    return b;
  });
  const icons = Object.entries(d.icons).map(([k, v]) => {
    const b = el('button', { type: 'button', className: `mi-ic${d.icon === k ? ' on' : ''}`, title: k.replace('-', ' '), onclick: () => (close(), run({ m, do: 'look', icon: k })) });
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${v}</svg>`;
    b.setAttribute('aria-label', k.replace('-', ' '));
    return b;
  });
  draw('Icon and colour', grid('mi-cs', colour), line(), grid('mi-ics', icons));
}

function goes(m, d) {
  const g = d.goes || {};
  const pick = (label, name, options, value) => {
    const s = el('select', { name }, ...options.map(([v, t]) => el('option', { value: v, textContent: t, selected: String(v) === String(value ?? '') })));
    return el('label', {}, el('span', { textContent: label }), s);
  };
  const owner = d.people.find((p) => p.owner);
  const f = el('form', { className: 'mi-form' },
    pick('New tasks go to', 'assign_to', [['agent', 'An agent'], ['person', 'A person'], ['either', 'An agent or a person']], g.assign_to),
    pick('Lead', 'default_owner', [['', owner?.name || 'Account owner'], ...d.people.filter((p) => !p.owner).map((p) => [p.id, p.name])], g.default_owner_id),
    pick('Done by', 'default_worker', [['', d.agents[0]?.name || 'The assistant'], ...d.agents.slice(1).map((a) => [`agent:${a.id}`, a.name]), ...d.people.map((p) => [`user:${p.id}`, p.name])], g.default_worker),
    el('button', { className: 'btn primary', textContent: 'Save' }));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(f));
    close();
    run({ m, do: 'goes', ...v });
  });
  draw('Who new tasks go to', f);
}

// --- Adding ----------------------------------------------------------------------------------------------
// The name is typed where the new one will be: at the end of the sidebar's list, else in a box by the +.
function typeNew(list, sub, label, save) {
  const input = el('input', { className: 'mi-in', placeholder: label, maxLength: 60, autocomplete: 'off' });
  input.setAttribute('aria-label', label);
  const holder = el('div', { className: `mi-new${sub ? ' mi-newsub' : ''}` }, input);
  let over = false;
  const end = (keep) => {
    if (over) return;
    over = true;
    const v = input.value.trim();
    holder.remove();
    if (keep && v) save(v);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      end(e.key === 'Enter');
    }
  });
  input.addEventListener('blur', () => end(true));
  list.hidden = false;
  list.append(holder);
  holder.scrollIntoView({ block: 'nearest' });
  input.focus();
}
function addProject(d, ws, from) {
  close();
  const save = (v) => run({ m: 'project:', do: 'add', value: v, workspace: ws });
  const list = $(`.side [data-ws-id="${ws}"] .mi-kids`);
  if (list?.parentElement.offsetParent && from?.closest?.('.side')) return typeNew(list, true, 'New project', save);
  box(from, 'New project', save);
}
function box(from, label, save) {
  at = { from, rect: from.getBoundingClientRect() };
  const f = field('', label, save);
  $('input', f).placeholder = label;
  if (phone()) f.append(el('button', { className: 'btn primary', textContent: 'Add' }));
  draw(label, f);
}

document.addEventListener('submit', async (e) => {
  const f = e.target.closest?.('form[data-add-task]');
  if (!f) return;
  e.preventDefault();
  const input = f.elements.value;
  const value = input.value.trim();
  if (!value || f.dataset.busy) return input.focus();
  f.dataset.busy = '1';
  const ok = await run({ m: 'task:', do: 'add', project: f.dataset.addTask, value, worker: f.elements.worker.value });
  delete f.dataset.busy;
  if (ok) {
    input.value = '';
    input.focus();
  }
});

// --- Clicks, right-clicks, keys --------------------------------------------------------------------------
function thing(node) {
  const task = node.closest('a[data-task]:not([data-reply])');
  if (task) return [`task:${task.dataset.task}`, task];
  const r = node.closest('[data-m]');
  return r ? [r.dataset.m, r] : null;
}
document.addEventListener('contextmenu', (e) => {
  if (e.shiftKey || !(e.target instanceof Element) || e.target.closest('input, textarea, [contenteditable]') || String(getSelection())) return;
  const t = thing(e.target);
  if (!t) return;
  e.preventDefault();
  const from = t[1].querySelector('[data-menu]') || t[1];
  open(t[0], from, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY });
});
document.addEventListener('click', (e) => {
  if (!(e.target instanceof Element)) return;
  const b = e.target.closest('[data-menu], [data-add], [data-fold], [data-restore], [data-pick], [data-title]');
  if (!b || e.target.closest('.mi-in')) return;
  if (b.dataset.title) {
    if (phone() || String(getSelection())) return;
    return typeOver(b, b.textContent, (v) => run({ m: b.dataset.title, do: 'rename', value: v }));
  }
  e.preventDefault();
  if (b.dataset.restore) return void run({ m: b.dataset.restore, do: 'restore' });
  if (b.dataset.fold) return fold(b);
  if (b.dataset.menu) return void (at?.from === b ? close() : open(b.dataset.menu, b, b.getBoundingClientRect()));
  if (b.dataset.pick) return void open(b.dataset.pick, b, b.getBoundingClientRect(), b.dataset.step);
  if (b.dataset.add === 'project') return addProject(null, b.dataset.in, b);
  const save = (v) => run({ m: 'workspace:', do: 'add', value: v });
  const list = b.closest('.side') && $('.side [data-order="workspace"]');
  if (list) typeNew(list, false, 'New workspace', save);
  else box(b, 'New workspace', save);
});
document.addEventListener('keydown', (e) => {
  if (panel?.contains(e.target)) {
    const items = [...panel.querySelectorAll('[role=menuitem]')];
    const i = items.indexOf(document.activeElement);
    const next = { ArrowDown: i + 1, ArrowUp: i < 0 ? items.length - 1 : i - 1, ...(i >= 0 ? { Home: 0, End: items.length - 1 } : {}) }[e.key];
    // The list behind has its own arrow keys (app.js): these are the menu's.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      close({ focus: true });
    } else if (e.key === 'Tab' && items.length && document.activeElement === items[e.shiftKey ? 0 : items.length - 1]) {
      // Out of the menu: it closes, and Tab carries on from the button that opened it.
      close({ focus: true });
    } else if (next != null && items.length && !e.target.matches('select')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      items[(next + items.length) % items.length].focus();
    }
    return;
  }
  // Alt and an arrow move a workspace or project up or down, as dragging does.
  const r = e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && e.target.closest?.('.side .mi-row[data-m]');
  if (!r) return;
  const item = r.closest('.mi-kids') ? r : r.closest('.mi-ws');
  const to = e.key === 'ArrowUp' ? item.previousElementSibling : item.nextElementSibling;
  if (!to || !item.parentElement.dataset.order) return;
  e.preventDefault();
  to[e.key === 'ArrowUp' ? 'before' : 'after'](item);
  e.target.focus();
  saveOrder(item.parentElement);
});

// Which workspaces are unfolded is this device's own (a cookie, so the page draws it right first time).
function fold(b) {
  const open = b.getAttribute('aria-expanded') !== 'true';
  b.setAttribute('aria-expanded', String(open));
  b.closest('.mi-ws').querySelector('.mi-kids').hidden = !open;
  const ids = [...document.querySelectorAll('.side [data-fold][aria-expanded="true"]')].map((x) => x.dataset.fold);
  document.cookie = `${$('.side').dataset.openCookie}=${ids.join('.')}; Path=/; Max-Age=31536000; SameSite=Lax`;
}

// --- Dragging the sidebar's order ------------------------------------------------------------------------
const itemOf = (node) => {
  const r = node.closest?.('.side .mi-row[data-m]');
  const item = r && (r.closest('.mi-kids') ? r : r.closest('.mi-ws'));
  return item?.parentElement.dataset.order ? item : null;
};
const saveOrder = (list) => run({ m: `${list.dataset.order}:`, do: 'order', ids: [...list.children].map((c) => (c.dataset.wsId ? c.dataset.wsId : c.dataset.m?.split(':')[1])).filter(Boolean) });
let dragged = null;
let before = '';
document.addEventListener('dragstart', (e) => {
  dragged = e.target instanceof Element ? itemOf(e.target) : null;
  if (!dragged) return;
  before = [...dragged.parentElement.children].indexOf(dragged);
  e.dataTransfer.effectAllowed = 'move';
  requestAnimationFrame(() => dragged?.classList.add('mi-drag'));
});
document.addEventListener('dragover', (e) => {
  if (!dragged) return;
  const over = [...dragged.parentElement.children].find((c) => c.contains(e.target));
  if (!over) return;
  e.preventDefault();
  if (over === dragged) return;
  const r = over.getBoundingClientRect();
  over[e.clientY < r.top + r.height / 2 ? 'before' : 'after'](dragged);
});
document.addEventListener('drop', (e) => dragged && e.preventDefault());
document.addEventListener('dragend', () => {
  if (!dragged) return;
  const item = dragged;
  dragged = null;
  item.classList.remove('mi-drag');
  if ([...item.parentElement.children].indexOf(item) !== before) saveOrder(item.parentElement);
});
