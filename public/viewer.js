// The file viewer. A file opened anywhere in the app (a picture in the chat, a file
// chip in a message, a PDF card, the files under a question or a review, the Files page) opens
// over the page it was opened from, never in a new tab. Getting back is the same everywhere:
// the labelled Back button at the top left, the X at the top right, the phone's or browser's Back, Esc, a tap on the dark
// space around the file, or a swipe down on a picture. Each of them leaves the page exactly as it
// was. Pictures, PDFs, videos and audio show in it; other files download where they are.

import { timed } from './net.js';

const BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
const PREV = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>';
const NEXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>';
const DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-5-5 5 5 5-5M5 20h14"/></svg>';
const CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// What a [data-viewer] element opens.
export function itemOf(el) {
  const src = el.dataset.src || el.getAttribute('href');
  const kind = el.dataset.kind || 'image';
  return { key: el.dataset.fid || src, src: src.replace(/\?download=1$/, ''), kind, name: el.dataset.name || el.getAttribute('aria-label') || '', id: el.dataset.fid || null };
}

// What the Back button says: where it goes back to.
export function backLabel(el) {
  if (/\/files$/.test(location.pathname)) return 'Back to files';
  if (el?.closest?.('[data-task-root]')) return 'Back to task';
  return 'Back';
}

let open = null; // { el, close(fromPop) }
let backing = false; // the viewer itself went back (closed with its button, Esc or a tap)

// The phone's or browser's Back while the viewer is open: closes it, nothing else. True when the
// Back was the viewer's, so the page does nothing more with it.
export function closeOnPop() {
  if (backing) {
    backing = false;
    return true;
  }
  if (!open) return false;
  open.close(true);
  return true;
}

