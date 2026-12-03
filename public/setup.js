// The quick setup (src/setupviews.js).
import { timed } from './net.js';

// First page: the app's address is filled in from this browser unless the owner typed one.
const origin = document.querySelector('input[data-origin]');
if (origin && !origin.value) origin.value = location.origin;
// An address only this machine can use (localhost) won't work in alerts opened elsewhere or for an agent on another machine.
const loopback = document.querySelector('[data-loopback]');
const checkLoopback = () => {
  let host = '';
  try {
    host = new URL(origin.value).hostname;
  } catch {
    // not an address yet
  }
  loopback.hidden = !/^(localhost|127\.|\[::1\]$)/.test(host);
};
if (origin && loopback) {
  checkLoopback();
  origin.addEventListener('input', checkLoopback);
}

// Alerts step: app.js shows the "Turn on notifications" button when this browser can have them;
// when it can't (or they are already on), say so instead of leaving an empty box.
const pushBox = document.querySelector('.setup-push');
const pushNone = document.querySelector('.setup-push-none');
if (pushBox && pushNone) setTimeout(() => (pushNone.hidden = !pushBox.hidden), 2000);

// Join step: shows "Joined" as soon as the agent reaches the workspace.
const joined = document.querySelector('.setup-joined');
if (joined && !joined.dataset.joined) {
  const poll = setInterval(async () => {
    if (document.hidden) return;
    try {
      const r = await timed('/setup/state', { cache: 'no-store' });
      if (!r.ok) return;
      if ((await r.json()).joined) {
        clearInterval(poll);
        location.reload();
      }
    } catch {
      // offline for a moment: the next tick tries again
    }
  }, 4000);
}

// Switching agent: the app restarts on the new one. Wait until it answers as a new process, then
// carry on to the page the switch came from.
const sw = document.querySelector('[data-restart]');
if (sw) {
  const before = Number(sw.dataset.restart);
  const t0 = Date.now();
  const slow = sw.querySelector('.setup-switch-slow');
  const tick = setInterval(async () => {
    if (slow && Date.now() - t0 > 60_000) slow.hidden = false;
    try {
      const r = await timed('/api/version', { cache: 'no-store' });
      if (!r.ok) return;
      const v = await r.json();
      if (v.started && Number(v.started) !== before) {
        clearInterval(tick);
        location.replace(sw.dataset.next || '/');
      }
    } catch {
      // restarting: the next tick tries again
    }
  }, 1500);
}
