// Live updates patch the page in place instead of rebuilding it: only what changed is
// touched, so the owner's place is kept. Scroll positions (page, list, thread, any long
// box), focus, open sections, expanded steps and typed text all stay as they were.
// Anything else the page puts on a server-drawn part (a class not in OWN_CLASSES, an attribute not in OWN_ATTRS,
// changed words) is wiped
// by the next patch: remember it by the item id and put it back after each redraw (keepSure in later.js).

// Classes the page adds itself (selected row, expanded steps, the fade on a long box).
// can-send, has-files, dropping and sending belong to a message box (the question panel's answer box is patched live).
// recording, has-mic and uploading belong to a message box too: a live update mid-recording took the recording
// bar and state off the screen while the microphone ran on.
// acting: a decision form whose tap is on its way: it keeps the state the page gave it
// (buttons off) until the answer is back, so a refresh can't hand the same buttons back meanwhile.
// more-below: a card's "More to read" hint, measured on the page (moreBelow in app.js).
// away: a card that left as it was answered (answer.js), until the server's list has caught up.
const OWN_CLASSES = ['more-below', 'sel', 'all', 'up', 'more', 'long', 'can-send', 'has-files', 'dropping', 'sending', 'recording', 'has-mic', 'uploading', 'acting', 'resizing', 'away'];
// Attributes the page adds itself (the server never sends inline styles; the page sizes decision boxes).
// data-fit: the status tabs on two rows (tabsfit.js). Wiped, the row went back to one that scrolls until a count changed.
// data-away: which card it was that left (answer.js).
// data-hold: a part someone is typing in, which stays until they leave it (an urgent request's card, app.js).
const OWN_ATTRS = ['data-fit', 'data-fade', 'data-hold', 'data-away', 'style', 'aria-expanded'];

// Task rows and cards are matched by their task, so a row that moves keeps its node.
// data-key names a part that can't have an id (the same card shown in two places).
const keyOf = (n) => (n.nodeType !== 1 ? null : n.dataset.task ? `${n.tagName}:${n.dataset.task}:${n.hasAttribute('data-reply')}` : n.dataset.key ? `=${n.dataset.key}` : n.id ? `#${n.id}` : null);

// The box being typed in keeps its node whatever comes, goes or moves beside it: built again or taken out
// and put back, it loses the focus (and a phone its keyboard) or the words in it. So the part of the page
// holding it is matched to the part of the new html holding the same box, as if it had an id.
const FIELD = 'textarea, input';
const inUse = (a) => {
  const f = document.activeElement;
  return f && f !== a && a.contains(f) && f.matches(FIELD) ? f : null;
};
const sameBox = (f, x) => x.tagName === f.tagName && x.name === f.name && (x.getAttribute('form') || x.closest('form')?.getAttribute('action')) === (f.getAttribute('form') || f.closest('form')?.getAttribute('action'));
function keysFor(a, b) {
  const f = inUse(a);
  const mine = f && [...a.children].find((n) => n.contains(f));
  if (!mine || keyOf(mine)) return keyOf;
  const next = [...b.children].find((n) => !keyOf(n) && n.nodeName === mine.nodeName && [...(n.matches(FIELD) ? [n] : n.querySelectorAll(FIELD))].some((x) => sameBox(f, x)));
  return next ? (n) => (n === mine || n === next ? '*in use' : keyOf(n)) : keyOf;
}
// Moved without leaving the page where the browser can (focus, a live browser's frame and a playing voice
// note all carry on); older ones take it out and put it back, and keepFocus gives the focus back.
const place = (a, n, before) => (a.moveBefore && a.isConnected && n.isConnected ? a.moveBefore(n, before) : a.insertBefore(n, before));

function patchAttrs(a, b) {
  for (const { name, value } of [...b.attributes]) {
    if (a.tagName === 'DETAILS' && name === 'open') continue;
    if (name === 'class') {
      const v = [...new Set([...value.split(/\s+/).filter(Boolean), ...OWN_CLASSES.filter((c) => a.classList.contains(c))])].join(' ');
      if (a.getAttribute('class') !== v) a.setAttribute('class', v);
    } else if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
  for (const { name } of [...a.attributes]) {
    if (b.hasAttribute(name) || OWN_ATTRS.includes(name) || (a.tagName === 'DETAILS' && name === 'open')) continue;
    if (name === 'class') {
      const kept = OWN_CLASSES.filter((c) => a.classList.contains(c)).join(' ');
      if (kept) a.setAttribute('class', kept);
      else a.removeAttribute('class');
    } else a.removeAttribute(name);
  }
}

export function patchNode(a, b) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) a.nodeValue = b.nodeValue;
    return;
  }
  // Parts the page fills itself (an answer box's attached files, its warning) are left alone.
  if (a.hasAttribute('data-keep') && b.hasAttribute?.('data-keep')) return;
  // A decision form whose tap is on its way stays as it is (see OWN_CLASSES).
  if (a.classList.contains('acting')) return;
  // A card that left as it was answered asks something else now: it is back.
  if (a.hasAttribute('data-away') && (b.querySelector?.('input[name="card"]')?.value || '') !== a.dataset.away) {
    a.classList.remove('away');
    a.removeAttribute('data-away');
  }
  patchAttrs(a, b);
  if (b.__same) return; // came just as it was last time (steady.js)
  // A text box keeps what is typed; a toggle the owner has opened keeps its own label.
  if (a.tagName === 'TEXTAREA' || a.classList.contains('up')) return;
  patchChildren(a, b);
}

