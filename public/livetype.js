// Typing into the live browser from a phone. On a touch screen a tap lands in the page but
// the live view is a picture of it, so the phone never opens its keyboard (Browserbase: mobile
// keyboards are not supported; forward the keys yourself). The type box under the live view sends
// what is typed straight to that page over the live view link's own connection, so it never passes
// through this app. Send types the text into the field tapped in the page, then goes on the way a
// person would: to the next empty field of the same form, or presses Enter when there is none (see
// pageField). The small button deletes one character. The box says which field it fills, and hides its
// text while that field is a password field.

const sockets = new WeakMap();

// The page's connection from a Browserbase live view link (wss=<host/path?t=token>) or from the
// install's own live browser (liveHosts below), or '' when the link is neither or names any other host: what the owner
// types here (passwords and codes included) goes straight to that connection. The app checks every
// live view link with this too before it is shown (tasks.js).
const VIEW_HOST = 'www.browserbase.com';
const VIEW_PATH = /^\/devtools(-fullscreen)?\/inspector\.html$/;
const SOCKET_HOST = /^connect(\.[a-z0-9-]+)?\.browserbase\.com$/; // connect.browserbase.com or a region (connect.euc1.browserbase.com)

// An install may also run its own live browser (LIVE_BROWSER_HOSTS: host or host:port, comma separated).
// Its link is https://<host>/live/... and its page connection (wss=) must be on that same host.
export function liveHosts(value) {
  return String(value || '').split(',').map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+(:\d{1,5})?$/.test(h));
}

function ownSocket(u, hosts) {
  if (!hosts.includes(u.host) || !u.pathname.startsWith('/live/')) return '';
  if (u.searchParams.has('ws') || u.searchParams.getAll('wss').length !== 1) return '';
  const sock = new URL(`wss://${u.searchParams.get('wss')}`);
  if (sock.username || sock.password || sock.host !== u.host) return '';
  return `wss://${sock.host}${sock.pathname}${sock.search}`;
}

export function liveSocket(link, hosts = []) {
  try {
    const u = new URL(String(link || ''));
    if (u.protocol !== 'https:') return '';
    if (u.host !== VIEW_HOST) return ownSocket(u, hosts);
    if (!VIEW_PATH.test(u.pathname)) return '';
    // DevTools reads ws= before wss=: a link carrying one is never ours.
    if (u.searchParams.has('ws') || u.searchParams.getAll('wss').length !== 1) return '';
    const sock = new URL(`wss://${u.searchParams.get('wss')}`);
    if (sock.username || sock.password || sock.port || !SOCKET_HOST.test(sock.hostname)) return '';
    return `wss://${sock.host}${sock.pathname}${sock.search}`;
  } catch {
    return '';
  }
}

function target(box) {
  return liveSocket(box.querySelector('iframe')?.getAttribute('src'), liveHosts(box.dataset.liveHosts));
}

function connect(box) {
  const have = sockets.get(box);
  if (have && have.ws.readyState <= 1) return have;
  const url = target(box);
  if (!url) return null;
  const conn = { ws: new WebSocket(url), id: 0, waiting: new Map() };
  conn.open = new Promise((resolve, reject) => {
    conn.ws.addEventListener('open', resolve, { once: true });
    conn.ws.addEventListener('error', () => reject(new Error('closed')), { once: true });
    conn.ws.addEventListener('close', () => reject(new Error('closed')), { once: true });
    setTimeout(() => reject(new Error('timeout')), 8000);
  });
  conn.ws.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    const w = m && conn.waiting.get(m.id);
    if (!w) return;
    conn.waiting.delete(m.id);
    if (m.error) w.reject(new Error(m.error.message || 'error')); else w.resolve(m.result);
  });
  conn.ws.addEventListener('close', () => {
    for (const w of conn.waiting.values()) w.reject(new Error('closed'));
    conn.waiting.clear();
  });
  sockets.set(box, conn);
  return conn;
}

