/* Feedback tab: the house in-app feedback.
   A slim tab on the right edge of every page opens a side panel (a bottom sheet on phones): kind, message, and a
   screenshot of exactly what the person sees (taken when the tab is pressed, so the panel is not in it; scrolled panes
   kept in place). Sent to the app's own server, which keeps it and hands it to the team.
   A device-made id means a retried send never makes a second item; a failed send keeps everything typed.

   <script type="module" src="/feedback-tab.js" data-endpoint="/api/feedback" data-app="My App"
           data-note="It goes straight to the agent as a task." data-accent="#111" data-follow="/feedback"></script>
   modern-screenshot.mjs (MIT, vendored, one local change marked 'Local change') must sit next to this file. */
const me = document.querySelector('script[src*="feedback-tab"]');
const cfg = {
  endpoint: me?.dataset.endpoint || '/api/feedback',
  app: me?.dataset.app || 'the app',
  note: me?.dataset.note || '',
  accent: me?.dataset.accent || '#111827',
  follow: me?.dataset.follow || '',
  lib: new URL('./modern-screenshot.mjs', import.meta.url).href,
};
const EX = 'data-help-capture-exclude';
const css = `
.fbt-tab{position:fixed;right:0;top:50%;transform:translateY(-50%);z-index:2147483000;display:flex;flex-direction:column;align-items:center;gap:6px;width:26px;padding:10px 0;border:0;border-radius:6px 0 0 6px;background:var(--fbt-accent);color:#fff;box-shadow:0 4px 12px rgba(0,0,0,.18);cursor:pointer;opacity:.9;font:600 12px/1 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.fbt-tab:hover,.fbt-tab:focus-visible{opacity:1;padding-right:3px}
.fbt-tab span{writing-mode:vertical-rl;transform:rotate(180deg);letter-spacing:.02em}
.fbt-tab svg{width:14px;height:14px}
.fbt-scrim{position:fixed;inset:0;z-index:2147483001;background:rgba(15,23,42,.35);display:flex;justify-content:flex-end;align-items:stretch}
.fbt-scrim[hidden]{display:none}
.fbt-panel{color-scheme:light;accent-color:var(--fbt-accent);background:#fff;color:#111827;width:min(440px,100vw);height:100%;display:flex;flex-direction:column;box-shadow:-8px 0 24px rgba(0,0,0,.18);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
.fbt-head{display:flex;align-items:center;padding:14px 16px;border-bottom:1px solid #e5e7eb}
.fbt-head h2{flex:1;margin:0;font-size:17px;font-weight:650}
.fbt-x{border:0;background:none;font-size:22px;line-height:1;cursor:pointer;color:#6b7280;padding:4px 8px}
.fbt-body{flex:1;overflow:auto;padding:16px;display:flex;flex-direction:column;gap:14px}
.fbt-kinds{display:flex;gap:6px}
.fbt-kinds label{flex:1 1 0;min-width:0}
.fbt-kinds input{position:absolute;opacity:0;pointer-events:none}
.fbt-kinds span{display:block;text-align:center;padding:8px 4px;border:1px solid #d1d5db;border-radius:8px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.fbt-kinds input:checked+span{border-color:var(--fbt-accent);box-shadow:inset 0 0 0 1px var(--fbt-accent);background:color-mix(in srgb,var(--fbt-accent) 10%,#fff);font-weight:600}
.fbt-kinds input:focus-visible+span{outline:2px solid var(--fbt-accent);outline-offset:2px}
.fbt-panel textarea{width:100%;box-sizing:border-box;min-height:120px;padding:10px;border:1px solid #d1d5db;border-radius:8px;font-family:inherit;font-size:16px;line-height:1.4;resize:vertical}
.fbt-panel textarea:focus{outline:2px solid var(--fbt-accent);outline-offset:0;border-color:transparent}
.fbt-check{display:flex;gap:8px;align-items:center}
.fbt-shot{display:flex;flex-direction:column;gap:6px}
.fbt-shot img{align-self:flex-start;width:auto;height:auto;max-width:100%;max-height:180px;border:1px solid #e5e7eb;border-radius:6px}
.fbt-muted{color:#6b7280;font-size:13px;margin:0}
.fbt-panel a{color:var(--fbt-accent);text-decoration:underline}
.fbt-panel details summary{cursor:pointer;color:#374151}
.fbt-panel details input{margin-top:8px}
.fbt-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid #e5e7eb}
.fbt-btn{padding:9px 16px;border-radius:8px;border:1px solid #d1d5db;background:#fff;cursor:pointer;font-family:inherit;font-size:14px;font-weight:600;line-height:1;color:#111827}
.fbt-btn.primary{background:var(--fbt-accent);border-color:var(--fbt-accent);color:#fff}
.fbt-btn[disabled]{opacity:.6;cursor:progress}
.fbt-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483002;background:#111827;color:#fff;padding:10px 16px;border-radius:8px;font:14px/1.4 system-ui,sans-serif;max-width:min(92vw,520px);box-shadow:0 6px 20px rgba(0,0,0,.25)}
body:has(.fbt-scrim:not([hidden])) .fbt-tab{display:none}
@media (min-width:768px){body.fbt-has-tab{padding-right:26px}}
@media (max-width:767px){
 .fbt-tab{top:auto;bottom:calc(140px + env(safe-area-inset-bottom));transform:none;padding:8px 0;opacity:.75}
 .fbt-scrim{align-items:flex-end}
 .fbt-panel{width:100vw;height:auto;max-height:92vh;border-radius:14px 14px 0 0}
}
@media print{.fbt-tab,.fbt-scrim{display:none}}`;

