// Tells somebody that part of what they sent wasn't kept or passed on, and leaves it up until they press OK.
import { timed } from './net.js';

const seen = new Set();
let box;
const room = () => { const h = box?.childElementCount ? box.offsetHeight : 0; document.documentElement.classList.toggle('has-told', h > 0); document.documentElement.style.setProperty('--told', `${h}px`); };
addEventListener('resize', room);
async function look() {
  const r = await timed('/knows/told', { headers: { Accept: 'application/json' } }).catch(() => null);
  if (!r?.ok) return;
  for (const n of (await r.json()).told) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    if (!box) { box = document.createElement('div'); box.className = 'kn-told'; box.setAttribute('role', 'alert'); document.body.append(box); }
    const p = document.createElement('div');
    const s = document.createElement('p');
    const b = document.createElement('button');
    s.textContent = n.text;
    if (n.href?.startsWith('/')) { const a = document.createElement('a'); a.href = n.href; a.textContent = 'Have a look'; s.append(' ', a); } b.type = 'button'; b.className = 'btn secondary'; b.textContent = 'OK';
    b.onclick = async () => { b.disabled = true; const d = await fetch(`/knows/told/${n.id}`, { method: 'POST' }).catch(() => null); if (d?.ok) { p.remove(); room(); } else b.disabled = false; };
    p.append(s, b);
    box.append(p);
    room();
  }
}
// After anything is sent from this page, and whenever the page is come back to.
const send = window.fetch;
window.fetch = async (...a) => { const r = await send(...a); if (/^(\/ask|\/t\/[^/]+\/message)$/.test(new URL(a[0]?.url || a[0], location.href).pathname)) look(); return r; };
document.addEventListener('visibilitychange', () => { if (!document.hidden) look(); });
look();