async function call(box, method, params) {
  const conn = connect(box);
  if (!conn) throw new Error('no browser');
  await conn.open;
  const id = ++conn.id;
  return new Promise((resolve, reject) => {
    conn.waiting.set(id, { resolve, reject });
    conn.ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (!conn.waiting.delete(id)) return;
      reject(new Error('timeout'));
    }, 8000);
  });
}

const KEYS = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 },
};

async function press(box, key) {
  const k = KEYS[key];
  await call(box, 'Input.dispatchKeyEvent', { type: 'keyDown', key, ...k });
  await call(box, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
}

// Runs INSIDE the live page: its source is sent there with Runtime.evaluate, so it uses nothing
// from this file. It reads the field that has focus in the page (inside same-site frames too).
//   'look': which field it is and what Send will do after typing there
//   'mark': the same, and remembers that field before the text goes in
//   'next': after the text went in, goes on the way a person would. A form with more to fill moves
//           focus to its next empty field (nothing is pressed); the last field, or a field on its
//           own (a code, a search, a password) answers key 'Enter'. Pressing Enter in a half-filled
//           form submits it early and most pages then wipe what was typed (a card form did, Dec 2026).
// A field the page moved on from by itself (a card number box that jumps to the expiry) is left
// where the page put it. A field in another site's frame (a card form embedded from a payment
// provider) can't be read from here: it gets Tab, which never submits anything.
export function pageField(step) {
  const KINDS = /^(text|search|email|tel|url|password|number|date|month|week|time|datetime-local)$/;
  const isField = (el) => !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || (el.tagName === 'INPUT' && KINDS.test(el.type)));
  let el = document.activeElement;
  while (el && el.tagName === 'IFRAME' && el.contentDocument) el = el.contentDocument.activeElement;
  const field = isField(el) ? el : null;
  const doc = field ? field.ownerDocument : document;
  const win = doc.defaultView || window;
  // A field someone can see and fill: not hidden, disabled, read-only, kept out of tab order or off the page.
  const usable = (f) => {
    if (!isField(f) || f.disabled || f.readOnly || f.tabIndex < 0 || f.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const r = f.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right + win.scrollX <= 0 || r.bottom + win.scrollY <= 0) return false;
    const s = win.getComputedStyle(f);
    return s.visibility !== 'hidden' && Number(s.opacity) > 0;
  };
  const empty = (f) => f.value === '';
  const label = (f) => {
    if (!f) return '';
    const lab = f.labels && f.labels[0];
    const own = lab ? [...lab.childNodes].filter((n) => !(n.nodeType === 1 && n.matches('input,select,textarea'))).map((n) => n.textContent).join(' ') : '';
    const by = (f.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map((id) => (doc.getElementById(id) || {}).textContent || '').join(' ');
    return (own.trim() || f.getAttribute('aria-label') || by || f.placeholder || f.title || f.name || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  };
  // The fields that go with this one: its form, or else the smallest block around it holding other fields
  // (never the whole page, so a search box with no form still gets Enter).
  const group = (f) => {
    if (f.form) return [...f.form.elements];
    let s = f.parentElement;
    while (s && s !== doc.body && s.querySelectorAll('input,select,textarea').length < 2) s = s.parentElement;
    return s && s !== doc.body && s !== doc.documentElement ? [...s.querySelectorAll('input,select,textarea')] : [f];
  };
  const later = (f) => {
    const all = group(f).filter((g) => g === f || usable(g));
    return all.slice(all.indexOf(f) + 1).filter(empty);
  };
  const about = (f) => ({ field: !!f, frame: !f && !!el && el.tagName === 'IFRAME', label: label(f), password: !!f && f.type === 'password' });
  if (step === 'next') {
    const from = window.__ttuTypedInto;
    window.__ttuTypedInto = null;
    if (!field) return { ...about(null), key: el && el.tagName === 'IFRAME' ? 'Tab' : 'Enter' };
    // Still empty: the text didn't go in, or the page moved on to an empty field by itself. Leave it.
    if (empty(field)) return { ...about(field), key: '', moved: field !== from };
    const next = later(field)[0];
    if (next) {
      next.focus();
      if (next.scrollIntoView) next.scrollIntoView({ block: 'center' });
      return { ...about(next), key: '', moved: true };
    }
    return { ...about(field), key: field.tagName === 'TEXTAREA' ? '' : 'Enter' };
  }
  if (step === 'mark') window.__ttuTypedInto = field;
  const next = field ? later(field)[0] : null;
  return { ...about(field), next: next ? label(next) || 'the next field' : '', enter: !!field && !next && field.tagName !== 'TEXTAREA' };
}

async function inPage(box, step) {
  const r = await call(box, 'Runtime.evaluate', { expression: `(${pageField})(${JSON.stringify(step)})`, returnByValue: true });
  const v = r?.result?.value;
  return v && typeof v === 'object' ? v : null;
}

// The line under the box: which field in the page Send fills, and where it goes after.
export function hintText(f) {
  if (!f) return 'Tap a field in the browser, then type or paste here.';
  if (f.frame) return 'Goes into the field you tapped. Send then moves on with Tab.';
  if (!f.field) return 'Tap a field in the browser first, then type or paste here.';
  const into = f.label ? `Goes into \u201c${f.label}\u201d.` : 'Goes into the field you tapped.';
  if (f.next) return `${into} Send then moves to \u201c${f.next}\u201d.`;
  if (f.enter) return `${into} Send then presses Enter.`;
  return into;
}

function showField(form, f) {
  form.elements.lbt.type = f?.password ? 'password' : 'text';
  form.elements.lbt.enterKeyHint = f?.next ? 'next' : 'send';
  const hint = form.querySelector('[data-lb-hint]');
  if (hint) hint.textContent = hintText(f);
}

function failed(form, ok) {
  form.querySelector('.warn')?.remove();
  if (!ok) form.insertAdjacentHTML('beforeend', '<p class="warn">Couldn\'t reach the browser. Try again.</p>');
}

// Ask the page which field is focused: the line under the box names it, and a password field hides the typed text.
async function matchField(form) {
  try {
    const f = await inPage(form.closest('[data-live-browser]'), 'look');
    if (f) showField(form, f);
  } catch {
    // Keep it as it is; sending will say if the browser can't be reached.
  }
}

export function initLiveType() {
  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('form[data-lb-type]');
    if (!form) return;
    e.preventDefault();
    const box = form.closest('[data-live-browser]');
    const input = form.elements.lbt;
    const text = input.value;
    try {
      let f = null;
      if (text) {
        await inPage(box, 'mark').catch(() => null);
        await call(box, 'Input.insertText', { text });
        input.value = '';
        // Can't tell where it went: Tab never submits a form, Enter might.
        f = (await inPage(box, 'next').catch(() => null)) || { key: 'Tab' };
        if (f.key) await press(box, f.key);
      } else {
        // An empty Send presses Enter, e.g. to submit a form whose last box is optional.
        await press(box, 'Enter');
      }
      failed(form, true);
      if (f?.moved) await matchField(form);
      else setTimeout(() => matchField(form), 1200);
    } catch {
      sockets.delete(box);
      failed(form, false);
    }
    input.focus();
  });
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('form[data-lb-type] [data-lb-key]');
    if (!btn) return;
    const form = btn.closest('form');
    const box = form.closest('[data-live-browser]');
    try {
      await press(box, btn.dataset.lbKey);
      failed(form, true);
    } catch {
      sockets.delete(box);
      failed(form, false);
    }
  });
  document.addEventListener('focusin', (e) => {
    const form = e.target.closest?.('form[data-lb-type]');
    if (form && e.target === form.elements.lbt) matchField(form);
  });
}