const el = (h) => { const t = document.createElement('template'); t.innerHTML = h.trim(); return t.content.firstElementChild; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const asData = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(file); });
function toast(text) {
  const t = el(`<div class="fbt-toast" role="status" ${EX}></div>`); t.textContent = text; document.body.append(t);
  setTimeout(() => t.remove(), 4500);
}

// The colour behind the page: a JPEG has no transparency, so 'transparent' would come out black.
function pageBackground() {
  for (const n of [document.body, document.documentElement]) {
    const c = getComputedStyle(n).backgroundColor;
    if (c && !/^(transparent|rgba\([^)]*,\s*0\))$/.test(c.replace(/\s+/g, ' ').trim())) return c;
  }
  return '#ffffff';
}

// A picture from another website. The copy can only draw what that site lets the page read, and
// many sites allow it only when a request asks: the copy the browser already holds
// from showing the picture lacks the permission, so it is read again fresh. One that still refuses
// is drawn as a plain grey picture, not an empty gap. The app's own pictures: the library.
const PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><rect width="96" height="96" fill="#dde1e6"/><g fill="none" stroke="#98a1ad" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><rect x="31" y="34" width="34" height="28" rx="3"/><circle cx="41" cy="43" r="3"/><path d="m33 59 9-9 7 7 5-5 9 9"/></g></svg>')}`;
async function otherSite(url) {
  let u;
  try { u = new URL(url, location.href); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.origin === location.origin) return null;
  try {
    const r = await fetch(u.href, { mode: 'cors', cache: 'reload', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(8000) });
    const blob = r.ok ? await r.blob() : null;
    return blob && blob.type.startsWith('image/') ? await asData(blob) : PLACEHOLDER;
  } catch { return PLACEHOLDER; }
}

