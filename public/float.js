// Floating panels (popovers, menus, cards) open in the browser's top layer.
//
// Each panel sits inside a <details> whose <summary> opens it. Left where it is in the page, a
// panel is painted inside whatever layer its parent makes: the sidebar foot and the top bar are
// sticky, so the usage detail and the account menu were trapped under the column resize handle,
// the Ask box and the Feedback tab however high their own z-index. A panel marked `popover` is
// shown in the top layer instead, above everything on the page, and placed here beside what
// opened it: on its preferred side, flipped when that side has no room, kept inside the screen
// and given a scroll when the screen is shorter than the panel.
//
// PLACES: what a panel does by default is drop below its summary, right edges lined up.
const GAP = 4;
const EDGE = 8;
const PLACES = [
  // Sidebar foot: open upwards from the figure / Account, left edges lined up.
  { match: '.side-foot details', side: 'above', align: 'start' },
  // Top bar: hang from the bar's own bottom right corner (the figure sits mid-bar).
  { match: '.top details.usage', side: 'below', align: 'end', anchor: (d) => d.closest('.top'), inset: 12 },
  // Send later: above the clock, its right edge just past Send.
  { match: 'details.later', side: 'above', align: 'end', gap: 12, dx: 46 },
  // A task's cost card: just under its figure.
  { match: 'details[data-usage-pop]', side: 'below', align: 'end', gap: 6 },
];

const placeOf = (d) => PLACES.find((p) => d.matches(p.match)) || { side: 'below', align: 'end' };

// Puts a top-layer panel next to a box: rect = the box it belongs to (a summary, a chip).
export function place(panel, rect, opts = {}) {
  const { side = 'below', align = 'end', gap = GAP, dx = 0, inset = 0 } = opts;
  const s = panel.style;
  s.maxHeight = '';
  s.left = s.top = s.right = s.bottom = 'auto';
  const w = panel.offsetWidth;
  const h = panel.offsetHeight;
  const roomAbove = rect.top - gap - EDGE;
  const roomBelow = innerHeight - rect.bottom - gap - EDGE;
  // The preferred side unless it doesn't fit and the other side has more room.
  let up = side === 'above';
  if (up && h > roomAbove && roomBelow > roomAbove) up = false;
  else if (!up && h > roomBelow && roomAbove > roomBelow) up = true;
  const room = Math.max(80, up ? roomAbove : roomBelow);
  if (h > room) s.maxHeight = `${room}px`;
  const top = up ? rect.top - gap - Math.min(h, room) : rect.bottom + gap;
  const want = align === 'start' ? rect.left + inset : rect.right - inset + dx - w;
  s.left = `${Math.round(Math.max(EDGE, Math.min(want, innerWidth - w - EDGE)))}px`;
  s.top = `${Math.round(Math.max(EDGE, top))}px`;
}

const panelOf = (d) => d.querySelector(':scope > [popover]');

export function show(d) {
  const panel = panelOf(d);
  const summary = d.querySelector(':scope > summary');
  if (!panel || !summary || !d.isConnected) return;
  if (!panel.matches(':popover-open')) {
    try {
      panel.showPopover();
    } catch {
      return; // a browser without popovers keeps the panel in the page
    }
  }
  const p = placeOf(d);
  const anchor = (p.anchor && p.anchor(d)) || summary;
  place(panel, anchor.getBoundingClientRect(), p);
}

function hide(d) {
  const panel = panelOf(d);
  if (panel?.matches(':popover-open')) panel.hidePopover();
}

// Re-places every open panel (the window was resized, the page under it scrolled).
function replace() {
  for (const d of document.querySelectorAll('details[open]')) if (panelOf(d)) show(d);
}

export function initFloats() {
  document.addEventListener(
    'toggle',
    (e) => {
      const d = e.target;
      if (!(d instanceof HTMLDetailsElement) || !panelOf(d)) return;
      if (d.open) show(d);
      else hide(d);
    },
    true,
  );
  addEventListener('resize', replace);
  // The page (or a list) scrolled under an open panel; a scroll inside the panel itself is the
  // reader moving through it and must not re-place it.
  document.addEventListener('scroll', (e) => !(e.target instanceof Element && e.target.closest('[popover]')) && replace(), { passive: true, capture: true });
}