export function openViewer(list, i, { from = null } = {}) {
  if (open) open.close(true, true);
  const opener = from || document.activeElement;
  const el = document.createElement('div');
  el.className = 'viewer';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-modal', 'true');
  el.innerHTML = `<div class="v-bar"><button type="button" class="v-back">${BACK}<span>${esc(backLabel(from))}</span></button><span class="v-title"><span class="v-name"></span><span class="v-count"></span></span><a class="v-dl" download aria-label="Download" title="Download">${DOWN}</a><button type="button" class="v-x" aria-label="Close" title="Close">${CLOSE}</button></div><div class="v-stage"></div><button type="button" class="v-prev" aria-label="Previous file">${PREV}</button><button type="button" class="v-next" aria-label="Next file">${NEXT}</button>`;
  document.body.appendChild(el);
  document.body.classList.add('viewing');
  const stage = el.querySelector('.v-stage');
  const nameEl = el.querySelector('.v-name');
  const countEl = el.querySelector('.v-count');
  const dl = el.querySelector('.v-dl');
  el.classList.toggle('single', list.length < 2);
  let seq = 0;

  const show = (n) => {
    if (n < 0 || n >= list.length) return; // the first and last files are the ends, no wrapping round
    i = n;
    const it = list[i];
    const mine = ++seq;
    el.dataset.kind = it.kind;
    el.setAttribute('aria-label', it.name || 'File');
    nameEl.textContent = it.name || '';
    countEl.textContent = list.length > 1 ? `${i + 1} of ${list.length} files` : '';
    el.classList.toggle('first', i === 0);
    el.classList.toggle('last', i === list.length - 1);
    dl.href = it.id ? `/files/${it.id}?download=1` : it.src;
    dl.hidden = !it.id && !/^\//.test(it.src);
    stage.scrollTop = 0;
    if (it.kind === 'pdf' && it.id) {
      stage.innerHTML = '<div class="v-doc"><p class="v-note">Loading the PDF…</p></div>';
      timed(`/files/${it.id}/pages`, {}, 60_000).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((d) => {
        if (mine !== seq) return;
        if (!d?.pages) {
          stage.innerHTML = `<div class="v-doc"><p class="v-note">This PDF can't be shown here. <a href="/files/${it.id}?download=1" download>Download it</a></p></div>`;
          return;
        }
        countEl.textContent = [list.length > 1 ? `${i + 1} of ${list.length} files` : '', `${d.pages} ${d.pages === 1 ? 'page' : 'pages'}`].filter(Boolean).join(' · ');
        const pages = Array.from({ length: d.shown }, (_, k) => `<img class="v-page" src="/files/${it.id}/page/${k + 1}" alt="Page ${k + 1} of ${d.pages}" loading="${k < 2 ? 'eager' : 'lazy'}" width="1200" height="1600">`).join('');
        const more = d.pages > d.shown ? `<p class="v-note">Showing the first ${d.shown} of ${d.pages} pages. <a href="/files/${it.id}?download=1" download>Download the PDF</a> for the rest.</p>` : '';
        stage.innerHTML = `<div class="v-doc">${pages}${more}</div>`;
        // Each page keeps its own shape once it has loaded (the size above only holds its place).
        stage.querySelectorAll('.v-page').forEach((img) => img.addEventListener('load', () => img.removeAttribute('height'), { once: true }));
      });
    } else if (it.kind === 'video') stage.innerHTML = `<video src="${esc(it.src)}" controls autoplay playsinline></video>`;
    else if (it.kind === 'audio') stage.innerHTML = `<div class="v-audio"><p class="v-note">${esc(it.name)}</p><audio src="${esc(it.src)}" controls autoplay></audio></div>`;
    else {
      stage.innerHTML = `<img src="${esc(it.src)}" alt="${esc(it.name)}">`;
      // A picture that can't be loaded says so, with its link, never a broken-image mark.
      stage.querySelector('img').addEventListener('error', () => {
        if (mine !== seq) return;
        const href = it.id ? `/files/${it.id}?download=1` : it.src;
        stage.innerHTML = `<div class="v-audio"><p class="v-note">This picture can't be shown. <a href="${esc(href)}"${it.id ? ' download' : ' target="_blank" rel="noopener"'}>${it.id ? 'Download it' : 'Open it'}</a></p></div>`;
      }, { once: true });
    }
    // Opened from a thumbnail that only knows the file (a card's strip): its name comes from the app.
    if (!it.name && it.id) {
      timed(`/files/meta?ids=${it.id}`, {}, 15_000).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((d) => {
        const name = d?.[it.id]?.name;
        if (!name) return;
        it.name = name;
        if (mine !== seq) return;
        nameEl.textContent = name;
        el.setAttribute('aria-label', name);
      });
    }
  };

  let closed = false;
  const close = (fromPop = false, quiet = false) => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', key, true);
    stage.querySelectorAll('video, audio').forEach((m) => m.pause());
    el.remove();
    document.body.classList.remove('viewing');
    open = null;
    // Closed with the button, Esc or a tap: the history entry the viewer added goes too, so Back
    // afterwards leaves the task as it always did.
    if (!fromPop && history.state?.viewer) {
      backing = true;
      history.back();
    }
    if (!quiet && opener?.isConnected) opener.focus({ preventScroll: true });
  };
  const key = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowRight' && list.length > 1) show(i + 1);
    else if (e.key === 'ArrowLeft' && list.length > 1) show(i - 1);
  };
  document.addEventListener('keydown', key, true);
  el.addEventListener('click', (e) => {
    if (e.target.closest('.v-back, .v-x')) close();
    else if (e.target.closest('.v-next')) show(i + 1);
    else if (e.target.closest('.v-prev')) show(i - 1);
    else if (e.target === el || e.target === stage || e.target.classList.contains('v-doc') || e.target.classList.contains('v-audio')) close();
  });
  // Swipes: sideways moves between files, down closes a picture (a PDF scrolls instead).
  let t0 = null;
  el.addEventListener('touchstart', (e) => (t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null), { passive: true });
  // A sideways swipe is the viewer's (next/previous file), never the browser's own swipe back a
  // page, which went back past the list. Pinch-zoomed, the finger pans as usual.
  el.addEventListener('touchmove', (e) => {
    if (!t0 || e.touches.length !== 1 || window.visualViewport?.scale > 1.01 || e.target.closest('.v-bar, video, audio')) return;
    const dx = e.touches[0].clientX - t0.x;
    const dy = e.touches[0].clientY - t0.y;
    if (Math.abs(dx) > Math.abs(dy) && e.cancelable) e.preventDefault();
  }, { passive: false });
  el.addEventListener('touchend', (e) => {
    if (!t0 || window.visualViewport?.scale > 1.01 || e.target.closest('.v-bar, video, audio')) return; // pinch-zoomed: let it pan
    const dx = e.changedTouches[0].clientX - t0.x;
    const dy = e.changedTouches[0].clientY - t0.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && list.length > 1) show(i + (dx < 0 ? 1 : -1));
    else if (dy > 90 && Math.abs(dy) > Math.abs(dx) * 1.5 && list[i].kind === 'image') close();
  });

  // One history entry for the viewer (same address), so the phone's Back closes it.
  if (!history.state?.viewer) history.pushState({ ...(history.state || {}), viewer: true }, '', location.href);
  open = { el, close };
  show(i);
  el.querySelector('.v-back').focus({ preventScroll: true });
}

// A tap on any file that opens in the viewer. The list is every such file around it (the task,
// or the page), each once, so the arrows and swipes go through them in page order.
export function onViewerClick(e) {
  const a = e.target.closest('[data-viewer]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button > 0) return false;
  e.preventDefault();
  const scope = a.closest('[data-viewer-scope]') || a.closest('[data-task-root]') || a.closest('.card') || document;
  const seen = new Map();
  for (const x of scope.querySelectorAll('[data-viewer]')) {
    if (!x.offsetParent && x !== a) continue; // hidden (a folded step's files still count when shown)
    const it = itemOf(x);
    if (!seen.has(it.key)) seen.set(it.key, it);
  }
  const list = [...seen.values()];
  openViewer(list, Math.max(0, list.findIndex((it) => it.key === itemOf(a).key)), { from: a });
  return true;
}

// A thumbnail inside a task's link (a card's or row's strip) opens the picture, and only that:
// handled before the link's own handlers, so the task doesn't open behind it.
export function onThumbInLink(e) {
  const a = e.target.closest?.('[data-viewer]');
  if (!a || !a.closest('a[href]') || a.matches('a[href]')) return false;
  if (!onViewerClick(e)) return false;
  e.stopPropagation();
  return true;
}
