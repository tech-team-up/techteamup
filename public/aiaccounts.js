// Admin settings > AI accounts: while a ChatGPT sign-in waits for the person to sign in on OpenAI's
// page, check every few seconds and reload the page once it has finished (aiaccounts.js on the server).
import { timed } from './net.js';
const card = document.querySelector('[data-signin-poll]');
if (card) {
  const id = card.getAttribute('data-signin-poll');
  // A person's own accounts are on Connections (/connections/ai), an owner's on Admin settings.
  const own = card.getAttribute('data-signin-base') === '/connections/ai';
  const base = own ? '/connections/ai' : '/admin/ai-accounts';
  const shown = own ? '/connections' : base;
  // Another agent's accounts: the page says whose in its address.
  const agent = new URLSearchParams(location.search).get('agent');
  const whose = agent ? `agent=${encodeURIComponent(agent)}` : '';
  const tick = async () => {
    try {
      const r = await timed(`${base}/signin/${encodeURIComponent(id)}${whose ? `?${whose}` : ''}`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' }, 10_000);
      if (r.ok) {
        const s = await r.json();
        if (s.state !== 'waiting' && s.state !== 'starting') {
          location.replace(`${shown}?${whose ? `${whose}&` : ''}signin=${encodeURIComponent(id)}`);
          return;
        }
      } else if (r.status === 404) {
        location.replace(`${shown}${whose ? `?${whose}` : ''}`);
        return;
      }
    } catch {
      // offline for a moment: try again
    }
    setTimeout(tick, 3000);
  };
  setTimeout(tick, 3000);
}
