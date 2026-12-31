import { timed } from './net.js';

// The WhatsApp page: keeps the code to scan fresh, moves on once it's linked, and finds a chat in a long list.
const box = document.querySelector('[data-wa-wait]');
if (box) {
  const tick = async () => {
    try {
      const r = await timed(`/settings/whatsapp/${box.dataset.waWait}/state`);
      if (r.ok) {
        const s = await r.json();
        const done = box.dataset.state === 'empty' ? s.chats > 0 || s.state === 'off' : s.linked || s.state === 'off' || s.state === 'on';
        if (done) return location.reload();
        const qr = box.querySelector('[data-wa-qr]');
        if (qr && s.qr && qr.innerHTML !== s.qr) qr.innerHTML = s.qr;
      }
    } catch { /* offline for a moment: asked again */ }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 1000);
}
for (const f of document.querySelectorAll('[data-wa-find]')) {
  f.addEventListener('input', () => {
    const w = f.value.trim().toLowerCase();
    for (const li of f.form.querySelectorAll('.wa-chat')) li.hidden = !li.dataset.name.includes(w);
  });
  f.addEventListener('keydown', (e) => e.key === 'Enter' && e.preventDefault());
}