// The copy the library draws has no scrolling, so everything is moved in it to where it is on screen: the contents of a
// scrolled part shift by its scroll, and what stays put while the page scrolls (a bottom menu, a header that is fixed
// or sticky, a banner) is placed where the person sees it. The marks are read by placeInCopy and removed by undo().
// wholePage: the picture is of the page, not the window, so the page itself isn't shifted: true for all of it, or the
// part drawn ({ top, height } from the top of the page), so the rest can be left out.
let marks = new Map(), left = { hidden: new Set(), empty: new Set() };
// What the copy needs, in page order. Each part copied is restyled one by one, so on a page of hundreds of rows copying
// them all held it still for half a minute, though only the window (or the part asked for) is drawn. A part wholly outside it is copied
// as an empty box of its own size, so nothing on screen moves. Parts the browser isn't drawing at all (display: none,
// the inside of a closed <details>) take no space and are left out; a hidden <source> or <track> still feeds the media around it.
const BOX = /^(block|flow-root|flex|grid|list-item)$/;
function onScreen(part) {
  const x = part ? -scrollX : 0, top = part ? part.top - scrollY : 0, bottom = top + (part ? part.height : innerHeight);
  const root = document.body, near = 80, seen = new Set([root]), all = [root], hidden = new Set(), empty = new Set();
  for (const n of root.querySelectorAll('*')) {
    const r = n.getBoundingClientRect(); // a little past each edge, for shadows
    if (r.bottom < top - near || r.top > bottom + near || r.right < x - near || r.left > x + innerWidth + near || !n.getClientRects().length) continue;
    for (let p = n; p && !seen.has(p); p = p.parentElement) seen.add(p);
  }
  const walk = (parent, whole) => {
    const by = getComputedStyle(parent).alignItems, shut = parent.tagName === 'DETAILS' && !parent.open && parent.querySelector(':scope > summary');
    for (const n of parent.children) {
      const s = getComputedStyle(n), show = seen.has(n);
      if ((s.display === 'none' && n instanceof HTMLElement && !/^(SOURCE|TRACK|STYLE)$/.test(n.tagName)) || (shut && n !== shut)) { hidden.add(n); continue; }
      all.push(n);
      // emptied only where that can't move what is beside it: words in a line and parts lined up by their text are copied
      // whole, and a box split between two text columns is looked into. A table can take its column widths from its first
      // row, so there only the cells are emptied; other rows go whole.
      const box = !/baseline/.test(by + s.alignSelf) && (BOX.test(s.display) || (s.display === 'table-row' ? n.tagName === 'TR' && n.closest('table')?.rows[0] !== n : s.display === 'table-cell' && !seen.has(parent))), pieces = n.getClientRects().length;
      if (box && !show && !whole && pieces === 1) empty.add(n); else walk(n, whole || (!show && !/^(contents|table)/.test(s.display) && !(box && pieces > 1)));
    }
  };
  walk(root, false);
  return { all, hidden, empty };
}
function markPlaces(wholePage = false) {
  const root = document.body, only = wholePage === true ? null : onScreen(wholePage || null), all = only ? only.all : [root, ...root.querySelectorAll('*')], empty = only ? only.empty : new Set(), moves = new Map(), lifts = new Map(), scrolled = [], panes = [], stuck = [], held = [], fixed = [];
  const styles = new Map(), css = (n) => styles.get(n) || styles.set(n, getComputedStyle(n)).get(n);
  const move = (n, dx, dy) => { const m = moves.get(n) || [0, 0]; moves.set(n, [m[0] + dx, m[1] + dy]); };
  // a parent that makes its own frame: what is fixed inside it goes by that parent, not by the window
  const frames = (n) => { const s = css(n); return ['transform', 'translate', 'scale', 'rotate', 'perspective', 'filter', 'backdropFilter'].some((k) => s[k] && s[k] !== 'none') || /paint|layout|strict|content/.test(s.contain) || /transform|translate|scale|rotate|perspective|filter/.test(s.willChange); };
  for (const n of all) {
    const at = css(n).position;
    if (n !== root && at === 'sticky') stuck.push(n);
    if (n !== root && at === 'fixed' && n.getClientRects().length) fixed.push(n);
    const page = n === root && !wholePage, x = n.scrollLeft || (page ? scrollX : 0), y = n.scrollTop || (page ? scrollY : 0);
    // a pane whose scrollbar takes no room (phones) would get a desktop one in the copy
    if (n !== root && (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth) && /auto|scroll/.test(css(n).overflow) && n.offsetWidth - n.clientWidth - n.clientLeft * 2 < 2) panes.push(n);
    if (!x && !y) continue;
    if (empty.has(n)) continue;
    scrolled.push(n);
    for (const c of n.children) if (css(c).position !== 'fixed' || frames(n)) move(c, -x, -y);
  }
  // how far each sticky part is from where it would sit unstuck, less what a sticky parent already moves it
  if (stuck.length) {
    const now = stuck.map((n) => n.getBoundingClientRect()), off = new Map(), rule = document.head.appendChild(document.createElement('style'));
    rule.textContent = '[data-shot-unstick]{position:static!important}';
    for (const n of stuck) n.setAttribute('data-shot-unstick', '');
    stuck.forEach((n, i) => { const flat = n.getBoundingClientRect(); off.set(n, [now[i].left - flat.left, now[i].top - flat.top]); });
    for (const n of stuck) n.removeAttribute('data-shot-unstick');
    rule.remove();
    for (const n of stuck) {
      let up = n.parentElement; while (up && !off.has(up)) up = up.parentElement;
      const o = off.get(n), u = off.get(up) || [0, 0];
      move(n, o[0] - u[0], o[1] - u[1]);
      if (Math.abs(o[0]) > 0.5 || Math.abs(o[1]) > 0.5) held.push(n);
    }
  }
  // fixed parts: in the copy a moved parent makes its own frame, so they are measured from it
  const corner = (n) => { if (!n) return [0, 0]; const r = n.getBoundingClientRect(); return [r.left + n.clientLeft, r.top + n.clientTop]; };
  const pins = new Map(), moved = (n) => { const m = moves.get(n); return !!m && !!(m[0] || m[1]); };
  for (const n of fixed) {
    let real = null, copy = null;
    for (let p = n.parentElement; p && p !== document.documentElement; p = p.parentElement) { if (!copy && (moved(p) || frames(p))) copy = p; if (frames(p)) { real = p; break; } }
    const s = css(n), r = n.getBoundingClientRect(), a = corner(real), b = copy ? corner(copy) : wholePage ? [-scrollX, -scrollY] : [0, 0];
    if (copy === real && (real || !wholePage)) continue;
    const px = (v, edge, m) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : edge - (parseFloat(m) || 0));
    pins.set(n, [px(s.left, r.left - a[0], s.marginLeft) + a[0] - b[0], px(s.top, r.top - a[1], s.marginTop) + a[1] - b[1], s.width, s.height]);
  }
  // moved parts are drawn as layers in page order, so a part holding a bar is lifted to the bar's own level, and a bar
  // beside such parts (not moved itself) stays above them
  const parents = new Set(scrolled), beside = new Map();
  let top = 0;
  for (const n of [...fixed, ...held]) {
    let z = 1;
    for (let p = n; p && p !== root; p = p.parentElement) {
      const own = parseInt(css(p).zIndex, 10); if (!Number.isNaN(own)) z = own;
      if (z < 0 || !parents.has(p.parentElement)) continue;
      if (moves.has(p)) { lifts.set(p, Math.max(z, lifts.get(p) ?? 0)); top = Math.max(top, z); } else beside.set(p, z);
    }
  }
  for (const [n, z] of beside) lifts.set(n, z + top);
  // the library fixes every block's height, so a last child's bottom margin no longer passes through its parent and
  // everything below would move up: the parent carries it instead. An empty box carries its first child's top one too.
  const flows = (n) => /^(block|flex|grid|table|list-item)$/.test(css(n).display) && !/absolute|fixed/.test(css(n).position) && css(n).float === 'none';
  const passed = { Top: new Map(), Bottom: new Map() };
  const margin = (n, side) => {
    if (passed[side].has(n)) return passed[side].get(n);
    const s = css(n), own = parseFloat(s[`margin${side}`]) || 0, next = side === 'Top' ? 'nextElementSibling' : 'previousElementSibling';
    let out = own;
    if (/^(block|list-item)$/.test(s.display) && flows(n) && !parseFloat(s[`padding${side}`]) && !parseFloat(s[`border${side}Width`])) {
      let end = side === 'Top' ? n.firstElementChild : n.lastElementChild; while (end && (css(end).display === 'none' || /absolute|fixed/.test(css(end).position))) end = end[next];
      if (end && flows(end) && Math.abs(end.getBoundingClientRect()[side.toLowerCase()] - n.getBoundingClientRect()[side.toLowerCase()]) < 0.6) {
        const gap = margin(end, side);
        if (gap > 0 && gap > own) out = own < 0 ? own + gap : gap;
      }
    }
    passed[side].set(n, out);
    return out;
  };
  const mark = (n, k, v) => { const m = marks.get(n) || {}; m[`data-shot-${k}`] = String(v); marks.set(n, m); };
  const mine = marks = new Map(), gone = left = { hidden: only ? only.hidden : new Set(), empty };
  for (const n of [...scrolled, ...panes]) mark(n, 'scroll', '');
  for (const n of stuck) mark(n, 'stuck', '');
  for (const [n, p] of pins) mark(n, 'pin', p.join());
  for (const [n, z] of lifts) mark(n, 'lift', z);
  for (const n of all.slice(1)) { const m = margin(n, 'Bottom'); if (m !== (parseFloat(css(n).marginBottom) || 0)) mark(n, 'gap', m); }
  // the hint in an empty field would take the colour of typed words: the copy sets that on the field itself
  for (const n of all) if (/^(INPUT|TEXTAREA)$/.test(n.tagName) && n.placeholder && !n.value && !empty.has(n)) { const h = getComputedStyle(n, '::placeholder'); mark(n, 'hint', h.opacity < 1 ? `color-mix(in srgb, ${h.color} ${h.opacity * 100}%, transparent)` : h.color); }
  for (const n of empty) mark(n, 'box', [css(n).width, css(n).height, `${margin(n, 'Top')}px`].join());
  for (const [n, m] of moves) if (m[0] || m[1]) {
    const was = css(n).translate, [tx, ty = '0px'] = was && was !== 'none' ? was.split(' ') : ['0px'];
    mark(n, 'move', /^[-\d.]+(px|%)$/.test(tx) && /^[-\d.]+(px|%)$/.test(ty) ? `calc(${tx} + ${m[0]}px) calc(${ty} + ${m[1]}px)` : `${m[0]}px ${m[1]}px`);
  }
  for (const n of marks.keys()) keepMarks(n);
  return () => { for (const [n, m] of mine) for (const k in m) n.removeAttribute(k); if (marks === mine) marks = new Map(); if (left === gone) left = { hidden: new Set(), empty: new Set() }; };
}
// Asked of every part just before it is copied: false leaves it out. The marks are put on again here, because a page
// that refreshes itself meanwhile takes them off.
function keepMarks(n) { if (left.hidden.has(n) || (n.parentNode && left.empty.has(n.parentNode.host || n.parentNode))) return false; const m = marks.get(n); if (m) for (const k in m) if (n.getAttribute(k) !== m[k]) n.setAttribute(k, m[k]); return true; }
function placeInCopy(n) {
  if (!n.getAttribute || !n.style) return;
  const set = (o) => { for (const k in o) n.style.setProperty(k, o[k], 'important'); };
  if (n.hasAttribute('data-shot-scroll')) set({ overflow: 'hidden' });
  if (n.hasAttribute('data-shot-stuck')) set({ position: 'relative', inset: 'auto' });
  const hint = n.getAttribute('data-shot-hint'); if (hint) set({ '-webkit-text-fill-color': hint });
  const box = n.getAttribute('data-shot-box');
  if (box) { const [w, h, top] = box.split(','); set({ width: w, height: h, 'min-width': w, 'min-height': h, flex: 'none', 'break-inside': 'avoid', 'margin-top': top }); }
  const pin = n.getAttribute('data-shot-pin'), lift = n.getAttribute('data-shot-lift'), move = n.getAttribute('data-shot-move'), gap = n.getAttribute('data-shot-gap');
  if (pin) { const [x, y, w, h] = pin.split(','); set({ inset: 'auto', left: `${x}px`, top: `${y}px`, width: w, height: h }); }
  if (lift) { set({ 'z-index': lift }); if (/^(static)?$/.test(n.style.position)) set({ position: 'relative' }); }
  if (move) set({ translate: move });
  if (gap) set({ 'margin-bottom': `${gap}px` });
}

