// A set of steps shown one at a time (connecting a system, giving a key), on a task or a page of its own. Without
// this file every step shows at once and the form still works. What is typed stays in the form: only the number of
// the step they're on is sent, so the assistant can help with that one.
import { morphOuter } from './morph.js';

const items = (f) => [...f.querySelectorAll('.st-list > li')];
const empty = (li) => [...li.querySelectorAll('input, textarea, select')].find((x) => !x.checkValidity());
const picks = (li) => li.querySelectorAll('input[name=place]');
const unpicked = (li) => picks(li).length > 0 && ![...picks(li)].some((x) => x.checked);

function show(f, n, { focus = false } = {}) {
  const all = items(f);
  const at = Math.max(0, Math.min(n, all.length - 1));
  f.dataset.at = at;
  all.forEach((li, i) => li.classList.toggle('now', i === at));
  f.classList.toggle('last', at === all.length - 1);
  f.querySelector('.st-n').textContent = `Step ${at + 1} of ${all.length}`;
  f.querySelector('.st-bar > i').style.width = `${((at + 1) / all.length) * 100}%`;
  f.querySelector('.st-back').hidden = at === 0;
  say(f, '');
  if (focus) {
    const h = all[at].querySelector('p, legend');
    h?.setAttribute('tabindex', '-1');
    h?.focus({ preventScroll: true });
    f.scrollIntoView({ block: 'nearest' });
  }
}
const say = (f, t) => {
  const e = f.querySelector('.st-err');
  e.textContent = t;
  e.hidden = !t;
};
const told = (f) => f.dataset.steps && fetch(f.dataset.steps, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ step: Number(f.dataset.at) }) }).catch(() => {});

export function start(root = document) {
  for (const f of root.querySelectorAll('form.st:not(.on)')) {
    f.classList.add('on');
    f.noValidate = true; // a box on a step out of sight can't be pointed at: checked below, step by step
    // Opened again, a box they had filled in is empty: back to the first one still to do.
    const all = items(f);
    const want = Math.min(Number(f.dataset.at) || 0, all.length - 1);
    const gap = all.findIndex((li, i) => i < want && (empty(li) || unpicked(li)));
    show(f, gap >= 0 ? gap : want);
  }
}

document.addEventListener('click', (e) => {
  const b = e.target.closest?.('.st-next, .st-back, .st-stuck');
  const f = b?.closest('form.st');
  if (!f) return;
  const at = Number(f.dataset.at) || 0;
  if (b.matches('.st-stuck')) {
    const box = document.querySelector('form.composer textarea[name=text]');
    if (!box) return;
    const step = items(f)[at].querySelector('p, legend')?.textContent.trim() || '';
    if (!box.value.trim()) box.value = `I’m stuck on step ${at + 1}, “${step}” `;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
    return;
  }
  if (b.matches('.st-next')) {
    const li = items(f)[at];
    if (unpicked(li)) return say(f, 'Tick at least one.');
    const bad = empty(li);
    if (bad) return bad.reportValidity();
  }
  show(f, at + (b.matches('.st-next') ? 1 : -1), { focus: true });
  told(f);
});

// Enter in a box goes on to the next step. Only the last one's button sends the form.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || e.isComposing) return;
  const f = e.target.closest('form.st.on');
  if (!f || f.classList.contains('last') || e.target.type === 'checkbox') return;
  e.preventDefault();
  f.querySelector('.st-next').click();
});

document.addEventListener('submit', async (e) => {
  const f = e.target.closest?.('form.st, form.st-one');
  if (!f) return;
  const b = e.submitter;
  const asking = b?.hasAttribute('formnovalidate');
  if (f.dataset.busy) return e.preventDefault();
  if (f.querySelector('.st-err')) say(f, '');
  if (f.matches('.on') && !asking) {
    const gap = items(f).findIndex((li) => empty(li) || unpicked(li));
    if (gap >= 0) {
      e.preventDefault();
      show(f, gap, { focus: true });
      return say(f, 'This step still needs filling in.');
    }
    const left = empty(f.querySelector('.st-end'));
    if (left) {
      e.preventDefault();
      return left.reportValidity();
    }
  }
  if (!f.dataset.inline) return;
  e.preventDefault();
  f.dataset.busy = '1';
  const body = new URLSearchParams(new FormData(f, b));
  const was = b?.textContent;
  const buttons = [...f.querySelectorAll('button')];
  buttons.forEach((x) => (x.disabled = true));
  if (b?.dataset.wait) b.textContent = b.dataset.wait;
  const back = () => {
    delete f.dataset.busy;
    buttons.forEach((x) => (x.disabled = false));
    if (b && was) b.textContent = was;
  };
  try {
    const r = await fetch(b?.getAttribute('formaction') || f.action, { method: 'POST', headers: { Accept: 'application/json' }, body });
    const d = await r.json().catch(() => ({}));
    if (d.go) return location.assign(d.go);
    if (!r.ok) throw new Error(d.error || 'That didn’t work. Try again.');
    f.reset(); // a login typed here is gone from the page as soon as it's taken
    const card = f.closest('.cc') || f;
    if (d.html) morphOuter(card, d.html);
  } catch (err) {
    back();
    const e2 = f.querySelector('.st-err');
    e2.textContent = err.message === 'Failed to fetch' ? 'There’s no connection just now. Nothing was sent.' : err.message;
    e2.hidden = false;
    e2.scrollIntoView({ block: 'nearest' });
  }
});

new MutationObserver(() => start()).observe(document.documentElement, { childList: true, subtree: true });
start();
