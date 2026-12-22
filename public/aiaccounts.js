// Admin settings > AI accounts: while a ChatGPT sign-in waits for the person to sign in on OpenAI's
// page, check every few seconds and reload the page once it has finished (aiaccounts.js on the server).
import { timed } from './net.js';
const card = document.querySelector('[data-signin-poll]');
if (card) {
  const id = card.getAttribute('data-signin-poll');
  const tick = async () => {
    try {
      const r = await timed(`/admin/ai-accounts/signin/${encodeURIComponent(id)}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' }, 10_000);
      if (r.ok) {
        const s = await r.json();
        if (s.state !== 'waiting' && s.state !== 'starting') {
          location.replace(`/admin/ai-accounts?signin=${encodeURIComponent(id)}`);
          return;
        }
      } else if (r.status === 404) {
        location.replace('/admin/ai-accounts');
        return;
      }
    } catch {
      // offline for a moment: try again
    }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
}