// Nodes the page adds itself (data-own, e.g. a voice note's recording bar) stay where they are.
const own = (n) => n.nodeType === 1 && n.hasAttribute('data-own');
const held = (n) => n.nodeType === 1 && (n.hasAttribute('data-hold') || n.hasAttribute('data-away') || !!n.querySelector('[data-hold]'));

function patchChildren(a, b) {
  // Why an answer didn't go (answer.js) belongs to the card it was for.
  for (const x of [...a.children]) if (x.dataset.for != null && x.dataset.for !== (b.querySelector('input[name="card"]')?.value || '')) x.remove();
  // A keyed node the new html no longer has goes first, so it never stands in the way of the
  // nodes after it (they would be built again instead of patched, losing what the page holds).
  const key = keysFor(a, b);
  const keys = new Set([...b.childNodes].map(key).filter(Boolean));
  // A part being typed in that the new html no longer has: left where it is until they leave it.
  const stays = (n) => own(n) || (!!key(n) && !keys.has(key(n)) && held(n));
  for (const x of [...a.childNodes]) if (key(x) && !keys.has(key(x)) && !stays(x)) x.remove();
  let cur = a.firstChild;
  for (const nb of [...b.childNodes]) {
    while (cur && stays(cur)) cur = cur.nextSibling;
    const k = key(nb);
    let match = null;
    if (k) {
      for (let x = cur; x; x = x.nextSibling) if (key(x) === k) { match = x; break; }
    } else if (cur && !key(cur) && cur.nodeType === nb.nodeType && cur.nodeName === nb.nodeName) match = cur;
    if (match) {
      if (match !== cur) place(a, match, cur);
      patchNode(match, nb);
      cur = match.nextSibling;
    } else {
      a.insertBefore(nb, cur);
    }
  }
  while (cur) {
    const next = cur.nextSibling;
    if (!stays(cur)) cur.remove();
    cur = next;
  }
}

function keepFocus(fn) {
  const had = document.activeElement;
  fn();
  if (had && had !== document.body && had.isConnected && document.activeElement !== had) had.focus({ preventScroll: true });
}

// Keep the task rows on screen where they were. A changed task can move to a new place in
// the list; the rows around it stay put, rather than the view following the one that moved.
export const scrollerOf = (el) => {
  for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
    const o = getComputedStyle(e).overflowY;
    if ((o === 'auto' || o === 'scroll') && e.scrollHeight > e.clientHeight) return e;
  }
  return document.scrollingElement;
};
export function holdRows(container, fn) {
  const seen = new Map();
  for (const el of container.querySelectorAll('[data-task]')) {
    if (!el.offsetParent) continue;
    const t = el.getBoundingClientRect().top;
    if (t >= 0 && t < innerHeight) seen.set(el, t);
  }
  fn();
  // Most rows moved by the same amount (or none): that is the shift to undo.
  const shifts = new Map();
  for (const [el, t] of seen) if (el.isConnected && el.offsetParent) {
    const d = Math.round(el.getBoundingClientRect().top - t);
    shifts.set(d, (shifts.get(d) || 0) + 1);
  }
  const [shift] = [...shifts].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))[0] || [0];
  if (shift) scrollerOf(container).scrollTop += shift;
}

// Make el's contents match html.
export function morph(el, html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  morphTo(el, t.content);
}
export const morphTo = (el, fresh) => keepFocus(() => patchChildren(el, fresh));

// Make el itself match html (one element).
export function morphOuter(el, html) {
  const t = document.createElement('template');
  t.innerHTML = html;
  const fresh = t.content.firstElementChild;
  if (!fresh || fresh.tagName !== el.tagName) return el.replaceWith(t.content);
  keepFocus(() => patchNode(el, fresh));
}
