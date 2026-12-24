import { timed } from './net.js';
// The browser tab's title starts with what needs the owner and the model usage left, e.g.
// "(2) 38% · Upgrade One Drive · TechTeamUp", so a glance at the tab says when to come back.
// The count is the sidebar Tasks count (needs you + ready for review, not snoozed)
// and the figure is the sidebar usage figure, so the tab never disagrees with the page.
// The server renders the same prefix into the first title; this keeps it current, including
// while the tab sits in the background (the live stream sleeps then, so this asks on its own).
const POLL_MS = 30_000;
const prefix = (n, left) => `${n ? `(${n}) ` : ''}${left != null ? `${left}% · ` : ''}`;
const num = (x) => (x === '' || x == null || !Number.isFinite(Number(x)) ? null : Number(x));

const root = document.documentElement;
let needs = num(root.dataset.tabNeeds) || 0;
let left = num(root.dataset.tabLeft);
// The page's own title, without the prefix the server put in front of it.
let base = document.title.startsWith(prefix(needs, left)) ? document.title.slice(prefix(needs, left).length) : document.title;

// A page put out of sight under a voice call (public/call.js): the tab shows the frame's title instead.
let frozen = false;
export function freezeTabTitle() { frozen = true; }

function render() {
  if (frozen) return;
  const t = prefix(needs, left) + base;
  if (document.title !== t) document.title = t;
}

// The page's own title, without the prefix.
export const pageTitle = () => base;

// A new page title (a task opened in the pane): the prefix stays in front of it.
export function setPageTitle(title) {
  base = String(title || '');
  render();
}

// New figures from any refresh: n = tasks needing the owner, l = usage left (null: no reading).
export function setTabFigures({ n, l } = {}) {
  if (n !== undefined) needs = num(n) || 0;
  if (l !== undefined) left = num(l);
  render();
}

let busy = false;
export async function refreshTabTitle() {
  if (busy || frozen) return;
  busy = true;
  try {
    const r = await timed('/api/tab', { headers: { Accept: 'application/json' } });
    if (r.ok) {
      const d = await r.json();
      setTabFigures({ n: d.needs, l: d.left });
    }
  } catch {
    /* offline or restarting: the next tick tries again */
  } finally {
    busy = false;
  }
}

export function initTabTitle() {
  // Signed out (the sign-in page) there is nothing to count.
  if (!('tabNeeds' in root.dataset)) return;
  render();
  refreshTabTitle(); // a page rendered before the usage reading came in (just after a restart) gets it now
  // Hidden tabs keep asking: that is when the title matters. Browsers slow background timers
  // to about once a minute, which is fine for a title.
  setInterval(refreshTabTitle, POLL_MS);
  document.addEventListener('visibilitychange', refreshTabTitle);
}
