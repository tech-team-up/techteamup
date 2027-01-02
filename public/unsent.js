// Words sent on a task that the server has not said it has: kept on this device until it does, so a send
// made with no signal survives leaving the task, a reload or the phone closing the app. Each goes again
// under the id it was first sent with (its receipt), so however many times it arrives the server takes it
// once. Kept for the person who wrote them: another sign-in on the same device never sends them.
// A tapped answer button is not kept: its card is still up and asks again.
import { ME } from './mine.js';
import { timed } from './net.js';

const KEY = 'unsent';

const all = () => {
  try {
    const l = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(l) ? l.filter((u) => u && u.ref && u.receipt) : [];
  } catch {
    return []; // storage unavailable or not ours
  }
};
const put = (l) => {
  try {
    if (l.length) localStorage.setItem(KEY, JSON.stringify(l));
    else localStorage.removeItem(KEY);
  } catch {
    // storage unavailable
  }
};
const mine = (u) => (u.me || '') === ME;

export const keepUnsent = (u) => put([...all().filter((x) => x.receipt !== u.receipt), { ...u, me: ME }]);
export const sentNow = (receipt) => receipt && put(all().filter((u) => u.receipt !== receipt));
export const unsentOn = (ref) => all().filter((u) => mine(u) && u.ref === ref);

// What goes to the server for one message: the same whether its task is open or not.
export const messageBody = ({ text, files, receipt, card, beside, q, qs }) => ({
  text,
  files: (files || []).map((f) => f.id),
  receipt,
  ...(card != null ? { card } : {}),
  ...(beside ? { beside: 1 } : q ? { q, qs } : {}),
});

// Sends what is kept for tasks not on screen (an open one sends its own). One the server refuses stays
// kept: its task says why when it is opened. Returns the words that went.
let flushing = null;
export function sendUnsent(open = []) {
  flushing ||= (async () => {
    const went = [];
    for (const u of all()) {
      if (!mine(u) || u.refused || open.includes(u.ref)) continue;
      try {
        const r = await timed(`/t/${encodeURIComponent(u.ref)}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(messageBody(u)) }, 30_000);
        if (r.ok) {
          sentNow(u.receipt);
          went.push(u);
          continue;
        }
        const d = await r.json().catch(() => ({}));
        if (r.status >= 500 || r.status === 401 || d.otherPerson) break; // restarting, signed out or somebody else signed in: later
        keepUnsent({ ...u, refused: d.error || 'Could not send' });
      } catch {
        break; // still no signal
      }
    }
    return went;
  })().finally(() => (flushing = null));
  return flushing;
}
