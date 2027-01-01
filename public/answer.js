// An answer given with one tap: a card's buttons and Approve, in the Tasks list, in a chat and on the task's own
// page. What the tap did shows at once, without waiting for the server: the card runs into the line that says it
// was taken, with its Undo on it (manage.js sayNow), and the next one is there. The answer goes on its way behind
// that. If it can't be saved the card comes back to its place and says so, so no answer is lost unseen.
import { back, leave } from './steady.js';
import { say, sayNow } from './manage.js';
import { sendId, timed } from './net.js';

// Once what was just changed is on the screen (or soon, where no frame comes: a page put in the background).
const drawn = () => new Promise((ok) => {
  requestAnimationFrame(() => setTimeout(ok, 0));
  setTimeout(ok, 100);
});
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
// Long enough for an app that is restarting for an update to be back.
const KEEP_TRYING_MS = 20_000;
const TRY_MS = 12_000;

// Sent again while nothing answers, with the same receipt, so the server takes it once however often it arrives. keepalive: it still goes when
// the page is left straight after the tap. Gives the answer, or null when none came.
async function put(url, body, slow) {
  const began = Date.now();
  for (let n = 0; ; n++) {
    const r = await timed(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }, TRY_MS).catch(() => null);
    if (r && r.status <= 500) return r; // over that it is what stands in front of an app that isn't there
    if (!navigator.onLine || Date.now() - began > KEEP_TRYING_MS) return null;
    slow();
    await wait(Math.min(4000, 700 * 2 ** n));
  }
}

