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
.fbt-panel{accent-color:var(--fbt-accent);background:#fff;color:#111827;width:min(440px,100vw);height:100%;display:flex;flex-direction:column;box-shadow:-8px 0 24px rgba(0,0,0,.18);font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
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

// What the person sees: the visible part of the page, at most 1400px wide, as a JPEG under ~2.5 MB.
async function capture() {
  const { domToJpeg } = await import(cfg.lib);
  const w = innerWidth, h = innerHeight, scale = Math.min(1, 1400 / w) * Math.min(2, devicePixelRatio || 1);
  // The copy the library draws loses scroll positions, so each element is moved in the copy to where it is on
  // screen: the contents of a scrolled element shift by its scroll, and a pinned (sticky) element, which stays put
  // while its list scrolls (the quick chat at the foot of the inbox), is drawn unpinned and moved to its place.
  const all = [document.body, ...document.body.querySelectorAll('*')];
  const moves = new Map();
  const move = (n, dx, dy) => { const m = moves.get(n) || [0, 0]; moves.set(n, [m[0] + dx, m[1] + dy]); };
  const scrolled = [];
  for (const n of all) {
    const x = n === document.body ? scrollX : n.scrollLeft, y = n === document.body ? scrollY : n.scrollTop;
    if (!(x || y)) continue;
    scrolled.push(n);
    for (const c of n.children) move(c, -x, -y);
  }
  // Parts the browser isn't drawing at all (the other tabs' lists, closed menus) take no space, so leaving them out
  // can't change the picture. Copying them anyway could hold the page still for most of a minute on a phone: the
  // library restyles every element it copies and re-reads its pictures, though it keeps only the visible part.
  // Only page elements: a hidden <source> or <track> still feeds the media around it.
  const unseen = new Set();
  for (const n of all) {
    if (n === document.body || !(n instanceof HTMLElement) || /^(SOURCE|TRACK|STYLE)$/.test(n.tagName)) continue;
    if (getComputedStyle(n).display === 'none') unseen.add(n);
  }
  const pinned = [];
  const unpin = document.head.appendChild(document.createElement('style'));
  unpin.textContent = '[data-fbt-unpin]{position:static!important}';
  for (const n of all) {
    if (n === document.body || unseen.has(n) || getComputedStyle(n).position !== 'sticky') continue;
    const now = n.getBoundingClientRect();
    n.setAttribute('data-fbt-unpin', '');
    const flat = n.getBoundingClientRect();
    n.removeAttribute('data-fbt-unpin');
    if (now.left !== flat.left || now.top !== flat.top) { pinned.push(n); move(n, now.left - flat.left, now.top - flat.top); }
  }
  unpin.remove();
  for (const n of scrolled) n.setAttribute('data-fbt-scroll', '');
  for (const n of pinned) { const z = getComputedStyle(n).zIndex; n.setAttribute('data-fbt-pin', z === 'auto' ? '1' : z); }
  for (const [n, [dx, dy]] of moves) if (dx || dy) n.setAttribute('data-fbt-move', `${dx},${dy}`);
  const onCloneEachNode = (n) => {
    if (!n.getAttribute) return;
    if (n.hasAttribute('data-fbt-scroll')) n.style.overflow = 'hidden';
    // no longer pinned, but still drawn over the shifted rows it floats above on screen
    const z = n.getAttribute('data-fbt-pin');
    if (z) for (const [k, v] of [['position', 'relative'], ['top', 'auto'], ['right', 'auto'], ['bottom', 'auto'], ['left', 'auto'], ['z-index', z]]) n.style.setProperty(k, v, 'important');
    const v = n.getAttribute('data-fbt-move');
    if (v) { const [dx, dy] = v.split(',').map(Number); n.style.translate = `${dx}px ${dy}px`; }
  };
  const opts = { width: w, height: h, scale, backgroundColor: pageBackground(), filter: (n) => !unseen.has(n) && !(n.hasAttribute && n.hasAttribute(EX)), onCloneEachNode, fetchFn: otherSite, timeout: 15000 };
  try {
    let url = await domToJpeg(document.body, { ...opts, quality: 0.82 });
    if (url.length * 0.75 > 2.5 * 1024 * 1024) url = await domToJpeg(document.body, { ...opts, quality: 0.6, scale: scale / 2 });
    return url;
  } finally { for (const n of all) for (const a of ['data-fbt-scroll', 'data-fbt-pin', 'data-fbt-move']) n.removeAttribute(a); }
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
  scrim.addEventListener('click', (e) => { if (e.target === scrim || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !scrim.hidden) close(); });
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
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
