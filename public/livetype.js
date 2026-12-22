// Typing into the live browser from a phone. On a touch screen a tap lands in the page but
// the live view is a picture of it, so the phone never opens its keyboard (Browserbase: mobile
// keyboards are not supported; forward the keys yourself). The type box under the live view sends
// what is typed straight to that page over the live view link's own connection, so it never passes
// through this app. Send types the text and presses Enter; the small button deletes one character.
// The box hides its text while the page's own field is a password field.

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

const KEYS = { Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Backspace: { code: 'Backspace', windowsVirtualKeyCode: 8 } };

async function press(box, key) {
  const k = KEYS[key];
  await call(box, 'Input.dispatchKeyEvent', { type: 'keyDown', key, ...k });
  await call(box, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
}

function failed(form, ok) {
  form.querySelector('.warn')?.remove();
  if (!ok) form.insertAdjacentHTML('beforeend', '<p class="warn">Couldn\'t reach the browser. Try again.</p>');
}

// Hide the typed text while the page's field is a password field.
async function matchField(form) {
  const box = form.closest('[data-live-browser]');
  const input = form.elements.lbt;
  try {
    const r = await call(box, 'Runtime.evaluate', { expression: '(document.activeElement && document.activeElement.type) || ""', returnByValue: true });
    input.type = r?.result?.value === 'password' ? 'password' : 'text';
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
      if (text) await call(box, 'Input.insertText', { text });
      await press(box, 'Enter');
      input.value = '';
      failed(form, true);
      setTimeout(() => matchField(form), 1200);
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
