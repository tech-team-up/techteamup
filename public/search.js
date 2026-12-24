// Search from anywhere. Ctrl/Cmd-K or "/" (or the search box / magnifier) opens one box
// over the page; results come as each letter is typed: tasks, projects, processes, routines,
// workspaces and pages, matched in titles and everything written in them, typos and part-words
// included (src/search.js). Up/Down pick, Enter opens (with Ctrl/Cmd in a new tab), Esc closes. On a
// phone it fills the screen and Back closes it. The Find page (/search) is the same search on a
// page of its own, with every result.
import { resultsHtml } from './searchrows.js';
import { timed } from './net.js';

const wide = () => matchMedia('(min-width: 1100px)').matches;
// The search box's key hint reads the Mac way on a Mac.
if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) document.documentElement.classList.add('is-mac');
const ICON_SEARCH = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
const ICON_BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m6-6-6 6 6 6"/></svg>';
const ICON_CLEAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';

// Answers already had, by limit and words, so going back over a word shows its results at once.
const answers = new Map();
const remember = (k, d) => {
  answers.set(k, d);
  if (answers.size > 80) answers.delete(answers.keys().next().value);
};

// A box and the list of results under it, kept in step as the owner types. One request at a time:
// while one is out, the newest words wait and go as soon as it is back, so the list follows the
// typing without a queue of stale answers.
function liveList({ input, list, limit, all = false, idp, onWords = () => {} }) {
  let sel = -1;
  let busy = false;
  let waiting = null;
  const options = () => [...list.querySelectorAll('[role=option]')];
  function select(i, scroll = true) {
    const o = options();
    if (!o.length) {
      sel = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    sel = (i + o.length) % o.length;
    o.forEach((el, n) => el.setAttribute('aria-selected', n === sel ? 'true' : 'false'));
    input.setAttribute('aria-activedescendant', o[sel].id);
    if (scroll) o[sel].scrollIntoView({ block: 'nearest' });
  }
  function render(d, q) {
    list.innerHTML = resultsHtml(d, { q, all, idp });
    list.scrollTop = 0;
    select(0, false);
    list.dataset.state = d.empty ? 'empty' : d.results.length ? 'results' : 'none';
  }
  async function go(q) {
    const key = `${limit}|${q}`;
    const had = answers.get(key);
    if (had) {
      render(had, q);
      if (!had.fresh) {
        waiting = null; // what was asked before these words no longer matters
        return;
      }
    }
    if (busy) {
      waiting = q;
      return;
    }
    busy = true;
    try {
      // A stalled connection gives up after a few seconds: the next letter typed asks again.
      const r = await timed(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}${all ? '&all=1' : ''}${tagParam()}`, { headers: { Accept: 'application/json' }, cache: 'no-store' }, 8000);
      if (r.ok) {
        const d = await r.json();
        // The empty box (recent tasks) changes as tasks are opened: shown at once next time, and asked again.
        remember(key, d.empty ? { ...d, fresh: true } : d);
        // Only the answer for what is in the box now is shown (an older one would undo newer letters).
        if (input.value.trim() === q) render(d, q);
      }
    } catch {
      // No connection for a moment: the next letter typed asks again.
    } finally {
      busy = false;
      if (waiting != null) {
        const next = waiting;
        waiting = null;
        go(next);
      }
    }
  }
  const run = () => {
    const q = input.value.trim();
    onWords(q);
    go(q);
  };
  input.addEventListener('input', run);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select(sel + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      const o = options()[sel];
      if (!o) return; // the Find page's form then shows every result for the words
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) window.open(o.href, '_blank', 'noopener');
      else o.click();
    } else if ((e.key === 'Home' || e.key === 'End') && e.ctrlKey) {
      e.preventDefault();
      select(e.key === 'Home' ? 0 : -1);
    }
  });
  // The pointer picks the row it moves over (not a row that scrolls under a still pointer).
  list.addEventListener('pointermove', (e) => {
    const o = e.target.closest?.('[role=option]');
    const i = o ? options().indexOf(o) : -1;
    if (i >= 0 && i !== sel) select(i, false);
  });
  return { run, select };
}

// The workspace filter in force carries into the Find page only (the box over the page looks everywhere).
const tagParam = () => {
  if (location.pathname !== '/search') return '';
  const t = new URLSearchParams(location.search).get('tags');
  return t ? `&tags=${encodeURIComponent(t)}` : '';
};

// --- The box over the page ------------------------------------------------------------------------
let dlg = null;
let box = null;
let pushed = false; // a phone's Back closes the box: it has its own history entry while open
let backing = false;
let leaving = false; // opening a result on a phone replaces that entry instead

function build() {
  dlg = document.createElement('dialog');
  dlg.className = 'pal';
  dlg.setAttribute('aria-label', 'Search');
  dlg.innerHTML = `<div class="pal-box">
<div class="pal-in"><button type="button" class="pal-back" aria-label="Close search">${ICON_BACK}</button><span class="pal-glass">${ICON_SEARCH}</span><input type="search" class="pal-q" placeholder="Search tasks, projects and notes" aria-label="Search" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-autocomplete="list"><button type="button" class="pal-clear" aria-label="Clear" hidden>${ICON_CLEAR}</button></div>
<div class="pal-list sr-list" id="pal-list" role="listbox" aria-label="Results"></div>
</div>`;
  document.body.append(dlg);
  const input = dlg.querySelector('.pal-q');
  const list = dlg.querySelector('.pal-list');
  const clear = dlg.querySelector('.pal-clear');
  box = { input, list, live: liveList({ input, list, limit: 20, idp: 'pal', onWords: (q) => (clear.hidden = !q) }) };
  clear.addEventListener('click', () => {
    input.value = '';
    box.live.run();
    input.focus();
  });
  dlg.querySelector('.pal-back').addEventListener('click', () => dlg.close());
  // A click on the dim area round the box closes it.
  dlg.addEventListener('click', (e) => e.target === dlg && dlg.close());
  dlg.addEventListener('close', () => {
    document.documentElement.classList.remove('pal-open');
    if (pushed && !leaving) {
      backing = true;
      history.back();
    }
    pushed = false;
    leaving = false;
  });
  list.addEventListener('click', (e) => {
    const a = e.target.closest('a.sr');
    if (!a) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return dlg.close();
    if (pushed) {
      // On a phone: the result takes the box's place in history, so Back from it returns to the page.
      e.preventDefault();
      leaving = true;
      dlg.close();
      location.replace(a.href);
      return;
    }
    dlg.close(); // on a wide screen a task opens in the pane beside the list (app.js)
  });
}

// The last words searched for, kept for this tab: opened again, the box has them and their results, all
// selected, so typing starts afresh.
const lastWords = () => { try { return sessionStorage.getItem('q') || ''; } catch { return ''; } };
export function openSearch(words = '') {
  if (!dlg) {
    build();
    dlg.addEventListener('close', () => { try { sessionStorage.setItem('q', box.input.value.trim()); } catch { /* private mode */ } });
  }
  if (!dlg.open) {
    box.input.value = words || lastWords();
    dlg.showModal();
    document.documentElement.classList.add('pal-open');
    if (!wide()) {
      history.pushState({ ...(history.state || {}), search: true }, '');
      pushed = true;
    }
  }
  box.input.focus();
  if (words) box.input.setSelectionRange(words.length, words.length);
  else box.input.select();
  box.live.run();
}

// app.js asks this first on Back: true when Back was the box's own (closing it, or its history entry).
export function searchClosesOnPop() {
  if (backing) {
    backing = false;
    return true;
  }
  if (dlg?.open && pushed) {
    pushed = false;
    dlg.close();
    return true;
  }
  return false;
}

// --- Ways in ---------------------------------------------------------------------------------------
function findInput() {
  return document.querySelector('[data-find] input[name=q]');
}
document.addEventListener(
  'keydown',
  (e) => {
    const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
    const k = e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
    if (!k && !(e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey)) return;
    if (dlg?.open) return; // already open: the box keeps the key
    e.preventDefault();
    const find = findInput();
    if (find && find.offsetParent) {
      find.focus();
      find.select();
    } else openSearch();
  },
  true,
);
// The magnifier in the top bar and the search box over the inbox open the box over the page.
document.addEventListener('click', (e) => {
  const t = e.target.closest?.('a[data-search]');
  if (!t || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  openSearch();
});
document.addEventListener('focusin', (e) => {
  const i = e.target.closest?.('form[data-search] input');
  if (!i) return;
  const words = i.value;
  i.value = '';
  i.blur();
  openSearch(words);
});
document.addEventListener('submit', (e) => {
  const f = e.target.closest?.('form[data-search]');
  if (!f) return;
  e.preventDefault();
  openSearch(f.querySelector('input')?.value || '');
});

// --- The Find page: the same search, results as you type, the address kept in step ----------------
{
  const root = document.querySelector('[data-find]');
  const input = findInput();
  const list = root?.querySelector('.find-results');
  if (root && input && list) {
    const live = liveList({
      input,
      list,
      limit: 60,
      all: true,
      idp: 'find',
      onWords: (q) => {
        const u = new URL(location.href);
        if (q) u.searchParams.set('q', q);
        else u.searchParams.delete('q');
        history.replaceState(history.state, '', u.pathname + u.search);
      },
    });
    live.select(0, false);
    // The Enter key with no result picked shows every result for the words (the form).
    if (!input.value) input.focus();
  }
}