// What the person sees: the visible part of the page, at most 1400px wide, as a JPEG under ~2.5 MB.
export async function capture() {
  const { domToJpeg } = await import(cfg.lib);
  const w = innerWidth, h = innerHeight, scale = Math.min(1, 1400 / w) * Math.min(2, devicePixelRatio || 1);
  const opts = { width: w, height: h, scale, backgroundColor: pageBackground(), filter: (n) => keepMarks(n) && !(n.hasAttribute && n.hasAttribute(EX)), onCloneEachNode: placeInCopy, style: { margin: getComputedStyle(document.body).margin }, fetchFn: otherSite, timeout: 15000 };
  const undo = markPlaces();
  try {
    let url = await domToJpeg(document.body, { ...opts, quality: 0.82 });
    if (url.length * 0.75 > 2.5 * 1024 * 1024) url = await domToJpeg(document.body, { ...opts, quality: 0.6, scale: scale / 2 });
    return url;
  } finally { undo(); }
}

function mount() {
  if (document.querySelector('.fbt-tab')) return;
  document.head.append(el(`<style>${css}</style>`));
  document.documentElement.style.setProperty('--fbt-accent', cfg.accent);
  document.body.classList.add('fbt-has-tab');
  const tab = el(`<button type="button" class="fbt-tab" ${EX} aria-haspopup="dialog" aria-label="Send feedback"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>Feedback</span></button>`);
  const scrim = el(`<div class="fbt-scrim" hidden ${EX}><div class="fbt-panel" role="dialog" aria-modal="true" aria-labelledby="fbtT">
    <div class="fbt-head"><h2 id="fbtT">Send feedback</h2><button type="button" class="fbt-x" data-close aria-label="Close">×</button></div>
    <form class="fbt-body" novalidate>
      <div class="fbt-kinds" role="radiogroup" aria-label="What is it?">
        <label><input type="radio" name="kind" value="problem" checked><span>Problem</span></label>
        <label><input type="radio" name="kind" value="idea"><span>Idea</span></label>
        <label><input type="radio" name="kind" value="question"><span>Question</span></label>
      </div>
      <label class="fbt-shot-label"><span class="fbt-muted" style="display:block;margin-bottom:6px">What happened, or what would help?</span>
        <textarea name="message" required minlength="3" maxlength="5000" aria-label="Your message"></textarea></label>
      <div class="fbt-shot"><label class="fbt-check"><input type="checkbox" data-shot-include checked> Include a screenshot of this page</label>
        <p class="fbt-muted" data-shot-state hidden></p><img data-shot-img alt="Screenshot that will be sent" hidden></div>
      <details><summary>Attach a different picture instead</summary><input type="file" name="image" accept="image/png,image/jpeg,image/webp"></details>
      <p class="fbt-muted" data-hint>${cfg.note || `The ${cfg.app} team gets it straight away, with the page you're on.`}${cfg.follow ? ` You'll see the reply in <a href="${cfg.follow}">Your feedback</a>.` : ''}</p>
    </form>
    <div class="fbt-foot"><button type="button" class="fbt-btn" data-close>Cancel</button><button type="button" class="fbt-btn primary" data-send>Send</button></div></div></div>`);
  document.body.append(tab, scrim);
  const form = scrim.querySelector('form'), send = scrim.querySelector('[data-send]'), ta = form.querySelector('textarea');
  const $ = (s) => scrim.querySelector(s);
  let cid = uid(), shot = null, shooting = null, pasted = null, opener = null;

  function startShot() {
    shot = null; const state = $('[data-shot-state]'), img = $('[data-shot-img]');
    state.hidden = false; state.textContent = 'Taking a screenshot…'; img.hidden = true;
    const run = (shooting = capture().then((url) => { if (shooting !== run) return; shot = url; img.src = url; img.hidden = false; state.hidden = true; })
      .catch(() => { if (shooting !== run) return; state.textContent = "Couldn't take a screenshot of this page. You can attach one below."; $('[data-shot-include]').checked = false; }));
  }
  const open = () => { opener = document.activeElement; startShot(); scrim.hidden = false; setTimeout(() => ta.focus(), 30); };
  const close = () => { scrim.hidden = true; opener?.focus?.(); };
  // the picture is taken before the panel shows, so it is the page underneath
  tab.addEventListener('click', open);
  document.addEventListener('click', (e) => e.target.closest('[data-feedback-open]') && open()); // Local change: the button on /feedback
  scrim.addEventListener('click', (e) => { if (e.target === scrim || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !scrim.hidden) close(); });
  ta.addEventListener('input', () => { cid = uid(); }); // Local change: other words are another report, never answered with one the server already has
  ta.addEventListener('paste', (e) => {
    const it = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (it) { pasted = it.getAsFile(); $('[data-hint]').textContent = 'Picture pasted. It is sent instead of the screenshot.'; }
  });
  async function submit() {
    if (ta.value.trim().length < 3) { toast('Tell us a little more first.'); ta.focus(); return; }
    const fd = new FormData(form);
    const file = pasted || (fd.get('image') && fd.get('image').size ? fd.get('image') : null);
    if (file && file.size > 3 * 1024 * 1024) { toast('That image is over 3 MB.'); return; }
    const include = $('[data-shot-include]').checked;
    send.disabled = true;
    try {
      if (!file && include && !shot && shooting) await shooting.catch(() => {});
      const image = file ? await asData(file) : include ? shot : null;
      const body = { kind: fd.get('kind'), message: fd.get('message'), page: location.href, client_id: cid, image, auto_screenshot: !file && !!image, viewport: `${innerWidth}x${innerHeight}` };
      const r = await fetch(cfg.endpoint, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Couldn't send (${r.status}). Try again.`);
      form.reset(); pasted = null; shot = null; cid = uid();
      close(); toast(j.message || 'Thanks, sent.');
    } catch (e) { toast(navigator.onLine ? e.message : "You're offline. Nothing was lost: press Send again when you're back."); }
    finally { send.disabled = false; }
  }
  send.addEventListener('click', submit);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
}
// Local change: Help & feedback (public/help.js) uses capture() on pages without the tab, so importing this puts no tab up.
if (me) { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount(); }