// The second tap of a double tap: the next card has slid under the finger by then, so a tap in the same spot this soon
// after an answer is the tail of that one. It neither answers that card nor opens it.
const TAIL_MS = 500;
const NEAR_PX = 40;
let last = { at: 0, x: 0, y: 0 };
let down = last;
addEventListener('click', (e) => {
  if (!e.detail) return; // a key
  down = { at: Date.now(), x: e.clientX, y: e.clientY };
  if (down.at - last.at > TAIL_MS || Math.hypot(down.x - last.x, down.y - last.y) > NEAR_PX) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

// A tap on its way is noted on this device until the server has answered it. Closed before that (the line still said
// "Still sending"), it may never have gone, and the card would just be up again as if nobody had answered.
const GOING = 'answers:going';
const ME = document.documentElement.dataset.me || '';
const going = () => {
  try {
    return (JSON.parse(localStorage.getItem(GOING)) || []).filter((g) => Date.now() - g.at < 86_400_000);
  } catch {
    return [];
  }
};
const note = (id, g = null) => {
  try {
    const l = [...going().filter((x) => x.id !== id), ...(g ? [{ id, me: ME, at: Date.now(), ...g }] : [])];
    if (l.length) localStorage.setItem(GOING, JSON.stringify(l));
    else localStorage.removeItem(GOING);
  } catch {
    // no storage here: the card is still up, which is the truth
  }
};
const which = (form) => [form.elements.card?.value, form.elements.qs?.value, form.elements.q?.value].join('|');
// On the card itself, above its buttons, until that card changes (data-for, morph.js) or is answered.
function unsent(form, words) {
  const p = document.createElement('p');
  p.className = 'warn';
  p.dataset.own = '';
  p.dataset.for = form.elements.card?.value || '';
  p.setAttribute('role', 'alert');
  p.textContent = words;
  form.before(p);
  const b = p.getBoundingClientRect();
  const place = form.closest('[data-task-root], .t-chat-card, .card');
  if (!b.height || b.top < 0 || b.bottom > innerHeight) say({ text: words, name: nameOf(place), ref: form.dataset.ref, ms: 10_000 }, { bad: true });
}
// On the next page: one whose card still waits never went, and says so there. Only the server can say it does: the
// page may be the copy kept for opening with no signal, from before the answer arrived. Out of reach, it is asked
// again later. Given a few seconds first, as a send can outlive its page (keepalive) and land just after this one was
// drawn, and left alone while another window of the app is still sending it (the lock goes with its page).
const lockOf = (id) => `answer:${id}`;
let looking = false;
async function look() {
  const mine = going().filter((g) => g.me === ME);
  if (!mine.length || looking || document.hidden) return;
  looking = true;
  try {
    const held = new Set(((await navigator.locks?.query())?.held || []).map((l) => l.name));
    for (const g of mine.filter((x) => !held.has(lockOf(x.id)))) {
      const r = await timed(`/queue?cur=${encodeURIComponent(g.ref)}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const d = r.ok && (await r.json());
      if (!d?.refs) continue;
      if (!d.refs.includes(g.ref) || d.card !== g.card.split('|')[0]) note(g.id); // it went, or asks something else now
      else {
        const form = [...document.querySelectorAll('form.answer')].find((f) => f.dataset.ref === g.ref && which(f) === g.card && f.getClientRects().length);
        if (!form || form.classList.contains('acting')) continue; // not on this page: said on the one it is on
        unsent(form, `Not sent. The app closed before “${g.label}” went. Tap it again.`);
        note(g.id);
      }
    }
  } catch {
    // out of reach: looked at again
  } finally {
    looking = false;
  }
}
setTimeout(look, 3000);
setInterval(look, 20_000);

const nameOf = (place) => place?.querySelector('.card-title, .task-head h1, h1')?.textContent.trim() || '';

// On the task's own page the card stays to be read; its buttons give way to what was chosen.
function chosen(form, label, waits) {
  const box = form.closest('.decide-box') || form.parentElement;
  const rest = [form, ...box.querySelectorAll(':scope > form.snooze, :scope > .warn')];
  const p = document.createElement('p');
  p.className = 'answered';
  p.dataset.own = '';
  p.setAttribute('role', 'status');
  p.textContent = `You chose “${label}”.${waits ? ' It starts in a few seconds.' : ''}`;
  form.before(p);
  rest.forEach((n) => n.classList.add('away'));
  return {
    undo: () => (p.remove(), rest.forEach((n) => n.classList.remove('away'))),
    told: () => p.removeAttribute('data-own'), // the server's own words take its place
  };
}

// form: the one tapped. label: the button's words. waits: it can be undone. body(receipt): what is sent.
// root: the open task it is on, if it is. after(): bring what shows it up to date.
export async function give(form, { label, line: text, waits, body, root, after }) {
  if (form.classList.contains('acting')) return; // the same tap twice
  form.classList.add('acting');
  last = down;
  const card = root ? null : form.closest('.t-chat-card') || form.closest('.card');
  const ref = form.dataset.ref;
  const name = nameOf(root || card);
  // The same answer again (nothing came back the first time) carries the same id.
  const tapped = `${form.elements.card?.value}|${label}`;
  if (form.__tapped !== tapped) Object.assign(form, { __tapped: tapped, __receipt: sendId() });
  form.parentElement.querySelectorAll(':scope > .warn[data-own]').forEach((w) => w.remove());
  let page = null;
  let line = null;
  const again = () => {
    form.classList.remove('acting');
    form.__tapped = null;
    form.querySelectorAll('button').forEach((b) => (b.disabled = false));
    page?.undo();
    if (card) back(card);
  };
  // The card goes first, in the very next frame, and is on its way to the server. Its line comes in the frame after:
  // making room for that is what takes a page of hundreds of tasks the time.
  const landed = card && leave(card);
  if (root) page = chosen(form, label, waits);
  note(form.__receipt, { ref, label, card: which(form) });
  const sending = put(form.action, body(form.__receipt), () => line?.words(`${text}. Still sending`));
  navigator.locks?.request(lockOf(form.__receipt), () => sending).catch(() => {});
  await drawn();
  line = sayNow({ text, name, ref, undo: waits }, {
    undone: again,
    over: () => {
      if (!card?.hasAttribute('data-away') || !card.__told) return;
      card.remove();
      after();
    },
  });
  landed?.(line.el);

  const r = await sending;
  note(form.__receipt); // answered, or given up on and said so below
  const d = r ? await r.json().catch(() => ({})) : {};
  if (r?.ok) {
    page?.told();
    if (card) card.__told = true;
    line.told(d.said);
    return after();
  }
  const same = form.__tapped;
  again();
  line.off();
  if (r?.status === 409) {
    // The card changed on the server before the tap arrived: nothing was sent, and what is up now shows.
    if (root?.__refused) return root.__refused(d.error || 'That card changed, so nothing was sent.');
    say({ text: d.error || 'That card changed, so nothing was sent.', name, ref, ms: 10_000 }, { bad: true });
    return after();
  }
  form.__tapped = same;
  const why = r ? d.error || 'Something went wrong' : navigator.onLine ? 'The app didn’t answer' : 'No connection';
  const words = `Not sent. ${why.replace(/[.\s]+$/, '')}, so “${label}” didn’t go. Tap it again.`;
  unsent(form, words);
  after();
}
