// Tap guard. A decision button (a Needs you answer, Approve, an urgent request's answer)
// ignores a tap that lands while that button has just moved or changed: a card above it growing, an
// urgent card arriving, the page scrolling to show one, or the card swapped for a new question
// under the same finger. A page that moves just as the owner taps can land the tap on a different
// answer's button, such as "Send the email". A tap is taken only once the button has stayed put, with the same answer,
// for SETTLE_MS (the same settle time the next question of a set already uses). A tap that is
// ignored makes the button pulse, so the next tap is a fresh, deliberate one.

export const SETTLE_MS = 900;
const SELECTOR = 'form.answer button, form.approve button, form.u-answer button';

const marks = new WeakMap(); // button -> { key, says, spot, at }
let joltAt = 0; // the page itself moved everything (a scroll it made to show something)
let downAt = 0;
let inputAt = 0; // the owner's own touch, wheel or key: their scrolling is not a shift
let started = false;

// Where a button sits in the page's layout and what it would send. Scroll is left out on purpose
// (offset chain, not the screen box): the owner scrolling is not a shift; the page scrolling by
// itself is marked with jolt().
function keyOf(b) {
  let x = 0;
  let y = 0;
  for (let n = b; n; n = n.offsetParent) {
    x += n.offsetLeft;
    // Answers pinned to the foot of a long card (position: sticky): offsetTop counts the pinning, so the
    // owner's own scroll would read as a shift. Their place is after what comes before them, and in an area this tall.
    const before = getComputedStyle(n).position === 'sticky' && n.previousElementSibling;
    y += before ? before.offsetTop + before.offsetHeight + (n.closest('.task-top')?.clientHeight || 0) : n.offsetTop;
  }
  const f = b.form;
  return `${x},${y},${b.offsetWidth}x${b.offsetHeight}|${b.name}=${b.value}|${b.textContent}|${f?.action || ''}|${f?.elements?.q?.value ?? ''}`;
}

// Where the layout has it on the screen, scrolling counted and a slide on its way there left out. Its place in the layout can
// change with the button standing still (the room under a card growing or shrinking, rows added above with
// the scroll moved to match): ignoring a tap then made the owner tap a button twice that had never moved.
function spotOf(b) {
  let x = 0;
  let y = -scrollY;
  for (let n = b; n; n = n.offsetParent) {
    x += n.offsetLeft;
    y += n.offsetTop;
  }
  for (let n = b.parentElement; n && n !== document.body; n = n.parentElement) {
    x -= n.scrollLeft;
    y -= n.scrollTop;
  }
  return { x, y };
}
const sameSpot = (a, b) => Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2;
const shown = (b) => b.offsetParent || getComputedStyle(b).position === 'fixed';

// Something scrolled. By the owner: where the buttons are now is just noted. By the page: those it moved have moved.
function scrolled(byPage, at = Date.now()) {
  for (const b of document.querySelectorAll(SELECTOR)) {
    const m = shown(b) && marks.get(b);
    if (!m) continue;
    const spot = spotOf(b);
    if (byPage && !sameSpot(spot, m.spot)) m.at = at;
    m.spot = spot;
  }
}

export function scan(at = Date.now()) {
  for (const b of document.querySelectorAll(SELECTOR)) {
    if (!shown(b)) continue;
    const key = keyOf(b);
    const m = marks.get(b);
    if (m?.key === key) continue;
    const says = key.slice(key.indexOf('|')) + b.offsetWidth; // what it would send, whatever its place
    const spot = spotOf(b);
    const still = m && m.says === says && sameSpot(spot, m.spot);
    marks.set(b, { key, says, spot, at: still ? m.at : m || started ? at : 0 });
  }
}

// The page moved everything under the finger by itself (e.g. scrolled to show a new urgent card).
export function jolt(at = Date.now()) {
  joltAt = at;
}

// When this button last moved or changed (0: it has been where it is since the page loaded).
export function movedAt(b) {
  return Math.max(marks.get(b)?.at || 0, joltAt);
}

export function settled(b, tapAt = Date.now()) {
  return tapAt - movedAt(b) >= SETTLE_MS;
}

function pulse(b) {
  b.classList.remove('settling');
  void b.offsetWidth;
  b.classList.add('settling');
  setTimeout(() => b.classList.remove('settling'), 600);
}

export function initTapGuard() {
  if (started) return;
  scan();
  started = true;
  // Measured only when something changes (no timer: nothing runs while the page is still), at most
  // once a frame. The tap itself measures again, so a change not yet measured still counts.
  let queued = false;
  const soon = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      scan();
    });
  };
  new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  document.addEventListener('load', soon, true);
  document.addEventListener('transitionend', soon, true);
  document.addEventListener('animationend', (e) => e.target.classList?.contains('settling') || soon(), true);
  document.addEventListener('toggle', soon, true);
  // A resize that moved nothing is no shift; one that did is seen by the scan.
  addEventListener('resize', soon);
  // A scroll the owner did not make (the page keeping rows in place, bringing a card into view)
  // moves the buttons in that area under a still finger, though their place in the layout is the same.
  for (const type of ['touchstart', 'touchmove', 'wheel', 'keydown', 'pointerdown']) document.addEventListener(type, () => (inputAt = Date.now()), { capture: true, passive: true });
  document.addEventListener('scroll', (e) => {
    const area = e.target === document ? document.documentElement : e.target;
    if (area.querySelector?.(SELECTOR)) scrolled(Date.now() - inputAt >= 1000);
  }, { capture: true, passive: true });
  document.fonts?.ready?.then(soon);
  // The moment the finger goes down counts: what moved just before it, or between it and the lift.
  document.addEventListener('pointerdown', () => {
    scan();
    downAt = Date.now();
  }, true);
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.(SELECTOR);
    if (!b) return;
    // A key press (Enter/Space) can't be a finger landing on something that moved.
    if (e.detail === 0) return;
    scan();
    const tapAt = downAt && Date.now() - downAt < 2000 ? downAt : Date.now();
    if (settled(b, tapAt) && movedAt(b) <= tapAt) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    pulse(b);
  }, true);
}
