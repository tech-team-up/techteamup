// Send later, shared by the Ask box (app.js) and a task's message box (task.js).
import { timed } from './net.js';

const pad = (n) => String(n).padStart(2, '0');
// The install's clock, as the page was given it (<html data-tz>, data-tz-label).
const root = typeof document !== 'undefined' ? document.documentElement.dataset : {};
export const tzLabel = () => root.tzLabel || 'local';
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: root.tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
// A time as the date-time picker shows it, on the UK clock (the server reads picker values as UK).
export function ukValue(ms) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]));
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

// Create, or act on, a held message. Resolves {ok, status, d}; never rejects.
export async function laterPost(path, body = {}) {
  const r = await timed(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }, 30_000).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  return { ok: !!r?.ok, status: r?.status || 0, d };
}

export const fileRefs = (files) => (files || []).map((f) => ({ id: f.id, name: f.name, kind: f.kind }));

// The editor a held message opens in: its words and its time, Save / Back.
// One waiting for the agent has no time to pick.
export function editorHtml(esc, words, at, waits = false) {
  return `<textarea class="qedit" rows="2" aria-label="Edit your message">${esc(words)}</textarea><label class="later-at"${waits ? ' hidden' : ''}><span>Sends at (${esc(tzLabel())})</span><input type="datetime-local" value="${esc(at)}" min="${esc(ukValue(Date.now() + 60_000))}" aria-label="Send at (${esc(tzLabel())} time)"></label><p class="later-err" hidden></p><div class="qacts"><button type="button" data-led="save" class="on">Save</button><button type="button" data-led="back">Back</button></div>`;
}

// Cancel asks once more on the same spot (an accidental tap on a phone loses nothing), and goes back
// to Cancel after 4 seconds. What was asked is remembered by message (key), not on the button: a live
// change redraws the buttons, which put a half-made Cancel back so the second tap only asked again.
// Whoever redraws them calls keepSure for each one.
const asked = new Map(); // key -> its timer
function ask(b, key) {
  b.classList.add('sure');
  b.dataset.sure = key;
  b.textContent = 'Tap again to cancel';
}
export function sure(b, key) {
  // Only a button that says so takes the second tap.
  if (b.classList.contains('sure')) return true;
  ask(b, key);
  clearTimeout(asked.get(key));
  asked.set(key, setTimeout(() => {
    asked.delete(key);
    for (const x of document.querySelectorAll('button.sure')) {
      if (x.dataset.sure !== key) continue;
      x.classList.remove('sure');
      delete x.dataset.sure;
      x.textContent = 'Cancel';
    }
  }, 4000));
  return false;
}
export function keepSure(b, key) {
  if (b && asked.has(key)) ask(b, key);
}
