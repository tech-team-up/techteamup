import { timed } from './net.js';
import { show } from './float.js';
import { setTabFigures } from './tabtitle.js';
// Keeps the model-usage indicator (above Account) current: once on load, every minute
// while the page is visible, and when the page comes back into view. The server renders
// the markup, so this only swaps it in, keeping an open detail open.
const swap = (html) => {
  for (const el of document.querySelectorAll('[data-usage]')) {
    const t = document.createElement('template');
    t.innerHTML = String(html || '').trim();
    const next = t.content.firstElementChild;
    if (!next) continue;
    // Keep an open detail open, but only onto a real figure: with no reading the server sends
    // an empty hidden placeholder (no summary), and opening that fired a toggle with nothing to
    // measure (error #170).
    if (el.open && next.querySelector(':scope > summary')) {
      next.open = true; // its toggle shows and places the detail again (public/float.js)
    }
    el.replaceWith(next);
    if (next.open) show(next);
  }
};

let busy = false;
export async function refreshUsage() {
  if (busy || document.hidden || !document.querySelector('[data-usage]')) return;
  busy = true;
  try {
    const r = await timed('/api/usage', { headers: { Accept: 'application/json' } });
    if (r.ok) {
      const d = await r.json();
      swap(d.html);
      if ('left' in d) setTabFigures({ l: d.left }); // the tab title shows the same figure
    }
  } catch {
    /* offline or restarting: the next tick tries again */
  } finally {
    busy = false;
  }
}

export function initUsage() {
  refreshUsage();
  setInterval(refreshUsage, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshUsage();
  });
  // Tap or click outside closes the open detail, like the account menu.
  document.addEventListener('click', (e) => {
    for (const d of document.querySelectorAll('details.usage[open]')) if (!d.contains(e.target)) d.open = false;
  });
}
